/**
 * Calls Adobe Stock Contributor's internal JSON routes from inside an open
 * `contributor.stock.adobe.com` tab (`world: 'MAIN'`), so requests carry the
 * user's existing login session, cookies and CSRF token exactly like the SPA.
 */

import {
  ADOBE_REQUEST_DELAY,
  MAX_RETRIES,
  MAX_WAF_RETRIES,
  pause,
  type SessionOptions,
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

export const ADOBE_ORIGIN = 'https://contributor.stock.adobe.com';
const ADOBE_TAB_PATH = '/portfolio';

export class AdobeAuthError extends Error {
  constructor() {
    super(
      'Adobe Stock returned no data: not logged in at contributor.stock.adobe.com?'
    );
    this.name = 'AdobeAuthError';
  }
}

export class AdobeHttpError extends Error {
  readonly status: number;

  constructor(status: number, path: string) {
    super(`Adobe Stock responded with ${status} to ${path}`);
    this.name = 'AdobeHttpError';
    this.status = status;
  }
}

export class AdobeFormatError extends Error {
  constructor(what: string) {
    super(`Unexpected Adobe Stock response: ${what}`);
    this.name = 'AdobeFormatError';
  }
}

export type AdobeSession = {
  /** Detected portal locale prefix, e.g. `ru` or `en`. */
  locale: string;
  getJson: <T>(path: string) => Promise<T>;
  getAvailableEarnings: () => Promise<number | null>;
  close: () => Promise<void>;
};

const isLoginUrl = (url: string) =>
  /auth\.services\.adobe\.com|account\.adobe\.com|adobelogin\.com|\/login\b|\/auth\b/i.test(
    url
  );

const extractLocalePrefix = (url: string | undefined) => {
  if (!url) return 'ru';
  try {
    const match = /^\/([a-z]{2}(?:-[a-z]{2})?)(?:\/|$)/i.exec(
      new URL(url).pathname
    );
    return match ? match[1].toLowerCase() : 'ru';
  } catch {
    return 'ru';
  }
};

/**
 * Finds an open `contributor.stock.adobe.com` tab (or opens `/portfolio` in
 * the background) and returns a session for loading SPA JSON routes.
 */
export const openAdobeSession = async (
  options: SessionOptions = {}
): Promise<AdobeSession> => {
  const { signal, onRateLimitWait } = options;
  throwIfAborted(signal);
  const handle = await openOrReuseOriginTab(
    ADOBE_ORIGIN,
    ADOBE_TAB_PATH,
    isLoginUrl,
    {
      signal,
      onAuthRedirect: (url) => {
        logSyncEvent(
          `auth redirect -> ${safeUrlPath(url)}`,
          'adobe',
          'connect'
        );
        return new AdobeAuthError();
      },
    }
  );
  const targetTabId = handle.tabId;
  const createdTab = handle.created;
  const locale = extractLocalePrefix(handle.url);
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
        // Runs inside contributor.stock.adobe.com: must be self-contained.
        func: async (url: string, timeoutMs: number) => {
          const findCsrf = (): string => {
            const meta = document
              .querySelector('meta[name="csrf-token"], meta[name="_csrf"]')
              ?.getAttribute('content');
            if (meta) return meta;
            const input = document
              .querySelector('input[name="_csrf"]')
              ?.getAttribute('value');
            if (input) return input;
            const win = window as unknown as Record<string, unknown>;
            if (typeof win.csrfToken === 'string' && win.csrfToken) {
              return win.csrfToken;
            }
            for (const script of document.scripts) {
              const text = script.textContent ?? '';
              const m =
                /["']?csrf(?:Token|_?token)["']?\s*[:=]\s*["']([^"']+)["']/i.exec(
                  text
                );
              if (m?.[1]) return m[1];
            }
            return '';
          };

          const csrf = findCsrf();
          const headers: Record<string, string> = {
            accept: 'application/json',
            'x-requested-with': 'XMLHttpRequest',
          };
          if (csrf) headers['csrf-token'] = csrf;

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const res = await fetch(url, {
              credentials: 'same-origin',
              headers,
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
            'adobe'
          );
          await sleepWithSignal(waitMs, signal);
          continue;
        }
        throw err;
      }
      if (!result || result.status === 401) {
        throw new AdobeAuthError();
      }
      if (isLoginUrl(result.url)) throw new AdobeAuthError();

      if (result.status === 403) {
        if (
          wafAttempts < MAX_WAF_RETRIES &&
          isLikelyWaf403(result.text, result.retryAfter)
        ) {
          wafAttempts += 1;
          const waitMs = WAF_BACKOFF_MS;
          logSyncEvent(
            `403 WAF wait (${wafAttempts}/${MAX_WAF_RETRIES}) on ${path.split('?')[0]}`,
            'adobe'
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
        logSyncEvent(`403 final on ${path.split('?')[0]}`, 'adobe');
        throw new AdobeHttpError(403, path);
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
          'adobe'
        );
        cooldownUntil = Math.max(cooldownUntil, Date.now() + waitMs);
        await sleepWithSignal(waitMs, signal);
        continue;
      }

      if (result.status >= 400) {
        throw new AdobeHttpError(result.status, path);
      }

      await pause(ADOBE_REQUEST_DELAY, 0, signal);

      try {
        return JSON.parse(result.text) as T;
      } catch {
        throw new AdobeAuthError();
      }
    }
  };

  const getAvailableEarnings = async (): Promise<number | null> => {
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

            const payoutLinks = Array.from(
              document.querySelectorAll('a[href*="payout"]')
            );
            for (const link of payoutLinks) {
              const text =
                link.textContent?.trim() ||
                link.parentElement?.textContent?.trim() ||
                '';
              const val = parseMoneyText(text);
              if (val !== null) return val;
            }

            const labels = /доступные поступления|available earnings/i;
            const candidates = Array.from(
              document.querySelectorAll('div, span, p, section')
            );
            for (const el of candidates) {
              if (el.children.length > 0) continue;
              const txt = el.textContent?.trim() ?? '';
              if (!labels.test(txt)) continue;
              const parentText = el.parentElement?.textContent ?? '';
              const afterLabel = parentText.slice(
                parentText.toLowerCase().indexOf(txt.toLowerCase()) + txt.length
              );
              const val = parseMoneyText(afterLabel);
              if (val !== null) return val;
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

  return { locale, getJson, getAvailableEarnings, close };
};
