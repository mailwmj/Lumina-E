// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import i18n from '@/i18n';
import type { Model3dResultNodeData } from '@/features/canvas/domain/canvasNodes';
import { useSettingsStore } from '@/stores/settingsStore';
import { Model3DViewerModal } from './Model3DViewerModal';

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
      sceneMocks.activeContexts += 1;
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
    load(url: string, onLoad: (gltf: { scene: THREE.Object3D }) => void, _progress?: unknown, onError?: (error: Error) => void) {
      sceneMocks.loadedUrls.push(url);
      if (url.includes('broken')) {
        onError?.(new Error('load failed'));
        return;
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      const texture = new THREE.Texture();
      const material = new THREE.MeshStandardMaterial({ map: texture });
      const mesh = new THREE.Mesh(geometry, material);
      sceneMocks.meshMaterials.push(material);
      sceneMocks.geometry = geometry;
    sceneMocks.roots = sceneMocks.roots ?? [];
      const scene = new THREE.Group();
      scene.add(mesh);
      sceneMocks.roots.push(scene);
      Promise.resolve().then(() => onLoad({ scene }));
    }
  },
}));

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauriMocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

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

    expect(sceneMocks.loadedUrls).toEqual(['asset://localhost//projects/p1/outputs/models/model-a7f2c1.glb']);
    expect(sceneMocks.controls).toHaveLength(1);
    const controls = sceneMocks.controls[0] as unknown as { enableDamping: boolean; screenSpacePanning: boolean };
    expect(controls.enableDamping).toBe(true);
    expect(controls.screenSpacePanning).toBe(true);
    // Auto framing saves the pose that "reset view" restores.
    expect(sceneMocks.controls[0].saveState).toHaveBeenCalledTimes(1);

    const resetButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('model3d.viewer.resetView')}"]`)!;
    await act(async () => resetButton.click());
    expect(sceneMocks.controls[0].reset).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-viewer-parts]')).toBeNull();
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
      'asset://localhost//projects/p1/outputs/models/part-1.glb',
      'asset://localhost//projects/p1/outputs/models/part-2.glb',
    ]);
    expect(tauriMocks.invoke).toHaveBeenCalledWith('auto_save_image_to_project', expect.objectContaining({
      imageUrl: 'data:image/png;base64,VIEWER_PREVIEW',
      projectId: 'p1',
    }));
    expect(onPreviewCaptured).toHaveBeenCalledWith('/projects/p1/outputs/images/model-3d-preview.png');

    const partRows = Array.from(container.querySelectorAll<HTMLElement>('[data-viewer-parts] > div > div'));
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

    const downloadButton = container.querySelector<HTMLButtonElement>('[data-viewer-download]')!;
    await act(async () => downloadButton.click());

    const menu = container.querySelector('[data-model3d-download-menu]')!;
    expect(menu).not.toBeNull();
    const formatButtons = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(formatButtons.map((button) => button.textContent)).toEqual(['GLB', 'FBX']);
    expect(formatButtons.find((button) => button.getAttribute('aria-checked') === 'true')?.textContent).toBe('FBX');
  });

  it('renders a load error instead of crashing when the model cannot be read', async () => {
    await renderViewer(resultData({ modelUrl: '/projects/p1/outputs/models/broken.glb' }));
    expect(container.textContent).toContain(i18n.t('model3d.viewer.loadFailed'));
  });
});
