import { BrainCircuit, Image as ImageIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentThreadRecord } from '@/commands/agentThreads';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/beui/motion/select';
import { agentModelCapabilityKey, useAgentSettingsStore, type AgentModelChoice } from '@/features/agent/stores/agentSettingsStore';
import { listConfiguredTextModels } from '@/features/canvas/application/textModelSelection';
import { listConfiguredImageModels } from '@/features/canvas/models/availableModels';
import { IMAGE_GENERATION_RESOLUTION_OPTIONS, resolveImageGenerationResolution } from '@/features/canvas/models/imageGenerationOptions';
import { useSettingsStore } from '@/stores/settingsStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';

const TRIGGER_CLASS = 'h-8 w-full min-w-0 max-w-[125px] rounded-xl border-0 bg-transparent px-2 py-0 text-xs hover:bg-muted focus-visible:ring-2';
const SEPARATOR = '\u0000';

export function threadModelChoice(thread: AgentThreadRecord): AgentModelChoice {
  return {
    llm: thread.llmApiId && thread.llmModelId ? { apiId: thread.llmApiId, modelId: thread.llmModelId } : null,
    imageModelId: thread.imageModelId,
    imageResolution: resolveImageGenerationResolution(thread.imageResolution ?? undefined).value,
  };
}

export function ModelPickers({ thread, disabled, onChange }: {
  thread: AgentThreadRecord;
  disabled: boolean;
  onChange: (choice: AgentModelChoice) => void;
}) {
  const { t } = useTranslation();
  const [openId, setOpenId] = useState<'llm' | 'image' | 'resolution' | null>(null);
  const textApis = useSettingsStore((state) => state.textApis);
  const openAiImageApi = useSettingsStore((state) => state.openAiImageApi);
  const chaomoImageApi = useSettingsStore((state) => state.chaomoImageApi);
  const customImageApis = useSettingsStore((state) => state.customImageApis);
  const capabilities = useAgentSettingsStore((state) => state.modelCapabilities);
  const textModels = useMemo(() => listConfiguredTextModels(textApis), [textApis]);
  const managedModels = useManagedCatalogStore((state) => state.models);
  const imageModels = useMemo(
    () => listConfiguredImageModels({ openAiImageApi, chaomoImageApi, customImageApis, managedModels }),
    [chaomoImageApi, customImageApis, managedModels, openAiImageApi],
  );
  const ambiguousModelIds = useMemo(() => {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const model of textModels) (seen.has(model.modelId) ? repeated : seen).add(model.modelId);
    return repeated;
  }, [textModels]);
  const choice = threadModelChoice(thread);
  const llmValue = choice.llm ? `${choice.llm.apiId}${SEPARATOR}${choice.llm.modelId}` : '';
  const llmLabel = textModels.find((model) => model.apiId === choice.llm?.apiId && model.modelId === choice.llm?.modelId);
  const imageLabel = imageModels.find((model) => model.id === choice.imageModelId);

  return (
    <div className="flex min-w-0 items-center">
      <Select
        value={llmValue}
        onValueChange={(value) => {
          const [apiId, modelId] = value.split(SEPARATOR);
          onChange({ ...choice, llm: { apiId, modelId } });
        }}
        disabled={disabled || textModels.length === 0}
        open={openId === 'llm'}
        onOpenChange={(open) => setOpenId(open ? 'llm' : null)}
        className="min-w-0"
      >
        <SelectTrigger hideChevron className={TRIGGER_CLASS}>
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <BrainCircuit className="size-3.5 shrink-0" />
            <span className="truncate">{llmLabel?.modelId ?? t(textModels.length ? 'agent.models.chooseModel' : 'agent.models.noTextModel')}</span>
          </span>
        </SelectTrigger>
        <SelectContent className="right-auto w-56 shadow-none">
          {textModels.map((model) => {
            const noTools = capabilities[agentModelCapabilityKey(model)]?.tools === false;
            const note = noTools ? t('agent.models.noToolSupport') : ambiguousModelIds.has(model.modelId) ? model.apiName : null;
            return (
              <SelectItem key={`${model.apiId}${SEPARATOR}${model.modelId}`} value={`${model.apiId}${SEPARATOR}${model.modelId}`} disabled={noTools} className="py-2">
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate text-sm text-foreground">{model.modelId}</span>
                  {note ? <span className="shrink-0 text-xs text-muted-foreground">{note}</span> : null}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      <Select
        value={choice.imageModelId ?? ''}
        onValueChange={(imageModelId) => onChange({ ...choice, imageModelId })}
        disabled={disabled || imageModels.length === 0}
        open={openId === 'image'}
        onOpenChange={(open) => setOpenId(open ? 'image' : null)}
        className="min-w-0"
      >
        <SelectTrigger hideChevron className={TRIGGER_CLASS}>
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <ImageIcon className="size-3.5 shrink-0" />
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
        value={choice.imageResolution}
        onValueChange={(imageResolution) => onChange({ ...choice, imageResolution })}
        disabled={disabled || !imageLabel}
        open={openId === 'resolution'}
        onOpenChange={(open) => setOpenId(open ? 'resolution' : null)}
        className="shrink-0"
      >
        <SelectTrigger hideChevron className={TRIGGER_CLASS}>
          <span className="sr-only">{t('agent.models.resolution')}</span>
          <span className="text-muted-foreground">{choice.imageResolution}</span>
        </SelectTrigger>
        <SelectContent className="left-auto w-24 shadow-none">
          {IMAGE_GENERATION_RESOLUTION_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value} className="py-2">
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
