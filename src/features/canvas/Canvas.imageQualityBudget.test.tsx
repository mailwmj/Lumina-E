// @vitest-environment happy-dom
import { ReactFlowProvider, useReactFlow } from '@xyflow/react';
import { act, useEffect } from 'react';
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
const FOCUS = 'file:///focus.png';
const FOCUS_PREVIEW = 'file:///focus-preview.png';

function getFocusAssignment() {
  return useCanvasImageQualityStore.getState().displayUrlByNodeId.focus;
}

function focusNode(topUrl: string): CanvasNode {
  return {
    id: 'focus',
    type: CANVAS_NODE_TYPES.exportImage,
    position: { x: 0, y: 0 },
    width: 700,
    height: 700,
    data: {
      imageUrl: FOCUS,
      previewImageUrl: FOCUS_PREVIEW,
      referenceImageUrl: topUrl,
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
      position: { x: 735, y: index * 150 },
      width: 140,
      height: 140,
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

describe('Canvas legacy first-zoom budget', () => {
  let root: Root;
  let container: HTMLDivElement;
  let zoomTo: ReturnType<typeof useReactFlow>['zoomTo'];
  const invoke = vi.fn<(command: string, args: { source: string }) => Promise<unknown>>();
  const convertFileSrc = (path: string) => `asset://localhost/${encodeURIComponent(path)}`;

  function ZoomControl() {
    const flow = useReactFlow();
    useEffect(() => { zoomTo = flow.zoomTo; }, [flow]);
    return null;
  }

  function renderCanvas(neighborCount: number, topUrl: string) {
    const visibleNeighbors = neighbors().slice(0, neighborCount);
    act(() => {
      useCanvasStore.setState({ nodes: [focusNode(topUrl), ...visibleNeighbors], edges: [] });
      root.render(<ReactFlowProvider><Canvas /><ZoomControl /></ReactFlowProvider>);
    });
    const wrapper = container.querySelector<HTMLElement>('.canvas-mode-select, .canvas-mode-pan')!;
    wrapper.getBoundingClientRect = () => new DOMRect(0, 0, 2000, 1400);
    for (const node of visibleNeighbors) {
      const src = convertFileSrc(new URL(node.data.imageUrl as string).pathname);
      const img = container.querySelector<HTMLImageElement>(`img[data-viewer-src="${src}"]`)!;
      img.setAttribute('src', src);
      Object.defineProperties(img, {
        complete: { value: true }, naturalWidth: { value: 2048 }, naturalHeight: { value: 2048 },
      });
    }
  }

  async function settle() {
    await act(async () => vi.advanceTimersByTimeAsync(SETTLE_MS));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('isTauri', true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke, convertFileSrc });
    invoke.mockReset();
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

  it.each([
    { neighborCount: 4, edge: 3000, fits: true },
    { neighborCount: 4, edge: 4096, fits: false },
    { neighborCount: 3, edge: 4600, fits: false },
  ])('budgets a never-loaded $edge px top tier on first zoom next to $neighborCount neighbours',
    async ({ neighborCount, edge, fits }) => {
      const topUrl = `file:///focus-reference-${edge}.png`;
      const expected = fits ? topUrl : FOCUS_PREVIEW;
      let finishProbe!: (dimensions: { width: number; height: number }) => void;
      invoke.mockImplementation(() => new Promise((resolve) => { finishProbe = resolve; }));
      renderCanvas(neighborCount, topUrl);
      await settle();
      expect(getFocusAssignment()).toBe(FOCUS_PREVIEW);
      expect(invoke).not.toHaveBeenCalled();

      await act(async () => { await zoomTo(2); });
      await settle();
      // No top-tier img was loaded or seeded. Keep the preview while the header is read.
      expect(getFocusAssignment()).toBe(FOCUS_PREVIEW);
      expect(invoke).toHaveBeenCalledExactlyOnceWith('read_image_dimensions', { source: topUrl }, undefined);
      await act(async () => { finishProbe({ width: edge, height: edge }); });
      await settle();
      expect(CANVAS_IMAGE_DECODE_BUDGET_PIXELS).toBe(32_000_000);
      expect(getFocusAssignment()).toBe(expected);

      await act(async () => {
        useCanvasImageQualityStore.getState().setInteractionActive(true);
        useCanvasImageQualityStore.getState().setInteractionActive(false);
      });
      await settle();
      expect(getFocusAssignment()).toBe(expected);
      expect(invoke).toHaveBeenCalledTimes(1);
    });

  it.each([
    { topUrl: 'file:///focus-unreadable.png', neighborCount: 3, metadataCalls: 1 },
    { topUrl: 'file:///focus-unreadable-crowded.png', neighborCount: 4, metadataCalls: 1 },
    { topUrl: 'https://example.invalid/focus.png', neighborCount: 3, metadataCalls: 0 },
    { topUrl: 'data:image/png;base64,AA==', neighborCount: 3, metadataCalls: 0 },
    { topUrl: 'blob:focus', neighborCount: 3, metadataCalls: 0 },
  ])('uses the normal budget when metadata is unavailable for $topUrl', async ({ topUrl, neighborCount, metadataCalls }) => {
    invoke.mockRejectedValue(new Error('Cannot read image header'));
    renderCanvas(neighborCount, topUrl);
    await settle();
    expect(getFocusAssignment()).toBe(FOCUS_PREVIEW);

    await act(async () => { await zoomTo(2); });
    await settle();
    await settle();
    // The 16 MP estimate fits next to three neighbors but not four.
    expect(getFocusAssignment()).toBe(neighborCount === 3 ? topUrl : FOCUS_PREVIEW);
    expect(invoke).toHaveBeenCalledTimes(metadataCalls);
  });
});
