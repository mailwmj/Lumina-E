import type {
  Model3dExtraParam, PublicModel, PublicModel3dOptions, PublicModelOptions,
} from '@/commands/managed';
import type { ImageModelDefinition } from '@/features/canvas/models/types';

export const MANAGED_PROVIDER_ID = 'managed';

const FALLBACK_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'] as const;
const FALLBACK_RESOLUTIONS = ['1K', '2K', '4K'] as const;

export interface Model3dModelDefinition {
  id: string;
  displayName: string;
  capability: 'model3d';
  options: Partial<PublicModel3dOptions>;
}

export interface Model3dSplitModelDefinition {
  id: string;
  displayName: string;
  capability: 'model3d_split';
}

export interface ImageMattingModelDefinition {
  id: string;
  displayName: string;
  capability: 'image_matting';
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

const MODEL3D_EXTRA_PARAMS: readonly Model3dExtraParam[] = [
  'face_strict', 'pbr', 'seamless', 'keep_lighting', 'ao_strength',
];

/** Catalog face count tiers are ascending positive integers. */
function asFaceCountChoices(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const choices = [...new Set(value.filter(
    (item): item is number => typeof item === 'number' && Number.isFinite(item) && item > 0
  ))].sort((a, b) => a - b);
  return choices.length > 0 ? choices : undefined;
}

export function extractModel3dOptions(
  options: PublicModelOptions | null | undefined
): Partial<PublicModel3dOptions> {
  if (!options || typeof options !== 'object') {
    return {};
  }
  const raw = options as Record<string, unknown>;
  const extracted: Partial<PublicModel3dOptions> = {};

  const inputs = asStringArray(raw.inputs)?.filter(
    (v): v is 'text' | 'image' | 'multiview' => v === 'text' || v === 'image' || v === 'multiview'
  );
  if (inputs !== undefined) extracted.inputs = inputs;

  const generateTypes = asStringArray(raw.generate_types)?.filter(
    (v): v is 'textured' | 'geometry' => v === 'textured' || v === 'geometry'
  );
  if (generateTypes !== undefined) extracted.generate_types = generateTypes;

  if (raw.face_count && typeof raw.face_count === 'object') {
    const fc = raw.face_count as Record<string, unknown>;
    if (
      typeof fc.min === 'number' && Number.isFinite(fc.min)
      && typeof fc.max === 'number' && Number.isFinite(fc.max)
      && fc.max >= fc.min
    ) {
      const defaultVal = typeof fc.default === 'number' && Number.isFinite(fc.default)
        ? Math.min(fc.max, Math.max(fc.min, fc.default))
        : fc.min;
      const choices = asFaceCountChoices(fc.choices);
      extracted.face_count = { min: fc.min, max: fc.max, default: defaultVal, ...(choices ? { choices } : {}) };
    }
  }

  const styles = asStringArray(raw.styles);
  if (styles !== undefined) extracted.styles = styles;

  const texResolutions = asStringArray(raw.tex_resolutions);
  if (texResolutions !== undefined) extracted.tex_resolutions = texResolutions;

  const texFormats = asStringArray(raw.tex_formats);
  if (texFormats !== undefined) extracted.tex_formats = texFormats;

  const modelFormats = asStringArray(raw.model_formats);
  if (modelFormats !== undefined) extracted.model_formats = modelFormats;

  if (typeof raw.max_outputs === 'number' && Number.isFinite(raw.max_outputs)) {
    extracted.max_outputs = Math.floor(raw.max_outputs);
  }

  // Absent means the model supports every parameter; unknown future names are dropped.
  const extraParams = asStringArray(raw.extra_params)?.filter(
    (name): name is Model3dExtraParam => MODEL3D_EXTRA_PARAMS.includes(name as Model3dExtraParam)
  );
  if (extraParams !== undefined) extracted.extra_params = extraParams;

  return extracted;
}

export function mapManagedModelToModel3dDefinition(model: PublicModel): Model3dModelDefinition {
  return {
    id: model.public_model_id,
    displayName: model.display_name,
    capability: 'model3d',
    options: extractModel3dOptions(model.options),
  };
}

function listManagedByCapability<T>(
  models: readonly PublicModel[],
  capability: PublicModel['capability'],
  mapItem: (model: PublicModel) => T
): T[] {
  const seen = new Set<string>();
  const list: T[] = [];
  for (const model of models) {
    if (model.capability !== capability || seen.has(model.public_model_id)) continue;
    seen.add(model.public_model_id);
    list.push(mapItem(model));
  }
  return list;
}

function resolveById<T extends { id: string }>(list: readonly T[], requestedId?: string | null): T | null {
  if (list.length === 0) return null;
  return (requestedId ? list.find((item) => item.id === requestedId) : undefined) ?? list[0] ?? null;
}

export const listManagedModel3dModels = (models: readonly PublicModel[]): Model3dModelDefinition[] =>
  listManagedByCapability(models, 'model3d', mapManagedModelToModel3dDefinition);

export const listManagedModel3dSplitModels = (models: readonly PublicModel[]): Model3dSplitModelDefinition[] =>
  listManagedByCapability(models, 'model3d_split', (m) => ({ id: m.public_model_id, displayName: m.display_name, capability: 'model3d_split' }));

export const listManagedImageMattingModels = (models: readonly PublicModel[]): ImageMattingModelDefinition[] =>
  listManagedByCapability(models, 'image_matting', (m) => ({ id: m.public_model_id, displayName: m.display_name, capability: 'image_matting' }));

export const resolveManagedModel3dModel = (
  models: readonly PublicModel[],
  requestedModelId?: string | null
): Model3dModelDefinition | null => resolveById(listManagedModel3dModels(models), requestedModelId);

export const resolveManagedModel3dSplitModel = (
  models: readonly PublicModel[],
  requestedModelId?: string | null
): Model3dSplitModelDefinition | null => resolveById(listManagedModel3dSplitModels(models), requestedModelId);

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
    quoteVersion: model.quote_version,
    imagePrices: model.options?.image_prices,
    displayName: model.display_name,
    providerId: MANAGED_PROVIDER_ID,
    description: '',
    eta: '1min',
    expectedDurationMs: 60000,
    defaultAspectRatio,
    defaultResolution: model.quote_version ? model.options!.default_resolution! : defaultResolution,
    aspectRatios: rawAspectRatios.map((value) => ({ value, label: value })),
    resolutions: rawResolutions.map((value) => ({ value, label: value })),
    supportsEdit: model.supports_edit !== false,
    supportsTransparentBackground: model.options?.supports_transparent_background === true,
    ...(typeof model.max_reference_images === 'number'
      ? { maxReferenceImages: model.max_reference_images }
      : {}),
    resolveRequest: ({ referenceImageCount }) => ({
      requestModel: model.public_model_id,
      modeLabel: referenceImageCount > 0 ? '编辑模式' : '生成模式',
    }),
  };
}
