import type { PublicModel } from '@/commands/managed';
import { z } from 'zod';
import { CanvasError, canvasRequest } from '../http';
import { restoreSession, webSession } from '../session';

const text = z.string().min(1);
const tier = z.enum(['1K', '2K', '4K']);
const prices = z.partialRecord(tier, z.int().positive());
export const liveCatalogSchema = z.object({
  mode: z.literal('live'), expiresAt: z.iso.datetime({ offset: true }),
  items: z.array(z.object({
    public_model_id: text, display_name: text, capability: z.literal('image'), sort_order: z.int(),
    quote_version: text, supports_edit: z.boolean(), max_reference_images: z.int32().nonnegative(),
    options: z.object({
      aspect_ratios: z.array(text).nonempty(), resolutions: z.array(tier).nonempty(),
      default_aspect_ratio: text, default_resolution: text, supports_transparent_background: z.boolean(),
      image_prices: z.object({ generate: prices, edit: prices }),
    }),
  })),
});

export const sessionCatalog = {
  managed_login: 'desktopOnly',
  managed_restore: restoreSession,
  managed_session: () => {
    const { status, session } = webSession.getState();
    return status === 'ready' ? session : null;
  },
  managed_logout: 'desktopOnly',
  managed_change_password: 'desktopOnly',
  managed_catalog: async () => {
    const catalog = await canvasRequest<{ mode?: string; items: PublicModel[] }>('/models');
    if (catalog?.mode === undefined && Array.isArray(catalog?.items)) return catalog.items;
    const result = liveCatalogSchema.safeParse(catalog);
    if (!result.success) throw new CanvasError('upstream_error', true, 'response');
    return result.data;
  },
} as const;
