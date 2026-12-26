import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import { setNetworkOffline } from './network-status';
import { supabase } from './supabase';

const BASE_URL = process.env.EXPO_PUBLIC_API_URL;

/**
 * Thrown by the `api.*` helpers when a request returns a non-2xx status.
 * Screens can branch on `.status` to render state-specific UI (e.g. 404 →
 * "Product not found") rather than matching on the message string.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/**
 * Thrown when the request never reached the server — no connectivity, DNS
 * failure, timeout. `fetch` signals this with a bare `TypeError`, which is
 * indistinguishable from a programming mistake and, more importantly, was
 * indistinguishable from an HTTP error at the call site. Screens must be able
 * to tell "you are offline" apart from "the server said no": rendering
 * "Product not found — add it?" to someone who merely has no signal is the
 * failure mode this type exists to prevent (P8-002).
 */
export class NetworkError extends Error {
  /** The original `fetch` rejection, kept for logging. */
  readonly cause: unknown;

  constructor(message = 'Could not reach the server.', cause?: unknown) {
    super(message);
    this.name = 'NetworkError';
    this.cause = cause;
  }
}

const DEFAULT_TIMEOUT_MS = 8_000;

async function authHeaders(expectedUserId?: string): Promise<Record<string, string>> {
  const { data: { session }, error } = await supabase.auth.getSession();
  if (!session && isAuthRetryableFetchError(error)) throw new NetworkError(undefined, error);
  if (session && expectedUserId !== undefined && session.user.id !== expectedUserId) {
    throw new ApiError(401, 'The active account changed', null);
  }
  if (!session) return {};
  return { Authorization: `Bearer ${session.access_token}` };
}

// Set only in the Maestro CI workflow's env (test-native-e2e.yml)
// — never in the release APK build (build-apk.yml doesn't set it) —
// Matched against the WAF's "edge-bypass" rule (terraform/dev-geo-restriction.tf)
const EDGE_BYPASS_SECRET = process.env.EXPO_PUBLIC_EDGE_BYPASS_SECRET;

interface RequestOptions {
  /** Refuse to send the request with credentials for a different account. */
  expectedUserId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function abortError() {
  return Object.assign(new Error('Request aborted.'), { name: 'AbortError' });
}

async function request<T>(path: string, options: RequestInit & RequestOptions = {}): Promise<T> {
  const { expectedUserId, signal, timeoutMs = DEFAULT_TIMEOUT_MS, ...fetchOptions } = options;
  const controller = new AbortController();
  if (signal?.aborted) throw abortError();

  let cancel!: (error: Error) => void;
  const cancelled = new Promise<never>((_, reject) => { cancel = reject; });
  const stop = (error: Error) => {
    cancel(error);
    controller.abort();
  };
  const onAbort = () => stop(abortError());
  signal?.addEventListener('abort', onAbort);
  const timer = setTimeout(() => stop(new NetworkError('The request timed out.')), timeoutMs);
  try {
    const response = await Promise.race([
      cancelled,
      send<T>(path, { ...fetchOptions, signal: controller.signal }, expectedUserId),
    ]);
    setNetworkOffline(false);
    return response;
  } catch (error) {
    if (error instanceof NetworkError) setNetworkOffline(true);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function send<T>(path: string, options: RequestInit, expectedUserId?: string): Promise<T> {
  // Bound the caller's wait without cancelling auth-js's shared refresh.
  const headers = await authHeaders(expectedUserId);
  if (options.signal?.aborted) throw abortError();
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      ...options,
      headers: {
        ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
        ...(EDGE_BYPASS_SECRET ? { 'X-Edge-Bypass': EDGE_BYPASS_SECRET } : {}),
        ...(options.headers as Record<string, string>),
      },
    });
  } catch (err) {
    // A caller-initiated `AbortController.abort()` (TICKET-P6-008's debounced
    // search cancels a superseded request on the next keystroke) is not a
    // connectivity failure — it's deliberate, and the caller already knows it
    // asked for it. Wrapping it as NetworkError would make `formatApiError`
    // render "you're offline" for a request nobody wanted answered anymore.
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new NetworkError(undefined, err);
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const fields = body as { message?: unknown; error?: unknown; reason?: unknown } | null;
    const message = [options.body instanceof FormData ? fields?.reason : undefined, fields?.message, fields?.error]
      .find((value): value is string => typeof value === 'string') ?? `Request failed with status ${res.status}`;
    if (!options.signal?.aborted) setNetworkOffline(false);
    throw new ApiError(res.status, message, body);
  }

  // A `204 No Content` (TICKET-P6-003's `DELETE /api/users/me/categories/:id`
  // is the first endpoint to use one) has no body at all — `res.json()` on
  // an empty string throws, which would turn a successful delete into a
  // thrown error at every call site. No other 2xx response in this API is
  // ever empty, so this is the one exception worth special-casing here
  // rather than in each caller.
  if (res.status === 204) return undefined as T;

  return res.json() as Promise<T>;
}

export type GetOptions = RequestOptions;

export const api = {
  get: <T>(path: string, options?: GetOptions) => request<T>(path, options),
  post: <T>(path: string, body: unknown, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'POST', body: body instanceof FormData ? body : JSON.stringify(body) }),
  put: <T>(path: string, body: unknown, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'PUT', body: JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'PATCH', body: JSON.stringify(body) }),
  delete: <T>(path: string, options?: RequestOptions) => request<T>(path, { ...options, method: 'DELETE' }),
};
