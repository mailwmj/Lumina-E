import type { TFunction } from 'i18next';
import {
  CANVAS_NODE_TYPES,
  EXPORT_RESULT_NODE_DEFAULT_WIDTH,
  EXPORT_RESULT_NODE_LAYOUT_HEIGHT,
  EXPORT_RESULT_NODE_MIN_HEIGHT,
  EXPORT_RESULT_NODE_MIN_WIDTH,
  type CanvasNodeData,
  type CanvasNodeType,
} from '@/features/canvas/domain/canvasNodes';
import {
  CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
  isImageResourceLimit,
  prepareNodeImage,
} from '@/features/canvas/application/imageData';
import { resolveFittedImageNodeSize, type ImageNodeSize } from '@/features/canvas/application/imageNodeSizing';

const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif'];
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', 'mpeg', 'mpg'];
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac'];

const imageExtensionSet = new Set<string>(IMAGE_EXTENSIONS);
const videoExtensionSet = new Set<string>(VIDEO_EXTENSIONS);
const audioExtensionSet = new Set<string>(AUDIO_EXTENSIONS);

const IMAGE_IMPORT_TARGET_SIZE = {
  width: EXPORT_RESULT_NODE_DEFAULT_WIDTH,
  height: EXPORT_RESULT_NODE_LAYOUT_HEIGHT,
};
const IMAGE_IMPORT_MIN_SIZE = {
  minWidth: EXPORT_RESULT_NODE_MIN_WIDTH,
  minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT,
};

export const CANVAS_MEDIA_IMPORT_GAP = 40;
export const CANVAS_MEDIA_IMPORT_ROW_WIDTH = 1440;
const DEFAULT_IMPORT_CONCURRENCY = 2;

export type CanvasMediaType = 'image' | 'video' | 'audio';

export function createCanvasMediaImportDialogFilters(labels: {
  images: string;
}): Array<{ name: string; extensions: string[] }> {
  return [
    { name: labels.images, extensions: IMAGE_EXTENSIONS },
  ];
}

export interface PreparedCanvasMediaImport {
  path: string;
  fileName: string;
  type: CanvasNodeType;
  data: Partial<CanvasNodeData>;
  size: ImageNodeSize;
}

export interface CanvasMediaImportFailure {
  path: string;
  error: unknown;
}

export function formatCanvasMediaImportFailures(
  t: TFunction,
  failures: readonly CanvasMediaImportFailure[]
): string {
  const names = failures.map(({ path }) => getCanvasMediaFileName(path)).join('、');
  const summary = t('canvas.mediaImport.failed', { count: failures.length, names });
  return failures.some(({ error }) => isImageResourceLimit(error))
    ? `${summary}\n${t('canvas.mediaImport.imageResourceLimit')}`
    : summary;
}

export interface CanvasMediaImportBatchResult {
  items: PreparedCanvasMediaImport[];
  failures: CanvasMediaImportFailure[];
  unsupportedAudioVideoPaths: string[];
}

export function partitionDroppedCanvasFiles(files: ArrayLike<File>): {
  imageFiles: File[];
  unsupportedAudioVideoFiles: File[];
} {
  const imageFiles: File[] = [];
  const unsupportedAudioVideoFiles: File[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file) continue;
    const classified = classifyCanvasMediaPath(file.name);
    if (file.type.startsWith('image/') || (!file.type && classified === 'image')) {
      imageFiles.push(file);
    } else if (
      file.type.startsWith('audio/')
      || file.type.startsWith('video/')
      || classified === 'audio'
      || classified === 'video'
    ) {
      unsupportedAudioVideoFiles.push(file);
    }
  }
  return { imageFiles, unsupportedAudioVideoFiles };
}

export interface CanvasMediaImportNodeInput {
  type: CanvasNodeType;
  position: { x: number; y: number };
  data: Partial<CanvasNodeData>;
  width: number;
  height: number;
}

export function getCanvasMediaFileName(path: string): string {
  const source = path.split(/[\\/]/).pop() || path;
  try {
    return decodeURIComponent(source);
  } catch {
    return source;
  }
}

