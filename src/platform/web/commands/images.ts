import { resolveMaxLineThicknessPx, splitSizes } from '@/features/canvas/application/splitGrid';
import i18n from 'i18next';
import type { CropImageSourcePayload, MergeStoryboardImagesPayload, StoryboardImageMetadata } from '@/commands/image';
import type { Handler } from '../commands';
import { decode, png, region, saveImage } from '../pixels';
import { embedMetadata, readMetadata } from '../storyboardPng';
import { sourceBlob } from './assets';

interface Grid {
  rows: number;
  cols: number;
  lineThickness?: number;
}

async function split(source: string, grid: Grid, output: (blob: Blob) => Promise<string>) {
  const image = await decode(source);
  try {
    const rows = Math.max(1, grid.rows);
    const cols = Math.max(1, grid.cols);
    const { width, height } = image;
    if (rows > height || cols > width) throw new Error(i18n.t('studio.gridTooLarge'));
    const line = Math.min(grid.lineThickness ?? 0, resolveMaxLineThicknessPx(rows, cols, width, height));
    const widths = splitSizes(width - (cols - 1) * line, cols);
    const heights = splitSizes(height - (rows - 1) * line, rows);
    const results = [];
    let y = 0;
    for (const h of heights) {
      let x = 0;
      for (const w of widths) {
        results.push(await output(await region(image, x, y, w, h)));
        x += w + line;
      }
      y += h + line;
    }
    return results;
  } finally {
    image.close();
  }
}

async function crop(payload: CropImageSourcePayload) {
  const image = await decode(payload.source);
  try {
    const { cropX: left = NaN, cropY: top = NaN, cropWidth: w = NaN, cropHeight: h = NaN,
      aspectRatio = '1:1' } = payload;
    let { width, height } = image;
    let x = 0;
    let y = 0;
    if ([left, top, w, h].every(Number.isFinite) && w > 0 && h > 0) {
      x = Math.min(width - 1, Math.max(0, Math.floor(left)));
      y = Math.min(height - 1, Math.max(0, Math.floor(top)));
      width = Math.min(width - x, w);
      height = Math.min(height - y, h);
    } else {
      const [a, b] = aspectRatio.split(':').map(Number);
      if (a > 0 && b > 0) {
        const ratio = a / b;
        if (width / height > ratio) {
          x = (width - height * ratio) / 2;
          width = height * ratio;
        } else {
          y = (height - width / ratio) / 2;
          height = width / ratio;
        }
      }
    }
    const blob = await region(image, Math.floor(x), Math.floor(y),
      Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)));
    return saveImage(payload.projectId!, blob);
  } finally {
    image.close();
  }
}

export const images = {
  split_image: async args => {
    const grid = args as Grid & { imageBase64: string };
    const { blobToDataUrl } = await import('@/features/canvas/application/imageData');
    return split('data:application/octet-stream;base64,' + grid.imageBase64, grid, blobToDataUrl);
  },
  split_image_source: args => {
    const grid = args as Grid & { source: string; projectId: string };
    return split(grid.source, grid, blob => saveImage(grid.projectId, blob));
  },
  merge_storyboard_images: async args => {
    const { merge } = await import('../storyboardMerge');
    return merge((args as { payload: MergeStoryboardImagesPayload }).payload);
  },
  read_storyboard_image_metadata: async args => readMetadata(await sourceBlob((args as { source: string }).source)),
  embed_storyboard_image_metadata: async args => {
    const { source, metadata, projectId } = args as {
      source: string; metadata: StoryboardImageMetadata; projectId: string;
    };
    return saveImage(projectId, embedMetadata(await png(source), metadata));
  },
  crop_image_source: args => crop((args as { payload: CropImageSourcePayload }).payload),
} as const satisfies Record<string, Handler>;
