import { useMemo, useState } from 'react';
import { useI18n } from '@/hooks/use-i18n';
import type { MessageKey } from '@/lib/i18n';
import type { Dataset, StockId } from '@/types/stock';
import { formatMoney, formatPercent } from '@/utils/format';
import { useImageHashes } from '../hooks/use-image-hashes';
import { useManualShoots } from '../hooks/use-manual-shoots';
import { useShootGrouping } from '../hooks/use-shoot-grouping';
import { useShootMerges } from '../hooks/use-shoot-merges';
import { useShootNames } from '../hooks/use-shoot-names';
import { buildStats } from '../utils/aggregate';
import { STOCK_NAME_KEYS } from '../utils/combine';
import {
  buildRecentFeed,
  filterDatasetMonth,
  filterDatasetSince,
  twoMonthsWindow,
} from '../utils/recent-sales';
import { licenseLabel } from '../utils/shoot-labels';
import {
  buildSimilarityShoots,
  collectHashInputs,
} from '../utils/similarity-shoots';
import { buildYears, countCalendarYears } from '../utils/years';
import { MonthsView } from './months-view';
import { PhotosTable } from './photos-table';
import { RecentSalesView } from './recent-sales-view';
import { ShootsTable } from './shoots-table';
import styles from './stats-view.module.scss';
import { YearsView } from './years-view';

type StatsViewProps = {
  stock?: StockId;
  dataset: Dataset;
};

const TABS: {
  id: 'shoots' | 'photos' | 'months' | 'years' | 'recentTop' | 'recentFeed';
  label: MessageKey;
}[] = [
  { id: 'photos', label: 'tabs.photos' },
  { id: 'shoots', label: 'tabs.shoots' },
  { id: 'months', label: 'tabs.months' },
  { id: 'years', label: 'tabs.years' },
  { id: 'recentTop', label: 'tabs.recentTop' },
  { id: 'recentFeed', label: 'tabs.recentFeed' },
];

type TabId = (typeof TABS)[number]['id'];

