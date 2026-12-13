import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicModel } from '@/commands/managed';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { completeImageGenerationResult } from './completeImageGenerationResult';
import { retryImageGenerationResult } from './imageGenerationRetry';
import {
  runImageGenerationNode,
  runImageGenerationNodes,
} from './imageGenerationRun';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  isTauri: () => true,
}));

const STUDIO_MODEL_ID = 'studio-image-v1';
const STUDIO_DISPLAY_NAME = '影棚精修模型';

function createStudioModel(overrides: Partial<PublicModel> = {}): PublicModel {
  return {
    public_model_id: STUDIO_MODEL_ID,
    display_name: STUDIO_DISPLAY_NAME,
    capability: 'image',
    sort_order: 1,
    supports_edit: true,
    max_reference_images: 4,
    options: {
      aspect_ratios: ['1:1', '4:5', '16:9'],
      resolutions: ['1K', '2K', '4K'],
      default_aspect_ratio: '1:1',
      default_resolution: '2K',
    },
    ...overrides,
  };
}

function setCurrentProject(projectId: string) {
  useProjectStore.setState({
    currentProjectId: projectId,
    currentProject: {
      id: projectId,
      name: 'Test Project',
      nodes: [],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
      history: { past: [], future: [] },
      nodeCount: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  });
}

describe('shared image generation execution', () => {
  beforeEach(() => {
    tauri.invoke.mockReset();
    let jobSeq = 0;
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'submit_generate_image_job') {
        jobSeq += 1;
        return `job-${jobSeq}`;
      }
      return null;
    });
    useManagedCatalogStore.getState().setModels([createStudioModel()]);
    setCurrentProject('project-1');
  });

  afterEach(() => {
    vi.clearAllMocks();
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    useSettingsStore.setState({ lastImageModelSelection: null });
    useProjectStore.setState({ currentProjectId: null, currentProject: null });
  });

  it('rejects nodes outside the existing image-generation node type', async () => {
    const upload = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 });
    useCanvasStore.getState().setCanvasData([upload], []);

    await expect(runImageGenerationNode(upload.id)).rejects.toMatchObject({
      code: 'NODE_NOT_FOUND',
    });
  });

  it('isolates invalid node failures in a batch without creating result nodes', async () => {
    const upload = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 });
    useCanvasStore.getState().setCanvasData([upload], []);

    const result = await runImageGenerationNodes([upload.id, 'missing']);

    expect(result.runs).toEqual([
      expect.objectContaining({ status: 'failed', sourceNodeId: upload.id }),
      expect.objectContaining({ status: 'failed', sourceNodeId: 'missing' }),
    ]);
    expect(useCanvasStore.getState().nodes).toEqual([upload]);
  });

  it('names generated results after the source node instead of its prompt and sends strictly ImageJobInput', async () => {
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      displayName: 'Sweater front full-body',
      prompt: 'A very long production prompt that should remain in node data, not the result title.',
      model: STUDIO_MODEL_ID,
      requestAspectRatio: '4:5',
      size: '2K',
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([source], []);

    const result = await runImageGenerationNode(source.id);
    const resultNode = useCanvasStore.getState().nodes.find(
      (node) => node.id === result.resultNodeIds[0]
    );

    expect(resultNode?.data.displayName).toBe('Sweater front full-body · 结果');
    expect(resultNode?.data.displayName).not.toContain('production prompt');

    const submitCall = tauri.invoke.mock.calls.find(([cmd]) => cmd === 'submit_generate_image_job');
    expect(submitCall).toBeTruthy();
    const sentInput = (submitCall![1] as { input: Record<string, unknown> }).input;
    expect(sentInput).toEqual({
      public_model_id: STUDIO_MODEL_ID,
      prompt: 'A very long production prompt that should remain in node data, not the result title.',
      transparent_background: false,
      aspect_ratio: '4:5',
      resolution: '2K',
      reference_images: [],
      output_scope: { type: 'project', project_id: 'project-1' },
    });
    for (const forbidden of ['api_key', 'base_url', 'provider_config', 'provider_id', 'model']) {
      expect(sentInput).not.toHaveProperty(forbidden);
    }
  });

  it('submits the bounded reference asset while retaining the original node image', async () => {
    const reference = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, {
      imageUrl: 'file:///original-8k.png',
      previewImageUrl: 'file:///preview-1k.jpg',
      referenceImageUrl: 'file:///reference-4k.jpg',
      aspectRatio: '2:3',
    });
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 300, y: 0 }, {
      prompt: 'Create a model turnaround.',
      model: STUDIO_MODEL_ID,
      requestAspectRatio: '16:9',
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([reference, source], [{
      id: 'reference-edge',
      source: reference.id,
      target: source.id,
      data: { valueType: 'image', inputOrder: 0 },
    }]);

    await runImageGenerationNode(source.id);

    expect(tauri.invoke).toHaveBeenCalledWith('submit_generate_image_job', {
      input: expect.objectContaining({
        public_model_id: STUDIO_MODEL_ID,
        reference_images: ['file:///reference-4k.jpg'],
        output_scope: { type: 'project', project_id: 'project-1' },
      }),
    });
    expect(reference.data.imageUrl).toBe('file:///original-8k.png');
  });

  it('announces its result placeholders as soon as they are on the canvas, before any job settles', async () => {
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt: 'Create two product images.',
      model: STUDIO_MODEL_ID,
      requestAspectRatio: '1:1',
      outputCount: 2,
    });
    useCanvasStore.getState().setCanvasData([source], []);
    const announced: Array<{ nodeIds: readonly string[]; pendingJobIds: unknown[] }> = [];

    const result = await runImageGenerationNode(source.id, {
      onResultNodesCreated: (nodeIds) => {
        const nodesById = new Map(useCanvasStore.getState().nodes.map((node) => [node.id, node]));
        announced.push({
          nodeIds,
          pendingJobIds: nodeIds.map((nodeId) => nodesById.get(nodeId)?.data.generationJobId),
        });
      },
    });

    expect(announced).toEqual([{ nodeIds: result.resultNodeIds, pendingJobIds: [null, null] }]);
    expect(result.resultNodeIds).toHaveLength(2);
  });

  it('registers its result nodes before revalidating the authorized canvas', async () => {
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt: 'Create one product image.',
      model: STUDIO_MODEL_ID,
      requestAspectRatio: '1:1',
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([source], []);
    const ownedResultNodeIds = new Set<string>();

    const result = await runImageGenerationNode(source.id, {
      assertCurrent: (newResultNodeIds = []) => {
        newResultNodeIds.forEach((nodeId) => ownedResultNodeIds.add(nodeId));
        const unexpectedNode = useCanvasStore.getState().nodes.find(
          (node) => node.id !== source.id && !ownedResultNodeIds.has(node.id)
        );
        if (unexpectedNode) {
          throw new Error(`Unregistered canvas mutation: ${unexpectedNode.id}`);
        }
      },
    });

    expect(result.submissions).toEqual([
      expect.objectContaining({ status: 'submitted', resultNodeId: result.resultNodeIds[0] }),
    ]);
  });

  it('revalidates after asynchronous request preparation before creating jobs or result nodes', async () => {
    const reference = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: -300, y: 0 }, {
      imageUrl: 'data:image/png;base64,AAAA',
    });
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt: 'Authorized prompt',
      model: STUDIO_MODEL_ID,
      requestAspectRatio: '1:1',
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([reference, source], [{
      id: 'ref-edge',
      source: reference.id,
      target: source.id,
      data: { valueType: 'image', inputOrder: 0 },
    }]);

    let finishPreparation: ((path: string) => void) | undefined;
    let providerSubmitted = false;
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'persist_image_source') {
        return await new Promise<string>((resolve) => {
          finishPreparation = resolve;
        });
      }
      if (cmd === 'submit_generate_image_job') {
        providerSubmitted = true;
        return 'job-late';
      }
      return null;
    });
    const staleError = new Error('canvas_changed');
    let stale = false;
    const run = runImageGenerationNodes([source.id], {
      assertCurrent: () => {
        if (stale) {
          throw staleError;
        }
      },
    });
    await vi.waitFor(() => expect(finishPreparation).toBeDefined());

    stale = true;
    finishPreparation?.('/projects/project-1/uploads/ref.png');

    await expect(run).rejects.toBe(staleError);
    expect(providerSubmitted).toBe(false);
    expect(useCanvasStore.getState().nodes).toEqual([reference, source]);
  });

  it('does not downgrade an already submitted batch to stale', async () => {
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt: 'Authorized prompt',
      model: STUDIO_MODEL_ID,
      requestAspectRatio: '1:1',
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([source], []);
    let providerSubmitted = false;
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'submit_generate_image_job') {
        providerSubmitted = true;
        return 'job-submitted';
      }
      return null;
    });

    const result = await runImageGenerationNodes([source.id], {
      assertCurrent: () => {
        if (providerSubmitted) {
          throw new Error('canvas_changed_after_submission');
        }
      },
    });

    expect(result.runs).toEqual([
      expect.objectContaining({
        status: 'started',
        submissions: [expect.objectContaining({ jobId: 'job-submitted' })],
      }),
    ]);
  });

  it('writes only white-label model name and error code into generationRecord and errorReport even if catalog has extra sentinel properties', async () => {
    const pollutedModel = {
      ...createStudioModel(),
      upstream_model_id: 'upstream-model-a',
      base_url: 'https://upstream.invalid/v1',
      api_key: 'test-key-SENTINEL-8k3p',
    } as PublicModel;
    useManagedCatalogStore.getState().setModels([pollutedModel]);

    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt: 'Editorial portrait',
      model: STUDIO_MODEL_ID,
      requestAspectRatio: '4:5',
      size: '2K',
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([source], []);

    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'submit_generate_image_job') {
        throw { code: 'rate_limited', retryable: true };
      }
      return null;
    });

    const run = await runImageGenerationNode(source.id);
    expect(run.submissions[0].status).toBe('failed');
    const report = run.submissions[0].errorReport ?? '';
    expect(report).toContain(STUDIO_DISPLAY_NAME);
    expect(report).toContain('rate_limited');
    expect(report).not.toContain('upstream-model-a');
    expect(report).not.toContain('upstream.invalid');
    expect(report).not.toContain('test-key-SENTINEL-8k3p');
    expect(report).not.toContain('Provider:');

    const output = useCanvasStore.getState().nodes.find((node) => node.id === run.resultNodeIds[0])!;
    const serializedRecord = JSON.stringify(output.data.generationRecord);
    expect(serializedRecord).toContain(STUDIO_DISPLAY_NAME);
    expect(serializedRecord).toContain(STUDIO_MODEL_ID);
    expect(serializedRecord).not.toContain('upstream-model-a');
    expect(serializedRecord).not.toContain('upstream.invalid');
    expect(serializedRecord).not.toContain('test-key-SENTINEL-8k3p');
  });

  function setupRetryFixture(outputCount: 1 | 2 = 1) {
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt: 'Current edited prompt', model: STUDIO_MODEL_ID,
      requestAspectRatio: '16:9', size: '2K', outputCount,
    });
    const failed = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 400, y: 300 }, {
      generationError: 'previous failure', generationErrorDetails: 'old details',
      generationDebugContext: { sourceType: 'imageEdit' },
      generationJobId: 'old-job', generationRecoveryState: 'attention_required',
      isGenerating: false, imageUrl: null,
    });
    const success = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 400, y: 0 }, {
      imageUrl: 'file:///success.png', isGenerating: false, generationError: 'stale error',
    });
    useCanvasStore.getState().setCanvasData([source, failed, success], [
      { id: 'failed-edge', source: source.id, target: failed.id },
      { id: 'success-edge', source: source.id, target: success.id },
    ]);
    return { source, failed, success };
  }

  it('retries a failed result in place with current source parameters and a new job ID', async () => {
    const { source, failed, success } = setupRetryFixture(2);
    const reference = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: -300 }, {
      imageUrl: 'file:///current-original.png', referenceImageUrl: 'file:///current-reference.jpg',
    });
    useCanvasStore.getState().setCanvasData([source, failed, success, reference], [
      ...useCanvasStore.getState().edges,
      { id: 'new-reference', source: reference.id, target: source.id, data: { valueType: 'image' } },
    ]);
    useCanvasStore.getState().updateNodeData(source.id, { prompt: 'New prompt before retry', extraParams: { seed: 42 } });
    tauri.invoke.mockImplementationOnce(async (cmd: string, payload: { input: Record<string, unknown> }) => {
      expect(cmd).toBe('submit_generate_image_job');
      const pending = useCanvasStore.getState().nodes.find((node) => node.id === failed.id)!;
      expect(pending.data).toMatchObject({
        isGenerating: true, generationError: null, generationJobId: null,
        generationErrorDetails: null, generationRecoveryState: null, aspectRatio: '16:9',
      });
      expect(pending.position).toEqual(failed.position);
      expect(payload.input).toMatchObject({
        public_model_id: STUDIO_MODEL_ID,
        resolution: '2K',
        aspect_ratio: '16:9',
        reference_images: ['file:///current-reference.jpg'],
        output_scope: { type: 'project', project_id: 'project-1' },
        extra_params: { seed: 42 },
      });
      expect(String(payload.input.prompt)).toContain('New prompt before retry');
      return 'new-retry-job';
    });

    const result = await retryImageGenerationResult(failed.id);
    expect(result.sourceNodeId).toBe(source.id);
    expect(result.resultNodeIds).toEqual([failed.id]);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === failed.id)?.data.generationRecord).toMatchObject({
      prompt: 'New prompt before retry', extraParams: { seed: 42 },
    });
    expect(useCanvasStore.getState().nodes).toHaveLength(4);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === failed.id)?.data).toMatchObject({
      isGenerating: true, generationJobId: 'new-retry-job', generationError: null,
    });
    expect(useCanvasStore.getState().nodes.find((node) => node.id === success.id)).toEqual(success);
    expect(useCanvasStore.getState().history.past.some((snapshot) =>
      snapshot.nodes.find((node) => node.id === failed.id)?.data.generationError === 'previous failure'
    )).toBe(true);
  });

  it('reuses a failed downstream result in place when it can hold the whole rerun', async () => {
    const { source, failed, success } = setupRetryFixture(1);
    const result = await runImageGenerationNode(source.id, { reuseFailedResults: true });
    expect(result.resultNodeIds).toEqual([failed.id]);
    expect(useCanvasStore.getState().nodes).toHaveLength(3);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === failed.id)?.position).toEqual(failed.position);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === success.id)).toEqual(success);
  });

  it('creates a fresh batch instead of splitting a rerun across one failed result and new nodes', async () => {
    const { source, failed, success } = setupRetryFixture(2);
    const result = await runImageGenerationNode(source.id, { reuseFailedResults: true });
    expect(result.resultNodeIds).toHaveLength(2);
    expect(result.resultNodeIds).not.toContain(failed.id);
    expect(result.resultNodeIds).not.toContain(success.id);
    expect(useCanvasStore.getState().nodes).toHaveLength(5);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === failed.id)).toEqual(failed);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === success.id)).toEqual(success);
  });

  it('never reuses a failed storyboard output manually connected to an image generator', async () => {
    const { source, failed } = setupRetryFixture();
    useCanvasStore.getState().updateNodeData(failed.id, {
      resultKind: 'storyboardGenOutput', generationDebugContext: { sourceType: 'storyboardGen' },
    });
    const before = useCanvasStore.getState().nodes.find((node) => node.id === failed.id);
    const result = await runImageGenerationNode(source.id, { reuseFailedResults: true });
    expect(result.resultNodeIds).not.toContain(failed.id);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === failed.id)).toEqual(before);
  });

  it('records raw and readable prompts on Agent submission and preserves them through polling success', async () => {
    const { source } = setupRetryFixture();
    const reference = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: -300, y: 0 }, { imageUrl: '/reference.png' });
    useCanvasStore.getState().setCanvasData([...useCanvasStore.getState().nodes, reference], [
      ...useCanvasStore.getState().edges, { id: 'reference-edge', source: reference.id, target: source.id, data: { valueType: 'image' } },
    ]);
    useCanvasStore.getState().updateNodeData(source.id, { prompt: 'Use {{image-ref:reference-edge}}', extraParams: { seed: 42 } });
    const batch = await runImageGenerationNodes([source.id]);
    const run = batch.runs[0];
    expect(run.status).toBe('started');
    if (run.status !== 'started') throw new Error('Submission did not start');
    const id = run.resultNodeIds[0];
    const before = useCanvasStore.getState().nodes.find((node) => node.id === id)!.data.generationRecord;
    expect(before).toMatchObject({
      prompt: 'Use {{image-ref:reference-edge}}',
      displayPrompt: 'Use 图片 1',
      modelId: STUDIO_MODEL_ID,
      modelName: STUDIO_DISPLAY_NAME,
      providerName: '',
      size: '2K',
      requestAspectRatio: '16:9',
      resolvedAspectRatio: '16:9',
      outputCount: 1,
      extraParams: { seed: 42 },
      referenceImageCount: 1,
      createdAt: expect.any(Number),
    });
    completeImageGenerationResult(id, { imageUrl: '/result.png', previewImageUrl: '/preview.jpg', referenceImageUrl: '/reference.jpg' });
    const finished = useCanvasStore.getState().nodes.find((node) => node.id === id)!;
    expect(finished.data.isGenerating).toBe(false);
    expect(finished.data.generationDebugContext).toBeUndefined();
    expect(finished.data.generationRecord).toEqual(before);
  });

  it('retains generation parameters when a submission fails', async () => {
    const { source } = setupRetryFixture();
    tauri.invoke.mockRejectedValueOnce({ code: 'upstream_error', retryable: true });
    const result = await runImageGenerationNode(source.id);
    expect(result.submissions[0].status).toBe('failed');
    const output = useCanvasStore.getState().nodes.find((node) => node.id === result.resultNodeIds[0])!;
    expect(output.data.generationRecord).toMatchObject({
      prompt: 'Current edited prompt', modelId: STUDIO_MODEL_ID, modelName: STUDIO_DISPLAY_NAME, size: '2K', outputCount: 1,
    });
  });

  it('preserves the default Agent behavior of creating new results', async () => {
    const { source, failed } = setupRetryFixture(2);
    const result = await runImageGenerationNodes([source.id]);
    expect(result.runs[0]).toMatchObject({ status: 'started' });
    expect(useCanvasStore.getState().nodes).toHaveLength(5);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === failed.id)).toEqual(failed);
  });

  it('returns SOURCE_NODE_NOT_FOUND without submitting when a retry source is missing or disconnected', async () => {
    const { failed } = setupRetryFixture();
    useCanvasStore.getState().setCanvasData([failed], []);
    await expect(retryImageGenerationResult(failed.id)).rejects.toMatchObject({ code: 'SOURCE_NODE_NOT_FOUND' });
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it('shares the source submission lock between retry and normal generation', async () => {
    const { source, failed } = setupRetryFixture();
    let finishSubmit!: (jobId: string) => void;
    tauri.invoke.mockImplementationOnce(async () => await new Promise<string>((resolve) => {
      finishSubmit = resolve;
    }));
    const retry = retryImageGenerationResult(failed.id);
    await vi.waitFor(() => expect(finishSubmit).toBeDefined());
    await expect(runImageGenerationNode(source.id, { reuseFailedResults: true })).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
    await expect(retryImageGenerationResult(failed.id)).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
    finishSubmit('job-locked');
    await retry;
    expect(tauri.invoke).toHaveBeenCalledOnce();
  });
});
