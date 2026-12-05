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

interface GlbChunk { type: number; bytes: Uint8Array }

function buildGlbChunks(chunks: GlbChunk[], options: { version?: number; declaredLength?: number } = {}): Uint8Array {
  const padded = chunks.map((chunk) => {
    const length = Math.ceil(chunk.bytes.length / 4) * 4;
    const bytes = new Uint8Array(length);
    bytes.set(chunk.bytes);
    return { type: chunk.type, bytes };
  });
  const total = 12 + padded.reduce((sum, chunk) => sum + 8 + chunk.bytes.length, 0);
  const buffer = new ArrayBuffer(total);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, options.version ?? 2, true);
  view.setUint32(8, options.declaredLength ?? total, true);
  let offset = 12;
  for (const chunk of padded) {
    view.setUint32(offset, chunk.bytes.length, true);
    view.setUint32(offset + 4, chunk.type, true);
    bytes.set(chunk.bytes, offset + 8);
    offset += 8 + chunk.bytes.length;
  }
  return bytes;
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

  it('rejects malformed glb structure: extra chunks, duplicate json and bad length', () => {
    const encoder = new TextEncoder();
    const jsonChunk = { type: 0x4e4f534a, bytes: encoder.encode(JSON.stringify(EMBEDDED_JSON)) };
    const binChunk = { type: 0x004e4942, bytes: new Uint8Array(36) };
    const unknownChunk = { type: 0x12345678, bytes: new Uint8Array(8) };

    // Double JSON chunk (second one would be read by three.js instead of ours).
    expect(() => assertEmbeddedModel3dAssets(buildGlbChunks([jsonChunk, jsonChunk]))).toThrow(Model3dExternalAssetError);
    // JSON followed by an unknown chunk.
    expect(() => assertEmbeddedModel3dAssets(buildGlbChunks([jsonChunk, unknownChunk]))).toThrow(Model3dExternalAssetError);
    // Chunk after the BIN chunk.
    expect(() => assertEmbeddedModel3dAssets(buildGlbChunks([jsonChunk, binChunk, unknownChunk]))).toThrow(Model3dExternalAssetError);
    // Wrong declared total length / wrong version.
    const valid = buildGlbChunks([jsonChunk, binChunk]);
    const badLength = buildGlbChunks([jsonChunk, binChunk], { declaredLength: valid.byteLength + 4 });
    expect(() => assertEmbeddedModel3dAssets(badLength)).toThrow(Model3dExternalAssetError);
    const badVersion = buildGlbChunks([jsonChunk, binChunk], { version: 1 });
    expect(() => assertEmbeddedModel3dAssets(badVersion)).toThrow(Model3dExternalAssetError);
    // Exactly JSON [+ BIN] is accepted.
    expect(() => assertEmbeddedModel3dAssets(valid)).not.toThrow();
    expect(() => assertEmbeddedModel3dAssets(buildGlbChunks([jsonChunk]))).not.toThrow();
  });

  it('reads model bytes through the local asset protocol only', async () => {
    const bytes = buildGlb(EMBEDDED_JSON, new Uint8Array(36));
    const fetchSpy = vi.fn(async () => ({ ok: true, arrayBuffer: async () => bytes.buffer }));
    const previousFetch = globalThis.fetch;
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const result = await readModel3dBytes('/projects/p1/outputs/models/model.glb');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const requested = String((fetchSpy.mock.calls[0] as unknown[])[0]);
      expect(requested.startsWith('asset://localhost/')).toBe(true);
      expect(requested).toContain('/projects/p1/outputs/models/model.glb');
      expect(new Uint8Array(result).byteLength).toBe(bytes.byteLength);
      // The base64-returning local command is no longer used for model bytes.
      expect(tauriMocks.invoke).not.toHaveBeenCalledWith('load_image', expect.anything());

      // An external URL is never fetched.
      await expect(readModel3dBytes('https://upstream.invalid/model.glb')).rejects.toBeInstanceOf(Model3dExternalAssetError);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal('fetch', previousFetch);
    }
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
    fetchSpy.mockResolvedValue({ ok: true, arrayBuffer: async () => bytes.buffer });

    await renderViewer('/projects/p1/outputs/models/external.glb');

    // Only the local asset-protocol read of the model itself is allowed.
    const requestedUrls = fetchSpy.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0].startsWith('asset://localhost/')).toBe(true);
    expect(requestedUrls[0]).not.toContain('upstream.invalid');
    expect(requestedUrls[0]).not.toContain('evil.invalid');
    expect(xhrSpy).not.toHaveBeenCalled();
    expect(imageSpy).not.toHaveBeenCalled();
    expect(tauriMocks.invoke).not.toHaveBeenCalledWith('load_image', expect.anything());
    const consoleText = consoleSpies.flatMap((spy) => spy.mock.calls.flat()).join(' ');
    expect(consoleText).not.toContain('upstream.invalid');
    expect(consoleText).not.toContain('evil.invalid');
    expect(container.textContent).toContain(i18n.t('model3d.viewer.loadFailed'));
    consoleSpies.forEach((spy) => spy.mockRestore());
  });

  it('rejects a double-json glb before the loader parses it', async () => {
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
    const parseSpy = vi.spyOn(GLTFLoader.prototype, 'parse');
    const encoder = new TextEncoder();
    const jsonChunk = { type: 0x4e4f534a, bytes: encoder.encode(JSON.stringify(EMBEDDED_JSON)) };
    const bytes = buildGlbChunks([jsonChunk, jsonChunk]);
    tauriMocks.invoke.mockResolvedValue(toDataUrl(bytes));
    fetchSpy.mockResolvedValue({ ok: true, arrayBuffer: async () => bytes.buffer });

    await renderViewer('/projects/p1/outputs/models/double-json.glb');

    expect(parseSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain(i18n.t('model3d.viewer.loadFailed'));
    parseSpy.mockRestore();
  });

  it('parses a fully embedded glb through the real loader', async () => {
    const bin = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const bytes = buildGlb(EMBEDDED_JSON, new Uint8Array(bin.buffer));
    fetchSpy.mockResolvedValue({ ok: true, arrayBuffer: async () => bytes.buffer });

    await renderViewer('/projects/p1/outputs/models/embedded.glb');

    expect(container.textContent).not.toContain(i18n.t('model3d.viewer.loadFailed'));
    const requestedUrls = fetchSpy.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0].startsWith('asset://localhost/')).toBe(true);
    expect(container.querySelector('canvas')).not.toBeNull();
  });
});