export const StatsView = ({
  stock = 'shutterstock',
  dataset,
}: StatsViewProps) => {
  const { t } = useI18n();
  const [tab, setTab] = useState<TabId>('photos');
  const grouping = useShootGrouping();
  const useSimilarity = grouping.value === 'similarity';
  const hashInputs = useMemo(
    () => (useSimilarity ? collectHashInputs(dataset, stock) : []),
    [dataset, stock, useSimilarity]
  );
  const {
    hashes,
    ready: hashesReady,
    status: hashStatus,
  } = useImageHashes(hashInputs, useSimilarity);

  const effectiveDataset = useMemo(
    () =>
      useSimilarity
        ? {
            ...dataset,
            shoots: buildSimilarityShoots(
              dataset,
              hashesReady ? hashes : {},
              stock
            ),
          }
        : dataset,
    [dataset, stock, useSimilarity, hashesReady, hashes]
  );

  const manual = useManualShoots(stock);
  const merges = useShootMerges(stock);
  const shootNames = useShootNames(stock);
  const stats = useMemo(
    () =>
      buildStats(
        effectiveDataset,
        manual.value,
        merges.value,
        shootNames.value,
        stock
      ),
    [effectiveDataset, manual.value, merges.value, shootNames.value, stock]
  );
  const ready =
    manual.ready && merges.ready && shootNames.ready && grouping.ready;
  const yearsCount = useMemo(
    () => buildYears(stats.shoots).length,
    [stats.shoots]
  );

  const recentWindow = useMemo(() => twoMonthsWindow(), []);
  const recentDataset = useMemo(
    () => filterDatasetSince(effectiveDataset, recentWindow.cutoff),
    [effectiveDataset, recentWindow.cutoff]
  );
  const recentFeed = useMemo(
    () => buildRecentFeed({ [stock]: recentDataset }, recentWindow.cutoff),
    [stock, recentDataset, recentWindow.cutoff]
  );
  const recentStats = useMemo(
    () =>
      buildStats(
        recentDataset,
        manual.value,
        merges.value,
        shootNames.value,
        stock
      ),
    [recentDataset, manual.value, merges.value, shootNames.value, stock]
  );
  const recentStatsByMonth = useMemo(() => {
    const result: Record<string, typeof recentStats> = {};
    for (const monthKey of recentWindow.months) {
      const monthDataset = filterDatasetMonth(recentDataset, monthKey);
      result[monthKey] = buildStats(
        monthDataset,
        manual.value,
        merges.value,
        shootNames.value,
        stock
      );
    }
    return result;
  }, [
    recentWindow.months,
    recentDataset,
    manual.value,
    merges.value,
    shootNames.value,
    stock,
  ]);

  // Wait for user customizations, so «No shoot» or old names don't flash on load.
  if (!ready) return null;

  const missing =
    Math.round((stats.shutterstockTotal - stats.revenue) * 100) / 100;
  const matchedShoots = stats.shoots.filter((s) => s.kind !== 'unmatched');
  const unmatched = stats.shoots.find((s) => s.kind === 'unmatched');
  const adobeHistorical =
    stock === 'adobe'
      ? dataset.otherSales.reduce(
          (acc, s) =>
            s.license === 'adobe_historical'
              ? { count: acc.count + s.count, amount: acc.amount + s.amount }
              : acc,
          { count: 0, amount: 0 }
        )
      : null;
  const tabCounts: Record<TabId, string | number> = {
    photos: stats.publishedPhotos
      ? `${stats.photos.length}/${stats.publishedPhotos}`
      : stats.photos.length,
    shoots: stats.shoots.length,
    months: `${countCalendarYears(stats.months)}/${stats.months.length}`,
    years: yearsCount,
    recentTop: recentStats.photos.length,
    recentFeed: recentFeed.totalCount,
  };

  const portfolioIncomplete =
    dataset.portfolioSize > 0 &&
    dataset.portfolio.length < dataset.portfolioSize - 5;
  const portfolioIncompleteMsg = portfolioIncomplete
    ? t('stats.portfolioIncomplete', {
        stock: t(STOCK_NAME_KEYS[stock]),
        loaded: dataset.portfolio.length,
        total: dataset.portfolioSize,
      })
    : null;

  return (
    <div className={styles.stats}>
      <h2 className={styles.sectionTitle}>{t('stats.overviewTitle')}</h2>
      <div className={styles.tiles}>
        <div className={styles.tile}>
          <div className={styles.tile__label}>{t('stats.earned')}</div>
          <div className={`${styles.tile__value} ${styles.tile__hero}`}>
            {formatMoney(stats.revenue)}
          </div>
        </div>
        <div className={styles.tile}>
          <div className={styles.tile__label}>{t('stats.sales')}</div>
          <div className={styles.tile__value}>{stats.salesCount}</div>
        </div>
        <div className={styles.tile}>
          <div className={styles.tile__label}>{t('stats.soldPhotos')}</div>
          <div className={styles.tile__value}>
            {stats.soldPhotos}
            <span className={styles.tile__of}>
              {' '}
              {t('stats.of', { n: stats.publishedPhotos })}
            </span>
            {portfolioIncompleteMsg && (
              <span
                className={styles.tile__warn}
                title={portfolioIncompleteMsg}
              >
                ⚠ {dataset.portfolio.length}/{dataset.portfolioSize}
              </span>
            )}
          </div>
          {stats.videoCount > 0 && (
            <div className={styles.tile__sub}>
              {t('stats.portfolioBreakdown', {
                photos: stats.photoCount,
                videos: stats.videoCount,
              })}
            </div>
          )}
        </div>
        <div className={styles.tile}>
          <div className={styles.tile__label}>
            {t('stats.portfolioSuccess')}
          </div>
          <div className={styles.tile__value}>
            {stats.publishedPhotos
              ? formatPercent(stats.soldPhotos / stats.publishedPhotos)
              : '—'}
          </div>
        </div>
        <div className={styles.tile}>
          <div className={styles.tile__label}>{t('stats.shoots')}</div>
          <div className={styles.tile__value}>{matchedShoots.length}</div>
        </div>
        <div className={styles.tile}>
          <div className={styles.tile__label}>{t('stats.perSold')}</div>
          <div className={styles.tile__value}>
            {stats.revenuePerSoldPhoto === null
              ? '—'
              : formatMoney(stats.revenuePerSoldPhoto)}
          </div>
        </div>
        <div className={styles.tile}>
          <div className={styles.tile__label}>{t('stats.perPortfolio')}</div>
          <div className={styles.tile__value}>
            {stats.revenuePerPortfolioPhoto === null
              ? '—'
              : formatMoney(stats.revenuePerPortfolioPhoto)}
          </div>
        </div>
        <div className={styles.tile}>
          <div className={styles.tile__label}>{t('stats.unpaidBalance')}</div>
          <div className={styles.tile__value}>
            {dataset.unpaidBalance === undefined ||
            dataset.unpaidBalance === null
              ? '—'
              : formatMoney(dataset.unpaidBalance)}
          </div>
        </div>
      </div>

      <h2 className={styles.sectionTitle}>{t('stats.licensesTitle')}</h2>
      <div className={styles.tiles}>
        {stats.licenses.map((l) => (
          <div key={l} className={styles.tile}>
            <div className={styles.tile__label}>{licenseLabel(l, t)}</div>
            <div className={styles.tile__value}>
              {formatMoney(
                stats.months.reduce((sum, m) => sum + (m.byLicense[l] ?? 0), 0)
              )}
            </div>
          </div>
        ))}
      </div>

      {portfolioIncompleteMsg && (
        <p className={styles.notice}>{portfolioIncompleteMsg}</p>
      )}
      {Math.abs(missing) >= 0.02 && (
        <p className={styles.notice}>
          {t('stats.mismatch', {
            stock: t(STOCK_NAME_KEYS[stock]),
            total: formatMoney(stats.shutterstockTotal),
            collected: formatMoney(stats.revenue),
            diff: formatMoney(missing),
          })}
        </p>
      )}
      {unmatched && unmatched.photos.length > 0 && (
        <p className={styles.notice}>
          {t('stats.unmatched', {
            count: unmatched.photos.length,
            amount: formatMoney(unmatched.revenue),
          })}
        </p>
      )}
      {adobeHistorical &&
        (adobeHistorical.count > 0 ||
          Math.abs(adobeHistorical.amount) >= 0.01) && (
          <p className={styles.notice}>
            {t('stats.adobeHistorical', {
              count: adobeHistorical.count,
              amount: formatMoney(adobeHistorical.amount),
            })}
          </p>
        )}

      <div className={styles.tabs} role="tablist">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            title={
              item.id === 'shoots' && hashStatus.running
                ? t('stats.matchingShootsHint')
                : undefined
            }
            className={`${styles.tab} ${tab === item.id ? styles.tabActive : ''} ${item.id === 'shoots' ? styles.tabWip : ''}`}
            onClick={() => setTab(item.id)}
          >
            {t(item.label)}{' '}
            <span className={styles.tabCount}>({tabCounts[item.id]})</span>
            {item.id === 'shoots' && hashStatus.running && (
              <span
                className={styles.tabSpinner}
                aria-label={t('stats.matchingShootsHint')}
              />
            )}
          </button>
        ))}
        <span className={styles.tabsWipNote}>{t('footer.wipNote')}</span>
      </div>

      {tab === 'shoots' && (
        <ShootsTable
          stock={stock}
          shoots={stats.shoots}
          licenses={stats.assetLicenses}
          manualShoots={manual.value}
          onManualShootsChange={manual.update}
          onMergeShoot={merges.merge}
          onUnmergeShoot={merges.unmerge}
          onRenameShoot={shootNames.rename}
          groupingMode={grouping.value}
          onGroupingModeChange={(mode) => grouping.update(() => mode)}
        />
      )}
      {tab === 'photos' && (
        <PhotosTable
          photos={stats.photos}
          shoots={stats.shoots}
          licenses={stats.assetLicenses}
        />
      )}
      {tab === 'recentTop' && (
        <RecentSalesView
          mode="top"
          datasets={{ [stock]: recentDataset }}
          months={recentWindow.months}
          renderTop={(monthKey, summary) => {
            const ms = recentStatsByMonth[monthKey];
            return (
              <PhotosTable
                key={monthKey}
                photos={ms?.photos ?? []}
                shoots={ms?.shoots ?? []}
                licenses={ms?.assetLicenses ?? []}
                toolbarEnd={summary}
              />
            );
          }}
        />
      )}
      {tab === 'recentFeed' && (
        <RecentSalesView
          mode="feed"
          datasets={{ [stock]: recentDataset }}
          months={recentWindow.months}
        />
      )}
      {tab === 'months' && (
        <MonthsView
          months={stats.months}
          licenses={stats.licenses}
          portfolioDates={stats.portfolioDates}
        />
      )}
      {tab === 'years' && <YearsView shoots={stats.shoots} scope={stock} />}
    </div>
  );
};
