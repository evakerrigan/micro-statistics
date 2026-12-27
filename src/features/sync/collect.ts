import {
  avgDelayMs,
  type SessionOptions,
  SHUTTERSTOCK_REQUEST_DELAY,
} from '@/lib/request-pacing';
import {
  openShutterstockSession,
  ShutterstockFormatError,
} from '@/lib/shutterstock-client';
import { logSyncEvent } from '@/lib/sync-log';
import {
  loadPartialSync,
  loadSyncCache,
  savePartialSync,
  saveSyncCache,
} from '@/lib/storage';
import type {
  CachedAssetSale,
  CachedDaySales,
  Dataset,
  MediaKind,
  PortfolioItem,
  Product,
  Sale,
  Shoot,
  SyncCache,
} from '@/types/shutterstock';
import {
  type AggregateDay,
  type AssetLicense,
  assetPublicUrl,
  fetchCurrentUser,
  fetchDayMediaStats,
  fetchEarningsGraph,
  fetchEarningsSummary,
  fetchMediaSummary,
  fetchMonthAggregate,
  fetchPortfolioPage,
  type GraphMonth,
  isAssetLicense,
  isReferralLicense,
  PORTFOLIO_PAGE_SIZE,
  roundMoney,
} from './api/shutterstock-api';

export type SyncStep = 'connect' | 'portfolio' | 'months' | 'sales';

export type SyncProgress = {
  step: SyncStep;
  done: number;
  total: number;
  /** Average milliseconds per request for ETA calculation. */
  avgRequestMs?: number;
};

type OnProgress = (progress: SyncProgress) => void;

const MAX_PORTFOLIO_PAGES = 5000;
const CONCURRENCY = 1;
const CHECKPOINT_EVERY = 10;
const PARTIAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SHUTTERSTOCK_AVG_REQ_MS = avgDelayMs(SHUTTERSTOCK_REQUEST_DELAY) + 350;

type ShutterstockPartialSync = {
  updatedAt: number;
  accountId?: string;
  photoPagesDone: number[];
  photoItems: PortfolioItem[];
  photoTotal?: number;
  photoHeadIds?: string[];
  videoPagesDone: number[];
  videoItems: PortfolioItem[];
  videoTotal?: number;
  videoHeadIds?: string[];
  portfolioComplete?: boolean;
  monthAggregates: Record<string, AggregateDay[]>;
  monthSignatures?: Record<string, string>;
};

const monthKeyOf = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

const addDaysIso = (d: Date, delta: number) => {
  const copy = new Date(d);
  copy.setDate(copy.getDate() + delta);
  return copy.toISOString().slice(0, 10);
};

