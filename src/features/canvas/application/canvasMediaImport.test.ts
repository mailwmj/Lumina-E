import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CANVAS_NODE_TYPES, type CanvasNodeData } from '@/features/canvas/domain/canvasNodes';
import {
  CANVAS_MEDIA_IMPORT_GAP,
  CANVAS_MEDIA_IMPORT_ROW_WIDTH,
  classifyCanvasMediaPath,
  createCanvasMediaImportDialogFilters,
  getCanvasMediaFileName,
  layoutCanvasMediaImportNodes,
  partitionDroppedCanvasFiles,
  prepareCanvasMediaImportBatch,
  type PreparedCanvasMediaImport,
} from './canvasMediaImport';

const mediaMocks = vi.hoisted(() => ({
  convertAudioToMp3: vi.fn(),
  convertVideoToMp4: vi.fn(),
  prepareNodeImage: vi.fn(),
}));

vi.mock('@/commands/media', () => ({
  convertAudioToMp3: mediaMocks.convertAudioToMp3,
  convertVideoToMp4: mediaMocks.convertVideoToMp4,
}));

vi.mock('@/features/canvas/application/imageData', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/canvas/application/imageData')>()),
  prepareNodeImage: mediaMocks.prepareNodeImage,
}));

function item(
  path: string,
  type: PreparedCanvasMediaImport['type'],
  width: number,
  height: number,
): PreparedCanvasMediaImport {
  return {
    path,
    fileName: getCanvasMediaFileName(path),
    type,
    data: {} as Partial<CanvasNodeData>,
    size: { width, height },
  };
}

describe('canvas media import', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mediaMocks.prepareNodeImage.mockResolvedValue({
      imageUrl: '/projects/p1/uploads/photo.png',
      previewImageUrl: '/projects/p1/uploads/photo_preview.jpg',
      referenceImageUrl: '/projects/p1/uploads/photo_ref.jpg',
      aspectRatio: '4:3',
    });
  });

  it('classifies supported local paths by extension regardless of case', () => {
    expect(classifyCanvasMediaPath('/tmp/photo.PNG')).toBe('image');
    expect(classifyCanvasMediaPath('/tmp/clip.MOV')).toBe('video');
    expect(classifyCanvasMediaPath('/tmp/voice.m4a')).toBe('audio');
    expect(classifyCanvasMediaPath('/tmp/archive.zip')).toBeNull();
  });

  it('derives display file names from native paths and file URLs', () => {
    expect(getCanvasMediaFileName('/Users/example/my%20photo.png')).toBe('my photo.png');
    expect(getCanvasMediaFileName('C:\\media\\clip.mp4')).toBe('clip.mp4');
  });

  it('lays mixed media out in rows using actual dimensions without overlap', () => {
    const origin = { x: 100, y: 200 };
    const nodes = layoutCanvasMediaImportNodes([
      item('/tmp/photo.png', CANVAS_NODE_TYPES.upload, 384, 288),
      item('/tmp/voice.mp3', CANVAS_NODE_TYPES.audioUpload, 200, 120),
      item('/tmp/clip.mp4', CANVAS_NODE_TYPES.videoUpload, 200, 120),
      item('/tmp/panorama.png', CANVAS_NODE_TYPES.upload, 700, 180),
    ], origin);

    expect(nodes.map(({ position }) => position)).toEqual([
      { x: 100, y: 200 },
      { x: 524, y: 200 },
      { x: 764, y: 200 },
      { x: 100, y: 528 },
    ]);
    expect(nodes[3].position.y).toBe(origin.y + 288 + CANVAS_MEDIA_IMPORT_GAP);
    expect(nodes[3].position.x).toBe(origin.x);
    expect(nodes[2].position.x + nodes[2].width + CANVAS_MEDIA_IMPORT_GAP - origin.x)
      .toBeLessThanOrEqual(CANVAS_MEDIA_IMPORT_ROW_WIDTH);
  });

  it('only includes image filters in the file picker dialog', () => {
    const filters = createCanvasMediaImportDialogFilters({ images: 'Images' });
    expect(filters).toHaveLength(1);
    expect(filters[0]?.name).toBe('Images');
    expect(filters[0]?.extensions).toContain('png');
    expect(filters[0]?.extensions).not.toContain('mp4');
    expect(filters[0]?.extensions).not.toContain('mp3');
  });

  it('blocks audio and video paths during file import without creating audioUpload/videoUpload nodes', async () => {
    const result = await prepareCanvasMediaImportBatch(
      ['/tmp/photo.png', '/tmp/voice.mp3', '/tmp/clip.mp4'],
      'p1',
      true,
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.type).toBe(CANVAS_NODE_TYPES.upload);
    expect(result.unsupportedAudioVideoPaths).toEqual(['/tmp/voice.mp3', '/tmp/clip.mp4']);
    expect(result.failures).toEqual([]);
    expect(mediaMocks.convertAudioToMp3).not.toHaveBeenCalled();
    expect(mediaMocks.convertVideoToMp4).not.toHaveBeenCalled();
  });

  it('partitions dropped files into image files and unsupported audio/video files', () => {
    const img = { name: 'a.png', type: 'image/png' } as File;
    const audio = { name: 'b.mp3', type: 'audio/mpeg' } as File;
    const video = { name: 'c.mp4', type: 'video/mp4' } as File;
    const videoByExt = { name: 'd.mkv', type: '' } as File;

    const partitioned = partitionDroppedCanvasFiles([img, audio, video, videoByExt]);
    expect(partitioned.imageFiles).toEqual([img]);
    expect(partitioned.unsupportedAudioVideoFiles).toEqual([audio, video, videoByExt]);
  });
});
