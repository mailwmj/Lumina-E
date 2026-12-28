import { isDesktop } from '@/platform/runtime';
import { create } from 'zustand';
import { persist, type PersistStorage } from 'zustand/middleware';

type Theme = 'dark' | 'light';

interface ThemeState {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
}

const sharedThemeKey = 'pic-agent:theme';
const sharedStorage: PersistStorage<Pick<ThemeState, 'theme'>> = {
  getItem: key => ({ state: { theme: localStorage.getItem(key) === 'light' ? 'light' : 'dark' } }),
  setItem: (key, { state }) => localStorage.setItem(key, state.theme),
  removeItem: key => localStorage.removeItem(key),
};

export const useThemeStore = create<ThemeState>()(
  persist(
    (set, get) => ({
      theme: 'dark',
      setTheme: theme => set({ theme }),
      toggleTheme: () => get().setTheme(get().theme === 'dark' ? 'light' : 'dark'),
    }),
    isDesktop() ? { name: 'theme-storage' } : { name: sharedThemeKey, storage: sharedStorage }
  )
);

export function listenForThemeChanges() {
  const sync = (event: StorageEvent) => {
    if (event.key === sharedThemeKey || event.key === null) void useThemeStore.persist.rehydrate();
  };
  window.addEventListener('storage', sync);
  return () => window.removeEventListener('storage', sync);
}
