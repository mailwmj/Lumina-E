import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Moon, RotateCcw, Sun } from '@/components/ui/icons';
import { UiCheckbox, UiIconButton, UiSelect } from '@/components/ui';
import { DEFAULT_ACCENT_COLOR } from '@/features/settings/application/accentColor';
import { SettingsPageSection } from '@/features/settings/SettingsPageSection';
import { SettingsSegmented } from '@/features/settings/SettingsSegmented';
import { SettingsTextInput } from '@/features/settings/SettingsTextField';
import { useSettingsStore } from '@/stores/settingsStore';
import { isDesktop } from '@/platform/runtime';
import { useThemeStore } from '@/stores/themeStore';

function SettingsRow({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <h4 className="text-sm font-medium text-text-dark">{title}</h4>
      <div className="appearance-control shrink-0">{children}</div>
    </div>
  );
}

export function CanvasAppearanceSettings() {
  const { t, i18n } = useTranslation();
  const theme = useThemeStore((state) => state.theme);
  const setTheme = useThemeStore((state) => state.setTheme);
  const accentColor = useSettingsStore((state) => state.accentColor);
  const setAccentColor = useSettingsStore((state) => state.setAccentColor);
  const canvasEdgeRoutingMode = useSettingsStore((state) => state.canvasEdgeRoutingMode);
  const setCanvasEdgeRoutingMode = useSettingsStore((state) => state.setCanvasEdgeRoutingMode);
  const snapToGridEnabled = useSettingsStore((state) => state.snapToGridEnabled);
  const setSnapToGridEnabled = useSettingsStore((state) => state.setSnapToGridEnabled);
  const language = i18n.language.startsWith('zh') ? 'zh' : 'en';

  return (
    <div>
      {isDesktop() && (
        <SettingsPageSection title={t('settings.sectionAppearance')}>
          <SettingsRow title={t('settings.theme')}>
            <SettingsSegmented
              ariaLabel={t('settings.theme')}
              value={theme}
              onChange={setTheme}
              options={[
                { value: 'dark', label: t('theme.dark'), icon: <Moon size={16} /> },
                { value: 'light', label: t('theme.light'), icon: <Sun size={16} /> },
              ]}
            />
          </SettingsRow>

          <SettingsRow title={t('settings.language')}>
            <SettingsSegmented
              ariaLabel={t('settings.language')}
              value={language}
              onChange={(next) => void i18n.changeLanguage(next)}
              options={[
                { value: 'zh', label: '中文' },
                { value: 'en', label: 'English' },
              ]}
            />
          </SettingsRow>

          <SettingsRow title={t('settings.accentColor')}>
            <div className="flex w-[212px] items-center gap-2">
              <label
                className="relative h-8 w-8 shrink-0 overflow-hidden rounded-lg border border-[var(--ui-border-soft)] focus-within:ring-2 focus-within:ring-accent/60"
                style={{ backgroundColor: accentColor }}
              >
                <input
                  type="color"
                  aria-label={t('settings.accentColor')}
                  value={accentColor}
                  onChange={(event) => setAccentColor(event.target.value)}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                />
              </label>
              <SettingsTextInput
                aria-label={t('settings.accentColor')}
                value={accentColor}
                onCommit={setAccentColor}
                placeholder={DEFAULT_ACCENT_COLOR}
                className="h-9 min-w-0 flex-1 font-mono"
              />
              <UiIconButton
                label={t('settings.resetAccentColor')}
                className="h-8 w-8 shrink-0"
                onClick={() => setAccentColor(DEFAULT_ACCENT_COLOR)}
              >
                <RotateCcw size={16} />
              </UiIconButton>
            </div>
          </SettingsRow>
        </SettingsPageSection>
      )}

      <SettingsPageSection title={isDesktop() ? t('settings.sectionCanvas') : null}>
        <SettingsRow title={t('settings.edgeRoutingMode')}>
          <UiSelect
            aria-label={t('settings.edgeRoutingMode')}
            value={canvasEdgeRoutingMode}
            onChange={(event) =>
              setCanvasEdgeRoutingMode(event.target.value as typeof canvasEdgeRoutingMode)
            }
            className="h-9 w-[212px] text-sm"
          >
            <option value="spline">{t('settings.edgeRoutingSpline')}</option>
            <option value="orthogonal">{t('settings.edgeRoutingOrthogonal')}</option>
            <option value="smartOrthogonal">{t('settings.edgeRoutingSmartOrthogonal')}</option>
          </UiSelect>
        </SettingsRow>

        <SettingsRow title={t('settings.snapToGrid')}>
          <UiCheckbox
            aria-label={t('settings.snapToGrid')}
            checked={snapToGridEnabled}
            onCheckedChange={setSnapToGridEnabled}
          />
        </SettingsRow>
      </SettingsPageSection>
    </div>
  );
}
