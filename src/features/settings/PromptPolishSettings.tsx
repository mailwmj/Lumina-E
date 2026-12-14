import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { UiSelect } from '@/components/ui';
import {
  listConfiguredTextModels,
  resolveEffectiveReasoningEffort,
  resolveTextModelSelection,
} from '@/features/canvas/application/textModelSelection';
import { SettingsTextArea } from '@/features/settings/SettingsTextField';
import {
  TEXT_REASONING_EFFORTS,
  type TextReasoningEffort,
} from '@/features/canvas/models/types';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import {
  DEFAULT_IMAGE_POLISH_PROMPT,
  DEFAULT_TEXT_POLISH_PROMPT,
  type PromptPolishConfig,
} from '@/stores/settingsStore';

interface PromptPolishSettingsProps {
  imagePolishConfig: PromptPolishConfig;
  textPolishConfig: PromptPolishConfig;
  onImagePolishConfigChange: (config: PromptPolishConfig) => void;
  onTextPolishConfigChange: (config: PromptPolishConfig) => void;
}

interface PolishProfileSectionProps {
  title: string;
  description: string;
  templateTitle: string;
  templateDescription: string;
  defaultPrompt: string;
  config: PromptPolishConfig;
  onChange: (config: PromptPolishConfig) => void;
}

function PolishProfileSection({
  title,
  description,
  templateTitle,
  templateDescription,
  defaultPrompt,
  config,
  onChange,
}: PolishProfileSectionProps) {
  const { t } = useTranslation();
  const managedModels = useManagedCatalogStore((state) => state.models);
  const textModels = useMemo(() => listConfiguredTextModels(managedModels), [managedModels]);
  const resolved = useMemo(
    () => resolveTextModelSelection(managedModels, config.publicModelId),
    [managedModels, config.publicModelId]
  );
  const requestedModelId = config.publicModelId?.trim() ?? '';
  const hasExplicitSelection = Boolean(requestedModelId);
  const selectedValue = hasExplicitSelection ? requestedModelId : (resolved?.publicModelId ?? '');
  const hasUnavailableSelection = hasExplicitSelection && !resolved;
  const unavailableLabel = t('node.textModel.unavailable', {
    modelId: requestedModelId || '—',
  });
  const reasoningEfforts = resolved
    ? resolved.reasoningEfforts
    : [...TEXT_REASONING_EFFORTS];
  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(
    config.reasoningEffort,
    resolved,
  ) ?? '';

  return (
    <section className="border-b border-[var(--ui-border-soft)] py-4 last:border-b-0">
      <h3 className="text-sm font-medium text-text-dark">{title}</h3>
      <p className="mt-1 text-xs text-text-muted">{description}</p>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-text-dark">
            {t('settings.promptPolishModel')}
          </span>
          <UiSelect
            value={selectedValue}
            onChange={(event) => {
              const selected = textModels.find((model) => model.publicModelId === event.target.value);
              if (!selected) return;
              const nextReasoningEffort = config.reasoningEffort
                && selected.reasoningEfforts.includes(config.reasoningEffort)
                ? config.reasoningEffort
                : null;
              onChange({
                ...config,
                publicModelId: selected.publicModelId,
                reasoningEffort: nextReasoningEffort,
              });
            }}
            disabled={textModels.length === 0}
            className="h-9 w-full text-sm disabled:opacity-50"
          >
            {(hasUnavailableSelection || textModels.length === 0) && (
              <option value={selectedValue} disabled>
                {hasUnavailableSelection
                  ? unavailableLabel
                  : t('settings.promptPolishModelEmpty')}
              </option>
            )}
            {textModels.map((model) => (
              <option key={model.publicModelId} value={model.publicModelId}>
                {model.displayName}
              </option>
            ))}
          </UiSelect>
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-text-dark">
            {t('settings.textApiReasoningEffort')}
          </span>
          <UiSelect
            value={effectiveReasoningEffort}
            onChange={(event) => onChange({
              ...config,
              reasoningEffort: event.target.value
                ? event.target.value as TextReasoningEffort
                : null,
            })}
            disabled={reasoningEfforts.length === 0}
            className="h-9 w-full text-sm disabled:opacity-50"
          >
            <option value="">{t('node.textModel.reasoningDefault')}</option>
            {reasoningEfforts.map((effort) => (
              <option key={effort} value={effort}>
                {t(`node.textModel.reasoning.${effort}`)}
              </option>
            ))}
          </UiSelect>
        </label>
      </div>

      <div className="mb-2 mt-4 flex items-center justify-between gap-3">
        <div>
          <h4 className="text-xs font-medium text-text-dark">{templateTitle}</h4>
          <p className="mt-1 text-xs text-text-muted">{templateDescription}</p>
        </div>
        <button
          type="button"
          onClick={() => onChange({ ...config, prompt: defaultPrompt })}
          className="shrink-0 text-xs text-accent-ink hover:underline"
        >
          {t('common.restoreDefault')}
        </button>
      </div>
      <SettingsTextArea
        value={config.prompt}
        onCommit={(prompt) => onChange({ ...config, prompt })}
        rows={7}
      />
    </section>
  );
}

export function PromptPolishSettings({
  imagePolishConfig,
  textPolishConfig,
  onImagePolishConfigChange,
  onTextPolishConfigChange,
}: PromptPolishSettingsProps) {
  const { t } = useTranslation();

  return (
    <>
      <PolishProfileSection
        title={t('settings.imagePolish')}
        description={t('settings.imagePolishDesc')}
        templateTitle={t('settings.imagePolishPromptTemplate')}
        templateDescription={t('settings.imagePolishPromptPlaceholder')}
        defaultPrompt={DEFAULT_IMAGE_POLISH_PROMPT}
        config={imagePolishConfig}
        onChange={onImagePolishConfigChange}
      />

      <PolishProfileSection
        title={t('settings.textPolish')}
        description={t('settings.textPolishDesc')}
        templateTitle={t('settings.textPolishPromptTemplate')}
        templateDescription={t('settings.textPolishPromptPlaceholder')}
        defaultPrompt={DEFAULT_TEXT_POLISH_PROMPT}
        config={textPolishConfig}
        onChange={onTextPolishConfigChange}
      />
    </>
  );
}
