import { isTauri } from '@tauri-apps/api/core';
import { tool } from 'ai';
import { z } from 'zod';

import { workflowToolSchemas as schemas } from '../../../../../canvas-agent/src/canvas/workflowSchema';
import { CANVAS_NODE_TYPES as types, type CanvasNodeType } from '@/features/canvas/domain/canvasNodes';
import { publicDiagnostic } from '@/features/canvas-agent/application/agentPublicData';
import { CanvasAgentActionError } from '@/features/canvas-agent/application/canvasAgentAction';
import { buildCanvasAgentSnapshot } from '@/features/canvas-agent/application/canvasAgentSnapshot';
import { buildWorkflow } from '@/features/canvas-agent/application/workflowBuild';
import { workflowModels } from '@/features/canvas-agent/application/workflowModels';
import type { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { selectWorkflowImage } from '@/features/canvas-agent/application/workflowSelection';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import type { TurnBudgetCounter } from '../turnBudget';
import { assertWorkflowReview, type WorkflowReview } from '../workflowApproval';
import { updateWorkflow, updateWorkflowInput } from './updateWorkflow';

export interface WorkflowToolContext {
  projectId: string;
  runs: WorkflowRuns;
  budget: TurnBudgetCounter;
  approved: ReadonlyMap<string, { requestId: string; review: WorkflowReview }>;
  imageModelId: string | null;
  imageResolution: string;
}

// Chat attachments have already been imported on send. Never accept the MCP file-import field here.
const buildInput = z.strictObject({ shots: schemas.canvas_build_workflow.shape.shots });
const runInput = schemas.canvas_run_workflow.pick({ nodeIds: true });
const selectInput = schemas.canvas_select_workflow_image.pick({ imageNodeId: true, videoNodeId: true });
const statusInput = schemas.canvas_workflow_status.pick({ requestId: true });
const contextInput = z.strictObject({ offset: z.int().nonnegative().optional() });

function snapshot(projectId: string) {
  const { nodes, edges, currentViewport } = useCanvasStore.getState();
  return buildCanvasAgentSnapshot({
    projectId, projectName: '', nodes, edges, viewport: currentViewport,
    selectedNodeIds: nodes.filter(node => node.selected).map(node => node.id),
  });
}

function mediaStatus(data: Record<string, unknown>) {
  if (data.generationRecoveryState === 'attention_required') return 'attention_required';
  if (data.isGenerating) return 'running';
  if (data.generationError) return 'failed';
  return data.imageUrl || data.referenceImageUrl || data.videoUrl ? 'ready' : 'empty';
}

const visibleTypes: readonly CanvasNodeType[] = [
  types.upload, types.imageEdit, types.exportImage, types.autoVideo, types.exportVideo, types.group,
];
const contextFields = [
  'displayName', 'label', 'model', 'size', 'resolution', 'aspectRatio', 'requestAspectRatio',
  'duration', 'inputMode', 'outputCount', 'workflowImageNodeId', 'workflowImageOrder',
  'workflowSelectedImageId', 'generationBatchIndex',
];

function workflowContext(projectId: string, offset: number) {
  const { nodes, edges } = snapshot(projectId);
  const visible = nodes.filter(node => visibleTypes.includes(node.type));
  const sources = new Map(useCanvasStore.getState().nodes.map(node => [node.id, node.data]));
  const page = visible.slice(offset, offset + 100);
  const ids = new Set(page.map(node => node.id));
  return {
    nodes: page.map(({ id, type, parentId, selected, data }) => {
      const fields: Record<string, string | number> = {};
      for (const key of contextFields) {
        const value = data[key];
        if (typeof value === 'number') fields[key] = value;
        if (typeof value === 'string') fields[key] = publicDiagnostic(value);
      }
      if (type === types.upload || type === types.exportImage || type === types.exportVideo) {
        fields.status = mediaStatus(sources.get(id)!);
      }
      return {
        id, type, parentId, selected,
        data: fields,
      };
    }),
    edges: edges.filter(edge => ids.has(edge.target)).map(({ source, target, inputOrder }) =>
      ({ source, target, inputOrder })),
    nextOffset: offset + page.length < visible.length ? offset + page.length : null,
  };
}

function account() {
  const { session, status } = useManagedSessionStore.getState();
  return status === 'authenticated' ? session?.account.user_id : undefined;
}

export class WorkflowToolError extends Error {}

function safeError(error: unknown): WorkflowToolError {
  if (error instanceof CanvasAgentActionError && error.code === 'INVALID_WORKFLOW') return new WorkflowToolError('invalid_workflow');
  if (error instanceof Error && /^(?:project_changed|invalid_workflow|(?:invalid_|unsupported_)?workflow_[a-z_]+)$/.test(error.message)) {
    return new WorkflowToolError(error.message);
  }
  if (error instanceof z.ZodError) return new WorkflowToolError('invalid_workflow');
  return new WorkflowToolError('workflow_failed');
}

export function createWorkflowTools(context: WorkflowToolContext) {
  const { projectId, runs, budget } = context;
  const owner = account();
  const assertScope = (signal: AbortSignal | undefined) => {
    if (signal?.aborted) throw new Error('workflow_cancelled');
    if (!owner || account() !== owner) throw new Error('workflow_account_changed');
    if (useProjectStore.getState().getCurrentProject()?.id !== projectId) throw new Error('project_changed');
  };
  async function currentModels(signal: AbortSignal | undefined) {
    const catalog = useManagedCatalogStore.getState();
    const current = () => !signal?.aborted && owner === account()
      && useProjectStore.getState().getCurrentProject()?.id === projectId;
    const models = isTauri() ? await catalog.load(current, true) : catalog.models;
    assertScope(signal);
    return models;
  }
  async function execute<T>(signal: AbortSignal | undefined, operation: () => T | Promise<T>): Promise<T> {
    try {
      assertScope(signal);
      return await operation();
    } catch (error) {
      throw safeError(error);
    }
  }
  return {
    list_models: tool({
      description: 'List public image and video models, reference limits, settings and available prices.',
      inputSchema: z.strictObject({}),
      execute: (_, { abortSignal }) => execute(abortSignal, async () =>
        ({ models: workflowModels(await currentModels(abortSignal)) })),
    }),
    get_workflow_context: tool({
      description: 'Read live shot groups, generator IDs, media status and ordered inputs. Pass nextOffset as offset for more.',
      inputSchema: contextInput,
      execute: ({ offset }, { abortSignal }) => execute(abortSignal, () => workflowContext(projectId, offset ?? 0)),
    }),
    build_workflow: tool({
      description: [
        'Create ordered shot groups in one canvas edit, without running or charging.',
        'Use only ready canvas image IDs as references. For video use $image for this shot’s generated image.',
        'For first-last mode give the first image then the optional last image. Omit video references to use the shot image.',
      ].join(' '),
      inputSchema: buildInput,
      execute: (input, { abortSignal }) => execute(abortSignal, () => {
        const { shots } = buildInput.parse(input);
        const baseRevision = snapshot(projectId).revision;
        const request = schemas.canvas_build_workflow.parse({
          projectId, baseRevision,
          shots: shots.map(shot => {
            if (!shot.image || !context.imageModelId || (shot.image.model && shot.image.model !== context.imageModelId)) {
              return shot;
            }
            return { ...shot, image: {
              ...shot.image, model: context.imageModelId, resolution: shot.image.resolution ?? context.imageResolution,
            } };
          }),
        });
        return buildWorkflow({ type: 'build_workflow', ...request }, () => {
          assertScope(abortSignal);
          if (baseRevision !== snapshot(projectId).revision) throw new Error('workflow_changed');
        });
      }),
    }),
    update_workflow: tool({
      description: [
        'Revise existing workflow image or video generator settings in place, once per node.',
        'Other settings, positions, connections and selected results stay unchanged. No charge.',
        'Use outputCount for images, duration and inputMode for video. Only include changed settings.',
      ].join(' '),
      inputSchema: updateWorkflowInput,
      execute: (input, { abortSignal }) => execute(abortSignal, () => updateWorkflow(input, runs)),
    }),
    select_workflow_image: tool({
      description: 'Use a ready image result from the same shot as the video input. Does not run the video.',
      inputSchema: selectInput,
      execute: (input, { abortSignal }) => execute(abortSignal, () => {
        const selection = selectInput.parse(input);
        runs.assertIdle([selection.videoNodeId]);
        return selectWorkflowImage(selection);
      }),
    }),
    run_workflow: tool({
      description: [
        'Request approval to run the specified image and video generator node IDs, excluding result IDs.',
        'Include both stages to wait for all images and use the first candidate unless another is pinned.',
        'For manual review run image generators only. Returns a requestId for workflow_status without waiting.',
      ].join(' '),
      inputSchema: runInput,
      needsApproval: true,
      execute: ({ nodeIds }, { toolCallId, abortSignal }) => execute(abortSignal, async () => {
        const approval = context.approved.get(toolCallId);
        if (!approval || approval.review.projectId !== projectId) throw new Error('workflow_approval_required');
        const { review, requestId } = approval;
        const request = schemas.canvas_run_workflow.parse({ projectId, baseRevision: review.revision, requestId, nodeIds });
        await currentModels(abortSignal);
        const assertCurrent = await assertWorkflowReview(review, request.nodeIds);
        assertScope(abortSignal);
        let grantedCount = 0;
        try {
          const receipt = await runs.start(request, () => {
            assertScope(abortSignal);
            assertCurrent();
            // WorkflowRuns skips this guard for receipt replays and may recheck it before dispatch.
            if (grantedCount === 0 && review.imageCount > 0) {
              if (!budget.tryGrant(review.imageCount)) throw new Error('workflow_budget_exhausted');
              grantedCount = review.imageCount;
            }
          });
          // A replay replaces the same chat part, so its persisted count must remain unchanged.
          return { ...receipt, grantedCount: review.imageCount };
        } catch (error) {
          if (grantedCount) budget.refund(grantedCount);
          throw error;
        }
      }),
    }),
    workflow_status: tool({
      description: 'Read progress, per-stage status and result node IDs by requestId. Never resubmit to check progress.',
      inputSchema: statusInput,
      execute: (input, { abortSignal }) => execute(abortSignal, async () => {
        const receipt = await runs.status({ projectId, ...statusInput.parse(input) });
        assertScope(abortSignal);
        return receipt;
      }),
    }),
  };
}
