import {
  loadShootGrouping,
  saveShootGrouping,
  type ShootGroupingMode,
} from '@/lib/storage';
import { useStoredState } from './use-stored-state';

export const useShootGrouping = () =>
  useStoredState<ShootGroupingMode | null>(
    loadShootGrouping,
    saveShootGrouping,
    null
  );
