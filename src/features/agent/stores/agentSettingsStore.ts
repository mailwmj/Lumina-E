import { isDesktop } from '@/platform/runtime';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { TEXT_REASONING_EFFORTS, type TextReasoningEffort } from '@/features/canvas/models/types';
import { resolveImageGenerationResolution } from '@/features/canvas/models/imageGenerationOptions';

export const AGENT_MAX_IMAGES_LIMIT = 8;
export const DEFAULT_AGENT_MAX_IMAGES_PER_TURN = 4;
export const DEFAULT_AGENT_REASONING_EFFORT: TextReasoningEffort = 'max';

export interface AgentModelChoice {
  llmModelId: string | null;
  imageModelId: string | null;
  imageResolution: string;
}

interface AgentSettingsState {
  maxImagesPerTurn: number;
  reasoningEffort: TextReasoningEffort | null;
  /** Seeds the model pickers of a new thread; each thread then keeps its own choice. */
  lastModelChoice: AgentModelChoice;
  setMaxImagesPerTurn: (value: number) => void;
  setReasoningEffort: (value: TextReasoningEffort | null) => void;
  setLastModelChoice: (choice: AgentModelChoice) => void;
}

export function normalizeMaxImagesPerTurn(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    return DEFAULT_AGENT_MAX_IMAGES_PER_TURN;
  }
  return Math.min(AGENT_MAX_IMAGES_LIMIT, Math.max(1, Math.round(numeric)));
}

function normalizeReasoningEffort(value: unknown): TextReasoningEffort | null {
  if (value === null) {
    return null;
  }
  return TEXT_REASONING_EFFORTS.includes(value as TextReasoningEffort)
    ? value as TextReasoningEffort
    : DEFAULT_AGENT_REASONING_EFFORT;
}

function normalizeModelChoice(value: unknown): AgentModelChoice {
  const record = value as Partial<AgentModelChoice> | null | undefined;
  const llmModelId = typeof record?.llmModelId === 'string' && record.llmModelId.trim()
    ? record.llmModelId.trim()
    : null;
  const imageModelId = typeof record?.imageModelId === 'string' && record.imageModelId.trim()
    ? record.imageModelId.trim()
    : null;
  const imageResolution = typeof record?.imageResolution === 'string' && record.imageResolution.trim()
    ? record.imageResolution.trim()
    : resolveImageGenerationResolution(undefined).value;
  return {
    llmModelId,
    imageModelId,
    imageResolution,
  };
}

export const useAgentSettingsStore = create<AgentSettingsState>()(
  persist(
    (set) => ({
      maxImagesPerTurn: DEFAULT_AGENT_MAX_IMAGES_PER_TURN,
      reasoningEffort: DEFAULT_AGENT_REASONING_EFFORT,
      lastModelChoice: {
        llmModelId: null,
        imageModelId: null,
        imageResolution: resolveImageGenerationResolution(undefined).value,
      },
      setMaxImagesPerTurn: (value) => set({ maxImagesPerTurn: normalizeMaxImagesPerTurn(value) }),
      setReasoningEffort: (value) => set({ reasoningEffort: normalizeReasoningEffort(value) }),
      setLastModelChoice: (choice) => set({ lastModelChoice: normalizeModelChoice(choice) }),
    }),
    {
      name: 'agent-settings-storage',
      skipHydration: !isDesktop(),
      version: 2,
      migrate: (persisted) => {
        const record = (persisted ?? {}) as Partial<AgentSettingsState>;
        return {
          maxImagesPerTurn: normalizeMaxImagesPerTurn(record.maxImagesPerTurn),
          reasoningEffort: 'reasoningEffort' in record
            ? normalizeReasoningEffort(record.reasoningEffort)
            : DEFAULT_AGENT_REASONING_EFFORT,
          lastModelChoice: normalizeModelChoice(record.lastModelChoice),
        };
      },
      merge: (persisted, current) => {
        const record = (persisted ?? {}) as Partial<AgentSettingsState>;
        return {
          ...current,
          maxImagesPerTurn: normalizeMaxImagesPerTurn(record.maxImagesPerTurn ?? current.maxImagesPerTurn),
          reasoningEffort: 'reasoningEffort' in record
            ? normalizeReasoningEffort(record.reasoningEffort)
            : current.reasoningEffort,
          lastModelChoice: normalizeModelChoice(record.lastModelChoice),
        };
      },
    }
  )
);
