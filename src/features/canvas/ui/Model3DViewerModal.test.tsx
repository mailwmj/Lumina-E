// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import i18n from '@/i18n';
import type { Model3dResultNodeData } from '@/features/canvas/domain/canvasNodes';
import { useSettingsStore } from '@/stores/settingsStore';
import { Model3DViewerModal } from './Model3DViewerModal';
import { Model3DResultNode } from '@/features/canvas/nodes/Model3DResultNode';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore, type Project } from '@/stores/projectStore';

const sceneMocks = vi.hoisted(() => {
  const state = {
    activeContexts: 0,
    createdContexts: 0,
    renderers: [] as Array<{ dispose: ReturnType<typeof vi.fn>; forceContextLoss: ReturnType<typeof vi.fn> }>,
    controls: [] as Array<{ saveState: ReturnType<typeof vi.fn>; reset: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }>,
    loadedUrls: [] as string[],
    meshMaterials: [] as unknown[],
    geometry: null as unknown,
    roots: [] as Array<THREE.Object3D>,
    rafIds: [] as number[],
    cancelledFrames: [] as number[],
    peakContexts: 0,
    failRendererOnce: false,
    blockedAssets: false,
    failFirstPart: false,
    failSecondPart: false,
    spyFirstBuild: false,
    firstDisposeSpies: null as null | { geometry: ReturnType<typeof vi.fn>; material: ReturnType<typeof vi.fn>; texture: ReturnType<typeof vi.fn> },
    readPaths: [] as string[],
    parsedIndex: 0,
    lateDisposeSpies: null as null | { geometry: ReturnType<typeof vi.fn>; material: ReturnType<typeof vi.fn>; texture: ReturnType<typeof vi.fn> },
  };
  return state;
});

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();

  class FakeWebGLRenderer {
    domElement: HTMLDivElement & { toDataURL: (type?: string) => string };
    dispose = vi.fn(() => { sceneMocks.activeContexts -= 1; });
    forceContextLoss = vi.fn();
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    render = vi.fn();

    constructor() {
      if (sceneMocks.failRendererOnce) {
        sceneMocks.failRendererOnce = false;
        throw new Error('Error creating WebGL context');
      }
      sceneMocks.activeContexts += 1;
      sceneMocks.peakContexts = Math.max(sceneMocks.peakContexts, sceneMocks.activeContexts);
      sceneMocks.createdContexts += 1;
      const element = document.createElement('div') as HTMLDivElement & { toDataURL: (type?: string) => string };
      element.toDataURL = () => 'data:image/png;base64,VIEWER_PREVIEW';
      this.domElement = element;
      sceneMocks.renderers.push(this);
    }
  }

  return { ...actual, WebGLRenderer: FakeWebGLRenderer };
});

vi.mock('three/examples/jsm/controls/OrbitControls.js', () => {
  class FakeOrbitControls {
    enableDamping = false;
    dampingFactor = 0;
    screenSpacePanning = false;
    minDistance = 0;
    target = { copy: vi.fn(), set: vi.fn(), clone: () => ({ x: 0, y: 0, z: 0 }) };
    saveState = vi.fn();
    reset = vi.fn();
    update = vi.fn();
    dispose = vi.fn();
    constructor() {
      sceneMocks.controls.push(this);
    }
  }
  return { OrbitControls: FakeOrbitControls };
});

vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    parse(
      _data: ArrayBuffer,
      _path: string,
      onLoad: (gltf: { scene: THREE.Object3D }) => void,
      onError?: (error: Error) => void
    ) {
      const url = sceneMocks.readPaths[sceneMocks.parsedIndex] ?? '';
      sceneMocks.parsedIndex += 1;
      sceneMocks.loadedUrls.push(url);
      if (url.includes('broken')) {
        onError?.(new Error('parse failed'));
        return;
      }
      if (sceneMocks.failFirstPart && url.includes('part-1.glb')) {
        onError?.(new Error('part load failed'));
        return;
      }
      if (sceneMocks.failSecondPart && url.includes('part-2.glb')) {
        onError?.(new Error('second part failed'));
        return;
      }
      const build = () => {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
        const texture = new THREE.Texture();
        const material = new THREE.MeshStandardMaterial({ map: texture });
        const mesh = new THREE.Mesh(geometry, material);
        sceneMocks.meshMaterials.push(material);
        sceneMocks.geometry = geometry;
        const scene = new THREE.Group();
        scene.add(mesh);
        sceneMocks.roots.push(scene);
        if (sceneMocks.spyFirstBuild && !sceneMocks.firstDisposeSpies) {
          sceneMocks.firstDisposeSpies = {
            geometry: vi.spyOn(geometry, 'dispose'),
            material: vi.spyOn(material, 'dispose'),
            texture: vi.spyOn(texture, 'dispose'),
          };
        }
        return { geometry, material, texture, scene };
      };
      if (url.includes('late')) {
        const built = build();
        sceneMocks.lateDisposeSpies = {
          geometry: vi.spyOn(built.geometry, 'dispose'),
          material: vi.spyOn(built.material, 'dispose'),
          texture: vi.spyOn(built.texture, 'dispose'),
        };
        setTimeout(() => onLoad({ scene: built.scene }), 40);
        return;
      }
      const built = build();
      Promise.resolve().then(() => onLoad({ scene: built.scene }));
    }
  },
}));

vi.mock('@/features/canvas/application/model3dAsset', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/canvas/application/model3dAsset')>();
  return {
    ...actual,
    readModel3dBytes: vi.fn(async (path: string) => {
      sceneMocks.readPaths.push(path);
      return new ArrayBuffer(8);
    }),
    assertEmbeddedModel3dAssets: vi.fn(() => {
      if (sceneMocks.blockedAssets) throw new actual.Model3dExternalAssetError();
    }),
  };
});

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauriMocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  Handle: () => null,
  useUpdateNodeInternals: () => () => undefined,
}));
vi.mock('../ui/CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('../ui/NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));

vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn().mockResolvedValue('/exports/model-0f7a4c11.glb') }));
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: async () => '/home/downloads',
  join: async (...parts: string[]) => parts.join('/'),
  dirname: async (value: string) => value.split('/').slice(0, -1).join('/') || '/',
}));

function resultData(overrides: Partial<Model3dResultNodeData> = {}): Model3dResultNodeData {
  return {
    displayName: '3D 结果',
    resultKind: 'model',
    previewImageUrl: '/projects/p1/outputs/images/preview.png',
    modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
    extraFiles: [],
    parts: null,
    requestedModelFormat: 'glb',
    faceCount: 500000,
    relayJobId: 'relay-1',
    completedAt: 1,
    isGenerating: false,
    generationStartedAt: null,
    generationError: null,
    generationErrorCode: null,
    generationErrorRetryable: null,
    generationRecoveryState: null,
    ...overrides,
  };
}

function makeProject(id: string): Project {
  return {
    id, name: id, createdAt: 1, updatedAt: 1, nodeCount: 0, thumbnailUrl: null,
    nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, history: { past: [], future: [] },
  };
}

function setActiveProject(id: string | null) {
  useProjectStore.setState({ currentProjectId: id, currentProject: id ? makeProject(id) : null });
}

function setResultNodes(ids: string[], data: Partial<Model3dResultNodeData>) {
  const nodes = ids.map((id) => ({ ...canvasNodeFactory.createNode(CANVAS_NODE_TYPES.model3dResult, { x: 0, y: 0 }, data), id }));
  useCanvasStore.getState().setCanvasData(nodes, []);
}

function ResultNodeHarness() {
  const nodes = useCanvasStore((state) => state.nodes);
  return (
    <>
      {nodes.map((node) => (
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        <Model3DResultNode key={node.id} {...({ id: node.id, data: node.data, selected: true } as any)} />
      ))}
    </>
  );
}

