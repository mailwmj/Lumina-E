// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicModel } from '@/commands/managed';
import type { ProjectRecord } from '@/commands/projectState';
import type { PublicRelayJob, SubmitImageMattingJobRequest } from '@/commands/relay';
import i18n from '@/i18n';
import {
  CANVAS_NODE_TYPES,
  type CanvasNode,
  type ExportImageNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { connectImageToModel3dView } from '@/features/canvas/application/model3dViewBinding';
import {
  ImageMattingRunError,
  pollImageMattingJob,
  resolveImageTransparency,
  runImageMattingForNode,
  runModel3dViewMatting,
  sanitizeDuplicatedMattingNodeData,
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

function makeNode(type: CanvasNode['type'], id: string, position = { x: 0, y: 0 }, data = {}): CanvasNode {
  return {
    ...canvasNodeFactory.createNode(type, position, data),
    id,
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

const failedJob = (jobId: string): PublicRelayJob => ({
  job_id: jobId,
  task: 'image_matting',
  status: 'failed',
  error: { code: 'upstream_failed', retryable: false } as PublicRelayJob['error'],
  recovery: null,
  result: null,
});

const mattingNodes = () => useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.exportImage);
const dataOf = (nodeId: string) => useCanvasStore.getState().nodes.find((node) => node.id === nodeId)!.data as ExportImageNodeData;

describe('imageMattingRun', () => {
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
      aspectRatio: '1:1',
    });
  });

  afterEach(() => {
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    setActiveProject(null);
  });

  it('creates a transparent node beside the source after submit and finalizes it while the source stays untouched', async () => {
    const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([source], []);

    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') return runningJob('relay-m1');
      if (command === 'get_relay_job') return succeededJob('relay-m1', '/projects/p1/outputs/images/m1.png');
      throw new Error(`unexpected invoke ${command}`);
    });

    const result = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });

    const [submitCommand, submitArgs] = tauriMocks.invoke.mock.calls[0] as [string, { req: SubmitImageMattingJobRequest }];
    expect(submitCommand).toBe('submit_image_matting_job');
    expect(submitArgs.req).toMatchObject({
      public_model_id: 'matting-v1',
      project_id: 'p1',
      image_path: '/projects/p1/uploads/a.png',
    });
    expect(submitArgs.req.client_request_id).toMatch(/^[0-9a-f-]{36}$/);

    const produced = mattingNodes();
    expect(produced).toHaveLength(1);
    expect(produced[0].id).toBe(result.resultNodeId);
    expect(produced[0].position.x).toBeGreaterThan(source.position.x);
    const producedData = dataOf(produced[0].id);
    expect(producedData.imageUrl).toBe('/projects/p1/outputs/images/m1.png');
    expect(producedData.previewImageUrl).toBe('/projects/p1/images/preview.png');
    expect(producedData.isGenerating).toBe(false);
    expect(producedData.relayJobId).toBeNull();
    expect(producedData.generationError).toBeNull();
    expect(result.status).toBe('succeeded');

    // The original node and its own connection are untouched; the new node traces back to it.
    expect(dataOf('img-1').imageUrl).toBe('/projects/p1/uploads/a.png');
    const edges = useCanvasStore.getState().edges;
    expect(edges).toEqual([
      expect.objectContaining({ source: 'img-1', target: produced[0].id }),
    ]);
  });

  it('creates no node on a synchronous submit failure and explains the quota remedy', async () => {
    const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([source], []);
    tauriMocks.invoke.mockRejectedValue({ code: 'quota_exceeded', retryable: false });

    const error = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) }).catch((reason) => reason);

    expect(error).toBeInstanceOf(ImageMattingRunError);
    expect(error.code).toBe('SUBMISSION_FAILED');
    expect(error.message).toBe(i18n.t('nodeToolbar.removeBackgroundQuotaExceeded'));
    expect(i18n.t('nodeToolbar.removeBackgroundQuotaExceeded')).toContain('管理员');
    expect(useCanvasStore.getState().nodes).toHaveLength(1);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
  });

  it('never writes into the new project when the active project changes while the submit is in flight', async () => {
    const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([source], []);
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') {
        setActiveProject('p2');
        return runningJob('relay-m1');
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    await expect(runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) }))
      .rejects.toMatchObject({ code: 'PROJECT_CHANGED' });
    expect(useCanvasStore.getState().nodes).toHaveLength(1);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
  });

  it('keeps relayJobId while a retryable poll failure is retried', async () => {
    vi.useFakeTimers();
    try {
      const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
        imageUrl: '/projects/p1/uploads/a.png',
        aspectRatio: '1:1',
      });
      useCanvasStore.getState().setCanvasData([source], []);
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

      const [placeholder] = mattingNodes();
      expect(placeholder).toBeDefined();
      expect(dataOf(placeholder.id)).toMatchObject({
        relayJobId: 'relay-r1',
        isGenerating: true,
        generationRecoveryState: 'retrying',
      });

      await vi.advanceTimersByTimeAsync(10_000);
      await run;

      expect(dataOf(placeholder.id)).toMatchObject({
        imageUrl: '/projects/p1/outputs/images/r1.png',
        relayJobId: null,
        isGenerating: false,
        generationRecoveryState: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('makes one transparent node per view, rewires only after every job settles, keeps failed views, and undoes as one step', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const imgLeft = makeNode(CANVAS_NODE_TYPES.upload, 'img-left', { x: 0, y: 400 }, { imageUrl: '/projects/p1/uploads/left.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, imgLeft, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');
    connectImageToModel3dView(imgLeft.id, gen.id, 'left');
    const originalEdges = useCanvasStore.getState().edges.map((edge) => ({
      source: edge.source, target: edge.target, view3d: edge.data?.view3d,
    }));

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
    // Let the front job finish while the back job is still pending.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const currentViews = () => useCanvasStore.getState().edges
      .filter((edge) => edge.target === 'gen-1')
      .map((edge) => ({ source: edge.source, view3d: edge.data?.view3d }));
    expect(currentViews()).toEqual(originalEdges.map(({ source, view3d }) => ({ source, view3d })));

    releaseBack!();
    const result = await run;

    expect(mattingNodes()).toHaveLength(3);
    expect(result.rewiredViewCount).toBe(2);
    expect(result.partialErrorMessage).toBe(i18n.t('model3d.matting.partialFailure', { count: 1 }));

    const producedByView = new Map<string, string>();
    for (const node of mattingNodes()) {
      const edgeIntoGen = useCanvasStore.getState().edges.find((edge) => edge.target === 'gen-1' && edge.source === node.id);
      if (edgeIntoGen) producedByView.set(String(edgeIntoGen.data?.view3d), node.id);
    }
    expect(producedByView.get('front')).toBeDefined();
    expect(producedByView.get('back')).toBeDefined();
    expect(producedByView.get('left')).toBeUndefined();

    // Failed view keeps its original connection and shows the failure on its own node.
    const leftEdge = useCanvasStore.getState().edges.find((edge) => edge.target === 'gen-1' && edge.data?.view3d === 'left')!;
    expect(leftEdge.source).toBe('img-left');
    const leftNode = mattingNodes().find((node) => dataOf(node.id).generationError !== null)!;
    expect(dataOf(leftNode.id).generationError).toBeTruthy();

    useCanvasStore.getState().undo();
    const viewEdgesAfterUndo = useCanvasStore.getState().edges
      .filter((edge) => edge.target === 'gen-1')
      .map((edge) => ({ source: edge.source, target: edge.target, view3d: edge.data?.view3d }));
    expect(viewEdgesAfterUndo).toEqual(originalEdges);
  });

  it('never leaks upstream hosts, keys, or provider names into failure text or node state', async () => {
    const sentinel = 'test-key-SENTINEL-8b3f1c';
    const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([source], []);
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
            message: `hunyuan tencentmaas failed at https://upstream.invalid/v1 ${sentinel}`,
            details: { key: sentinel, host: 'upstream.invalid', provider: 'tokenhub' },
          },
          recovery: null,
          result: null,
        } as unknown as PublicRelayJob;
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const result = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) });
    const state = JSON.stringify(dataOf(result.resultNodeId));
    expect(state).not.toContain(sentinel);
    expect(state).not.toContain('upstream.invalid');
    expect(state).not.toContain('hunyuan');
    expect(state).not.toContain('tencentmaas');
    expect(dataOf(result.resultNodeId).generationError).toBe(i18n.t('managed.error.upstream_failed'));
  });

  it('skips views whose result was deleted or whose binding changed while the batch waited, and reports the actual rewires', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const imgOther = makeNode(CANVAS_NODE_TYPES.upload, 'img-other', { x: 0, y: 400 }, { imageUrl: '/projects/p1/uploads/other.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, imgOther, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');

    let releaseBack: (() => void) | null = null;
    const backGate = new Promise<void>((resolve) => { releaseBack = resolve; });
    tauriMocks.invoke.mockImplementation(async (command: string, args: { req?: { image_path?: string }; jobId?: string } = {}) => {
      if (command === 'submit_image_matting_job') {
        return runningJob(args.req?.image_path?.includes('front') ? 'relay-front' : 'relay-back');
      }
      if (command === 'get_relay_job') {
        if (args.jobId === 'relay-front') return succeededJob('relay-front', '/projects/p1/outputs/images/front-transparent.png');
        if (args.jobId === 'relay-back') {
          await backGate;
          return succeededJob('relay-back', '/projects/p1/outputs/images/back-transparent.png');
        }
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const run = runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // The user removes the finished front result and rebinds the slot to another image meanwhile.
    const frontResult = mattingNodes().find((node) => dataOf(node.id).imageUrl?.includes('front-transparent'));
    expect(frontResult).toBeDefined();
    useCanvasStore.getState().deleteNode(frontResult!.id);
    connectImageToModel3dView('img-other', 'gen-1', 'front');

    releaseBack!();
    const result = await run;

    // Only the untouched back view is rewired; the stale front snapshot is dropped, not re-created.
    expect(result.rewiredViewCount).toBe(1);
    expect(result.partialErrorMessage).toBeUndefined();
    const frontEdge = useCanvasStore.getState().edges.find((edge) => edge.target === 'gen-1' && edge.data?.view3d === 'front')!;
    expect(frontEdge.source).toBe('img-other');
    const backResult = mattingNodes().find((node) => dataOf(node.id).imageUrl?.includes('back-transparent'));
    const backEdge = useCanvasStore.getState().edges.find((edge) => edge.target === 'gen-1' && edge.data?.view3d === 'back')!;
    expect(backEdge.source).toBe(backResult!.id);
    expect(useCanvasStore.getState().edges.some((edge) => edge.source === frontResult!.id)).toBe(false);
  });

  it('skips a view whose source image was replaced or whose result is only a placeholder', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');

    let releaseBack: (() => void) | null = null;
    const backGate = new Promise<void>((resolve) => { releaseBack = resolve; });
    tauriMocks.invoke.mockImplementation(async (command: string, args: { req?: { image_path?: string }; jobId?: string } = {}) => {
      if (command === 'submit_image_matting_job') {
        return runningJob(args.req?.image_path?.includes('front') ? 'relay-front' : 'relay-back');
      }
      if (command === 'get_relay_job') {
        if (args.jobId === 'relay-front') return succeededJob('relay-front', '/projects/p1/outputs/images/front-transparent.png');
        if (args.jobId === 'relay-back') {
          await backGate;
          return succeededJob('relay-back', '/projects/p1/outputs/images/back-transparent.png');
        }
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const run = runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Re-uploading the source keeps the edge but changes the picture behind it.
    useCanvasStore.getState().updateNodeData('img-front', { imageUrl: '/projects/p1/uploads/front-v2.png' });

    releaseBack!();
    const result = await run;

    expect(result.rewiredViewCount).toBe(1);
    const frontEdge = useCanvasStore.getState().edges.find((edge) => edge.target === 'gen-1' && edge.data?.view3d === 'front')!;
    expect(frontEdge.source).toBe('img-front');
  });

  it('does not rewire to a placeholder whose completion was undone', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');

    let releaseBack: (() => void) | null = null;
    const backGate = new Promise<void>((resolve) => { releaseBack = resolve; });
    tauriMocks.invoke.mockImplementation(async (command: string, args: { req?: { image_path?: string }; jobId?: string } = {}) => {
      if (command === 'submit_image_matting_job') {
        return runningJob(args.req?.image_path?.includes('front') ? 'relay-front' : 'relay-back');
      }
      if (command === 'get_relay_job') {
        if (args.jobId === 'relay-front') return succeededJob('relay-front', '/projects/p1/outputs/images/front-transparent.png');
        if (args.jobId === 'relay-back') {
          await backGate;
          return succeededJob('relay-back', '/projects/p1/outputs/images/back-transparent.png');
        }
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const run = runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n) });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Undo the first completion: the transparent node is a placeholder again (imageUrl null).
    useCanvasStore.getState().undo();
    const frontResult = mattingNodes().find((node) => node.data.displayName?.includes('去除背景') && node.position.y < 200);
    expect(frontResult).toBeDefined();
    expect(dataOf(frontResult!.id).imageUrl).toBeNull();

    releaseBack!();
    const result = await run;

    expect(result.rewiredViewCount).toBe(1);
    const frontEdge = useCanvasStore.getState().edges.find((edge) => edge.target === 'gen-1' && edge.data?.view3d === 'front')!;
    expect(frontEdge.source).toBe('img-front');
  });

  it('creates no result node when the source image disappears while the submit is in flight', async () => {
    const source = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 100, y: 100 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([source], []);
    tauriMocks.invoke.mockImplementation(async (command: string) => {
      if (command !== 'submit_image_matting_job') throw new Error(`unexpected invoke ${command}`);
      useCanvasStore.getState().deleteNode('img-1');
      return runningJob('relay-gone');
    });

    const error = await runImageMattingForNode('img-1', { t: i18n.t.bind(i18n) }).catch((reason) => reason);

    expect(error).toBeInstanceOf(ImageMattingRunError);
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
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

    expect(result.rewiredViewCount).toBe(1);
    expect(result.partialErrorMessage).toContain('2');
    expect(result.partialErrorMessage).toContain('管理员');
    expect(result.partialErrorMessage).toContain(i18n.t('nodeToolbar.removeBackgroundQuotaExceeded'));
  });

  it('limits a single-cell run to the requested view', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/back.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 700, y: 0 }, { model: 'studio-3d-v1' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');

    tauriMocks.invoke.mockImplementation(async (command: string, args: { req?: { image_path?: string } } = {}) => {
      if (command === 'submit_image_matting_job') {
        expect(args.req?.image_path).toBe('/projects/p1/uploads/back.png');
        return runningJob('relay-back');
      }
      if (command === 'get_relay_job') return succeededJob('relay-back', '/projects/p1/outputs/images/back-transparent.png');
      throw new Error(`unexpected invoke ${command}`);
    });

    const result = await runModel3dViewMatting('gen-1', { t: i18n.t.bind(i18n), views: ['back'] });

    expect(result.results).toEqual([expect.objectContaining({ view: 'back', status: 'succeeded' })]);
    expect(mattingNodes()).toHaveLength(1);
    const frontEdge = useCanvasStore.getState().edges.find((edge) => edge.target === 'gen-1' && edge.data?.view3d === 'front')!;
    expect(frontEdge.source).toBe('img-front');
    const backEdge = useCanvasStore.getState().edges.find((edge) => edge.target === 'gen-1' && edge.data?.view3d === 'back')!;
    expect(backEdge.source).toBe(mattingNodes()[0].id);
  });

  it('resumes an in-flight placeholder after a persistence round-trip and strips relayJobId from pasted copies', async () => {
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

      // normalizeNodes keeps the relay job id so the placeholder can be resumed after restart.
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
