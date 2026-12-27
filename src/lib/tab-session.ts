import { SyncPausedError, throwIfAborted } from './request-pacing';

export const TAB_LOAD_TIMEOUT_MS = 45_000;
export const REQUEST_TIMEOUT_MS = 45_000;

export class RequestTimeoutError extends Error {
  constructor(message = 'Request timed out') {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

export const safeRemoveTab = async (tabId: number): Promise<void> => {
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // Tab may already be closed by the user or browser.
  }
};

/**
 * Races an async operation against an AbortSignal (throwing SyncPausedError)
 * and an optional timeout (throwing RequestTimeoutError).
 */
export const raceWithSignal = <T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<T> => {
  if (signal?.aborted) return Promise.reject(new SyncPausedError());

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new SyncPausedError());
    };

    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new RequestTimeoutError());
      }, timeoutMs);
    }

    signal?.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
};

/**
 * Waits for a newly created tab to finish loading, handling already-complete
 * tabs, premature tab closure, Pause/AbortSignal, and a hard timeout.
 */
export const waitForTabLoad = (
  tabId: number,
  signal?: AbortSignal,
  timeoutMs = TAB_LOAD_TIMEOUT_MS
): Promise<void> => {
  if (signal?.aborted) return Promise.reject(new SyncPausedError());

  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err !== undefined) reject(err);
      else resolve();
    };

    const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (id === tabId && info.status === 'complete') {
        finish();
      }
    };

    const onRemoved = (id: number) => {
      if (id === tabId) {
        finish(new Error('Background tab was closed before finishing load'));
      }
    };

    const onAbort = () => {
      finish(new SyncPausedError());
    };

    const timer = setTimeout(() => {
      finish(new RequestTimeoutError('Timed out waiting for tab to load'));
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal?.addEventListener('abort', onAbort, { once: true });

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab.status === 'complete') finish();
      })
      .catch((err) => finish(err));
  });
};

export type OriginTabHandle = {
  tabId: number;
  url?: string;
  created: boolean;
};

/**
 * Waits for an SSO handoff tab to finish loading on `targetOrigin`.
 * Ignores intermediate `complete` states on the source origin so client-side
 * redirects can complete, while failing fast if redirected to a login page.
 */
export const waitForTabOrigin = (
  tabId: number,
  targetOrigin: string,
  isLoginUrl: (url: string) => boolean,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onAuthRedirect: (url: string | undefined) => Error;
  }
): Promise<string> => {
  const { signal, timeoutMs = TAB_LOAD_TIMEOUT_MS, onAuthRedirect } = options;
  if (signal?.aborted) return Promise.reject(new SyncPausedError());

  return new Promise<string>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (err?: unknown, url?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err !== undefined) reject(err);
      else resolve(url ?? '');
    };

    const checkTab = (tab: chrome.tabs.Tab) => {
      if (tab.status !== 'complete') return;
      const url = tab.url;
      if (url && isLoginUrl(url)) {
        finish(onAuthRedirect(url));
      } else if (url?.startsWith(`${targetOrigin}/`)) {
        finish(undefined, url);
      }
    };

    const onUpdated = (
      id: number,
      info: chrome.tabs.OnUpdatedInfo,
      tab: chrome.tabs.Tab
    ) => {
      if (id === tabId && info.status === 'complete') {
        checkTab(tab);
      }
    };

    const onRemoved = (id: number) => {
      if (id === tabId) {
        finish(new Error('Background tab was closed before finishing load'));
      }
    };

    const onAbort = () => {
      finish(new SyncPausedError());
    };

    const timer = setTimeout(() => {
      finish(new RequestTimeoutError('Timed out waiting for SSO redirect'));
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal?.addEventListener('abort', onAbort, { once: true });

    chrome.tabs
      .get(tabId)
      .then(checkTab)
      .catch((err) => finish(err));
  });
};

/**
 * Finds an open completed tab for `origin`, or opens `origin + path` in the
 * background and verifies it did not redirect to a login page.
 */
export const openOrReuseOriginTab = async (
  origin: string,
  path: string,
  isLoginUrl: (url: string) => boolean,
  options: {
    signal?: AbortSignal;
    onAuthRedirect: (url: string | undefined) => Error;
  }
): Promise<OriginTabHandle> => {
  const { signal, onAuthRedirect } = options;
  throwIfAborted(signal);

  const existing = await chrome.tabs.query({ url: `${origin}/*` });
  const usable = existing.find(
    (t) =>
      t.status === 'complete' &&
      t.id !== undefined &&
      t.url &&
      !isLoginUrl(t.url)
  );
  if (usable?.id !== undefined) {
    return { tabId: usable.id, url: usable.url, created: false };
  }

  const tab = await chrome.tabs.create({
    url: `${origin}${path}`,
    active: false,
  });
  const tabId = tab.id!;

  try {
    await waitForTabLoad(tabId, signal);
    const loaded = await chrome.tabs.get(tabId);
    if (!loaded.url?.startsWith(`${origin}/`) || isLoginUrl(loaded.url)) {
      const err = onAuthRedirect(loaded.url);
      await safeRemoveTab(tabId);
      throw err;
    }
    return { tabId, url: loaded.url, created: true };
  } catch (err) {
    await safeRemoveTab(tabId);
    throw err;
  }
};

/**
 * Distinguishes WAF/rate-limit 403 challenges from persistent JSON/API 403
 * permission errors so persistent 403s fail fast instead of waiting hours.
 */
export const isLikelyWaf403 = (
  text: string,
  retryAfter: string | null
): boolean => {
  if (retryAfter) return true;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return false;
  }
  return /request could not be satisfied|cloudflare|cf-ray|akamai|imperva|incapsula|captcha|just a moment|attention required|access denied|<html/i.test(
    trimmed
  );
};
