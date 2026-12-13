// @vitest-environment happy-dom
import { ReactFlowProvider } from '@xyflow/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { Canvas } from './Canvas';
import { useCanvasImageQualityStore } from './application/canvasImageQualityStore';
import { CANVAS_IMAGE_QUALITY_SETTLE_DELAY_MS } from './application/canvasImageRenderPolicy';
import { CANVAS_NODE_TYPES, type CanvasNode } from './domain/canvasNodes';

// The closed annotation editor uses a native canvas binding unavailable in happy-dom.
vi.mock('./ui/tool-editors/AnnotateToolEditor', () => ({ AnnotateToolEditor: () => null }));

const SETTLE_MS = CANVAS_IMAGE_QUALITY_SETTLE_DELAY_MS;
const FOCUS = 'file:///focus.png';
const PREVIEW = 'file:///focus-preview.png';

function imageNode(id: string, x: number, y: number, size: number, imageUrl: string, previewImageUrl: string): CanvasNode {
  return {
    id,
    type: CANVAS_NODE_TYPES.exportImage,
    position: { x, y },
    width: size,
    height: size,
    data: { imageUrl, previewImageUrl, referenceImageUrl: imageUrl, aspectRatio: '1:1' },
  };
}

function displayUrl() {
  return useCanvasImageQualityStore.getState().displayUrlByNodeId.focus;
}

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

describe('Canvas image quality settle', () => {
  let root: Root;
  let container: HTMLDivElement;

  function renderCanvas(nodes: CanvasNode[]) {
    act(() => {
      useCanvasStore.setState({ nodes, edges: [] });
      root.render(<ReactFlowProvider><Canvas /></ReactFlowProvider>);
    });
    // happy-dom has no layout; provide the bounds read by Canvas at settle time.
    const wrapper = container.querySelector<HTMLElement>('.canvas-mode-select, .canvas-mode-pan')!;
    wrapper.getBoundingClientRect = () => new DOMRect(0, 0, 2000, 1400);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useCanvasImageQualityStore.getState().setInteractionActive(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('runs a fresh settle when interaction ends after the original timer fired', async () => {
    renderCanvas([imageNode('focus', 0, 0, 1400, FOCUS, PREVIEW)]);
    act(() => useCanvasImageQualityStore.getState().setInteractionActive(true));
    await advance(SETTLE_MS * 2);
    expect(displayUrl()).toBeUndefined();

    act(() => useCanvasImageQualityStore.getState().setInteractionActive(false));
    await advance(SETTLE_MS - 1);
    expect(displayUrl()).toBeUndefined();
    await advance(1);
    expect(displayUrl()).toBe(FOCUS);
  });

  it('reassigns a blurred focus after the pending legacy originals load', async () => {
    const urls = ['file:///left.png', 'file:///right.png'];
    renderCanvas([
      imageNode('focus', 0, 0, 1400, FOCUS, PREVIEW),
      ...urls.map((url, i) => imageNode(`neighbor-${i}`, 1450, i * 150, 140, url, url)),
    ]);
    // DOM fixtures supply the src and dimensions normally populated by browser image loading.
    const images = urls.map((url) => container.querySelector<HTMLImageElement>(`img[data-viewer-src="${url}"]`)!);
    for (const [i, image] of images.entries()) {
      image.setAttribute('src', urls[i]);
      Object.defineProperty(image, 'complete', { value: false, configurable: true });
    }
    await advance(SETTLE_MS);
    expect(displayUrl()).toBe(PREVIEW);

    act(() => {
      for (const image of images) {
        Object.defineProperties(image, {
          complete: { value: true }, naturalWidth: { value: 2048 }, naturalHeight: { value: 2048 },
        });
        image.dispatchEvent(new Event('load'));
      }
    });
    await advance(SETTLE_MS);
    expect(displayUrl()).toBe(FOCUS);
  });
});
