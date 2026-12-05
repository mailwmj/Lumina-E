import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRecord } from '@/commands/projectState';
import type { PublicModel } from '@/commands/managed';
import type { PublicRelayJob } from '@/commands/relay';
import i18n from '@/i18n';
import {
  CANVAS_NODE_TYPES,
  type CanvasNode,
  type Model3dResultNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { pollModel3dResultJob } from '@/features/canvas/application/model3dGenerationRun';
import {
  createModel3dSplitNodeForResult,
  findModel3dSplitSourceNodeId,
  formatModel3dSplitError,
  resolveModel3dSplitSourceState,
  retryModel3dSplitResultNode,
  runModel3dSplitNode,
} from '@/features/canvas/application/model3dSplitRun';
import { sanitizeDuplicatedModel3dNodeData } from '@/features/canvas/application/model3dGenerationRun';
import { getBatchConnectMenuNodeTypes } from '@/features/canvas/application/canvasConnection';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore, type Project } from '@/stores/projectStore';

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));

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

const SPLIT_MODEL: PublicModel = {
  public_model_id: 'studio-3d-split',
  display_name: 'Studio Split',
  capability: 'model3d_split',
  sort_order: 1,
};

function makeProject(id: string): Project {
  return {
    id, name: id, createdAt: 1, updatedAt: 1, nodeCount: 0, thumbnailUrl: null,
    nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, history: { past: [], future: [] },
  };
}

function setActiveProject(id: string | null) {
  useProjectStore.setState({ currentProjectId: id, currentProject: id ? makeProject(id) : null });
}

function makeNode(type: CanvasNode['type'], id: string, position = { x: 0, y: 0 }, data = {}): CanvasNode {
  return {
    ...canvasNodeFactory.createNode(type, position, data),
    id,
  };
}

function readyResult(id: string, data: Partial<Model3dResultNodeData> = {}): CanvasNode {
  return makeNode(CANVAS_NODE_TYPES.model3dResult, id, { x: 0, y: 0 }, {
    resultKind: 'model',
    modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
    relayJobId: 'relay-source-1',
    completedAt: 1,
    ...data,
  });
}

function splitNode(id: string, data = {}): CanvasNode {
  return makeNode(CANVAS_NODE_TYPES.model3dSplit, id, { x: 700, y: 0 }, { model: SPLIT_MODEL.public_model_id, ...data });
}

function connect(sourceId: string, targetId: string): void {
  useCanvasStore.getState().onConnect({ source: sourceId, target: targetId, sourceHandle: 'source', targetHandle: 'target' });
}

function runningJob(jobId: string): PublicRelayJob {
  return { job_id: jobId, task: 'model3d_split', status: 'running', error: null, recovery: null, result: null };
}

