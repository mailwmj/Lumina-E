import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import type { UpdateSettings } from '@/features/app-update/AppUpdateSettings';
import { SettingsDialog } from './components/SettingsDialog';
import { GlobalErrorDialog } from './components/GlobalErrorDialog';
import { useThemeStore } from './stores/themeStore';
import { isDesktop } from './platform/runtime';
import { useAccentColor } from './features/settings/useAccentColor';
import {
  subscribeOpenGlobalErrorDialog,
  type GlobalErrorDialogDetail,
} from './features/app/errorDialogEvents';
import {
  subscribeOpenSettingsDialog,
  type OpenSettingsEventDetail,
} from './features/settings/settingsEvents';
import {
  getAccentForeground,
  hexToRgbChannels,
} from './features/settings/application/accentColor';

export function useAppShell(appUpdate?: UpdateSettings) {
  const { theme } = useThemeStore();
  const accentColor = useAccentColor();
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<OpenSettingsEventDetail>({});
  const [globalError, setGlobalError] = useState<GlobalErrorDialogDetail | null>(null);

  useLayoutEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  useEffect(() => {
    const root = document.documentElement;
    if (!isDesktop()) return;
    const isMac =
      typeof navigator !== 'undefined'
      && /(Mac|iPhone|iPad|iPod)/i.test(`${navigator.platform} ${navigator.userAgent}`);
    root.dataset.platform = isMac ? 'macos' : 'default';
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--accent', accentColor);
    root.style.setProperty('--accent-rgb', hexToRgbChannels(accentColor));
    root.style.setProperty('--accent-foreground', getAccentForeground(accentColor));
  }, [accentColor]);

  useEffect(() => {
    const unsubscribe = subscribeOpenGlobalErrorDialog((detail) => {
      setGlobalError(detail);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeOpenSettingsDialog((detail) => {
      setSettingsTarget(detail);
      setShowSettings(true);
    });
    return unsubscribe;
  }, []);

  const closeSettings = useCallback(() => setShowSettings(false), []);
  return {
    closeSettings,
    openSettings: () => {
      setSettingsTarget({});
      setShowSettings(true);
    },
    dialogs: (
      <>
        <SettingsDialog
          isOpen={showSettings}
          onClose={closeSettings}
          initialCategory={settingsTarget.category}
          appUpdate={appUpdate}
        />
        <GlobalErrorDialog
          isOpen={Boolean(globalError)}
          title={globalError?.title ?? ''}
          message={globalError?.message ?? ''}
          details={globalError?.details}
          copyText={globalError?.copyText}
          onClose={() => setGlobalError(null)}
        />
      </>
    ),
  };
}
