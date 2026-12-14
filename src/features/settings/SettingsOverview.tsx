import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { Blocks, Brush, ChevronRight, FolderOpen, Image, Type } from '@/components/ui/icons';
import { useThemeStore } from '@/stores/themeStore';
import type { SettingsCategory } from './settingsEvents';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import {
  deriveCapabilities,
  type Capability,
  type CapabilityLevel,
} from '@/features/settings/application/settingsHealth';
import { useSettingsStore } from '@/stores/settingsStore';

const indicators: Record<CapabilityLevel, string> = {
  ready: 'bg-success',
  warn: 'bg-warning',
  missing: 'bg-text-muted/50',
};

interface SettingsOverviewProps {
  onNavigate: (category: SettingsCategory) => void;
}

function useCapabilities(): Capability[] {
  const managedModels = useManagedCatalogStore((state) => state.models);
  const imagePolishConfig = useSettingsStore((state) => state.imagePolishConfig);
  const textPolishConfig = useSettingsStore((state) => state.textPolishConfig);

  return useMemo(() => deriveCapabilities({
    managedModels,
    imagePolishConfig,
    textPolishConfig,
  }), [
    managedModels,
    imagePolishConfig,
    textPolishConfig,
  ]);
}

function useCapabilitySummary() {
  const { t } = useTranslation();
  return (capability: Capability): string => {
    if (capability.level === 'ready') {
      return t('settings.capabilitySummary.polishReady', { model: capability.polishModelLabel });
    }
    return t(`settings.capabilitySummary.polish_${capability.level}`);
  };
}

export function SettingsOverview({ onNavigate }: SettingsOverviewProps) {
  const { t } = useTranslation();
  const capabilities = useCapabilities();
  const summarize = useCapabilitySummary();
  const theme = useThemeStore((state) => state.theme);
  const folderCount = useSettingsStore((state) => state.downloadPresetPaths.length);
  const connected = useSettingsStore((state) => state.externalAgentConnection.enabled);
  const shortcuts = [
    { category: 'canvasAppearance', Icon: Brush, value: t(`theme.${theme}`) },
    { category: 'files', Icon: FolderOpen, value: folderCount ? t('settings.folderCount', { count: folderCount }) : t('settings.noDownloadPresetPaths') },
    { category: 'integration', Icon: Blocks, value: t(connected ? 'settings.agentAllowed' : 'settings.agentBlocked') },
  ] as const;

  return (
    <div className="space-y-7 py-6">
      <section>
        <h3 className="mb-3 text-[15px] font-semibold">{t('settings.sectionPromptPolish')}</h3>
        <div className="grid grid-cols-2 gap-3">
          {capabilities.map((capability) => {
            const Icon = capability.key === 'imagePolish' ? Image : Type;
            return (
              <button
                key={capability.key}
                type="button"
                onClick={() => onNavigate(capability.target.kind)}
                className="group flex min-w-0 flex-col rounded-xl border border-[var(--ui-border-soft)] p-4 text-left transition-colors hover:border-[var(--ui-border-strong)] hover:bg-[var(--ui-surface-field)]"
              >
                <span className="mb-3 flex w-full items-center justify-between">
                  <span className="grid h-9 w-9 place-items-center rounded-[10px] bg-accent/15 text-accent-ink">
                    <Icon size={18} />
                  </span>
                  <span className="flex items-center gap-1.5 text-xs text-text-muted">
                    <span className={`h-1.5 w-1.5 rounded-full ${indicators[capability.level]}`} />
                    {t(`settings.capabilityLevel.${capability.level}`)}
                  </span>
                </span>
                <span className="flex w-full items-center justify-between gap-2 text-sm font-medium">
                  {t(`settings.capability.${capability.key}`)}
                  <ChevronRight className="shrink-0 text-text-muted transition-transform group-hover:translate-x-0.5" />
                </span>
                <span className="mt-1 max-w-full break-words text-xs leading-5 text-text-muted">{summarize(capability)}</span>
              </button>
            );
          })}
        </div>
      </section>
      <section>
        <h3 className="mb-3 text-[15px] font-semibold">{t('settings.shortcuts')}</h3>
        <div className="divide-y divide-[var(--ui-border-soft)] overflow-hidden rounded-xl border border-[var(--ui-border-soft)]">
          {shortcuts.map(({ category, Icon, value }) => (
            <button
              key={category}
              type="button"
              onClick={() => onNavigate(category)}
              className="flex w-full items-center gap-3 px-4 py-4 text-sm transition-colors hover:bg-[var(--ui-hover)]"
            >
              <Icon size={17} className="text-text-muted" />
              {t(`settings.category.${category}`)}
              <span className="ml-auto text-xs text-text-muted">{value}</span>
              <ChevronRight className="text-text-muted" />
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