/** Runs async work over `items` with bounded concurrency. */
const runPool = async <T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
) => {
  let next = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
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

const fetchMediaPortfolio = async (
  session: Awaited<ReturnType<typeof openShutterstockSession>>,
  mediaType: MediaKind,
  expectedTotal: number,
  savedItems: PortfolioItem[],
  savedPagesDone: number[],
  savedTotal: number | undefined,
  savedHeadIds: string[] | undefined,
  onCheckpoint: (
    items: PortfolioItem[],
    pagesDone: number[],
    total: number,
    headIds: string[]
  ) => Promise<void>,
  onMemoryUpdate: (
    items: PortfolioItem[],
    pagesDone: number[],
    total: number,
    headIds: string[]
  ) => void,
  onPageDone: (totalKnownPages: number, pagesDoneCount: number) => void
): Promise<PortfolioItem[]> => {
  if (expectedTotal === 0) return [];
  const byId = new Map<string, PortfolioItem>(
    savedItems.map((item) => [item.id, item])
  );
  const doneSet = new Set<number>(savedPagesDone);

  let total = savedTotal ?? expectedTotal;
  let headIds = savedHeadIds ?? [];
  const isResuming = doneSet.size > 0;
  if (!doneSet.has(1) || isResuming) {
    const first = await fetchPortfolioPage(session, mediaType, 1);
    const newHeadIds = first.items.slice(0, 5).map((item) => item.id);
    const newTotal = first.total ?? expectedTotal;
    if (expectedTotal > 0 && first.items.length === 0 && newTotal > 0) {
      throw new ShutterstockFormatError(
        `empty ${mediaType} portfolio page 1 despite expectedTotal=${newTotal}`
      );
    }
    const drifted =
      isResuming &&
      (newTotal !== total ||
        newHeadIds.length !== headIds.length ||
        newHeadIds.some((id, idx) => id !== headIds[idx]));
    if (drifted) {
      doneSet.clear();
    }
    for (const item of first.items) byId.set(item.id, item);
    total = newTotal;
    headIds = newHeadIds;
    doneSet.add(1);
    onMemoryUpdate([...byId.values()], [...doneSet], total, headIds);
    if (first.items.length === 0) {
      await onCheckpoint([...byId.values()], [...doneSet], total, headIds);
      onPageDone(1, doneSet.size);
      return [...byId.values()];
    }
  }

  const pageCount = Math.min(
    MAX_PORTFOLIO_PAGES,
    Math.max(1, Math.ceil(total / PORTFOLIO_PAGE_SIZE))
  );
  onPageDone(pageCount, doneSet.size);

  const remainingPages = Array.from(
    { length: pageCount },
    (_, i) => i + 1
  ).filter((p) => !doneSet.has(p));

  if (remainingPages.length > 0) {
    let sinceSave = 0;
    await runPool(remainingPages, CONCURRENCY, async (page) => {
      const res = await fetchPortfolioPage(session, mediaType, page);
      if (res.items.length === 0 && byId.size < total) {
        throw new ShutterstockFormatError(
          `empty ${mediaType} portfolio page ${page} (${byId.size}/${total})`
        );
      }
      for (const item of res.items) byId.set(item.id, item);
      doneSet.add(page);
      sinceSave += 1;
      onMemoryUpdate([...byId.values()], [...doneSet], total, headIds);
      onPageDone(pageCount, doneSet.size);
      if (sinceSave >= CHECKPOINT_EVERY) {
        sinceSave = 0;
        await onCheckpoint([...byId.values()], [...doneSet], total, headIds);
      }
    });
  }
  // If pagination with sortOrder=oldest missed items (e.g. unstable tie-breaking
  // on same-day uploads), sweep from sortOrder=newest until we reach `total`
  // or hit 5 consecutive pages with no new items.
  if (byId.size < total && pageCount > 1) {
    const afterOldest = byId.size;
    let consecutiveZeroNew = 0;
    let sinceSave = 0;
    for (let page = 1; page <= pageCount && byId.size < total; page++) {
      const res = await fetchPortfolioPage(session, mediaType, page, 'newest');
      if (res.items.length === 0) break;
      let added = 0;
      for (const item of res.items) {
        if (!byId.has(item.id)) added += 1;
        byId.set(item.id, item);
      }
      consecutiveZeroNew = added === 0 ? consecutiveZeroNew + 1 : 0;
      onMemoryUpdate([...byId.values()], [...doneSet], total, headIds);
      sinceSave += 1;
      if (sinceSave >= CHECKPOINT_EVERY) {
        sinceSave = 0;
        await onCheckpoint([...byId.values()], [...doneSet], total, headIds);
      }
      if (consecutiveZeroNew >= 5) break;
    }
    logSyncEvent(
      `${mediaType} newest sweep: ${afterOldest} -> ${byId.size}/${total}`,
      'shutterstock',
      'portfolio'
    );
  }

  if (byId.size < total - 5) {
    logSyncEvent(
      `incomplete ${mediaType} portfolio: ${byId.size}/${total}`,
      'shutterstock',
      'portfolio'
    );
  }

  await onCheckpoint([...byId.values()], [...doneSet], total, headIds);
  onPageDone(pageCount, doneSet.size);
  return [...byId.values()];
};

const fetchFullPortfolio = async (
  session: Awaited<ReturnType<typeof openShutterstockSession>>,
  photoExpected: number,
  videoExpected: number,
  partial: ShutterstockPartialSync,
  savePartial: () => Promise<void>,
  markDirty: () => void,
  onProgress: OnProgress
): Promise<PortfolioItem[]> => {
  if (partial.portfolioComplete) {
    const merged = new Map<string, PortfolioItem>();
    for (const item of [...partial.photoItems, ...partial.videoItems]) {
      merged.set(item.id, item);
    }
    return [...merged.values()];
  }

  let photoPages = Math.max(
    1,
    Math.ceil(
      (partial.photoTotal ?? Math.max(1, photoExpected)) / PORTFOLIO_PAGE_SIZE
    )
  );
  let videoPages =
    videoExpected > 0
      ? Math.max(
          1,
          Math.ceil((partial.videoTotal ?? videoExpected) / PORTFOLIO_PAGE_SIZE)
        )
      : 0;
  let done = partial.photoPagesDone.length + partial.videoPagesDone.length;
  onProgress({
    step: 'portfolio',
    done,
    total: Math.max(done, photoPages + videoPages),
    avgRequestMs: SHUTTERSTOCK_AVG_REQ_MS,
  });

  const photos = await fetchMediaPortfolio(
    session,
    'photo',
    Math.max(1, photoExpected),
    partial.photoItems,
    partial.photoPagesDone,
    partial.photoTotal,
    partial.photoHeadIds,
    async (items, pagesDone, total, headIds) => {
      partial.photoItems = items;
      partial.photoPagesDone = pagesDone;
      partial.photoTotal = total;
      partial.photoHeadIds = headIds;
      await savePartial();
    },
    (items, pagesDone, total, headIds) => {
      partial.photoItems = items;
      partial.photoPagesDone = pagesDone;
      partial.photoTotal = total;
      partial.photoHeadIds = headIds;
      markDirty();
    },
    (actualPages, pagesDoneCount) => {
      photoPages = actualPages;
      done = pagesDoneCount + partial.videoPagesDone.length;
      onProgress({
        step: 'portfolio',
        done,
        total: Math.max(done, photoPages + videoPages),
        avgRequestMs: SHUTTERSTOCK_AVG_REQ_MS,
      });
    }
  );
  const videos = await fetchMediaPortfolio(
    session,
    'video',
    videoExpected,
    partial.videoItems,
    partial.videoPagesDone,
    partial.videoTotal,
    partial.videoHeadIds,
    async (items, pagesDone, total, headIds) => {
      partial.videoItems = items;
      partial.videoPagesDone = pagesDone;
      partial.videoTotal = total;
      partial.videoHeadIds = headIds;
      await savePartial();
    },
    (items, pagesDone, total, headIds) => {
      partial.videoItems = items;
      partial.videoPagesDone = pagesDone;
      partial.videoTotal = total;
      partial.videoHeadIds = headIds;
      markDirty();
    },
    (actualPages, pagesDoneCount) => {
      videoPages = actualPages;
      done = partial.photoPagesDone.length + pagesDoneCount;
      onProgress({
        step: 'portfolio',
        done,
        total: Math.max(done, photoPages + videoPages),
        avgRequestMs: SHUTTERSTOCK_AVG_REQ_MS,
      });
    }
  );

  partial.portfolioComplete = true;
  await savePartial();

  const merged = new Map<string, PortfolioItem>();
  for (const item of [...photos, ...videos]) merged.set(item.id, item);
  return [...merged.values()];
};

/**
 * Collects the user's Shutterstock portfolio (photos + videos) and full
 * daily/monthly sales history using incremental caching in `syncCache`.
 */
export const collectDataset = async (
  onProgress: OnProgress,
  _previous: Dataset | null,
  sessionOptions?: SessionOptions
): Promise<Dataset> => {
  void _previous;
  onProgress({
    step: 'connect',
    done: 0,
    total: 1,
    avgRequestMs: SHUTTERSTOCK_AVG_REQ_MS,
  });
  const session = await openShutterstockSession(sessionOptions);
  let partialDirty = false;
  let cacheDirty = false;
  let cache: SyncCache = { version: 1, months: {} };
  let partial: ShutterstockPartialSync = {
    updatedAt: Date.now(),
    photoPagesDone: [],
    photoItems: [],
    videoPagesDone: [],
    videoItems: [],
    monthAggregates: {},
  };
  const persistPartial = async () => {
    partial.updatedAt = Date.now();
    await savePartialSync('shutterstock', partial);
    partialDirty = false;
  };

  try {
    cache = await loadSyncCache('shutterstock');
    const storedPartial =
      await loadPartialSync<ShutterstockPartialSync>('shutterstock');
    if (
      storedPartial &&
      Date.now() - storedPartial.updatedAt < PARTIAL_TTL_MS
    ) {
      partial = storedPartial;
    }
    const now = new Date();
    const user = await fetchCurrentUser(session);
    if (cache.accountId && cache.accountId !== user.accountId) {
      cache = { version: 1, accountId: user.accountId, months: {} };
      cacheDirty = true;
    } else if (cache.accountId !== user.accountId) {
      cache.accountId = user.accountId;
      cacheDirty = true;
    }
    if (partial.accountId && partial.accountId !== user.accountId) {
      partial = {
        updatedAt: Date.now(),
        accountId: user.accountId,
        photoPagesDone: [],
        photoItems: [],
        videoPagesDone: [],
        videoItems: [],
        monthAggregates: {},
      };
    } else {
      partial.accountId = user.accountId;
    }
    const summary = await fetchEarningsSummary(session);
    const mediaSummary = await fetchMediaSummary(session);
    const graphMonths = await fetchEarningsGraph(session, user.createTime, now);

    const portfolio = await fetchFullPortfolio(
      session,
      mediaSummary.photoCount,
      mediaSummary.videoCount,
      partial,
      persistPartial,
      () => {
        partialDirty = true;
      },
      onProgress
    );
    partialDirty = true;

    const currentMonth = monthKeyOf(now);
    const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const previousMonth = monthKeyOf(prevDate);
    const recentCutoff = addDaysIso(now, -3);

    const activeMonths: GraphMonth[] = graphMonths.filter(
      (m) => m.total !== 0 || m.count > 0 || m.countWithReferrals > 0
    );
    if (!activeMonths.some((m) => m.month === currentMonth)) {
      activeMonths.push({
        month: currentMonth,
        total: 0,
        count: 0,
        countWithReferrals: 0,
        categories: [],
        signature: 'current',
      });
    }

    // 1. Fetch daily aggregates only for open or changed months.
    const monthsToFetch = activeMonths.filter((m) => {
      const isOpen = m.month >= previousMonth;
      const cached = cache.months[m.month];
      return isOpen || !cached || cached.signature !== m.signature;
    });

    const fetchedAggregates = new Map<string, AggregateDay[]>(
      Object.entries(partial.monthAggregates)
    );
    const savedSignatures = partial.monthSignatures ?? {};
    const pendingMonths = monthsToFetch.filter((gm) => {
      const isOpen = gm.month >= previousMonth;
      if (!fetchedAggregates.has(gm.month)) return true;
      if (savedSignatures[gm.month] !== gm.signature) return true;
      // Open months can change between pauses without changing a prior signature.
      return isOpen && savedSignatures[gm.month] === undefined;
    });
    if (pendingMonths.length > 0) {
      let monthsDone = monthsToFetch.length - pendingMonths.length;
      onProgress({
        step: 'months',
        done: monthsDone,
        total: monthsToFetch.length,
        avgRequestMs: SHUTTERSTOCK_AVG_REQ_MS,
      });
      await runPool(pendingMonths, CONCURRENCY, async (gm) => {
        const [year, month] = gm.month.split('-').map(Number);
        const days = await fetchMonthAggregate(session, year, month);
        fetchedAggregates.set(gm.month, days);
        partial.monthAggregates[gm.month] = days;
        partial.monthSignatures = {
          ...(partial.monthSignatures ?? {}),
          [gm.month]: gm.signature,
        };
        partialDirty = true;
        monthsDone += 1;
        onProgress({
          step: 'months',
          done: monthsDone,
          total: monthsToFetch.length,
          avgRequestMs: SHUTTERSTOCK_AVG_REQ_MS,
        });
        if (monthsDone % CHECKPOINT_EVERY === 0) {
          await persistPartial();
        }
      });
    }

    // 2. Determine which individual days need `media_stats/day` calls.
    type DayJob = {
      monthKey: string;
      day: AggregateDay;
    };
    const dayJobs: DayJob[] = [];
    const pendingPerMonth = new Map<string, number>();

    for (const gm of activeMonths) {
      const days = fetchedAggregates.get(gm.month);
      if (!days) continue;
      const existingDays = cache.months[gm.month]?.days ?? {};
      const nextDays: Record<string, CachedDaySales> = {};
      let pending = 0;

      for (const day of days) {
        const cached = existingDays[day.date];
        const isRecent = day.date >= recentCutoff;
        const cacheMatches =
          cached &&
          !isRecent &&
          cached.earnings === day.earnings &&
          cached.downloads === day.downloads &&
          cached.assetKey === day.assetKey;

        if (cacheMatches) {
          nextDays[day.date] = cached;
        } else if (!day.assetKey) {
          nextDays[day.date] = buildNonAssetDayCache(day);
          cacheDirty = true;
        } else {
          // Preserve any partial prior day while pending, and keep signature
          // empty until every pending day in this month finishes.
          if (cached) nextDays[day.date] = cached;
          dayJobs.push({ monthKey: gm.month, day });
          pending += 1;
        }
      }

      // Safety net if `graph` reports earnings for a month whose `aggregate`
      // omitted a non-asset category (e.g., referrals on an older month).
      const daysSum = days.reduce(
        (sum, d) => sum + d.categories.reduce((s, c) => s + c.earnings, 0),
        0
      );
      const monthDiff = roundMoney(gm.total - daysSum);
      const monthAdjustment: Sale | undefined =
        Math.abs(monthDiff) >= 0.005
          ? {
              date: `${gm.month}-01`,
              amount: monthDiff,
              count: 0,
              license: findMissingGraphLicense(gm, days) ?? null,
            }
          : undefined;

      pendingPerMonth.set(gm.month, pending);
      cache.months[gm.month] = {
        month: gm.month,
        // Stamp signature immediately only when there are no pending day jobs;
        // otherwise stamp it once the last pending day of the month completes.
        signature: pending === 0 ? gm.signature : '',
        days: nextDays,
        monthAdjustment,
      };
      cacheDirty = true;
    }

    if (dayJobs.length > 0) {
      const graphByMonth = new Map(activeMonths.map((m) => [m.month, m]));
      let daysDone = 0;
      onProgress({
        step: 'sales',
        done: 0,
        total: dayJobs.length,
        avgRequestMs: SHUTTERSTOCK_AVG_REQ_MS,
      });
      await runPool(dayJobs, CONCURRENCY, async ({ monthKey, day }) => {
        const dayEntry = await fetchAndReconcileDay(session, day);
        const monthEntry = cache.months[monthKey];
        const prevOther =
          monthEntry.days[day.date]?.otherRows.filter(
            (r) => r.license === 'referrals' || !isAssetLicense(r.license ?? '')
          ) ?? [];
        // Keep month-level synthetic residual on `-01` if we injected one above.
        const keepMonthResidual =
          day.date.endsWith('-01') &&
          prevOther.length > 0 &&
          !dayEntry.otherRows.length
            ? prevOther.filter(
                (r) => !day.categories.some((c) => c.license === r.license)
              )
            : [];
        monthEntry.days[day.date] = {
          ...dayEntry,
          otherRows: [...dayEntry.otherRows, ...keepMonthResidual],
        };
        const left = (pendingPerMonth.get(monthKey) ?? 1) - 1;
        pendingPerMonth.set(monthKey, left);
        if (left === 0) {
          monthEntry.signature = graphByMonth.get(monthKey)?.signature ?? '';
        }
        cacheDirty = true;
        daysDone += 1;
        onProgress({
          step: 'sales',
          done: daysDone,
          total: dayJobs.length,
          avgRequestMs: SHUTTERSTOCK_AVG_REQ_MS,
        });
        if (daysDone % CHECKPOINT_EVERY === 0) {
          await saveSyncCache(cache, 'shutterstock');
        }
      });
    }

    if (cacheDirty) await saveSyncCache(cache, 'shutterstock');
    partialDirty = false;

    const unpaidBalance =
      summary.unpaidBalance ?? (await session.getUnpaidEarnings());

    return assembleDataset({
      cache,
      activeMonthKeys: activeMonths.map((m) => m.month),
      portfolio,
      shutterstockTotal: summary.total,
      unpaidBalance,
      shutterstockDownloads: summary.count,
      photoCount: mediaSummary.photoCount,
      videoCount: mediaSummary.videoCount,
    });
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
        await saveSyncCache(cache, 'shutterstock');
      } catch {
        // Ignore storage errors while cleaning up.
      }
    }
    await session.close();
  }
};

