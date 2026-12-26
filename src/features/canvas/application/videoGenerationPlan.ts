import type { TFunction } from 'i18next';
import type { PublicModel, PublicVideoOptions, VideoInputMode } from '@/commands/managed';
import type { SubmitVideoJobRequest } from '@/commands/relay';
import type { VideoGenNodeData } from '../domain/canvasNodes';
import { resolveImageCommandSource } from './imageCommandSource';
import type { SeedanceConnectedMedia } from './seedanceVideoRequestPlan';

// Reference labels form part of the prompt sent to the provider in every locale.
export const VIDEO_REFERENCE_LABEL = { image: '图片', video: '视频', audio: '音频' } as const;

export type VideoModel = PublicModel & { capability: 'video'; options: PublicVideoOptions };

export function isVideoModel(model: PublicModel): model is VideoModel {
  return model.capability === 'video' && !!model.options && Array.isArray((model.options as PublicVideoOptions).modes);
}

export function videoModelDefaults(model: VideoModel) {
  const options = model.options;
  return {
    model: model.public_model_id,
    resolution: options.default_resolution,
    aspectRatio: options.default_aspect_ratio,
    duration: options.default_duration,
    inputMode: options.modes.every(mode => mode === 'frames') ? 'first-last' : 'automatic',
  } as const;
}

export type VideoRequest = Omit<SubmitVideoJobRequest, 'project_id' | 'client_request_id'>;

interface VideoPlan {
  aspectRatios: string[];
  estimatedSale: number | null;
  request: VideoRequest;
  error: string | null;
}

export function resolveVideoPlan(
  model: VideoModel, data: VideoGenNodeData, prompt: string,
  media: readonly SeedanceConnectedMedia[], firstLast: boolean, t: TFunction
): VideoPlan {
  const options = model.options;
  const mode: VideoInputMode = firstLast ? 'frames' : media.length ? 'reference' : 'text';
  const aspectRatios = mode !== 'text' && options.reference_landscape_only
    ? options.aspect_ratios.filter(ratio => ratio === '16:9')
    : options.aspect_ratios;
  const aspectRatio = aspectRatios.includes(data.aspectRatio)
    ? data.aspectRatio
    : aspectRatios.includes(options.default_aspect_ratio) ? options.default_aspect_ratio : aspectRatios[0];
  const resolution = data.resolution && options.resolutions.includes(data.resolution)
    ? data.resolution : options.default_resolution;
  const seconds = data.duration !== undefined && options.durations.includes(data.duration)
    ? data.duration : options.default_duration;
  const price = options.sale_prices[resolution];
  const estimatedSale = typeof price === 'number' ? (price * (options.billing_unit === 'second' ? seconds : 1)) / 10_000 : null;
  const paths: Record<SeedanceConnectedMedia['type'], string[]> = { image: [], video: [], audio: [] };
  for (const input of media) {
    const path = input.url && resolveImageCommandSource(input.url);
    if (path) paths[input.type].push(path);
  }
  const request = {
    public_model_id: model.public_model_id, prompt: prompt.trim().replace(/[@＠]图(?=\d)/gu, '@图片'),
    images: paths.image, videos: paths.video, audios: paths.audio,
    params: { mode, aspect_ratio: aspectRatio, resolution, seconds },
  };
  const validate = () => {
    if (data.workflowImageNodeId && !media.some(input =>
      input.type === 'image' && input.sourceNodeId === data.workflowSelectedImageId)) {
      return t('node.videoGen.validation.workflow_candidate_required');
    }
    const images = paths.image.length;
    const videos = paths.video.length;
    const audios = paths.audio.length;
    if (images + videos + audios !== media.length) return t('node.videoGen.validation.media_url_required');
    if (firstLast) {
      if (videos + audios) return t('node.videoGen.validation.strict_frame_requires_images');
      if (!images || media[0]?.targetHandle === 'target-last') return t('node.videoGen.validation.first_frame_required');
      if (images > 2) return t('node.videoGen.validation.strict_frame_input_limit');
    }
    if (images < options.min_images) return t('node.videoGen.minimumImages', { count: options.min_images });
    if (!options.modes.includes(mode) || !aspectRatio) return t('node.videoGen.modelNotSupported');
    if (images > options.max_images || videos > options.max_videos || audios > options.max_audios || media.length > options.max_total) {
      return t('node.videoGen.mediaLimits', { ...options });
    }
    if (!request.prompt) return t('node.videoGen.validation.prompt_required');
    if (request.prompt.length > 16_000) return t('node.videoGen.promptTooLong');
    const counts = { 图片: images, 视频: videos, 音频: audios };
    for (const match of request.prompt.matchAll(/[@＠](图片|视频|音频)(\d+)/gu)) {
      const index = Number(match[2]);
      if (index < 1 || index > counts[match[1] as keyof typeof counts]) return t('node.videoGen.invalidReference');
    }
    return null;
  };
  return { request, estimatedSale, aspectRatios, error: validate() };
}
