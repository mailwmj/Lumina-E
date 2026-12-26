// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runImageGenerationNode } from '@/features/canvas/application/imageGenerationRun';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES as kind } from '@/features/canvas/domain/canvasNodes';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore, sanitizeProjectNodesForPersistence } from '@/stores/projectStore';
import { createVideoOutputNode } from '@/features/canvas/application/videoOutput';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { selectWorkflowImage } from './workflowSelection';
import { createImageOutputBatchNodes } from '@/features/canvas/application/imageOutputBatch';
import { completeImageGenerationResult } from '@/features/canvas/application/completeImageGenerationResult';
import { writeReceipt } from './workflowReceipts';
import { buildCanvasAgentSnapshot } from './canvasAgentSnapshot';
import { WorkflowRuns, pinWorkflowInputs, videoPlan, waitForWorkflowImages } from './workflowRun';

const position = { x: 0, y: 0 };
const projectId = 'isolated';
const requestId = 'isolated-run';
const image = canvasNodeFactory.createNode(kind.imageEdit, position, {
  model: 'image', size: '1K', requestAspectRatio: '1:1', prompt: 'cloud', outputCount: 1,
});
const video = canvasNodeFactory.createNode(kind.autoVideo, position, {
  model: 'video', aspectRatio: '16:9', inputMode: 'automatic', duration: 5, resolution: '720p',
  workflowImageNodeId: image.id, workflowImageOrder: 0, prompt: 'pan',
});
const input = { projectId, requestId, baseRevision: 'v1', nodeIds: [video.id, image.id] };

function revisionGuard() {
  const revision = () => {
    const { nodes, edges, currentViewport } = useCanvasStore.getState();
    return buildCanvasAgentSnapshot({
      projectId, projectName: 'Isolated', nodes, edges, viewport: currentViewport, selectedNodeIds: [],
    }).revision;
  };
  const expected = revision();
  return () => {
    if (expected !== revision()) throw new Error('canvas_changed');
  };
}

beforeEach(() => {
  useManagedSessionStore.setState({ status: 'authenticated', session: { account: {
    user_id: 'isolated-user', display_name: 'User', enterprise_name: '', username: 'user', must_change_password: false,
  } } });
  useManagedCatalogStore.getState().setModels([{
    public_model_id: 'image', display_name: 'Image', capability: 'image', sort_order: 1,
    options: { aspect_ratios: ['1:1'], resolutions: ['1K'], default_aspect_ratio: '1:1', default_resolution: '1K' },
  }, {
    public_model_id: 'video', display_name: 'Video', capability: 'video', sort_order: 2,
    options: {
      aspect_ratios: ['16:9'], resolutions: ['720p'], durations: [5], default_duration: 5,
      default_resolution: '720p', default_aspect_ratio: '16:9', min_images: 1, max_images: 3,
      max_videos: 0, max_audios: 0, max_total: 3, modes: ['reference'],
      reference_landscape_only: false, billing_unit: 'video', sale_prices: { '720p': 1 },
    },
  }]);
  useProjectStore.setState({ currentProjectId: projectId, currentProject: {
    id: projectId, name: 'Isolated', nodes: [], edges: [], history: { past: [], future: [] },
    viewport: { x: 0, y: 0, zoom: 1 }, nodeCount: 0, createdAt: 1, updatedAt: 1,
  } });
  useCanvasStore.getState().setCanvasData([image, video], []);
});

afterEach(() => {
  useCanvasStore.getState().setCanvasData([], []);
  useProjectStore.setState({ currentProjectId: null, currentProject: null });
  useManagedCatalogStore.getState().clear();
  useManagedSessionStore.setState({ session: null, status: 'idle' });
  localStorage.clear();
  sessionStorage.clear();
});

