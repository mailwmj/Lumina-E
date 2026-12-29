import { isDesktop } from '@/platform/runtime';
import {
  cancelGenerateImageJob,
  getGenerateImageJob,
  retryGenerateImageJob,
  submitGenerateImageJob,
  type ImageJobInput,
} from '@/commands/ai';
import type { ManagedError } from '@/commands/managed';
import { persistImageLocally } from '@/features/canvas/application/imageData';

import type {
  AiGateway,
  GenerateImagePayload,
} from '../application/ports';
import { submitGenerationJobBatch } from '../application/generationJobBatch';

function isRemoteOrDisallowedReferenceUrl(source: string): boolean {
  if (source.startsWith('//') || source.startsWith('\\\\')) {
    return true;
  }
  const lower = source.toLowerCase();
  if (
    lower.startsWith('http://asset.localhost/')
    || lower.startsWith('https://asset.localhost/')
    || lower.startsWith('asset://localhost/')
    || lower.startsWith('asset:///')
    || lower.startsWith('file://')
    || lower.startsWith('data:')
  ) {
    return false;
  }
  return (
    lower.startsWith('http://')
    || lower.startsWith('https://')
    || lower.startsWith('blob:')
    || lower.startsWith('ftp://')
    || lower.startsWith('tauri://')
    || lower.startsWith('app://')
    || lower.startsWith('asset://')
  );
}

async function normalizeReferenceImages(payload: GenerateImagePayload): Promise<string[]> {
  const rawImages = payload.referenceImages ?? [];
  if (rawImages.length === 0) {
    return [];
  }

  const projectId = payload.outputScope.type === 'project'
    ? payload.outputScope.project_id
    : undefined;

  return await Promise.all(
    rawImages.map(async (source) => {
      const trimmed = source.trim();
      if (!isDesktop()) return persistImageLocally(trimmed, projectId);
      if (!trimmed || isRemoteOrDisallowedReferenceUrl(trimmed)) {
        const error: ManagedError = { code: 'invalid_input', retryable: false };
        throw error;
      }
      if (trimmed.toLowerCase().startsWith('data:')) {
        return await persistImageLocally(trimmed, projectId);
      }
      return trimmed;
    })
  );
}

function buildImageJobInput(
  payload: GenerateImagePayload,
  referenceImages: string[],
  index = 0
): ImageJobInput {
  return {
    ...(payload.live && { live: payload.live[index] }),
    public_model_id: payload.publicModelId,
    prompt: payload.prompt,
    aspect_ratio: payload.aspectRatio,
    resolution: payload.resolution,
    reference_images: referenceImages,
    output_scope: payload.outputScope,
    ...(payload.transparentBackground !== undefined
      ? { transparent_background: payload.transparentBackground }
      : {}),
    ...(payload.extraParams !== undefined ? { extra_params: payload.extraParams } : {}),
  };
}

export const tauriAiGateway: AiGateway = {
  submitGenerateImageJob: async (payload: GenerateImagePayload) => {
    const normalizedReferenceImages = await normalizeReferenceImages(payload);
    return await submitGenerateImageJob(buildImageJobInput(payload, normalizedReferenceImages));
  },
  submitGenerateImageJobs: async (payload, outputCount, onSettled, beforeSubmit) => {
    const normalizedReferenceImages = await normalizeReferenceImages(payload);
    beforeSubmit();
    const safeOutputCount = Math.max(1, Math.min(4, Math.floor(outputCount)));
    return submitGenerationJobBatch({
      outputCount: safeOutputCount,
      submit: index => submitGenerateImageJob(buildImageJobInput(payload, normalizedReferenceImages, index)),
      onSettled,
    });
  },
  getGenerateImageJob,
  retryGenerateImageJob,
  cancelGenerateImageJob,
};
