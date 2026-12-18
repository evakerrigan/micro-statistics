import { useState } from 'react';
import { HASH_VERSION } from '@/features/stats/utils/image-hash';
import { useI18n } from '@/hooks/use-i18n';
import {
  loadAllDatasets,
  loadAssetMatchOverrides,
  loadImageHashes,
  loadManualShoots,
  loadShootMerges,
  loadShootNames,
} from '@/lib/storage';
import { STOCK_IDS, type StockId } from '@/types/stock';
import styles from './export-data.module.scss';

const mapByStock = async <T,>(
  loader: (stock: StockId) => Promise<T>
): Promise<Record<StockId, T>> => {
  const entries = await Promise.all(
    STOCK_IDS.map(async (id) => [id, await loader(id)] as const)
  );
  return Object.fromEntries(entries) as Record<StockId, T>;
};

/**
 * Exports synced datasets, image fingerprints, and shoot metadata as a JSON
 * file for external tools such as StockTidy.
 */
export const ExportData = () => {
  const { t } = useI18n();
  const [exporting, setExporting] = useState(false);

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const [
        datasets,
        imageHashes,
        assetMatchOverrides,
        shootNames,
        manualShoots,
        shootMerges,
      ] = await Promise.all([
        loadAllDatasets(),
        loadImageHashes(),
        loadAssetMatchOverrides(),
        mapByStock(loadShootNames),
        mapByStock(loadManualShoots),
        mapByStock(loadShootMerges),
      ]);

      const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        hashVersion: HASH_VERSION,
        datasets,
        imageHashes,
        assetMatchOverrides,
        shootNames,
        manualShoots,
        shootMerges,
      };

      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const dateStamp = new Date().toISOString().slice(0, 10);
      const link = document.createElement('a');
      link.href = url;
      link.download = `micro-statistics-export-${dateStamp}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className={styles.exportData}>
      <button
        type="button"
        className={styles.exportData__button}
        disabled={exporting}
        onClick={handleExport}
      >
        {exporting ? t('data.exporting') : t('data.export')}
      </button>
    </div>
  );
};
