/**
 * Shared request pacing and retry configuration for all stock API clients.
 */

export type RequestDelayRange = {
  minMs: number;
  maxMs: number;
};

export const REQUEST_DELAY_MIN_MS = 1000;
export const REQUEST_DELAY_MAX_MS = 3000;

export const ADOBE_REQUEST_DELAY: RequestDelayRange = {
  minMs: REQUEST_DELAY_MIN_MS,
  maxMs: REQUEST_DELAY_MAX_MS,
};

export const SHUTTERSTOCK_REQUEST_DELAY: RequestDelayRange = {
  minMs: 1000,
  maxMs: 2000,
};

export const ISTOCK_REQUEST_DELAY: RequestDelayRange = {
  minMs: 1000,
  maxMs: 2000,
};

export const MAX_RETRIES = 3;
export const MAX_WAF_RETRIES = 2;
export const WAF_BACKOFF_MS = 60 * 60 * 1000;

export class SyncPausedError extends Error {
  constructor() {
    super('Sync paused by user');
    this.name = 'SyncPausedError';
  }
}

export type SessionOptions = {
  signal?: AbortSignal;
  onRateLimitWait?: (remainingMs: number | null) => void;
};

export const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new SyncPausedError();
};

export const avgDelayMs = (range: RequestDelayRange): number =>
  (range.minMs + range.maxMs) / 2;

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sleeps for `ms` milliseconds while aborting immediately on `signal` and
 * optionally reporting remaining time every second.
 */
export const sleepWithSignal = (
  ms: number,
  signal?: AbortSignal,
  onTick?: (remainingMs: number) => void
): Promise<void> => {
  if (signal?.aborted) return Promise.reject(new SyncPausedError());
  if (ms <= 0) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const endAt = Date.now() + ms;
    let tickTimer: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      clearTimeout(doneTimer);
      if (tickTimer !== undefined) clearInterval(tickTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      cleanup();
      reject(new SyncPausedError());
    };

    const doneTimer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    if (onTick) {
      onTick(ms);
      tickTimer = setInterval(() => {
        const remaining = Math.max(0, endAt - Date.now());
        onTick(remaining);
      }, 1000);
    }

    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

export const pause = (
  range: RequestDelayRange = ADOBE_REQUEST_DELAY,
  extraMs = 0,
  signal?: AbortSignal
): Promise<void> =>
  sleepWithSignal(
    range.minMs + Math.random() * (range.maxMs - range.minMs) + extraMs,
    signal
  );
