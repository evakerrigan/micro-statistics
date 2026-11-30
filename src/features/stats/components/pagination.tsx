import { useI18n } from '@/hooks/use-i18n';
import styles from './pagination.module.scss';

export const TABLE_PAGE_SIZE = 100;

type PaginationProps = {
  page: number;
  totalItems: number;
  pageSize?: number;
  onPageChange: (page: number) => void;
};

type PageItem = number | 'ellipsis-left' | 'ellipsis-right';

const buildPageItems = (current: number, total: number): PageItem[] => {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  if (current <= 4) {
    return [1, 2, 3, 4, 5, 'ellipsis-right', total];
  }
  if (current >= total - 3) {
    return [
      1,
      'ellipsis-left',
      total - 4,
      total - 3,
      total - 2,
      total - 1,
      total,
    ];
  }
  return [
    1,
    'ellipsis-left',
    current - 1,
    current,
    current + 1,
    'ellipsis-right',
    total,
  ];
};

export const Pagination = ({
  page,
  totalItems,
  pageSize = TABLE_PAGE_SIZE,
  onPageChange,
}: PaginationProps) => {
  const { t } = useI18n();
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (totalPages <= 1) return null;

  const currentPage = Math.min(Math.max(1, page), totalPages);
  const items = buildPageItems(currentPage, totalPages);

  return (
    <nav className={styles.pagination} aria-label="Pagination">
      <button
        type="button"
        className={styles.pagination__arrow}
        disabled={currentPage <= 1}
        aria-label={t('pagination.prev')}
        onClick={() => onPageChange(currentPage - 1)}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M10 3.5 5.5 8 10 12.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {items.map((item) =>
        typeof item === 'number' ? (
          <button
            key={item}
            type="button"
            className={`${styles.pagination__page} ${item === currentPage ? styles.pagination__pageActive : ''}`}
            aria-current={item === currentPage ? 'page' : undefined}
            onClick={() => onPageChange(item)}
          >
            {item}
          </button>
        ) : (
          <span
            key={item}
            className={styles.pagination__ellipsis}
            aria-hidden="true"
          >
            …
          </span>
        )
      )}

      <button
        type="button"
        className={styles.pagination__arrow}
        disabled={currentPage >= totalPages}
        aria-label={t('pagination.next')}
        onClick={() => onPageChange(currentPage + 1)}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M6 3.5 10.5 8 6 12.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    </nav>
  );
};
