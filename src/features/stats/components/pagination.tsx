import { Button } from '@/components/ui/button';
import { useI18n } from '@/hooks/use-i18n';
import styles from './pagination.module.scss';

export const TABLE_PAGE_SIZE = 100;

type PaginationProps = {
  page: number;
  totalItems: number;
  pageSize?: number;
  onPageChange: (page: number) => void;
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

  return (
    <div className={styles.pagination}>
      <Button
        variant="secondary"
        disabled={currentPage <= 1}
        onClick={() => onPageChange(currentPage - 1)}
      >
        {t('pagination.prev')}
      </Button>
      <span className={styles.pagination__info}>
        {t('pagination.pageOf', {
          page: currentPage,
          total: totalPages,
          count: totalItems,
        })}
      </span>
      <Button
        variant="secondary"
        disabled={currentPage >= totalPages}
        onClick={() => onPageChange(currentPage + 1)}
      >
        {t('pagination.next')}
      </Button>
    </div>
  );
};
