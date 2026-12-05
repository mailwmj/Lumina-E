// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { Model3DViewStrip } from './Model3DViewStrip';
import type { Model3dViewBindingsMap } from '@/features/canvas/application/model3dViewBinding';
import type { View3d } from '@/features/canvas/domain/canvasNodes';

const bitmapMocks = vi.hoisted(() => ({
  createImageBitmap: vi.fn(),
  createObjectURL: vi.fn(),
  revokeObjectURL: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
  isTauri: () => false,
  convertFileSrc: (path: string) => path,
}));

const binding = (view: View3d, imageUrl: string, previewImageUrl: string) => ({
  view,
  edgeId: `e-${view}`,
  sourceNodeId: `src-${view}`,
  displayName: view,
  imageUrl,
  previewImageUrl,
  referenceImageUrl: imageUrl,
});

const BINDINGS: Model3dViewBindingsMap = {
  front: binding('front', '/front-transparent.png', '/front-preview.jpg'),
  back: binding('back', '/back-transparent.png', '/back-preview.jpg'),
  left: binding('left', '/left-transparent.png', '/left-preview.jpg'),
};

describe('Model3DViewStrip transparent thumbnails', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;
  let originalToBlob: typeof HTMLCanvasElement.prototype.toBlob;
  let originalCreateObjectURL: typeof URL.createObjectURL;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL;
  let activeDecodes = 0;
  let maxConcurrentDecodes = 0;
  let pendingDecodes: Array<{ blob: unknown; resolve: () => void }> = [];

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await i18n.changeLanguage('zh');
    activeDecodes = 0;
    maxConcurrentDecodes = 0;
    pendingDecodes = [];
    bitmapMocks.createObjectURL.mockReset().mockImplementation(() => `blob:thumb-${bitmapMocks.createObjectURL.mock.calls.length}`);
    bitmapMocks.revokeObjectURL.mockReset();
    bitmapMocks.createImageBitmap.mockReset().mockImplementation(() => new Promise((resolve) => {
      activeDecodes += 1;
      maxConcurrentDecodes = Math.max(maxConcurrentDecodes, activeDecodes);
      pendingDecodes.push({
        blob: { width: 112, height: 112, close: vi.fn() },
        resolve: () => {
          activeDecodes -= 1;
          resolve({ width: 112, height: 112, close: vi.fn() });
        },
      });
    }));
    vi.stubGlobal('createImageBitmap', bitmapMocks.createImageBitmap);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['png']) })));

    originalGetContext = HTMLCanvasElement.prototype.getContext;
    originalToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: () => undefined,
      drawImage: () => undefined,
    })) as never;
    HTMLCanvasElement.prototype.toBlob = vi.fn((callback: BlobCallback) => callback(new Blob(['thumb'], { type: 'image/png' }))) as never;
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = bitmapMocks.createObjectURL as never;
    URL.revokeObjectURL = bitmapMocks.revokeObjectURL as never;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toBlob = originalToBlob;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.unstubAllGlobals();
  });

  const render = async () => {
    const noop = () => undefined;
    await act(async () => {
      root.render(
        <Model3DViewStrip
          bindings={BINDINGS}
          frontMissingError={false}
          canvasImageCandidates={[]}
          slotTransparency={{ front: true, back: true, left: true }}
          onLocateSource={noop}
          onRemoveSlot={noop}
          onSwapSlots={noop}
          onPickFromCanvas={noop}
          onLocalUpload={noop}
        />
      );
    });
  };

  const flush = async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  };

  const slotImageSrc = (view: View3d) => container.querySelector(`[data-slot="${view}"] img`)?.getAttribute('src');

  it('decodes small alpha thumbnails one at a time, caches them by image, and revokes them on unmount', async () => {
    await render();
    await flush();

    // Only the first decode may be in flight; every request is bounded to a small edge.
    expect(bitmapMocks.createImageBitmap).toHaveBeenCalledTimes(1);
    expect(bitmapMocks.createImageBitmap.mock.calls[0][1]).toMatchObject({ resizeQuality: 'medium' });
    const requestedWidth = (bitmapMocks.createImageBitmap.mock.calls[0][1] as { resizeWidth: number }).resizeWidth;
    expect(requestedWidth).toBeLessThanOrEqual(112);

    for (let index = 0; index < pendingDecodes.length; index += 1) {
      pendingDecodes[index].resolve();
      await flush();
    }
    expect(bitmapMocks.createImageBitmap).toHaveBeenCalledTimes(3);
    expect(maxConcurrentDecodes).toBe(1);
    for (const call of bitmapMocks.createImageBitmap.mock.calls) {
      expect((call[1] as { resizeWidth: number }).resizeWidth).toBeLessThanOrEqual(112);
    }

    // Transparent slots render the alpha-preserving thumbnail, not the opaque preview.
    expect(slotImageSrc('front')).toBe('blob:thumb-1');
    expect(slotImageSrc('back')).toBe('blob:thumb-2');
    expect(slotImageSrc('left')).toBe('blob:thumb-3');

    await act(async () => root.unmount());
    expect(bitmapMocks.revokeObjectURL).toHaveBeenCalledTimes(3);
  });

  it('falls back to the existing preview when an alpha thumbnail cannot be produced', async () => {
    bitmapMocks.createImageBitmap.mockImplementation(() => Promise.reject(new Error('decode failed')));
    await render();
    await flush();
    await flush();

    expect(slotImageSrc('front')).toBe('/front-preview.jpg');
  });
});
