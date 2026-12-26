import { isStepCount, ToolLoopAgent, type InferUITools, type LanguageModel, type UIMessage } from 'ai';

import type { AgentMessageMetadata, AgentTurnBudget } from '@/features/agent/domain/types';
import { extractAgentManagedError } from '@/features/agent/infrastructure/agentModelFactory';
import { logger } from '@/lib/logger';
import { buildAgentInstructions } from './agentInstructions';
import { pruneHistoryImages } from './historyImagePruning';
import { createAskUserTool } from './tools/askUserTool';
import { createGenerateImageTool } from './tools/generateImageTool';
import { createViewImagesTool } from './tools/viewImagesTool';
import { createWorkflowTools, type WorkflowToolContext } from './tools/workflowTools';
import { TurnBudgetCounter } from './turnBudget';

const MAX_STEPS_PER_RUN = 12;

export interface CanvasAgentConfig {
  model: LanguageModel;
  providerOptions: Record<string, Record<string, string>>;
  imageModelId: string | null;
  imageResolution: string;
  budget: AgentTurnBudget;
  workflow: Pick<WorkflowToolContext, 'projectId' | 'runs' | 'approved'>;
  requestedImageCount: number | null;
  /** Nodes earlier generate_image calls of this conversation created. */
  threadNodeIds: readonly string[];
  /** Derived from the managed text model catalog's supports_vision flag. */
  vision: boolean;
}

function createAgentTools(config: CanvasAgentConfig) {
  const budget = new TurnBudgetCounter(config.budget.limit, config.budget.used);
  return {
    ...createWorkflowTools({
      ...config.workflow, budget, imageModelId: config.imageModelId, imageResolution: config.imageResolution,
    }),
    generate_image: createGenerateImageTool({
      imageModelId: config.imageModelId,
      imageResolution: config.imageResolution,
      budget,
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
  const tools = createAgentTools(config);
  const activeTools = (Object.keys(tools) as AgentToolName[]).filter(name => config.vision || name !== 'view_images');

  return new ToolLoopAgent({
    model: config.model,
    instructions: buildAgentInstructions(config),
    tools,
    // Keeps one tool set (and one message type) while hiding view_images from text-only models.
    activeTools,
    maxRetries: 0,
    stopWhen: isStepCount(MAX_STEPS_PER_RUN),
    providerOptions: config.providerOptions,
    prepareStep: ({ messages }) => ({ messages: pruneHistoryImages(messages) }),
    // The SDK's default handler logs the entire upstream response.
    onError: ({ error }) => {
      const managed = extractAgentManagedError(error);
      logger.warn('[Agent] stream error', { code: managed?.code ?? 'upstream_error' });
    },
  });
}

export type CanvasAgentUIMessage = UIMessage<AgentMessageMetadata, {
  'preparing-tool': AgentToolName | null;
}, InferUITools<ReturnType<typeof createCanvasAgent>['tools']>>;
