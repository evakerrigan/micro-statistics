import {
  type AssetMatchOverrides,
  type Dataset,
  type HiddenChartYears,
  type ImageFingerprint,
  type ManualShoot,
  type ShootMerges,
  type ShootNames,
  STOCK_IDS,
  type StockId,
  type SyncCache,
} from '@/types/stock';

const stockKey = (stock: StockId, name: string) => `${stock}:${name}`;

const DATASET_BASE = 'dataset';
const MANUAL_SHOOTS_BASE = 'manualShoots';
const SHOOT_MERGES_BASE = 'shootMerges';
const SHOOT_NAMES_BASE = 'shootNames';
const HIDDEN_CHART_YEARS_BASE = 'hiddenChartYears';
const SYNC_CACHE_BASE = 'syncCache';
const PARTIAL_SYNC_BASE = 'partialSync';
const ASSET_META_BASE = 'assetMeta';
const IMAGE_HASHES_KEY = 'all:imageHashes';
const ASSET_MATCH_OVERRIDES_KEY = 'all:assetMatches';
const SHOOT_GROUPING_KEY = 'all:shootGrouping';
const AUTO_HASH_KEY = 'all:autoHash';
const SYNC_LOCK_BASE = 'syncLock';
const CLEAR_GEN_BASE = 'clearGen';
const SYNC_LOCK_TTL_MS = 2 * 60 * 1000;
export const PARTIAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type ShootGroupingMode = 'date' | 'similarity';

// Outside the extension (plain `npm run dev`) chrome.storage is unavailable,
// so fall back to localStorage to keep the UI usable while developing.
const hasChromeStorage = () =>
  typeof chrome !== 'undefined' && !!chrome.storage?.local;

const readRaw = async <T>(key: string): Promise<T | null> => {
  if (hasChromeStorage()) {
    const stored = await chrome.storage.local.get(key);
    return (stored[key] as T | undefined) ?? null;
  }
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
};

const writeRaw = async (key: string, value: unknown): Promise<void> => {
  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [key]: value });
    return;
  }
  localStorage.setItem(key, JSON.stringify(value));
};

const removeRaw = async (keys: string[]): Promise<void> => {
  if (hasChromeStorage()) {
    await chrome.storage.local.remove(keys);
  }
  try {
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    // Storage unavailable.
  }
};

/**
 * Reads a stock-scoped value. For Shutterstock, seamlessly falls back to the
 * legacy unprefixed key so existing data saved before multi-stock support is kept.
 */
const read = async <T>(
  stock: StockId | 'all',
  base: string
): Promise<T | null> => {
  const scoped = await readRaw<T>(`${stock}:${base}`);
  if (scoped !== null || stock !== 'shutterstock') return scoped;
  return readRaw<T>(base);
};

const write = (stock: StockId | 'all', base: string, value: unknown) =>
  writeRaw(`${stock}:${base}`, value);

export const loadDataset = (stock: StockId = 'shutterstock') =>
  read<Dataset>(stock, DATASET_BASE);

export const saveDataset = (
  dataset: Dataset,
  stock: StockId = 'shutterstock'
) => write(stock, DATASET_BASE, dataset);

export const loadManualShoots = async (stock: StockId = 'shutterstock') =>
  (await read<ManualShoot[]>(stock, MANUAL_SHOOTS_BASE)) ?? [];

export const saveManualShoots = (
  shoots: ManualShoot[],
  stock: StockId = 'shutterstock'
) => write(stock, MANUAL_SHOOTS_BASE, shoots);

export const loadShootMerges = async (stock: StockId = 'shutterstock') =>
  (await read<ShootMerges>(stock, SHOOT_MERGES_BASE)) ?? {};

export const saveShootMerges = (
  merges: ShootMerges,
  stock: StockId = 'shutterstock'
) => write(stock, SHOOT_MERGES_BASE, merges);

export const loadShootNames = async (stock: StockId = 'shutterstock') =>
  (await read<ShootNames>(stock, SHOOT_NAMES_BASE)) ?? {};

export const saveShootNames = (
  names: ShootNames,
  stock: StockId = 'shutterstock'
) => write(stock, SHOOT_NAMES_BASE, names);

export const loadHiddenChartYears = async (
  stock: StockId | 'all' = 'shutterstock'
) => (await read<HiddenChartYears>(stock, HIDDEN_CHART_YEARS_BASE)) ?? {};

