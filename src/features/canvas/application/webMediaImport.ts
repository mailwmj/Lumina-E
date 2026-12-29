import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import type { TFunction } from 'i18next';
import { MEDIA_FILE_MAX_MB } from '@/commands/media';
import type { CanvasMediaImportFailure, CanvasMediaType } from './canvasMediaImport';
import { loadImageElement } from './imageData';

const IMAGE_FILE_MAX_MB = 20;
const IMAGE_MAX_PIXELS = 50_000_000;
const formats = [
  { kind: 'image', extensions: ['jpg', 'jpeg', 'png', 'webp'], types: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'] },
  { kind: 'video', extensions: ['mp4'], types: ['video/mp4'] },
  { kind: 'audio', extensions: ['mp3', 'wav'], types: ['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave'] },
] as const;

export function webMediaExtensions(kind: CanvasMediaType): string[] {
  return formats.find(format => format.kind === kind)!.extensions.slice();
}

type Reason = 'imageSize' | 'mediaSize' | 'unsupported' | 'wrongNode' | 'pixels' | 'unreadable' | 'network' | 'unavailable';

class ImportError extends Error {
  constructor(readonly reason: Reason) {
    super(reason);
  }
}

function byName(name: string) {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return formats.find(format => format.extensions.some(value => value === extension));
}

export async function validateWebMediaFile(file: File, expected?: CanvasMediaType): Promise<CanvasMediaType> {
  const mime = file.type && file.type !== 'application/octet-stream' ? file.type : null;
  const byMime = formats.find(format => format.types.some(value => value === mime));
  const format = file.name.includes('.') ? byName(file.name) : byMime;
  if (!format || (mime && !byMime)) throw new ImportError('unsupported');
  if (byMime && byMime !== format) throw new ImportError('unreadable');
  if (expected && expected !== format.kind) throw new ImportError('wrongNode');

  const image = format.kind === 'image';
  const catalog = useManagedCatalogStore.getState();
  if (!image && (catalog.mode === 'live' || catalog.loading || catalog.error)) throw new ImportError('unsupported');
  const limit = image ? IMAGE_FILE_MAX_MB : MEDIA_FILE_MAX_MB;
  if (file.size > limit * 1024 * 1024) throw new ImportError(image ? 'imageSize' : 'mediaSize');
  if (!file.size) throw new ImportError('unreadable');
  if (image) {
    // The API reports both excessive pixels and invalid content as validation_failed.
    const url = URL.createObjectURL(file);
    try {
      const { naturalWidth, naturalHeight } = await loadImageElement(url);
      if (naturalWidth * naturalHeight > IMAGE_MAX_PIXELS) throw new ImportError('pixels');
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return format.kind;
}

function reasonFor({ path, mime, error }: CanvasMediaImportFailure): Reason {
  if (error instanceof ImportError) return error.reason;
  if (error && typeof error === 'object') {
    const code = 'code' in error ? error.code : undefined;
    if (code === 'input_too_large' || ('status' in error && error.status === 413)) {
      return mime?.startsWith('image/') || byName(path)?.kind === 'image' ? 'imageSize' : 'mediaSize';
    }
    if ('kind' in error && (error.kind === 'network' || error.kind === 'timeout')) return 'network';
    if ('retryable' in error && error.retryable) return 'unavailable';
  }
  return 'unreadable';
}

export function formatWebMediaFailures(t: TFunction, failures: readonly CanvasMediaImportFailure[]): string {
  const groups = new Map<Reason, string[]>();
  for (const failure of failures) {
    const reason = reasonFor(failure);
    const names = groups.get(reason) ?? [];
    names.push(failure.path);
    groups.set(reason, names);
  }
  return Array.from(groups, ([reason, names]) => {
    if (reason === 'unsupported' && useManagedCatalogStore.getState().mode === 'live') {
      return '仅支持 JPG、PNG、WebP 图片\n' + names.join(t('canvas.mediaImport.separator'));
    }
    const message = t(`canvas.mediaImport.${reason}`, {
      limit: reason === 'imageSize' ? IMAGE_FILE_MAX_MB : MEDIA_FILE_MAX_MB,
    });
    return message + '\n' + names.join(t('canvas.mediaImport.separator'));
  }).join('\n\n');
}
