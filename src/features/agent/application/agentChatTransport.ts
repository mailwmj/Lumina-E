import { DirectChatTransport, type ChatTransport, type LanguageModel, type UIMessageChunk } from 'ai';

import {
  createAgentLanguageModel,
  extractAgentManagedError,
  ManagedStreamError,
} from '@/features/agent/infrastructure/agentModelFactory';
import { useAgentSettingsStore } from '@/features/agent/stores/agentSettingsStore';
import { ASK_USER_UNANSWERED, isAskUserAnswers } from '@/features/agent/domain/agentTools';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import {
  listConfiguredImageModels,
  resolveImageModelResolution,
} from '@/features/canvas/models/availableModels';
import { resolveImageGenerationResolution } from '@/features/canvas/models/imageGenerationOptions';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { createCanvasAgent, type CanvasAgentUIMessage } from './canvasAgent';
import { collectAgentNodeIds, withReferenceContext } from './referenceContext';
import { resolveTurnBudget, resolveTurnImageCount } from './turnBudget';

/** The thread's own model choice, read at send time so switching pickers applies to the next send. */
export interface AgentThreadModels {
  llmModelId: string | null;
  imageModelId: string | null;
  imageResolution: string | null;
}

type SendOptions = Parameters<ChatTransport<CanvasAgentUIMessage>['sendMessages']>[0];

const INCOMPLETE_TOOL_STATES = new Set(['input-streaming', 'input-available']);

/**
 * A stopped run or an ask_user the user skipped leaves tool calls without results, which
 * providers reject. A skipped ask_user is closed as unanswered so the model still sees what
 * it asked; other incomplete calls are dropped from the model's copy of the transcript.
 */
export function withoutIncompleteToolCalls<M extends CanvasAgentUIMessage>(messages: readonly M[]): M[] {
  return messages.map((message) => {
    let changed = false;
    const parts = message.parts.flatMap((part) => {
      if (!part.type.startsWith('tool-') || !INCOMPLETE_TOOL_STATES.has((part as { state?: string }).state ?? '')) {
        return [part];
      }
      changed = true;
      if (part.type === 'tool-ask_user' && part.state === 'input-available') {
        return [{ ...part, state: 'output-available', output: ASK_USER_UNANSWERED } as M['parts'][number]];
      }
      return [];
    });
    return changed ? { ...message, parts } : message;
  });
}

/** The ask_user call still waiting for the user, if the conversation ends on one. */
export function pendingQuestionCallId(messages: readonly CanvasAgentUIMessage[]): string | null {
  const last = messages[messages.length - 1];
  if (last?.role !== 'assistant') return null;
  const pending = last.parts.find((part) => part.type === 'tool-ask_user' && part.state === 'input-available');
  return pending && 'toolCallId' in pending ? pending.toolCallId : null;
}

/**
 * Resubmit only right after the user answered ask_user. Never after a stopped generation,
 * and never once the model already replied to the answer (that would loop).
 */
export function shouldResumeAfterToolOutput({ messages }: { messages: CanvasAgentUIMessage[] }): boolean {
  const last = messages[messages.length - 1];
  if (last?.role !== 'assistant') return false;
  const lastToolIndex = last.parts.map((part) => part.type.startsWith('tool-')).lastIndexOf(true);
  const lastTool = last.parts[lastToolIndex] as { type: string; state?: string; output?: unknown } | undefined;
  const repliedAfter = last.parts.slice(lastToolIndex + 1).some((part) => part.type === 'text');
  // A cancel or a chat reply also closes the question, but must not trigger a run of its own.
  return lastTool?.type === 'tool-ask_user' && lastTool.state === 'output-available'
    && isAskUserAnswers(lastTool.output) && !repliedAfter;
}

export interface AgentChatTransportDeps {
  resolveModel?: (publicModelId: string) => { model: LanguageModel; providerOptions: Record<string, Record<string, string>> };
}

/**
 * Builds a fresh agent for every run. Each run recomputes the turn budget from the transcript,
 * so the ask_user round-trip (which re-sends) continues the same turn instead of resetting it.
 */
export class AgentChatTransport implements ChatTransport<CanvasAgentUIMessage> {
  constructor(
    private readonly getThreadModels: () => AgentThreadModels,
    private readonly deps: AgentChatTransportDeps = {},
  ) {}

  async sendMessages(options: SendOptions): Promise<ReadableStream<UIMessageChunk>> {
    const { llmModelId, imageModelId, imageResolution } = this.getThreadModels();
    if (!llmModelId) {
      throw new ManagedStreamError({ code: 'model_unavailable', retryable: false });
    }
    const agentSettings = useAgentSettingsStore.getState();
    const managedModels = useManagedCatalogStore.getState().models;
    const selectedTextModel = resolveTextModelSelection(managedModels, llmModelId);
    const { model, providerOptions } = this.deps.resolveModel?.(llmModelId) ?? createAgentLanguageModel(
      managedModels,
      llmModelId,
      agentSettings.reasoningEffort,
    );
    const imageModels = listConfiguredImageModels({ managedModels });
    const selectedImageModel = imageModelId
      ? imageModels.find((candidate) => candidate.id === imageModelId)
      : undefined;
    const resolvedResolution = selectedImageModel
      ? resolveImageModelResolution(selectedImageModel, imageResolution).value
      : resolveImageGenerationResolution(imageResolution ?? undefined).value;
    const requestedImageCount = resolveTurnImageCount(options.messages);

    const agent = createCanvasAgent({
      model,
      providerOptions,
      imageModelId,
      imageResolution: resolvedResolution,
      budget: resolveTurnBudget(options.messages, agentSettings.maxImagesPerTurn),
      requestedImageCount,
      threadNodeIds: collectAgentNodeIds(options.messages),
      vision: selectedTextModel?.supportsVision ?? true,
    });

    return new DirectChatTransport({
      agent,
      // Always map errors to white-label ManagedError payloads; never surface raw upstream text.
      onError: (error) => {
        const managed = extractAgentManagedError(error);
        return JSON.stringify(managed ?? { code: 'upstream_error', retryable: false });
      },
    }).sendMessages({
      ...options,
      messages: withReferenceContext(withoutIncompleteToolCalls(options.messages), useCanvasStore.getState().nodes),
    });
  }

  async reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    return null;
  }
}
