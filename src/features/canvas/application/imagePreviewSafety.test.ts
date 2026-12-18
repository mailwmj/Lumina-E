import { afterEach, expect, it } from 'vitest';

import i18n from '@/i18n';
import { CANVAS_NODE_TYPES, type CanvasNode } from '../domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import {
  collectCanvasImageDisplayTiersJobs,
  collectCanvasImagePreviewJobs,
  createBlockedPreviewPatch,
} from './canvasImagePreviewBackfill';
import { completeImageGenerationResult } from './completeImageGenerationResult';
import { formatCanvasMediaImportFailures } from './canvasMediaImport';
import { isPermanentImageFailure, prepareNodeImageFromFile } from './imageData';

afterEach(() => useCanvasStore.getState().setCanvasData([], []));

it('rejects over-budget uploads before reading the file for IPC or Base64', async () => {
  const chunk = new Blob([new Uint8Array(1024 * 1024)]);
  const file = new File([...Array<Blob>(64).fill(chunk), 'x'], 'large.png', { type: 'image/png' });

  await expect(prepareNodeImageFromFile(file, 1024, 'project')).rejects.toThrow('image_resource_limit');
});

it('keeps a generated original available after preview failure without scheduling it for decoding again', () => {
  const imageUrl = '/project/original.png';
  useCanvasStore.getState().setCanvasData([{
    id: 'output',
    type: CANVAS_NODE_TYPES.exportImage,
    position: { x: 0, y: 0 },
    data: { imageUrl: null, aspectRatio: '1:1', isGenerating: true, generationJobId: 'job' },
  }], []);
  completeImageGenerationResult('output', { imageUrl, previewImageUrl: null, referenceImageUrl: null });
  const { nodes } = useCanvasStore.getState();
  expect(nodes[0].data).toMatchObject({
    imageUrl, imagePreviewBlockedFor: imageUrl, previewImageUrl: null,
    referenceImageUrl: null, isGenerating: false, generationJobId: null, generationError: null,
  });
  expect(collectCanvasImagePreviewJobs(nodes)).toEqual([]);
  expect(collectCanvasImageDisplayTiersJobs(nodes)).toEqual([]);

  useCanvasStore.getState().updateNodeData('output', { imageUrl: '/project/replacement.png' });
  expect(collectCanvasImagePreviewJobs(useCanvasStore.getState().nodes)).toEqual([
    { kind: 'node', nodeId: 'output', imageUrl: '/project/replacement.png' },
  ]);
});

it('skips isolated display tiers and storyboard frames when backfill starts again', () => {
  const imageUrl = '/project/large.png';
  const nodes: CanvasNode[] = [
    {
      id: 'upload',
      type: CANVAS_NODE_TYPES.upload,
      position: { x: 0, y: 0 },
      data: {
        imageUrl, previewImageUrl: imageUrl, referenceImageUrl: imageUrl,
        aspectRatio: '1:1',
      },
    },
    {
      id: 'story',
      type: CANVAS_NODE_TYPES.storyboardSplit,
      position: { x: 0, y: 0 },
      data: {
        gridRows: 1, gridCols: 2, aspectRatio: '2:1',
        frames: [
          { id: 'big', imageUrl, note: '', order: 0 },
          { id: 'small', imageUrl: '/project/small.png', note: '', order: 1 },
        ],
      },
    },
  ];
  const [tierJob] = collectCanvasImageDisplayTiersJobs(nodes);
  const [previewJob] = collectCanvasImagePreviewJobs(nodes);
  useCanvasStore.getState().setCanvasData(nodes, []);
  for (const job of [tierJob, previewJob]) {
    const node = nodes.find((item) => item.id === job.nodeId)!;
    const patch = createBlockedPreviewPatch(node, job);
    expect(patch).not.toBeNull();
    useCanvasStore.getState().updateNodeDataWithoutHistory(node.id, patch!);
  }
  const updated = useCanvasStore.getState().nodes;
  expect(collectCanvasImageDisplayTiersJobs(updated)).toEqual([]);
  expect(collectCanvasImagePreviewJobs(updated)).toEqual([
    { kind: 'storyboardFrame', nodeId: 'story', frameId: 'small', imageUrl: '/project/small.png' },
  ]);
});

it('ignores late failures from a previous image and distinguishes rejection from transient failures', () => {
  const imageUrl = '/project/before.png';
  const upload: CanvasNode = {
    id: 'upload',
    type: CANVAS_NODE_TYPES.upload,
    position: { x: 0, y: 0 },
    data: { imageUrl: '/project/after.png', aspectRatio: '1:1' },
  };
  expect(createBlockedPreviewPatch(upload, { kind: 'node', nodeId: upload.id, imageUrl })).toBeNull();
  expect(isPermanentImageFailure('image_decode_failed: invalid data')).toBe(true);
  expect(isPermanentImageFailure('image_resource_limit')).toBe(true);
  expect(isPermanentImageFailure('Failed to download remote image')).toBe(false);
});

it('shows the input limit hint for raw and local errors without exposing directory paths', () => {
  const translate = i18n.getFixedT('en');
  for (const error of ['image_resource_limit', new Error('image_resource_limit')]) {
    const message = formatCanvasMediaImportFailures(translate, [{ path: '/private/big.png', error }]);
    expect(message).toContain('big.png');
    expect(message).not.toContain('/private');
    expect(message).toContain('Resize or compress');
  }
});
