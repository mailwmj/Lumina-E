import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRecord } from '@/commands/projectState';
import type { PublicModel } from '@/commands/managed';
import type { PublicRelayJob, SubmitModel3dJobRequest } from '@/commands/relay';
import i18n from '@/i18n';
import {
  CANVAS_NODE_TYPES,
  DEFAULT_MODEL3D_PARAMS,
  type CanvasNode,
  type Model3dResultNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { connectImageToModel3dView } from '@/features/canvas/application/model3dViewBinding';
import {
  Model3dGenerationRunError,
  normalizeModel3dParamsForOptions,
  pollModel3dResultJob,
  retryModel3dResultNode,
  runModel3dGenerationNode,
  sanitizeDuplicatedModel3dNodeData,
} from '@/features/canvas/application/model3dGenerationRun';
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

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauriMocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('@/commands/projectState', () => projectCommands);

const FULL_3D_MODEL: PublicModel = {
  public_model_id: 'studio-3d-v1',
  display_name: 'Studio 3D',
  capability: 'model3d',
  sort_order: 1,
  options: {
    inputs: ['text', 'image', 'multiview'],
    generate_types: ['textured', 'geometry'],
    face_count: { min: 1000, max: 2000000, default: 500000 },
    styles: ['qinghuaci', 'china_style', 'sculpture', 'cartoon', 'cyberpunk'],
    tex_resolutions: ['2k', '4k', '8k'],
    tex_formats: ['png', 'jpeg', 'webp'],
    model_formats: ['glb', 'obj', 'fbx', 'stl', 'usdz'],
    max_outputs: 3,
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

describe('model3dGenerationRun submission, polling, retry, and recovery', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    tauriMocks.invoke.mockReset();
    await i18n.changeLanguage('zh');
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().setModels([FULL_3D_MODEL]);
    setActiveProject('p1');
  });

  afterEach(() => {
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    setActiveProject(null);
  });

  it('rejects image + non-empty upstream text, allows image + hidden local prompt without sending prompt, and sends jpeg for JPEG tex_format', async () => {
    const img = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const txt = makeNode(CANVAS_NODE_TYPES.textGeneration, 'txt-1', { x: 0, y: 200 }, { inputText: 'upstream prompt', generatedText: null });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, {
      model: 'studio-3d-v1',
      prompt: 'hidden local prompt',
      style: 'cartoon',
      params: { ...DEFAULT_MODEL3D_PARAMS, texFormat: 'jpeg' },
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([img, txt, gen], []);
    connectImageToModel3dView(img.id, gen.id, 'front');
    useCanvasStore.getState().onConnect({ source: txt.id, target: gen.id, sourceHandle: 'source', targetHandle: 'target' });

    await expect(runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) }))
      .rejects.toMatchObject({ code: 'TEXT_AND_IMAGE_CONFLICT' });
    expect(tauriMocks.invoke).not.toHaveBeenCalled();

    // Disconnect upstream text; hidden local prompt stays on gen node, must NOT be sent
    const textEdge = useCanvasStore.getState().edges.find((e) => e.source === txt.id)!;
    useCanvasStore.getState().deleteEdge(textEdge.id);

    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-job-1',
      task: 'model3d_generate',
      status: 'running',
      error: null,
      recovery: null,
      result: null,
    } satisfies PublicRelayJob);

    const runResult = await runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) });
    expect(runResult.resultNodeIds).toHaveLength(1);
    expect(tauriMocks.invoke).toHaveBeenCalledTimes(1);
    const [cmd, args] = tauriMocks.invoke.mock.calls[0] as [string, { req: SubmitModel3dJobRequest }];
    expect(cmd).toBe('submit_model3d_job');
    expect(args.req.prompt).toBeUndefined();
    expect(args.req.style).toBeUndefined();
    expect(args.req.views).toEqual({ front: '/projects/p1/uploads/front.png' });
    expect(args.req.params.tex_format).toBe('jpeg');
  });

  it('creates placeholder result nodes by outputCount after submit succeeds, creates zero nodes on sync failure, and allows rapid re-trigger', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 100, y: 100 }, {
      model: 'studio-3d-v1',
      prompt: 'ceramic robot figure',
      style: 'cartoon',
      outputCount: 2,
    });
    useCanvasStore.getState().setCanvasData([gen], []);

    // Sync failure -> 0 nodes created
    tauriMocks.invoke.mockRejectedValueOnce({ code: 'invalid_input', retryable: false });
    tauriMocks.invoke.mockRejectedValueOnce({ code: 'invalid_input', retryable: false });
    await expect(runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) }))
      .rejects.toBeInstanceOf(Model3dGenerationRunError);
    expect(useCanvasStore.getState().nodes.filter((n) => n.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(0);
    expect(useCanvasStore.getState().edges).toHaveLength(0);

    // Submit succeeds -> 2 placeholders created and linked
    tauriMocks.invoke
      .mockResolvedValueOnce({ job_id: 'relay-a', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null })
      .mockResolvedValueOnce({ job_id: 'relay-b', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null });

    const firstStart = Date.now();
    const res1 = await runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) });
    expect(res1.resultNodeIds).toHaveLength(2);

    const placeholders = useCanvasStore.getState().nodes.filter((n) => n.type === CANVAS_NODE_TYPES.model3dResult);
    expect(placeholders).toHaveLength(2);
    expect(placeholders.map((n) => (n.data as Model3dResultNodeData).relayJobId)).toEqual(['relay-a', 'relay-b']);
    expect(placeholders.every((n) => (n.data as Model3dResultNodeData).isGenerating === true)).toBe(true);
    expect(useCanvasStore.getState().edges.filter((e) => e.source === gen.id)).toHaveLength(2);

    // Can immediately trigger again (< 1s)
    tauriMocks.invoke
      .mockResolvedValueOnce({ job_id: 'relay-c', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null })
      .mockResolvedValueOnce({ job_id: 'relay-d', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null });
    const res2 = await runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) });
    expect(Date.now() - firstStart).toBeLessThan(1000);
    expect(res2.resultNodeIds).toHaveLength(2);
  });

  it('submits the catalog face_count default while the node face count is unset', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 0, y: 0 }, {
      model: 'studio-3d-v1',
      prompt: 'ceramic robot figure',
    });
    expect((gen.data as { params: { faceCount: number | null } }).params.faceCount).toBeNull();
    useCanvasStore.getState().setCanvasData([gen], []);

    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-default-faces',
      task: 'model3d_generate',
      status: 'running',
      error: null,
      recovery: null,
      result: null,
    } satisfies PublicRelayJob);

    const run = await runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) });
    const [, args] = tauriMocks.invoke.mock.calls[0] as [string, { req: SubmitModel3dJobRequest }];
    expect(args.req.params.face_count).toBe(500000);
    const result = useCanvasStore.getState().nodes.find((n) => n.id === run.resultNodeIds[0])!.data as Model3dResultNodeData;
    expect(result.faceCount).toBe(500000);
    // The generator keeps the unset marker so the catalog default stays authoritative.
    expect((useCanvasStore.getState().nodes.find((n) => n.id === gen.id)!.data as { params: { faceCount: number | null } }).params.faceCount).toBeNull();
  });

  it('persists an unset face count as null across a project round-trip', async () => {
    vi.useFakeTimers();
    const records = new Map<string, ProjectRecord>();
    try {
      vi.stubGlobal('requestIdleCallback', (cb: () => void) => setTimeout(cb, 0));
      projectCommands.upsertProjectRecord.mockImplementation(async (record: ProjectRecord) => {
        records.set(record.id, record);
      });
      projectCommands.getProjectRecord.mockImplementation(async (id: string) => records.get(id) ?? null);
      projectCommands.createProjectDirs.mockResolvedValue(undefined);

      const { useProjectStore, flushAllPendingPersists } = await import('@/stores/projectStore');
      const projectId = useProjectStore.getState().createProject('Unset faces');
      await vi.advanceTimersByTimeAsync(0);

      const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-unset', { x: 0, y: 0 }, { model: 'studio-3d-v1' });
      useProjectStore.getState().saveCurrentProject([gen], []);
      await flushAllPendingPersists();

      useCanvasStore.getState().setCanvasData([], []);
      useProjectStore.getState().openProject(projectId);
      await vi.advanceTimersByTimeAsync(0);

      const restored = useProjectStore.getState().currentProject!;
      useCanvasStore.getState().setCanvasData(restored.nodes, restored.edges);
      const data = useCanvasStore.getState().nodes.find((n) => n.id === 'gen-unset')!.data as { params: { faceCount: number | null } };
      expect(data.params.faceCount).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('does not create result nodes when the active project changes while the submit is in flight', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 0, y: 0 }, {
      model: 'studio-3d-v1',
      prompt: 'ceramic robot figure',
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([gen], []);

    let resolveSubmit: ((job: PublicRelayJob) => void) | null = null;
    tauriMocks.invoke.mockImplementationOnce(() => new Promise<PublicRelayJob>((resolve) => {
      resolveSubmit = resolve;
    }));

    const runPromise = runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) });
    await Promise.resolve();
    expect(tauriMocks.invoke).toHaveBeenCalledWith('submit_model3d_job', expect.anything());

    // User switches to project B before the submit resolves.
    setActiveProject('p2');
    resolveSubmit!({
      job_id: 'relay-other-project',
      task: 'model3d_generate',
      status: 'running',
      error: null,
      recovery: null,
      result: null,
    });

    await expect(runPromise).rejects.toMatchObject({ code: 'PROJECT_CHANGED' });
    expect(useCanvasStore.getState().nodes.filter((n) => n.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(0);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
  });

  it('writes previewImageUrl, modelUrl, extraFiles on poll success and retries failed retryable result by calling submit_model3d_job', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 0, y: 0 }, {
      model: 'studio-3d-v1',
      prompt: 'vintage lantern',
      outputCount: 1,
    });
    const res = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-1', { x: 640, y: 0 }, {
      isGenerating: true,
      relayJobId: 'relay-poll-ok',
      requestedModelFormat: 'fbx',
      faceCount: 500000,
    });
    useCanvasStore.getState().setCanvasData([gen, res], [
      { id: 'e-1', source: gen.id, target: res.id, sourceHandle: 'source', targetHandle: 'target', data: { valueType: 'model3d', inputOrder: 0 } },
    ]);

    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-poll-ok',
      task: 'model3d_generate',
      status: 'succeeded',
      error: null,
      recovery: null,
      result: {
        files: [
          { role: 'preview', format: 'png', index: null, path: '/projects/p1/outputs/images/model-ok.png' },
          { role: 'model', format: 'glb', index: null, path: '/projects/p1/outputs/models/model-ok.glb' },
          { role: 'model', format: 'fbx', index: null, path: '/projects/p1/outputs/models/model-ok.fbx' },
        ],
      },
    } satisfies PublicRelayJob);

    await pollModel3dResultJob({
      nodeId: res.id,
      t: i18n.t.bind(i18n),
      isMounted: () => true,
    });

    const succeeded = useCanvasStore.getState().nodes.find((n) => n.id === res.id)!.data as Model3dResultNodeData;
    expect(succeeded).toMatchObject({
      isGenerating: false,
      previewImageUrl: '/projects/p1/outputs/images/model-ok.png',
      modelUrl: '/projects/p1/outputs/models/model-ok.glb',
      extraFiles: [{ format: 'fbx', path: '/projects/p1/outputs/models/model-ok.fbx' }],
      relayJobId: 'relay-poll-ok',
      generationError: null,
    });
    expect(typeof succeeded.completedAt).toBe('number');

    // Now test failed + retryable -> retry calls submit_model3d_job
    useCanvasStore.getState().updateNodeData(res.id, {
      isGenerating: true,
      relayJobId: 'relay-fail-1',
      modelUrl: null,
      previewImageUrl: null,
    });
    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-fail-1',
      task: 'model3d_generate',
      status: 'failed',
      error: { code: 'upstream_timeout', retryable: true },
      recovery: null,
      result: null,
    } satisfies PublicRelayJob);

    await pollModel3dResultJob({
      nodeId: res.id,
      t: i18n.t.bind(i18n),
      isMounted: () => true,
    });

    const failed = useCanvasStore.getState().nodes.find((n) => n.id === res.id)!.data as Model3dResultNodeData;
    expect(failed).toMatchObject({
      isGenerating: false,
      relayJobId: null,
      generationErrorCode: 'upstream_timeout',
      generationErrorRetryable: true,
      generationError: i18n.t('managed.error.upstream_timeout'),
    });

    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-retry-2',
      task: 'model3d_generate',
      status: 'running',
      error: null,
      recovery: null,
      result: null,
    } satisfies PublicRelayJob);

    await retryModel3dResultNode(res.id, { t: i18n.t.bind(i18n) });
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith('submit_model3d_job', expect.objectContaining({
      req: expect.objectContaining({ public_model_id: 'studio-3d-v1', prompt: 'vintage lantern' }),
    }));
    const retried = useCanvasStore.getState().nodes.find((n) => n.id === res.id)!.data as Model3dResultNodeData;
    expect(retried).toMatchObject({
      isGenerating: true,
      relayJobId: 'relay-retry-2',
      generationError: null,
    });
  });

  it('keeps relayJobId and continues polling when a retryable control_plane_unavailable error interrupts the poll', async () => {
    vi.useFakeTimers();
    try {
      const res = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-transient', { x: 640, y: 0 }, {
        isGenerating: true,
        relayJobId: 'relay-transient-1',
        generationStartedAt: Date.now(),
      });
      useCanvasStore.getState().setCanvasData([res], []);

      const seenJobIds: Array<string | null> = [];
      const unsubscribe = useCanvasStore.subscribe((state) => {
        const data = state.nodes.find((n) => n.id === 'res-transient')?.data as Model3dResultNodeData | undefined;
        if (data) seenJobIds.push(data.relayJobId);
      });

      tauriMocks.invoke
        .mockRejectedValueOnce({ code: 'control_plane_unavailable', retryable: true })
        .mockResolvedValueOnce({
          job_id: 'relay-transient-1',
          task: 'model3d_generate',
          status: 'succeeded',
          error: null,
          recovery: null,
          result: {
            files: [
              { role: 'preview', format: 'png', index: null, path: '/projects/p1/outputs/images/t.png' },
              { role: 'model', format: 'glb', index: null, path: '/projects/p1/outputs/models/t.glb' },
            ],
          },
        } satisfies PublicRelayJob);

      const pollPromise = pollModel3dResultJob({
        nodeId: 'res-transient',
        t: i18n.t.bind(i18n),
        isMounted: () => true,
      });
      await vi.advanceTimersByTimeAsync(5000);
      await pollPromise;
      unsubscribe();

      // relayJobId must never be cleared by a transient retryable error
      expect(seenJobIds.filter((jobId) => jobId === null)).toHaveLength(0);
      const afterTransient = useCanvasStore.getState().nodes.find((n) => n.id === 'res-transient')!.data as Model3dResultNodeData;
      expect(afterTransient).toMatchObject({
        isGenerating: false,
        relayJobId: 'relay-transient-1',
        modelUrl: '/projects/p1/outputs/models/t.glb',
        generationError: null,
        generationRecoveryState: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves relayJobId and isGenerating across persistence round-trip for resume polling, and strips relayJobId when duplicating an in-progress result', async () => {
    vi.useFakeTimers();
    const records = new Map<string, ProjectRecord>();
    try {
      vi.stubGlobal('requestIdleCallback', (cb: () => void) => setTimeout(cb, 0));
      projectCommands.upsertProjectRecord.mockImplementation(async (record: ProjectRecord) => {
        records.set(record.id, record);
      });
      projectCommands.getProjectRecord.mockImplementation(async (id: string) => records.get(id) ?? null);
      projectCommands.createProjectDirs.mockResolvedValue(undefined);

      const { useProjectStore, flushAllPendingPersists } = await import('@/stores/projectStore');
      const projectId = useProjectStore.getState().createProject('Resume 3D');
      await vi.advanceTimersByTimeAsync(0);

      const pendingResult = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-resume', { x: 400, y: 0 }, {
        isGenerating: true,
        relayJobId: 'relay-resume-99',
        generationStartedAt: 1700000000000,
      });

      useProjectStore.getState().saveCurrentProject([pendingResult], []);
      await flushAllPendingPersists();

      useCanvasStore.getState().setCanvasData([], []);
      useProjectStore.getState().openProject(projectId);
      await vi.advanceTimersByTimeAsync(0);

      const restored = useProjectStore.getState().currentProject!;
      useCanvasStore.getState().setCanvasData(restored.nodes, restored.edges, restored.history);

      const afterNormalize = useCanvasStore.getState().nodes.find((n) => n.id === 'res-resume')!.data as Model3dResultNodeData;
      expect(afterNormalize.isGenerating).toBe(true);
      expect(afterNormalize.relayJobId).toBe('relay-resume-99');

      tauriMocks.invoke.mockResolvedValueOnce({
        job_id: 'relay-resume-99',
        task: 'model3d_generate',
        status: 'succeeded',
        error: null,
        recovery: null,
        result: {
          files: [
            { role: 'preview', format: 'png', index: null, path: '/projects/p1/outputs/images/resumed.png' },
            { role: 'model', format: 'glb', index: null, path: '/projects/p1/outputs/models/resumed.glb' },
          ],
        },
      } satisfies PublicRelayJob);

      await pollModel3dResultJob({
        nodeId: 'res-resume',
        t: i18n.t.bind(i18n),
        isMounted: () => true,
        });

      const finished = useCanvasStore.getState().nodes.find((n) => n.id === 'res-resume')!.data as Model3dResultNodeData;
      expect(finished.isGenerating).toBe(false);
      expect(finished.modelUrl).toBe('/projects/p1/outputs/models/resumed.glb');

      // Copy/paste sanitization on in-progress node strips relayJobId
      const dupInProgress = sanitizeDuplicatedModel3dNodeData(pendingResult.data as Model3dResultNodeData);
      expect(dupInProgress.isGenerating).toBe(false);
      expect(dupInProgress.relayJobId).toBeNull();
      expect(dupInProgress.generationStartedAt).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('never leaks upstream sentinel keys or hostnames into formatted error messages or node state', async () => {
    const sentinelKey = 'test-key-SENTINEL-7c91e2';
    const sentinelHost = 'https://upstream.invalid/v1/3d';
    const res = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-wl', { x: 400, y: 0 }, {
      isGenerating: true,
      relayJobId: 'relay-wl-1',
    });
    useCanvasStore.getState().setCanvasData([res], []);

    tauriMocks.invoke.mockRejectedValueOnce({
      code: 'invalid_input',
      retryable: false,
      request_id: 'req-wl-1',
      rawUpstream: `raw ${sentinelKey} from ${sentinelHost}`,
    });

    await pollModel3dResultJob({
      nodeId: res.id,
      t: i18n.t.bind(i18n),
      isMounted: () => true,
    });

    const serialized = JSON.stringify(useCanvasStore.getState().nodes.find((n) => n.id === res.id));
    expect(serialized).not.toContain(sentinelKey);
    expect(serialized).not.toContain('upstream.invalid');
  });

  it('never submits the obj format for a geometry (white model) job', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 0, y: 0 }, {
      model: 'studio-3d-v1',
      prompt: 'clay figure',
      params: { ...DEFAULT_MODEL3D_PARAMS, generateType: 'geometry', modelFormat: 'obj' },
    });
    useCanvasStore.getState().setCanvasData([gen], []);

    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-geometry', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null,
    } satisfies PublicRelayJob);
    await runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) });
    const [, args] = tauriMocks.invoke.mock.calls[0] as [string, { req: SubmitModel3dJobRequest }];
    expect(args.req.params.generate_type).toBe('geometry');
    expect(args.req.params.model_format).toBe('glb');
  });
});

