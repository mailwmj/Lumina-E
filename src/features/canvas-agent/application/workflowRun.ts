import { z } from 'zod';
import i18n from '@/i18n';
import { useProjectStore } from '@/stores/projectStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import {
  CANVAS_NODE_TYPES, isExportImageNode, isExportVideoNode, isImageEditNode, isVideoGenNode,
  type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import { runImageGenerationNode, isImageGenerationNodeInFlight } from '@/features/canvas/application/imageGenerationRun';
import { resolveEffectivePromptForNode, resolveTextGenerationInputs } from '@/features/canvas/application/textGenerationInputs';
import { resolveSeedanceVideoGraphInputs } from '@/features/canvas/application/seedanceVideoGraphInputs';
import { isVideoModel, resolveVideoPlan } from '@/features/canvas/application/videoGenerationPlan';
import { generateVideo } from '@/features/canvas/application/videoGenerationRun';
import { assertWorkflowModel } from './workflowModels';
import { selectWorkflowImage } from './workflowSelection';

interface RunKey { projectId: string; requestId: string }
interface RunRequest extends RunKey { baseRevision: string; nodeIds: string[] }

// Only receipts survive a bridge remount. Never restore permission to submit from storage.
const stepsSchema = z.array(z.object({
  nodeId: z.string(),
  kind: z.enum(['image', 'video']),
  dependency: z.string().optional(),
  resultNodeIds: z.array(z.string()),
  status: z.enum(['waiting', 'submitting', 'submitted', 'blocked', 'failed']),
}));
type Step = z.infer<typeof stepsSchema>[number];

function receiptKey(key: RunKey) {
  if (!key.requestId || !key.projectId || useProjectStore.getState().getCurrentProject()?.id !== key.projectId) {
    throw new Error('project_changed');
  }
  const userId = useManagedSessionStore.getState().session?.account.user_id;
  return 'lumina.workflow.v1.' + JSON.stringify([userId, key.projectId, key.requestId]);
}

function resultState(node: CanvasNode | undefined) {
  if (!isExportImageNode(node) && !isExportVideoNode(node)) return 'missing';
  if (node.data.generationError) return 'failed';
  if (node.data.generationRecoveryState === 'attention_required') return 'attention_required';
  if (node.data.isGenerating) return 'running';
  return (isExportImageNode(node) ? node.data.imageUrl : node.data.videoUrl) ? 'succeeded' : 'failed';
}

function stepState(step: Step, states: string[], active: boolean) {
  if (step.status === 'blocked' || step.status === 'failed') return step.status;
  if (!states.length) return active ? step.status : 'interrupted';
  if (states.includes('attention_required')) return 'attention_required';
  if (states.includes('running')) return 'running';
  return states.every(state => state === 'succeeded') ? 'succeeded' : 'failed';
}

/** Canvas already polls native jobs, including off-screen results. Never submit again while waiting. */
export function waitForWorkflowImages(ids: readonly string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      unsubscribe();
      signal.removeEventListener('abort', stop);
    };
    const stop = () => {
      cleanup();
      reject(new Error('workflow_dependency_blocked'));
    };
    const inspect = () => {
      const { nodes } = useCanvasStore.getState();
      const states = ids.map(id => resultState(nodes.find(n => n.id === id)));
      if (signal.aborted || !ids.length || states.some(s => s !== 'running' && s !== 'succeeded')) {
        stop();
      } else if (!states.includes('running')) {
        cleanup();
        resolve(ids[0]);
      }
    };
    const unsubscribe = useCanvasStore.subscribe((next, prev) => {
      if (next.nodes !== prev.nodes) inspect();
    });
    signal.addEventListener('abort', stop, { once: true });
    inspect();
  });
}

function sourceNode(id: string) {
  const node = useCanvasStore.getState().nodes.find(node => node.id === id);
  if (!node || !(isImageEditNode(node) || (isVideoGenNode(node) && node.type === CANVAS_NODE_TYPES.autoVideo))) {
    throw new Error('unsupported_workflow_node');
  }
  return node;
}

