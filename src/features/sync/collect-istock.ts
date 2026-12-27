import { stockAssetUrl } from '@/lib/asset-url';
import { openIstockSession } from '@/lib/istock-client';
import {
  avgDelayMs,
  ISTOCK_REQUEST_DELAY,
  type SessionOptions,
  SyncPausedError,
  throwIfAborted,
} from '@/lib/request-pacing';
import {
  type CachedAssetMeta,
  loadIstockAssetMeta,
  loadPartialSync,
  loadSyncCache,
  saveIstockAssetMeta,
  savePartialSync,
  saveSyncCache,
} from '@/lib/storage';
import { logSyncEvent } from '@/lib/sync-log';
import type {
  CachedAssetSale,
  Dataset,
  MediaKind,
  PortfolioItem,
  Product,
  Sale,
  Shoot,
  SyncCache,
} from '@/types/stock';
import {
  type EspBatch,
  type EspDownloadSummary,
  exportStatementTsv,
  fetchAvailableContracts,
  fetchAvailablePeriods,
  fetchEspAdpUrls,
  fetchEspBatchContributions,
  fetchEspBatchesPage,
  fetchEspCurrentUser,
  fetchEspDownloadsPage,
  fetchEspStatsMonths,
  fetchGettyAdpMetadata,
  fetchStatementCarriedForward,
  type GettyTsvRow,
  mediaKindFromGettyType,
  parseGettyTsv,
} from './api/istock-api';
import type { SyncProgress } from './collect';

type OnProgress = (progress: SyncProgress) => void;

const CACHE_SIGNATURE = 'tsv-v3';
const CONCURRENCY = 1;
const CHECKPOINT_EVERY = 10;
const ADP_CHUNK_SIZE = 50;
const PARTIAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ISTOCK_AVG_REQ_MS = avgDelayMs(ISTOCK_REQUEST_DELAY) + 400;

type IstockPartialSync = {
  updatedAt: number;
  accountId?: string;
  espDownloadPagesDone: number;
  espHeadIds?: string[];
  espTotalAssets?: number;
  espDownloads: EspDownloadSummary[];
  espDownloadsComplete?: boolean;
  batchIdsDone: string[];
  metaById: Record<string, AssetMeta>;
};

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const isoToday = (d = new Date()) => d.toISOString().slice(0, 10);

const runPool = async <T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
) => {
  let next = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, Math.max(1, items.length)) },
    async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        await worker(items[index], index);
      }
    }
  );
  await Promise.all(runners);
};

const monthEndIso = (monthKey: string): string => {
  const [y, m] = monthKey.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return `${monthKey}-${String(lastDay).padStart(2, '0')}`;
};

type AssetMeta = {
  id: string;
  mediaType: MediaKind;
  isIllustration?: boolean;
  headline: string;
  createdAt: string | null;
  thumbUrl: string;
  url?: string;
};

/**
 * Collects iStock / Getty Images contributor data by combining:
 * 1. Monthly royalty TSV/CTSV exports from `accountmanagement.gettyimages.com`
 * 2. Download stats, thumbnails, approval dates, ADP URLs & submission batches
 *    from `esp.gettyimages.com`.
 */