export const saveHiddenChartYears = (
  hidden: HiddenChartYears,
  stock: StockId | 'all' = 'shutterstock'
) => write(stock, HIDDEN_CHART_YEARS_BASE, hidden);

export const loadSyncCache = async (
  stock: StockId = 'shutterstock'
): Promise<SyncCache> => {
  const stored = await read<SyncCache>(stock, SYNC_CACHE_BASE);
  if (stored?.version === 1 && stored.months) return stored;
  return { version: 1, months: {} };
};

export const saveSyncCache = (
  cache: SyncCache,
  stock: StockId = 'shutterstock'
) => write(stock, SYNC_CACHE_BASE, cache);

export const loadPartialSync = <T>(stock: StockId) =>
  read<T>(stock, PARTIAL_SYNC_BASE);

export const savePartialSync = <T>(stock: StockId, state: T) =>
  write(stock, PARTIAL_SYNC_BASE, state);

export const clearPartialSync = (stock: StockId) =>
  removeRaw([stockKey(stock, PARTIAL_SYNC_BASE)]);

/** Returns true only when a partial sync checkpoint is fresh and contains saved progress. */
export const isUsablePartialSync = (raw: unknown): boolean => {
  if (!raw || typeof raw !== 'object') return false;
  const p = raw as Record<string, unknown>;
  if (
    typeof p.updatedAt !== 'number' ||
    Date.now() - p.updatedAt >= PARTIAL_TTL_MS
  ) {
    return false;
  }
  if (
    Array.isArray(p.photoPagesDone) &&
    (p.photoPagesDone.length > 0 ||
      (Array.isArray(p.videoPagesDone) && p.videoPagesDone.length > 0) ||
      (p.monthAggregates &&
        typeof p.monthAggregates === 'object' &&
        Object.keys(p.monthAggregates as object).length > 0) ||
      Boolean(p.portfolioComplete))
  ) {
    return true;
  }
  if (
    typeof p.portfolioPagesDone === 'number' &&
    (p.portfolioPagesDone > 0 || Boolean(p.portfolioComplete))
  ) {
    return true;
  }
  if (
    (typeof p.espDownloadPagesDone === 'number' &&
      p.espDownloadPagesDone > 0) ||
    (Array.isArray(p.batchIdsDone) && p.batchIdsDone.length > 0) ||
    Boolean(p.espDownloadsComplete) ||
    Boolean(p.portfolioComplete)
  ) {
    return true;
  }
  return false;
};

type SyncLockEntry = { ownerId: string; updatedAt: number };

export const acquireSyncLock = async (
  stock: StockId,
  ownerId: string
): Promise<boolean> => {
  const key = stockKey(stock, SYNC_LOCK_BASE);
  const existing = await readRaw<SyncLockEntry>(key);
  const now = Date.now();
  if (
    existing &&
    existing.ownerId !== ownerId &&
    now - existing.updatedAt < SYNC_LOCK_TTL_MS
  ) {
    return false;
  }
  await writeRaw(key, { ownerId, updatedAt: now } satisfies SyncLockEntry);
  const confirm = await readRaw<SyncLockEntry>(key);
  return confirm?.ownerId === ownerId;
};

export const refreshSyncLock = async (
  stock: StockId,
  ownerId: string
): Promise<void> => {
  const key = stockKey(stock, SYNC_LOCK_BASE);
  const existing = await readRaw<SyncLockEntry>(key);
  if (!existing || existing.ownerId === ownerId) {
    await writeRaw(key, {
      ownerId,
      updatedAt: Date.now(),
    } satisfies SyncLockEntry);
  }
};

export const releaseSyncLock = async (
  stock: StockId,
  ownerId: string
): Promise<void> => {
  const key = stockKey(stock, SYNC_LOCK_BASE);
  const existing = await readRaw<SyncLockEntry>(key);
  if (existing?.ownerId === ownerId) {
    await removeRaw([key]);
  }
};

export const getClearGeneration = async (stock: StockId): Promise<number> =>
  (await readRaw<number>(stockKey(stock, CLEAR_GEN_BASE))) ?? 0;

export const clearGenerationKey = (stock: StockId) =>
  stockKey(stock, CLEAR_GEN_BASE);

