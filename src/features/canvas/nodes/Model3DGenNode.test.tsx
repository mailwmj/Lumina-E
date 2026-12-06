// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicModel } from '@/commands/managed';
import type { PublicRelayJob, SubmitModel3dJobRequest } from '@/commands/relay';
import i18n from '@/i18n';
import {
  CANVAS_NODE_TYPES,
  DEFAULT_MODEL3D_PARAMS,
  type CanvasNode,
  type Model3dGenNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { connectImageToModel3dView } from '@/features/canvas/application/model3dViewBinding';
import { extractModel3dOptions } from '@/features/managed/managedModelMapping';
import { Model3DGenNode } from './Model3DGenNode';
import { useCanvasStore } from '@/stores/canvasStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useImageMattingStore } from '@/features/canvas/application/imageMattingRun';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  prepareNodeImageFromFile: vi.fn(),
  updateInternals: vi.fn(),
  setCenter: vi.fn().mockResolvedValue(true),
  resolveImageTransparency: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  Handle: () => null,
  useReactFlow: () => ({
    getInternalNode: () => undefined,
    getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    getZoom: () => 1,
    setCenter: mocks.setCenter,
    screenToFlowPosition: (p: { x: number; y: number }) => p,
  }),
  useUpdateNodeInternals: () => mocks.updateInternals,
}));

vi.mock('../ui/CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('@/features/canvas/application/imageMattingRun', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/canvas/application/imageMattingRun')>(),
  resolveImageTransparency: mocks.resolveImageTransparency,
}));

vi.mock('@/features/canvas/application/imageData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/canvas/application/imageData')>();
  return {
    ...actual,
    prepareNodeImageFromFile: mocks.prepareNodeImageFromFile,
  };
});