describe('Model3DViewerModal', () => {
  let container: HTMLDivElement;
  let root: Root;
  let cancelAnimationFrameSpy: ReturnType<typeof vi.fn>;
  let requestAnimationFrameSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    sceneMocks.activeContexts = 0;
    sceneMocks.createdContexts = 0;
    sceneMocks.renderers = [];
    sceneMocks.controls = [];
    sceneMocks.loadedUrls = [];
    sceneMocks.meshMaterials = [];
    sceneMocks.roots = [];
    sceneMocks.peakContexts = 0;
    sceneMocks.failRendererOnce = false;
    sceneMocks.blockedAssets = false;
    sceneMocks.failFirstPart = false;
    sceneMocks.failSecondPart = false;
    sceneMocks.spyFirstBuild = false;
    sceneMocks.firstDisposeSpies = null;
    sceneMocks.readPaths = [];
    sceneMocks.parsedIndex = 0;
    sceneMocks.lateDisposeSpies = null;
    sceneMocks.rafIds = [];
    sceneMocks.cancelledFrames = [];
    vi.clearAllMocks();
    tauriMocks.invoke.mockReset();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let frameId = 0;
    requestAnimationFrameSpy = vi.fn(() => { frameId += 1; sceneMocks.rafIds.push(frameId); return frameId; });
    cancelAnimationFrameSpy = vi.fn((id: number) => { sceneMocks.cancelledFrames.push(id); });
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameSpy);
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameSpy);
    vi.stubGlobal('ResizeObserver', class {
      observe = vi.fn();
      disconnect = vi.fn();
    });
    useSettingsStore.setState({ lastDownloadDirectory: null, downloadPresetPaths: [] });
    await i18n.changeLanguage('zh');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function renderViewer(data: Model3dResultNodeData, projectId = 'p1', onPreviewCaptured = vi.fn()) {
    await act(async () => {
      root.render(
        <Model3DViewerModal
          open
          nodeId="0f7a4c11-2222"
          data={data}
          projectId={projectId}
          onClose={() => undefined}
          onPreviewCaptured={onPreviewCaptured}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    return onPreviewCaptured;
  }

  it('loads the merged model, frames it, and resets to the saved camera pose', async () => {
    const data = resultData();
    await renderViewer(data);

    expect(sceneMocks.loadedUrls).toEqual(['/projects/p1/outputs/models/model-a7f2c1.glb']);
    expect(sceneMocks.controls).toHaveLength(1);
    const controls = sceneMocks.controls[0] as unknown as { enableDamping: boolean; screenSpacePanning: boolean };
    expect(controls.enableDamping).toBe(true);
    expect(controls.screenSpacePanning).toBe(true);
    // Auto framing saves the pose that "reset view" restores.
    expect(sceneMocks.controls[0].saveState).toHaveBeenCalledTimes(1);

    const resetButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.viewer.resetView')}"]`)!;
    await act(async () => resetButton.click());
    expect(sceneMocks.controls[0].reset).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="region"]')).toBeNull();
  });

  it('releases every GPU resource immediately on close', async () => {
    const geometryDispose = vi.spyOn(THREE.BufferGeometry.prototype, 'dispose');
    const materialDispose = vi.spyOn(THREE.MeshStandardMaterial.prototype, 'dispose');
    const textureDispose = vi.spyOn(THREE.Texture.prototype, 'dispose');

    await renderViewer(resultData());
    expect(sceneMocks.activeContexts).toBe(1);

    await act(async () => root.render(
      <Model3DViewerModal open={false} nodeId="0f7a4c11-2222" data={resultData()} projectId="p1" onClose={() => undefined} />
    ));

    expect(sceneMocks.controls[0].dispose).toHaveBeenCalledTimes(1);
    expect(cancelAnimationFrameSpy).toHaveBeenCalled();
    expect(sceneMocks.renderers[0].dispose).toHaveBeenCalledTimes(1);
    expect(sceneMocks.renderers[0].forceContextLoss).toHaveBeenCalledTimes(1);
    expect(geometryDispose).toHaveBeenCalled();
    expect(materialDispose).toHaveBeenCalled();
    expect(textureDispose).toHaveBeenCalled();
    expect(sceneMocks.activeContexts).toBe(0);

    geometryDispose.mockRestore();
    materialDispose.mockRestore();
    textureDispose.mockRestore();
  });

  it('leaves no live WebGL context after ten quick open/close cycles', async () => {
    const data = resultData();
    for (let i = 0; i < 10; i += 1) {
      await act(async () => {
        root.render(
          <Model3DViewerModal open nodeId="0f7a4c11-2222" data={data} projectId="p1" onClose={() => undefined} />
        );
        await Promise.resolve();
      });
      await act(async () => {
        root.render(
          <Model3DViewerModal open={false} nodeId="0f7a4c11-2222" data={data} projectId="p1" onClose={() => undefined} />
        );
      });
    }
    expect(sceneMocks.createdContexts).toBe(10);
    expect(sceneMocks.activeContexts).toBe(0);
    expect(sceneMocks.renderers.every((renderer) => renderer.forceContextLoss.mock.calls.length === 1)).toBe(true);
  });

  it('lists parts for split results: select, hide, download one part, and capture the first preview', async () => {
    tauriMocks.invoke.mockResolvedValueOnce('/projects/p1/outputs/images/model-3d-preview.png');
    const onPreviewCaptured = await renderViewer(resultData({
      resultKind: 'parts',
      previewImageUrl: null,
      modelUrl: null,
      parts: [
        { index: 0, path: '/projects/p1/outputs/models/part-1.glb' },
        { index: 1, path: '/projects/p1/outputs/models/part-2.glb' },
      ],
    }));

    // All parts load and the same-frame capture is persisted into the project images.
    expect(sceneMocks.loadedUrls).toEqual([
      '/projects/p1/outputs/models/part-1.glb',
      '/projects/p1/outputs/models/part-2.glb',
    ]);
    expect(tauriMocks.invoke).toHaveBeenCalledWith('auto_save_image_to_project', expect.objectContaining({
      imageUrl: 'data:image/png;base64,VIEWER_PREVIEW',
      projectId: 'p1',
    }));
    expect(onPreviewCaptured).toHaveBeenCalledWith('/projects/p1/outputs/images/model-3d-preview.png');

    const partRows = Array.from(container.querySelectorAll<HTMLElement>('[role="list"] > [role="listitem"]'));
    expect(partRows.length).toBeGreaterThanOrEqual(2);

    // Select part 1 -> emissive highlight on its material.
    await act(async () => { partRows[0].click(); });
    const highlighted = sceneMocks.meshMaterials as THREE.MeshStandardMaterial[];
    expect(highlighted[0].emissive.getHex()).not.toBe(0);

    // Hide part 2 -> its root becomes invisible.
    expect(sceneMocks.roots[1].visible).toBe(true);
    const hideButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.viewer.hidePart', { index: 2 })}"]`)!;
    await act(async () => hideButton.click());
    expect(sceneMocks.roots[1].visible).toBe(false);

    // Download part 1 -> local export command, no network.
    tauriMocks.invoke.mockResolvedValueOnce('/exports/model-0f7a4c11-part-1.glb');
    const downloadButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.viewer.downloadPartLabel', { index: 1 })}"]`)!;
    await act(async () => downloadButton.click());
    await act(async () => { await Promise.resolve(); });
    expect(tauriMocks.invoke).toHaveBeenCalledWith('export_model_file', expect.objectContaining({
      req: expect.objectContaining({
        source_path: '/projects/p1/outputs/models/part-1.glb',
        destination: expect.objectContaining({ kind: 'path' }),
      }),
    }));
  });

  it('shows the download menu with only real formats and defaults to the requested one', async () => {
    await renderViewer(resultData({
      requestedModelFormat: 'fbx',
      extraFiles: [{ format: 'fbx', path: '/projects/p1/outputs/models/model-a7f2c1.fbx' }],
    }));

    const downloadButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.viewer.download')}"]`)!;
    await act(async () => downloadButton.click());

    const menu = container.querySelector('[role="menu"]')!;
    expect(menu).not.toBeNull();
    const formatButtons = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(formatButtons.map((button) => button.textContent)).toEqual(['GLB', 'FBX']);
    expect(formatButtons.find((button) => button.getAttribute('aria-checked') === 'true')?.textContent).toBe('FBX');
  });

  it('renders a load error instead of crashing when the model cannot be read', async () => {
    await renderViewer(resultData({ modelUrl: '/projects/p1/outputs/models/broken.glb' }));
    expect(container.textContent).toContain(i18n.t('model3d.viewer.loadFailed'));
  });

  it('shows the error state without parsing when the asset guard rejects external resources', async () => {
    sceneMocks.blockedAssets = true;
    await renderViewer(resultData());
    expect(sceneMocks.parsedIndex).toBe(0);
    expect(container.textContent).toContain(i18n.t('model3d.viewer.loadFailed'));
  });

  it('disposes parts that finish loading after a failure and after the viewer closed', async () => {
    sceneMocks.failFirstPart = true;
    await act(async () => {
      root.render(
        <Model3DViewerModal
          open
          nodeId="0f7a4c11-2222"
          data={resultData({
            resultKind: 'parts',
            previewImageUrl: '/projects/p1/outputs/images/preview.png',
            modelUrl: null,
            parts: [
              { index: 0, path: '/projects/p1/outputs/models/part-1.glb' },
              { index: 1, path: '/projects/p1/outputs/models/late-part-2.glb' },
            ],
          })}
          projectId="p1"
          onClose={() => undefined}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      root.render(
        <Model3DViewerModal open={false} nodeId="0f7a4c11-2222" data={resultData()} projectId="p1" onClose={() => undefined} />
      );
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });

    expect(sceneMocks.lateDisposeSpies).not.toBeNull();
    expect(sceneMocks.lateDisposeSpies!.geometry).toHaveBeenCalled();
    expect(sceneMocks.lateDisposeSpies!.material).toHaveBeenCalled();
    expect(sceneMocks.lateDisposeSpies!.texture).toHaveBeenCalled();
  });

  it('shows the viewer error state when the WebGL context cannot be created', async () => {
    sceneMocks.failRendererOnce = true;
    await renderViewer(resultData());
    expect(container.textContent).toContain(i18n.t('model3d.viewer.loadFailed'));
    expect(sceneMocks.createdContexts).toBe(0);
  });

  it('saves a single-format result straight away when no preset directory exists', async () => {
    tauriMocks.invoke.mockResolvedValueOnce('/exports/model-0f7a4c11.glb');
    await renderViewer(resultData());
    const downloadButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.viewer.download')}"]`)!;
    await act(async () => downloadButton.click());
    await act(async () => { await Promise.resolve(); });

    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(tauriMocks.invoke).toHaveBeenCalledWith('export_model_file', expect.objectContaining({
      req: expect.objectContaining({ source_path: '/projects/p1/outputs/models/model-a7f2c1.glb' }),
    }));
  });

  it('keeps a single live viewer context when a second result is opened', async () => {
    setResultNodes(['node-a', 'node-b'], { modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb', completedAt: 1 });
    await act(async () => root.render(<ResultNodeHarness />));
    const roots = () => Array.from(container.querySelectorAll<HTMLElement>('[aria-busy]'));

    await act(async () => { roots()[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(sceneMocks.createdContexts).toBe(1);

    await act(async () => { roots()[1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(sceneMocks.createdContexts).toBe(2);
    expect(sceneMocks.activeContexts).toBe(1);
    expect(sceneMocks.peakContexts).toBe(1);
  });

  it('does not backfill a captured preview after the project switched', async () => {
    setActiveProject('p1');
    setResultNodes(['node-parts'], {
      resultKind: 'parts',
      previewImageUrl: null,
      modelUrl: null,
      parts: [{ index: 0, path: '/projects/p1/outputs/models/part-1.glb' }],
    });
    let resolveCapture: ((path: string) => void) | null = null;
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'auto_save_image_to_project') {
        return new Promise<string>((resolve) => { resolveCapture = resolve; });
      }
      return Promise.resolve('/exports/model-0f7a4c11.glb');
    });

    await act(async () => root.render(<ResultNodeHarness />));
    const nodeRoot = () => container.querySelector<HTMLElement>('[aria-busy]')!;
    await act(async () => { nodeRoot().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(resolveCapture).not.toBeNull();

    setActiveProject('p2');
    await act(async () => {
      resolveCapture!('/projects/p1/outputs/images/preview.png');
      await Promise.resolve();
      await Promise.resolve();
    });

    const data = useCanvasStore.getState().nodes.find((node) => node.id === 'node-parts')!.data as Model3dResultNodeData;
    expect(data.previewImageUrl).toBeNull();
    setActiveProject(null);
  });

  it('releases resources of parts that succeeded when a later part fails', async () => {
    sceneMocks.spyFirstBuild = true;
    sceneMocks.failSecondPart = true;
    await renderViewer(resultData({
      resultKind: 'parts',
      previewImageUrl: '/projects/p1/outputs/images/preview.png',
      modelUrl: null,
      parts: [
        { index: 0, path: '/projects/p1/outputs/models/part-1.glb' },
        { index: 1, path: '/projects/p1/outputs/models/part-2.glb' },
      ],
    }));

    expect(container.textContent).toContain(i18n.t('model3d.viewer.loadFailed'));
    expect(sceneMocks.firstDisposeSpies).not.toBeNull();
    expect(sceneMocks.firstDisposeSpies!.geometry).toHaveBeenCalled();
    expect(sceneMocks.firstDisposeSpies!.material).toHaveBeenCalled();
    expect(sceneMocks.firstDisposeSpies!.texture).toHaveBeenCalled();
  });

  it('releases a part that succeeds after another part already failed', async () => {
    sceneMocks.failFirstPart = true;
    sceneMocks.spyFirstBuild = true;
    await act(async () => {
      root.render(
        <Model3DViewerModal
          open
          nodeId="0f7a4c11-2222"
          data={resultData({
            resultKind: 'parts',
            previewImageUrl: '/projects/p1/outputs/images/preview.png',
            modelUrl: null,
            parts: [
              { index: 0, path: '/projects/p1/outputs/models/part-1.glb' },
              { index: 1, path: '/projects/p1/outputs/models/late-part-2.glb' },
            ],
          })}
          projectId="p1"
          onClose={() => undefined}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });

    expect(sceneMocks.firstDisposeSpies).not.toBeNull();
    expect(sceneMocks.firstDisposeSpies!.geometry).toHaveBeenCalled();
    expect(sceneMocks.firstDisposeSpies!.texture).toHaveBeenCalled();
  });

  it('releases the original textures stashed by the clay render mode on close', async () => {
    const textureDispose = vi.spyOn(THREE.Texture.prototype, 'dispose');
    try {
      await renderViewer(resultData());
      const clayButton = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
        .find((button) => button.textContent === i18n.t('model3d.viewer.modeClay'))!;
      await act(async () => clayButton.click());
      expect(textureDispose).not.toHaveBeenCalled();

      await act(async () => root.render(
        <Model3DViewerModal open={false} nodeId="0f7a4c11-2222" data={resultData()} projectId="p1" onClose={() => undefined} />
      ));
      expect(textureDispose).toHaveBeenCalledTimes(1);
    } finally {
      textureDispose.mockRestore();
    }
  });

  it('drops a stale capture when the same node is reopened after a project switch', async () => {
    setActiveProject('p1');
    setResultNodes(['node-parts'], {
      resultKind: 'parts',
      previewImageUrl: null,
      modelUrl: null,
      parts: [{ index: 0, path: '/projects/p1/outputs/models/part-1.glb' }],
    });
    const captures: Array<(path: string) => void> = [];
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'auto_save_image_to_project') {
        return new Promise<string>((resolve) => { captures.push(resolve); });
      }
      return Promise.resolve('/exports/model-0f7a4c11.glb');
    });

    await act(async () => root.render(<ResultNodeHarness />));
    const nodeRoot = () => container.querySelector<HTMLElement>('[aria-busy]')!;
    const openViewer = async () => {
      await act(async () => { nodeRoot().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    };
    const closeViewer = async () => {
      const closeButton = document.body.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.viewer.close')}"]`)!;
      await act(async () => closeButton.click());
    };

    await openViewer();
    expect(captures).toHaveLength(1);

    setActiveProject('p2');
    await act(async () => { await Promise.resolve(); });
    setActiveProject('p1');
    await openViewer();
    expect(captures).toHaveLength(2);

    await act(async () => {
      captures[0]('/projects/p1/outputs/images/stale-preview.png');
      await Promise.resolve();
      await Promise.resolve();
    });
    const data = useCanvasStore.getState().nodes.find((node) => node.id === 'node-parts')!.data as Model3dResultNodeData;
    expect(data.previewImageUrl).toBeNull();

    // The newest capture still lands.
    await act(async () => {
      captures[1]('/projects/p1/outputs/images/fresh-preview.png');
      await Promise.resolve();
      await Promise.resolve();
    });
    const updated = useCanvasStore.getState().nodes.find((node) => node.id === 'node-parts')!.data as Model3dResultNodeData;
    expect(updated.previewImageUrl).toBe('/projects/p1/outputs/images/fresh-preview.png');

    await closeViewer();
    setActiveProject(null);
  });

  it('does not reopen the viewer when an unmounted node remounts', async () => {
    setActiveProject('p1');
    setResultNodes(['node-remount'], { modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb', completedAt: 1 });
    await act(async () => root.render(<ResultNodeHarness />));
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-busy]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(sceneMocks.createdContexts).toBe(1);

    await act(async () => root.render(<div />));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => root.render(<ResultNodeHarness />));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(sceneMocks.createdContexts).toBe(1);
    setActiveProject(null);
  });

  it('captures the preview exactly once when the viewer is opened by double click', async () => {
    setActiveProject('p1');
    setResultNodes(['node-dbl'], {
      resultKind: 'parts',
      previewImageUrl: null,
      modelUrl: null,
      parts: [{ index: 0, path: '/projects/p1/outputs/models/part-1.glb' }],
    });
    tauriMocks.invoke.mockResolvedValue('/projects/p1/outputs/images/dbl-preview.png');

    await act(async () => root.render(<ResultNodeHarness />));
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-busy]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    const captureCalls = tauriMocks.invoke.mock.calls.filter(([cmd]) => cmd === 'auto_save_image_to_project');
    expect(captureCalls).toHaveLength(1);
    expect(captureCalls[0][1]).toEqual(expect.objectContaining({ projectId: 'p1' }));
    const data = useCanvasStore.getState().nodes.find((node) => node.id === 'node-dbl')!.data as Model3dResultNodeData;
    expect(data.previewImageUrl).toBe('/projects/p1/outputs/images/dbl-preview.png');
    setActiveProject(null);
  });
});
