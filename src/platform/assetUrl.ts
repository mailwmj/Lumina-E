import { validate } from 'uuid';

export function canvasAssetId(source: string, allowPreview = false): string | null {
  const match = /^\/api\/canvas\/assets\/([^/]+)\/(content|preview)$/.exec(source);
  if (!match || (!allowPreview && match[2] !== 'content')) return null;
  return validate(match[1]) ? match[1] : null;
}

export const assetUrl = (id: string) => `/api/canvas/assets/${id}/content`;
