import type { Dataset, Product, StockId } from '@/types/stock';

export type RecentSaleEvent = {
  id: string;
  stock: StockId;
  date: string;
  product: Product | null;
  license: string | null;
  count: number;
  amount: number;
};

const round = (n: number) => Math.round(n * 10000) / 10000;

export const RECENT_SALES_DAYS = 60;

/** Returns an ISO date (`YYYY-MM-DD`) `days` days ago (inclusive of today). */
export const cutoffDateIso = (
  days = RECENT_SALES_DAYS,
  now = new Date()
): string => {
  const d = new Date(now);
  d.setDate(d.getDate() - Math.max(0, days - 1));
  return d.toISOString().slice(0, 10);
};

const monthKeyOf = (year: number, monthIndexZeroBased: number): string => {
  const d = new Date(year, monthIndexZeroBased, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export type TwoMonthsWindow = {
  /** First day of previous month (`YYYY-MM-01`). */
  cutoff: string;
  /** Month keys in descending order: `[currentMonth, previousMonth]`. */
  months: [string, string];
};

/** Returns `[currentMonth, previousMonth]` and the `YYYY-MM-01` cutoff of previous month. */
export const twoMonthsWindow = (now = new Date()): TwoMonthsWindow => {
  const y = now.getFullYear();
  const m = now.getMonth();
  const current = monthKeyOf(y, m);
  const previous = monthKeyOf(y, m - 1);
  return {
    cutoff: `${previous}-01`,
    months: [current, previous],
  };
};

const filterDataset = (
  dataset: Dataset,
  match: (date: string) => boolean
): Dataset => {
  const products: Product[] = [];
  for (const product of dataset.products) {
    const matchedSales = product.sales.filter((s) => match(s.date));
    if (matchedSales.length === 0) continue;
    products.push({
      ...product,
      sales: matchedSales,
      lifetimeDownloads: undefined,
    });
  }
  const otherSales = dataset.otherSales.filter((s) => match(s.date));
  return {
    ...dataset,
    products,
    otherSales,
  };
};

/**
 * Returns a copy of `dataset` containing only sales on or after `cutoff`
 * (`YYYY-MM-DD`), with `lifetimeDownloads` cleared so counts reflect the window.
 */
export const filterDatasetSince = (dataset: Dataset, cutoff: string): Dataset =>
  filterDataset(dataset, (date) => date >= cutoff);

/** Returns a copy of `dataset` containing only sales within `monthKey` (`YYYY-MM`). */
export const filterDatasetMonth = (
  dataset: Dataset,
  monthKey: string
): Dataset => filterDataset(dataset, (date) => date.startsWith(monthKey));

/** Collects a chronological list of sale events on or after `cutoff` (or all if omitted). */
export const buildRecentFeed = (
  datasets: Partial<Record<StockId, Dataset>>,
  cutoff = ''
): {
  events: RecentSaleEvent[];
  totalRevenue: number;
  totalCount: number;
  otherRevenue: number;
  otherCount: number;
} => {
  const events: RecentSaleEvent[] = [];
  let totalRevenue = 0;
  let totalCount = 0;
  let otherRevenue = 0;
  let otherCount = 0;

  for (const [stockKey, ds] of Object.entries(datasets)) {
    if (!ds) continue;
    const stock = stockKey as StockId;

    for (const product of ds.products) {
      for (let i = 0; i < product.sales.length; i++) {
        const s = product.sales[i];
        if (s.date < cutoff) continue;
        totalRevenue += s.amount;
        totalCount += s.count;
        events.push({
          id: `${stock}:${product.id}:${s.date}:${s.license ?? ''}:${i}`,
          stock,
          date: s.date,
          product,
          license: s.license,
          count: s.count,
          amount: s.amount,
        });
      }
    }

    for (let i = 0; i < ds.otherSales.length; i++) {
      const s = ds.otherSales[i];
      if (s.date < cutoff) continue;
      totalRevenue += s.amount;
      totalCount += s.count;
      otherRevenue += s.amount;
      otherCount += s.count;
      events.push({
        id: `${stock}:other:${s.date}:${s.license ?? ''}:${i}`,
        stock,
        date: s.date,
        product: null,
        license: s.license,
        count: s.count,
        amount: s.amount,
      });
    }
  }

  events.sort(
    (a, b) =>
      b.date.localeCompare(a.date) || b.amount - a.amount || b.count - a.count
  );

  return {
    events,
    totalRevenue: round(totalRevenue),
    totalCount,
    otherRevenue: round(otherRevenue),
    otherCount,
  };
};
