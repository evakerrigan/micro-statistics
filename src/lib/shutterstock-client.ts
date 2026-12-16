/**
 * Calls Shutterstock Contributor's internal `/api/next/...` endpoints from
 * inside an open `submit.shutterstock.com` tab (`world: 'MAIN'`), so requests
 * carry the user's existing login session and cookies exactly like the site's
 * own requests do. Nothing is stored or sent anywhere else.
 */

import {
  MAX_RETRIES,
  MAX_WAF_RETRIES,
  pause,
  type SessionOptions,
  SHUTTERSTOCK_REQUEST_DELAY,
  sleepWithSignal,
  throwIfAborted,
  WAF_BACKOFF_MS,
} from './request-pacing';
import {
  isLikelyWaf403,
  openOrReuseOriginTab,
  raceWithSignal,
  REQUEST_TIMEOUT_MS,
  RequestTimeoutError,
  safeRemoveTab,
} from './tab-session';
import { logSyncEvent, safeUrlPath } from './sync-log';

export const SHUTTERSTOCK_ORIGIN = 'https://submit.shutterstock.com';
const SHUTTERSTOCK_TAB_PATH = '/en/dashboard';

/** Shutterstock returned no data — usually the user is not logged in. */
export class ShutterstockAuthError extends Error {
  constructor() {
    super(
      'Shutterstock returned no data: not logged in at submit.shutterstock.com?'
    );
    this.name = 'ShutterstockAuthError';
  }
}

export class ShutterstockHttpError extends Error {
  readonly status: number;

  constructor(status: number, path: string) {
    super(`Shutterstock responded with ${status} to ${path}`);
    this.name = 'ShutterstockHttpError';
    this.status = status;
  }
}

/** A response did not look as expected: Shutterstock probably changed it. */
export class ShutterstockFormatError extends Error {
  constructor(what: string) {
    super(`Unexpected Shutterstock response: ${what}`);
    this.name = 'ShutterstockFormatError';
  }
}

export const isExtensionContext = (): boolean =>
  typeof chrome !== 'undefined' && !!chrome.scripting;

export type ShutterstockSession = {
  getJson: <T>(path: string) => Promise<T>;
  getUnpaidEarnings: () => Promise<number | null>;
  close: () => Promise<void>;
};

/** Login/SSO pages: Shutterstock redirects there when the session expired. */
const isLoginUrl = (url: string) =>
  /accounts\.shutterstock\.com|\/login\b|\/auth\b|\/sign-in\b/i.test(url);

/**
 * Finds an open `submit.shutterstock.com` tab (or opens `/en/dashboard` in
 * the background) and returns a session for loading `/api/next/...` JSON.
 */
