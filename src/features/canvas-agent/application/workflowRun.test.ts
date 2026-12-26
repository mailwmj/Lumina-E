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

beforeEach(() => {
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
  useManagedSessionStore.setState({ session: null });
  sessionStorage.clear();
});

describe('active-project generation', () => {
  it('never replaces explicitly pinned offline image models with a configured alternative', async () => {
    useCanvasStore.getState().updateNodeData(image.id, { workflowStrictModel: true, model: 'offline' });
    await expect(runImageGenerationNode(image.id)).rejects.toMatchObject({ code: 'MODEL_REQUIRED' });
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
  });

  it('preflights all stages and refuses a video without its dependency', () => {
    const runs = new WorkflowRuns();
    expect(() => runs.start({ ...input, nodeIds: [video.id] })).toThrow();
    useCanvasStore.getState().updateNodeData(video.id, { model: 'gone' });
    expect(() => runs.start(input)).toThrow();
    expect(() => runs.status(input)).toThrow();
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
  });

  it('blocks video if native image submission fails and never resubmits on reconnect', async () => {
    // No Tauri runtime in this isolated browser. The real gateway fails locally, before any billing.
    const runs = new WorkflowRuns();
    runs.start(input);
    expect(() => runs.start({ ...input, requestId: 'duplicate' })).toThrow();
    await expect.poll(() => runs.status(input).steps.map(s => s.status)).toEqual(['blocked', 'failed']);
    const receipt = runs.status(input);
    const restored = new WorkflowRuns();
    expect(restored.start(input)).toEqual(receipt);
    expect(() => restored.start({ ...input, nodeIds: [image.id] })).toThrow();
    expect(useCanvasStore.getState().nodes.some(n => n.type === kind.exportVideo)).toBe(false);
    expect(JSON.stringify(receipt)).not.toContain('cloud');
    runs.dispose();
    useManagedSessionStore.setState({ session: { account: {
      user_id: 'other', display_name: 'Other', enterprise_name: '', username: 'other', must_change_password: false,
    } } });
    expect(() => restored.status(input)).toThrow();
  });

  it('invalidates authority on a switch away and back, even with identical nodes', async () => {
    const runs = new WorkflowRuns();
    runs.start(input);
    useProjectStore.setState({ currentProjectId: 'other' });
    expect(() => runs.status(input)).toThrow();
    useProjectStore.setState({ currentProjectId: projectId });
    await expect.poll(() => runs.status(input).steps.map(s => s.status)).toEqual(['blocked', 'blocked']);
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
    runs.dispose();
  });

  it('does not authorize a prompt edited between dispatch and submission', async () => {
    const runs = new WorkflowRuns();
    runs.start(input);
    useCanvasStore.getState().updateNodeData(image.id, { prompt: 'unexpected' });
    await expect.poll(() => runs.status(input).steps.map(s => s.status)).toEqual(['blocked', 'blocked']);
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
