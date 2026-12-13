// @vitest-environment happy-dom
import { ReactFlowProvider } from '@xyflow/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { Canvas } from './Canvas';
import { useCanvasImageQualityStore } from './application/canvasImageQualityStore';
import { CANVAS_IMAGE_QUALITY_SETTLE_DELAY_MS } from './application/canvasImageRenderPolicy';
import { CANVAS_NODE_TYPES, type CanvasNode, type CanvasNodeData } from './domain/canvasNodes';

vi.mock('./ui/tool-editors/AnnotateToolEditor', () => ({ AnnotateToolEditor: () => null }));

const SETTLE_MS = CANVAS_IMAGE_QUALITY_SETTLE_DELAY_MS;
const originalSetDisplayUrls = useCanvasImageQualityStore.getState().setDisplayUrls;
const IMAGE_SCAN_SELECTOR = '.react-flow__node img[data-viewer-src]';

function imageNode(
  id: string,
  position: { x: number; y: number },
  size: number,
  urls: { imageUrl: string; previewImageUrl: string; tiers?: boolean }
): CanvasNode {
  const tiers = urls.tiers
    ? {
      source: urls.imageUrl,
      tiers: [512, 1024, 2048].map((edge) => ({
        edge,
        url: `${urls.imageUrl}?edge=${edge}`,
        width: edge,
        height: edge,
      })).concat([{ edge: 4096, url: urls.imageUrl, width: 4096, height: 4096 }]),
    }
    : null;
  return {
    id,
    type: CANVAS_NODE_TYPES.exportImage,
    position,
    width: size,
    height: size,
    data: {
      imageUrl: urls.imageUrl,
      previewImageUrl: urls.previewImageUrl,
      referenceImageUrl: urls.imageUrl,
      displayTiers: tiers,
      aspectRatio: '1:1',
    },
  };
}

/** Legacy node whose preview step kept the original: one source, no tiers. */
function legacyNode(id: string, position: { x: number; y: number }, size: number): CanvasNode {
  const url = `file:///legacy-${id}.png`;
  return imageNode(id, position, size, { imageUrl: url, previewImageUrl: url });
}

function focusNode(): CanvasNode {
  return imageNode('focus', { x: 0, y: 0 }, 1400, {
    imageUrl: 'file:///focus.png',
    previewImageUrl: 'file:///focus-preview.png',
  });
}

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

