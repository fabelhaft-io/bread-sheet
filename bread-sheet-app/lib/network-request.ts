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

export function abortError() {
  return Object.assign(new Error('Request aborted.'), { name: 'AbortError' });
}

/** Bound the work and forward cancellation even if the underlying promise ignores it. */
export async function withRequestTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<T> {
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
    return await Promise.race([cancelled, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

let authReachable = true;
const authFailureListeners = new Set<() => void>();

/** Reported by the auth client after each of its own requests. */
export function setAuthReachable(reachable: boolean) {
  authReachable = reachable;
  if (!reachable) authFailureListeners.forEach(listener => listener());
}

/**
 * Gives up waiting for `session` with a NetworkError at the first failed auth request; auth-js itself
 * keeps retrying for up to 30 s in the background.
 */
export async function orAuthFailure<T>(session: Promise<T>): Promise<T> {
  let fail!: () => void;
  const failed = new Promise<never>((_, reject) => { fail = () => reject(new NetworkError()); });
  authFailureListeners.add(fail);
  // Already failing: leave a running retry one second to prove the connection is back.
  const timer = authReachable ? undefined : setTimeout(fail, 1_000);
  try {
    return await Promise.race([session, failed]);
  } finally {
    clearTimeout(timer);
    authFailureListeners.delete(fail);
  }
}
