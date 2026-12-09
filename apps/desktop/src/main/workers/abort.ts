/**
 * Cancellation helpers (unit 97): one error type for "the caller stopped waiting", shared by the worker pool,
 * the round cache and the library service, so every layer can tell a cancellation from a failure.
 */

/** The caller cancelled (an `AbortSignal` fired): not a failure, never reported as an error. */
export class CancelledError extends Error {
  constructor(message = 'cancelled') {
    super(message);
    this.name = 'AbortError';
  }
}

export function isCancelled(e: unknown): boolean {
  return e instanceof CancelledError || (e instanceof Error && e.name === 'AbortError');
}

export function throwIfAborted(signal: AbortSignal | undefined, message?: string): void {
  if (signal?.aborted) throw new CancelledError(message);
}

/**
 * `promise`, or a CancelledError as soon as `signal` fires (then `onAbort` runs once, synchronously, before the
 * rejection is delivered). The promise itself keeps running; its outcome is ignored after the abort.
 */
export function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
  message?: string,
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const abort = () => {
      if (done) return;
      done = true;
      try {
        onAbort?.();
      } finally {
        reject(new CancelledError(message));
      }
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (v) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', abort);
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', abort);
        reject(e);
      },
    );
  });
}

/** `setTimeout` as a promise that rejects with CancelledError when `signal` fires. */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const p = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return raceAbort(p, signal, () => clearTimeout(timer));
}
