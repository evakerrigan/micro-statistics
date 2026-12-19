import { useState } from 'react';
import {
  computeMissingFingerprints,
  HASH_VERSION,
} from '@/features/stats/utils/image-hash';
import { useI18n } from '@/hooks/use-i18n';
import {
  loadAllDatasets,
  loadAssetMatchOverrides,
  loadImageHashes,
  loadManualShoots,
  loadShootMerges,
  loadShootNames,
  mergeImageHashes,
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
 * Exports synced datasets, image fingerprints (computing any missing ones for
 * unsold portfolio items), and shoot metadata as JSON for StockTidy.
 */
export const ExportData = () => {
  const { t } = useI18n();
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setProgress(null);
    try {
      const [
        datasets,
        initialHashes,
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

      // Collect all unique portfolio + product items so unsold photos get fingerprinted too
      const byUid = new Map<string, string>();
      for (const stock of STOCK_IDS) {
        const ds = datasets[stock];
        if (!ds) continue;
        for (const item of ds.portfolio ?? []) {
          if (item.thumbUrl) byUid.set(`${stock}:${item.id}`, item.thumbUrl);
        }
        for (const item of ds.products ?? []) {
          if (item.thumbUrl) byUid.set(`${stock}:${item.id}`, item.thumbUrl);
        }
      }

      const items = Array.from(byUid.entries()).map(([uid, thumbUrl]) => ({
        uid,
        thumbUrl,
      }));

      const hashResult = await computeMissingFingerprints(
        items,
        initialHashes,
        (batch) => {
          setProgress({ done: batch.done, total: batch.total });
          if (batch.snapshot && Object.keys(batch.snapshot).length > 0) {
            void mergeImageHashes(batch.snapshot).catch(() => {});
          }
        }
      );

      if (Object.keys(hashResult.added).length > 0) {
        await mergeImageHashes(hashResult.added).catch(() => {});
      }

      const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        hashVersion: HASH_VERSION,
        datasets,
        imageHashes: hashResult.hashes,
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
      setProgress(null);
    }
  };

  const label = exporting
    ? progress && progress.total > 0
      ? t('data.exportProgress', {
          done: progress.done,
          total: progress.total,
        })
      : t('data.exporting')
    : t('data.export');

  return (
    <div className={styles.exportData}>
      <button
        type="button"
        className={styles.exportData__button}
        disabled={exporting}
        onClick={handleExport}
      >
        {label}
      </button>
    </div>
  );
};
