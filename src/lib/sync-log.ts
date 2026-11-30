import type { Dataset, StockId } from '@/types/stock';

export type SyncLogEntry = {
  time: string;
  stock?: StockId;
  step?: string;
  message: string;
};

const MAX_LOG_ENTRIES = 40;
const entries: SyncLogEntry[] = [];

const timeNow = () => new Date().toTimeString().slice(0, 8);

export const safeUrlPath = (rawUrl: string | undefined): string => {
  if (!rawUrl) return 'empty';
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return 'invalid-url';
  }
};

export const logSyncEvent = (
  message: string,
  stock?: StockId,
  step?: string
): void => {
  entries.push({
    time: timeNow(),
    stock,
    step,
    message,
  });
  if (entries.length > MAX_LOG_ENTRIES) {
    entries.splice(0, entries.length - MAX_LOG_ENTRIES);
  }
};

export const getSyncLog = (): readonly SyncLogEntry[] => entries;

const getAppVersion = (): string => {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.getManifest) {
      return chrome.runtime.getManifest().version;
    }
  } catch {
    // Ignore outside extension context.
  }
  return 'web';
};

export const formatErrorReport = (params: {
  stock?: StockId;
  error: unknown;
  step?: string;
  done?: number;
  total?: number;
  dataset?: Dataset | null;
}): string => {
  const { stock, error, step, done, total, dataset } = params;
  const errName = error instanceof Error ? error.name : 'Error';
  const errMsg = error instanceof Error ? error.message : String(error);
  const status =
    error && typeof error === 'object' && 'status' in error
      ? (error as { status?: unknown }).status
      : undefined;

  const lines: string[] = [
    `Microstock Statistics v${getAppVersion()}`,
    `Time: ${new Date().toISOString()}`,
    `Lang: ${typeof navigator !== 'undefined' ? navigator.language : 'unknown'}`,
  ];

  if (stock) lines.push(`Stock: ${stock}`);
  if (step) {
    lines.push(
      `Step: ${step}${total !== undefined ? ` (${done ?? 0}/${total})` : ''}`
    );
  }
  lines.push(
    `Error: ${errName}${status !== undefined ? ` [${status}]` : ''}: ${errMsg}`
  );
  if (dataset) {
    lines.push(
      `Dataset: portfolio=${dataset.portfolio.length}, products=${dataset.products.length}, syncedAt=${dataset.syncedAt}`
    );
  }

  if (entries.length > 0) {
    lines.push('Recent log:');
    for (const e of entries.slice(-20)) {
      const prefix = [e.time, e.stock, e.step].filter(Boolean).join(' ');
      lines.push(`  ${prefix}: ${e.message}`);
    }
  }

  return lines.join('\n');
};
