import { invoke, isTauri } from '@tauri-apps/api/core';

import { extractManagedError, type ManagedError } from '@/commands/managed';
import {
  resolveEffectiveReasoningEffort,
  resolveTextModelSelection,
} from '@/features/canvas/application/textModelSelection';
import { normalizeTextImagePaths } from '@/features/canvas/infrastructure/textGenerationService';
import type { TextReasoningEffort } from '@/features/canvas/models/types';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { logger } from '@/lib/logger';

export interface TextPolishPayload {
  text: string;
  referenceImages?: string[];
  // 视频元信息字段
  videoDuration?: string;
  videoResolution?: string;
  videoAspectRatio?: string;
  videoShotType?: string;
  videoShotSize?: string;
  videoAngle?: string;
  videoCameraMovement?: string;
  videoCameraSpeed?: string;
  // 是否为首尾帧模式
  isVideoFrame?: boolean;
  // 自定义润色提示词模板（可选）
  customPrompt?: string;
  // 提示词模板类型：image、text 或 video
  promptType?: string;
  reasoningEffort?: TextReasoningEffort;
}

export interface TextPolishResult {
  polished: string;
}

export async function polishText(
  payload: TextPolishPayload,
  publicModelId: string
): Promise<TextPolishResult> {
  if (!isTauri()) {
    throw new Error('当前不是 Tauri 容器环境，请使用 `npm run tauri dev` 启动');
  }

  const trimmedModelId = publicModelId.trim();
  if (!trimmedModelId) {
    const error: ManagedError = { code: 'model_unavailable', retryable: false };
    throw error;
  }

  const imagePaths = payload.referenceImages && payload.referenceImages.length > 0
    ? await normalizeTextImagePaths(payload.referenceImages)
    : null;
  const resolvedModel = resolveTextModelSelection(
    useManagedCatalogStore.getState().models,
    trimmedModelId,
  );
  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(
    payload.reasoningEffort,
    resolvedModel,
  );

  logger.info('[TextPolish] polishing text', {
    publicModelId: trimmedModelId,
    textLength: payload.text.length,
    imagePathsCount: imagePaths?.length ?? 0,
  });

  try {
    const result = await invoke<string>('polish_text', {
      request: {
        public_model_id: trimmedModelId,
        text: payload.text,
        image_paths: imagePaths,
        custom_prompt: (payload.customPrompt && payload.customPrompt.trim().length > 0)
          ? payload.customPrompt
          : null,
        video_duration: payload.videoDuration ?? null,
        video_resolution: payload.videoResolution ?? null,
        video_aspect_ratio: payload.videoAspectRatio ?? null,
        video_shot_type: payload.videoShotType ?? null,
        video_shot_size: payload.videoShotSize ?? null,
        video_angle: payload.videoAngle ?? null,
        video_camera_movement: payload.videoCameraMovement ?? null,
        video_camera_speed: payload.videoCameraSpeed ?? null,
        is_video_frame: payload.isVideoFrame ?? null,
        prompt_type: payload.promptType ?? null,
        reasoning_effort: effectiveReasoningEffort,
      },
    });

    logger.info('[TextPolish] success', {
      resultLength: result.length,
    });

    return { polished: result };
  } catch (error) {
    const managed = extractManagedError(error);
    logger.error('[TextPolish] failed', { code: managed?.code ?? 'unknown' });
    if (managed) {
      throw managed;
    }
    const fallback: ManagedError = { code: 'upstream_error', retryable: false };
    throw fallback;
  }
}
