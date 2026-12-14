import { BrainCircuit, Image as ImageIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentThreadRecord } from '@/commands/agentThreads';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/beui/motion/select';
import type { AgentModelChoice } from '@/features/agent/stores/agentSettingsStore';
import { listConfiguredTextModels } from '@/features/canvas/application/textModelSelection';
import {
  listConfiguredImageModels,
  resolveImageModelResolution,
} from '@/features/canvas/models/availableModels';
import {
  IMAGE_GENERATION_RESOLUTION_OPTIONS,
  resolveImageGenerationResolution,
} from '@/features/canvas/models/imageGenerationOptions';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';

const TRIGGER_CLASS = 'h-8 w-full min-w-0 max-w-32 rounded-lg border-0 bg-transparent px-1 py-0 text-xs hover:bg-muted focus-visible:ring-2 disabled:text-muted-foreground disabled:opacity-100';

export function threadModelChoice(thread: AgentThreadRecord): AgentModelChoice {
  return {
    llmModelId: thread.llmApiId ? null : thread.llmModelId,
    imageModelId: thread.imageModelId,
    imageResolution: thread.imageResolution?.trim() || resolveImageGenerationResolution(undefined).value,
  };
}

export function ModelPickers({ thread, disabled, onChange }: {
  thread: AgentThreadRecord;
  disabled: boolean;
  onChange: (choice: AgentModelChoice) => void;
}) {
  const { t } = useTranslation();
  const [openId, setOpenId] = useState<'llm' | 'image' | 'resolution' | null>(null);
  const managedModels = useManagedCatalogStore((state) => state.models);
  const textModels = useMemo(() => listConfiguredTextModels(managedModels), [managedModels]);
  const imageModels = useMemo(
    () => listConfiguredImageModels({ managedModels }),
    [managedModels],
  );
  const choice = threadModelChoice(thread);
  const llmValue = choice.llmModelId ?? '';
  const llmLabel = textModels.find((model) => model.publicModelId === choice.llmModelId);
  const imageLabel = imageModels.find((model) => model.id === choice.imageModelId);
  const resolutionOptions = imageLabel ? imageLabel.resolutions : IMAGE_GENERATION_RESOLUTION_OPTIONS;
  const effectiveResolution = imageLabel
    ? resolveImageModelResolution(imageLabel, choice.imageResolution).value
    : choice.imageResolution;

  return (
    <div className="flex min-w-0 items-center">
      <Select
        value={llmValue}
        onValueChange={(llmModelId) => onChange({ ...choice, llmModelId })}
        disabled={disabled || textModels.length === 0}
        open={openId === 'llm'}
        onOpenChange={(open) => setOpenId(open ? 'llm' : null)}
        className="min-w-0"
      >
        <SelectTrigger hideChevron className={TRIGGER_CLASS}>
          <span className="flex min-w-0 items-center gap-1" title={llmLabel?.displayName}>
            {textModels.length > 0 && <BrainCircuit className="size-4 shrink-0" />}
            <span className="truncate">{llmLabel?.displayName ?? t(textModels.length ? 'agent.models.chooseModel' : 'agent.models.noTextModel')}</span>
          </span>
        </SelectTrigger>
        <SelectContent className="right-auto w-56 shadow-none">
          {textModels.map((model) => {
            const noTools = !model.supportsTools;
            return (
              <SelectItem key={model.publicModelId} value={model.publicModelId} disabled={noTools} className="py-2">
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate text-sm text-foreground">{model.displayName}</span>
                  {noTools ? <span className="shrink-0 text-xs text-muted-foreground">{t('agent.models.noToolSupport')}</span> : null}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      <Select
        value={choice.imageModelId ?? ''}
        onValueChange={(imageModelId) => {
          const nextImage = imageModels.find((model) => model.id === imageModelId);
          const nextResolution = nextImage
            ? resolveImageModelResolution(nextImage, choice.imageResolution).value
            : choice.imageResolution;
          onChange({ ...choice, imageModelId, imageResolution: nextResolution });
        }}
        disabled={disabled || imageModels.length === 0}
        open={openId === 'image'}
        onOpenChange={(open) => setOpenId(open ? 'image' : null)}
        className="min-w-0"
      >
        <SelectTrigger hideChevron className={TRIGGER_CLASS}>
          <span className="flex min-w-0 items-center gap-1" title={imageLabel?.displayName}>
            {imageModels.length > 0 && <ImageIcon className="size-4 shrink-0" />}
            <span className="truncate">{imageLabel?.displayName ?? t(imageModels.length ? 'agent.models.chooseModel' : 'agent.models.noImageModel')}</span>
          </span>
        </SelectTrigger>
        <SelectContent className="right-auto w-56 shadow-none">
          {imageModels.map((model) => (
            <SelectItem key={model.id} value={model.id} className="py-2">
              <span className="truncate text-sm text-foreground">{model.displayName}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={effectiveResolution}
        onValueChange={(imageResolution) => onChange({ ...choice, imageResolution })}
        disabled={disabled || !imageLabel}
        open={openId === 'resolution'}
        onOpenChange={(open) => setOpenId(open ? 'resolution' : null)}
        className="shrink-0"
      >
        <SelectTrigger hideChevron className={TRIGGER_CLASS}>
          <span className="sr-only">{t('agent.models.resolution')}</span>
          <span>{effectiveResolution}</span>
        </SelectTrigger>
        <SelectContent className="left-auto w-24 shadow-none">
          {resolutionOptions.map((option) => (
            <SelectItem key={option.value} value={option.value} className="py-2">
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
