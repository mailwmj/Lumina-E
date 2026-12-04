import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRecord } from '@/commands/projectState';
import type { PublicModel } from '@/commands/managed';
import {
  CANVAS_NODE_TYPES,
  type CanvasEdge,
  type CanvasEdgeData,
  type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import {
  canvasNodeDefinitions,
  getAgentCreatableNodeTypes,
  getConnectMenuNodeTypes,
  getMenuNodeDefinitions,
  getNodeTargetDataTypes,
} from '@/features/canvas/domain/nodeRegistry';
import {
  getBatchConnectMenuNodeTypes,
  isCanvasConnectionValid,
} from '@/features/canvas/application/canvasConnection';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { remapCanvasDuplicationEdges, sortCanvasEdgesForDuplication } from '@/features/canvas/application/canvasDuplication';
import {
  connectImageToModel3dView,
  createUploadNodeForModel3dView,
  disconnectModel3dViewSlot,
  listCanvasImagePickerCandidates,
  MODEL3D_VIEW_ORDER,
  resolveModel3dViewsState,
  rewireModel3dViewEdges,
  swapModel3dViewSlots,
} from '@/features/canvas/application/model3dViewBinding';
import {
  listManagedImageMattingModels,
  listManagedModel3dModels,
  listManagedModel3dSplitModels,
  resolveManagedModel3dModel,
} from '@/features/managed/managedModelMapping';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';

const projectCommands = vi.hoisted(() => ({
  upsertProjectRecord: vi.fn(),
  updateProjectViewportRecord: vi.fn(),
  deleteProjectRecord: vi.fn(),
  getProjectRecord: vi.fn(),
  createProjectDirs: vi.fn(),
  listProjectSummaries: vi.fn(),
  renameProjectRecord: vi.fn(),
}));

vi.mock('@/commands/projectState', () => projectCommands);

const records = new Map<string, ProjectRecord>();

function createNode(type: CanvasNode['type'], id: string, position = { x: 0, y: 0 }, data = {}): CanvasNode {
  return {
    ...canvasNodeFactory.createNode(type, position, data),
    id,
  };
}

describe('model3d registry, connectivity, and managed catalog mapping', () => {
  it('registers model3dGen, model3dResult, and model3dSplit with agent.creatable=false and proper menus', () => {
    const menuTypes = getMenuNodeDefinitions().map((def) => def.type);
    expect(menuTypes).toContain(CANVAS_NODE_TYPES.model3dGen);
    expect(menuTypes).toContain(CANVAS_NODE_TYPES.model3dSplit);
    expect(menuTypes).not.toContain(CANVAS_NODE_TYPES.model3dResult);

    const fromSource = getConnectMenuNodeTypes('source');
    const imageRecommended = fromSource.filter((type) => getNodeTargetDataTypes(type).includes('image'));
    const model3dRecommended = fromSource.filter((type) => getNodeTargetDataTypes(type).includes('model3d'));
    expect(imageRecommended).toContain(CANVAS_NODE_TYPES.model3dGen);
    expect(model3dRecommended).toContain(CANVAS_NODE_TYPES.model3dSplit);

    // Drag-out recommendations: an image source offers 3D model, a 3D result source offers split.
    const img = createNode(CANVAS_NODE_TYPES.upload, 'menu-img', { x: 0, y: 0 }, { imageUrl: '/p.png' });
    const res = createNode(CANVAS_NODE_TYPES.model3dResult, 'menu-res');
    expect(getBatchConnectMenuNodeTypes([img.id], [img])).toContain(CANVAS_NODE_TYPES.model3dGen);
    expect(getBatchConnectMenuNodeTypes([img.id], [img])).not.toContain(CANVAS_NODE_TYPES.model3dSplit);
    expect(getBatchConnectMenuNodeTypes([res.id], [res])).toContain(CANVAS_NODE_TYPES.model3dSplit);

    const agentCreatable = getAgentCreatableNodeTypes();
    for (const type of [
      CANVAS_NODE_TYPES.model3dGen,
      CANVAS_NODE_TYPES.model3dResult,
      CANVAS_NODE_TYPES.model3dSplit,
    ]) {
      expect(canvasNodeDefinitions[type].agent.creatable).toBe(false);
      expect(agentCreatable).not.toContain(type);
    }

    expect(canvasNodeDefinitions[CANVAS_NODE_TYPES.model3dResult].capabilities.toolbar).toBe(true);
    expect(canvasNodeDefinitions[CANVAS_NODE_TYPES.model3dGen].connectivity.targetInputLimits).toEqual({ image: 8 });
    expect(canvasNodeDefinitions[CANVAS_NODE_TYPES.model3dSplit].connectivity.targetInputLimits).toEqual({ model3d: 1 });
  });

  it('creates model3dGen with an unset face count so the catalog default stays authoritative', () => {
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'studio-3d-defaults',
      display_name: 'Studio 3D Defaults',
      capability: 'model3d',
      sort_order: 1,
      options: {
        inputs: ['text', 'image', 'multiview'],
        generate_types: ['textured', 'geometry'],
        face_count: { min: 1000, max: 2000000, default: 25000 },
        styles: [],
        tex_resolutions: ['2k', '4k'],
        tex_formats: ['png'],
        model_formats: ['glb'],
        max_outputs: 1,
      },
    }]);
    try {
      const nodeId = useCanvasStore.getState().addNode(CANVAS_NODE_TYPES.model3dGen, { x: 0, y: 0 });
      const data = useCanvasStore.getState().nodes.find((node) => node.id === nodeId)!.data as { model: string; params: { faceCount: number | null } };
      expect(data.model).toBe('studio-3d-defaults');
      expect(data.params.faceCount).toBeNull();
    } finally {
      useManagedCatalogStore.getState().clear();
    }
  });

  it('enforces single model3d input limit on model3dSplit and rejects image inputs', () => {
    const img = createNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 0, y: 0 }, { imageUrl: '/img.png' });
    const res1 = createNode(CANVAS_NODE_TYPES.model3dResult, 'res-1');
    const res2 = createNode(CANVAS_NODE_TYPES.model3dResult, 'res-2');
    const split = createNode(CANVAS_NODE_TYPES.model3dSplit, 'split-1');
    const nodes = [img, res1, res2, split];

    expect(isCanvasConnectionValid({ source: img.id, target: split.id }, nodes, [])).toBe(false);
    expect(isCanvasConnectionValid({ source: res1.id, target: split.id }, nodes, [])).toBe(true);

    const existingEdge: CanvasEdge = {
      id: 'e-res1-split',
      source: res1.id,
      target: split.id,
      sourceHandle: 'source',
      targetHandle: 'target',
      data: { valueType: 'model3d', inputOrder: 0 },
    };
    expect(isCanvasConnectionValid({ source: res2.id, target: split.id }, nodes, [existingEdge])).toBe(false);
  });

  it('maps model3d, model3d_split, and image_matting capabilities without inventing absent 3D options', () => {
    const models: PublicModel[] = [
      {
        public_model_id: 'studio-3d-full',
        display_name: 'Studio 3D Full',
        capability: 'model3d',
        sort_order: 2,
        options: {
          inputs: ['text', 'image', 'multiview'],
          generate_types: ['textured', 'geometry'],
          face_count: { min: 1000, max: 2000000, default: 500000 },
          styles: ['cartoon', 'cyberpunk'],
          tex_resolutions: ['2k', '4k', '8k'],
          tex_formats: ['png', 'jpeg', 'webp'],
          model_formats: ['glb', 'fbx', 'obj', 'stl', 'usdz'],
          max_outputs: 3,
        },
      },
      {
        public_model_id: 'studio-3d-minimal',
        display_name: 'Studio 3D Minimal',
        capability: 'model3d',
        sort_order: 1,
        options: {
          inputs: ['image'],
          generate_types: ['textured'],
          face_count: { min: 10000, max: 100000, default: 50000 },
          styles: [],
          tex_resolutions: [],
          tex_formats: [],
          model_formats: ['glb'],
          max_outputs: 1,
        },
      },
      {
        public_model_id: 'studio-3d-split',
        display_name: 'Studio 3D Split',
        capability: 'model3d_split',
        sort_order: 3,
        options: {},
      },
      {
        public_model_id: 'studio-matting',
        display_name: 'Studio Matting',
        capability: 'image_matting',
        sort_order: 4,
        options: {},
      },
    ];

    const m3d = listManagedModel3dModels(models);
    expect(m3d.map((m) => m.id)).toEqual(['studio-3d-full', 'studio-3d-minimal']);
    expect(resolveManagedModel3dModel(models, 'studio-3d-minimal')?.options.face_count).toEqual({
      min: 10000,
      max: 100000,
      default: 50000,
    });
    expect(listManagedModel3dSplitModels(models).map((m) => m.id)).toEqual(['studio-3d-split']);
    expect(listManagedImageMattingModels(models).map((m) => m.id)).toEqual(['studio-matting']);
  });
});

