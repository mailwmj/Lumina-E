import { describe, expect, it } from 'vitest';

import {
  CANVAS_NODE_TYPES,
  type CanvasImageDisplayTiers,
  type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import {
  CANVAS_IMAGE_DECODE_BUDGET_PIXELS,
  assignCanvasImageDisplayUrls,
} from './canvasImageRenderPolicy';

const VIEWPORT_SIZE = { width: 1600, height: 1000 };
const DPR = 2;
// 400 flow px * zoom 2.5 * DPR 2 = 2000 physical px on the long side of the focus image.
const ZOOMED_VIEWPORT = { x: 350, y: 0, zoom: 2.5 };

function buildTiers(id: string): CanvasImageDisplayTiers {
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

function imageNode(
  id: string,
  position: { x: number; y: number },
  size: number,
  options: {
    displayTiers?: CanvasImageDisplayTiers | null;
    previewImageUrl?: string;
    referenceImageUrl?: string | null;
  } = {}
): CanvasNode {
  const original = `file:///original-${id}.jpg`;
  return {
    id,
    type: CANVAS_NODE_TYPES.exportImage,
    position,
    width: size,
    height: size,
    data: {
      imageUrl: original,
      previewImageUrl: options.previewImageUrl ?? `file:///preview-${id}.jpg`,
      referenceImageUrl: options.referenceImageUrl ?? null,
      displayTiers: options.displayTiers ?? null,
      aspectRatio: '1:1',
    },
  };
}

/** Legacy pipeline: the preview step kept the original, so the node has a single source. */
function singleSourceLegacyNode(
  id: string,
  position: { x: number; y: number },
  size: number
): CanvasNode {
  const original = `file:///original-${id}.jpg`;
  return imageNode(id, position, size, {
    previewImageUrl: original,
    referenceImageUrl: original,
  });
}

function neighbors(count: number): CanvasNode[] {
  return Array.from({ length: count }, (_, index) => singleSourceLegacyNode(
    `neighbor-${index}`,
    { x: -130, y: index * 100 },
    120
  ));
}

/** Mirrors the intrinsic-size lookup Canvas.tsx builds from loaded `.react-flow__node img`s. */
function loadedPixels(map: Record<string, number>) {
  return (url: string) => map[url];
}

describe('canvas image budget for legacy nodes (L10)', () => {
  it('prices single-source legacy images by their loaded pixels so the zoomed image upgrades', () => {
    const focus = imageNode('focus', { x: 0, y: 0 }, 400);
    const assigned = assignCanvasImageDisplayUrls({
      nodes: [focus, ...neighbors(2)],
      viewport: ZOOMED_VIEWPORT,
      viewportSize: VIEWPORT_SIZE,
      devicePixelRatio: DPR,
      focusPoint: { x: 400, y: 400 },
      loadedImagePixels: loadedPixels({
        'file:///original-neighbor-0.jpg': 2048 * 2048,
        'file:///original-neighbor-1.jpg': 2048 * 2048,
      }),
    });

    expect(assigned.focus).toBe('file:///original-focus.jpg');
  });

  it('keeps the 16 MP estimate when the displayed <img> is not measured yet', () => {
    // Same scene as above, but the DOM scan found no complete image (first settle
    // after a project opens, or a src that never matched the tier URL).
    const focus = imageNode('focus', { x: 0, y: 0 }, 400);
    const nodes = [focus, ...neighbors(2)];
    const assigned = assignCanvasImageDisplayUrls({
      nodes,
      viewport: ZOOMED_VIEWPORT,
      viewportSize: VIEWPORT_SIZE,
      devicePixelRatio: DPR,
      focusPoint: { x: 400, y: 400 },
      loadedImagePixels: () => undefined,
    });

    // Two unmetered single-source images still charge 2 x 16 MP and block the upgrade.
    expect(assigned.focus).toBe('file:///preview-focus.jpg');
    expect(assigned.focus).toBe(
      assignCanvasImageDisplayUrls({
        nodes,
        viewport: ZOOMED_VIEWPORT,
        viewportSize: VIEWPORT_SIZE,
        devicePixelRatio: DPR,
        focusPoint: { x: 400, y: 400 },
      }).focus
    );
  });

  it('charges a single-source image that is larger than the fallback estimate by its real size', () => {
    const focus = imageNode('focus', { x: 0, y: 0 }, 400);
    const assigned = assignCanvasImageDisplayUrls({
      nodes: [focus, ...neighbors(1)],
      viewport: ZOOMED_VIEWPORT,
      viewportSize: VIEWPORT_SIZE,
      devicePixelRatio: DPR,
      focusPoint: { x: 400, y: 400 },
      loadedImagePixels: loadedPixels({ 'file:///original-neighbor-0.jpg': 5000 * 5000 }),
    });

    // 1.05 MP (focus preview) + 25 MP (loaded neighbor) + 15 MP delta > 32 MP.
    expect(assigned.focus).toBe('file:///preview-focus.jpg');
  });

  it('ignores loaded pixels for multi-tier nodes, whose base tier has its own cost', () => {
    const nodes = ['a', 'b'].map((id, index) => imageNode(
      id,
      { x: index * 400, y: 0 },
      400,
      { displayTiers: buildTiers(id) }
    ));
    const input = {
      nodes,
      viewport: { x: 0, y: 0, zoom: 2.5 },
      viewportSize: VIEWPORT_SIZE,
      devicePixelRatio: DPR,
    };
    const withMeasuredDom = assignCanvasImageDisplayUrls({
      ...input,
      // A loaded 4096px original behind the 512 tier must not change its base cost.
      loadedImagePixels: loadedPixels({
        'file:///tier-a-512.jpg': 4096 * 4096,
        'file:///tier-b-512.jpg': 4096 * 4096,
      }),
    });

    expect(withMeasuredDom).toEqual(assignCanvasImageDisplayUrls(input));
    expect(withMeasuredDom.a).toBe('file:///tier-a-2048.jpg');
    expect(withMeasuredDom.b).toBe('file:///tier-b-2048.jpg');
  });

  it('upgrades the focus when its measured top tier fits next to four legacy neighbours', () => {
    const focus = imageNode('focus', { x: 0, y: 0 }, 400);
    const input = {
      nodes: [focus, ...neighbors(4)],
      viewport: ZOOMED_VIEWPORT,
      viewportSize: VIEWPORT_SIZE,
      devicePixelRatio: DPR,
      focusPoint: { x: 400, y: 400 },
    };
    const neighborsPixels = {
      'file:///original-neighbor-0.jpg': 2048 * 2048,
      'file:///original-neighbor-1.jpg': 2048 * 2048,
      'file:///original-neighbor-2.jpg': 2048 * 2048,
      'file:///original-neighbor-3.jpg': 2048 * 2048,
    };

    // 16.8 MP + 16 MP does not fit, but 16.8 MP + 9 MP does.
    expect(CANVAS_IMAGE_DECODE_BUDGET_PIXELS).toBe(32_000_000);
    expect(assignCanvasImageDisplayUrls({ ...input, loadedImagePixels: loadedPixels(neighborsPixels) }).focus)
      .toBe('file:///preview-focus.jpg');
    expect(assignCanvasImageDisplayUrls({
      ...input,
      loadedImagePixels: loadedPixels({ ...neighborsPixels, 'file:///original-focus.jpg': 3000 * 3000 }),
    }).focus).toBe('file:///original-focus.jpg');
  });
});
