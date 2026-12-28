import i18n from 'i18next';
import { sourceBlob, uploadAsset } from './commands/assets';
import { assetUrl } from '@/platform/assetUrl';

export async function decode(source: string) {
  const blob = await sourceBlob(source);
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch (cause) {
    throw Object.assign(new Error(i18n.t('studio.unreadable')), { cause });
  }
}

export function surface(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error(i18n.t('toolDialog.processFailed'));
  return context;
}

export async function encode(canvas: HTMLCanvasElement) {
  try {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error(i18n.t('canvas.mediaImport.imageResourceLimit'));
    return blob;
  } finally {
    canvas.width = 0;
  }
}

export function region(image: ImageBitmap, x = 0, y = 0, width = image.width, height = image.height) {
  const context = surface(width, height);
  context.drawImage(image, x, y, width, height, 0, 0, width, height);
  return encode(context.canvas);
}

export async function png(source: string) {
  const image = await decode(source);
  try {
    return region(image);
  } finally {
    image.close();
  }
}

export async function saveImage(projectId: string, blob: Blob) {
  return assetUrl((await uploadAsset(projectId, 'image', blob)).id);
}
