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

export function availableVideoDurations(options: PublicVideoOptions, images: number, hasTimedMedia: boolean) {
  const limit = options.rules?.short_seconds_max_images;
  if (limit === undefined || (!hasTimedMedia && images <= limit)) return options.durations;
  const shortest = Math.min(...options.durations);
  return options.durations.filter(seconds => seconds !== shortest);
}

export function exceedsVideoLimits(media: readonly SeedanceConnectedMedia[], options: PublicVideoOptions) {
  const counts = { image: 0, video: 0, audio: 0 };
  for (const item of media) counts[item.type]++;
  return counts.image > options.max_images || counts.video > options.max_videos
    || counts.audio > options.max_audios || media.length > options.max_total;
}

interface VideoPlan {
  durations: number[];
  unitSale: number | null;
  referenceCostWarning: boolean;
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
  const images = media.filter(item => item.type === 'image').length;
  const durations = availableVideoDurations(options, images, media.length > images);
  const selected = data.duration ?? options.default_duration;
  const seconds = durations.includes(selected) ? selected
    : selected === Math.min(...options.durations) && durations !== options.durations ? Math.min(...durations)
    : durations.includes(options.default_duration) ? options.default_duration : durations[0];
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
    if (!options.modes.includes(mode) || !aspectRatio || !durations.length) return t('node.videoGen.modelNotSupported');
    if (exceedsVideoLimits(media, options)) {
      return t('node.videoGen.mediaLimits', { ...options });
    }
    if (!request.prompt) return t('node.videoGen.validation.prompt_required');
    const max = options.rules?.prompt_max ?? 16_000;
    if (request.prompt.length > max) return t('node.videoGen.promptTooLong', { max });
    const counts = { 图片: images, 视频: videos, 音频: audios };
    for (const match of request.prompt.matchAll(/[@＠](图片|视频|音频)(\d+)/gu)) {
      const index = Number(match[2]);
      if (index < 1 || index > counts[match[1] as keyof typeof counts]) return t('node.videoGen.invalidReference');
    }
    return null;
  };
  return {
    request, estimatedSale, aspectRatios, durations, error: validate(),
    unitSale: typeof price === 'number' ? price / 10_000 : null,
    referenceCostWarning: !!options.rules?.reference_cost_warning && paths.video.length > 0,
  };
}
