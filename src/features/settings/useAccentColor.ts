import { isDesktop } from '@/platform/runtime';
import { useSettingsStore } from '@/stores/settingsStore';
import { useThemeStore } from '@/stores/themeStore';
import { normalizeAccentColor } from './application/accentColor';

export function useAccentColor() {
  const theme = useThemeStore(state => state.theme);
  const saved = useSettingsStore(state => state.accentColor);
  if (isDesktop()) return normalizeAccentColor(saved);
  // Pic Agent's default blue in sRGB, shared by CSS and Konva.
  return theme === 'dark' ? '#297CEF' : '#0F67E0';
}
