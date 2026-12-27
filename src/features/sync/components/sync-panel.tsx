import { Fragment, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/hooks/use-i18n';
import {
  AdobeAuthError,
  AdobeFormatError,
  AdobeHttpError,
} from '@/lib/adobe-client';
import type { Translate } from '@/lib/i18n';
import {
  IstockAuthError,
  IstockFormatError,
  IstockHttpError,
} from '@/lib/istock-client';
import { SyncPausedError } from '@/lib/request-pacing';
import {
  isExtensionContext,
  ShutterstockAuthError,
  ShutterstockFormatError,
  ShutterstockHttpError,
} from '@/lib/shutterstock-client';
import {
  acquireSyncLock,
  clearGenerationKey,
  clearPartialSync,
  getClearGeneration,
  isUsablePartialSync,
  loadPartialSync,
  refreshSyncLock,
  releaseSyncLock,
  saveDataset,
} from '@/lib/storage';
import { formatErrorReport, logSyncEvent } from '@/lib/sync-log';
import type { Dataset } from '@/types/stock';
import { formatDate, formatTime } from '@/utils/format';
import { collectDataset, type SyncProgress } from '../collect';
import { collectAdobeDataset } from '../collect-adobe';
import { collectIstockDataset } from '../collect-istock';
import styles from './sync-panel.module.scss';

export type SyncableStock = 'shutterstock' | 'adobe' | 'istock';

type SyncPanelProps = {
  stock?: SyncableStock;
  /** Data from the previous update, if any. */
  dataset: Dataset | null;
  initialLoading?: boolean;
  onSynced: (dataset: Dataset) => void;
};

const progressLabel = (
  progress: SyncProgress,
  stock: SyncableStock,
  t: Translate
) => {
  switch (progress.step) {
    case 'connect':
      if (stock === 'adobe') return t('progress.adobeConnect');
      if (stock === 'istock') return t('progress.istockConnect');
      return t('progress.connect');
    case 'portfolio':
      return t('progress.portfolio');
    case 'months':
      return t('progress.months');
    case 'sales':
      return t(stock === 'adobe' ? 'progress.adobeSales' : 'progress.sales');
  }
};

const errorMessage = (error: unknown, stock: SyncableStock, t: Translate) => {
  if (error instanceof ShutterstockAuthError) return t('sync.errorAuth');
  if (error instanceof AdobeAuthError) return t('sync.adobeErrorAuth');
  if (error instanceof IstockAuthError) {
    return t(
      error.source === 'accountmanagement'
        ? 'sync.istockErrorAuthAccount'
        : 'sync.istockErrorAuthEsp'
    );
  }
  if (error instanceof ShutterstockFormatError) {
    return `${t('sync.errorFormat')} (${error.message})`;
  }
  if (error instanceof AdobeFormatError) {
    return `${t('sync.adobeErrorFormat')} (${error.message})`;
  }
  if (error instanceof IstockFormatError) {
    return `${t('sync.istockErrorFormat')} (${error.message})`;
  }
  if (error instanceof ShutterstockHttpError) {
    return error.status === 403
      ? t('sync.errorRateLimit')
      : t('sync.errorHttp', { status: error.status });
  }
  if (error instanceof AdobeHttpError) {
    return error.status === 403
      ? t('sync.errorRateLimit')
      : t('sync.adobeErrorHttp', { status: error.status });
  }
  if (error instanceof IstockHttpError) {
    return error.status === 403
      ? t('sync.errorRateLimit')
      : t('sync.istockErrorHttp', { status: error.status });
  }
  void stock;
  const msg = error instanceof Error ? error.message : String(error);
  if (/failed to fetch|networkerror|no tab with id|tab was closed/i.test(msg)) {
    return t('sync.errorNetwork');
  }
  return msg;
};

const URL_SPLIT_RE = /(https?:\/\/[^\s]+)/g;
const TRAILING_PUNCT_RE = /[.,;:!?"')\]—–]+$/;
// Keep the negative-example URL as plain text so users don't click it by mistake.
const NON_LINK_ERROR_URLS = new Set(['https://esp.gettyimages.com/']);

const renderMessageWithLinks = (text: string) =>
  text.split(URL_SPLIT_RE).map((part, index) => {
    if (!part.startsWith('http://') && !part.startsWith('https://')) {
      return <Fragment key={index}>{part}</Fragment>;
    }
    const trailing = part.match(TRAILING_PUNCT_RE)?.[0] ?? '';
    const href = trailing ? part.slice(0, -trailing.length) : part;
    if (NON_LINK_ERROR_URLS.has(href)) {
      return <Fragment key={index}>{part}</Fragment>;
    }
    return (
      <Fragment key={index}>
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.syncPanel__errorLink}
        >
          {href}
        </a>
        {trailing}
      </Fragment>
    );
  });

const formatDurationMs = (ms: number): string => {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
};

export const SyncPanel = ({
  stock = 'shutterstock',
  dataset,
  initialLoading = false,
  onSynced,
}: SyncPanelProps) => {
  const { t } = useI18n();
  const syncedAt = dataset?.syncedAt ?? null;
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [paused, setPaused] = useState(false);
  const [hasPartial, setHasPartial] = useState(false);
  const [rateLimitWaitMs, setRateLimitWaitMs] = useState<number | null>(null);
  const [failedStep, setFailedStep] = useState<SyncProgress | null>(null);
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const canSync = isExtensionContext();

  useEffect(() => {
    let active = true;
    loadPartialSync(stock)
      .then((p) => {
        if (active) setHasPartial(isUsablePartialSync(p));
      })
      .catch(() => {
        if (active) setHasPartial(false);
      });
    return () => {
      active = false;
    };
  }, [stock]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;
    const key = clearGenerationKey(stock);
    const onChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string
    ) => {
      if (area === 'local' && changes[key]) {
        abortRef.current?.abort();
        setHasPartial(false);
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, [stock]);

  const handleSync = async () => {
    setError(null);
    setPaused(false);
    setFailedStep(null);
    setCopied(false);
    setRateLimitWaitMs(null);
    let lastStep = null as SyncProgress | null;
    logSyncEvent(hasPartial ? 'resume sync' : 'start sync', stock);

    const ownerId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const locked = await acquireSyncLock(stock, ownerId);
    if (!locked) {
      setError(
        new Error('Another dashboard tab is already syncing this stock.')
      );
      return;
    }

    const startClearGen = await getClearGeneration(stock);
    const controller = new AbortController();
    abortRef.current = controller;
    const onProgressUpdate = (nextProgress: SyncProgress) => {
      if (lastStep?.step !== nextProgress.step) {
        logSyncEvent(
          `step=${nextProgress.step} (0/${nextProgress.total})`,
          stock,
          nextProgress.step
        );
      }
      lastStep = nextProgress;
      setProgress(nextProgress);
      void refreshSyncLock(stock, ownerId);
    };
    const sessionOptions = {
      signal: controller.signal,
      onRateLimitWait: (rem: number | null) => setRateLimitWaitMs(rem),
    };
    try {
      const next =
        stock === 'adobe'
          ? await collectAdobeDataset(onProgressUpdate, sessionOptions)
          : stock === 'istock'
            ? await collectIstockDataset(onProgressUpdate, sessionOptions)
            : await collectDataset(onProgressUpdate, dataset, sessionOptions);
      if ((await getClearGeneration(stock)) !== startClearGen) {
        logSyncEvent('sync discarded because data was cleared', stock);
        setHasPartial(false);
        return;
      }
      await saveDataset(next, stock);
      await clearPartialSync(stock);
      logSyncEvent(
        `sync complete: portfolio=${next.portfolio.length}, products=${next.products.length}`,
        stock
      );
      setHasPartial(false);
      onSynced(next);
    } catch (e) {
      if (e instanceof SyncPausedError) {
        logSyncEvent('sync paused by user', stock, lastStep?.step);
        setPaused(true);
        const p = await loadPartialSync(stock).catch(() => null);
        setHasPartial(isUsablePartialSync(p));
      } else {
        const errMsg = e instanceof Error ? e.message : String(e);
        logSyncEvent(`sync failed: ${errMsg}`, stock, lastStep?.step);
        setFailedStep(lastStep);
        setError(e);
        const p = await loadPartialSync(stock).catch(() => null);
        setHasPartial(isUsablePartialSync(p));
      }
    } finally {
      await releaseSyncLock(stock, ownerId).catch(() => {});
      abortRef.current = null;
      setRateLimitWaitMs(null);
      setProgress(null);
    }
  };

  const handleCopyReport = async () => {
    const report = formatErrorReport({
      stock,
      error,
      step: failedStep?.step,
      done: failedStep?.done,
      total: failedStep?.total,
      dataset,
    });
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard API may be blocked in restricted contexts.
    }
  };

  const handlePause = () => {
    abortRef.current?.abort();
  };

  const etaMs =
    progress &&
    progress.avgRequestMs &&
    progress.total > progress.done &&
    progress.total > 1
      ? (progress.total - progress.done) * progress.avgRequestMs
      : null;

  const percent = progress
    ? Math.min(
        100,
        Math.round((progress.done / Math.max(1, progress.total)) * 100)
      )
    : 0;

  const titleKey =
    stock === 'adobe'
      ? 'stock.adobe'
      : stock === 'istock'
        ? 'stock.istock'
        : 'stock.shutterstock';

  const keepOpenKey =
    stock === 'adobe'
      ? 'sync.adobeKeepOpen'
      : stock === 'istock'
        ? 'sync.istockKeepOpen'
        : 'sync.keepOpen';

  return (
    <section className={styles.syncPanel}>
      <div className={styles.syncPanel__row}>
        <div className={styles.syncPanel__heading}>
          <h2 className={styles.syncPanel__title}>{t(titleKey)}</h2>
          {!initialLoading && !syncedAt && (
            <p className={styles.syncPanel__meta}>{t('sync.noData')}</p>
          )}
        </div>
        <div className={styles.syncPanel__controls}>
          <div className={styles.syncPanel__actions}>
            <Button
              onClick={handleSync}
              disabled={initialLoading || !!progress || !canSync}
            >
              {initialLoading || progress
                ? t('sync.loading')
                : hasPartial
                  ? t('sync.resume')
                  : dataset
                    ? t('sync.quick')
                    : t('sync.first')}
            </Button>
            {progress && (
              <Button variant="secondary" onClick={handlePause}>
                {t('sync.pause')}
              </Button>
            )}
            {syncedAt && (
              <div
                className={styles.syncPanel__updated}
                title={t('sync.updatedAt', {
                  date: formatDate(syncedAt),
                  time: formatTime(syncedAt),
                })}
              >
                <span>{t('sync.updatedLabel')}</span>
                <span>{formatDate(syncedAt)}</span>
              </div>
            )}
          </div>
        </div>
      </div>
      {!canSync && (
        <p className={styles.syncPanel__note}>{t('sync.extensionOnly')}</p>
      )}

      {progress && (
        <div className={styles.syncPanel__progress}>
          <div className={styles.syncPanel__progressLabel}>
            <span>{progressLabel(progress, stock, t)}</span>
            <span>
              {progress.total > 1 && `${progress.done} / ${progress.total}`}
              {etaMs !== null &&
                ` · ${t('sync.eta', { time: formatDurationMs(etaMs) })}`}
            </span>
          </div>
          <div className={styles.syncPanel__bar}>
            <div
              className={styles.syncPanel__barFill}
              style={{ width: `${percent}%` }}
            />
          </div>
          {rateLimitWaitMs !== null && (
            <p className={styles.syncPanel__wait}>
              {t('sync.rateLimitWait', {
                time: formatDurationMs(rateLimitWaitMs),
              })}
            </p>
          )}
          <p className={styles.syncPanel__note}>{t(keepOpenKey)}</p>
        </div>
      )}

      {paused && !progress && (
        <p className={styles.syncPanel__paused}>{t('sync.paused')}</p>
      )}

      {error !== null && (
        <div role="alert" className={styles.syncPanel__error}>
          <p className={styles.syncPanel__errorText}>
            {renderMessageWithLinks(errorMessage(error, stock, t))}
          </p>
          <button
            type="button"
            className={styles.syncPanel__copyBtn}
            onClick={handleCopyReport}
          >
            {copied ? t('sync.reportCopied') : t('sync.copyReport')}
          </button>
        </div>
      )}
    </section>
  );
};
