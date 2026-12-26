import { imageSale } from '@/features/managed/generationCredits';
import { z } from 'zod';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { mapManagedModelToImageDefinition } from '@/features/managed/managedModelMapping';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { buildCanvasAgentSnapshot } from '@/features/canvas-agent/application/canvasAgentSnapshot';
import { assertWorkflowModel, workflowModels } from '@/features/canvas-agent/application/workflowModels';
import { materializeImageReferencePrompt } from '@/features/canvas/application/imageReferencePrompt';
import { resolveSeedanceVideoGraphInputs } from '@/features/canvas/application/seedanceVideoGraphInputs';
import { resolveEffectivePromptForNode, resolveTextGenerationInputs } from '@/features/canvas/application/textGenerationInputs';
import { isVideoModel, resolveVideoPlan } from '@/features/canvas/application/videoGenerationPlan';
import {
  AUTO_REQUEST_ASPECT_RATIO, CANVAS_NODE_TYPES, DEFAULT_IMAGE_OUTPUT_COUNT, IMAGE_OUTPUT_COUNTS,
  isExportImageNode, isImageEditNode, isVideoGenNode, type CanvasEdge, type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';

const text = z.string().min(1).max(20_000).refine(value => !/data:[^,\s:]*;base64,/i.test(value));
const id = text.max(160);
const itemSchema = z.strictObject({
  nodeId: id, kind: z.enum(['image', 'video']), label: text.max(500), prompt: text,
  model: id, modelName: text.max(500), resolution: text.max(32), aspectRatio: text.max(32),
  count: z.literal(IMAGE_OUTPUT_COUNTS), duration: z.int().nonnegative().optional(),
  transparentBackground: z.boolean().optional(),
  referenceCostWarning: z.literal(true).optional(),
  estimate: z.number().nonnegative().nullable(), references: z.array(id).max(70),
  dependency: id.optional(), inputMode: z.enum(['first-last', 'automatic']).optional(),
});

export const workflowReviewSchema = z.strictObject({
  projectId: id, revision: id, fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  items: z.array(itemSchema).min(1).max(48), imageCount: z.int().nonnegative(),
}).refine(({ items, imageCount }) => (
  new Set(items.map(item => item.nodeId)).size === items.length
  && items.reduce((sum, item) => item.kind === 'image' ? sum + item.count : sum, 0) === imageCount
));

export type WorkflowReview = z.infer<typeof workflowReviewSchema>;
export type WorkflowReviewItem = z.infer<typeof itemSchema>;

export function validateWorkflowNodes(
  nodes: readonly CanvasNode[], edges: readonly CanvasEdge[], nodeIds: readonly string[],
): WorkflowReviewItem[] {
  if (!nodeIds.length || nodeIds.length > 48 || new Set(nodeIds).size !== nodeIds.length) {
    throw new Error('invalid_workflow_nodes');
  }
  const byId = new Map(nodes.map(node => [node.id, node]));
  const models = useManagedCatalogStore.getState().models;
  const items = nodeIds.map((nodeId): WorkflowReviewItem => {
    const node = byId.get(nodeId);
    if (!isImageEditNode(node) && !(isVideoGenNode(node) && node.type === CANVAS_NODE_TYPES.autoVideo)) {
      throw new Error('unsupported_workflow_node');
    }
    const model = models.find(m => m.public_model_id === node.data.model);
    if (!model) throw new Error('workflow_model_unavailable');
    const group = node.parentId && byId.get(node.parentId);
    const title = group && group.data.workflowGroup ? group : node;
    const common = {
      nodeId, label: resolveNodeDisplayName(title.type, title.data),
      model: model.public_model_id, modelName: model.display_name,
    };

    if (isImageEditNode(node)) {
      const { imageInputs, blockingImageNodeIds } = resolveTextGenerationInputs(nodeId, nodes, edges);
      if (blockingImageNodeIds.length) throw new Error('workflow_reference_unavailable');
      assertWorkflowModel(node, imageInputs.length);
      const local = materializeImageReferencePrompt(node.data.prompt, imageInputs).trim();
      const prompt = resolveEffectivePromptForNode(nodeId, local, nodes, edges);
      if (!prompt.trim()) throw new Error('workflow_model_and_prompt_required');
      const definition = mapManagedModelToImageDefinition(model);
      const count = node.data.outputCount ?? DEFAULT_IMAGE_OUTPUT_COUNT;
      const ratio = node.data.requestAspectRatio ?? AUTO_REQUEST_ASPECT_RATIO;
      return {
        ...common, kind: 'image', prompt, references: imageInputs.map(input => input.nodeId),
        resolution: node.data.size, transparentBackground: definition.supportsTransparentBackground
          && node.data.transparentBackground === true,
        aspectRatio: ratio === AUTO_REQUEST_ASPECT_RATIO && !imageInputs.length ? definition.defaultAspectRatio : ratio,
        count, estimate: imageSale(definition.imagePrices, node.data.size, imageInputs.length, count),
      };
    }

    if (!isVideoModel(model)) throw new Error('workflow_model_unavailable');
    const { workflowImageNodeId, workflowSelectedImageId, workflowImageOrder, inputMode } = node.data;
    const media = resolveSeedanceVideoGraphInputs(nodeId, nodes, edges);
    const dependency = workflowSelectedImageId ? undefined : workflowImageNodeId;
    if (dependency) {
      if (!nodeIds.includes(dependency) || !isImageEditNode(byId.get(dependency))) {
        throw new Error('workflow_candidate_required');
      }
      // Validate the reserved frame before any paid image is submitted. Only the runtime
      // can replace this symbolic input with a completed candidate and execute the plan.
      media.splice(workflowImageOrder ?? media.length, 0, {
        sourceNodeId: dependency, type: 'image', url: 'workflow:pending',
      });
    } else if (workflowSelectedImageId) {
      const selected = byId.get(workflowSelectedImageId);
      if (!isExportImageNode(selected) || selected.data.isGenerating || selected.data.generationError
        || !selected.data.imageUrl || !edges.some(e => e.source === workflowImageNodeId && e.target === selected.id)) {
        throw new Error('workflow_candidate_unavailable');
      }
    }
    assertWorkflowModel(node, media.filter(item => item.type === 'image').length);
    const prompt = resolveEffectivePromptForNode(nodeId, node.data.prompt, nodes, edges);
    const plan = resolveVideoPlan(model, dependency ? { ...node.data, workflowSelectedImageId: dependency } : node.data,
      prompt, media, inputMode === 'first-last', i18n.t);
    if (plan.error) throw new Error('invalid_workflow_video_inputs');
    const { resolution, aspect_ratio, seconds } = plan.request.params;
    return {
      ...common, kind: 'video', prompt: plan.request.prompt, resolution, aspectRatio: aspect_ratio,
      ...(plan.referenceCostWarning && { referenceCostWarning: true }),
      count: 1, duration: seconds, estimate: plan.estimatedSale, inputMode, dependency,
      references: media.map(item => item.sourceNodeId),
    };
  });
  return items.map(item => itemSchema.parse(item));
}

function readReview(projectId: string, nodeIds: string[]) {
  const project = useProjectStore.getState().getCurrentProject();
  if (!project || project.id !== projectId) throw new Error('project_changed');
  const { session, status } = useManagedSessionStore.getState();
  if (!session?.account.user_id || status !== 'authenticated') throw new Error('workflow_account_required');
  const { nodes, edges, currentViewport } = useCanvasStore.getState();
  const { revision } = buildCanvasAgentSnapshot({
    projectId, projectName: project.name, nodes, edges, viewport: currentViewport, selectedNodeIds: [],
  });
  const items = validateWorkflowNodes(nodes, edges, nodeIds);
  const imageCount = items.reduce((sum, item) => item.kind === 'image' ? sum + item.count : sum, 0);
  const preview = { projectId, revision, items, imageCount };
  const selected = new Set(items.map(item => item.model));
  const models = useManagedCatalogStore.getState().models;
  const contracts = workflowModels(models.filter(model => selected.has(model.public_model_id)));
  const scope = JSON.stringify([session.account.user_id, contracts, preview]);
  return { preview, scope };
}

async function captureReview(projectId: string, nodeIds: string[]) {
  const { preview, scope } = readReview(projectId, nodeIds);
  const bytes = new TextEncoder().encode(scope);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const fingerprint = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  const review = workflowReviewSchema.parse({ ...preview, fingerprint });
  const assertCurrent = () => {
    if (readReview(projectId, nodeIds).scope !== scope) throw new Error('workflow_changed');
  };
  assertCurrent();
  return { review, assertCurrent };
}

export async function createWorkflowReview(projectId: string, nodeIds: string[]): Promise<WorkflowReview> {
  return (await captureReview(projectId, nodeIds)).review;
}

export async function assertWorkflowReview(review: WorkflowReview, nodeIds: string[]): Promise<() => void> {
  const current = await captureReview(review.projectId, nodeIds);
  const expected = JSON.stringify(current.review);
  const assertUnchanged = () => {
    if (JSON.stringify(workflowReviewSchema.parse(review)) !== expected) throw new Error('workflow_changed');
  };
  assertUnchanged();
  return () => {
    assertUnchanged();
    current.assertCurrent();
  };
}