const findMissingGraphLicense = (
  gm: GraphMonth,
  days: AggregateDay[]
): string | null => {
  const inDays = new Set(
    days.flatMap((d) => d.categories.map((c) => c.license))
  );
  const missing = gm.categories.find(
    (c) => c.total !== 0 && c.license && !inDays.has(c.license)
  );
  return missing?.license ?? null;
};

const buildNonAssetDayCache = (day: AggregateDay): CachedDaySales => ({
  earnings: day.earnings,
  downloads: day.downloads,
  assetKey: day.assetKey,
  assetRows: [],
  otherRows: day.categories.map((c) => ({
    date: day.date,
    amount: roundMoney(c.earnings),
    count: isReferralLicense(c.rawKey) ? 0 : c.downloads,
    license: c.license,
  })),
});

const fetchAndReconcileDay = async (
  session: Awaited<ReturnType<typeof openShutterstockSession>>,
  day: AggregateDay
): Promise<CachedDaySales> => {
  const assetRows: CachedAssetSale[] = [];
  const otherRows: Sale[] = [];

  for (const cat of day.categories) {
    if (!isAssetLicense(cat.license)) {
      otherRows.push({
        date: day.date,
        amount: roundMoney(cat.earnings),
        count: isReferralLicense(cat.rawKey) ? 0 : cat.downloads,
        license: cat.license,
      });
      continue;
    }

    const rows = await fetchDayMediaStats(
      session,
      day.date,
      cat.license as AssetLicense
    );
    let fetchedEarnings = 0;
    let fetchedDownloads = 0;
    for (const r of rows) {
      fetchedEarnings += r.amount;
      fetchedDownloads += r.count;
      assetRows.push({
        mediaId: r.mediaId,
        mediaType: r.mediaType,
        date: r.date,
        amount: r.amount,
        count: r.count,
        license: r.license,
        headline: r.headline,
        thumbUrl: r.thumbUrl,
        uploadDate: r.uploadDate,
      });
    }

    const residualAmount = roundMoney(cat.earnings - fetchedEarnings);
    const residualCount = Math.max(0, cat.downloads - fetchedDownloads);
    if (Math.abs(residualAmount) >= 0.005 || residualCount > 0) {
      otherRows.push({
        date: day.date,
        amount: residualAmount,
        count: residualCount,
        license: cat.license,
      });
    }
  }

  return {
    earnings: day.earnings,
    downloads: day.downloads,
    assetKey: day.assetKey,
    assetRows,
    otherRows,
  };
};

