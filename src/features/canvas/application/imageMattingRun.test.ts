// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicModel } from '@/commands/managed';
import type { ProjectRecord } from '@/commands/projectState';
import type { PublicRelayJob, SubmitImageMattingJobRequest } from '@/commands/relay';
import i18n from '@/i18n';
import {
  CANVAS_NODE_TYPES,
  type CanvasEdge,
  type CanvasNode,
  type ExportImageNodeData,
  type UploadImageNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { connectImageToModel3dView } from '@/features/canvas/application/model3dViewBinding';
import {
  clearImageMattingNodeError,
  ImageMattingRunError,
  pollImageMattingJob,
  resolveImageTransparency,
  runImageMattingForNode,
  runModel3dViewMatting,
  sanitizeDuplicatedMattingNodeData,
  useImageMattingStore,
} from '@/features/canvas/application/imageMattingRun';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore, type Project } from '@/stores/projectStore';

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

const projectCommands = vi.hoisted(() => ({
  upsertProjectRecord: vi.fn(),
  updateProjectViewportRecord: vi.fn(),
  deleteProjectRecord: vi.fn(),
  getProjectRecord: vi.fn(),
  createProjectDirs: vi.fn(),
  listProjectSummaries: vi.fn(),
  renameProjectRecord: vi.fn(),
}));

const imageMocks = vi.hoisted(() => ({
  loadImageElement: vi.fn(),
  createNodeImagePreview: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauriMocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('@/commands/projectState', () => projectCommands);

vi.mock('@/features/canvas/application/imageData', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/canvas/application/imageData')>(),
  loadImageElement: imageMocks.loadImageElement,
  createNodeImagePreview: imageMocks.createNodeImagePreview,
}));

const MATTING_MODEL: PublicModel = {
  public_model_id: 'matting-v1',
  display_name: 'Matting',
  capability: 'image_matting',
  sort_order: 1,
  options: {},
};

const MODEL_3D: PublicModel = {
  public_model_id: 'studio-3d-v1',
  display_name: 'Studio 3D',
  capability: 'model3d',
  sort_order: 2,
  options: {
    inputs: ['text', 'image', 'multiview'],
    generate_types: ['textured', 'geometry'],
    face_count: { min: 1000, max: 2000000, default: 500000 },
    styles: [],
    tex_resolutions: ['2k', '4k'],
    tex_formats: ['png'],
    model_formats: ['glb'],
    max_outputs: 1,
  },
};

function makeProject(id: string): Project {
  return {
    id, name: id, createdAt: 1, updatedAt: 1, nodeCount: 0, thumbnailUrl: null,
    nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 },
    history: { past: [], future: [] },
  };
}

function setActiveProject(id: string | null) {
  useProjectStore.setState({
    currentProjectId: id,
    currentProject: id ? makeProject(id) : null,
  });
}

function makeNode(
  type: CanvasNode['type'],
  id: string,
  position = { x: 0, y: 0 },
  data = {},
  dimensions?: { width: number; height: number }
): CanvasNode {
  return {
    ...canvasNodeFactory.createNode(type, position, data),
    id,
    ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
  };
}

const runningJob = (jobId: string): PublicRelayJob => ({
  job_id: jobId,
  task: 'image_matting',
  status: 'running',
  error: null,
  recovery: null,
  result: null,
});

const succeededJob = (jobId: string, path: string): PublicRelayJob => ({
  job_id: jobId,
  task: 'image_matting',
  status: 'succeeded',
  error: null,
  recovery: null,
  result: { files: [{ role: 'image', format: 'png', index: null, path }] },
});

const failedJob = (jobId: string, code = 'upstream_failed'): PublicRelayJob => ({
  job_id: jobId,
  task: 'image_matting',
  status: 'failed',
  error: { code, retryable: false } as PublicRelayJob['error'],
  recovery: null,
  result: null,
});

const nodeOf = (nodeId: string) => useCanvasStore.getState().nodes.find((node) => node.id === nodeId)!;
const dataOf = <T = ExportImageNodeData>(nodeId: string) => nodeOf(nodeId).data as T;