describe('model3d split run', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    tauriMocks.invoke.mockReset();
    await i18n.changeLanguage('zh');
    useManagedCatalogStore.getState().setModels([SPLIT_MODEL]);
    useCanvasStore.getState().setCanvasData([], []);
    setActiveProject('p1');
  });

  afterEach(() => {
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    setActiveProject(null);
  });

  it('accepts only one model3d input on a split node', () => {
    const first = readyResult('res-1', { relayJobId: 'relay-1' });
    const second = readyResult('res-2', { relayJobId: 'relay-2' });
    const split = splitNode('split-1');
    useCanvasStore.getState().setCanvasData([first, second, split], []);

    expect(useCanvasStore.getState().addEdge(first.id, split.id)).not.toBeNull();
    expect(useCanvasStore.getState().addEdge(second.id, split.id)).toBeNull();
    expect(useCanvasStore.getState().edges.filter((edge) => edge.target === split.id)).toHaveLength(1);
    expect(findModel3dSplitSourceNodeId(split.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges))
      .toBe(first.id);
  });

  it.each([
    ['no-source', { connected: false, data: {} }],
    ['source-generating', { connected: true, data: { isGenerating: true } }],
    ['source-failed', { connected: true, data: { generationError: 'failed', generationErrorCode: 'upstream_failed' } }],
    ['source-parts', { connected: true, data: { resultKind: 'parts', parts: [{ index: 0, path: '/p1.glb' }] } }],
    ['source-job-missing', { connected: true, data: { relayJobId: null } }],
  ])('blocks the split when the source is %s', async (reason, { connected, data }) => {
    const source = readyResult('res-1', data as Partial<Model3dResultNodeData>);
    const split = splitNode('split-1');
    useCanvasStore.getState().setCanvasData([source, split], []);
    if (connected) connect(source.id, split.id);

    const state = resolveModel3dSplitSourceState(split.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges);
    expect(state.ready).toBe(false);
    expect(state.reason).toBe(reason);

    await expect(runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) }))
      .rejects.toMatchObject({ code: 'SOURCE_NOT_READY', blockedReason: reason });
    expect(tauriMocks.invoke).not.toHaveBeenCalledWith('submit_model3d_split_job', expect.anything());
    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(1);
  });

  it('creates the placeholder only after a successful submit, to the right of the split node', async () => {
    const source = readyResult('res-1');
    const split = splitNode('split-1');
    useCanvasStore.getState().setCanvasData([source, split], []);
    connect(source.id, split.id);

    tauriMocks.invoke.mockResolvedValueOnce(runningJob('relay-split-1'));
    const result = await runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) });

    expect(tauriMocks.invoke).toHaveBeenCalledWith('submit_model3d_split_job', {
      req: expect.objectContaining({
        public_model_id: SPLIT_MODEL.public_model_id,
        project_id: 'p1',
        source_job_id: 'relay-source-1',
      }),
    });
    expect(result.resultNodeIds).toHaveLength(1);
    const created = useCanvasStore.getState().nodes.find((node) => node.id === result.resultNodeIds[0])!;
    const data = created.data as Model3dResultNodeData;
    expect(data).toMatchObject({ resultKind: 'parts', isGenerating: true, relayJobId: 'relay-split-1', parts: null });
    expect(created.position.x).toBeGreaterThan(split.position.x);
    const edge = useCanvasStore.getState().edges.find((item) => item.target === created.id)!;
    expect(edge.source).toBe(split.id);
  });

  it('shows sync source_expired on the split node without creating a placeholder', async () => {
    const source = readyResult('res-1');
    const split = splitNode('split-1');
    useCanvasStore.getState().setCanvasData([source, split], []);
    connect(source.id, split.id);

    tauriMocks.invoke.mockRejectedValueOnce({ code: 'source_expired', retryable: false });
    const error = await runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) }).catch((failure) => failure);

    expect(formatModel3dSplitError(i18n.t.bind(i18n), error)).toBe(i18n.t('model3d.split.error.sourceExpired'));
    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(1);
    expect(useCanvasStore.getState().edges.filter((edge) => edge.source === split.id)).toHaveLength(0);

    tauriMocks.invoke.mockRejectedValueOnce({ code: 'source_not_found', retryable: false });
    const notFound = await runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) }).catch((failure) => failure);
    expect(formatModel3dSplitError(i18n.t.bind(i18n), notFound)).toBe(i18n.t('model3d.split.error.sourceNotFound'));
    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(1);
  });

  it('does not create nodes when the project switched or the source was deleted while submitting', async () => {
    const source = readyResult('res-1');
    const split = splitNode('split-1');
    useCanvasStore.getState().setCanvasData([source, split], []);
    connect(source.id, split.id);

    let resolveSubmit: ((job: PublicRelayJob) => void) | null = null;
    tauriMocks.invoke.mockImplementationOnce(() => new Promise<PublicRelayJob>((resolve) => { resolveSubmit = resolve; }));
    const runPromise = runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) });
    await Promise.resolve();
    setActiveProject('p2');
    resolveSubmit!(runningJob('relay-split-project'));
    await expect(runPromise).rejects.toMatchObject({ code: 'PROJECT_CHANGED' });
    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(1);

    setActiveProject('p1');
    tauriMocks.invoke.mockImplementationOnce(() => new Promise<PublicRelayJob>((resolve) => { resolveSubmit = resolve; }));
    const secondRun = runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) });
    await Promise.resolve();
    useCanvasStore.getState().deleteNode(source.id);
    resolveSubmit!(runningJob('relay-split-deleted'));
    await expect(secondRun).rejects.toMatchObject({ code: 'SOURCE_NODE_REMOVED' });
    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(0);
  });

  it('lands async source_expired on the result node without retry, while other retryable failures can retry', async () => {
    const source = readyResult('res-1');
    const split = splitNode('split-1');
    useCanvasStore.getState().setCanvasData([source, split], []);
    connect(source.id, split.id);

    tauriMocks.invoke.mockResolvedValueOnce(runningJob('relay-split-async'));
    const { resultNodeIds } = await runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) });
    const resultNodeId = resultNodeIds[0];

    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-split-async', task: 'model3d_split', status: 'failed',
      error: { code: 'source_expired', retryable: false }, recovery: null, result: null,
    } satisfies PublicRelayJob);
    await pollModel3dResultJob({ nodeId: resultNodeId, t: i18n.t.bind(i18n), isMounted: () => true });

    let data = useCanvasStore.getState().nodes.find((node) => node.id === resultNodeId)!.data as Model3dResultNodeData;
    expect(data).toMatchObject({
      isGenerating: false,
      resultKind: 'parts',
      generationErrorCode: 'source_expired',
      generationErrorRetryable: false,
      generationError: i18n.t('managed.error.source_expired'),
      relayJobId: null,
    });

    // A retryable failure on a split result is reported but the parts node cannot retry.
    useCanvasStore.getState().updateNodeData(resultNodeId, {
      isGenerating: true, relayJobId: 'relay-split-retry', generationError: null, generationErrorCode: null,
    });
    tauriMocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-split-retry', task: 'model3d_split', status: 'failed',
      error: { code: 'upstream_timeout', retryable: true }, recovery: null, result: null,
    } satisfies PublicRelayJob);
    await pollModel3dResultJob({ nodeId: resultNodeId, t: i18n.t.bind(i18n), isMounted: () => true });
    data = useCanvasStore.getState().nodes.find((node) => node.id === resultNodeId)!.data as Model3dResultNodeData;
    expect(data.generationErrorRetryable).toBe(true);
    expect(data.resultKind).toBe('parts');
  });

  it('writes split parts on success and resumes the placeholder after a persistence round-trip', async () => {
    vi.useFakeTimers();
    const records = new Map<string, ProjectRecord>();
    try {
      vi.stubGlobal('requestIdleCallback', (cb: () => void) => setTimeout(cb, 0));
      projectCommands.upsertProjectRecord.mockImplementation(async (record: ProjectRecord) => { records.set(record.id, record); });
      projectCommands.getProjectRecord.mockImplementation(async (id: string) => records.get(id) ?? null);
      projectCommands.createProjectDirs.mockResolvedValue(undefined);

      const source = readyResult('res-1');
      const split = splitNode('split-1');
      useCanvasStore.getState().setCanvasData([source, split], []);
      connect(source.id, split.id);

      tauriMocks.invoke.mockResolvedValueOnce(runningJob('relay-split-resume'));
      const { resultNodeIds } = await runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) });
      const placeholder = useCanvasStore.getState().nodes.find((node) => node.id === resultNodeIds[0])!;

      const { useProjectStore: projectStore, flushAllPendingPersists } = await import('@/stores/projectStore');
      const projectId = projectStore.getState().createProject('Split resume');
      await vi.advanceTimersByTimeAsync(0);
      projectStore.getState().saveCurrentProject(useCanvasStore.getState().nodes, useCanvasStore.getState().edges);
      await flushAllPendingPersists();

      useCanvasStore.getState().setCanvasData([], []);
      projectStore.getState().openProject(projectId);
      await vi.advanceTimersByTimeAsync(0);
      const restored = projectStore.getState().currentProject!;
      useCanvasStore.getState().setCanvasData(restored.nodes, restored.edges);

      const restoredPlaceholder = useCanvasStore.getState().nodes.find((node) => node.id === placeholder.id)!;
      expect((restoredPlaceholder.data as Model3dResultNodeData).isGenerating).toBe(true);
      expect((restoredPlaceholder.data as Model3dResultNodeData).relayJobId).toBe('relay-split-resume');

      tauriMocks.invoke.mockResolvedValueOnce({
        job_id: 'relay-split-resume', task: 'model3d_split', status: 'succeeded', error: null, recovery: null,
        result: {
          files: [
            { role: 'preview', format: 'png', index: null, path: '/projects/p1/outputs/images/parts.png' },
            { role: 'part', format: 'glb', index: 0, path: '/projects/p1/outputs/models/part-1.glb' },
            { role: 'part', format: 'glb', index: 1, path: '/projects/p1/outputs/models/part-2.glb' },
          ],
        },
      } satisfies PublicRelayJob);
      await pollModel3dResultJob({ nodeId: placeholder.id, t: i18n.t.bind(i18n), isMounted: () => true });

      const finished = useCanvasStore.getState().nodes.find((node) => node.id === placeholder.id)!.data as Model3dResultNodeData;
      expect(finished).toMatchObject({
        isGenerating: false,
        resultKind: 'parts',
        previewImageUrl: '/projects/p1/outputs/images/parts.png',
        parts: [
          { index: 0, path: '/projects/p1/outputs/models/part-1.glb' },
          { index: 1, path: '/projects/p1/outputs/models/part-2.glb' },
        ],
      });
      // Paste sanitisation: a duplicated in-progress placeholder loses its relay job.
      const duplicate = sanitizeDuplicatedModel3dNodeData(placeholder.data as Record<string, unknown>);
      expect(duplicate.relayJobId).toBeNull();
      expect(duplicate.isGenerating).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('creates the split node to the right of a ready result and connects it from the toolbar entry', () => {
    const source = readyResult('res-1');
    useCanvasStore.getState().setCanvasData([source], []);

    const splitNodeId = createModel3dSplitNodeForResult(source.id)!;
    const created = useCanvasStore.getState().nodes.find((node) => node.id === splitNodeId)!;
    expect(created.type).toBe(CANVAS_NODE_TYPES.model3dSplit);
    expect(created.position.x).toBeGreaterThan(source.position.x);
    const edge = useCanvasStore.getState().edges.find((item) => item.target === splitNodeId)!;
    expect(edge.source).toBe(source.id);
    expect(useCanvasStore.getState().selectedNodeId).toBe(splitNodeId);
    expect(resolveModel3dSplitSourceState(splitNodeId, useCanvasStore.getState().nodes, useCanvasStore.getState().edges).ready).toBe(true);

    expect(createModel3dSplitNodeForResult('missing-node')).toBeNull();
  });

  it('appears in the drag-out recommendation for 3D results but not for images', () => {
    const result = readyResult('res-1', { modelUrl: '/projects/p1/outputs/models/model.glb' });
    const image = makeNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/img.png' });
    expect(getBatchConnectMenuNodeTypes([result.id], [result])).toContain(CANVAS_NODE_TYPES.model3dSplit);
    expect(getBatchConnectMenuNodeTypes([image.id], [image])).not.toContain(CANVAS_NODE_TYPES.model3dSplit);
    expect(getBatchConnectMenuNodeTypes([image.id], [image])).toContain(CANVAS_NODE_TYPES.model3dGen);
  });

  it('undoes the toolbar split node and its edge in one history step', () => {
    const source = readyResult('res-1');
    useCanvasStore.getState().setCanvasData([source], []);
    const splitNodeId = createModel3dSplitNodeForResult(source.id)!;
    expect(useCanvasStore.getState().nodes).toHaveLength(2);
    expect(useCanvasStore.getState().edges).toHaveLength(1);

    expect(useCanvasStore.getState().undo()).toBe(true);
    expect(useCanvasStore.getState().nodes).toHaveLength(1);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
    expect(useCanvasStore.getState().nodes.find((node) => node.id === splitNodeId)).toBeUndefined();
  });

  it('does not create a placeholder when the source relay job changed while submitting', async () => {
    const source = readyResult('res-1');
    const split = splitNode('split-1');
    useCanvasStore.getState().setCanvasData([source, split], []);
    connect(source.id, split.id);

    let resolveSubmit: ((job: PublicRelayJob) => void) | null = null;
    tauriMocks.invoke.mockImplementationOnce(() => new Promise<PublicRelayJob>((resolve) => { resolveSubmit = resolve; }));
    const runPromise = runModel3dSplitNode(split.id, { t: i18n.t.bind(i18n) });
    await Promise.resolve();

    // The source is regenerated while the split request is in flight.
    useCanvasStore.getState().updateNodeData(source.id, { relayJobId: 'source-new' });
    resolveSubmit!(runningJob('relay-split-stale'));
    await expect(runPromise).rejects.toMatchObject({ code: 'SOURCE_NODE_REMOVED' });

    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(1);
    expect(useCanvasStore.getState().edges.filter((edge) => edge.source === split.id)).toHaveLength(0);
  });

  it('drops a retried split response when the result was reconnected to another split node', async () => {
    const source = readyResult('res-1');
    const split1 = splitNode('split-1');
    const split2 = makeNode(CANVAS_NODE_TYPES.model3dSplit, 'split-2', { x: 700, y: 300 }, { model: SPLIT_MODEL.public_model_id });
    const parts = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-parts', { x: 1000, y: 0 }, {
      resultKind: 'parts',
      generationError: 'upstream unavailable',
      generationErrorCode: 'upstream_unavailable',
      generationErrorRetryable: true,
    });
    useCanvasStore.getState().setCanvasData([source, split1, split2, parts], []);
    connect(source.id, split1.id);
    connect(source.id, split2.id);
    connect(split1.id, parts.id);

    let resolveSubmit: ((job: PublicRelayJob) => void) | null = null;
    tauriMocks.invoke.mockImplementationOnce(() => new Promise<PublicRelayJob>((resolve) => { resolveSubmit = resolve; }));
    const retryPromise = retryModel3dSplitResultNode(parts.id, { t: i18n.t.bind(i18n) });
    await Promise.resolve();

    // The user moves the result under the other split node while the request is in flight.
    const oldEdge = useCanvasStore.getState().edges.find((edge) => edge.target === parts.id)!;
    useCanvasStore.getState().deleteEdge(oldEdge.id);
    connect(split2.id, parts.id);
    resolveSubmit!(runningJob('relay-split-rewired'));
    await expect(retryPromise).rejects.toMatchObject({ code: 'RESULT_DETACHED' });

    const data = useCanvasStore.getState().nodes.find((node) => node.id === parts.id)!.data as Model3dResultNodeData;
    expect(data.relayJobId).not.toBe('relay-split-rewired');
    expect(data.isGenerating).toBe(false);
    expect(data.generationErrorCode).toBe('upstream_unavailable');
  });
});
