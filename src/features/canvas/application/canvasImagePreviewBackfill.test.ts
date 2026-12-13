import { describe, expect, it } from 'vitest';

import {
  CANVAS_NODE_TYPES,
  type CanvasNode,
  type CanvasNodeType,
  type CanvasWorkflowNode,
} from '@/features/canvas/domain/canvasNodes';
import {
  collectCanvasImageDisplayTiersJobs,
  collectCanvasImagePreviewJobs,
  createCanvasImageDisplayTiersPatch,
  createCanvasImagePreviewPatch,
} from './canvasImagePreviewBackfill';

function createImageNode(
  id: string,
  imageUrl: string,
  previewImageUrl: string | null,
  referenceImageUrl: string | null = null
): CanvasNode {
  return {
    id,
    type: CANVAS_NODE_TYPES.upload,
    position: { x: 0, y: 0 },
    data: {
      imageUrl,
      previewImageUrl,
      referenceImageUrl,
      aspectRatio: '1:1',
    },
  };
}

describe('canvas image preview backfill', () => {
  it('collects root images whose preview is missing or still points to the original', () => {
    const original = 'file:///original.jpg';
    const nodes: CanvasWorkflowNode[] = [
      createImageNode('missing-preview', original, null),
      createImageNode('same-preview', 'file:///same.jpg', 'file:///same.jpg'),
      createImageNode(
        'ready-preview',
        'file:///ready.jpg',
        'file:///thumb.jpg',
        'file:///ready.jpg'
      ),
    ];

    expect(collectCanvasImagePreviewJobs(nodes)).toEqual([
      { kind: 'node', nodeId: 'missing-preview', imageUrl: original },
      { kind: 'node', nodeId: 'same-preview', imageUrl: 'file:///same.jpg' },
    ]);
  });

  it('collects storyboard frames that need a thumbnail and patches only that frame', () => {
    const node: CanvasNode = {
      id: 'storyboard-1',
      type: CANVAS_NODE_TYPES.storyboardSplit,
      position: { x: 0, y: 0 },
      data: {
        aspectRatio: '16:9',
        gridRows: 1,
        gridCols: 2,
        frames: [
          {
            id: 'frame-1',
            imageUrl: 'file:///frame-original.jpg',
            previewImageUrl: 'file:///frame-original.jpg',
            aspectRatio: '16:9',
            note: '',
            order: 0,
          },
          {
            id: 'frame-2',
            imageUrl: 'file:///frame-2-original.jpg',
            previewImageUrl: 'file:///frame-2-thumb.jpg',
            referenceImageUrl: 'file:///frame-2-original.jpg',
            aspectRatio: '16:9',
            note: '',
            order: 1,
          },
        ],
      },
    };

    const [job] = collectCanvasImagePreviewJobs([node]);
    expect(job).toEqual({
      kind: 'storyboardFrame',
      nodeId: 'storyboard-1',
      frameId: 'frame-1',
      imageUrl: 'file:///frame-original.jpg',
    });
    expect(createCanvasImagePreviewPatch(node, job, {
      previewImageUrl: 'file:///frame-thumb.jpg',
      referenceImageUrl: 'file:///frame-reference.jpg',
    })).toEqual({
      frames: [
        {
          id: 'frame-1',
          imageUrl: 'file:///frame-original.jpg',
          previewImageUrl: 'file:///frame-thumb.jpg',
          referenceImageUrl: 'file:///frame-reference.jpg',
          aspectRatio: '16:9',
          note: '',
          order: 0,
        },
        {
          id: 'frame-2',
          imageUrl: 'file:///frame-2-original.jpg',
          previewImageUrl: 'file:///frame-2-thumb.jpg',
          referenceImageUrl: 'file:///frame-2-original.jpg',
          aspectRatio: '16:9',
          note: '',
          order: 1,
        },
      ],
    });
  });

  it('patches a root image only while it still needs a preview', () => {
    const node = createImageNode('image-1', 'file:///original.jpg', 'file:///original.jpg');
    const [job] = collectCanvasImagePreviewJobs([node]);

    expect(createCanvasImagePreviewPatch(node, job, {
      previewImageUrl: 'file:///preview.jpg',
      referenceImageUrl: 'file:///reference.jpg',
    })).toEqual({
      previewImageUrl: 'file:///preview.jpg',
      referenceImageUrl: 'file:///reference.jpg',
    });
    expect(createCanvasImagePreviewPatch({
      ...node,
      data: {
        ...node.data,
        previewImageUrl: 'file:///existing-thumb.jpg',
        referenceImageUrl: 'file:///existing-reference.jpg',
      },
    }, job, {
      previewImageUrl: 'file:///preview.jpg',
      referenceImageUrl: 'file:///reference.jpg',
    })).toBeNull();
  });
});

