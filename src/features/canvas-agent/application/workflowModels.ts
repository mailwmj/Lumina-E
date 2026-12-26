import { CanvasAgentActionError } from './canvasAgentAction';
import type { PublicModel } from '@/commands/managed';
import { isImageEditNode, isVideoGenNode, type CanvasNode } from '@/features/canvas/domain/canvasNodes';
import { availableVideoDurations, isVideoModel } from '@/features/canvas/application/videoGenerationPlan';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { mapManagedModelToImageDefinition } from '@/features/managed/managedModelMapping';

interface Parameters {
  model?: string;
  aspectRatio?: string;
  resolution?: string;
  inputMode?: 'automatic' | 'first-last';
  duration?: number;
}

// Project only public generation properties. Never forward a raw catalog or provider metadata.
export function workflowModels(models: readonly PublicModel[]) {
  return models.map(model => {
    const common = { public_model_id: model.public_model_id, display_name: model.display_name };
    if (model.capability === 'image') {
      if (!model.options?.aspect_ratios?.length || !model.options.resolutions?.length) return null;
      const image = mapManagedModelToImageDefinition(model);
      return {
        ...common, capability: 'image' as const,
        supports_edit: model.supports_edit ?? null,
        supports_transparent_background: image.supportsTransparentBackground,
        max_reference_images: image.maxReferenceImages ?? null,
        aspect_ratios: image.aspectRatios.map(option => option.value),
        resolutions: image.resolutions.map(option => option.value),
        default_aspect_ratio: image.defaultAspectRatio, default_resolution: image.defaultResolution,
        output_counts: [1, 2, 4], sale_prices: null,
      };
    }
    if (!isVideoModel(model)) return null;
    const o = model.options;
    return {
      ...common, capability: 'video' as const,
      modes: o.modes, aspect_ratios: o.aspect_ratios, resolutions: o.resolutions,
      durations: o.durations, default_duration: o.default_duration,
      default_resolution: o.default_resolution, default_aspect_ratio: o.default_aspect_ratio,
      min_images: o.min_images, max_images: o.max_images, max_total: o.max_total,
      max_videos: o.max_videos, max_audios: o.max_audios,
      reference_landscape_only: o.reference_landscape_only,
      ...(o.rules && { rules: o.rules }),
      billing_unit: o.billing_unit, price_unit: '0.0001 CNY',
      sale_prices: Object.fromEntries(o.resolutions.filter(key => Number.isFinite(o.sale_prices?.[key]))
        .map(key => [key, o.sale_prices[key]])),
    };
  }).filter(model => model !== null);
}

export function resolveWorkflowModel(
  capability: 'image' | 'video', params: Parameters, references: number,
  models = useManagedCatalogStore.getState().models,
) {
  for (const model of models) {
    if (model.capability !== capability || (params.model !== undefined && model.public_model_id !== params.model)) continue;
    if (model.capability === 'image') {
      const image = mapManagedModelToImageDefinition(model);
      if (!model.options?.aspect_ratios?.length || !model.options.resolutions?.length) continue;
      if (references && (!model.supports_edit || references > (image.maxReferenceImages ?? 0))) continue;
      const aspectRatio = params.aspectRatio ?? image.defaultAspectRatio;
      const resolution = params.resolution ?? image.defaultResolution;
      if (!image.aspectRatios.some(item => item.value === aspectRatio)
        || !image.resolutions.some(item => item.value === resolution)) continue;
      return { model: image.id, aspectRatio, resolution };
    }
    if (!isVideoModel(model)) continue;
    const o = model.options;
    const inputMode = params.inputMode ?? (references && !o.modes.includes('reference') ? 'first-last' : 'automatic');
    const mode = inputMode === 'first-last' ? 'frames' : references ? 'reference' : 'text';
    const landscape = references > 0 && o.reference_landscape_only;
    const aspectRatio = params.aspectRatio ?? (landscape ? '16:9' : o.default_aspect_ratio);
    const resolution = params.resolution ?? o.default_resolution;
    const duration = params.duration ?? o.default_duration;
    if (!o.modes.includes(mode) || (mode === 'frames' && (references < 1 || references > 2))
      || references < o.min_images || references > Math.min(o.max_images, o.max_total)
      || (landscape && aspectRatio !== '16:9') || !o.aspect_ratios.includes(aspectRatio)
      || !o.resolutions.includes(resolution) || !availableVideoDurations(o, references, false).includes(duration)) continue;
    return { model: model.public_model_id, aspectRatio, resolution, duration, inputMode };
  }
  throw new CanvasAgentActionError('INVALID_WORKFLOW', 'No compatible ' + capability + ' model for requested parameters and reference count. Check canvas_list_models.');
}

export function assertWorkflowModel(node: CanvasNode, referenceCount: number) {
  if (isImageEditNode(node)) {
    const { model, requestAspectRatio, size } = node.data;
    resolveWorkflowModel('image', {
      model, aspectRatio: requestAspectRatio === 'auto' ? undefined : requestAspectRatio, resolution: size,
    }, referenceCount);
  } else if (isVideoGenNode(node)) {
    resolveWorkflowModel('video', node.data, referenceCount);
  } else {
    throw new CanvasAgentActionError('INVALID_WORKFLOW', 'Unsupported generation node.');
  }
}
