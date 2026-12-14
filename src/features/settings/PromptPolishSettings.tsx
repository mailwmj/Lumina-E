import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChevronRight, RotateCcw } from '@/components/ui/icons';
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
  const [editingTemplate, setEditingTemplate] = useState(false);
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
    <section className="rounded-xl border border-[var(--ui-border-soft)] p-4">
      <h4 className="text-sm font-semibold text-text-dark">{title}</h4>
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

      <details
        className="group mt-4 border-t border-[var(--ui-border-soft)] pt-3"
        onToggle={(event) => setEditingTemplate(event.currentTarget.open)}
      >
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-text-muted hover:text-text-dark [&::-webkit-details-marker]:hidden">
          <ChevronRight size={14} className="transition-transform group-open:rotate-90" />
          {templateTitle}
        </summary>
        {editingTemplate && (
          <>
            <div className="my-2 flex items-center justify-between gap-3">
              <p className="text-xs leading-5 text-text-muted">{templateDescription}</p>
              <button
                type="button"
                onClick={() => onChange({ ...config, prompt: defaultPrompt })}
                className="flex shrink-0 items-center gap-1.5 text-xs text-accent-ink hover:underline"
              >
                <RotateCcw size={13} />
                {t('common.restoreDefault')}
              </button>
            </div>
            <SettingsTextArea
              aria-label={templateTitle}
              value={config.prompt}
              onCommit={(prompt) => onChange({ ...config, prompt })}
              rows={7}
            />
          </>
        )}
      </details>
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
