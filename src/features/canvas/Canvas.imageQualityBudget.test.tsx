// @vitest-environment happy-dom
import { ReactFlowProvider } from '@xyflow/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { Canvas } from './Canvas';
import { useCanvasImageQualityStore } from './application/canvasImageQualityStore';
import {
  CANVAS_IMAGE_DECODE_BUDGET_PIXELS,
  CANVAS_IMAGE_QUALITY_SETTLE_DELAY_MS,
} from './application/canvasImageRenderPolicy';
import { CANVAS_NODE_TYPES, type CanvasNode } from './domain/canvasNodes';

vi.mock('./ui/tool-editors/AnnotateToolEditor', () => ({ AnnotateToolEditor: () => null }));

const SETTLE_MS = CANVAS_IMAGE_QUALITY_SETTLE_DELAY_MS;
const SETTLE_CYCLES = 30;
const FOCUS = 'file:///focus.png';
const FOCUS_PREVIEW = 'file:///focus-preview.png';

function focusNode(): CanvasNode {
  return {
    id: 'focus',
    type: CANVAS_NODE_TYPES.exportImage,
    position: { x: 0, y: 0 },
    width: 1400,
    height: 1400,
    data: {
      imageUrl: FOCUS,
      previewImageUrl: FOCUS_PREVIEW,
      referenceImageUrl: FOCUS,
      displayTiers: null,
      aspectRatio: '1:1',
    },
  };
}

/** Four single-source legacy neighbours of 2048², i.e. 4 x 4.19 MP when measured. */
function neighbors(): CanvasNode[] {
  return [0, 1, 2, 3].map((index) => {
    const url = `file:///neighbor-${index}.png`;
    return {
      id: `neighbor-${index}`,
      type: CANVAS_NODE_TYPES.exportImage,
      position: { x: 1450, y: index * 300 },
      width: 280,
      height: 280,
      data: {
        imageUrl: url,
        previewImageUrl: url,
        referenceImageUrl: url,
        displayTiers: null,
        aspectRatio: '1:1',
      },
    } as CanvasNode;
  });
}

describe('Canvas legacy budget after the second round', () => {
  let root: Root;
  let container: HTMLDivElement;

  function renderCanvas(nodes: CanvasNode[]) {
    act(() => {
      useCanvasStore.setState({ nodes, edges: [] });
      root.render(<ReactFlowProvider><Canvas /></ReactFlowProvider>);
    });
    const wrapper = container.querySelector<HTMLElement>('.canvas-mode-select, .canvas-mode-pan')!;
    wrapper.getBoundingClientRect = () => new DOMRect(0, 0, 2000, 1400);
  }

  function imageFor(url: string): HTMLImageElement {
    return container.querySelector<HTMLImageElement>(`img[data-viewer-src="${url}"]`)!;
  }

  function markLoaded(image: HTMLImageElement, src: string, edge: number) {
    if (image.getAttribute('src') !== src) image.setAttribute('src', src);
    Object.defineProperties(image, {
      complete: { configurable: true, value: true },
      naturalWidth: { configurable: true, value: edge },
      naturalHeight: { configurable: true, value: edge },
    });
  }

  async function settle() {
    await act(async () => vi.advanceTimersByTimeAsync(SETTLE_MS));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useCanvasImageQualityStore.setState({ isInteractionActive: false, displayUrlByNodeId: {} });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useCanvasImageQualityStore.setState({ isInteractionActive: false, displayUrlByNodeId: {} });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps the preview while the focus top tier has never been loaded', async () => {
    const nodes = [focusNode(), ...neighbors()];
    renderCanvas(nodes);
    for (let index = 0; index < 4; index += 1) {
      markLoaded(imageFor(`file:///neighbor-${index}.png`), `file:///neighbor-${index}.png`, 2048);
    }

    await settle();
    // 1.05 MP (focus preview) + 16.8 MP (measured neighbours) + 16 MP top estimate > 32 MP.
    expect(CANVAS_IMAGE_DECODE_BUDGET_PIXELS).toBe(32_000_000);
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId.focus).toBe(FOCUS_PREVIEW);

    // The focus top tier is never displayed, so no load event can ever measure it:
    // repeated settles keep the same conservative estimate.
    for (let cycle = 0; cycle < SETTLE_CYCLES; cycle += 1) {
      await settle();
    }
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId.focus).toBe(FOCUS_PREVIEW);
  });

  it('upgrades and stays upgraded once the focus top tier is already loaded', async () => {
    renderCanvas([focusNode(), ...neighbors()]);
    for (let index = 0; index < 4; index += 1) {
      markLoaded(imageFor(`file:///neighbor-${index}.png`), `file:///neighbor-${index}.png`, 2048);
    }
    await settle();
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId.focus).toBe(FOCUS_PREVIEW);

    // A previously decoded original (earlier zoom or viewer) measures 3000² = 9 MP.
    const focusImage = imageFor(FOCUS);
    await act(async () => {
      markLoaded(focusImage, FOCUS, 3000);
      focusImage.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
    });
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId.focus).toBe(FOCUS);

    for (let cycle = 0; cycle < SETTLE_CYCLES; cycle += 1) {
      await settle();
    }
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId.focus).toBe(FOCUS);
  });
});
