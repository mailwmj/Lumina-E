// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import type { Model3dResultNodeData } from '@/features/canvas/domain/canvasNodes';
import {
  assertEmbeddedModel3dAssets,
  Model3dExternalAssetError,
  readModel3dBytes,
} from '@/features/canvas/application/model3dAsset';
import { Model3DViewerModal } from './Model3DViewerModal';

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));

// Real three + real GLTFLoader: only the WebGL context and the local file read are replaced.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauriMocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();
  class FakeWebGLRenderer {
    domElement = document.createElement('canvas');
    dispose = vi.fn();
    forceContextLoss = vi.fn();
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    render = vi.fn();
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
  }
  return { OrbitControls: FakeOrbitControls };
});

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toDataUrl(bytes: Uint8Array): string {
  return `data:image/png;base64,${toBase64(bytes)}`;
}

function buildGlb(json: Record<string, unknown>, bin?: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const jsonBytes = encoder.encode(JSON.stringify(json));
  const paddedJsonLength = Math.ceil(jsonBytes.length / 4) * 4;
  const paddedBinLength = bin ? Math.ceil(bin.length / 4) * 4 : 0;
  const total = 12 + 8 + paddedJsonLength + (bin ? 8 + paddedBinLength : 0);
  const buffer = new ArrayBuffer(total);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, paddedJsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.set(jsonBytes, 20);
  for (let index = jsonBytes.length; index < paddedJsonLength; index += 1) bytes[20 + index] = 0x20;
  if (bin) {
    const binStart = 20 + paddedJsonLength;
    view.setUint32(binStart, paddedBinLength, true);
    view.setUint32(binStart + 4, 0x004e4942, true);
    bytes.set(bin, binStart + 8);
  }
  return bytes;
}

const EMBEDDED_JSON = {
  asset: { version: '2.0' },
  scenes: [{ nodes: [0] }],
  scene: 0,
  nodes: [{ mesh: 0 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
  bufferViews: [{ buffer: 0, byteLength: 36 }],
  buffers: [{ byteLength: 36 }],
};

function resultData(overrides: Partial<Model3dResultNodeData> = {}): Model3dResultNodeData {
  return {
    displayName: '3D 结果',
    resultKind: 'model',
    previewImageUrl: '/projects/p1/outputs/images/preview.png',
    modelUrl: '/projects/p1/outputs/models/model.glb',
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

describe('model asset guard', () => {
  it('accepts embedded buffers and data: uris only', () => {
    const embedded = buildGlb(EMBEDDED_JSON, new Uint8Array(36));
    expect(() => assertEmbeddedModel3dAssets(embedded)).not.toThrow();

    const dataImages = buildGlb({
      ...EMBEDDED_JSON,
      images: [{ uri: 'data:image/png;base64,AAAA' }],
      buffers: [{ byteLength: 36, uri: 'data:application/octet-stream;base64,AAAA' }],
    }, new Uint8Array(36));
    expect(() => assertEmbeddedModel3dAssets(dataImages)).not.toThrow();

    for (const uri of [
      'https://asset.localhost.evil.invalid/x.png',
      'https://upstream.invalid/secret-texture.png',
      'textures/local.png',
    ]) {
      const external = buildGlb({ ...EMBEDDED_JSON, images: [{ uri }] }, new Uint8Array(36));
      expect(() => assertEmbeddedModel3dAssets(external)).toThrow(Model3dExternalAssetError);
    }

    const externalBuffer = buildGlb({ ...EMBEDDED_JSON, buffers: [{ byteLength: 36, uri: 'https://upstream.invalid/b.bin' }] });
    expect(() => assertEmbeddedModel3dAssets(externalBuffer)).toThrow(Model3dExternalAssetError);

    // A .gltf JSON file with an external image is rejected before parsing too.
    const gltf = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, images: [{ uri: 'https://asset.localhost.evil.invalid/x.png' }] }));
    expect(() => assertEmbeddedModel3dAssets(gltf)).toThrow(Model3dExternalAssetError);
  });

  it('reads model bytes from the local file command', async () => {
    const bytes = buildGlb(EMBEDDED_JSON, new Uint8Array(36));
    tauriMocks.invoke.mockResolvedValueOnce(toDataUrl(bytes));
    const result = await readModel3dBytes('/projects/p1/outputs/models/model.glb');
    expect(tauriMocks.invoke).toHaveBeenCalledWith('load_image', { filePath: '/projects/p1/outputs/models/model.glb' });
    expect(new Uint8Array(result).byteLength).toBe(bytes.byteLength);
  });
});

describe('Model3DViewerModal external asset guard (real three loader)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let xhrSpy: ReturnType<typeof vi.fn>;
  let imageSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe = vi.fn(); disconnect = vi.fn(); });
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.clearAllMocks();
    tauriMocks.invoke.mockReset();
    await i18n.changeLanguage('zh');
    fetchSpy = vi.fn(() => Promise.reject(new Error('no network allowed')));
    vi.stubGlobal('fetch', fetchSpy);
    xhrSpy = vi.fn();
    vi.stubGlobal('XMLHttpRequest', xhrSpy);
    imageSpy = vi.fn();
    vi.stubGlobal('Image', imageSpy);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function renderViewer(modelUrl: string) {
    await act(async () => {
      root.render(
        <Model3DViewerModal
          open
          nodeId="0f7a4c11-2222"
          data={resultData({ modelUrl })}
          projectId="p1"
          onClose={() => undefined}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it.each([
    'https://asset.localhost.evil.invalid/x.png',
    'https://upstream.invalid/secret-texture.png',
  ])('rejects a glb whose texture points at %s without any request', async (uri) => {
    const consoleSpies = ['error', 'warn', 'log', 'info', 'debug'].map((level) => (
      vi.spyOn(console, level as 'error').mockImplementation(() => undefined)
    ));
    const bytes = buildGlb({ ...EMBEDDED_JSON, images: [{ uri }] }, new Uint8Array(36));
    tauriMocks.invoke.mockResolvedValue(toDataUrl(bytes));

    await renderViewer('/projects/p1/outputs/models/external.glb');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
    expect(imageSpy).not.toHaveBeenCalled();
    const consoleText = consoleSpies.flatMap((spy) => spy.mock.calls.flat()).join(' ');
    expect(consoleText).not.toContain('upstream.invalid');
    expect(consoleText).not.toContain('evil.invalid');
    expect(container.textContent).toContain(i18n.t('model3d.viewer.loadFailed'));
    consoleSpies.forEach((spy) => spy.mockRestore());
  });

  it('parses a fully embedded glb through the real loader', async () => {
    const bin = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const bytes = buildGlb(EMBEDDED_JSON, new Uint8Array(bin.buffer));
    tauriMocks.invoke.mockResolvedValue(toDataUrl(bytes));

    await renderViewer('/projects/p1/outputs/models/embedded.glb');

    expect(container.textContent).not.toContain(i18n.t('model3d.viewer.loadFailed'));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.querySelector('canvas')).not.toBeNull();
  });
});