// Pin only the chargeable inputs. Other shots may finish, and the user may move a group.
function inputRevision(id: string) {
  const node = sourceNode(id);
  const { nodes, edges } = useCanvasStore.getState();
  const model = useManagedCatalogStore.getState().models.find(m => m.public_model_id === node.data.model);
  const prompt = resolveEffectivePromptForNode(id, node.data.prompt, nodes, edges);
  if (isImageEditNode(node)) {
    const { size, outputCount, requestAspectRatio, transparentBackground, extraParams } = node.data;
    const media = resolveTextGenerationInputs(id, nodes, edges).imageInputs
      .map(input => [input.edgeId, input.nodeId, input.referenceImageUrl ?? input.imageUrl]);
    return JSON.stringify([
      node.type, node.data.model, model, prompt, media,
      size, outputCount, requestAspectRatio, transparentBackground, extraParams,
    ]);
  }
  const { resolution, duration, aspectRatio, inputMode, workflowImageNodeId, workflowImageOrder,
    workflowSelectedImageId } = node.data;
  return JSON.stringify([
    node.type, node.data.model, model, prompt, resolveSeedanceVideoGraphInputs(id, nodes, edges),
    resolution, duration, aspectRatio, inputMode, workflowImageNodeId, workflowImageOrder, workflowSelectedImageId,
  ]);
}

export function pinWorkflowInputs(nodeId: string, signal: AbortSignal, dependency?: string) {
  let revision = inputRevision(nodeId);
  const upstream = dependency && inputRevision(dependency);
  let stale = false;
  const assertCurrent = () => {
    stale = true;
    if (signal.aborted || revision !== inputRevision(nodeId)
      || (dependency && upstream !== inputRevision(dependency))) {
      throw new Error('workflow_changed');
    }
    stale = false;
  };
  const selectWhenReady = async (ids: readonly string[], batchId: string) => {
    const imageNodeId = await waitForWorkflowImages(ids, signal);
    assertCurrent();
    const { nodes, edges } = useCanvasStore.getState();
    if (!dependency || ids.some((id, index) => {
      const result = nodes.find(node => node.id === id);
      return !isExportImageNode(result) || result.data.generationBatchId !== batchId
        || result.data.generationBatchIndex !== index || resultState(result) !== 'succeeded'
        || !edges.some(edge => edge.source === dependency && edge.target === id);
    })) throw new Error('workflow_dependency_changed');
    selectWorkflowImage({ videoNodeId: nodeId, imageNodeId });
    revision = inputRevision(nodeId);
  };
  return { assertCurrent, selectWhenReady, isStale: () => signal.aborted || stale };
}

export function videoPlan(id: string) {
  const node = sourceNode(id);
  if (!isVideoGenNode(node)) throw new Error('unsupported_workflow_node');
  const { nodes, edges } = useCanvasStore.getState();
  const model = useManagedCatalogStore.getState().models.find(m => m.public_model_id === node.data.model);
  if (!model || !isVideoModel(model)) throw new Error('workflow_model_unavailable');
  const media = resolveSeedanceVideoGraphInputs(id, nodes, edges);
  assertWorkflowModel(node, media.filter(item => item.type === 'image').length);
  const prompt = resolveEffectivePromptForNode(id, node.data.prompt, nodes, edges);
  const plan = resolveVideoPlan(model, node.data, prompt, media, node.data.inputMode === 'first-last', i18n.t);
  if (plan.error) throw new Error('invalid_workflow_video_inputs');
  return { request: plan.request, modelName: model.display_name };
}

function preflight(nodeId: string, requested: string[]): Step {
  const { nodes, edges } = useCanvasStore.getState();
  const node = sourceNode(nodeId);
  const outputs = new Set(edges.filter(edge => edge.source === nodeId).map(edge => edge.target));
  if (isImageGenerationNodeInFlight(nodeId) || nodes.some(n => outputs.has(n.id)
    && (isExportImageNode(n) || isExportVideoNode(n)) && n.data.isGenerating)) {
    throw new Error('workflow_already_running');
  }
  if (!node.data.model || !resolveEffectivePromptForNode(nodeId, node.data.prompt, nodes, edges).trim()) {
    throw new Error('workflow_model_and_prompt_required');
  }
  if (isImageEditNode(node)) {
    const inputs = resolveTextGenerationInputs(nodeId, nodes, edges);
    if (inputs.blockingImageNodeIds.length) throw new Error('workflow_reference_unavailable');
    assertWorkflowModel(node, inputs.referenceImages.length);
    return { nodeId, kind: 'image', status: 'waiting', resultNodeIds: [] };
  }
  const { workflowImageNodeId, workflowSelectedImageId } = node.data;
  const dependency = workflowSelectedImageId ? undefined : workflowImageNodeId;
  if (dependency) {
    if (!requested.includes(dependency) || !isImageEditNode(sourceNode(dependency))) {
      throw new Error('workflow_candidate_required');
    }
    const media = resolveSeedanceVideoGraphInputs(nodeId, nodes, edges);
    assertWorkflowModel(node, media.filter(item => item.type === 'image').length + 1);
  } else {
    videoPlan(nodeId);
  }
  return { nodeId, kind: 'video', dependency, status: 'waiting', resultNodeIds: [] };
}

