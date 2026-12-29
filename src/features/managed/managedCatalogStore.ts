import { isDesktop } from '@/platform/runtime';
import { create } from 'zustand';
import {
  extractManagedError,
  managedCatalog,
  type LiveCatalog,
  type ManagedError,
  type PublicModel,
} from '@/commands/managed';

interface ManagedCatalogState {
  mode: 'live' | 'standard' | null;
  expiresAt?: string;
  replaceLiveCatalog: (catalog: LiveCatalog) => void;
  models: PublicModel[];
  loading: boolean;
  error: ManagedError | null;
  setModels: (models: PublicModel[]) => void;
  load: (isCurrent?: () => boolean, forceRefresh?: boolean) => Promise<PublicModel[]>;
  clear: () => void;
}

export function canCreateVideo(state: ManagedCatalogState) {
  return isDesktop() || state.mode === 'standard';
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

let catalogVersion = 0;

export const useManagedCatalogStore = create<ManagedCatalogState>((set, get) => ({
  mode: null,
  replaceLiveCatalog: ({ items, mode, expiresAt }) => {
    catalogVersion++;
    set({ models: items, mode, expiresAt, loading: false, error: null });
  },
  models: [],
  loading: false,
  error: null,
  setModels: (models) => {
    catalogVersion += 1;
    set({ models: sortModels(models), mode: 'standard', expiresAt: undefined, loading: false, error: null });
  },
  load: async (isCurrent, forceRefresh) => {
    const requestVersion = ++catalogVersion;
    set({ loading: true, error: null });
    try {
      const catalog = await managedCatalog(forceRefresh);
      if (requestVersion !== catalogVersion) {
        return get().models;
      }
      if (isCurrent && !isCurrent()) {
        set({ loading: false });
        return get().models;
      }
      if (Array.isArray(catalog)) get().setModels(catalog);
      else get().replaceLiveCatalog(catalog);
      return get().models;
    } catch (rawError) {
      if (requestVersion !== catalogVersion) {
        return get().models;
      }
      if (isCurrent && !isCurrent()) {
        set({ loading: false });
        return get().models;
      }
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
  clear: () => {
    catalogVersion += 1;
    set({ models: [], mode: null, expiresAt: undefined, loading: false, error: null });
  },
}));

export {
  extractModel3dOptions,
  listManagedImageMattingModels,
  listManagedModel3dModels,
  listManagedModel3dSplitModels,
  mapManagedModelToModel3dDefinition,
  resolveManagedModel3dModel,
  resolveManagedModel3dSplitModel,
  type ImageMattingModelDefinition,
  type Model3dModelDefinition,
  type Model3dSplitModelDefinition,
} from './managedModelMapping';
