// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

vi.mock('@/platform/runtime', () => ({
  isDesktop: () => false,
  preferenceKey: (key: string) => 'studio:' + key,
}));

it('shares the raw Pic Agent theme and follows other tabs without writing back', async () => {
  const key = 'pic-agent:theme';
  localStorage.setItem(key, 'light');
  const { useThemeStore, listenForThemeChanges } = await import('@/stores/themeStore');
  expect(useThemeStore.getState().theme).toBe('light');
  useThemeStore.getState().toggleTheme();
  expect(localStorage.getItem(key)).toBe('dark');
  expect(localStorage.getItem('studio:theme-storage')).toBeNull();

  const stop = listenForThemeChanges();
  localStorage.setItem(key, 'light');
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'light' }));
  expect(useThemeStore.getState().theme).toBe('light');
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
  expect(useThemeStore.getState().theme).toBe('dark');
  expect(localStorage.getItem(key)).toBeNull();
  stop();
});