const FULL_MODEL: PublicModel = {
  public_model_id: 'studio-3d-pro',
  display_name: 'Studio 3D Pro',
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

const EMPTY_OPTIONS_MODEL: PublicModel = {
  public_model_id: 'studio-3d-empty',
  display_name: 'Studio 3D Empty',
  capability: 'model3d',
  sort_order: 1,
  options: {},
};

const LATE_CATALOG_MODEL: PublicModel = {
  public_model_id: 'studio-3d-late',
  display_name: 'Studio 3D Late',
  capability: 'model3d',
  sort_order: 1,
  options: {
    inputs: ['text', 'image'],
    generate_types: ['textured'],
    face_count: { min: 1000, max: 2000000, default: 25000 },
    styles: [],
    tex_resolutions: ['2k', '4k'],
    tex_formats: ['png'],
    model_formats: ['glb'],
    max_outputs: 1,
  },
};

// Partial catalog payload: only the 3D fields a model may expose are present.
const COUNT_ONLY_MODEL = {
  public_model_id: 'studio-3d-count',
  display_name: 'Studio 3D Count',
  capability: 'model3d',
  sort_order: 1,
  options: { max_outputs: 2 },
} as PublicModel;

function makeNode(type: CanvasNode['type'], id: string, position = { x: 0, y: 0 }, data = {}): CanvasNode {
  return {
    ...canvasNodeFactory.createNode(type, position, data),
    id,
  };
}

describe('Model3DGenNode', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    await i18n.changeLanguage('zh');
    useManagedCatalogStore.getState().setModels([FULL_MODEL]);
    useCanvasStore.getState().setCanvasData([], []);
    mocks.invoke.mockImplementation((cmd: string) => (cmd === 'read_image_dimensions'
      ? Promise.resolve({ width: 1024, height: 1024 })
      : Promise.reject(new Error(`unexpected invoke ${cmd}`))));
    mocks.resolveImageTransparency.mockResolvedValue(null);
    mocks.prepareNodeImageFromFile.mockResolvedValue({
      imageUrl: '/projects/p1/uploads/uploaded.png',
      previewImageUrl: '/projects/p1/uploads/uploaded-preview.png',
      referenceImageUrl: '/projects/p1/uploads/uploaded.png',
      aspectRatio: '1:1',
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    useImageMattingStore.setState({ nodes: {}, runningModel3dIds: {} });
    vi.unstubAllGlobals();
  });

  async function renderGenNode(genId: string) {
    function Harness() {
      const node = useCanvasStore((s) => s.nodes.find((n) => n.id === genId)!);
      return (
        <Model3DGenNode
          {...({ id: genId, data: node.data as Model3dGenNodeData, selected: true } as Parameters<typeof Model3DGenNode>[0])}
        />
      );
    }
    await act(async () => root.render(<Harness />));
  }

  it('derives text, single-image, and multiview modes with style only in text and AO only in multiview', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 0 }, { imageUrl: '/f.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-b', { x: 0, y: 200 }, { imageUrl: '/b.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, {
      model: 'studio-3d-pro',
      prompt: 'robot',
    });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, gen], []);
    await renderGenNode(gen.id);

    // State 1: no images -> text-to-3D (prompt + style visible, AO absent)
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.style.label')}"]`)).not.toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.aoStrength')}"]`)).toBeNull();

    // State 2: front only -> single image (prompt + style absent, AO absent)
    await act(async () => { connectImageToModel3dView(imgFront.id, gen.id, 'front'); });
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.style.label')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.aoStrength')}"]`)).toBeNull();

    // State 3: front + back -> multiview (prompt + style absent, AO visible)
    await act(async () => { connectImageToModel3dView(imgBack.id, gen.id, 'back'); });
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.style.label')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.aoStrength')}"]`)).not.toBeNull();
  });

  it('enforces text rules: image+upstream text blocks generate, hidden local prompt still generates without prompt and restores after disconnect', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 0 }, { imageUrl: '/f.png' });
    const textNode = makeNode(CANVAS_NODE_TYPES.textGeneration, 'txt-1', { x: 0, y: 200 }, { inputText: 'upstream text' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, {
      model: 'studio-3d-pro',
      prompt: 'my local prompt',
    });
    useCanvasStore.getState().setCanvasData([imgFront, textNode, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    useCanvasStore.getState().onConnect({ source: textNode.id, target: gen.id, sourceHandle: 'source', targetHandle: 'target' });

    await renderGenNode(gen.id);

    const genBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(i18n.t('model3d.error.textAndImageConflict'));
    expect(genBtn().disabled).toBe(true);

    // Disconnect upstream text -> hidden local prompt remains, Generate enabled and sends no prompt
    const textEdgeId = useCanvasStore.getState().edges.find((e) => e.source === textNode.id)!.id;
    await act(async () => { useCanvasStore.getState().deleteEdge(textEdgeId); });
    expect(genBtn().disabled).toBe(false);

    mocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-no-prompt',
      task: 'model3d_generate',
      status: 'running',
      error: null,
      recovery: null,
      result: null,
    } satisfies PublicRelayJob);

    await act(async () => { genBtn().click(); });
    const [, callArgs] = mocks.invoke.mock.calls[0] as [string, { req: SubmitModel3dJobRequest }];
    expect(callArgs.req.prompt).toBeUndefined();

    // Disconnect front image -> local prompt reappears intact
    const imgEdgeId = useCanvasStore.getState().edges.find((e) => e.source === imgFront.id)!.id;
    await act(async () => { useCanvasStore.getState().deleteEdge(imgEdgeId); });
    expect(container.querySelector('textarea')?.value).toBe('my local prompt');
  });

  it('hides all texture parameters in geometry mode, drives options strictly from catalog, and marks all interactive controls with nodrag nowheel', async () => {
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 0 }, { imageUrl: '/f.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-b', { x: 0, y: 200 }, { imageUrl: '/b.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, {
      model: 'studio-3d-pro',
      params: { ...DEFAULT_MODEL3D_PARAMS, generateType: 'textured' },
    });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');
    await renderGenNode(gen.id);

    // Check nodrag nowheel on every slider, input, switch
    for (const el of Array.from(container.querySelectorAll('input, textarea, [role="switch"]'))) {
      expect(el.closest('.nodrag')).not.toBeNull();
      expect(el.closest('.nowheel')).not.toBeNull();
    }

    // Switch to geometry (白模) -> texture controls removed from DOM
    const geometryRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((b) => b.textContent === i18n.t('model3d.params.generateTypeGeometry'))!;
    await act(async () => { geometryRadio.click(); });

    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.pbr')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.texResolution')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.seamless')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.keepLighting')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.aoStrength')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.texFormat')}"]`)).toBeNull();

    // Partial catalog options -> absent controls not rendered, range matches catalog
    await act(async () => {
      useManagedCatalogStore.getState().setModels([{
        public_model_id: 'studio-3d-partial',
        display_name: 'Studio 3D Partial',
        capability: 'model3d',
        sort_order: 1,
        options: {
          inputs: ['text'],
          generate_types: ['textured'],
          face_count: { min: 5000, max: 100000, default: 25000 },
          styles: [],
          tex_resolutions: [],
          tex_formats: [],
          model_formats: ['glb', 'fbx'],
          max_outputs: 0,
        },
      }]);
      useCanvasStore.getState().setCanvasData([
        makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-partial' }),
      ], []);
    });

    const slider = container.querySelector<HTMLInputElement>(`input[type="range"][aria-label="${i18n.t('model3d.params.faceCount')}"]`)!;
    expect(slider.min).toBe('5000');
    expect(slider.max).toBe('100000');
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.style.label')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.texResolution')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.texFormat')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.outputCountLabel')}"]`)).toBeNull();
  });

  it('supports pick-from-canvas thumbnail grid, local upload, and renders clean zh/en text without raw keys', async () => {
    const imgCanvas = makeNode(CANVAS_NODE_TYPES.upload, 'img-c1', { x: 0, y: 0 }, { imageUrl: '/c1.png', displayName: 'Hero Front' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro' });
    useCanvasStore.getState().setCanvasData([imgCanvas, gen], []);
    await renderGenNode(gen.id);

    // Click empty front slot -> pick from canvas -> click thumbnail
    const frontSlot = container.querySelector<HTMLButtonElement>('[data-slot="front"]')!;
    await act(async () => { frontSlot.click(); });
    const pickBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('model3d.views.pickFromCanvas')))!;
    await act(async () => { pickBtn.click(); });
    const thumbBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('Hero Front'))!;
    expect(thumbBtn.querySelector('img')).not.toBeNull();
    await act(async () => { thumbBtn.click(); });

    expect(useCanvasStore.getState().edges.find((e) => e.source === imgCanvas.id && e.target === gen.id)?.data?.view3d).toBe('front');

    // Check en renders with zero raw model3d.* keys
    await act(async () => { await i18n.changeLanguage('en'); });
    expect(container.textContent).not.toMatch(/model3d\./);
    await act(async () => { await i18n.changeLanguage('zh'); });
    expect(container.textContent).not.toMatch(/model3d\./);

    // Local upload via UI creates upload node to the left and connects to the chosen view without storing image on gen node
    const backSlot = container.querySelector<HTMLButtonElement>('[data-slot="back"]')!;
    await act(async () => { backSlot.click(); });
    const uploadBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('model3d.views.localUpload')))!;
    await act(async () => { uploadBtn.click(); });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['png-bytes'], 'back-view.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    await act(async () => { fileInput.dispatchEvent(new Event('change', { bubbles: true })); });

    const { nodes, edges } = useCanvasStore.getState();
    const backEdge = edges.find((e) => e.target === gen.id && e.data?.view3d === 'back')!;
    expect(backEdge).toBeDefined();
    const createdUpload = nodes.find((n) => n.id === backEdge.source)!;
    expect(createdUpload.type).toBe(CANVAS_NODE_TYPES.upload);
    expect(createdUpload.position.x).toBeLessThan(gen.position.x);
    expect(JSON.stringify(nodes.find((n) => n.id === gen.id)!.data)).not.toContain('uploaded.png');
  });

  it('marks opaque views, keeps transparent views on a checkerboard, and asks once before generating', async () => {
    mocks.resolveImageTransparency.mockImplementation(async (source: string) => source !== '/front.png');
    useManagedCatalogStore.getState().setModels([
      FULL_MODEL,
      { public_model_id: 'matting-1', display_name: 'Matting', capability: 'image_matting', sort_order: 2, options: {} },
    ]);
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 0 }, { imageUrl: '/front.png' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-b', { x: 0, y: 200 }, { imageUrl: '/back.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');
    await renderGenNode(gen.id);
    await act(async () => { await Promise.resolve(); });

    expect(container.querySelector('[data-bg-warning="front"]')).not.toBeNull();
    expect(container.querySelector('[data-bg-warning="back"]')).toBeNull();
    expect(container.querySelector('[data-slot="back"] .checkerboard-surface')).not.toBeNull();
    expect(container.querySelector('[data-slot="front"] .checkerboard-surface')).toBeNull();

    // Any generate attempt first asks once whether to keep the opaque background.
    const genBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;
    await act(async () => { genBtn().click(); });
    expect(document.body.textContent).toContain(i18n.t('model3d.matting.confirmTitle'));
    expect(mocks.invoke).not.toHaveBeenCalledWith('submit_model3d_job', expect.anything());

    mocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-confirm',
      task: 'model3d_generate',
      status: 'running',
      error: null,
      recovery: null,
      result: null,
    } satisfies PublicRelayJob);
    const generateAnyway = Array.from(document.body.querySelectorAll('button'))
      .find((b) => b.textContent === i18n.t('model3d.matting.confirmGenerate'))!;
    await act(async () => { generateAnyway.click(); });
    expect(mocks.invoke).toHaveBeenCalledWith('submit_model3d_job', expect.anything());
    expect(useCanvasStore.getState().nodes.some((n) => n.type === CANVAS_NODE_TYPES.model3dResult)).toBe(true);
  });

  it('hides background removal entry points, warning dots, and the confirmation when no matting model is configured', async () => {
    mocks.resolveImageTransparency.mockImplementation(async () => false);
    useManagedCatalogStore.getState().setModels([FULL_MODEL]);
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 0 }, { imageUrl: '/front.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro', prompt: 'robot' });
    useCanvasStore.getState().setCanvasData([imgFront, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    await renderGenNode(gen.id);
    await act(async () => { await Promise.resolve(); });

    // No alpha probing is even attempted without an entitlement.
    expect(mocks.resolveImageTransparency).not.toHaveBeenCalled();
    expect(container.querySelector('[data-bg-warning="front"]')).toBeNull();
    expect(container.querySelector('[data-slot="front"] .checkerboard-surface')).toBeNull();
    const stripButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes(i18n.t('model3d.views.removeBackground')));
    expect(stripButton).toBeUndefined();
    expect(container.querySelector('[data-slot="front"] button[aria-label="' + i18n.t('model3d.views.removeBackground') + '"]')).toBeNull();

    mocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-no-matting',
      task: 'model3d_generate',
      status: 'running',
      error: null,
      recovery: null,
      result: null,
    } satisfies PublicRelayJob);
    const genBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;
    await act(async () => { genBtn().click(); });

    // Generation is unaffected: no confirmation, straight submit.
    expect(document.body.textContent).not.toContain(i18n.t('model3d.matting.confirmTitle'));
    expect(mocks.invoke).toHaveBeenCalledWith('submit_model3d_job', expect.anything());
  });

  it('blocks generation while the alpha check is still running', async () => {
    let resolveTransparency: ((value: boolean | null) => void) | null = null;
    mocks.resolveImageTransparency.mockImplementation(() => new Promise<boolean | null>((resolve) => {
      resolveTransparency = resolve;
    }));
    useManagedCatalogStore.getState().setModels([
      FULL_MODEL,
      { public_model_id: 'matting-1', display_name: 'Matting', capability: 'image_matting', sort_order: 2, options: {} },
    ]);
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 0 }, { imageUrl: '/front.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro' });
    useCanvasStore.getState().setCanvasData([imgFront, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    await renderGenNode(gen.id);
    await act(async () => { await Promise.resolve(); });

    const genBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;
    expect(genBtn().disabled).toBe(true);
    await act(async () => { genBtn().click(); });
    expect(mocks.invoke).not.toHaveBeenCalledWith('submit_model3d_job', expect.anything());

    await act(async () => { resolveTransparency!(false); await Promise.resolve(); });
    expect(genBtn().disabled).toBe(false);
  });

  it('replaces opaque view images in place instead of submitting when the confirmation asks for it, clearing the warning dot without adding nodes or edges', async () => {
    mocks.resolveImageTransparency.mockImplementation(async (source: string) => source !== '/front.png');
    useManagedCatalogStore.getState().setModels([
      FULL_MODEL,
      { public_model_id: 'matting-1', display_name: 'Matting', capability: 'image_matting', sort_order: 2, options: {} },
    ]);
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 0 }, { imageUrl: '/front.png', aspectRatio: '1:1' });
    const imgBack = makeNode(CANVAS_NODE_TYPES.upload, 'img-b', { x: 0, y: 200 }, { imageUrl: '/back.png', aspectRatio: '1:1' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro' });
    useCanvasStore.getState().setCanvasData([imgFront, imgBack, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(imgBack.id, gen.id, 'back');
    const edgesBefore = structuredClone(useCanvasStore.getState().edges);
    await renderGenNode(gen.id);
    await act(async () => { await Promise.resolve(); });

    expect(container.querySelector('[data-bg-warning="front"]')).not.toBeNull();

    let releasePoll: (() => void) | null = null;
    const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'read_image_dimensions') return { width: 1024, height: 1024 };
      if (command === 'submit_image_matting_job') {
        return {
          job_id: 'relay-matting',
          task: 'image_matting',
          status: 'running',
          error: null,
          recovery: null,
          result: null,
        } satisfies PublicRelayJob;
      }
      if (command === 'get_relay_job') {
        await pollGate;
        return {
          job_id: 'relay-matting',
          task: 'image_matting',
          status: 'succeeded',
          error: null,
          recovery: null,
          result: { files: [{ role: 'image', format: 'png', index: null, path: '/projects/p1/outputs/images/matted.png' }] },
        } satisfies PublicRelayJob;
      }
      throw new Error(`unexpected invoke ${command}`);
    });

    const genBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;
    await act(async () => { genBtn().click(); });
    const removeFirst = Array.from(document.body.querySelectorAll('button'))
      .find((b) => b.textContent === i18n.t('model3d.matting.confirmRemoveBackground'))!;
    await act(async () => { removeFirst.click(); await Promise.resolve(); });

    // While running, the view strip button stays disabled and ignores a second click.
    const stripBtn = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes(i18n.t('nodeToolbar.removeBackgroundRunning')) || b.textContent?.includes(i18n.t('model3d.views.removeBackground')))!;
    expect(stripBtn).toBeTruthy();
    expect(stripBtn.disabled).toBe(true);
    await act(async () => { stripBtn.click(); await Promise.resolve(); });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'submit_image_matting_job')).toHaveLength(1);

    await act(async () => { releasePoll!(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(mocks.invoke).toHaveBeenCalledWith('submit_image_matting_job', expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith('submit_model3d_job', expect.anything());
    // No new node, no edge changes; only the opaque front node was replaced in place.
    expect(useCanvasStore.getState().nodes).toHaveLength(3);
    expect(useCanvasStore.getState().edges).toEqual(edgesBefore);
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'img-f')?.data.imageUrl)
      .toBe('/projects/p1/outputs/images/matted.png');
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'img-b')?.data.imageUrl)
      .toBe('/back.png');
    // Transparency warning dot disappears once the replaced image reports alpha.
    expect(container.querySelector('[data-bg-warning="front"]')).toBeNull();
    expect(container.querySelector('[data-slot="front"] .checkerboard-surface')).not.toBeNull();
  });

  it('hides background removal entry points and opaque confirmation for storyboardSplit-only views, and shows a strip notice when mixed views skip unsupported sources', async () => {
    mocks.resolveImageTransparency.mockImplementation(async (source: string) => source.includes('matted'));
    useManagedCatalogStore.getState().setModels([
      FULL_MODEL,
      { public_model_id: 'matting-1', display_name: 'Matting', capability: 'image_matting', sort_order: 2, options: {} },
    ]);

    // Case 1: only storyboardSplit bound to front -> no entry points, no warning dot, no opaque confirm.
    const sb = makeNode(CANVAS_NODE_TYPES.storyboardSplit, 'sb-1', { x: 0, y: 0 }, {
      gridRows: 1,
      gridCols: 1,
      frames: [{ id: 'f1', imageUrl: '/projects/p1/outputs/images/frame1.png', note: '', order: 0 }],
    });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro' });
    useCanvasStore.getState().setCanvasData([sb, gen], []);
    connectImageToModel3dView(sb.id, gen.id, 'front');
    await renderGenNode(gen.id);
    await act(async () => { await Promise.resolve(); });

    expect(container.querySelector('[data-bg-warning="front"]')).toBeNull();
    expect(container.querySelector(`[data-slot="front"] button[aria-label="${i18n.t('model3d.views.removeBackground')}"]`)).toBeNull();
    const stripBtnOnlySb = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes(i18n.t('model3d.views.removeBackground')));
    expect(stripBtnOnlySb).toBeUndefined();

    mocks.invoke.mockImplementationOnce(async (cmd: string) => (cmd === 'submit_model3d_job'
      ? ({ job_id: 'relay-sb-gen', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null } satisfies PublicRelayJob)
      : { width: 1024, height: 1024 }));
    const genBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;
    await act(async () => { genBtn().click(); });
    expect(document.body.textContent).not.toContain(i18n.t('model3d.matting.confirmTitle'));
    expect(mocks.invoke).toHaveBeenCalledWith('submit_model3d_job', expect.anything());

    // Case 2: mixed upload (front) + storyboardSplit (back) -> back has no entry/dot; batch shows visible notice.
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 200 }, { imageUrl: '/projects/p1/uploads/front.png', aspectRatio: '1:1' });
    useCanvasStore.getState().setCanvasData([imgFront, sb, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    connectImageToModel3dView(sb.id, gen.id, 'back');
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'read_image_dimensions') return { width: 1024, height: 1024 };
      if (command === 'submit_image_matting_job') {
        return { job_id: 'relay-mixed', task: 'image_matting', status: 'running', error: null, recovery: null, result: null } satisfies PublicRelayJob;
      }
      if (command === 'get_relay_job') {
        return {
          job_id: 'relay-mixed', task: 'image_matting', status: 'succeeded', error: null, recovery: null,
          result: { files: [{ role: 'image', format: 'png', index: null, path: '/projects/p1/outputs/images/matted.png' }] },
        } satisfies PublicRelayJob;
      }
      throw new Error(`unexpected invoke ${command}`);
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(container.querySelector('[data-bg-warning="front"]')).not.toBeNull();
    expect(container.querySelector('[data-bg-warning="back"]')).toBeNull();
    expect(container.querySelector(`[data-slot="front"] button[aria-label="${i18n.t('model3d.views.removeBackground')}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-slot="back"] button[aria-label="${i18n.t('model3d.views.removeBackground')}"]`)).toBeNull();

    const stripBtnMixed = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes(i18n.t('model3d.views.removeBackground')))!;
    expect(stripBtnMixed).toBeTruthy();
    await act(async () => { stripBtnMixed.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    expect(container.querySelector('[role="status"]')?.textContent)
      .toBe(i18n.t('model3d.matting.skippedUnsupportedViews', { count: 1 }));
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'img-f')?.data.imageUrl)
      .toBe('/projects/p1/outputs/images/matted.png');
  });

  it('renders no parameter controls when the catalog model exposes empty options', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-empty' });
    useManagedCatalogStore.getState().setModels([EMPTY_OPTIONS_MODEL]);
    useCanvasStore.getState().setCanvasData([gen], []);
    await renderGenNode(gen.id);

    expect(container.querySelector('input[type="range"]')).toBeNull();
    expect(container.querySelector('[role="switch"]')).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.faceCountInput')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.texFormat')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.modelFormat')}"]`)).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.generateType')}"]`)).toBeNull();
  });

  it('follows the catalog face_count default while the param is unset and stores the chosen value after an edit', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-late' });
    useManagedCatalogStore.getState().setModels([]);
    useCanvasStore.getState().setCanvasData([gen], []);
    await renderGenNode(gen.id);

    const readData = () => useCanvasStore.getState().nodes[0].data as Model3dGenNodeData;
    // Unset, not a hard-coded 500000 default.
    expect(readData().params.faceCount).toBeNull();

    await act(async () => {
      useManagedCatalogStore.getState().setModels([LATE_CATALOG_MODEL]);
    });
    await act(async () => { await Promise.resolve(); });

    expect(readData().model).toBe('studio-3d-late');
    expect(readData().params.faceCount).toBeNull();
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(slider.value).toBe('25000');
    expect(container.querySelector<HTMLInputElement>(`[aria-label="${i18n.t('model3d.params.faceCountInput')}"]`)!.value).toBe('25000');

    // Editing the slider stores an explicit value instead of following the catalog default.
    const rangeInput = container.querySelector<HTMLInputElement>('input[type="range"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(rangeInput, '32000');
      rangeInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(readData().params.faceCount).toBe(32000);
    expect(container.querySelector<HTMLInputElement>('input[type="range"]')!.value).toBe('32000');
  });

  it('does not persist the catalog default when the face count input is focused and blurred unchanged', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro' });
    useCanvasStore.getState().setCanvasData([gen], []);
    await renderGenNode(gen.id);

    const faceInput = container.querySelector<HTMLInputElement>(`[aria-label="${i18n.t('model3d.params.faceCountInput')}"]`)!;
    expect(faceInput.value).toBe('500000');
    expect((useCanvasStore.getState().nodes[0].data as Model3dGenNodeData).params.faceCount).toBeNull();

    await act(async () => { faceInput.focus(); });
    await act(async () => { faceInput.blur(); });

    expect((useCanvasStore.getState().nodes[0].data as Model3dGenNodeData).params.faceCount).toBeNull();
  });

  it('blocks generation while view image dimensions are still being read', async () => {
    const img = makeNode(CANVAS_NODE_TYPES.upload, 'img-pending', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/pending.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro' });
    useCanvasStore.getState().setCanvasData([img, gen], []);
    connectImageToModel3dView(img.id, gen.id, 'front');

    let resolveDimensions: ((value: { width: number; height: number }) => void) | null = null;
    mocks.invoke.mockImplementation((cmd: string) => (cmd === 'read_image_dimensions'
      ? new Promise((resolve) => { resolveDimensions = resolve; })
      : Promise.reject(new Error(`unexpected invoke ${cmd}`))));
    try {
      await renderGenNode(gen.id);
      const genBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;
      expect(genBtn().disabled).toBe(true);

      await act(async () => { genBtn().click(); });
      expect(mocks.invoke).not.toHaveBeenCalledWith('submit_model3d_job', expect.anything());

      await act(async () => {
        resolveDimensions!({ width: 1024, height: 1024 });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(genBtn().disabled).toBe(false);
    } finally {
      mocks.invoke.mockReset();
    }
  });

  it('marks a view cell invalid and blocks generation when the image is under 128px on its short edge', async () => {
    const imgSmall = makeNode(CANVAS_NODE_TYPES.upload, 'img-small', { x: 0, y: 0 }, { imageUrl: '/projects/p1/uploads/small.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-pro' });
    useCanvasStore.getState().setCanvasData([imgSmall, gen], []);
    connectImageToModel3dView(imgSmall.id, gen.id, 'front');

    mocks.invoke.mockImplementation((cmd: string) => (cmd === 'read_image_dimensions'
      ? Promise.resolve({ width: 100, height: 512 })
      : Promise.reject(new Error(`unexpected invoke ${cmd}`))));
    try {
      await renderGenNode(gen.id);
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await Promise.resolve(); });

      const slot = container.querySelector('[data-slot="front"]')!;
      expect(slot.getAttribute('aria-invalid')).toBe('true');
      expect(container.querySelector('[role="alert"]')?.textContent)
        .toContain(i18n.t('model3d.error.viewImageTooSmall'));
      const genBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;
      expect(genBtn.disabled).toBe(true);
    } finally {
      mocks.invoke.mockReset();
    }
  });

  it('uses the shared UiSelect control for the model and output-count chips', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, { model: 'studio-3d-empty' });
    useManagedCatalogStore.getState().setModels([COUNT_ONLY_MODEL]);
    useCanvasStore.getState().setCanvasData([gen], []);
    await renderGenNode(gen.id);

    const selects = Array.from(container.querySelectorAll('select'));
    const modelSelect = selects.find((select) => Array.from(select.options).some((option) => option.textContent === 'Studio 3D Count'));
    const countSelect = selects.find((select) => Array.from(select.options).some((option) => option.value === '2'));
    expect(modelSelect).toBeTruthy();
    expect(countSelect).toBeTruthy();
  });

  it('submits jpeg for JPEG tex_format via UI, creates placeholders by outputCount, shows inline error with 0 nodes on sync failure, and allows re-trigger within 1s', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 200, y: 100 }, {
      model: 'studio-3d-pro',
      prompt: 'ceramic robot',
      outputCount: 2,
    });
    useCanvasStore.getState().setCanvasData([gen], []);
    await renderGenNode(gen.id);

    // Select JPEG via tex_format UiSelect popup button
    const texFmtTrigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.params.texFormat')}"]`)!;
    await act(async () => { texFmtTrigger.click(); });
    const jpegOpt = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'JPEG')!;
    await act(async () => { jpegOpt.click(); });

    const genBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('canvas.generate')))!;

    // Sync failure -> 0 result nodes created, inline error shown on gen node
    mocks.invoke.mockRejectedValueOnce({ code: 'invalid_input', retryable: false });
    mocks.invoke.mockRejectedValueOnce({ code: 'invalid_input', retryable: false });
    await act(async () => { genBtn().click(); });
    expect(useCanvasStore.getState().nodes.filter((n) => n.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(i18n.t('managed.error.invalid_input'));

    // Submit succeeds -> 2 placeholders created, tex_format === 'jpeg', and button is immediately re-clickable (<1s)
    mocks.invoke
      .mockResolvedValueOnce({ job_id: 'relay-j1', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null })
      .mockResolvedValueOnce({ job_id: 'relay-j2', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null });

    const startedAt = Date.now();
    await act(async () => { genBtn().click(); });
    const [, firstReq] = mocks.invoke.mock.calls[2] as [string, { req: SubmitModel3dJobRequest }];
    expect(firstReq.req.params.tex_format).toBe('jpeg');
    expect(useCanvasStore.getState().nodes.filter((n) => n.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(2);
    expect(genBtn().disabled).toBe(false);

    mocks.invoke
      .mockResolvedValueOnce({ job_id: 'relay-j3', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null })
      .mockResolvedValueOnce({ job_id: 'relay-j4', task: 'model3d_generate', status: 'running', error: null, recovery: null, result: null });
    await act(async () => { genBtn().click(); });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(useCanvasStore.getState().nodes.filter((n) => n.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(4);
  });

  it('drops obj from the model format options in geometry mode and restores it for textured', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, {
      model: 'studio-3d-pro',
      params: { ...DEFAULT_MODEL3D_PARAMS, generateType: 'textured', modelFormat: 'obj' },
    });
    useCanvasStore.getState().setCanvasData([gen], []);
    await renderGenNode(gen.id);

    const modelFormatSelect = () => Array.from(container.querySelectorAll<HTMLSelectElement>('select'))
      .find((select) => Array.from(select.options).some((option) => ['glb', 'obj', 'fbx'].includes(option.value)))!;
    const optionValues = () => Array.from(modelFormatSelect().options).map((option) => option.value);
    expect(optionValues()).toContain('obj');
    expect(modelFormatSelect().value).toBe('obj');

    const geometryRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((button) => button.textContent === i18n.t('model3d.params.generateTypeGeometry'))!;
    await act(async () => { geometryRadio.click(); });

    expect(optionValues()).not.toContain('obj');
    expect(optionValues()).toContain('glb');
    const switched = useCanvasStore.getState().nodes[0].data as Model3dGenNodeData;
    expect(switched.params.generateType).toBe('geometry');
    expect(switched.params.modelFormat).toBe('glb');
    expect(modelFormatSelect().value).toBe('glb');

    const texturedRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((button) => button.textContent === i18n.t('model3d.params.generateTypeTextured'))!;
    await act(async () => { texturedRadio.click(); });
    expect(optionValues()).toContain('obj');
  });

  it('normalizes the stored params with the newly selected model options', async () => {
    const FACE_CHOICES = [50000, 500000, 1000000, 1500000, 2000000];
    // Raw control-plane payload with the two new catalog fields; the node maps it
    // through managedModelMapping before rendering.
    const choicesModel = JSON.parse(JSON.stringify({
      public_model_id: 'relay-3d-a',
      display_name: 'Relay 3D A',
      capability: 'model3d',
      sort_order: 2,
      options: {
        inputs: ['image', 'multiview'],
        generate_types: ['textured', 'geometry'],
        face_count: { min: 50000, max: 2000000, default: 500000, choices: FACE_CHOICES },
        extra_params: ['pbr', 'seamless'],
        styles: [],
        tex_resolutions: ['2k', '4k'],
        tex_formats: ['png'],
        model_formats: ['glb', 'fbx'],
        max_outputs: 1,
      },
    })) as PublicModel;
    const mapped = extractModel3dOptions(choicesModel.options);
    expect(mapped.face_count?.choices).toEqual(FACE_CHOICES);
    expect(mapped.extra_params).toEqual(['pbr', 'seamless']);

    useManagedCatalogStore.getState().setModels([FULL_MODEL, choicesModel]);
    const imgFront = makeNode(CANVAS_NODE_TYPES.upload, 'img-f', { x: 0, y: 0 }, { imageUrl: '/f.png' });
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', { x: 500, y: 0 }, {
      model: 'studio-3d-pro',
      params: { ...DEFAULT_MODEL3D_PARAMS, faceCount: 300000, aoStrength: 0.5 },
    });
    useCanvasStore.getState().setCanvasData([imgFront, gen], []);
    connectImageToModel3dView(imgFront.id, gen.id, 'front');
    await renderGenNode(gen.id);

    const readData = () => useCanvasStore.getState().nodes.find((node) => node.id === gen.id)!.data as Model3dGenNodeData;
    const selectModel = async (label: string) => {
      const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.selectModel')}"]`)!;
      await act(async () => { trigger.click(); });
      const option = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .find((button) => button.textContent?.includes(label))!;
      await act(async () => { option.click(); });
    };

    await selectModel('Relay 3D A');
    expect(readData().model).toBe('relay-3d-a');
    expect(readData().params.faceCount).toBe(500000);
    expect(readData().params.aoStrength).toBe(0);

    await selectModel('Studio 3D Pro');
    expect(readData().model).toBe('studio-3d-pro');
    expect(readData().params.faceCount).toBeGreaterThanOrEqual(1000);
    expect(readData().params.faceCount).toBeLessThanOrEqual(2000000);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