function createTierNode(
  id: string,
  type: CanvasNodeType,
  data: Record<string, unknown>
): CanvasNode {
  return {
    id,
    type,
    position: { x: 0, y: 0 },
    data,
  } as CanvasNode;
}

function readyTierData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    imageUrl: 'file:///image.jpg',
    previewImageUrl: 'file:///preview.jpg',
    referenceImageUrl: 'file:///reference.jpg',
    aspectRatio: '1:1',
    ...overrides,
  };
}

describe('canvas image display tiers backfill', () => {
  it('collects a legacy node whose preview and reference still point at the original', () => {
    // Pre-L9 nodes: the preview step kept the original, so the render ladder has a
    // single tier, but the tier job is still collected and writes displayTiers.
    const original = 'file:///legacy.jpg';
    const nodes: CanvasWorkflowNode[] = [
      createTierNode('legacy', CANVAS_NODE_TYPES.upload, readyTierData({
        imageUrl: original,
        previewImageUrl: original,
        referenceImageUrl: original,
      })),
    ];

    expect(collectCanvasImagePreviewJobs(nodes)).toEqual([]);
    expect(collectCanvasImageDisplayTiersJobs(nodes)).toEqual([
      {
        kind: 'displayTiers',
        nodeId: 'legacy',
        imageUrl: original,
        previewImageUrl: original,
        referenceImageUrl: original,
      },
    ]);
  });

  it('collects image nodes whose display tiers are missing or stale', () => {
    const nodes: CanvasWorkflowNode[] = [
      createTierNode('upload', CANVAS_NODE_TYPES.upload, readyTierData()),
      createTierNode('stale', CANVAS_NODE_TYPES.imageEdit, readyTierData({
        displayTiers: { source: 'file:///replaced.jpg', tiers: [] },
      })),
      createTierNode('current', CANVAS_NODE_TYPES.exportImage, readyTierData({
        displayTiers: { source: 'file:///image.jpg', tiers: [] },
      })),
      createTierNode('text', CANVAS_NODE_TYPES.textGeneration, readyTierData()),
      createTierNode('no-image', CANVAS_NODE_TYPES.upload, readyTierData({ imageUrl: null })),
      createTierNode('generating', CANVAS_NODE_TYPES.exportImage, readyTierData({
        isGenerating: true,
      })),
      createTierNode('needs-preview', CANVAS_NODE_TYPES.upload, readyTierData({
        previewImageUrl: null,
      })),
    ];

    expect(collectCanvasImageDisplayTiersJobs(nodes)).toEqual([
      {
        kind: 'displayTiers',
        nodeId: 'upload',
        imageUrl: 'file:///image.jpg',
        previewImageUrl: 'file:///preview.jpg',
        referenceImageUrl: 'file:///reference.jpg',
      },
      {
        kind: 'displayTiers',
        nodeId: 'stale',
        imageUrl: 'file:///image.jpg',
        previewImageUrl: 'file:///preview.jpg',
        referenceImageUrl: 'file:///reference.jpg',
      },
    ]);
  });

  it('patches display tiers only while the source image is unchanged and tiers are still needed', () => {
    const node = createTierNode('node', CANVAS_NODE_TYPES.upload, readyTierData());
    const [job] = collectCanvasImageDisplayTiersJobs([node]);
    const tiers = { source: 'file:///image.jpg', tiers: [] };

    expect(createCanvasImageDisplayTiersPatch(node, job, tiers)).toEqual({ displayTiers: tiers });
    expect(createCanvasImageDisplayTiersPatch({
      ...node,
      data: { ...node.data, imageUrl: 'file:///replaced.jpg' },
    }, job, tiers)).toBeNull();
    expect(createCanvasImageDisplayTiersPatch({
      ...node,
      data: { ...node.data, displayTiers: tiers },
    }, job, tiers)).toBeNull();
  });
});
