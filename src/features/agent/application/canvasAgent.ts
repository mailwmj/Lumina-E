import { isStepCount, ToolLoopAgent, type InferUITools, type LanguageModel, type UIMessage } from 'ai';

import type { AgentMessageMetadata, AgentTurnBudget } from '@/features/agent/domain/types';
import { extractAgentManagedError } from '@/features/agent/infrastructure/agentModelFactory';
import { logger } from '@/lib/logger';
import { buildAgentInstructions } from './agentInstructions';
import { pruneHistoryImages } from './historyImagePruning';
import { createAskUserTool } from './tools/askUserTool';
import { createGenerateImageTool } from './tools/generateImageTool';
import { createViewImagesTool } from './tools/viewImagesTool';
import { TurnBudgetCounter } from './turnBudget';

const MAX_STEPS_PER_RUN = 12;

export interface CanvasAgentConfig {
  model: LanguageModel;
  providerOptions: Record<string, Record<string, string>>;
  imageModelId: string | null;
  imageResolution: string;
  budget: AgentTurnBudget;
  requestedImageCount: number | null;
  /** Nodes earlier generate_image calls of this conversation created. */
  threadNodeIds: readonly string[];
  /** Derived from the managed text model catalog's supports_vision flag. */
  vision: boolean;
}

function createAgentTools(config: CanvasAgentConfig) {
  return {
    generate_image: createGenerateImageTool({
      imageModelId: config.imageModelId,
      imageResolution: config.imageResolution,
      budget: new TurnBudgetCounter(config.budget.limit, config.budget.used),
      requestedImageCount: config.requestedImageCount,
      threadNodeIds: [...config.threadNodeIds],
    }),
    view_images: createViewImagesTool(),
    ask_user: createAskUserTool(),
  };
}

type AgentToolName = keyof ReturnType<typeof createAgentTools>;

/** One agent per run: the budget counter and instructions reflect the turn at send time. */
export function createCanvasAgent(config: CanvasAgentConfig) {
  const activeTools: AgentToolName[] = config.vision
    ? ['generate_image', 'view_images', 'ask_user']
    : ['generate_image', 'ask_user'];

  const agent = new ToolLoopAgent({
    model: config.model,
    instructions: buildAgentInstructions(config),
    tools: createAgentTools(config),
    // Keeps one tool set (and one message type) while hiding view_images from text-only models.
    activeTools,
    maxRetries: 0,
    stopWhen: isStepCount(MAX_STEPS_PER_RUN),
    providerOptions: config.providerOptions,
    prepareStep: ({ messages }) => ({ messages: pruneHistoryImages(messages) }),
  });

  // ToolLoopAgent forwards extra stream options to streamText; injecting onError suppresses
  // AI SDK's default console.error(error) so raw upstream payloads never leak into logs.
  const originalStream = agent.stream.bind(agent);
  type StreamOptions = Parameters<typeof originalStream>[0];
  type StreamOptionsWithError = StreamOptions & {
    onError?: (event: { error: unknown }) => void;
  };
  const streamWithErrorHandler = originalStream as (
    options: StreamOptionsWithError
  ) => ReturnType<typeof originalStream>;

  agent.stream = (options: StreamOptions) =>
    streamWithErrorHandler({
      onError: ({ error }) => {
        const managed = extractAgentManagedError(error);
        logger.warn('[Agent] stream error', { code: managed?.code ?? 'upstream_error' });
      },
      ...options,
    });

  return agent;
}

export type CanvasAgentUIMessage = UIMessage<AgentMessageMetadata, {
  'preparing-tool': 'ask_user' | 'generate_image' | null;
}, InferUITools<ReturnType<typeof createCanvasAgent>['tools']>>;