const bumpClearGeneration = async (stock: StockId): Promise<void> => {
  const current = await getClearGeneration(stock);
  await writeRaw(stockKey(stock, CLEAR_GEN_BASE), current + 1);
};

export const loadImageHashes = async (): Promise<
  Record<string, ImageFingerprint>
> => (await readRaw<Record<string, ImageFingerprint>>(IMAGE_HASHES_KEY)) ?? {};

export const saveImageHashes = (hashes: Record<string, ImageFingerprint>) =>
  writeRaw(IMAGE_HASHES_KEY, hashes);

export const mergeImageHashes = async (
  entries: Record<string, ImageFingerprint>
): Promise<Record<string, ImageFingerprint>> => {
  const latest = await loadImageHashes();
  const merged = { ...latest, ...entries };
  await writeRaw(IMAGE_HASHES_KEY, merged);
  return merged;
};

export const loadAssetMatchOverrides =
  async (): Promise<AssetMatchOverrides> => {
    const stored = await readRaw<AssetMatchOverrides>(
      ASSET_MATCH_OVERRIDES_KEY
    );
    return {
      links: Array.isArray(stored?.links) ? stored.links : [],
      unlinks: Array.isArray(stored?.unlinks) ? stored.unlinks : [],
    };
  };

export const saveAssetMatchOverrides = (overrides: AssetMatchOverrides) =>
  writeRaw(ASSET_MATCH_OVERRIDES_KEY, overrides);

export const loadShootGrouping =
  async (): Promise<ShootGroupingMode | null> => {
    const stored = await readRaw<string>(SHOOT_GROUPING_KEY);
    return stored === 'date' || stored === 'similarity' ? stored : null;
  };

export const saveShootGrouping = (mode: ShootGroupingMode | null) =>
  mode === null
    ? removeRaw([SHOOT_GROUPING_KEY])
    : writeRaw(SHOOT_GROUPING_KEY, mode);

export const loadAutoHash = async (): Promise<boolean> => {
  const stored = await readRaw<boolean>(AUTO_HASH_KEY);
  return stored !== false;
};

export const saveAutoHash = (enabled: boolean) =>
  writeRaw(AUTO_HASH_KEY, enabled);

export const loadAllDatasets = async (): Promise<
  Partial<Record<StockId, Dataset>>
> => {
  const entries = await Promise.all(
    STOCK_IDS.map(async (id) => [id, await loadDataset(id)] as const)
  );
  const result: Partial<Record<StockId, Dataset>> = {};
  for (const [id, data] of entries) {
    if (data) result[id] = data;
  }
  return result;
};

export type CachedAssetMeta = {
  createdAt: string | null;
  thumbUrl: string;
  headline?: string;
  url?: string;
};

export const loadIstockAssetMeta = async () =>
  (await read<Record<string, CachedAssetMeta>>('istock', ASSET_META_BASE)) ??
  {};

export const saveIstockAssetMeta = (meta: Record<string, CachedAssetMeta>) =>
  write('istock', ASSET_META_BASE, meta);

/** Removes all stored data for a single microstock. */
export const clearStockData = async (stock: StockId): Promise<void> => {
  const bases = [
    DATASET_BASE,
    MANUAL_SHOOTS_BASE,
    SHOOT_MERGES_BASE,
    SHOOT_NAMES_BASE,
    HIDDEN_CHART_YEARS_BASE,
    SYNC_CACHE_BASE,
    PARTIAL_SYNC_BASE,
    ASSET_META_BASE,
  ];
  const keys = bases.map((b) => stockKey(stock, b));
  if (stock === 'shutterstock') keys.push(...bases);
  await removeRaw(keys);
  await bumpClearGeneration(stock);
};

/**
 * Removes everything the extension keeps in this browser across all
 * microstocks: synced data, cache, own shoots, renames, joins, hidden chart
 * years, and the theme / language choice.
 */
export const clearAllData = async (): Promise<void> => {
  const gens = await Promise.all(
    STOCK_IDS.map(async (id) => [id, await getClearGeneration(id)] as const)
  );
  if (hasChromeStorage()) await chrome.storage.local.clear();
  try {
    localStorage.clear();
  } catch {
    // Nothing stored there, or storage unavailable.
  }
  await Promise.all(
    gens.map(([id, g]) => writeRaw(stockKey(id, CLEAR_GEN_BASE), g + 1))
  );
};