type AssembleInput = {
  cache: SyncCache;
  activeMonthKeys: string[];
  portfolio: PortfolioItem[];
  shutterstockTotal: number;
  unpaidBalance?: number | null;
  shutterstockDownloads: number;
  photoCount: number;
  videoCount: number;
};

export const assembleDataset = ({
  cache,
  activeMonthKeys,
  portfolio,
  shutterstockTotal,
  unpaidBalance = null,
  shutterstockDownloads,
  photoCount,
  videoCount,
}: AssembleInput): Dataset => {
  const portfolioById = new Map(portfolio.map((p) => [p.id, p]));
  const products = new Map<string, Product>();
  const otherSales: Sale[] = [];

  for (const monthKey of activeMonthKeys) {
    const month = cache.months[monthKey];
    if (!month) continue;
    for (const day of Object.values(month.days)) {
      for (const row of day.assetRows) {
        const portfolioItem = portfolioById.get(row.mediaId);
        const mediaType = portfolioItem?.mediaType ?? row.mediaType;
        const existing = products.get(row.mediaId) ?? {
          id: row.mediaId,
          mediaType,
          isIllustration: portfolioItem?.isIllustration,
          headline: portfolioItem?.headline || row.headline,
          createdAt: portfolioItem?.createdAt || row.uploadDate,
          thumbUrl: portfolioItem?.thumbUrl || row.thumbUrl,
          url: assetPublicUrl(row.mediaId, mediaType),
          sales: [],
        };
        existing.sales.push({
          date: row.date,
          amount: row.amount,
          count: row.count,
          license: row.license,
        });
        products.set(row.mediaId, existing);
      }
      for (const other of day.otherRows) {
        otherSales.push(other);
      }
    }
    if (month.monthAdjustment) {
      otherSales.push(month.monthAdjustment);
    }
  }

  // Group all known assets (portfolio + sold deleted assets) by upload date.
  const shootIdsByDate = new Map<string, Set<string>>();
  const addToDate = (date: string | null, id: string) => {
    if (!date) return;
    let set = shootIdsByDate.get(date);
    if (!set) {
      set = new Set<string>();
      shootIdsByDate.set(date, set);
    }
    set.add(id);
  };

  for (const item of portfolio) addToDate(item.createdAt, item.id);
  for (const product of products.values())
    addToDate(product.createdAt, product.id);

  const shoots: Shoot[] = [...shootIdsByDate.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([date, ids]) => ({
      id: date,
      title: date,
      uploadedAt: date,
      photoIds: [...ids],
    }));

  return {
    syncedAt: new Date().toISOString(),
    shutterstockTotal,
    unpaidBalance,
    shutterstockDownloads,
    portfolioSize: photoCount + videoCount || portfolio.length,
    photoCount,
    videoCount,
    portfolio,
    shoots,
    products: [...products.values()],
    otherSales,
  };
};
