import i18n from 'i18next';
import { validate } from 'uuid';
import type { Handler } from '../commands';
import { canvasRequest, transferTimeout } from '../http';
import { assetUrl, canvasAssetId } from '@/platform/assetUrl';
import { waitForProject } from './projects';

type Kind = 'image' | 'video' | 'audio';
export interface Asset {
  id: string;
  kind: Kind;
  mime: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  hasAlpha: boolean | null;
}
type Source = { source: string; projectId?: string };
type Media = { projectId: string; kind: 'videos' | 'audios' };

export async function uploadAsset(projectId: string, kind: Kind, file: Blob): Promise<Asset> {
  if (kind !== 'image') {
    const { useManagedCatalogStore } = await import('@/features/managed/managedCatalogStore');
    if (useManagedCatalogStore.getState().mode === 'live') throw new Error('仅支持上传图片');
  }
  await waitForProject(projectId);
  const body = new FormData();
  body.set('file', file);
  body.set('kind', kind);
  return canvasRequest<Asset>(`/projects/${projectId}/assets`, {
    method: 'POST', body, timeoutMs: transferTimeout(file.size),
  });
}

function requireAssetId(source: string) {
  const id = canvasAssetId(source, true);
  if (!id) throw new Error(i18n.t('studio.externalAsset'));
  return id;
}

export function assetInfo(source: string) {
  return canvasRequest<Asset>(`/assets/${requireAssetId(source)}`);
}

export function readAsset(source: string) {
  const id = requireAssetId(source);
  const part = source.endsWith('/preview') ? 'preview' : 'content';
  return canvasRequest(`/assets/${id}/${part}`, { responseType: 'blob', timeoutMs: part === 'content' ? 120_000 : undefined });
}

export function sourceBlob(source: string) {
  return canvasAssetId(source, true) ? readAsset(source) : localBlob(source);
}

async function localBlob(source: string) {
  if (!/^(data|blob):/i.test(source)) throw new Error(i18n.t('studio.externalAsset'));
  const response = await fetch(source);
  if (!response.ok) throw new Error(i18n.t('studio.unreadable'));
  return response.blob();
}

export async function persist(source: string, projectId: string | undefined, kind: Kind) {
  const id = canvasAssetId(source, true);
  if (id) return assetUrl(id);
  const file = await localBlob(source);
  return assetUrl((await uploadAsset(projectId!, kind, file)).id);
}

async function imageInfo({ source, projectId }: Source) {
  if (canvasAssetId(source, true)) return assetInfo(source);
  return uploadAsset(projectId!, 'image', await localBlob(source));
}

async function prepare(asset: Asset) {
  const { reduceAspectRatio } = await import('@/features/canvas/application/imageData');
  return {
    imagePath: assetUrl(asset.id),
    previewImagePath: `/api/canvas/assets/${asset.id}/preview`,
    referenceImagePath: assetUrl(asset.id),
    aspectRatio: reduceAspectRatio(asset.width!, asset.height!),
    sourceHasAlpha: asset.hasAlpha,
  };
}

const prepareSource: Handler = async args => prepare(await imageInfo(args as Source));

function mediaKind(kind: Media['kind']) {
  return kind === 'videos' ? 'video' : 'audio';
}

export const assets = {
  read_image_dimensions: async args => {
    const { width, height } = await assetInfo((args as Source).source);
    return { width, height };
  },
  prepare_node_image_source: prepareSource,
  prepare_node_image_binary: async (bytes, options) => {
    const projectId = new Headers(options?.headers).get('x-project-id')!;
    return prepare(await uploadAsset(projectId, 'image', new Blob([bytes as Uint8Array<ArrayBuffer>])));
  },
  create_image_preview: prepareSource,
  create_image_display_tiers: async args => {
    const { id, width, height } = await imageInfo(args as Source);
    const edge = Math.max(width!, height!);
    const scale = 1024 / edge;
    const tiers = edge <= 1024 ? [] : [{
      path: `/api/canvas/assets/${id}/preview`, edge: 1024,
      width: Math.max(1, Math.round(width! * scale)), height: Math.max(1, Math.round(height! * scale)),
    }];
    return { tiers, topWidth: width, topHeight: height };
  },
  load_image: async args => {
    const { blobToDataUrl } = await import('@/features/canvas/application/imageData');
    return blobToDataUrl(await readAsset((args as { filePath: string }).filePath));
  },
  persist_image_source: args => {
    const { source, projectId } = args as Source;
    return persist(source, projectId, 'image');
  },
  persist_image_binary: async args => {
    const { bytes, projectId } = args as { bytes: number[]; projectId: string };
    return assetUrl((await uploadAsset(projectId, 'image', new Blob([new Uint8Array(bytes)]))).id);
  },
  auto_save_video_to_project: args => {
    const { videoUrl, projectId } = args as { videoUrl: string; projectId: string };
    return persist(videoUrl, projectId, 'video');
  },
  auto_save_image_to_project: args => {
    const { imageUrl, projectId } = args as { imageUrl: string; projectId: string };
    return persist(imageUrl, projectId, 'image');
  },
  delete_project_upload_file: args => {
    const { filename, projectId } = args as { filename: string; projectId: string };
    const id = validate(filename) ? filename : requireAssetId(filename);
    return canvasRequest(`/projects/${projectId}/assets/${id}`, { method: 'DELETE' });
  },
  persist_media_bytes_to_project: async args => {
    const { bytes, kind, projectId } = args as Media & { bytes: number[] };
    const file = new Blob([new Uint8Array(bytes)]);
    return assetUrl((await uploadAsset(projectId, mediaKind(kind), file)).id);
  },
  import_video_reference: args => {
    const { sourcePath, kind, projectId } = args as Media & { sourcePath: string };
    return persist(sourcePath, projectId, mediaKind(kind));
  },
  import_video_reference_bytes: async (bytes, options) => {
    const headers = new Headers(options?.headers);
    const kind = mediaKind(headers.get('x-kind') as Media['kind']);
    const file = new Blob([bytes as Uint8Array<ArrayBuffer>]);
    return assetUrl((await uploadAsset(headers.get('x-project-id')!, kind, file)).id);
  },
} as const satisfies Record<string, Handler>;
