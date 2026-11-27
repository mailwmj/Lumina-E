import { create } from 'zustand';
import {
  extractManagedError,
  managedCatalog,
  type ManagedError,
  type PublicModel,
} from '@/commands/managed';

interface ManagedCatalogState {
  models: PublicModel[];
  loading: boolean;
  error: ManagedError | null;
  setModels: (models: PublicModel[]) => void;
  load: () => Promise<PublicModel[]>;
  clear: () => void;
}

function sortModels(models: PublicModel[]): PublicModel[] {
  return [...models].sort((a, b) => a.sort_order - b.sort_order);
}

const SESSION_CLEARING_CODES = new Set([
  'auth_expired',
  'account_disabled',
  'enterprise_suspended',
  'enterprise_expired',
]);

export const useManagedCatalogStore = create<ManagedCatalogState>((set) => ({
  models: [],
  loading: false,
  error: null,
  setModels: (models) => set({ models: sortModels(models), error: null }),
  load: async () => {
    set({ loading: true, error: null });
    try {
      const models = sortModels(await managedCatalog());
      set({ models, loading: false, error: null });
      return models;
    } catch (rawError) {
      const managedError = extractManagedError(rawError);
      set((state) => ({
        models:
          managedError && SESSION_CLEARING_CODES.has(managedError.code) ? [] : state.models,
        loading: false,
        error: managedError,
      }));
      throw rawError;
    }
  },
  clear: () => set({ models: [], loading: false, error: null }),
}));
