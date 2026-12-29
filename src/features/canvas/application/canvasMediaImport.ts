import { canCreateVideo, useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { isDesktop } from '@/platform/runtime';
import { formatWebMediaFailures, validateWebMediaFile, webMediaExtensions } from './webMediaImport';
import { trackCanvasImport } from './canvasPersistFlush';
import { importVideoReference } from '@/commands/media';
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
  prepareNodeImageFromFile,
} from '@/features/canvas/application/imageData';
import { resolveFittedImageNodeSize, type ImageNodeSize } from '@/features/canvas/application/imageNodeSizing';

const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif'];
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'webm'];
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'];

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

export function canvasMediaInputAccept(kind: CanvasMediaType) {
  return isDesktop() ? kind + '/*' : webMediaExtensions(kind).map(ext => '.' + ext).join(',');
}

export function canImportIntoNode(file: File | null | undefined, kind: CanvasMediaType): file is File {
  return !!file && (!isDesktop() || file.type.startsWith(kind + '/'));
}

export function createCanvasMediaImportDialogFilters(labels: {
  images: string;
  videos: string;
  audio: string;
}): Array<{ name: string; extensions: string[] }> {
  if (!canCreateVideo(useManagedCatalogStore.getState())) {
    return [{ name: labels.images, extensions: webMediaExtensions('image') }];
  }
  return [
    { name: labels.images, extensions: isDesktop() ? IMAGE_EXTENSIONS : webMediaExtensions('image') },
    { name: labels.videos, extensions: isDesktop() ? VIDEO_EXTENSIONS : webMediaExtensions('video') },
    { name: labels.audio, extensions: isDesktop() ? AUDIO_EXTENSIONS : webMediaExtensions('audio') },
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
  mime?: string;
  error: unknown;
}

export function formatCanvasMediaImportFailures(
  t: TFunction,
  failures: readonly CanvasMediaImportFailure[]
): string {
  if (!isDesktop()) return formatWebMediaFailures(t, failures);
  const names = failures.map(({ path }) => getCanvasMediaFileName(path)).join('、');
  const summary = t('canvas.mediaImport.failed', { count: failures.length, names });
  return failures.some(({ error }) => isImageResourceLimit(error))
    ? `${summary}\n${t('canvas.mediaImport.imageResourceLimit')}`
    : summary;
}

export interface CanvasMediaImportBatchResult {
  items: PreparedCanvasMediaImport[];
  failures: CanvasMediaImportFailure[];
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

export async function prepareUploadNodeImage(file: File, projectId?: string) {
  if (!isDesktop()) await validateWebMediaFile(file, 'image');
  return prepareNodeImageFromFile(file, CANVAS_IMAGE_PREVIEW_MAX_DIMENSION, projectId);
}

async function prepareCanvasMediaImport(
  source: string | File,
  projectId: string | undefined,
  useFileNameAsNodeTitle: boolean,
  expectedType?: CanvasMediaType,
): Promise<PreparedCanvasMediaImport> {
  const path = typeof source === 'string' ? source : source.name;
  const mediaType = !isDesktop() && typeof source !== 'string'
    ? await validateWebMediaFile(source, expectedType)
    : typeof source !== 'string' && source.type.startsWith('image/') ? 'image' : classifyCanvasMediaPath(path);
  const fileName = getCanvasMediaFileName(path);
  if (!mediaType) {
    throw new Error(`Unsupported media file: ${fileName}`);
  }

  const displayName = useFileNameAsNodeTitle ? { displayName: fileName } : {};
  if (mediaType === 'image') {
    const prepared = typeof source === 'string'
      ? await prepareNodeImage(source, CANVAS_IMAGE_PREVIEW_MAX_DIMENSION, projectId)
      : await prepareNodeImageFromFile(source, CANVAS_IMAGE_PREVIEW_MAX_DIMENSION, projectId);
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

  if (!projectId && typeof source !== 'string') throw new Error('Project required for media import');
  const video = mediaType === 'video';
  const url = projectId ? await importVideoReference(source, projectId, video ? 'videos' : 'audios') : path;
  return {
    path, fileName,
    type: video ? CANVAS_NODE_TYPES.videoUpload : CANVAS_NODE_TYPES.audioUpload,
    data: { sourceFileName: fileName, ...displayName, ...(video ? { videoUrl: url } : { audioUrl: url }) },
    size: video ? { width: 220, height: 160 } : { width: 200, height: 120 },
  };
}

export async function prepareCanvasMediaImportBatch(
  sources: readonly (string | File)[],
  projectId: string | undefined,
  useFileNameAsNodeTitle: boolean,
  concurrency = DEFAULT_IMPORT_CONCURRENCY,
  expectedType?: CanvasMediaType,
): Promise<CanvasMediaImportBatchResult> {
  const results: Array<PreparedCanvasMediaImport | CanvasMediaImportFailure | undefined> = new Array(sources.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), sources.length);

  const worker = async () => {
    while (nextIndex < sources.length) {
      const index = nextIndex;
      nextIndex += 1;
      const source = sources[index];
      try {
        results[index] = await prepareCanvasMediaImport(source, projectId, useFileNameAsNodeTitle, expectedType);
      } catch (error) {
        results[index] = typeof source === 'string'
          ? { path: source, error }
          : { path: source.name, mime: source.type, error };
      }
    }
  };

  await trackCanvasImport(Promise.all(Array.from({ length: workerCount }, worker)));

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
  return { items, failures };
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
