import type { PublicModel } from '@/commands/managed';
import type { ImageModelDefinition } from '@/features/canvas/models/types';

export const MANAGED_PROVIDER_ID = 'managed';

const FALLBACK_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'] as const;
const FALLBACK_RESOLUTIONS = ['1K', '2K', '4K'] as const;

export function mapManagedModelToImageDefinition(model: PublicModel): ImageModelDefinition {
  const rawAspectRatios =
    model.options?.aspect_ratios && model.options.aspect_ratios.length > 0
      ? model.options.aspect_ratios
      : [...FALLBACK_ASPECT_RATIOS];
  const rawResolutions =
    model.options?.resolutions && model.options.resolutions.length > 0
      ? model.options.resolutions
      : [...FALLBACK_RESOLUTIONS];

  const defaultAspectRatio =
    model.options?.default_aspect_ratio &&
    rawAspectRatios.includes(model.options.default_aspect_ratio)
      ? model.options.default_aspect_ratio
      : rawAspectRatios[0];

  const defaultResolution =
    model.options?.default_resolution && rawResolutions.includes(model.options.default_resolution)
      ? model.options.default_resolution
      : rawResolutions[0];

  return {
    id: model.public_model_id,
    mediaType: 'image',
    displayName: model.display_name,
    providerId: MANAGED_PROVIDER_ID,
    description: '',
    eta: '1min',
    expectedDurationMs: 60000,
    defaultAspectRatio,
    defaultResolution,
    aspectRatios: rawAspectRatios.map((value) => ({ value, label: value })),
    resolutions: rawResolutions.map((value) => ({ value, label: value })),
    supportsEdit: model.supports_edit !== false,
    ...(typeof model.max_reference_images === 'number'
      ? { maxReferenceImages: model.max_reference_images }
      : {}),
    resolveRequest: ({ referenceImageCount }) => ({
      requestModel: model.public_model_id,
      modeLabel: referenceImageCount > 0 ? '编辑模式' : '生成模式',
    }),
  };
}
