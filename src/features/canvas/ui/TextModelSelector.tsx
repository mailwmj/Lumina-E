import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { UiSelect } from '@/components/ui';
import {
  listConfiguredTextModels,
  resolveEffectiveReasoningEffort,
  resolveTextModelSelection,
} from '@/features/canvas/application/textModelSelection';
import { NODE_CONTROL_CHIP_CLASS } from '@/features/canvas/ui/nodeControlStyles';
import {
  TEXT_REASONING_EFFORTS,
  type TextReasoningEffort,
} from '@/features/canvas/models/types';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';

interface TextModelSelectorProps {
  textModelId?: string;
  onChange: (publicModelId: string) => void;
  reasoningEffort?: TextReasoningEffort;
  onReasoningEffortChange: (effort: TextReasoningEffort | undefined) => void;
  className?: string;
}

export function TextModelSelector({
  textModelId,
  onChange,
  reasoningEffort,
  onReasoningEffortChange,
  className = '',
}: TextModelSelectorProps) {
  const { t } = useTranslation();
  const managedModels = useManagedCatalogStore((state) => state.models);
  const options = useMemo(() => listConfiguredTextModels(managedModels), [managedModels]);
  const resolved = useMemo(
    () => resolveTextModelSelection(managedModels, textModelId),
    [managedModels, textModelId]
  );
  const requestedModelId = textModelId?.trim() ?? '';
  const hasExplicitSelection = Boolean(requestedModelId);
  const value = hasExplicitSelection ? requestedModelId : (resolved?.publicModelId ?? '');
  const hasUnavailableSelection = hasExplicitSelection && !resolved;
  const reasoningEfforts = resolved ? resolved.reasoningEfforts : [...TEXT_REASONING_EFFORTS];
  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(reasoningEffort, resolved) ?? '';

  if (options.length === 0 && !hasUnavailableSelection) {
    return (
      <span
        className={`nodrag nowheel inline-flex shrink-0 items-center rounded-md border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-2 text-text-muted opacity-70 ${NODE_CONTROL_CHIP_CLASS} ${className}`}
      >
        {t('node.textModel.configure')}
      </span>
    );
  }

  const selectedLabel = resolved
    ? resolved.displayName
    : t('node.textModel.unavailable', {
      modelId: requestedModelId || '—',
    });

  return (
    <div className={`flex min-w-0 shrink-0 items-center gap-1 ${className}`}>
      <div
        title={selectedLabel}
        onMouseDown={(event) => event.stopPropagation()}
        className="nodrag nowheel w-[208px] shrink-0"
      >
        <UiSelect
          aria-label={t('node.textModel.select')}
          value={value}
          onChange={(event) => {
            const option = options.find((candidate) => candidate.publicModelId === event.target.value);
            if (option) {
              onChange(option.publicModelId);
              if (reasoningEffort && !option.reasoningEfforts.includes(reasoningEffort)) {
                onReasoningEffortChange(undefined);
              }
            }
          }}
          className={`nodrag nowheel !w-full font-mono text-text-dark ${NODE_CONTROL_CHIP_CLASS}`}
        >
          {hasUnavailableSelection && (
            <option value={requestedModelId} disabled>
              {selectedLabel}
            </option>
          )}
          {options.map((option) => (
            <option key={option.publicModelId} value={option.publicModelId}>
              {option.displayName}
            </option>
          ))}
        </UiSelect>
      </div>
      <div
        title={t('node.textModel.reasoningEffort')}
        onMouseDown={(event) => event.stopPropagation()}
        className="nodrag nowheel w-[76px] shrink-0"
      >
        <UiSelect
          aria-label={t('node.textModel.reasoningEffort')}
          value={effectiveReasoningEffort}
          onChange={(event) => onReasoningEffortChange(
            event.target.value ? event.target.value as TextReasoningEffort : undefined
          )}
          disabled={reasoningEfforts.length === 0}
          className={`nodrag nowheel !w-full font-mono text-text-dark ${NODE_CONTROL_CHIP_CLASS}`}
        >
          <option value="">{t('node.textModel.reasoningDefault')}</option>
          {reasoningEfforts.map((effort) => (
            <option key={effort} value={effort}>
              {t(`node.textModel.reasoning.${effort}`)}
            </option>
          ))}
        </UiSelect>
      </div>
    </div>
  );
}
