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

/** Returns an ISO date (`YYYY-MM-DD`) `days` days ago (inclusive of today). */
export const cutoffDateIso = (days = 30, now = new Date()): string => {
  const d = new Date(now);
  d.setDate(d.getDate() - Math.max(0, days - 1));
  return d.toISOString().slice(0, 10);
};

/**
 * Returns a copy of `dataset` containing only sales on or after `cutoff`
 * (`YYYY-MM-DD`), with `lifetimeDownloads` cleared so counts reflect the window.
 */
export const filterDatasetSince = (
  dataset: Dataset,
  cutoff: string
): Dataset => {
  const products: Product[] = [];
  for (const product of dataset.products) {
    const recentSales = product.sales.filter((s) => s.date >= cutoff);
    if (recentSales.length === 0) continue;
    products.push({
      ...product,
      sales: recentSales,
      lifetimeDownloads: undefined,
    });
  }
  const otherSales = dataset.otherSales.filter((s) => s.date >= cutoff);
  return {
    ...dataset,
    products,
    otherSales,
  };
};

/** Collects a chronological list of sale events on or after `cutoff`. */
export const buildRecentFeed = (
  datasets: Partial<Record<StockId, Dataset>>,
  cutoff: string
): {
  events: RecentSaleEvent[];
  totalRevenue: number;
  totalCount: number;
} => {
  const events: RecentSaleEvent[] = [];
  let totalRevenue = 0;
  let totalCount = 0;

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
  };
};
