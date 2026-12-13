// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';
import { CanvasNodeImage } from './CanvasNodeImage';

// A Tauri-like asset protocol: the same input path always produces the same URL,
// with the path percent-encoded exactly like the real custom-protocol handler.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
}));

const LEGACY_TOP_URL = 'file:///Users/user/项目/生成 图.png';

/**
 * Mirrors the DOM scan in Canvas.tsx `loadedImagePixels`: it reads the `src`
 * attribute of every node image that carries `data-viewer-src` and looks the
 * request up by the *resolved* tier URL.
 */
function loadedPixelsFromDom(container: ParentNode, url: string): number | undefined {
  const pixelsBySrc = new Map<string, number>();
  for (const image of container.querySelectorAll<HTMLImageElement>(
    '.react-flow__node img[data-viewer-src]'
  )) {
    const src = image.getAttribute('src');
    if (src && image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
      pixelsBySrc.set(src, image.naturalWidth * image.naturalHeight);
    }
  }
  return pixelsBySrc.get(resolveImageDisplayUrl(url));
}

describe('legacy tier budget reads the displayed image size through the DOM', () => {
  let root: Root;
  let container: HTMLDivElement;
  let update: IntersectionObserverCallback;

  const renderNode = async (src: string, viewerSourceUrl: string) => {
    await act(async () => root.render(
      <div className="react-flow__node">
        <CanvasNodeImage src={src} viewerSourceUrl={viewerSourceUrl} />
      </div>
    ));
    const image = container.querySelector('img')!;
    await act(async () => update([
      { target: image, isIntersecting: true } as unknown as IntersectionObserverEntry,
    ], {} as IntersectionObserver));
    return image;
  };

  const markLoaded = (image: HTMLImageElement, width: number, height: number) => {
    Object.defineProperty(image, 'complete', { configurable: true, value: true });
    Object.defineProperty(image, 'naturalWidth', { configurable: true, value: width });
    Object.defineProperty(image, 'naturalHeight', { configurable: true, value: height });
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { update = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('matches the asset URL that a single-source legacy node actually displays', async () => {
    // Legacy node: preview == reference == original, so the rendered tier is the top.
    const resolved = resolveImageDisplayUrl(LEGACY_TOP_URL);
    const image = await renderNode(resolved, resolved);

    expect(image.dataset.viewerSrc).toBe(resolved);
    expect(image.getAttribute('src')).toBe(resolved);
    // Both sides run the same resolver, so the lookup key is the attribute value.
    expect(loadedPixelsFromDom(container, LEGACY_TOP_URL)).toBeUndefined();

    markLoaded(image, 1024, 1024);
    expect(loadedPixelsFromDom(container, LEGACY_TOP_URL)).toBe(1024 * 1024);
  });

  it('matches every spelling of the same local path but no other tier URL', async () => {
    const resolved = resolveImageDisplayUrl(LEGACY_TOP_URL);
    const image = await renderNode(resolved, resolved);
    markLoaded(image, 2048, 2048);

    expect(resolved).not.toBe(LEGACY_TOP_URL);
    // file:// URL and bare path both resolve to the same asset URL, so both match.
    expect(loadedPixelsFromDom(container, LEGACY_TOP_URL)).toBe(2048 * 2048);
    expect(loadedPixelsFromDom(container, resolved)).toBe(2048 * 2048);
    // Asking about a different tier while the node displays its only source misses,
    // and the policy keeps the 16 MP estimate.
    expect(loadedPixelsFromDom(container, 'file:///preview.png')).toBeUndefined();
  });

  it('skips images that are not complete or have no src yet', async () => {
    const resolved = resolveImageDisplayUrl(LEGACY_TOP_URL);
    const image = await renderNode(resolved, resolved);

    // Latent image: no intrinsic size until load, so the budget stays conservative.
    expect(loadedPixelsFromDom(container, LEGACY_TOP_URL)).toBeUndefined();

    act(() => image.removeAttribute('src'));
    markLoaded(image, 1024, 1024);
    expect(loadedPixelsFromDom(container, LEGACY_TOP_URL)).toBeUndefined();
  });

  it('requires data-viewer-src, which every canvas image node sets', async () => {
    const resolved = resolveImageDisplayUrl(LEGACY_TOP_URL);
    const image = await renderNode(resolved, '');

    expect(image.hasAttribute('data-viewer-src')).toBe(false);
    markLoaded(image, 1024, 1024);
    expect(loadedPixelsFromDom(container, LEGACY_TOP_URL)).toBeUndefined();
  });
});