describe('imageMattingRun (in-place replacement)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    tauriMocks.invoke.mockReset();
    await i18n.changeLanguage('zh');
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().setModels([MATTING_MODEL, MODEL_3D]);
    setActiveProject('p1');
    imageMocks.createNodeImagePreview.mockResolvedValue({
      previewImageUrl: '/projects/p1/images/preview.png',
      referenceImageUrl: '/projects/p1/images/reference.png',
      aspectRatio: '4:3',
    });
  });

  afterEach(() => {
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    setActiveProject(null);
  });

  it('replaces the source image in place without adding nodes or edges, preserves layout/keys and PNG alpha fields, and undoes in one step', async () => {
    const source = makeNode(
      CANVAS_NODE_TYPES.upload,
      'img-1',
      { x: 120, y: 80 },
      {
        displayName: 'Hero Shot',
        imageUrl: '/projects/p1/uploads/a.png',
        previewImageUrl: '/projects/p1/uploads/a-preview.jpg',
        referenceImageUrl: '/projects/p1/uploads/a-ref.jpg',
        aspectRatio: '1:1',
        sourceFileName: 'a.png',
      },
      { width: 240, height: 240 }
    );
    const other = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 520, y: 80 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([source, other], []);
    connectImageToModel3dView('img-1', 'gen-1', 'front');

    const keysBefore = Object.keys(dataOf<UploadImageNodeData>('img-1')).sort();
    const edgesBefore = structuredClone(useCanvasStore.getState().edges);
    const historyBefore = useCanvasStore.getState().history.past.length;

    // Even if preview generator would emit opaque JPEGs, matting must preserve alpha PNG paths.
    imageMocks.createNodeImagePreview.mockResolvedValue({
      previewImageUrl: '/projects/p1/images/opaque-preview.jpg',
      referenceImageUrl: '/projects/p1/images/opaque-ref.jpeg',
      aspectRatio: '4:3',
    });

    let releasePoll: (() => void) | null = null;
    const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') return runningJob('relay-m1');
      if (command === 'get_relay_job') {
        await pollGate;
        return succeededJob('relay-m1', '/projects/p1/outputs/images/m1.png');
      }
      if (command === 'read_image_dimensions') return { width: 800, height: 600 };
      throw new Error(`unexpected invoke ${command}`);
    });

    const run = runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // In-flight busy state lives only in memory, never in canvas node data.
    expect(useImageMattingStore.getState().nodes['img-1']?.status).toBe('running');
    expect(Object.keys(dataOf<UploadImageNodeData>('img-1')).sort()).toEqual(keysBefore);
    expect(dataOf<UploadImageNodeData>('img-1').imageUrl).toBe('/projects/p1/uploads/a.png');

    // Second concurrent call on the same node is rejected and does not double-submit.
    await expect(runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) }))
      .rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
    expect(tauriMocks.invoke.mock.calls.filter(([cmd]) => cmd === 'submit_image_matting_job')).toHaveLength(1);

    releasePoll!();
    const result = await run;

    const [submitCommand, submitArgs] = tauriMocks.invoke.mock.calls[0] as [string, { req: SubmitImageMattingJobRequest }];
    expect(submitCommand).toBe('submit_image_matting_job');
    expect(submitArgs.req).toMatchObject({
      public_model_id: 'matting-v1',
      project_id: 'p1',
      image_path: '/projects/p1/uploads/a.png',
    });
    expect(submitArgs.req.client_request_id).toMatch(/^[0-9a-f-]{36}$/);

    expect(result).toMatchObject({
      sourceNodeId: 'img-1',
      jobId: 'relay-m1',
      status: 'succeeded',
      imagePath: '/projects/p1/outputs/images/m1.png',
    });
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
    expect(useCanvasStore.getState().edges).toEqual(edgesBefore);
    expect(useImageMattingStore.getState().nodes['img-1']).toBeUndefined();

    const updated = nodeOf('img-1');
    expect(updated.id).toBe('img-1');
    expect(updated.position).toEqual({ x: 120, y: 80 });
    expect(updated.width).toBe(240);
    expect(updated.height).toBe(240);
    expect(updated.data).toMatchObject({
      displayName: 'Hero Shot',
      imageUrl: '/projects/p1/outputs/images/m1.png',
      previewImageUrl: '/projects/p1/outputs/images/m1.png',
      referenceImageUrl: '/projects/p1/outputs/images/m1.png',
      aspectRatio: '4:3',
    });
    expect(imageMocks.createNodeImagePreview).not.toHaveBeenCalled();
    for (const url of [updated.data.imageUrl, updated.data.previewImageUrl, updated.data.referenceImageUrl]) {
      expect(url).toBe('/projects/p1/outputs/images/m1.png');
      expect(String(url)).not.toMatch(/\.jpe?g(?:$|[?#])|data:image\/jpeg/i);
    }
    expect(Object.keys(updated.data).sort()).toEqual(keysBefore);

    // Exactly one history entry; one undo restores original image fields.
    expect(useCanvasStore.getState().history.past.length).toBe(historyBefore + 1);
    expect(useCanvasStore.getState().undo()).toBe(true);
    expect(dataOf<UploadImageNodeData>('img-1')).toMatchObject({
      imageUrl: '/projects/p1/uploads/a.png',
      previewImageUrl: '/projects/p1/uploads/a-preview.jpg',
      referenceImageUrl: '/projects/p1/uploads/a-ref.jpg',
      aspectRatio: '1:1',
    });
    expect(useCanvasStore.getState().edges).toEqual(edgesBefore);
  });

  it('discards single-node results without writing canvas when the node is deleted, the project switches, or the image is replaced in flight', async () => {
    const setupSource = () => {
      const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
        imageUrl: '/projects/p1/uploads/a.png',
        previewImageUrl: '/projects/p1/uploads/a-preview.jpg',
        aspectRatio: '1:1',
      });
      useCanvasStore.getState().setCanvasData([source], []);
      setActiveProject('p1');
    };

    // Case 1: source node deleted during poll
    setupSource();
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') return runningJob('relay-del');
      if (command === 'get_relay_job') {
        useCanvasStore.getState().deleteNode('img-1');
        return succeededJob('relay-del', '/projects/p1/outputs/images/del.png');
      }
      throw new Error(`unexpected invoke ${command}`);
    });
    const delResult = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });
    expect(delResult.status).toBe('stopped');
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    expect(useImageMattingStore.getState().nodes['img-1']).toBeUndefined();

    // Case 2: active project switches during submit or during poll
    setupSource();
    const historyBeforeSwitch = useCanvasStore.getState().history.past.length;
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') {
        setActiveProject('p2');
        return runningJob('relay-proj-submit');
      }
      throw new Error(`unexpected invoke ${command}`);
    });
    const projSubmitResult = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });
    expect(projSubmitResult.status).toBe('stopped');
    expect(dataOf<UploadImageNodeData>('img-1').imageUrl).toBe('/projects/p1/uploads/a.png');
    expect(useCanvasStore.getState().history.past.length).toBe(historyBeforeSwitch);

    setupSource();
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') return runningJob('relay-proj');
      if (command === 'get_relay_job') {
        setActiveProject('p2');
        return succeededJob('relay-proj', '/projects/p1/outputs/images/proj.png');
      }
      throw new Error(`unexpected invoke ${command}`);
    });
    const projResult = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });
    expect(projResult.status).toBe('stopped');
    expect(dataOf<UploadImageNodeData>('img-1').imageUrl).toBe('/projects/p1/uploads/a.png');
    expect(useCanvasStore.getState().history.past.length).toBe(historyBeforeSwitch);
    expect(useImageMattingStore.getState().nodes['img-1']).toBeUndefined();

    // Case 3: user replaces the node image while matting is running
    setupSource();
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') return runningJob('relay-swap');
      if (command === 'get_relay_job') {
        useCanvasStore.getState().updateNodeData('img-1', { imageUrl: '/projects/p1/uploads/b.png' });
        return succeededJob('relay-swap', '/projects/p1/outputs/images/swap.png');
      }
      throw new Error(`unexpected invoke ${command}`);
    });
    const historyAfterSetup = useCanvasStore.getState().history.past.length;
    const swapResult = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });
    expect(swapResult.status).toBe('stopped');
    expect(dataOf<UploadImageNodeData>('img-1').imageUrl).toBe('/projects/p1/uploads/b.png');
    // Only the user's replacement added 1 history entry; discarded matting wrote nothing.
    expect(useCanvasStore.getState().history.past.length).toBe(historyAfterSetup + 1);
    expect(useImageMattingStore.getState().nodes['img-1']).toBeUndefined();
  });

  it('records synchronous quota failure only in memory without mutating canvas nodes, edges, or history', async () => {
    const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([source], []);
    const serializedBefore = JSON.stringify(useCanvasStore.getState().nodes);
    tauriMocks.invoke.mockRejectedValue({ code: 'quota_exceeded', retryable: false });

    const error = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) }).catch((reason) => reason);

    expect(error).toBeInstanceOf(ImageMattingRunError);
    expect(error.code).toBe('SUBMISSION_FAILED');
    expect(error.message).toBe(i18n.t('nodeToolbar.removeBackgroundQuotaExceeded'));
    expect(i18n.t('nodeToolbar.removeBackgroundQuotaExceeded')).toContain('管理员');
    expect(JSON.stringify(useCanvasStore.getState().nodes)).toBe(serializedBefore);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
    expect(useCanvasStore.getState().history.past).toHaveLength(0);
    expect(useImageMattingStore.getState().nodes['img-1']).toMatchObject({
      status: 'error',
      errorMessage: i18n.t('nodeToolbar.removeBackgroundQuotaExceeded'),
    });

    clearImageMattingNodeError('img-1');
    expect(useImageMattingStore.getState().nodes['img-1']).toBeUndefined();
  });

  it('retries transient poll errors in memory without writing retry fields into node data', async () => {
    vi.useFakeTimers();
    try {
      const source = makeNode(CANVAS_NODE_TYPES.exportImage, 'img-1', { x: 100, y: 100 }, {
        imageUrl: '/projects/p1/uploads/a.png',
        aspectRatio: '1:1',
      });
      useCanvasStore.getState().setCanvasData([source], []);
      const snapshotBefore = structuredClone(dataOf('img-1'));
      let pollCount = 0;
      tauriMocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'submit_image_matting_job') return runningJob('relay-r1');
        if (command === 'get_relay_job') {
          pollCount += 1;
          if (pollCount === 1) throw { code: 'control_plane_unavailable', retryable: true };
          return succeededJob('relay-r1', '/projects/p1/outputs/images/r1.png');
        }
        throw new Error(`unexpected invoke ${command}`);
      });

      const run = runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });
      await vi.advanceTimersByTimeAsync(10);

      // Retrying is tracked in memory; node data stays untouched until completion.
      expect(useImageMattingStore.getState().nodes['img-1']?.status).toBe('running');
      expect(dataOf('img-1')).toEqual(snapshotBefore);

      await vi.advanceTimersByTimeAsync(10_000);
      const result = await run;

      expect(result.status).toBe('succeeded');
      expect(useCanvasStore.getState().nodes).toHaveLength(1);
      expect(dataOf('img-1').imageUrl).toBe('/projects/p1/outputs/images/r1.png');
      expect(Object.keys(dataOf('img-1')).sort()).toEqual(Object.keys(snapshotBefore).sort());
    } finally {
      vi.useRealTimers();
    }
  });

  it('never leaks upstream hosts, keys, or provider sentinels into failure text or node state', async () => {
    const sentinelKey = 'test-key-SENTINEL-8b3f1c';
    const sentinelProvider = 'provider-SENTINEL-alpha';
    const sentinelModel = 'model-SENTINEL-beta';
    const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([source], []);
    const serializedBefore = JSON.stringify(useCanvasStore.getState().nodes);
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') return runningJob('relay-f1');
      if (command === 'get_relay_job') {
        return {
          job_id: 'relay-f1',
          task: 'image_matting',
          status: 'failed',
          error: {
            code: 'upstream_failed',
            retryable: false,
            message: `${sentinelProvider} ${sentinelModel} failed at https://upstream.invalid/v1 ${sentinelKey}`,
            details: { key: sentinelKey, host: 'upstream.invalid', provider: sentinelProvider },
          },
          recovery: null,
          result: null,
        } as unknown as PublicRelayJob;
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const result = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(useCanvasStore.getState().nodes)).toBe(serializedBefore);

    const runtimeEntry = useImageMattingStore.getState().nodes['img-1'];
    expect(runtimeEntry?.status).toBe('error');
    expect(runtimeEntry?.errorMessage).toBe(i18n.t('managed.error.upstream_failed'));
    const combinedState = JSON.stringify({ nodes: useCanvasStore.getState().nodes, runtime: runtimeEntry });
    expect(combinedState).not.toContain(sentinelKey);
    expect(combinedState).not.toContain('upstream.invalid');
    expect(combinedState).not.toContain(sentinelProvider);
    expect(combinedState).not.toContain(sentinelModel);
  });

  it('deduplicates 3D batch submits by sourceNodeId when two views share the same source node', async () => {
    const shared = makeNode(CANVAS_NODE_TYPES.upload, 'img-shared', { x: 0, y: 0 }, {
      imageUrl: '/projects/p1/uploads/shared.png',
      aspectRatio: '1:1',
    });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 600, y: 0 }, { model: 'studio-3d-v1' });
    const sharedEdges: CanvasEdge[] = [
      { id: 'e-front', source: 'img-shared', target: 'gen-1', sourceHandle: 'source', targetHandle: 'target', data: { valueType: 'image', inputOrder: 0, view3d: 'front' } },
      { id: 'e-back', source: 'img-shared', target: 'gen-1', sourceHandle: 'source', targetHandle: 'target-back', data: { valueType: 'image', inputOrder: 1, view3d: 'back' } },
    ];
    useCanvasStore.getState().setCanvasData([shared, gen], sharedEdges);
    const edgesBefore = structuredClone(useCanvasStore.getState().edges);
    const historyBefore = useCanvasStore.getState().history.past.length;

    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') return runningJob('relay-shared');
      if (command === 'get_relay_job') return succeededJob('relay-shared', '/projects/p1/outputs/images/shared-cutout.png');
      throw new Error(`unexpected invoke ${command}`);
    });

    const result = await runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });

    expect(tauriMocks.invoke.mock.calls.filter(([cmd]) => cmd === 'submit_image_matting_job')).toHaveLength(1);
    expect(result.replacedNodeCount).toBe(1);
    expect(result.results).toEqual([
      { view: 'front', sourceNodeId: 'img-shared', status: 'succeeded' },
      { view: 'back', sourceNodeId: 'img-shared', status: 'succeeded' },
    ]);
    expect(result.partialErrorMessage).toBeUndefined();
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
    expect(useCanvasStore.getState().edges).toEqual(edgesBefore);
    expect(dataOf<UploadImageNodeData>('img-shared').imageUrl).toBe('/projects/p1/outputs/images/shared-cutout.png');
    expect(useCanvasStore.getState().history.past.length).toBe(historyBefore + 1);
  });

  it('replaces all succeeded 3D views in one history batch only after all settle, keeps failed views, preserves edges, and undoes in one step', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const imgLeft = makeNode(CANVAS_NODE_TYPES.upload, 'img-left', { x: 0, y: 400 }, { imageUrl: '/projects/p1/uploads/left.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, imgLeft, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');
    connectImageToModel3dView(imgLeft.id, gen.id, 'left');
    const edgesBefore = structuredClone(useCanvasStore.getState().edges);
    const historyBefore = useCanvasStore.getState().history.past.length;

    let releaseBack: (() => void) | null = null;
    const backGate = new Promise<void>((resolve) => { releaseBack = resolve; });
    tauriMocks.invoke.mockImplementation(async (command: string, args: { req?: { image_path?: string }; jobId?: string } = {}) => {
      if (command === 'submit_image_matting_job') {
        const path = args.req?.image_path ?? '';
        if (path.endsWith('front.png')) return runningJob('relay-front');
        if (path.endsWith('back.png')) return runningJob('relay-back');
        if (path.endsWith('left.png')) return runningJob('relay-left');
        throw new Error(`unexpected path ${path}`);
      }
      if (command === 'get_relay_job') {
        if (args.jobId === 'relay-front') return succeededJob('relay-front', '/projects/p1/outputs/images/front-transparent.png');
        if (args.jobId === 'relay-left') return failedJob('relay-left');
        if (args.jobId === 'relay-back') {
          await backGate;
          return succeededJob('relay-back', '/projects/p1/outputs/images/back-transparent.png');
        }
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const run = runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });
    // Front has finished while back is still pending -> canvas must NOT be written yet!
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dataOf<UploadImageNodeData>('img-front').imageUrl).toBe('/projects/p1/uploads/front.png');
    expect(dataOf<UploadImageNodeData>('img-back').imageUrl).toBe('/projects/p1/uploads/back.png');
    expect(useCanvasStore.getState().history.past.length).toBe(historyBefore);

    releaseBack!();
    const result = await run;

    expect(useCanvasStore.getState().nodes).toHaveLength(4);
    expect(useCanvasStore.getState().edges).toEqual(edgesBefore);
    expect(result.replacedNodeCount).toBe(2);
    expect(result.partialErrorMessage).toBe(i18n.t('model3d.matting.partialFailure', { count: 1 }));

    expect(dataOf<UploadImageNodeData>('img-front').imageUrl).toBe('/projects/p1/outputs/images/front-transparent.png');
    expect(dataOf<UploadImageNodeData>('img-back').imageUrl).toBe('/projects/p1/outputs/images/back-transparent.png');
    // Failed view keeps its original image and records an in-memory error on the source node.
    expect(dataOf<UploadImageNodeData>('img-left').imageUrl).toBe('/projects/p1/uploads/left.png');
    expect(useImageMattingStore.getState().nodes['img-left']).toMatchObject({
      status: 'error',
      errorMessage: i18n.t('managed.error.upstream_failed'),
    });

    // Single history entry for all replaced views; one undo restores both front and back.
    expect(useCanvasStore.getState().history.past.length).toBe(historyBefore + 1);
    expect(useCanvasStore.getState().undo()).toBe(true);
    expect(dataOf<UploadImageNodeData>('img-front').imageUrl).toBe('/projects/p1/uploads/front.png');
    expect(dataOf<UploadImageNodeData>('img-back').imageUrl).toBe('/projects/p1/uploads/back.png');
    expect(useCanvasStore.getState().edges).toEqual(edgesBefore);
  });

  it('skips batch views whose source node was deleted or had its image replaced while waiting', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const imgLeft = makeNode(CANVAS_NODE_TYPES.upload, 'img-left', { x: 0, y: 400 }, { imageUrl: '/projects/p1/uploads/left.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, imgLeft, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');
    connectImageToModel3dView(imgLeft.id, gen.id, 'left');

    let releaseBack: (() => void) | null = null;
    const backGate = new Promise<void>((resolve) => { releaseBack = resolve; });
    tauriMocks.invoke.mockImplementation(async (command: string, args: { req?: { image_path?: string }; jobId?: string } = {}) => {
      if (command === 'submit_image_matting_job') {
        const path = args.req?.image_path ?? '';
        if (path.includes('front')) return runningJob('relay-front');
        if (path.includes('left')) return runningJob('relay-left');
        return runningJob('relay-back');
      }
      if (command === 'get_relay_job') {
        if (args.jobId === 'relay-front') return succeededJob('relay-front', '/projects/p1/outputs/images/front-transparent.png');
        if (args.jobId === 'relay-left') return succeededJob('relay-left', '/projects/p1/outputs/images/left-transparent.png');
        if (args.jobId === 'relay-back') {
          await backGate;
          return succeededJob('relay-back', '/projects/p1/outputs/images/back-transparent.png');
        }
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const run = runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });
    await new Promise((resolve) => setTimeout(resolve, 40));

    // User swaps img-front's picture and deletes img-left while the batch is waiting.
    useCanvasStore.getState().updateNodeData('img-front', { imageUrl: '/projects/p1/uploads/front-v2.png' });
    useCanvasStore.getState().deleteNode('img-left');

    releaseBack!();
    const result = await run;

    expect(result.replacedNodeCount).toBe(1);
    expect(result.partialErrorMessage).toBeUndefined();
    expect(dataOf<UploadImageNodeData>('img-front').imageUrl).toBe('/projects/p1/uploads/front-v2.png');
    expect(useCanvasStore.getState().nodes.some((n) => n.id === 'img-left')).toBe(false);
    expect(dataOf<UploadImageNodeData>('img-back').imageUrl).toBe('/projects/p1/outputs/images/back-transparent.png');
  });

  it('groups partial batch failures by error code and repeats the quota remedy', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const imgLeft = makeNode(CANVAS_NODE_TYPES.upload, 'img-left', { x: 0, y: 400 }, { imageUrl: '/projects/p1/uploads/left.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, imgLeft, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');
    connectImageToModel3dView(imgLeft.id, gen.id, 'left');
    const edgesBefore = structuredClone(useCanvasStore.getState().edges);

    tauriMocks.invoke.mockImplementation(async (command: string, args: { req?: { image_path?: string }; jobId?: string } = {}) => {
      if (command === 'submit_image_matting_job') {
        if (args.req?.image_path?.includes('back')) throw { code: 'quota_exceeded', retryable: false };
        return runningJob(args.req?.image_path?.includes('front') ? 'relay-front' : 'relay-left');
      }
      if (command === 'get_relay_job') {
        if (args.jobId === 'relay-front') return succeededJob('relay-front', '/projects/p1/outputs/images/front-transparent.png');
        return failedJob('relay-left');
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const result = await runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });

    expect(result.replacedNodeCount).toBe(1);
    expect(result.partialErrorMessage).toContain('2');
    expect(result.partialErrorMessage).toContain('管理员');
    expect(result.partialErrorMessage).toContain(i18n.t('nodeToolbar.removeBackgroundQuotaExceeded'));
    expect(useCanvasStore.getState().edges).toEqual(edgesBefore);
    expect(dataOf<UploadImageNodeData>('img-front').imageUrl).toBe('/projects/p1/outputs/images/front-transparent.png');
    expect(dataOf<UploadImageNodeData>('img-back').imageUrl).toBe('/projects/p1/uploads/back.png');
    expect(dataOf<UploadImageNodeData>('img-left').imageUrl).toBe('/projects/p1/uploads/left.png');
  });

  it('limits a single-cell run to the requested view and replaces it in place', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');
    const edgesBefore = structuredClone(useCanvasStore.getState().edges);

    tauriMocks.invoke.mockImplementation(async (command: string, args: { req?: { image_path?: string } } = {}) => {
      if (command === 'submit_image_matting_job') {
        expect(args.req?.image_path).toBe('/projects/p1/uploads/back.png');
        return runningJob('relay-back');
      }
      if (command === 'get_relay_job') return succeededJob('relay-back', '/projects/p1/outputs/images/back-transparent.png');
      throw new Error(`unexpected invoke ${command}`);
    });

    const result = await runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n), views: ['back'] });

    expect(result.results).toEqual([{ view: 'back', sourceNodeId: 'img-back', status: 'succeeded' }]);
    expect(result.replacedNodeCount).toBe(1);
    expect(useCanvasStore.getState().nodes).toHaveLength(3);
    expect(useCanvasStore.getState().edges).toEqual(edgesBefore);
    expect(dataOf<UploadImageNodeData>('img-front').imageUrl).toBe('/projects/p1/uploads/front.png');
    expect(dataOf<UploadImageNodeData>('img-back').imageUrl).toBe('/projects/p1/outputs/images/back-transparent.png');
  });

  it('reports skippedUnsupportedCount for non-replaceable 3D view sources like storyboardSplit', async () => {
    const upload = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, {
      imageUrl: '/projects/p1/uploads/front.png',
    });
    const storyboard = makeNode(CANVAS_NODE_TYPES.storyboardSplit, 'sb-1', { x: 0, y: 200 }, {
      gridRows: 1,
      gridCols: 1,
      frames: [{ id: 'f1', imageUrl: '/projects/p1/outputs/images/frame1.png', note: '', order: 0 }],
    });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 600, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([upload, storyboard, gen], []);
    connectImageToModel3dView(upload.id, gen.id, 'front');
    connectImageToModel3dView(storyboard.id, gen.id, 'back');

    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') return runningJob('relay-front');
      if (command === 'get_relay_job') return succeededJob('relay-front', '/projects/p1/outputs/images/front-cutout.png');
      if (command === 'read_image_dimensions') return { width: 512, height: 512 };
      throw new Error(`unexpected invoke ${command}`);
    });

    const result = await runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });
    expect(result.replacedNodeCount).toBe(1);
    expect(result.skippedUnsupportedCount).toBe(1);
    expect(tauriMocks.invoke.mock.calls.filter(([cmd]) => cmd === 'submit_image_matting_job')).toHaveLength(1);
    expect(dataOf<UploadImageNodeData>('img-front')).toMatchObject({
      imageUrl: '/projects/p1/outputs/images/front-cutout.png',
      previewImageUrl: '/projects/p1/outputs/images/front-cutout.png',
      referenceImageUrl: '/projects/p1/outputs/images/front-cutout.png',
    });
  });

  it('clears memory error/busy states and in-flight locks on node deletion so undo stays clean and late results are invalidated', async () => {
    // 1. Delete after error -> undo must not revive the old error.
    const errNode = makeNode(CANVAS_NODE_TYPES.upload, 'img-err', { x: 0, y: 0 }, {
      imageUrl: '/projects/p1/uploads/err.png',
    });
    useCanvasStore.getState().setCanvasData([errNode], []);
    tauriMocks.invoke.mockRejectedValueOnce({ code: 'quota_exceeded', retryable: false });
    await runImageMattingForNode('img-err', { t: i18n.t.bind(i18n) }).catch(() => undefined);
    expect(useImageMattingStore.getState().nodes['img-err']?.status).toBe('error');

    useCanvasStore.getState().deleteNode('img-err');
    expect(useImageMattingStore.getState().nodes['img-err']).toBeUndefined();
    expect(useCanvasStore.getState().undo()).toBe(true);
    expect(useImageMattingStore.getState().nodes['img-err']).toBeUndefined();

    // 2. Delete while in flight -> lock & busy state clear immediately; undo + new run succeeds; late old result is ignored.
    const imgA = makeNode(CANVAS_NODE_TYPES.upload, 'img-a', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/a.png' });
    useCanvasStore.getState().setCanvasData([imgA], []);

    let releaseOldPoll: (() => void) | null = null;
    const oldPollGate = new Promise<void>((resolve) => { releaseOldPoll = resolve; });
    let singleSubmitCount = 0;
    tauriMocks.invoke.mockImplementation(async (command: string, args: { jobId?: string } = {}) => {
      if (command === 'submit_image_matting_job') {
        singleSubmitCount += 1;
        return runningJob(singleSubmitCount === 1 ? 'relay-old' : 'relay-new');
      }
      if (command === 'get_relay_job') {
        if (args.jobId === 'relay-old') {
          await oldPollGate;
          return succeededJob('relay-old', '/projects/p1/outputs/images/stale-old.png');
        }
        return succeededJob('relay-new', '/projects/p1/outputs/images/fresh-new.png');
      }
      if (command === 'read_image_dimensions') return { width: 512, height: 512 };
      throw new Error(`unexpected invoke ${command}`);
    });

    const oldRun = runImageMattingForNode('img-a', { t: i18n.t.bind(i18n) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useImageMattingStore.getState().nodes['img-a']?.status).toBe('running');

    useCanvasStore.getState().deleteNode('img-a');
    expect(useImageMattingStore.getState().nodes['img-a']).toBeUndefined();

    // Undo deletion and start a fresh run immediately (not blocked by old lock).
    expect(useCanvasStore.getState().undo()).toBe(true);
    const freshResult = await runImageMattingForNode('img-a', { t: i18n.t.bind(i18n) });
    expect(freshResult.status).toBe('succeeded');
    expect(dataOf<UploadImageNodeData>('img-a').imageUrl).toBe('/projects/p1/outputs/images/fresh-new.png');

    // Old late result settles after fresh run -> must be ignored and never overwrite fresh image.
    releaseOldPoll!();
    const oldResult = await oldRun;
    expect(oldResult.status).toBe('stopped');
    expect(dataOf<UploadImageNodeData>('img-a').imageUrl).toBe('/projects/p1/outputs/images/fresh-new.png');

    // 3. Deleting a 3D node during a batch clears its lock and child source locks so another node can run immediately.
    const shared = makeNode(CANVAS_NODE_TYPES.upload, 'img-s', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/s.png' });
    const gen1 = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([shared, gen1], []);
    connectImageToModel3dView(shared.id, gen1.id, 'front');

    let releaseBatchPoll: (() => void) | null = null;
    const batchGate = new Promise<void>((resolve) => { releaseBatchPoll = resolve; });
    let batchSubmitCount = 0;
    tauriMocks.invoke.mockImplementation(async (command: string, args: { jobId?: string } = {}) => {
      if (command === 'submit_image_matting_job') {
        batchSubmitCount += 1;
        return runningJob(batchSubmitCount === 1 ? 'relay-batch-old' : 'relay-after-del');
      }
      if (command === 'get_relay_job') {
        if (args.jobId === 'relay-batch-old') {
          await batchGate;
          return failedJob('relay-batch-old');
        }
        return succeededJob('relay-after-del', '/projects/p1/outputs/images/direct-fresh.png');
      }
      if (command === 'read_image_dimensions') return { width: 512, height: 512 };
      throw new Error(`unexpected invoke ${command}`);
    });

    const staleBatch = runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useImageMattingStore.getState().runningModel3dIds['gen-1']).toBeDefined();
    expect(useImageMattingStore.getState().nodes['img-s']?.status).toBe('running');

    useCanvasStore.getState().deleteNode('gen-1');
    expect(useImageMattingStore.getState().runningModel3dIds['gen-1']).toBeUndefined();
    expect(useImageMattingStore.getState().nodes['img-s']).toBeUndefined();

    // Source node is immediately usable for matting without waiting for deleted 3D node's old job.
    const directRes = await runImageMattingForNode('img-s', { t: i18n.t.bind(i18n) });
    expect(directRes.status).toBe('succeeded');
    expect(dataOf<UploadImageNodeData>('img-s').imageUrl).toBe('/projects/p1/outputs/images/direct-fresh.png');

    releaseBatchPoll!();
    const staleBatchResult = await staleBatch;
    expect(staleBatchResult.replacedNodeCount).toBe(0);
    expect(dataOf<UploadImageNodeData>('img-s').imageUrl).toBe('/projects/p1/outputs/images/direct-fresh.png');
    expect(useImageMattingStore.getState().nodes['img-s']).toBeUndefined();
  });

  it('still resumes a legacy v0.2.65 matting placeholder after a persistence round-trip and strips relayJobId from pasted copies', async () => {
    vi.useFakeTimers();
    const records = new Map<string, ProjectRecord>();
    try {
      vi.stubGlobal('requestIdleCallback', (cb: () => void) => setTimeout(cb, 0));
      projectCommands.upsertProjectRecord.mockImplementation(async (record: ProjectRecord) => { records.set(record.id, record); });
      projectCommands.getProjectRecord.mockImplementation(async (id: string) => records.get(id) ?? null);
      projectCommands.createProjectDirs.mockResolvedValue(undefined);

      const { flushAllPendingPersists } = await import('@/stores/projectStore');
      const projectId = useProjectStore.getState().createProject('Matting resume');
      await vi.advanceTimersByTimeAsync(0);

      const placeholder = makeNode(CANVAS_NODE_TYPES.exportImage, 'mat-resume', { x: 400, y: 0 }, {
        imageUrl: null,
        aspectRatio: '1:1',
        isGenerating: true,
        relayJobId: 'relay-resume-1',
        generationStartedAt: 1,
      });
      useProjectStore.getState().saveCurrentProject([placeholder], []);
      await flushAllPendingPersists();

      useCanvasStore.getState().setCanvasData([], []);
      useProjectStore.getState().openProject(projectId);
      await vi.advanceTimersByTimeAsync(0);
      const restored = useProjectStore.getState().currentProject!;
      useCanvasStore.getState().setCanvasData(restored.nodes, restored.edges, restored.history);

      expect(dataOf('mat-resume')).toMatchObject({ isGenerating: true, relayJobId: 'relay-resume-1' });

      tauriMocks.invoke.mockResolvedValueOnce(succeededJob('relay-resume-1', '/projects/p1/outputs/images/resumed.png'));
      await pollImageMattingJob({ nodeId: 'mat-resume', t: i18n.t.bind(i18n), isMounted: () => true });

      expect(dataOf('mat-resume')).toMatchObject({
        imageUrl: '/projects/p1/outputs/images/resumed.png',
        isGenerating: false,
        relayJobId: null,
      });

      const pasted = sanitizeDuplicatedMattingNodeData(placeholder.data as Record<string, unknown>);
      expect(pasted).toMatchObject({ isGenerating: false, generationStartedAt: null });
      expect(pasted.relayJobId).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('reports transparent, opaque, and unknown alpha for a source image', async () => {
    imageMocks.loadImageElement.mockResolvedValue({ naturalWidth: 4, naturalHeight: 4, width: 4, height: 4 });
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    const alphaScan = (alphas: number[]) => () => ({
      clearRect: () => undefined,
      drawImage: () => undefined,
      getImageData: () => ({ data: new Uint8ClampedArray(alphas.flatMap((alpha) => [10, 10, 10, alpha])) }),
    });
    try {
      HTMLCanvasElement.prototype.getContext = vi.fn(alphaScan([255, 255, 255, 255])) as never;
      await expect(resolveImageTransparency('/projects/p1/uploads/opaque.png')).resolves.toBe(false);

      HTMLCanvasElement.prototype.getContext = vi.fn(alphaScan([255, 0, 255, 255])) as never;
      await expect(resolveImageTransparency('/projects/p1/uploads/transparent.png')).resolves.toBe(true);

      HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never;
      await expect(resolveImageTransparency('/projects/p1/uploads/unknown.png')).resolves.toBeNull();

      imageMocks.loadImageElement.mockRejectedValue(new Error('decode failed'));
      await expect(resolveImageTransparency('/projects/p1/uploads/broken.png')).resolves.toBeNull();
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
  });
});