describe('Canvas image quality settle ordering', () => {
  let root: Root;
  let container: HTMLDivElement;
  let assignments: number;
  let settleCalls: ReturnType<typeof vi.fn<(next: Record<string, string>) => void>>;
  let unsubscribe: () => void;

  function renderCanvas(nodes: CanvasNode[]) {
    act(() => {
      useCanvasStore.setState({ nodes, edges: [] });
      root.render(<ReactFlowProvider><Canvas /></ReactFlowProvider>);
    });
    const wrapper = container.querySelector<HTMLElement>('.canvas-mode-select, .canvas-mode-pan')!;
    wrapper.getBoundingClientRect = () => new DOMRect(0, 0, 2000, 1400);
  }

  function imageFor(url: string): HTMLImageElement | undefined {
    return container.querySelector<HTMLImageElement>(`img[data-viewer-src="${url}"]`) ?? undefined;
  }

  /** Simulates a browser finishing decode for an offscreen image element. */
  function finishLoad(image: HTMLImageElement, url: string, edge: number) {
    if (image.getAttribute('src') !== url) image.setAttribute('src', url);
    Object.defineProperties(image, {
      complete: { configurable: true, value: true },
      naturalWidth: { configurable: true, value: edge },
      naturalHeight: { configurable: true, value: edge },
    });
    image.dispatchEvent(new Event('load'));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useCanvasImageQualityStore.setState({ isInteractionActive: false, displayUrlByNodeId: {} });
    // The store drops maps that are unchanged, so count calls instead of state identity.
    settleCalls = vi.fn((next: Record<string, string>) => originalSetDisplayUrls(next));
    useCanvasImageQualityStore.setState({ setDisplayUrls: settleCalls });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    assignments = 0;
    unsubscribe = useCanvasImageQualityStore.subscribe((state, previous) => {
      if (state.displayUrlByNodeId !== previous.displayUrlByNodeId) assignments += 1;
    });
  });

  afterEach(() => {
    unsubscribe();
    useCanvasImageQualityStore.setState({ setDisplayUrls: originalSetDisplayUrls });
    act(() => root.unmount());
    container.remove();
    useCanvasImageQualityStore.setState({ isInteractionActive: false, displayUrlByNodeId: {} });
    useProjectStore.setState({ currentProjectId: null, currentProject: null });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('assigns once when interaction ends and node data changes in the same tick', async () => {
    renderCanvas([focusNode(), legacyNode('a', { x: 1450, y: 0 }, 140)]);
    act(() => useCanvasImageQualityStore.getState().setInteractionActive(true));
    const beforeInteraction = settleCalls.mock.calls.length;
    await advance(SETTLE_MS * 2);
    // The timer fired while the interaction flag was still set and was dropped.
    expect(settleCalls.mock.calls.length).toBe(beforeInteraction);

    act(() => {
      useCanvasImageQualityStore.getState().setInteractionActive(false);
      useCanvasStore.getState().updateNodeDataWithoutHistory(
        'focus',
        { generationStartedAt: 1 } as Partial<CanvasNodeData>
      );
    });
    await advance(SETTLE_MS);
    // Two triggers (interaction end + node data effect) collapse into one settle.
    expect(settleCalls.mock.calls.length - beforeInteraction).toBe(1);
  });

  it('schedules exactly one settle when interaction ends after the dropped timer', async () => {
    renderCanvas([focusNode()]);
    act(() => useCanvasImageQualityStore.getState().setInteractionActive(true));
    await advance(SETTLE_MS * 3);
    const beforeEnd = settleCalls.mock.calls.length;

    act(() => useCanvasImageQualityStore.getState().setInteractionActive(false));
    await advance(SETTLE_MS - 1);
    expect(settleCalls.mock.calls.length).toBe(beforeEnd);
    await advance(1);
    expect(settleCalls.mock.calls.length - beforeEnd).toBe(1);
    await advance(SETTLE_MS * 5);
    expect(settleCalls.mock.calls.length - beforeEnd).toBe(1);
  });

  it('merges each late image measurement with one settle and then stops', async () => {
    renderCanvas([
      focusNode(),
      legacyNode('a', { x: 1450, y: 0 }, 140),
      legacyNode('b', { x: 1450, y: 160 }, 140),
    ]);
    const legacyUrls = ['file:///legacy-a.png', 'file:///legacy-b.png'];
    const images = legacyUrls.map((url) => imageFor(url)!);
    // Not loaded yet: both are charged the 16 MP estimate, which blocks the upgrade.
    for (const image of images) {
      if (image.getAttribute('src') === null) image.setAttribute('src', image.dataset.viewerSrc!);
      Object.defineProperty(image, 'complete', { configurable: true, value: false });
    }
    await advance(SETTLE_MS);
    const afterFirstSettle = settleCalls.mock.calls.length;
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId.focus).toBe('file:///focus-preview.png');

    // Each image that loads after the settle re-runs the assignment exactly once.
    // One measured neighbour (4.19 MP) + one still estimated (16 MP) is not enough.
    await act(async () => {
      finishLoad(images[0], legacyUrls[0], 2048);
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
    });
    expect(settleCalls.mock.calls.length - afterFirstSettle).toBe(1);
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId.focus).toBe('file:///focus-preview.png');

    await act(async () => {
      finishLoad(images[1], legacyUrls[1], 2048);
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
    });
    expect(settleCalls.mock.calls.length - afterFirstSettle).toBe(2);
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId.focus).toBe('file:///focus.png');

    // Measurements are stable: no further settle, no loop.
    const stable = settleCalls.mock.calls.length;
    await advance(SETTLE_MS * 20);
    expect(settleCalls.mock.calls.length).toBe(stable);
    expect(assignments).toBeGreaterThan(0);
  });

  it('does not resettle forever when measurements keep flipping the assignment', async () => {
    // The focus image itself is a single-source legacy node: its own tier is priced by
    // its loaded size, so measuring it can change the assignment once.
    const self = legacyNode('focus', { x: 0, y: 0 }, 1400);
    renderCanvas([self, legacyNode('a', { x: 1450, y: 0 }, 140)]);
    const focusImage = imageFor('file:///legacy-focus.png')!;
    if (focusImage.getAttribute('src') === null) focusImage.setAttribute('src', focusImage.dataset.viewerSrc!);
    Object.defineProperty(focusImage, 'complete', { configurable: true, value: false });

    await advance(SETTLE_MS);
    const afterFirst = settleCalls.mock.calls.length;
    await act(async () => {
      finishLoad(focusImage, 'file:///legacy-focus.png', 4096);
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
    });
    // At most one extra settle per loaded image; the DOM never loads a second one.
    expect(settleCalls.mock.calls.length - afterFirst).toBeLessThanOrEqual(1);
    await advance(SETTLE_MS * 20);
    expect(settleCalls.mock.calls.length - afterFirst).toBeLessThanOrEqual(1);
  });

  it('ignores a stray load from the previous project after the project switches', async () => {
    renderCanvas([focusNode(), legacyNode('a', { x: 1450, y: 0 }, 140)]);
    const image = imageFor('file:///legacy-a.png')!;
    if (image.getAttribute('src') === null) image.setAttribute('src', image.dataset.viewerSrc!);
    Object.defineProperty(image, 'complete', { configurable: true, value: false });
    await advance(SETTLE_MS);

    act(() => useProjectStore.setState({ currentProjectId: 'project-2' }));
    await advance(SETTLE_MS);
    const afterSwitch = settleCalls.mock.calls.length;

    // The image from the old project finishes loading after the switch: it is no
    // longer pending, so it must not schedule a settle for the new project.
    await act(async () => {
      finishLoad(image, 'file:///legacy-a.png', 2048);
      await vi.advanceTimersByTimeAsync(SETTLE_MS * 4);
    });
    expect(settleCalls.mock.calls.length).toBe(afterSwitch);
  });

  it('does not query the DOM for nodes whose tiers already carry their size (Q1 overview)', async () => {
    const nodes = Array.from({ length: 60 }, (_, index) => imageNode(
      `n-${index}`,
      { x: (index % 10) * 380, y: Math.floor(index / 10) * 380 },
      340,
      {
        imageUrl: `file:///tiered-${index}.png`,
        previewImageUrl: `file:///tiered-preview-${index}.png`,
        tiers: true,
      }
    ));
    renderCanvas(nodes);
    const scan = vi.spyOn(Element.prototype, 'querySelectorAll');

    await advance(SETTLE_MS);
    const imageScanCalls = scan.mock.calls.filter(([selector]) => selector === IMAGE_SCAN_SELECTOR);
    expect(imageScanCalls).toHaveLength(0);
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId['n-0'])
      .toBe('file:///tiered-0.png?edge=512');
    scan.mockRestore();
  });

  it('scans the DOM at most once per settle even with several legacy nodes', async () => {
    renderCanvas([
      focusNode(),
      legacyNode('a', { x: 1450, y: 0 }, 140),
      legacyNode('b', { x: 1450, y: 160 }, 140),
      legacyNode('c', { x: 1450, y: 320 }, 140),
    ]);
    const scan = vi.spyOn(Element.prototype, 'querySelectorAll');

    await advance(SETTLE_MS);
    const imageScanCalls = scan.mock.calls.filter(([selector]) => selector === IMAGE_SCAN_SELECTOR);
    expect(imageScanCalls).toHaveLength(1);
    scan.mockRestore();
  });
});