const FACE_CHOICES = [50000, 500000, 1000000, 1500000, 2000000];

const CHOICE_FACE_MODEL: PublicModel = {
  public_model_id: 'relay-3d-a',
  display_name: 'Relay 3D A',
  capability: 'model3d',
  sort_order: 1,
  options: {
    inputs: ['image', 'multiview'],
    generate_types: ['textured', 'geometry'],
    face_count: { min: 50000, max: 2000000, default: 500000, choices: FACE_CHOICES },
    extra_params: ['pbr', 'seamless'],
    styles: [],
    tex_resolutions: ['2k', '4k'],
    tex_formats: ['png'],
    model_formats: ['glb', 'fbx', 'stl'],
    max_outputs: 1,
  },
};

describe('model3dGenerationRun face count tiers and per-model parameters', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    tauriMocks.invoke.mockReset();
    await i18n.changeLanguage('zh');
    useCanvasStore.getState().setCanvasData([], []);
    setActiveProject('p1');
  });

  afterEach(() => {
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    setActiveProject(null);
  });

  it('snaps an unlisted face count to the catalog default and keeps a listed tier', () => {
    const options = { face_count: { min: 50000, max: 2000000, default: 500000, choices: [50000, 500000, 1000000] } };

    expect(normalizeModel3dParamsForOptions({ faceCount: 300000 }, options).faceCount).toBe(500000);
    expect(normalizeModel3dParamsForOptions({ faceCount: 1000000 }, options).faceCount).toBe(1000000);
    expect(normalizeModel3dParamsForOptions({ faceCount: null }, options).faceCount).toBe(500000);
  });

  it('submits defaults for parameters the catalog does not expose and keeps the exposed ones', async () => {
    useManagedCatalogStore.getState().setModels([CHOICE_FACE_MODEL]);
    const img = makeNode(CANVAS_NODE_TYPES.upload, 'img-front', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/front.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, {
      model: 'relay-3d-a',
      params: { ...DEFAULT_MODEL3D_PARAMS, faceStrict: true, keepLighting: true, aoStrength: 0.5, pbr: true, seamless: true },
      outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([img, gen], []);
    connectImageToModel3dView(img.id, gen.id, 'front');

    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-extras', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null,
    } satisfies PublicRelayJob);
    await runModel3dGenerationNode(gen.id, { t: i18n.t.bind(i18n) });

    const [, args] = tauriMocks.invoke.mock.calls[0] as [string, { req: SubmitModel3dJobRequest }];
    expect(args.req.params).toMatchObject({
      face_strict: false, keep_lighting: false, ao_strength: 0, pbr: true, seamless: true,
    });
  });

  it('keeps every parameter unchanged when extra_params is absent', () => {
    const stored = {
      generateType: 'textured' as const, faceCount: 750000, faceStrict: true, pbr: true,
      texResolution: '8k', texFormat: 'jpeg', seamless: true, keepLighting: true,
      aoStrength: 0.42, modelFormat: 'fbx',
    };
    const options = {
      generate_types: ['textured', 'geometry'] as ('textured' | 'geometry')[],
      face_count: { min: 1000, max: 2000000, default: 500000 },
      tex_resolutions: ['8k'], tex_formats: ['jpeg'], model_formats: ['fbx'],
    };

    expect(normalizeModel3dParamsForOptions(stored, options)).toEqual(stored);
  });
});