export const collectIstockDataset = async (
  onProgress: OnProgress,
  sessionOptions?: SessionOptions
): Promise<Dataset> => {
  onProgress({
    step: 'connect',
    done: 0,
    total: 1,
    avgRequestMs: ISTOCK_AVG_REQ_MS,
  });
  const session = await openIstockSession(sessionOptions);
  let cacheDirty = false;
  let cache: SyncCache = { version: 1, months: {} };
  let partialDirty = false;
  let partial: IstockPartialSync = {
    updatedAt: Date.now(),
    espDownloadPagesDone: 0,
    espDownloads: [],
    batchIdsDone: [],
    metaById: {},
  };
  const persistPartial = async () => {
    partial.updatedAt = Date.now();
    await savePartialSync('istock', partial);
    partialDirty = false;
  };

  try {
    cache = await loadSyncCache('istock');
    const storedPartial = await loadPartialSync<IstockPartialSync>('istock');
    if (
      storedPartial &&
      Date.now() - storedPartial.updatedAt < PARTIAL_TTL_MS
    ) {
      partial = storedPartial;
    }

    const espUser = await fetchEspCurrentUser(session);
    const espAccountId = espUser.vendorId || espUser.integrationId || undefined;
    if (espAccountId && cache.accountId && cache.accountId !== espAccountId) {
      cache = { version: 1, accountId: espAccountId, months: {} };
      cacheDirty = true;
    } else if (espAccountId && cache.accountId !== espAccountId) {
      cache.accountId = espAccountId;
      cacheDirty = true;
    }
    if (
      espAccountId &&
      partial.accountId &&
      partial.accountId !== espAccountId
    ) {
      partial = {
        updatedAt: Date.now(),
        accountId: espAccountId,
        espDownloadPagesDone: 0,
        espDownloads: [],
        batchIdsDone: [],
        metaById: {},
      };
    } else if (espAccountId) {
      partial.accountId = espAccountId;
    }

    const today = isoToday();

    // 1. Monthly royalty statements (with incremental cache for closed months)
    const periods = await fetchAvailablePeriods(session);
    logSyncEvent(`periods=${periods.length}`, 'istock', 'months');
    const latestPeriodKey =
      periods.length > 0 ? periods[periods.length - 1].monthKey : '';

    const tsvAssetRows: CachedAssetSale[] = [];
    const otherSales: Sale[] = [];

    onProgress({
      step: 'months',
      done: 0,
      total: Math.max(1, periods.length),
      avgRequestMs: ISTOCK_AVG_REQ_MS,
    });

    for (let i = 0; i < periods.length; i++) {
      const period = periods[i];
      const cached = cache.months[period.monthKey];
      const canUseCache =
        cached &&
        cached.signature === CACHE_SIGNATURE &&
        period.monthKey !== latestPeriodKey;

      if (canUseCache) {
        for (const day of Object.values(cached.days)) {
          tsvAssetRows.push(...day.assetRows);
          otherSales.push(...day.otherRows);
        }
        onProgress({
          step: 'months',
          done: i + 1,
          total: periods.length,
          avgRequestMs: ISTOCK_AVG_REQ_MS,
        });
        continue;
      }

      const contracts = await fetchAvailableContracts(session, period.value);
      const targets =
        contracts.length > 0
          ? contracts
          : [
              {
                id: '',
                description: 'All',
                hasConnectSales: false,
                formValue: '',
              },
            ];

      const monthRows: GettyTsvRow[] = [];
      for (const contract of targets) {
        const tsvText = await exportStatementTsv(
          session,
          period.year,
          period.month,
          contract.formValue,
          'tsv'
        );
        monthRows.push(...parseGettyTsv(tsvText));

        if (contract.hasConnectSales) {
          const ctsvText = await exportStatementTsv(
            session,
            period.year,
            period.month,
            contract.formValue,
            'ctsv'
          );
          monthRows.push(...parseGettyTsv(ctsvText));
        }
      }

      const assetRows: CachedAssetSale[] = [];
      const monthOther: Sale[] = [];
      let earnings = 0;
      let downloads = 0;

      for (const row of monthRows) {
        const count = row.grossRoyaltyUsd < 0 ? 0 : 1;
        earnings += row.grossRoyaltyUsd;
        downloads += count;

        if (!row.assetId || !/^\d+$/.test(row.assetId)) {
          monthOther.push({
            date: row.salesDate,
            amount: round6(row.grossRoyaltyUsd),
            count,
            license: row.license,
          });
          continue;
        }

        assetRows.push({
          mediaId: row.assetId,
          mediaType: row.mediaType,
          date: row.salesDate,
          amount: round6(row.grossRoyaltyUsd),
          count,
          license: row.license,
          headline: row.headline,
          thumbUrl: '',
          uploadDate: row.isIllustration ? 'illustration' : null,
        });
      }

      cache.months[period.monthKey] = {
        month: period.monthKey,
        signature: CACHE_SIGNATURE,
        days: {
          '01': {
            earnings: round6(earnings),
            downloads,
            assetKey: '',
            assetRows,
            otherRows: monthOther,
          },
        },
      };
      cacheDirty = true;

      tsvAssetRows.push(...assetRows);
      otherSales.push(...monthOther);

      if ((i + 1) % CHECKPOINT_EVERY === 0) {
        await saveSyncCache(cache, 'istock');
        cacheDirty = false;
      }

      onProgress({
        step: 'months',
        done: i + 1,
        total: periods.length,
        avgRequestMs: ISTOCK_AVG_REQ_MS,
      });
    }

    if (cacheDirty) {
      await saveSyncCache(cache, 'istock');
      cacheDirty = false;
    }

    // 2. ESP portfolio metadata (downloads_for_search + submission_batches)
    onProgress({
      step: 'portfolio',
      done: 0,
      total: 1,
      avgRequestMs: ISTOCK_AVG_REQ_MS,
    });
    const espMonths = await fetchEspStatsMonths(session);

    const metaById = new Map<string, AssetMeta>(
      Object.entries(partial.metaById)
    );

    // 2a. All-time ESP downloads_for_search for thumbnails + ApprovalDate
    const allEspDownloads: EspDownloadSummary[] = [...partial.espDownloads];
    if (!partial.espDownloadsComplete) {
      let startPage = Math.max(1, partial.espDownloadPagesDone + 1);
      if (partial.espDownloadPagesDone > 0) {
        const page1 = await fetchEspDownloadsPage(
          session,
          '2018-01-01',
          today,
          1,
          100
        );
        const newHeadIds = page1.items
          .slice(0, 5)
          .map((i) => i.MasterId ?? '')
          .filter(Boolean);
        const oldHeadIds = partial.espHeadIds ?? [];
        const drifted =
          page1.totalAssets !== (partial.espTotalAssets ?? page1.totalAssets) ||
          newHeadIds.length !== oldHeadIds.length ||
          newHeadIds.some((id, idx) => id !== oldHeadIds[idx]);
        if (drifted) {
          allEspDownloads.push(...page1.items);
          partial.espDownloads = allEspDownloads;
          partial.espDownloadPagesDone = 1;
          partial.espHeadIds = newHeadIds;
          partial.espTotalAssets = page1.totalAssets;
          partialDirty = true;
          startPage = 2;
        }
      }
      const firstDownloadsPage = await fetchEspDownloadsPage(
        session,
        '2018-01-01',
        today,
        startPage,
        100
      );
      if (startPage === 1) {
        partial.espHeadIds = firstDownloadsPage.items
          .slice(0, 5)
          .map((i) => i.MasterId ?? '')
          .filter(Boolean);
        partial.espTotalAssets = firstDownloadsPage.totalAssets;
      }
      const totalDownloadPages = Math.max(
        1,
        Math.ceil(firstDownloadsPage.totalAssets / 100)
      );
      if (firstDownloadsPage.items.length > 0) {
        allEspDownloads.push(...firstDownloadsPage.items);
        partial.espDownloads = allEspDownloads;
        partial.espDownloadPagesDone = startPage;
        partialDirty = true;
      }
      onProgress({
        step: 'portfolio',
        done: startPage,
        total: Math.max(startPage, totalDownloadPages),
        avgRequestMs: ISTOCK_AVG_REQ_MS,
      });

      if (firstDownloadsPage.items.length > 0) {
        for (let page = startPage + 1; page <= totalDownloadPages; page++) {
          const res = await fetchEspDownloadsPage(
            session,
            '2018-01-01',
            today,
            page,
            100
          );
          allEspDownloads.push(...res.items);
          partial.espDownloads = allEspDownloads;
          partial.espDownloadPagesDone = page;
          partialDirty = true;
          onProgress({
            step: 'portfolio',
            done: page,
            total: Math.max(page, totalDownloadPages),
            avgRequestMs: ISTOCK_AVG_REQ_MS,
          });
          if (page % CHECKPOINT_EVERY === 0) {
            await persistPartial();
          }
          if (res.items.length === 0) break;
        }
      }
      partial.espDownloadsComplete = true;
      await persistPartial();
    }

    for (const item of allEspDownloads) {
      if (!item.MasterId) continue;
      const { mediaType, isIllustration } = mediaKindFromGettyType(
        item.ContentType ?? ''
      );
      const existing = metaById.get(item.MasterId);
      const approvalDate = item.ApprovalDate
        ? item.ApprovalDate.slice(0, 10)
        : null;
      if (existing) {
        if (!existing.createdAt && approvalDate)
          existing.createdAt = approvalDate;
        if (!existing.thumbUrl && item.ThumbnailUrl) {
          existing.thumbUrl = item.ThumbnailUrl;
        }
        if (isIllustration) existing.isIllustration = true;
      } else {
        metaById.set(item.MasterId, {
          id: item.MasterId,
          mediaType,
          isIllustration: isIllustration || undefined,
          headline: '',
          createdAt: approvalDate,
          thumbUrl: item.ThumbnailUrl ?? '',
        });
      }
    }

    // 2b. ESP submission batches for full recent portfolio + headlines
    if (espUser.integrationId) {
      const batches: EspBatch[] = [];
      const firstBatchPage = await fetchEspBatchesPage(
        session,
        espUser.integrationId,
        '2015-01-01',
        today,
        1,
        50
      );
      batches.push(...firstBatchPage.items);
      const totalBatchPages = Math.ceil(firstBatchPage.totalItems / 50);
      for (let page = 2; page <= totalBatchPages; page++) {
        const res = await fetchEspBatchesPage(
          session,
          espUser.integrationId,
          '2015-01-01',
          today,
          page,
          50
        );
        batches.push(...res.items);
        if (res.items.length === 0) break;
      }

      const nonEmptyBatches = batches.filter((b) => b.contributions_count > 0);
      const doneBatchSet = new Set(partial.batchIdsDone);
      const pendingBatches = nonEmptyBatches.filter(
        (b) => !doneBatchSet.has(b.id)
      );
      let doneBatches = nonEmptyBatches.length - pendingBatches.length;
      onProgress({
        step: 'portfolio',
        done: doneBatches,
        total: Math.max(1, nonEmptyBatches.length),
        avgRequestMs: ISTOCK_AVG_REQ_MS,
      });

      await runPool(pendingBatches, CONCURRENCY, async (batch) => {
        const contributions = await fetchEspBatchContributions(
          session,
          batch.id
        );
        for (const c of contributions) {
          const masterId = c.master_id ? String(c.master_id).trim() : '';
          if (!masterId) continue;
          const { mediaType, isIllustration } = mediaKindFromGettyType(
            c.esp_media_type ?? ''
          );
          const createdAt =
            (c.published_at || c.submitted_at || c.created_at)?.slice(0, 10) ??
            null;
          const existing = metaById.get(masterId);
          const nextMeta: AssetMeta = {
            id: masterId,
            mediaType: existing?.mediaType ?? mediaType,
            isIllustration:
              existing?.isIllustration ?? (isIllustration || undefined),
            headline:
              c.headline?.trim() || existing?.headline || c.file_name || '',
            createdAt: createdAt ?? existing?.createdAt ?? null,
            thumbUrl: c.thumbnail_url || existing?.thumbUrl || '',
          };
          metaById.set(masterId, nextMeta);
          partial.metaById[masterId] = nextMeta;
        }
        doneBatchSet.add(batch.id);
        partial.batchIdsDone.push(batch.id);
        partialDirty = true;
        doneBatches++;
        onProgress({
          step: 'portfolio',
          done: doneBatches,
          total: nonEmptyBatches.length,
          avgRequestMs: ISTOCK_AVG_REQ_MS,
        });
        if (doneBatches % CHECKPOINT_EVERY === 0) {
          await persistPartial();
        }
      });
    }

    // 3. Pending downloads for months newer than the latest royalty TSV
    const pendingMonths = espMonths.filter((m) => m > latestPeriodKey);
    const pendingSalesByAsset = new Map<string, Sale[]>();

    if (pendingMonths.length > 0) {
      onProgress({ step: 'sales', done: 0, total: pendingMonths.length });
      for (let i = 0; i < pendingMonths.length; i++) {
        const m = pendingMonths[i];
        const fromDate = `${m}-01`;
        const toDate = monthEndIso(m);
        const first = await fetchEspDownloadsPage(
          session,
          fromDate,
          toDate,
          1,
          100
        );
        const pages = Math.max(1, Math.ceil(first.totalAssets / 100));
        const items = [...first.items];
        for (let page = 2; page <= pages; page++) {
          const res = await fetchEspDownloadsPage(
            session,
            fromDate,
            toDate,
            page,
            100
          );
          items.push(...res.items);
          if (res.items.length === 0) break;
        }
        for (const item of items) {
          if (!item.MasterId || item.TotalCount <= 0) continue;
          const { mediaType, isIllustration } = mediaKindFromGettyType(
            item.ContentType ?? ''
          );
          if (!metaById.has(item.MasterId)) {
            metaById.set(item.MasterId, {
              id: item.MasterId,
              mediaType,
              isIllustration: isIllustration || undefined,
              headline: '',
              createdAt: item.ApprovalDate
                ? item.ApprovalDate.slice(0, 10)
                : null,
              thumbUrl: item.ThumbnailUrl ?? '',
            });
          }
          const date = item.LastDownloadDate
            ? item.LastDownloadDate.slice(0, 10)
            : fromDate;
          const list = pendingSalesByAsset.get(item.MasterId) ?? [];
          list.push({
            date,
            amount: 0,
            count: item.TotalCount,
            license: 'istock_pending',
          });
          pendingSalesByAsset.set(item.MasterId, list);
        }
        onProgress({ step: 'sales', done: i + 1, total: pendingMonths.length });
      }
    }

    // 4. Build products map from TSV + pending sales
    const productMap = new Map<string, Product>();

    const ensureProduct = (
      id: string,
      mediaType: MediaKind,
      isIllustration: boolean | undefined,
      headline: string
    ): Product => {
      const existing = productMap.get(id);
      if (existing) {
        if (!existing.headline && headline) existing.headline = headline;
        return existing;
      }
      const meta = metaById.get(id);
      const resolvedMediaType = meta?.mediaType ?? mediaType;
      const created: Product = {
        id,
        mediaType: resolvedMediaType,
        ...(meta?.isIllustration || isIllustration
          ? { isIllustration: true }
          : {}),
        headline: meta?.headline || headline,
        createdAt: meta?.createdAt ?? null,
        thumbUrl: meta?.thumbUrl ?? '',
        url: stockAssetUrl('istock', id, resolvedMediaType),
        sales: [],
      };
      productMap.set(id, created);
      return created;
    };

    for (const row of tsvAssetRows) {
      const product = ensureProduct(
        row.mediaId,
        row.mediaType,
        row.uploadDate === 'illustration' || undefined,
        row.headline
      );
      product.sales.push({
        date: row.date,
        amount: row.amount,
        count: row.count,
        license: row.license,
      });

      if (!metaById.has(row.mediaId)) {
        metaById.set(row.mediaId, {
          id: row.mediaId,
          mediaType: row.mediaType,
          isIllustration: row.uploadDate === 'illustration' || undefined,
          headline: row.headline,
          createdAt: null,
          thumbUrl: '',
        });
      } else {
        const meta = metaById.get(row.mediaId)!;
        if (!meta.headline && row.headline) meta.headline = row.headline;
      }
    }

    for (const [id, sales] of pendingSalesByAsset.entries()) {
      const meta = metaById.get(id);
      const product = ensureProduct(
        id,
        meta?.mediaType ?? 'photo',
        meta?.isIllustration,
        meta?.headline ?? ''
      );
      product.sales.push(...sales);
    }

    // 5. Enrich sold products with public ADP URLs from ESP & cached/public Getty metadata
    const assetMetaCache: Record<string, CachedAssetMeta> =
      await loadIstockAssetMeta();
    let assetMetaVersion = 0;
    let savedAssetMetaVersion = 0;

    for (const [id, prod] of productMap.entries()) {
      const cachedMeta = assetMetaCache[id];
      if (!cachedMeta) continue;
      if (!prod.createdAt && cachedMeta.createdAt) {
        prod.createdAt = cachedMeta.createdAt;
      }
      if (!prod.thumbUrl && cachedMeta.thumbUrl) {
        prod.thumbUrl = cachedMeta.thumbUrl;
      }
      if (!prod.headline && cachedMeta.headline) {
        prod.headline = cachedMeta.headline;
      }
      if (cachedMeta.url) {
        prod.url = cachedMeta.url;
      }
      const existing = metaById.get(id);
      if (existing) {
        if (!existing.createdAt && cachedMeta.createdAt) {
          existing.createdAt = cachedMeta.createdAt;
        }
        if (!existing.thumbUrl && cachedMeta.thumbUrl) {
          existing.thumbUrl = cachedMeta.thumbUrl;
        }
        if (!existing.headline && cachedMeta.headline) {
          existing.headline = cachedMeta.headline;
        }
      }
    }

    const productIds = [...productMap.keys()];
    const gettyUrlsById = new Map<string, string>();
    const totalChunks = Math.max(
      1,
      Math.ceil(productIds.length / ADP_CHUNK_SIZE)
    );
    for (let i = 0; i < productIds.length; i += ADP_CHUNK_SIZE) {
      throwIfAborted(sessionOptions?.signal);
      const chunk = productIds.slice(i, i + ADP_CHUNK_SIZE);
      onProgress({
        step: 'portfolio',
        done: Math.floor(i / ADP_CHUNK_SIZE),
        total: totalChunks,
        avgRequestMs: ISTOCK_AVG_REQ_MS,
      });
      try {
        const adpUrls = await fetchEspAdpUrls(session, chunk);
        for (const [id, urls] of adpUrls.entries()) {
          const prod = productMap.get(id);
          const publicUrl = urls.istockUrl || urls.gettyUrl;
          if (prod && publicUrl) prod.url = publicUrl;
          if (urls.gettyUrl) gettyUrlsById.set(id, urls.gettyUrl);
        }
      } catch (err) {
        if (err instanceof SyncPausedError) throw err;
        // Non-fatal: fallback URL is already set.
      }
    }

    const toEnrich = productIds.filter((id) => {
      const prod = productMap.get(id)!;
      if (prod.createdAt && prod.thumbUrl) return false;
      return gettyUrlsById.has(id);
    });

    if (toEnrich.length > 0) {
      onProgress({ step: 'portfolio', done: 0, total: toEnrich.length });
      let doneEnrich = 0;
      await runPool(toEnrich, 6, async (id) => {
        throwIfAborted(sessionOptions?.signal);
        const gettyUrl = gettyUrlsById.get(id)!;
        const parsed = await fetchGettyAdpMetadata(
          gettyUrl,
          id,
          sessionOptions?.signal
        );
        if (parsed) {
          const prod = productMap.get(id)!;
          if (!prod.createdAt && parsed.createdAt) {
            prod.createdAt = parsed.createdAt;
          }
          if (!prod.thumbUrl && parsed.thumbUrl) {
            prod.thumbUrl = parsed.thumbUrl;
          }
          if (!prod.headline && parsed.headline) {
            prod.headline = parsed.headline;
          }
          const existing = metaById.get(id);
          if (existing) {
            if (!existing.createdAt && parsed.createdAt) {
              existing.createdAt = parsed.createdAt;
            }
            if (!existing.thumbUrl && parsed.thumbUrl) {
              existing.thumbUrl = parsed.thumbUrl;
            }
            if (!existing.headline && parsed.headline) {
              existing.headline = parsed.headline;
            }
          }
          assetMetaCache[id] = {
            createdAt: prod.createdAt,
            thumbUrl: prod.thumbUrl,
            headline: prod.headline,
            url: prod.url,
          };
          assetMetaVersion += 1;
        }
        doneEnrich++;
        if (doneEnrich % 25 === 0 && assetMetaVersion > savedAssetMetaVersion) {
          const targetVer = assetMetaVersion;
          await saveIstockAssetMeta({ ...assetMetaCache });
          savedAssetMetaVersion = Math.max(savedAssetMetaVersion, targetVer);
        }
        onProgress({
          step: 'portfolio',
          done: doneEnrich,
          total: toEnrich.length,
        });
      });
    }

    if (assetMetaVersion > savedAssetMetaVersion) {
      await saveIstockAssetMeta(assetMetaCache);
    }

    // 6. Portfolio & shoots
    const portfolio: PortfolioItem[] = [...metaById.values()].map((m) => ({
      id: m.id,
      mediaType: m.mediaType,
      ...(m.isIllustration ? { isIllustration: true } : {}),
      headline: m.headline,
      createdAt: m.createdAt,
      thumbUrl: m.thumbUrl,
    }));

    const shootMap = new Map<string, string[]>();
    for (const item of portfolio) {
      if (!item.createdAt) continue;
      const list = shootMap.get(item.createdAt) ?? [];
      list.push(item.id);
      shootMap.set(item.createdAt, list);
    }
    const shoots: Shoot[] = [...shootMap.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([date, photoIds]) => ({
        id: date,
        title: date,
        uploadedAt: date,
        photoIds,
      }));

    const products = [...productMap.values()];
    let totalEarned = 0;
    let totalDownloads = 0;
    for (const p of products) {
      for (const s of p.sales) {
        totalEarned += s.amount;
        totalDownloads += s.count;
      }
    }
    for (const s of otherSales) {
      totalEarned += s.amount;
      totalDownloads += s.count;
    }

    const photoCount = portfolio.filter((p) => p.mediaType === 'photo').length;
    const videoCount = portfolio.filter((p) => p.mediaType === 'video').length;

    partialDirty = false;

    let pendingBalance = 0;
    for (const sales of pendingSalesByAsset.values()) {
      for (const s of sales) pendingBalance += s.amount;
    }
    let carriedForward = 0;
    if (periods.length > 0) {
      const latestPeriod = periods[periods.length - 1];
      try {
        const contracts = await fetchAvailableContracts(
          session,
          latestPeriod.value
        );
        for (const contract of contracts) {
          carriedForward += await fetchStatementCarriedForward(
            session,
            latestPeriod.value,
            contract.id
          );
        }
      } catch (err) {
        if (err instanceof SyncPausedError) throw err;
      }
    }

    return {
      syncedAt: new Date().toISOString(),
      shutterstockTotal: round6(totalEarned),
      unpaidBalance: round6(carriedForward + pendingBalance),
      shutterstockDownloads: totalDownloads,
      portfolioSize: portfolio.length,
      photoCount,
      videoCount,
      portfolio,
      shoots,
      products,
      otherSales,
    };
  } finally {
    if (partialDirty) {
      try {
        await persistPartial();
      } catch {
        // Ignore storage errors while cleaning up.
      }
    }
    if (cacheDirty) {
      try {
        await saveSyncCache(cache, 'istock');
      } catch {
        // Ignore storage errors while cleaning up.
      }
    }
    await session.close();
  }
};