describe('active-project generation', () => {
  it('never replaces explicitly pinned offline image models with a configured alternative', async () => {
    useCanvasStore.getState().updateNodeData(image.id, { workflowStrictModel: true, model: 'offline' });
    await expect(runImageGenerationNode(image.id)).rejects.toMatchObject({ code: 'MODEL_REQUIRED' });
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
  });

  it('preflights all stages and refuses a video without its dependency', async () => {
    const runs = new WorkflowRuns();
    await expect(runs.start({ ...input, nodeIds: [video.id] }, revisionGuard())).rejects.toThrow();
    useCanvasStore.getState().updateNodeData(video.id, { model: 'gone' });
    await expect(runs.start(input, revisionGuard())).rejects.toThrow();
    await expect(runs.status(input)).rejects.toThrow();
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
  });

  it('blocks video if native image submission fails and never resubmits on reconnect', async () => {
    // No Tauri runtime in this isolated browser. The real gateway fails locally, before any billing.
    const runs = new WorkflowRuns();
    await runs.start(input, revisionGuard());
    await expect(runs.start({ ...input, requestId: 'duplicate' }, revisionGuard())).rejects.toThrow();
    await expect.poll(async () => (await runs.status(input)).steps.map(s => s.status)).toEqual(['blocked', 'failed']);
    const receipt = await runs.status(input);
    sessionStorage.clear();
    const restored = new WorkflowRuns();
    expect(await restored.start(input, revisionGuard())).toEqual(receipt);
    await expect(restored.start({ ...input, nodeIds: [image.id] }, revisionGuard())).rejects.toThrow();
    expect(useCanvasStore.getState().nodes.some(n => n.type === kind.exportVideo)).toBe(false);
    expect(JSON.stringify(receipt)).not.toContain('cloud');
    runs.dispose();
    useManagedSessionStore.setState({ session: { account: {
      user_id: 'other', display_name: 'Other', enterprise_name: '', username: 'other', must_change_password: false,
    } } });
    await expect(restored.status(input)).rejects.toThrow();
  });

  it('rejects stale async reservation before creating results, including rapid project switches', async () => {
    const runs = new WorkflowRuns();
    const changed = runs.start(input, revisionGuard());
    useCanvasStore.getState().updateNodeData(image.id, { prompt: 'unexpected' });
    await expect(changed).rejects.toThrow();
    const switched = runs.start(input, revisionGuard());
    useProjectStore.setState({ currentProjectId: 'other' });
    useProjectStore.setState({ currentProjectId: projectId });
    await expect(switched).rejects.toThrow();
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
    runs.dispose();
  });

  it('claims one durable receipt for concurrent requests and rejects cross-project recovery', async () => {
    const first = new WorkflowRuns();
    const second = new WorkflowRuns();
    await Promise.all([first.start(input, revisionGuard()), second.start(input, revisionGuard())]);
    await expect.poll(async () => (await first.status(input)).steps.map(s => s.status)).toEqual(['blocked', 'failed']);
    const receipt = await first.status(input);
    expect(receipt.steps[1].resultNodeIds).toHaveLength(1);
    expect(useCanvasStore.getState().nodes).toHaveLength(3);
    const current = useProjectStore.getState().getCurrentProject()!;
    useProjectStore.setState({ currentProjectId: 'other', currentProject: { ...current, id: 'other' } });
    await expect(second.status({ ...input, projectId: 'other' })).rejects.toThrow();
    useManagedSessionStore.setState({ session: null });
    await expect(second.start({ ...input, projectId: 'other' }, revisionGuard())).rejects.toThrow();
    first.dispose();
    second.dispose();
  });

  it('reopens native polling state but never charges for waiting stages or an uncertain result', async () => {
    const canvas = useCanvasStore.getState();
    const ids = canvas.addNodeBatch([{
      type: kind.exportImage, position, data: { isGenerating: true, generationJobId: 'private-job' },
    }, {
      type: kind.exportImage, position, data: { isGenerating: true, generationJobId: null },
    }]);
    const scope = { userId: 'isolated-user', projectId, requestId };
    await writeReceipt(scope, JSON.stringify([
      { kind: 'video', nodeId: video.id, status: 'waiting', dependency: image.id, resultNodeIds: [] },
      { kind: 'image', nodeId: image.id, status: 'submitted', resultNodeIds: ids },
    ]), true);
    const saved = JSON.stringify(sanitizeProjectNodesForPersistence(useCanvasStore.getState().nodes));
    canvas.setCanvasData([], []);
    sessionStorage.clear();
    canvas.setCanvasData(JSON.parse(saved), []);
    const restored = new WorkflowRuns();
    const receipt = await restored.start(input, revisionGuard());
    expect(receipt.steps.map(s => s.status)).toEqual(['interrupted', 'unknown']);
    expect(receipt.steps[1].results[0].status).toBe('running');
    expect(JSON.stringify(receipt)).not.toContain('private-job');
    completeImageGenerationResult(ids[0], {
      imageUrl: 'private.png', previewImageUrl: null, referenceImageUrl: null,
    });
    expect((await restored.status(input)).steps[1].results[0].status).toBe('succeeded');
    expect(useCanvasStore.getState().nodes).toHaveLength(4);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
  });

  it('does not submit on corrupt receipts or leak stored fields', async () => {
    const scope = { userId: 'isolated-user', projectId, requestId };
    const corrupt = JSON.stringify([{ kind: 'image', nodeId: image.id, status: 'submitted', resultNodeIds: ['/private.png'] }]);
    await writeReceipt(scope, corrupt, true);
    const runs = new WorkflowRuns();
    await expect(runs.start(input, revisionGuard())).rejects.toThrow('workflow_receipt_storage_failed');
    await expect(runs.status(input)).rejects.toThrow('workflow_receipt_storage_failed');
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
  });

  it('invalidates authority on a switch away and back, even with identical nodes', async () => {
    const runs = new WorkflowRuns();
    await runs.start(input, revisionGuard());
    useProjectStore.setState({ currentProjectId: 'other' });
    await expect(runs.status(input)).rejects.toThrow();
    useProjectStore.setState({ currentProjectId: projectId });
    await expect.poll(async () => (await runs.status(input)).steps.map(s => s.status)).toEqual(['blocked', 'blocked']);
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
    runs.dispose();
  });

  it('does not authorize a prompt edited between dispatch and submission', async () => {
    const runs = new WorkflowRuns();
    await runs.start(input, revisionGuard());
    useCanvasStore.getState().updateNodeData(image.id, { prompt: 'unexpected' });
    await expect.poll(async () => (await runs.status(input)).steps.map(s => s.status)).toEqual(['blocked', 'blocked']);
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
    runs.dispose();
  });

  it.each(['reverse', 'edited', 'retried'])('pins dependencies through native candidate completion (%s)', async scenario => {
    const canvas = useCanvasStore.getState();
    const controller = new AbortController();
    const guard = pinWorkflowInputs(video.id, controller.signal, image.id);
    const ids = createImageOutputBatchNodes({
      sourceNodeId: image.id, outputCount: 4, resultNodeTitle: 'candidate',
      generationStartedAt: 100, generationDurationMs: 10,
      existingNodes: canvas.nodes, existingEdges: canvas.edges,
      addNodeBatch: canvas.addNodeBatch, addEdge: canvas.addEdge,
    }).map(output => output.nodeId);
    const batch = useCanvasStore.getState().nodes.find(n => n.id === ids[0])?.data.generationBatchId;
    if (typeof batch !== 'string') throw new Error('missing native batch');
    const ready = guard.selectWhenReady(ids, batch);
    canvas.updateNodePosition(video.id, { x: 42, y: 99 });
    if (scenario === 'edited') canvas.updateNodeData(image.id, { prompt: 'new shot' });
    if (scenario === 'retried') canvas.updateNodeData(ids[0], { generationBatchId: 'retry' });
    for (const id of [...ids].reverse()) completeImageGenerationResult(id, {
      imageUrl: id + '.png', previewImageUrl: null, referenceImageUrl: id + '.webp',
    });
    if (scenario !== 'reverse') {
      await expect(ready).rejects.toThrow();
      expect(useCanvasStore.getState().edges.some(e => e.target === video.id)).toBe(false);
      return;
    }
    await ready;
    expect(videoPlan(video.id).request.images).toEqual([ids[0] + '.webp']);
    const snapshot = useCanvasStore.getState();
    expect(createVideoOutputNode({
      sourceNodeId: video.id, existingNodes: snapshot.nodes, existingEdges: snapshot.edges,
      addEdge: canvas.addEdge, addNodeBatch: canvas.addNodeBatch,
      data: { aspectRatio: '16:9', isGenerating: true, videoRequestId: crypto.randomUUID() },
    })).toBeTruthy();
    canvas.updateNodeDataWithoutHistory(video.id, { isSizeManuallyAdjusted: true });
    expect(guard.assertCurrent).not.toThrow();
    const saved = sanitizeProjectNodesForPersistence(useCanvasStore.getState().nodes);
    expect(saved.find(n => n.id === video.id)?.data.workflowSelectedImageId).toBe(ids[0]);
    canvas.updateNodeData(image.id, { prompt: 'change during video persistence' });
    expect(guard.assertCurrent).toThrow();
  });

  it('keeps a hand-picked reference through preview backfill and new takes', () => {
    const canvas = useCanvasStore.getState();
    const chosen = canvas.addNode(kind.exportImage, position, { imageUrl: 'chosen.png' });
    canvas.addEdge(image.id, chosen);
    selectWorkflowImage({ videoNodeId: video.id, imageNodeId: chosen });
    const guard = pinWorkflowInputs(video.id, new AbortController().signal);
    canvas.updateNodeDataWithoutHistory(chosen, { previewImageUrl: 'thumb.webp' });
    canvas.updateNodeDataWithoutHistory(video.id, { displayName: 'Revised title' });
    const next = canvas.addNode(kind.exportImage, position, { imageUrl: 'new.png' });
    canvas.addEdge(image.id, next);
    expect(guard.assertCurrent).not.toThrow();
    expect(videoPlan(video.id).request.images).toEqual(['chosen.png']);
    selectWorkflowImage({ videoNodeId: video.id, imageNodeId: next });
    expect(guard.assertCurrent).toThrow();
  });

  it('waits for every candidate in creation order, cancels on failure and releases the listener', async () => {
    const canvas = useCanvasStore.getState();
    const ids = canvas.addNodeBatch(Array.from({ length: 4 }, () => ({
      type: kind.exportImage, position, data: { isGenerating: true },
    })));
    const controller = new AbortController();
    const pending = waitForWorkflowImages(ids, controller.signal);
    for (const id of [...ids].reverse()) canvas.updateNodeData(id, { isGenerating: false, imageUrl: id });
    await expect(pending).resolves.toBe(ids[0]);
    canvas.updateNodeData(ids[2], { generationError: 'failed' });
    await expect(waitForWorkflowImages(ids, controller.signal)).rejects.toThrow();
    canvas.updateNodeData(ids[2], { generationError: null, isGenerating: true });
    const interrupted = waitForWorkflowImages(ids, controller.signal);
    controller.abort();
    await expect(interrupted).rejects.toThrow();
  });
});
