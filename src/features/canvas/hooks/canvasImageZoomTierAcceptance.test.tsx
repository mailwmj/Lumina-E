// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import {
  assignCanvasImageDisplayUrls,
  resolveCanvasImageTierLadder,
  type CanvasImageTierSourceInput,
} from '@/features/canvas/application/canvasImageRenderPolicy';
import {
  CANVAS_NODE_TYPES,
  type CanvasImageDisplayTiers,
  type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import { useCanvasNodeImageSource } from './useCanvasNodeImageSource';

// The real queue decodes through `new Image()`, which happy-dom never loads; resolve
// immediately so the swap can be asserted.
vi.mock('@/features/canvas/application/canvasImageDecodeQueue', () => ({
  createCanvasImageDecodeQueue: () => ({
    enqueue: () => ({ promise: Promise.resolve(), cancel: () => {} }),
  }),
}));

const TARGET_TIER = 2048;

function tiers(id: string): CanvasImageDisplayTiers {
  const source = `file:///original-${id}.jpg`;
  return {
    source,
    tiers: [
      { edge: 512, url: `file:///tier-${id}-512.jpg`, width: 512, height: 512 },
      { edge: 1024, url: `file:///tier-${id}-1024.jpg`, width: 1024, height: 1024 },
      { edge: 2048, url: `file:///tier-${id}-2048.jpg`, width: 2048, height: 2048 },
      { edge: 4096, url: source, width: 4096, height: 4096 },
    ],
  };
}

function node(id: string, size: number, options: { withTiers: boolean }): CanvasNode {
  const original = `file:///original-${id}.jpg`;
  return {
    id,
    type: CANVAS_NODE_TYPES.exportImage,
    position: { x: 0, y: 0 },
    width: size,
    height: size,
    data: {
      imageUrl: original,
      previewImageUrl: `file:///preview-${id}.jpg`,
      referenceImageUrl: original,
      displayTiers: options.withTiers ? tiers(id) : null,
      aspectRatio: '1:1',
    },
  };
}

function displayTierEdge(url: string, ladder: ReturnType<typeof resolveCanvasImageTierLadder>) {
  const index = ladder.findIndex((tier) => tier.url === url);
  return index >= 0 ? ladder[index].edge : undefined;
}

interface HarnessProps {
  nodes: CanvasNode[];
  onValue: (nodeId: string, value: string | null) => void;
}

function Harness({ nodes, onValue }: HarnessProps) {
  for (const node of nodes) {
    onValue(node.id, useCanvasNodeImageSource({
      nodeId: node.id,
      imageUrl: node.data.imageUrl as string,
      previewImageUrl: node.data.previewImageUrl as string,
      referenceImageUrl: node.data.referenceImageUrl as string,
      displayTiers: (node.data as { displayTiers?: CanvasImageDisplayTiers | null }).displayTiers,
    }));
  }
  return null;
}

describe('zoomed image nodes reach a sharp tier', () => {
  let root: Root;
  let displayed: Record<string, string | null>;

  const assignAndRender = async (nodes: CanvasNode[], viewport: { x: number; y: number; zoom: number }) => {
    const assigned = assignCanvasImageDisplayUrls({
      nodes,
      viewport,
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
    });
    act(() => useCanvasImageQualityStore.getState().setDisplayUrls(assigned));
    await act(async () => {
      root.render(<Harness nodes={nodes} onValue={(nodeId, value) => { displayed[nodeId] = value; }} />);
    });
    return assigned;
  };

  const physicalDemand = (size: number, zoom: number) => size * zoom * 2;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    displayed = {};
    useCanvasImageQualityStore.setState({ isInteractionActive: false, displayUrlByNodeId: {} });
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    useCanvasImageQualityStore.setState({ isInteractionActive: false, displayUrlByNodeId: {} });
    vi.unstubAllGlobals();
  });

  it('renders >= 2048 for a tiered node and the top tier for a legacy node at >= 1200 physical px', async () => {
    const zoom = 2.5;
    const tiered = node('tiered', 400, { withTiers: true });
    const legacy = node('legacy', 400, { withTiers: false });
    expect(physicalDemand(400, zoom)).toBeGreaterThanOrEqual(1200);

    await assignAndRender([tiered, legacy], { x: 0, y: 0, zoom });

    expect(displayed.tiered).toBe(`file:///tier-tiered-${TARGET_TIER}.jpg`);
    expect(displayTierEdge(displayed.tiered!, resolveCanvasImageTierLadder(tiered.data as CanvasImageTierSourceInput))).toBe(TARGET_TIER);
    // No tiers yet: the preview -> top fallback ladder has to land on the original.
    expect(displayed.legacy).toBe('file:///original-legacy.jpg');
    expect(displayTierEdge(displayed.legacy!, resolveCanvasImageTierLadder(legacy.data as CanvasImageTierSourceInput))).toBeNull();
  });

  it('covers the 1200 physical px boundary for both node kinds', async () => {
    const zoom = 2;
    const nodeSize = 300;
    expect(physicalDemand(nodeSize, zoom)).toBe(1200);

    await assignAndRender(
      [node('tiered', nodeSize, { withTiers: true }), node('legacy', nodeSize, { withTiers: false })],
      { x: 0, y: 0, zoom }
    );

    expect(displayed.tiered).toBe(`file:///tier-tiered-${TARGET_TIER}.jpg`);
    expect(displayed.legacy).toBe('file:///original-legacy.jpg');
  });

  it('keeps the lowest tier when the zoomed-out view only needs 512', async () => {
    const tiered = node('tiered', 400, { withTiers: true });
    const legacy = node('legacy', 400, { withTiers: false });

    await assignAndRender([tiered, legacy], { x: 0, y: 0, zoom: 0.5 });

    expect(displayed.tiered).toBe('file:///tier-tiered-512.jpg');
    expect(displayed.legacy).toBe('file:///preview-legacy.jpg');
  });
});
