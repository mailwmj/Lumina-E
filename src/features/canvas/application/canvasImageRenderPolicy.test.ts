import { describe, expect, it } from 'vitest';

import {
  CANVAS_NODE_TYPES,
  type CanvasImageDisplayTiers,
  type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import {
  CANVAS_IMAGE_DECODE_BUDGET_PIXELS,
  assignCanvasImageDisplayUrls,
  resolveCanvasImageTierLadder,
  needsNativePreview,
} from './canvasImageRenderPolicy';

function buildStandardTiers(
  id: string,
  edges: readonly number[] = [512, 1024, 2048, 4096],
  source = `file:///original-${id}.jpg`
): CanvasImageDisplayTiers {
  return {
    source,
    tiers: edges.map((edge, index) => ({
      edge,
      url: index === edges.length - 1 ? source : `file:///tier-${id}-${edge}.jpg`,
      width: edge,
      height: edge,
    })),
  };
}

function createImageNode(
  id: string,
  position: { x: number; y: number },
  size: { width: number; height: number },
  options: {
    imageUrl?: string | null;
    previewImageUrl?: string | null;
    referenceImageUrl?: string | null;
    displayTiers?: CanvasImageDisplayTiers | null;
    aspectRatio?: string;
    zIndex?: number;
    parentId?: string;
    type?: typeof CANVAS_NODE_TYPES.upload
      | typeof CANVAS_NODE_TYPES.imageEdit
      | typeof CANVAS_NODE_TYPES.exportImage;
  } = {}
): CanvasNode {
  const imageUrl = options.imageUrl === undefined ? `file:///original-${id}.jpg` : options.imageUrl;
  const previewImageUrl = options.previewImageUrl === undefined
    ? `file:///preview-${id}.jpg`
    : options.previewImageUrl;
  return {
    id,
    type: options.type ?? CANVAS_NODE_TYPES.exportImage,
    position,
    width: size.width,
    height: size.height,
    zIndex: options.zIndex,
    parentId: options.parentId,
    data: {
      imageUrl,
      previewImageUrl,
      referenceImageUrl: options.referenceImageUrl ?? null,
      displayTiers: options.displayTiers ?? null,
      aspectRatio: options.aspectRatio ?? '1:1',
    },
  };
}

describe('canvas image render policy', () => {
  it('defers legacy originals until a preview or a validated tier is available', () => {
    const imageUrl = 'file:///original.jpg';
    expect(needsNativePreview({ imageUrl })).toBe(true);
    expect(needsNativePreview({ imageUrl, previewImageUrl: imageUrl })).toBe(true);
    expect(needsNativePreview({ imageUrl, previewImageUrl: '/preview.jpg' })).toBe(false);
    expect(needsNativePreview({ imageUrl, previewImageUrl: imageUrl, referenceImageUrl: imageUrl })).toBe(false);
    expect(needsNativePreview({ imageUrl, displayTiers: buildStandardTiers('n', [512], imageUrl) })).toBe(false);
  });

  it('does not schedule any tier of a blocked source and accepts its replacement', () => {
    const source = {
      imageUrl: '/large.png',
      previewImageUrl: '/preview.png',
      imagePreviewBlockedFor: '/large.png',
      displayTiers: buildStandardTiers('large', [512, 1024], '/large.png'),
    };
    expect(resolveCanvasImageTierLadder(source)).toEqual([]);
    expect(resolveCanvasImageTierLadder({ ...source, imageUrl: '/ok.png', previewImageUrl: null }))
      .toMatchObject([{ url: '/ok.png' }]);
  });

  it('(a) assigns the lowest tier to all 60 nodes in an overview (~200 physical px each)', () => {
    const nodes = Array.from({ length: 60 }, (_, index) => {
      const col = index % 10;
      const row = Math.floor(index / 10);
      const id = `n-${index}`;
      return createImageNode(
        id,
        { x: col * 380, y: row * 380 },
        { width: 340, height: 340 },
        { displayTiers: buildStandardTiers(id, [512, 1024, 2000]) }
      );
    });

    // 340 * 0.3 * 2 = 204 physical px; 10*380 = 3800 flow width -> 1140 CSS px fits in 1600x1000
    const assigned = assignCanvasImageDisplayUrls({
      nodes,
      viewport: { x: 0, y: 0, zoom: 0.3 },
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
    });

    expect(Object.keys(assigned)).toHaveLength(60);
    for (const node of nodes) {
      expect(assigned[node.id]).toBe(`file:///tier-${node.id}-512.jpg`);
    }
  });

  it('(b) assigns top tier to a 340x340 node centered at zoom 5 even though it overflows 1000x600 viewport', () => {
    // Centered at (500, 300) screen: node occupies screen [-350..1350, -550..1150] (visible ratio < 25%).
    const node = createImageNode(
      'hero',
      { x: 0, y: 0 },
      { width: 340, height: 340 },
      { displayTiers: buildStandardTiers('hero', [512, 1024, 2048, 4096]) }
    );

    const assigned = assignCanvasImageDisplayUrls({
      nodes: [node],
      viewport: { x: 500 - 170 * 5, y: 300 - 170 * 5, zoom: 5 },
      viewportSize: { width: 1000, height: 600 },
      devicePixelRatio: 2,
    });

    expect(assigned.hero).toBe('file:///original-hero.jpg');
  });

  it('(c) assigns >= 2048 tier to all 3 side-by-side 384x384 nodes at ~1258 physical px', () => {
    const nodes = ['a', 'b', 'c'].map((id, index) => createImageNode(
      id,
      { x: index * 400, y: 0 },
      { width: 384, height: 384 },
      { displayTiers: buildStandardTiers(id, [512, 1024, 2048, 4096]) }
    ));

    // 384 * 1.638 * 2 ≈ 1258 physical px; 3 * 2048² ≈ 12.6MP <= 32MP budget.
    const assigned = assignCanvasImageDisplayUrls({
      nodes,
      viewport: { x: 0, y: 0, zoom: 1.638 },
      viewportSize: { width: 2200, height: 1000 },
      devicePixelRatio: 2,
    });

    expect(assigned).toEqual({
      a: 'file:///tier-a-2048.jpg',
      b: 'file:///tier-b-2048.jpg',
      c: 'file:///tier-c-2048.jpg',
    });
  });

  it('picks 1024 at exact demand <= 1024 and upgrades immediately above 1024', () => {
    const exact = createImageNode(
      'exact',
      { x: 0, y: 0 },
      { width: 512, height: 512 },
      { displayTiers: buildStandardTiers('exact', [512, 1024, 2048]) }
    );
    const slightlyAbove = createImageNode(
      'above',
      { x: 600, y: 0 },
      { width: 512.5, height: 512.5 },
      { displayTiers: buildStandardTiers('above', [512, 1024, 2048]) }
    );

    const assigned = assignCanvasImageDisplayUrls({
      nodes: [exact, slightlyAbove],
      viewport: { x: 0, y: 0, zoom: 1 },
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
    });

    // exact: 512 * 1 * 2 = 1024 -> 1024 tier; above: 512.5 * 1 * 2 = 1025 -> 2048 tier.
    expect(assigned.exact).toBe('file:///tier-exact-1024.jpg');
    expect(assigned.above).toBe('file:///original-above.jpg');
  });

  it('(d) upgrades higher-priority nodes first and degrades lower-priority ones within pixel budget', () => {
    const make = (id: string, x: number) => createImageNode(
      id,
      { x, y: 0 },
      { width: 600, height: 600 },
      { displayTiers: buildStandardTiers(id, [512, 1024, 2048, 4096]) }
    );
    // Demand = 600 * 3 * 2 = 3600 -> ideal is 4096 (16,777,216 px) for all three.
    // Costs: 512²=262,144; 1024²=1,048,576; 2048²=4,194,304; 4096²=16,777,216.
    // Budget = 21,500,000 -> base = 3*262,144 = 786,432.
    // high -> 4096 (+16,515,072 => 17,301,504);
    // mid  -> 2048 (+3,932,160 => 21,233,664, 4096 would exceed);
    // low  -> stays 512 (1024 would be 22,020,096 > 21,500,000).
    const high = make('high', 0);
    const mid = make('mid', 600);
    const low = make('low', 1200);
    const budget = 21_500_000;

    const assigned = assignCanvasImageDisplayUrls({
      nodes: [low, mid, high],
      viewport: { x: 0, y: 0, zoom: 3 },
      viewportSize: { width: 6000, height: 2000 },
      devicePixelRatio: 2,
      focusPoint: { x: 100, y: 100 },
      budgetPixels: budget,
    });

    expect(assigned).toEqual({
      high: 'file:///original-high.jpg',
      mid: 'file:///tier-mid-2048.jpg',
      low: 'file:///tier-low-512.jpg',
    });

    const costByUrl = new Map([
      ['file:///original-high.jpg', 4096 * 4096],
      ['file:///tier-mid-2048.jpg', 2048 * 2048],
      ['file:///tier-low-512.jpg', 512 * 512],
    ]);
    const totalCost = Object.values(assigned).reduce((sum, url) => sum + (costByUrl.get(url) ?? 0), 0);
    expect(totalCost).toBeLessThanOrEqual(budget);

    // Even when base costs alone exceed a tiny budget, every visible node still gets its lowest tier.
    const fallbackAssigned = assignCanvasImageDisplayUrls({
      nodes: [high, mid, low],
      viewport: { x: 0, y: 0, zoom: 3 },
      viewportSize: { width: 6000, height: 2000 },
      devicePixelRatio: 2,
      budgetPixels: 100_000,
    });
    expect(fallbackAssigned).toEqual({
      high: 'file:///tier-high-512.jpg',
      mid: 'file:///tier-mid-512.jpg',
      low: 'file:///tier-low-512.jpg',
    });
  });

  it('(e) falls back to preview/top ladder when displayTiers is absent or source is stale', () => {
    const plain = createImageNode(
      'plain',
      { x: 0, y: 0 },
      { width: 512, height: 512 },
      { referenceImageUrl: 'file:///ref-plain.jpg' }
    );
    const stale = createImageNode(
      'stale',
      { x: 600, y: 0 },
      { width: 512, height: 512 },
      {
        imageUrl: 'file:///new-stale.jpg',
        previewImageUrl: 'file:///preview-stale.jpg',
        displayTiers: buildStandardTiers('stale', [512, 1024, 2048], 'file:///old-stale.jpg'),
      }
    );

    // Demand = 512 * 1 * 2 = 1024 -> stays on preview (1024).
    const atThreshold = assignCanvasImageDisplayUrls({
      nodes: [plain, stale],
      viewport: { x: 0, y: 0, zoom: 1 },
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
    });
    expect(atThreshold).toEqual({
      plain: 'file:///preview-plain.jpg',
      stale: 'file:///preview-stale.jpg',
    });

    // Demand = 512 * 1.1 * 2 = 1126.4 > 1024 -> upgrades to top (referenceImageUrl || imageUrl).
    const zoomed = assignCanvasImageDisplayUrls({
      nodes: [plain, stale],
      viewport: { x: 0, y: 0, zoom: 1.1 },
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
    });
    expect(zoomed).toEqual({
      plain: 'file:///ref-plain.jpg',
      stale: 'file:///new-stale.jpg',
    });

    // Deduplicated single-tier fallbacks and unknown tier dimension cost fallback (edge²).
    expect(resolveCanvasImageTierLadder({
      imageUrl: 'file:///same.jpg',
      previewImageUrl: 'file:///same.jpg',
    })).toEqual([{ url: 'file:///same.jpg', edge: null, costPixels: 16_000_000 }]);

    expect(resolveCanvasImageTierLadder({
      imageUrl: null,
      previewImageUrl: 'file:///only-preview.jpg',
    })).toEqual([{ url: 'file:///only-preview.jpg', edge: 1024, costPixels: 1024 * 1024 }]);

    expect(resolveCanvasImageTierLadder({
      imageUrl: 'file:///orig.jpg',
      referenceImageUrl: 'file:///ref.jpg',
      displayTiers: {
        source: 'file:///orig.jpg',
        tiers: [{ edge: 512, url: 'file:///512.jpg', width: 0, height: 0 }],
      },
    })).toEqual([{ url: 'file:///512.jpg', edge: 512, costPixels: 512 * 512 }]);
  });

  it.each([
    {
      kind: 'with tiers',
      displayTiers: buildStandardTiers('focus'),
      overviewUrl: 'file:///tier-focus-512.jpg',
      zoomedUrl: 'file:///tier-focus-2048.jpg',
    },
    {
      kind: 'without tiers',
      displayTiers: null,
      overviewUrl: 'file:///preview-focus.jpg',
      zoomedUrl: 'file:///original-focus.jpg',
    },
  ])('upgrades the zoomed image $kind next to small legacy originals', ({ displayTiers, overviewUrl, zoomedUrl }) => {
    const focus = createImageNode('focus', { x: 0, y: 0 }, { width: 400, height: 400 }, { displayTiers });
    const neighbors = [0, 1].map((index) => {
      const id = `neighbor-${index}`;
      const url = `file:///original-${id}.jpg`;
      // The legacy preview pipeline kept the original when it did not need resizing.
      return createImageNode(id, { x: -130, y: index * 160 }, { width: 120, height: 120 }, {
        previewImageUrl: url, referenceImageUrl: url,
      });
    });
    const loadedSizes = new Map([
      ['file:///original-neighbor-0.jpg', 1024 * 1024],
      ['file:///original-neighbor-1.jpg', 1024 * 1024],
    ]);
    const loadedImagePixels = (url: string) => loadedSizes.get(url);
    const input = {
      nodes: [focus, ...neighbors],
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
      focusPoint: { x: 400, y: 400 },
      loadedImagePixels,
    };
    const overview = assignCanvasImageDisplayUrls({ ...input, viewport: { x: 400, y: 100, zoom: 0.5 } });
    expect(overview.focus).toBe(overviewUrl);

    // At rest after zoom: 400 * 2.5 * 2 = 2000 physical pixels on the focus image.
    const zoomedInput = { ...input, viewport: { x: 350, y: 0, zoom: 2.5 } };
    expect(assignCanvasImageDisplayUrls(zoomedInput)).toEqual({
      focus: zoomedUrl,
      'neighbor-0': 'file:///original-neighbor-0.jpg',
      'neighbor-1': 'file:///original-neighbor-1.jpg',
    });
    expect(assignCanvasImageDisplayUrls({ ...zoomedInput, loadedImagePixels: undefined }).focus).toBe(overviewUrl);
    expect(assignCanvasImageDisplayUrls({ ...zoomedInput, loadedImagePixels: () => 4000 * 4000 }).focus).toBe(overviewUrl);
  });

  it('(f) excludes offscreen and non-image nodes from assignment', () => {
    const visible = createImageNode('visible', { x: 0, y: 0 }, { width: 300, height: 300 });
    const offscreen = createImageNode('offscreen', { x: 2000, y: 0 }, { width: 300, height: 300 });
    const textNode: CanvasNode = {
      id: 'text-1',
      type: CANVAS_NODE_TYPES.textAnnotation,
      position: { x: 0, y: 0 },
      width: 300,
      height: 300,
      data: { content: 'note' },
    };

    const assigned = assignCanvasImageDisplayUrls({
      nodes: [visible, offscreen, textNode],
      viewport: { x: 0, y: 0, zoom: 1 },
      viewportSize: { width: 1000, height: 800 },
    });

    expect(Object.keys(assigned)).toEqual(['visible']);
  });

  it('(g) reflects devicePixelRatio 2 vs 1 in tier selection', () => {
    const node = createImageNode(
      'dpr-node',
      { x: 0, y: 0 },
      { width: 600, height: 600 },
      { displayTiers: buildStandardTiers('dpr-node', [512, 1024, 2048]) }
    );

    const dpr1 = assignCanvasImageDisplayUrls({
      nodes: [node],
      viewport: { x: 0, y: 0, zoom: 1 },
      viewportSize: { width: 1000, height: 800 },
      devicePixelRatio: 1,
    });
    const dpr2 = assignCanvasImageDisplayUrls({
      nodes: [node],
      viewport: { x: 0, y: 0, zoom: 1 },
      viewportSize: { width: 1000, height: 800 },
      devicePixelRatio: 2,
    });

    // DPR 1: 600 -> 1024 tier; DPR 2: 1200 -> 2048 top tier.
    expect(dpr1['dpr-node']).toBe('file:///tier-dpr-node-1024.jpg');
    expect(dpr2['dpr-node']).toBe('file:///original-dpr-node.jpg');
  });

  it('(h) prioritizes preferredNodeId, then topmost node under focusPoint, then distance and screen area', () => {
    // Base cost for 3 previews is 3,145,728; one fallback upgrade brings total to 18,097,152, two to 33,048,576.
    const baseBudget = 20_000_000;
    const bottom = createImageNode('bottom', { x: 100, y: 100 }, { width: 600, height: 600 }, { zIndex: 1 });
    const top = createImageNode('top', { x: 100, y: 100 }, { width: 600, height: 600 }, { zIndex: 5 });
    const preferred = createImageNode('preferred', { x: 800, y: 100 }, { width: 600, height: 600 });

    // focusPoint hits both bottom & top; top wins over bottom by zIndex.
    const byPoint = assignCanvasImageDisplayUrls({
      nodes: [bottom, top, preferred],
      viewport: { x: 0, y: 0, zoom: 1 },
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
      focusPoint: { x: 200, y: 200 },
      budgetPixels: baseBudget,
    });
    expect(byPoint.top).toBe('file:///original-top.jpg');
    expect(byPoint.bottom).toBe('file:///preview-bottom.jpg');

    // preferredNodeId overrides focusPoint.
    const byPreferred = assignCanvasImageDisplayUrls({
      nodes: [bottom, top, preferred],
      viewport: { x: 0, y: 0, zoom: 1 },
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
      focusPoint: { x: 200, y: 200 },
      preferredNodeId: 'preferred',
      budgetPixels: baseBudget,
    });
    expect(byPreferred.preferred).toBe('file:///original-preferred.jpg');
    expect(byPreferred.top).toBe('file:///preview-top.jpg');

    // Equal distance from viewport center (both centered at 500,500) and both > 1024 demand -> larger screen area wins.
    const small = createImageNode('small', { x: 225, y: 225 }, { width: 550, height: 550 });
    const large = createImageNode('large', { x: 150, y: 150 }, { width: 700, height: 700 });
    const byArea = assignCanvasImageDisplayUrls({
      nodes: [small, large],
      viewport: { x: 0, y: 0, zoom: 1 },
      viewportSize: { width: 1000, height: 1000 },
      devicePixelRatio: 2,
      budgetPixels: baseBudget,
    });
    expect(byArea.large).toBe('file:///original-large.jpg');
    expect(byArea.small).toBe('file:///preview-small.jpg');
  });

  it('uses object-contain dimensions and group absolute positions', () => {
    const group: CanvasNode = {
      id: 'group-1',
      type: CANVAS_NODE_TYPES.group,
      position: { x: 100, y: 100 },
      width: 800,
      height: 800,
      data: { label: 'Group' },
    };
    // 600x200 node with 1:1 image -> contained image is 200x200 -> demand at zoom 2, DPR 2 = 800 <= 1024.
    const letterboxed = createImageNode(
      'letterboxed',
      { x: 50, y: 50 },
      { width: 600, height: 200 },
      {
        aspectRatio: '1:1',
        parentId: group.id,
        displayTiers: buildStandardTiers('letterboxed', [512, 1024, 2048]),
      }
    );

    expect(CANVAS_IMAGE_DECODE_BUDGET_PIXELS).toBe(32_000_000);
    const assigned = assignCanvasImageDisplayUrls({
      nodes: [group, letterboxed],
      viewport: { x: 0, y: 0, zoom: 2 },
      viewportSize: { width: 1600, height: 1000 },
      devicePixelRatio: 2,
    });
    expect(assigned.letterboxed).toBe('file:///tier-letterboxed-1024.jpg');
  });
});
