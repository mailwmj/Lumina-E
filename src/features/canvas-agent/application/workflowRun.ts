import { z } from 'zod';
import i18n from '@/i18n';
import { flushAllPendingPersists, useProjectStore } from '@/stores/projectStore';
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
import { logger } from '@/lib/logger';
import { readReceipt, writeReceipt, type ReceiptScope } from './workflowReceipts';
import { selectWorkflowImage } from './workflowSelection';

interface RunKey { projectId: string; requestId: string }
interface RunRequest extends RunKey { baseRevision: string; nodeIds: string[] }

// Only receipts survive a bridge remount. Never restore permission to submit from storage.
const stepsSchema = z.array(z.strictObject({
  nodeId: z.uuid(),
  kind: z.enum(['image', 'video']),
  dependency: z.uuid().optional(),
  resultNodeIds: z.array(z.uuid()).max(4),
  status: z.enum(['waiting', 'submitting', 'submitted', 'blocked', 'failed']),
})).min(1).max(48);
type Step = z.infer<typeof stepsSchema>[number];

function receiptScope(key: RunKey): ReceiptScope {
  if (!key.requestId || !key.projectId || useProjectStore.getState().getCurrentProject()?.id !== key.projectId) {
    throw new Error('project_changed');
  }
  const { session, status } = useManagedSessionStore.getState();
  const userId = session?.account.user_id;
  if (!userId || status !== 'authenticated') throw new Error('workflow_account_required');
  return { userId, projectId: key.projectId, requestId: key.requestId };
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
  if (states.includes('missing') || states.includes('unknown')) return 'unknown';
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

function receiptView(scope: ReceiptScope, raw: string, active: boolean) {
  if (receiptScope(scope).userId !== scope.userId) throw new Error('workflow_account_changed');
  const nodes = new Map(useCanvasStore.getState().nodes.map(n => [n.id, n]));
  let stored: Step[];
  try {
    stored = stepsSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error('workflow_receipt_storage_failed');
  }
  const steps = stored.map(step => {
    const results = step.resultNodeIds.map(nodeId => {
      const node = nodes.get(nodeId);
      const status = resultState(node);
      // A crash between image submission and receiving the native job ID cannot be retried safely.
      const uncertain = !active && step.status === 'submitted' && isExportImageNode(node)
        && !node.data.imageUrl && !node.data.generationJobId && !node.data.generationError;
      return { nodeId, status: uncertain ? 'unknown' : status };
    });
    return { ...step, results, status: stepState(step, results.map(result => result.status), active) };
  });
  const completed = steps.filter(step => step.status === 'succeeded').length;
  return { projectId: scope.projectId, requestId: scope.requestId, completed, total: steps.length, steps };
}

function writeQueue(scope: ReceiptScope, controller: AbortController) {
  let pending = Promise.resolve();
  return (steps: Step[]) => {
    // Capture each snapshot at enqueue time. Never let an older parallel write win.
    const json = JSON.stringify(steps);
    pending = pending.then(async () => {
      if (!await writeReceipt(scope, json, false)) throw new Error('workflow_receipt_storage_failed');
    }).catch(error => {
      controller.abort();
      throw error;
    });
    return pending;
  };
}

export class WorkflowRuns {
  private active = new Map<string, ActiveRun>();

  /** Coordinate node reservations across clients, while each client cancels only its own waits. */
  createClient() {
    const client = new WorkflowRuns();
    client.active = this.active;
    return client;
  }

  private readonly pending = new Set<AbortController>();

  dispose() {
    for (const controller of this.pending) controller.abort();
  }

  assertIdle(nodeIds: readonly string[]) {
    const ids = new Set(nodeIds);
    if (ids.size !== nodeIds.length || !ids.size) throw new Error('invalid_workflow_nodes');
    for (const run of this.active.values()) {
      if (run.steps.some(step => ids.has(step.nodeId))) throw new Error('workflow_already_running');
    }
    const { nodes, edges } = useCanvasStore.getState();
    const outputs = new Set(edges.filter(edge => ids.has(edge.source)).map(edge => edge.target));
    if (nodeIds.some(isImageGenerationNodeInFlight) || nodes.some(node => node.data.isGenerating && (
      ids.has(node.id) || (outputs.has(node.id) && (isExportImageNode(node) || isExportVideoNode(node)))
    ))) {
      throw new Error('workflow_already_running');
    }
  }

  async status(input: RunKey) {
    const scope = receiptScope(input);
    const raw = await readReceipt(scope);
    if (raw === null) throw new Error('workflow_request_not_found');
    return receiptView(scope, raw, this.active.has(JSON.stringify(scope)));
  }

  async start(input: RunRequest, assertRevision: () => void) {
    const scope = receiptScope(input);
    const key = JSON.stringify(scope);
    const controller = new AbortController();
    this.pending.add(controller);
    const unsubscribe = useProjectStore.subscribe(state => {
      if (state.getCurrentProject()?.id !== input.projectId) controller.abort();
    });
    const unsubscribeSession = useManagedSessionStore.subscribe(state => {
      if (state.session?.account.user_id !== scope.userId || state.status !== 'authenticated') controller.abort();
    });
    const timeout = setTimeout(() => controller.abort(), 30 * 60 * 1000);
    const release = () => {
      clearTimeout(timeout);
      unsubscribe();
      unsubscribeSession();
      this.pending.delete(controller);
      if (this.active.get(key)?.controller === controller) this.active.delete(key);
    };
    const replay = (raw: string | null) => {
      if (raw === null) throw new Error('workflow_receipt_storage_failed');
      const receipt = receiptView(scope, raw, this.active.has(key));
      if (JSON.stringify(receipt.steps.map(s => s.nodeId)) !== JSON.stringify(input.nodeIds)) {
        throw new Error('workflow_request_conflict');
      }
      return receipt;
    };
    const assertAuthorized = () => {
      if (controller.signal.aborted || receiptScope(input).userId !== scope.userId) throw new Error('workflow_changed');
      assertRevision();
    };
    let dispatched = false;
    try {
      const saved = await readReceipt(scope);
      if (saved !== null) return replay(saved);
      assertAuthorized();
      if (this.active.has(key)) throw new Error('workflow_request_conflict');
      this.assertIdle(input.nodeIds);
      const steps = stepsSchema.parse(input.nodeIds.map(id => preflight(id, input.nodeIds)));
      const guards = steps.map(step => pinWorkflowInputs(step.nodeId, controller.signal, step.dependency));
      const run = { controller, steps };
      this.active.set(key, run);
      // Only the atomic insert winner may submit. A read, insert or update failure never becomes permission.
      if (!await writeReceipt(scope, JSON.stringify(steps), true)) return replay(await readReceipt(scope));
      assertAuthorized();
      guards.forEach(guard => guard.assertCurrent());
      const tasks = this.dispatch(scope, run, guards);
      dispatched = true;
      void Promise.allSettled(tasks).then(results => {
        release();
        if (results.some(result => result.status === 'rejected')) {
          logger.error('[Workflow] Failed to persist execution state');
        }
      });
      return receiptView(scope, JSON.stringify(steps), true);
    } finally {
      if (!dispatched) release();
    }
  }

  private dispatch(scope: ReceiptScope, { controller, steps }: ActiveRun,
    guards: ReturnType<typeof pinWorkflowInputs>[]) {
    const persist = writeQueue(scope, controller);
    const tasks = new Map<string, Promise<boolean>>();
    const batches = new Map<string, string>();
    const submit = async (step: Step) => {
      const guard = guards[steps.indexOf(step)];
      const assertCurrent = () => {
        guard.assertCurrent();
        const { nodes, edges } = useCanvasStore.getState();
        if (step.resultNodeIds.some(id => !nodes.some(n => n.id === id)
          || !edges.some(e => e.source === step.nodeId && e.target === id))) {
          throw new Error('workflow_result_removed');
        }
      };
      const created = async (ids: readonly string[]) => {
        if (!ids.length) throw new Error('workflow_result_missing');
        const batch = useCanvasStore.getState().nodes.find(n => n.id === ids[0])?.data.generationBatchId;
        if (typeof batch === 'string') batches.set(step.nodeId, batch);
        step.resultNodeIds = [...ids];
        step.status = 'submitted';
        await persist(steps);
        assertCurrent();
      };
      try {
        if (step.dependency) {
          const submitted = await tasks.get(step.dependency);
          const source = steps.find(s => s.nodeId === step.dependency);
          const batch = batches.get(step.dependency);
          if (!submitted || !source || !batch) throw new Error('workflow_dependency_blocked');
          await guard.selectWhenReady(source.resultNodeIds, batch);
        }
        assertCurrent();
        step.status = 'submitting';
        await persist(steps);
        assertCurrent();
        if (step.kind === 'image') {
          const result = await runImageGenerationNode(step.nodeId, { assertCurrent, reserveResultNodes: created });
          if (result.submissions.some(item => item.status === 'submitted')) {
            // Save the native job IDs so reopening the project resumes polling, never submission.
            if (receiptScope(scope).userId !== scope.userId) return false;
            const canvas = useCanvasStore.getState();
            useProjectStore.getState().saveCurrentProject(canvas.nodes, canvas.edges, canvas.currentViewport, canvas.history);
            if (!await flushAllPendingPersists()) return false;
          }
          return result.submissions.length > 0 && result.submissions.every(item => item.status === 'submitted');
        }
        const { request, modelName } = videoPlan(step.nodeId);
        await generateVideo(step.nodeId, request, modelName, i18n.t, {
          assertCurrent, onResultCreated: id => created([id]),
        });
        return true;
      } catch {
        // Provider diagnostics stay on the native result node, never expose paths to the client.
        step.status = guard.isStale() || step.status === 'waiting' ? 'blocked' : 'failed';
        await persist(steps);
        return false;
      }
    };
    for (const step of steps) if (step.kind === 'image') tasks.set(step.nodeId, submit(step));
    for (const step of steps) if (step.kind === 'video') tasks.set(step.nodeId, submit(step));
    return tasks.values();
  }
}