export function classifyCanvasMediaPath(path: string): CanvasMediaType | null {
  const fileName = getCanvasMediaFileName(path);
  const extension = fileName.includes('.')
    ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
    : '';

  if (imageExtensionSet.has(extension)) return 'image';
  if (videoExtensionSet.has(extension)) return 'video';
  if (audioExtensionSet.has(extension)) return 'audio';
  return null;
}

async function prepareCanvasMediaImport(
  path: string,
  projectId: string | undefined,
  useFileNameAsNodeTitle: boolean,
): Promise<PreparedCanvasMediaImport> {
  const mediaType = classifyCanvasMediaPath(path);
  const fileName = getCanvasMediaFileName(path);
  if (!mediaType) {
    throw new Error(`Unsupported media file: ${fileName}`);
  }

  const displayName = useFileNameAsNodeTitle ? { displayName: fileName } : {};
  if (mediaType === 'image') {
    const prepared = await prepareNodeImage(
      path,
      CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
      projectId
    );
    return {
      path,
      fileName,
      type: CANVAS_NODE_TYPES.upload,
      data: {
        imageUrl: prepared.imageUrl,
        previewImageUrl: prepared.previewImageUrl,
        referenceImageUrl: prepared.referenceImageUrl,
        aspectRatio: prepared.aspectRatio,
        sourceFileName: fileName,
        ...displayName,
      },
      size: resolveFittedImageNodeSize(
        prepared.aspectRatio,
        IMAGE_IMPORT_TARGET_SIZE,
        IMAGE_IMPORT_MIN_SIZE,
      ),
    };
  }

  if (mediaType === 'video' || mediaType === 'audio') {
    throw new Error(`Audio/video import is not supported: ${fileName}`);
  }

  throw new Error(`Unsupported media file: ${fileName}`);
}

export async function prepareCanvasMediaImportBatch(
  paths: readonly string[],
  projectId: string | undefined,
  useFileNameAsNodeTitle: boolean,
  concurrency = DEFAULT_IMPORT_CONCURRENCY,
): Promise<CanvasMediaImportBatchResult> {
  const unsupportedAudioVideoPaths: string[] = [];
  const imagePaths: string[] = [];
  for (const path of paths) {
    const mediaType = classifyCanvasMediaPath(path);
    if (mediaType === 'audio' || mediaType === 'video') {
      unsupportedAudioVideoPaths.push(path);
    } else {
      imagePaths.push(path);
    }
  }

  const results: Array<PreparedCanvasMediaImport | CanvasMediaImportFailure | undefined> = new Array(imagePaths.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), imagePaths.length);

  const worker = async () => {
    while (nextIndex < imagePaths.length) {
      const index = nextIndex;
      nextIndex += 1;
      const path = imagePaths[index];
      try {
        results[index] = await prepareCanvasMediaImport(path, projectId, useFileNameAsNodeTitle);
      } catch (error) {
        results[index] = { path, error };
      }
    }
  };

  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, worker));
  }

  const items: PreparedCanvasMediaImport[] = [];
  const failures: CanvasMediaImportFailure[] = [];
  for (const result of results) {
    if (!result) continue;
    if ('type' in result) {
      items.push(result);
    } else {
      failures.push(result);
    }
  }
  return { items, failures, unsupportedAudioVideoPaths };
}

export function layoutCanvasMediaImportNodes(
  items: readonly PreparedCanvasMediaImport[],
  origin: { x: number; y: number },
): CanvasMediaImportNodeInput[] {
  let x = origin.x;
  let y = origin.y;
  let rowHeight = 0;

  return items.map((item) => {
    if (x > origin.x && x + item.size.width - origin.x > CANVAS_MEDIA_IMPORT_ROW_WIDTH) {
      x = origin.x;
      y += rowHeight + CANVAS_MEDIA_IMPORT_GAP;
      rowHeight = 0;
    }

    const position = { x, y };
    x += item.size.width + CANVAS_MEDIA_IMPORT_GAP;
    rowHeight = Math.max(rowHeight, item.size.height);
    return {
      type: item.type,
      position,
      data: item.data,
      width: item.size.width,
      height: item.size.height,
    };
  });
}
