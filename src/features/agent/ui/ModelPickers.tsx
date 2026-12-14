import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentThreadRecord } from '@/commands/agentThreads';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/beui/motion/select';
import { AspectRatio, Image, MessageCircle } from '@/components/ui/icons';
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

const TRIGGER_CLASS = 'h-8 min-w-0 justify-center gap-1 rounded-lg border-0 bg-transparent px-1 py-0 text-xs font-medium text-text-muted transition-none enabled:hover:bg-muted enabled:hover:text-text aria-expanded:bg-muted aria-expanded:text-text disabled:opacity-100';
const MENU_CLASS = 'ui-scrollbar-y max-h-[min(18rem,50vh)] w-60 overflow-y-auto overscroll-contain bg-[var(--ui-surface-elevated)] shadow-[var(--ui-shadow-panel)]';

function PickerTrigger({ icon: Icon, label, value }: { icon: typeof Image; label: string; value: string }) {
  return (
    <SelectTrigger hideChevron className={TRIGGER_CLASS}>
      <span className="flex min-w-0 items-center gap-1" title={`${label} · ${value}`}>
        <Icon className="size-3.5 shrink-0" />
        <span className="sr-only">{label} </span>
        <span className="truncate">{value}</span>
      </span>
    </SelectTrigger>
  );
}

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
  const chatName = llmLabel?.displayName ?? t(textModels.length ? 'agent.models.chooseChat' : 'agent.models.noTextModel');
  const imageName = imageLabel?.displayName ?? t(imageModels.length ? 'agent.models.chooseImage' : 'agent.models.noImageModel');
  const resolutionOptions = imageLabel ? imageLabel.resolutions : IMAGE_GENERATION_RESOLUTION_OPTIONS;
  const effectiveResolution = imageLabel
    ? resolveImageModelResolution(imageLabel, choice.imageResolution).value
    : choice.imageResolution;

  if (!textModels.length && !imageModels.length) {
    return <span className="min-w-0 truncate px-1 text-xs text-text-muted">{t('agent.models.none')}</span>;
  }

  return (
    <div className="flex min-w-0 max-w-[22rem] flex-1 items-center gap-0.5">
      <Select
        instant
        value={llmValue}
        onValueChange={(llmModelId) => onChange({ ...choice, llmModelId })}
        disabled={disabled || textModels.length === 0}
        open={openId === 'llm'}
        onOpenChange={(open) => setOpenId(open ? 'llm' : null)}
        className="min-w-0 flex-1"
      >
        <PickerTrigger icon={MessageCircle} label={t('agent.models.chat')} value={chatName} />
        <SelectContent className={`${MENU_CLASS} -left-20 right-auto`}>
          {textModels.map((model) => {
            const noTools = !model.supportsTools;
            return (
              <SelectItem key={model.publicModelId} value={model.publicModelId} disabled={noTools} className="py-2">
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="break-all text-xs text-foreground">{model.displayName}</span>
                  {noTools ? <span className="shrink-0 text-xs text-muted-foreground">{t('agent.models.noToolSupport')}</span> : null}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      <Select
        instant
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
        className="min-w-0 flex-1"
      >
        <PickerTrigger icon={Image} label={t('agent.models.image')} value={imageName} />
        <SelectContent className={`${MENU_CLASS} left-auto -right-5`}>
          {imageModels.map((model) => (
            <SelectItem key={model.id} value={model.id} className="py-2">
              <span className="break-all text-xs text-foreground">{model.displayName}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        instant
        value={effectiveResolution}
        onValueChange={(imageResolution) => onChange({ ...choice, imageResolution })}
        disabled={disabled || !imageLabel}
        open={openId === 'resolution'}
        onOpenChange={(open) => setOpenId(open ? 'resolution' : null)}
        className={imageLabel ? 'shrink-0' : 'hidden'}
      >
        <PickerTrigger icon={AspectRatio} label={t('agent.models.resolution')} value={effectiveResolution} />
        <SelectContent className={`${MENU_CLASS} left-auto w-24`}>
          {resolutionOptions.map((option) => (
            <SelectItem key={option.value} value={option.value} className="py-2 text-xs">
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
