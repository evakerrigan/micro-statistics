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

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const pause = (
  range: RequestDelayRange = ADOBE_REQUEST_DELAY,
  extraMs = 0
): Promise<void> =>
  sleep(range.minMs + Math.random() * (range.maxMs - range.minMs) + extraMs);