interface ActiveRun {
  controller: AbortController;
  steps: Step[];
}

export class WorkflowRuns {
  private readonly active = new Map<string, ActiveRun>();

  dispose() {
    for (const run of this.active.values()) run.controller.abort();
  }

  status(input: RunKey) {
    const key = receiptKey(input);
    const raw = sessionStorage.getItem(key);
    if (!raw) throw new Error('workflow_request_not_found');
    const nodes = new Map(useCanvasStore.getState().nodes.map(n => [n.id, n]));
    const steps = stepsSchema.parse(JSON.parse(raw)).map(step => {
      const results = step.resultNodeIds.map(nodeId => ({ nodeId, status: resultState(nodes.get(nodeId)) }));
      return {
        ...step, results,
        status: stepState(step, results.map(result => result.status), this.active.has(key)),
      };
    });
    const completed = steps.filter(step => step.status === 'succeeded').length;
    return { projectId: input.projectId, requestId: input.requestId, completed, total: steps.length, steps };
  }

  start(input: RunRequest) {
    const key = receiptKey(input);
    if (sessionStorage.getItem(key)) {
      const receipt = this.status(input);
      if (JSON.stringify(receipt.steps.map(s => s.nodeId)) !== JSON.stringify(input.nodeIds)) {
        throw new Error('workflow_request_conflict');
      }
      return receipt;
    }
    const ids = new Set(input.nodeIds);
    if (ids.size !== input.nodeIds.length || !ids.size) throw new Error('invalid_workflow_nodes');
    for (const run of this.active.values()) {
      if (run.steps.some(step => ids.has(step.nodeId))) throw new Error('workflow_already_running');
    }

    const steps = input.nodeIds.map(id => preflight(id, input.nodeIds));
    const persist = () => sessionStorage.setItem(key, JSON.stringify(steps));
    persist(); // Reserve the idempotency key synchronously before any paid action.
    const controller = new AbortController();
    this.active.set(key, { controller, steps });
    const unsubscribe = useProjectStore.subscribe(state => {
      if (state.getCurrentProject()?.id !== input.projectId) controller.abort();
    });
    const unsubscribeSession = useManagedSessionStore.subscribe((next, previous) => {
      if (next.session?.account.user_id !== previous.session?.account.user_id) controller.abort();
    });
    const timeout = setTimeout(() => controller.abort(), 30 * 60 * 1000);
    const tasks = new Map<string, Promise<void>>();
    const batches = new Map<string, string>();
    const submit = async (step: Step) => {
      const guard = pinWorkflowInputs(step.nodeId, controller.signal, step.dependency);
      const { assertCurrent } = guard;
      const created = (ids: readonly string[]) => {
        const batch = useCanvasStore.getState().nodes.find(n => n.id === ids[0])?.data.generationBatchId;
        if (typeof batch === 'string') batches.set(step.nodeId, batch);
        step.resultNodeIds = [...ids];
        step.status = 'submitted';
        persist();
      };
      try {
        if (step.dependency) {
          await tasks.get(step.dependency);
          const source = steps.find(s => s.nodeId === step.dependency);
          const batch = batches.get(step.dependency);
          if (!source || source.status !== 'submitted' || !batch) throw new Error('workflow_dependency_blocked');
          await guard.selectWhenReady(source.resultNodeIds, batch);
        }
        assertCurrent();
        step.status = 'submitting';
        persist();
        if (step.kind === 'image') {
          await runImageGenerationNode(step.nodeId, { assertCurrent, onResultNodesCreated: created });
        } else {
          const { request, modelName } = videoPlan(step.nodeId);
          await generateVideo(step.nodeId, request, modelName, i18n.t, {
            assertCurrent, onResultCreated: id => created([id]),
          });
        }
      } catch {
        // Provider diagnostics stay on the native result node, never expose paths to the client.
        step.status = guard.isStale() || step.status === 'waiting' ? 'blocked' : 'failed';
        persist();
      }
    };
    for (const step of steps) if (step.kind === 'image') tasks.set(step.nodeId, submit(step));
    for (const step of steps) if (step.kind === 'video') tasks.set(step.nodeId, submit(step));
    void Promise.allSettled(tasks.values()).then(() => {
      clearTimeout(timeout);
      unsubscribe();
      unsubscribeSession();
      this.active.delete(key);
    });
    return this.status(input);
  }
}
