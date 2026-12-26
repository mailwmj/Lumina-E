import { DirectChatTransport, isToolUIPart, lastAssistantMessageIsCompleteWithApprovalResponses, type ChatTransport, type LanguageModel, type UIMessageChunk } from 'ai';

import {
  createAgentLanguageModel,
  extractAgentManagedError,
  ManagedStreamError,
} from '@/features/agent/infrastructure/agentModelFactory';
import { useAgentSettingsStore } from '@/features/agent/stores/agentSettingsStore';
import { ASK_USER_UNANSWERED, isAskUserAnswers, type AskUserInput } from '@/features/agent/domain/agentTools';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import {
  listConfiguredImageModels,
  resolveImageModelResolution,
} from '@/features/canvas/models/availableModels';
import { resolveImageGenerationResolution } from '@/features/canvas/models/imageGenerationOptions';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useProjectStore } from '@/stores/projectStore';
import { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { WorkflowToolError } from './tools/workflowTools';
import { approvedWorkflows, prepareWorkflowChunk, recoverInterruptedApproval, removeWorkflowReview } from './workflowChat';
import { useCanvasStore } from '@/stores/canvasStore';
import { createCanvasAgent, type CanvasAgentUIMessage } from './canvasAgent';
import { collectAgentNodeIds, latestWorkflowReceipt, withReferenceContext } from './referenceContext';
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
 * it asked. Image proposals superseded by a later message are denied; other incomplete
 * calls are dropped from the model's copy of the transcript.
 */
export function withoutIncompleteToolCalls<M extends CanvasAgentUIMessage>(messages: readonly M[]): M[] {
  return messages.map((message, index) => {
    let changed = false;
    const parts = message.parts.flatMap((part) => {
      // One UI part produces both a call and a result. Without input, the SDK omits
      // the required function.arguments field when replaying the call.
      if (isToolUIPart(part) && part.state === 'output-error' && part.input === undefined) {
        changed = true;
        return [];
      }
      if (index < messages.length - 1 && (part.type === 'tool-run_workflow' || part.type === 'tool-generate_image')) {
        if (part.state === 'approval-responded' && part.approval.approved) {
          changed = true;
          return [recoverInterruptedApproval(part) as M['parts'][number]];
        }
        if (part.state === 'approval-requested') {
          changed = true;
          return [{ ...part, state: 'approval-responded', approval: { ...part.approval, approved: false } } as M['parts'][number]];
        }
      }
      if (!isToolUIPart(part) || !INCOMPLETE_TOOL_STATES.has(part.state)) {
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

/** The calls still waiting for an answer in the last assistant message. */
export function pendingQuestionCallIds(messages: readonly CanvasAgentUIMessage[]): string[] {
  const last = messages[messages.length - 1];
  if (last?.role !== 'assistant') return [];
  return last.parts.flatMap((part) => part.type === 'tool-ask_user' && part.state === 'input-available' ? [part.toolCallId] : []);
}

export function shouldResumeAfterToolOutput({ messages }: { messages: CanvasAgentUIMessage[] }): boolean {
  const last = messages[messages.length - 1];
  if (last?.role !== 'assistant') return false;
  const step = last.parts.slice(last.parts.map((part) => part.type).lastIndexOf('step-start') + 1);
  const tools = step.filter(isToolUIPart);
  if (tools.some((part) => part.state === 'input-available' || part.state === 'input-streaming' || part.state === 'approval-requested')) return false;
  const questions = step.filter((part) => part.type === 'tool-ask_user');
  if (questions.some((part) => part.state === 'output-available' && !isAskUserAnswers(part.output))) return false;
  const hasAnswer = questions.some((part) => part.state === 'output-available');
  if (!tools.some((part) => part.state === 'approval-responded')) return hasAnswer;
  return lastAssistantMessageIsCompleteWithApprovalResponses({ messages })
    && (hasAnswer || tools.some((part) => part.state === 'approval-responded' && (part.approval.approved || part.approval.reason)));
}

export function agentToolChunks(projectId: string) {
  const hiddenInputs = new Set<string>();
  const questions = new Set<string>();
  const isCardTool = (name: string) => name === 'ask_user' || name === 'generate_image' || name === 'build_workflow' || name === 'run_workflow';
  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    async transform(chunk, controller) {
      if (chunk.type === 'start-step' || chunk.type === 'reset-step') {
        questions.clear();
        hiddenInputs.clear();
      }
      // Show activity without materializing a tool part whose input hasn't been validated.
      if (chunk.type === 'tool-input-start' && isCardTool(chunk.toolName)) {
        hiddenInputs.add(chunk.toolCallId);
        controller.enqueue({ type: 'data-preparing-tool', id: chunk.toolCallId, data: chunk.toolName });
        return;
      }
      if (chunk.type === 'tool-input-delta' && hiddenInputs.has(chunk.toolCallId)) return;
      if ((chunk.type === 'tool-input-available' || chunk.type === 'tool-input-error') && hiddenInputs.delete(chunk.toolCallId)) {
        controller.enqueue({ type: 'data-preparing-tool', id: chunk.toolCallId, data: null });
      }
      if (chunk.type === 'tool-input-error' && isCardTool(chunk.toolName)) chunk = { ...chunk, input: undefined };
      // Approval revalidates the normalized input. Persist only the fields in our schema.
      if (chunk.type === 'tool-approval-request') delete chunk.inputSchemaInput;
      if (chunk.type === 'tool-input-available' && chunk.toolName === 'ask_user') {
        const input = chunk.input as AskUserInput;
        const key = JSON.stringify(input.questions.map(({ id: _id, ...question }) => question));
        if (questions.has(key)) return;
        questions.add(key);
      }
      if (chunk.type === 'tool-input-available' && chunk.toolName === 'run_workflow') {
        chunk = await prepareWorkflowChunk(chunk, projectId);
      }
      controller.enqueue(chunk);
    },
  });
}

export interface AgentChatTransportDeps {
  workspace?: { projectId: string; runs: WorkflowRuns };
  resolveModel?: (publicModelId: string) => { model: LanguageModel; providerOptions: Record<string, Record<string, string>> };
}

/**
 * Builds a fresh agent for every run. Each run recomputes the turn budget from the transcript,
 * so answers and approvals continue the same turn instead of resetting it.
 */
export class AgentChatTransport implements ChatTransport<CanvasAgentUIMessage> {
  constructor(
    private readonly getThreadModels: () => AgentThreadModels,
    private readonly deps: AgentChatTransportDeps = {},
  ) {
    this.runs = deps.workspace?.runs ?? new WorkflowRuns();
  }

  private readonly runs: WorkflowRuns;

  async sendMessages(options: SendOptions): Promise<ReadableStream<UIMessageChunk>> {
    const { llmModelId, imageModelId, imageResolution } = this.getThreadModels();
    if (!llmModelId) {
      throw new ManagedStreamError({ code: 'model_unavailable', retryable: false });
    }
    const projectId = useProjectStore.getState().getCurrentProject()?.id;
    if (!projectId || (this.deps.workspace && this.deps.workspace.projectId !== projectId)) {
      throw new ManagedStreamError({ code: 'cancelled', retryable: false });
    }
    const receipt = await latestWorkflowReceipt(options.messages, this.runs, projectId);
    if (options.abortSignal?.aborted || useProjectStore.getState().getCurrentProject()?.id !== projectId) {
      throw new ManagedStreamError({ code: 'cancelled', retryable: false });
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
      workflow: { projectId, runs: this.runs, approved: approvedWorkflows(options.messages[options.messages.length - 1]) },
      imageModelId,
      imageResolution: resolvedResolution,
      budget: resolveTurnBudget(options.messages, agentSettings.maxImagesPerTurn),
      requestedImageCount,
      threadNodeIds: collectAgentNodeIds(options.messages),
      vision: selectedTextModel?.supportsVision ?? true,
    });

    const stream = await new DirectChatTransport({
      agent,
      // Chat doesn't commit a bare step-start. Publish it even after an empty model step.
      messageMetadata: ({ part }) => part.type === 'finish-step' ? {} : undefined,
      // Only workflow error codes and white-label ManagedError payloads may reach the transcript.
      onError: (error) => {
        if (error instanceof WorkflowToolError) return error.message;
        const managed = extractAgentManagedError(error);
        return JSON.stringify(managed ?? { code: 'upstream_error', retryable: false });
      },
    }).sendMessages({
      ...options,
      messages: withReferenceContext(withoutIncompleteToolCalls(options.messages).map((message) => ({
        ...message,
        parts: message.parts.map(removeWorkflowReview).filter((part) => part.type !== 'data-preparing-tool'),
      })), useCanvasStore.getState().nodes, receipt),
    });
    return stream.pipeThrough(agentToolChunks(projectId));
  }

  async reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    return null;
  }
}
