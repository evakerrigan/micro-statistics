import { type ReactNode, useMemo, useState } from 'react';
import { useI18n } from '@/hooks/use-i18n';
import { MOBILE_QUERY, useMediaQuery } from '@/hooks/use-media-query';
import type { Dataset, StockId } from '@/types/stock';
import { formatDate, formatMoney } from '@/utils/format';
import { type SortAccessors, useSort } from '../hooks/use-sort';
import { STOCK_NAME_KEYS } from '../utils/combine';
import {
  buildRecentFeed,
  cutoffDateIso,
  type RecentSaleEvent,
} from '../utils/recent-sales';
import { licenseLabel } from '../utils/shoot-labels';
import { CardStat, RevenueBox } from './card-stat';
import { Pagination, TABLE_PAGE_SIZE } from './pagination';
import { SortBar } from './sort-bar';
import { SortHeader } from './sort-header';
import { TableWrap } from './table-wrap';
import cardStyles from './cards.module.scss';
import photoStyles from './photos-table.module.scss';
import recentStyles from './recent-sales-view.module.scss';
import styles from './table.module.scss';

type RecentMode = 'feed' | 'top';

type RecentSalesViewProps = {
  mode: RecentMode;
  datasets: Partial<Record<StockId, Dataset>>;
  showStockColumn?: boolean;
  renderTop?: (summary: ReactNode) => ReactNode;
};

