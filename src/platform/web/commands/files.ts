import i18n from 'i18next';
import type { Handler } from '../commands';
import { png } from '../pixels';
import { sourceBlob } from './assets';

const extensions = new Map([
  ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/png', 'png'], ['video/mp4', 'mp4'],
]);

async function download(source: string, name = 'image') {
  const file = await sourceBlob(source);
  const extension = extensions.get(file.type);
  if (!extension) throw new Error(i18n.t('studio.unreadable'));
  const { sanitizePathSegment } = await import('@/features/canvas/application/storyboardPresentation');
  const stem = sanitizePathSegment(name.replace(/\.(png|jpe?g|webp|gif|avif|bmp|tiff?|mp4|mov|webm)$/i, ''), 'download');
  const anchor = document.createElement('a');
  anchor.download = stem + '.' + extension;
  const url = URL.createObjectURL(file);
  anchor.href = url;
  try {
    anchor.click();
    return anchor.download;
  } finally {
    // Browsers may open a large video well after click() returns. Each download
    // keeps its own URL for a minute so later clicks cannot interrupt it.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

const suggested: Handler = args => {
  const { source, suggestedFileName } = args as { source: string; suggestedFileName?: string };
  return download(source, suggestedFileName);
};

export const files = {
  save_image_source_to_downloads: suggested,
  save_image_source_to_directory: suggested,
  save_image_source_to_path: args => {
    const { source, targetPath } = args as { source: string; targetPath: string };
    return download(source, targetPath);
  },
  save_video_source_to_path: args => {
    const { videoUrl, targetPath } = args as { videoUrl: string; targetPath: string };
    return download(videoUrl, targetPath);
  },
  copy_image_source_to_clipboard: args => {
    // Submit while the gesture is active, before waiting for the asset.
    const item = new ClipboardItem({ 'image/png': png((args as { source: string }).source) });
    return navigator.clipboard.write([item]);
  },
} as const satisfies Record<string, Handler>;