export const openShutterstockSession = async (
  options: SessionOptions = {}
): Promise<ShutterstockSession> => {
  const { signal, onRateLimitWait } = options;
  throwIfAborted(signal);
  const handle = await openOrReuseOriginTab(
    SHUTTERSTOCK_ORIGIN,
    SHUTTERSTOCK_TAB_PATH,
    isLoginUrl,
    {
      signal,
      onAuthRedirect: (url) => {
        logSyncEvent(
          `auth redirect -> ${safeUrlPath(url)}`,
          'shutterstock',
          'connect'
        );
        return new ShutterstockAuthError();
      },
    }
  );
  const targetTabId = handle.tabId;
  const createdTab = handle.created;
  // Serialize execution slightly via a tail-promise lock? Actually callers can
  // run with small concurrency; we track backoff globally per session.
  let cooldownUntil = 0;

  const executeFetch = async (path: string) => {
    throwIfAborted(signal);
    const now = Date.now();
    if (cooldownUntil > now) {
      await sleepWithSignal(cooldownUntil - now, signal);
    }
    throwIfAborted(signal);

    const [injection] = await raceWithSignal(
      chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        world: 'MAIN',
        args: [path, REQUEST_TIMEOUT_MS],
        // Runs inside the submit.shutterstock.com page: must be self-contained.
        func: async (url: string, timeoutMs: number) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const res = await fetch(url, {
              credentials: 'same-origin',
              headers: { Accept: 'application/json' },
              signal: controller.signal,
            });
            return {
              status: res.status,
              url: res.url,
              retryAfter: res.headers.get('retry-after'),
              text: await res.text(),
            };
          } finally {
            clearTimeout(timer);
          }
        },
      }),
      signal,
      REQUEST_TIMEOUT_MS + 5000
    );
    return injection?.result;
  };

  const getJson = async <T>(path: string): Promise<T> => {
    let wafAttempts = 0;
    for (let attempt = 0; ; attempt++) {
      let result: Awaited<ReturnType<typeof executeFetch>>;
      try {
        result = await executeFetch(path);
      } catch (err) {
        if (err instanceof RequestTimeoutError && attempt < MAX_RETRIES) {
          const waitMs = 1500 * 2 ** attempt;
          logSyncEvent(
            `Timeout retry ${attempt + 1}/${MAX_RETRIES} on ${path.split('?')[0]}`,
            'shutterstock'
          );
          await sleepWithSignal(waitMs, signal);
          continue;
        }
        throw err;
      }
      if (!result || result.status === 401) {
        throw new ShutterstockAuthError();
      }
      if (isLoginUrl(result.url)) throw new ShutterstockAuthError();

      if (result.status === 403) {
        if (
          wafAttempts < MAX_WAF_RETRIES &&
          isLikelyWaf403(result.text, result.retryAfter)
        ) {
          wafAttempts += 1;
          const waitMs = WAF_BACKOFF_MS;
          logSyncEvent(
            `403 WAF wait (${wafAttempts}/${MAX_WAF_RETRIES}) on ${path.split('?')[0]}`,
            'shutterstock'
          );
          cooldownUntil = Math.max(cooldownUntil, Date.now() + waitMs);
          try {
            await sleepWithSignal(waitMs, signal, (rem) =>
              onRateLimitWait?.(rem)
            );
          } finally {
            onRateLimitWait?.(null);
          }
          continue;
        }
        logSyncEvent(`403 final on ${path.split('?')[0]}`, 'shutterstock');
        throw new ShutterstockHttpError(403, path);
      }

      if (
        (result.status === 429 || result.status >= 500) &&
        attempt < MAX_RETRIES
      ) {
        const retrySec = Number(result.retryAfter);
        const waitMs =
          Number.isFinite(retrySec) && retrySec > 0
            ? retrySec * 1000
            : 1500 * 2 ** attempt;
        logSyncEvent(
          `HTTP ${result.status} retry ${attempt + 1}/${MAX_RETRIES} on ${path.split('?')[0]}`,
          'shutterstock'
        );
        cooldownUntil = Math.max(cooldownUntil, Date.now() + waitMs);
        await sleepWithSignal(waitMs, signal);
        continue;
      }

      if (result.status >= 400) {
        throw new ShutterstockHttpError(result.status, path);
      }

      await pause(SHUTTERSTOCK_REQUEST_DELAY, 0, signal);

      try {
        return JSON.parse(result.text) as T;
      } catch {
        // A redirect to an HTML login or challenge page comes back as HTML.
        throw new ShutterstockAuthError();
      }
    }
  };

  const getUnpaidEarnings = async (): Promise<number | null> => {
    try {
      throwIfAborted(signal);
      const [injection] = await raceWithSignal(
        chrome.scripting.executeScript({
          target: { tabId: targetTabId },
          world: 'MAIN',
          func: () => {
            const parseMoneyText = (raw: string): number | null => {
              const cleaned = raw.replace(/\u00a0/g, ' ').trim();
              const m = /(\d[\d\s.,]*)/.exec(cleaned);
              if (!m) return null;
              let num = m[1].replace(/\s+/g, '');
              if (/,\d{2}$/.test(num)) {
                num = num.replace(/\./g, '').replace(',', '.');
              } else {
                num = num.replace(/,/g, '');
              }
              const parsed = Number(num);
              return Number.isFinite(parsed) ? parsed : null;
            };

            const labels = /невыплаченные начисления|unpaid earnings/i;
            const candidates = Array.from(
              document.querySelectorAll('a, div, span, p')
            );
            for (const el of candidates) {
              if (el.children.length > 2) continue;
              const txt = el.textContent?.trim() ?? '';
              if (!labels.test(txt) || txt.length > 120) continue;
              const match = labels.exec(txt);
              if (match) {
                const after = txt.slice(match.index + match[0].length);
                const direct = parseMoneyText(after);
                if (direct !== null) return direct;
              }
              const parentText = el.parentElement?.textContent ?? '';
              const pMatch = labels.exec(parentText);
              if (pMatch) {
                const afterParent = parentText.slice(
                  pMatch.index + pMatch[0].length
                );
                const val = parseMoneyText(afterParent);
                if (val !== null) return val;
              }
            }
            return null;
          },
        }),
        signal,
        10_000
      );
      return injection?.result ?? null;
    } catch (err) {
      if (err instanceof Error && err.name === 'SyncPausedError') throw err;
      return null;
    }
  };

  const close = async () => {
    if (createdTab) await safeRemoveTab(targetTabId);
  };

  return { getJson, getUnpaidEarnings, close };
};