describe('model3d view binding and persistence round-trip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    records.clear();
    useCanvasStore.getState().setCanvasData([], []);
  });

  afterEach(() => {
    useCanvasStore.getState().setCanvasData([], []);
  });

  it('assigns connected images to the first free view (front first) and rejects the 9th image', () => {
    const imgs = Array.from({ length: 9 }, (_, i) =>
      createNode(CANVAS_NODE_TYPES.upload, `img-${i}`, { x: 0, y: i * 100 }, { imageUrl: `/img-${i}.png` })
    );
    const gen = createNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 });
    useCanvasStore.getState().setCanvasData([...imgs, gen], []);

    for (let i = 0; i < 8; i += 1) {
      useCanvasStore.getState().onConnect({
        source: imgs[i].id,
        target: gen.id,
        sourceHandle: 'source',
        targetHandle: 'target',
      });
    }

    const edgesAfter8 = useCanvasStore.getState().edges;
    expect(edgesAfter8).toHaveLength(8);
    expect(edgesAfter8.map((e) => e.data?.view3d)).toEqual([...MODEL3D_VIEW_ORDER]);

    // 9th image connection must be rejected
    expect(
      isCanvasConnectionValid(
        { source: imgs[8].id, target: gen.id, sourceHandle: 'source', targetHandle: 'target' },
        useCanvasStore.getState().nodes,
        edgesAfter8
      )
    ).toBe(false);

    useCanvasStore.getState().onConnect({
      source: imgs[8].id,
      target: gen.id,
      sourceHandle: 'source',
      targetHandle: 'target',
    });
    expect(useCanvasStore.getState().edges).toHaveLength(8);
  });

  it('swaps two view slots atomically in one undo step and clears a slot on disconnect', () => {
    const imgA = createNode(CANVAS_NODE_TYPES.upload, 'img-a', { x: 0, y: 0 }, { imageUrl: '/a.png' });
    const imgB = createNode(CANVAS_NODE_TYPES.upload, 'img-b', { x: 0, y: 200 }, { imageUrl: '/b.png' });
    const gen = createNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 });
    useCanvasStore.getState().setCanvasData([imgA, imgB, gen], []);

    connectImageToModel3dView(imgA.id, gen.id, 'front');
    connectImageToModel3dView(imgB.id, gen.id, 'back');
    const historyBeforeSwap = useCanvasStore.getState().history.past.length;

    expect(swapModel3dViewSlots(gen.id, 'front', 'back')).toBe(true);
    expect(useCanvasStore.getState().history.past.length).toBe(historyBeforeSwap + 1);

    let state = resolveModel3dViewsState(gen.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges);
    expect(state.bindings.front?.sourceNodeId).toBe(imgB.id);
    expect(state.bindings.back?.sourceNodeId).toBe(imgA.id);

    // One undo step restores both view3d bindings
    expect(useCanvasStore.getState().undo()).toBe(true);
    state = resolveModel3dViewsState(gen.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges);
    expect(state.bindings.front?.sourceNodeId).toBe(imgA.id);
    expect(state.bindings.back?.sourceNodeId).toBe(imgB.id);

    // Disconnect clears only that slot
    expect(disconnectModel3dViewSlot(gen.id, 'back')).toBe(true);
    state = resolveModel3dViewsState(gen.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges);
    expect(state.bindings.front?.sourceNodeId).toBe(imgA.id);
    expect(state.bindings.back).toBeUndefined();
  });

  it('keeps swapped view3d bindings when a gen node is pasted with its image inputs', () => {
    const imgA = createNode(CANVAS_NODE_TYPES.upload, 'img-a', { x: 0, y: 0 }, { imageUrl: '/a.png' });
    const imgB = createNode(CANVAS_NODE_TYPES.upload, 'img-b', { x: 0, y: 200 }, { imageUrl: '/b.png' });
    const gen = createNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 });
    useCanvasStore.getState().setCanvasData([imgA, imgB, gen], []);
    connectImageToModel3dView(imgA.id, gen.id, 'front');
    connectImageToModel3dView(imgB.id, gen.id, 'left');
    swapModel3dViewSlots(gen.id, 'front', 'left');

    const sourceEdges = sortCanvasEdgesForDuplication(
      useCanvasStore.getState().edges.filter((edge) => edge.target === gen.id)
    );
    const remapped = remapCanvasDuplicationEdges(sourceEdges, new Map([
      [imgA.id, 'img-a-copy'],
      [imgB.id, 'img-b-copy'],
      [gen.id, 'gen-copy'],
    ]));
    expect(remapped).toHaveLength(2);

    const imgACopy = createNode(CANVAS_NODE_TYPES.upload, 'img-a-copy', { x: 0, y: 400 }, { imageUrl: '/a.png' });
    const imgBCopy = createNode(CANVAS_NODE_TYPES.upload, 'img-b-copy', { x: 0, y: 600 }, { imageUrl: '/b.png' });
    const genCopy = createNode(CANVAS_NODE_TYPES.model3dGen, 'gen-copy', { x: 500, y: 400 });
    useCanvasStore.getState().setCanvasData(
      [...useCanvasStore.getState().nodes, imgACopy, imgBCopy, genCopy],
      useCanvasStore.getState().edges
    );

    // Paste re-adds the duplicated edges, carrying the original view3d binding.
    for (const edge of remapped) {
      const edgeData = (edge as { data?: Partial<CanvasEdgeData> }).data;
      useCanvasStore.getState().addEdge(edge.source, edge.target, {
        sourceHandle: edge.sourceHandle ?? 'source',
        targetHandle: edge.targetHandle ?? 'target',
        data: edgeData,
      });
    }

    const pasted = resolveModel3dViewsState(genCopy.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges);
    expect(pasted.bindings.front?.sourceNodeId).toBe('img-b-copy');
    expect(pasted.bindings.left?.sourceNodeId).toBe('img-a-copy');
  });

  it('creates an upload node to the left of model3dGen and binds it to the requested view without storing image data on gen node', () => {
    const gen = createNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 600, y: 120 });
    useCanvasStore.getState().setCanvasData([gen], []);

    const created = createUploadNodeForModel3dView(gen.id, 'left', {
      imageUrl: '/projects/p1/uploads/left.png',
      previewImageUrl: '/projects/p1/uploads/left-preview.png',
      referenceImageUrl: '/projects/p1/uploads/left.png',
      aspectRatio: '1:1',
      sourceFileName: 'left.png',
    });

    expect(created).not.toBeNull();
    const uploadNode = useCanvasStore.getState().nodes.find((n) => n.id === created!.nodeId)!;
    expect(uploadNode.type).toBe(CANVAS_NODE_TYPES.upload);
    expect(uploadNode.position.x).toBeLessThan(gen.position.x);

    const edge = useCanvasStore.getState().edges.find((e) => e.id === created!.edgeId)!;
    expect(edge.source).toBe(uploadNode.id);
    expect(edge.target).toBe(gen.id);
    expect(edge.data?.view3d).toBe('left');

    const latestGen = useCanvasStore.getState().nodes.find((n) => n.id === gen.id)!;
    expect(JSON.stringify(latestGen.data)).not.toContain('left.png');
    expect('imageUrl' in latestGen.data).toBe(false);
    expect('views' in latestGen.data).toBe(false);
  });

  it('lists canvas image picker candidates and supports batch rewiring in a single history step', () => {
    const img1 = createNode(CANVAS_NODE_TYPES.upload, 'img-1', { x: 0, y: 0 }, { imageUrl: '/1.png', displayName: 'Front' });
    const img2 = createNode(CANVAS_NODE_TYPES.exportImage, 'img-2', { x: 0, y: 200 }, { imageUrl: '/2.png', displayName: 'Cutout' });
    const pendingImg = createNode(CANVAS_NODE_TYPES.exportImage, 'img-pending', { x: 0, y: 400 }, { imageUrl: null, isGenerating: true });
    const gen = createNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 });
    useCanvasStore.getState().setCanvasData([img1, img2, pendingImg, gen], []);

    const candidates = listCanvasImagePickerCandidates(gen.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges);
    expect(candidates.map((c) => c.nodeId)).toEqual(['img-1', 'img-2']);

    connectImageToModel3dView(img1.id, gen.id, 'front');
    const historyBefore = useCanvasStore.getState().history.past.length;
    expect(rewireModel3dViewEdges(gen.id, [{ view: 'front', newSourceNodeId: img2.id }])).toBe(true);
    expect(useCanvasStore.getState().history.past.length).toBe(historyBefore + 1);
    expect(resolveModel3dViewsState(gen.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges).bindings.front?.sourceNodeId).toBe(img2.id);

    useCanvasStore.getState().undo();
    expect(resolveModel3dViewsState(gen.id, useCanvasStore.getState().nodes, useCanvasStore.getState().edges).bindings.front?.sourceNodeId).toBe(img1.id);
  });

  it('preserves edge.data.view3d across toProjectRecord -> fromProjectRecord -> setCanvasData round-trip', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('requestIdleCallback', (cb: () => void) => setTimeout(cb, 0));
      projectCommands.upsertProjectRecord.mockImplementation(async (record: ProjectRecord) => {
        records.set(record.id, record);
      });
      projectCommands.getProjectRecord.mockImplementation(async (id: string) => records.get(id) ?? null);
      projectCommands.createProjectDirs.mockResolvedValue(undefined);

      const { useProjectStore, flushAllPendingPersists } = await import('@/stores/projectStore');
      const projectId = useProjectStore.getState().createProject('3D Project');
      await vi.advanceTimersByTimeAsync(0);

      const backImg = createNode(CANVAS_NODE_TYPES.upload, 'img-back', { x: 0, y: 0 }, { imageUrl: '/back.png' });
      const leftImg = createNode(CANVAS_NODE_TYPES.upload, 'img-left', { x: 0, y: 200 }, { imageUrl: '/left.png' });
      const gen = createNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 });
      useCanvasStore.getState().setCanvasData([backImg, leftImg, gen], []);
      connectImageToModel3dView(backImg.id, gen.id, 'back');
      connectImageToModel3dView(leftImg.id, gen.id, 'left');

      const snapshot = useCanvasStore.getState();
      useProjectStore.getState().saveCurrentProject(snapshot.nodes, snapshot.edges, undefined, snapshot.history);
      await flushAllPendingPersists();

      useCanvasStore.getState().setCanvasData([], []);
      useProjectStore.getState().openProject(projectId);
      await vi.advanceTimersByTimeAsync(0);

      const restored = useProjectStore.getState().currentProject!;
      useCanvasStore.getState().setCanvasData(restored.nodes, restored.edges, restored.history);

      const restoredEdges = useCanvasStore.getState().edges;
      expect(restoredEdges.find((e) => e.source === backImg.id)?.data?.view3d).toBe('back');
      expect(restoredEdges.find((e) => e.source === leftImg.id)?.data?.view3d).toBe('left');
      const views = resolveModel3dViewsState(gen.id, useCanvasStore.getState().nodes, restoredEdges);
      expect(views.frontMissingError).toBe(true);
      expect(views.bindings.back?.sourceNodeId).toBe(backImg.id);
      expect(views.bindings.left?.sourceNodeId).toBe(leftImg.id);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
