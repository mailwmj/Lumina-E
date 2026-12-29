import type { PublicModel } from '@/commands/managed';
import { AUTO_REQUEST_ASPECT_RATIO, type ImageEditNodeData } from '@/features/canvas/domain/canvasNodes';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import {
  MANAGED_PROVIDER_ID,
  mapManagedModelToImageDefinition,
} from '@/features/managed/managedModelMapping';
import type { ImageModelSelection } from '@/stores/settingsStore';
import type { AspectRatioOption, ImageModelDefinition, ResolutionOption } from './types';

export const DEFAULT_IMAGE_MODEL_ID = '';

export const UNCONFIGURED_IMAGE_MODEL: ImageModelDefinition = {
  id: '',
  mediaType: 'image',
  displayName: '',
  providerId: MANAGED_PROVIDER_ID,
  description: '',
  eta: '1min',
  expectedDurationMs: 60000,
  defaultAspectRatio: '1:1',
  defaultResolution: '2K',
  aspectRatios: [{ value: '1:1', label: '1:1' }],
  resolutions: [{ value: '2K', label: '2K' }],
  supportsEdit: true,
  supportsTransparentBackground: false,
  resolveRequest: ({ referenceImageCount }) => ({
    requestModel: '',
    modeLabel: referenceImageCount > 0 ? '编辑模式' : '生成模式',
  }),
};

export interface ImageModelSettings {
  lastImageModelSelection?: ImageModelSelection | null;
  managedModels?: PublicModel[];
}

export function listConfiguredImageModels(
  settings: ImageModelSettings = {}
): ImageModelDefinition[] {
  const managedModels = settings.managedModels ?? useManagedCatalogStore.getState().models;
  const models: ImageModelDefinition[] = [];
  const seenModelIds = new Set<string>();

  managedModels.forEach((model) => {
    if (model.capability !== 'image' || seenModelIds.has(model.public_model_id)) {
      return;
    }
    seenModelIds.add(model.public_model_id);
    models.push(mapManagedModelToImageDefinition(model));
  });

  return models;
}

export function resolveConfiguredImageModel(
  settings: ImageModelSettings = {},
  requestedModelId?: string
): ImageModelDefinition | null {
  const models = listConfiguredImageModels(settings);
  if (models.length === 0) {
    return null;
  }

  const trimmedRequestedId = requestedModelId?.trim();
  if (trimmedRequestedId) {
    const selectedByNode = models.find((model) => model.id === trimmedRequestedId);
    if (!selectedByNode && models[0].quoteVersion) return null;
    if (selectedByNode) {
      return selectedByNode;
    }
  }

  const lastSelection = settings.lastImageModelSelection;
  const selectedLastModel = lastSelection
    ? models.find((model) => model.id === lastSelection.modelId)
    : undefined;

  return selectedLastModel ?? models[0];
}

export function pricedResolutions(model: ImageModelDefinition, references: number) {
  if (!model.quoteVersion) return model.resolutions;
  const prices = references ? model.imagePrices!.edit : model.imagePrices!.generate;
  return model.resolutions.filter(({ value }) => prices[value] > 0);
}

export function isPinnedImageSelectionUnavailable(data: ImageEditNodeData, model: ImageModelDefinition) {
  return (data.workflowStrictModel === true || Boolean(model.quoteVersion)) && (
    data.model !== model.id
    || !model.resolutions.some(item => item.value === data.size)
    || (data.requestAspectRatio && data.requestAspectRatio !== AUTO_REQUEST_ASPECT_RATIO
      && !model.aspectRatios.some(item => item.value === data.requestAspectRatio))
  );
}

export function resolveImageModelResolution(
  model: ImageModelDefinition,
  requestedResolution?: string | null
): ResolutionOption {
  if (model.quoteVersion) {
    const value = requestedResolution || model.defaultResolution;
    return { value, label: value };
  }
  const options = model.resolutions.length > 0
    ? model.resolutions
    : [{ value: model.defaultResolution || '2K', label: model.defaultResolution || '2K' }];

  return (
    (requestedResolution
      ? options.find((item) => item.value === requestedResolution)
      : undefined)
    ?? options.find((item) => item.value === model.defaultResolution)
    ?? options[0]
  );
}

export function buildImageModelAspectRatioOptions(
  model: ImageModelDefinition,
  autoLabel: string
): AspectRatioOption[] {
  const ratios = model.aspectRatios.length > 0
    ? model.aspectRatios
    : [{ value: model.defaultAspectRatio || '1:1', label: model.defaultAspectRatio || '1:1' }];

  if (ratios.length <= 1) {
    return ratios;
  }

  return [
    { value: AUTO_REQUEST_ASPECT_RATIO, label: autoLabel },
    ...ratios,
  ];
}

export function resolveImageModelAspectRatio(
  model: ImageModelDefinition,
  requestedAspectRatio: string | undefined,
  autoLabel: string
): AspectRatioOption {
  const options = buildImageModelAspectRatioOptions(model, autoLabel);
  if (requestedAspectRatio) {
    const matched = options.find((item) => item.value === requestedAspectRatio);
    if (model.quoteVersion && !matched) return { value: requestedAspectRatio, label: requestedAspectRatio };
    if (matched) {
      return matched;
    }
  }

  return (
    options.find((item) => item.value === model.defaultAspectRatio)
    ?? options.find((item) => item.value !== AUTO_REQUEST_ASPECT_RATIO)
    ?? options[0]
  );
}