export const RecentSalesView = ({
  mode,
  datasets,
  showStockColumn = false,
  renderTop,
}: RecentSalesViewProps) => {
  const { t } = useI18n();
  const mobile = useMediaQuery(MOBILE_QUERY);
  const [page, setPage] = useState(1);

  const cutoff = useMemo(() => cutoffDateIso(30), []);
  const { events, totalRevenue, totalCount } = useMemo(
    () => buildRecentFeed(datasets, cutoff),
    [datasets, cutoff]
  );

  const accessors = useMemo<SortAccessors<RecentSaleEvent>>(
    () => ({
      date: (e) => e.date,
      id: (e) => e.product?.id ?? '',
      stock: (e) => t(STOCK_NAME_KEYS[e.stock]),
      license: (e) => licenseLabel(e.license ?? 'other', t),
      sales: (e) => e.count,
      revenue: (e) => e.amount,
    }),
    [t]
  );

  const { sorted, sortKey, direction, toggle } = useSort(
    events,
    accessors,
    'date'
  );
  const totalPages = Math.max(1, Math.ceil(sorted.length / TABLE_PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const paged = useMemo(
    () =>
      sorted.slice(
        (currentPage - 1) * TABLE_PAGE_SIZE,
        currentPage * TABLE_PAGE_SIZE
      ),
    [sorted, currentPage]
  );

  const header = { sortKey, direction, onSort: toggle };
  const columnCount = showStockColumn ? 7 : 6;

  const sortOptions = [
    { label: t('recent.col.date'), columnKey: 'date' },
    { label: t('col.revenue'), columnKey: 'revenue' },
    { label: t('col.sales'), columnKey: 'sales' },
    ...(showStockColumn
      ? [{ label: t('recent.col.stock'), columnKey: 'stock' }]
      : []),
    { label: t('recent.col.license'), columnKey: 'license' },
  ];

  const summaryNode = (
    <span className={recentStyles.summary}>
      <span>{t('recent.summaryLabel')}</span>
      <strong className={recentStyles.amount}>
        {formatMoney(totalRevenue)}
      </strong>
      <span>{t('recent.summarySales', { count: totalCount })}</span>
    </span>
  );

  if (mode === 'top') {
    return <>{renderTop?.(summaryNode)}</>;
  }

  return (
    <>
      <div className={recentStyles.header}>{summaryNode}</div>

      {mobile ? (
        <>
          <SortBar
            options={sortOptions}
            sortKey={sortKey}
            direction={direction}
            onSort={toggle}
          />
          {sorted.length === 0 && (
            <p className={styles.table__empty}>{t('recent.empty')}</p>
          )}
          <div className={cardStyles.cards}>
            {paged.map((ev) => (
              <article key={ev.id} className={cardStyles.card}>
                <div className={cardStyles.card__head}>
                  {ev.product?.thumbUrl ? (
                    <img
                      src={ev.product.thumbUrl}
                      alt=""
                      loading="lazy"
                      className={cardStyles.card__thumb}
                    />
                  ) : (
                    <div className={cardStyles.card__thumb} />
                  )}
                  <div className={cardStyles.card__titleWrap}>
                    <div className={cardStyles.card__title}>
                      {ev.product ? (
                        <a
                          href={ev.product.url}
                          target="_blank"
                          rel="noreferrer"
                          className={styles.table__link}
                        >
                          {ev.product.id}
                        </a>
                      ) : (
                        t('recent.otherSale')
                      )}
                      {ev.product?.mediaType === 'video' && (
                        <span className={photoStyles.videoBadge}>
                          {t('media.videoBadge')}
                        </span>
                      )}
                    </div>
                    <div className={cardStyles.card__subtitle}>
                      {ev.product?.headline ||
                        `${formatDate(ev.date)} · ${licenseLabel(ev.license ?? 'other', t)}`}
                    </div>
                  </div>
                  <RevenueBox
                    label={t('col.revenue')}
                    value={formatMoney(ev.amount)}
                  />
                </div>
                <div className={cardStyles.card__stats}>
                  <CardStat
                    label={t('recent.col.date')}
                    value={formatDate(ev.date)}
                    highlighted={sortKey === 'date'}
                  />
                  {showStockColumn && (
                    <CardStat
                      label={t('recent.col.stock')}
                      value={t(STOCK_NAME_KEYS[ev.stock])}
                      highlighted={sortKey === 'stock'}
                    />
                  )}
                  <CardStat
                    label={t('recent.col.license')}
                    value={licenseLabel(ev.license ?? 'other', t)}
                    highlighted={sortKey === 'license'}
                  />
                  <CardStat
                    label={t('col.sales')}
                    value={ev.count}
                    highlighted={sortKey === 'sales'}
                  />
                </div>
              </article>
            ))}
          </div>
          <Pagination
            page={currentPage}
            totalItems={sorted.length}
            onPageChange={setPage}
          />
        </>
      ) : (
        <>
          <TableWrap>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th
                    aria-label={t('col.preview')}
                    className={styles.table__pinned}
                  />
                  <SortHeader
                    label={t('recent.col.date')}
                    columnKey="date"
                    {...header}
                  />
                  <SortHeader
                    label={t('photos.col.photo')}
                    columnKey="id"
                    {...header}
                  />
                  {showStockColumn && (
                    <SortHeader
                      label={t('recent.col.stock')}
                      columnKey="stock"
                      {...header}
                    />
                  )}
                  <SortHeader
                    label={t('recent.col.license')}
                    columnKey="license"
                    {...header}
                  />
                  <SortHeader
                    label={t('col.sales')}
                    columnKey="sales"
                    numeric
                    {...header}
                  />
                  <SortHeader
                    label={t('col.revenue')}
                    columnKey="revenue"
                    numeric
                    className={styles.table__revenue}
                    {...header}
                  />
                </tr>
              </thead>
              <tbody>
                {sorted.length === 0 && (
                  <tr>
                    <td colSpan={columnCount} className={styles.table__empty}>
                      {t('recent.empty')}
                    </td>
                  </tr>
                )}
                {paged.map((ev) => (
                  <tr key={ev.id}>
                    <td className={styles.table__pinned}>
                      {ev.product?.thumbUrl ? (
                        <img
                          src={ev.product.thumbUrl}
                          alt=""
                          loading="lazy"
                          className={styles.table__thumb}
                        />
                      ) : (
                        <div className={styles.table__thumb} />
                      )}
                    </td>
                    <td className={styles.table__date}>
                      {formatDate(ev.date)}
                    </td>
                    <td
                      className={`${photoStyles.photoCell} ${styles.table__titleCell}`}
                    >
                      {ev.product ? (
                        <>
                          <a
                            href={ev.product.url}
                            target="_blank"
                            rel="noreferrer"
                            className={`${styles.table__primary} ${styles.table__link}`}
                          >
                            {ev.product.id}
                          </a>
                          {ev.product.mediaType === 'video' && (
                            <span className={photoStyles.videoBadge}>
                              {t('media.videoBadge')}
                            </span>
                          )}
                          <div className={styles.table__secondary}>
                            {ev.product.headline}
                          </div>
                        </>
                      ) : (
                        <span className={styles.table__primary}>
                          {t('recent.otherSale')}
                        </span>
                      )}
                    </td>
                    {showStockColumn && <td>{t(STOCK_NAME_KEYS[ev.stock])}</td>}
                    <td>{licenseLabel(ev.license ?? 'other', t)}</td>
                    <td className={styles.table__num}>{ev.count}</td>
                    <td
                      className={`${styles.table__num} ${styles.table__revenue}`}
                    >
                      {formatMoney(ev.amount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
          <Pagination
            page={currentPage}
            totalItems={sorted.length}
            onPageChange={setPage}
          />
        </>
      )}
    </>
  );
};
