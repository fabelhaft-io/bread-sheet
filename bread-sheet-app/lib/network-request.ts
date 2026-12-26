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
