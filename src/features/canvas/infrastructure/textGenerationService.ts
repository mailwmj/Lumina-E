import {
  generateText as invokeGenerateText,
  type GenerateTextRequest,
} from '@/commands/ai';
import type { ManagedError } from '@/commands/managed';
import type { GenerateTextPayload } from '@/features/canvas/application/ports';
import {
  resolveEffectiveReasoningEffort,
  resolveTextModelSelection,
} from '@/features/canvas/application/textModelSelection';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';

async function blobToDataUrl(blobUrl: string): Promise<string> {
  const response = await fetch(blobUrl);
  if (!response.ok) {
    const error: ManagedError = { code: 'invalid_input', retryable: false };
    throw error;
  }
  const blob = await response.blob();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject({ code: 'invalid_input', retryable: false } satisfies ManagedError);
    reader.readAsDataURL(blob);
  });
}

function isAllowedDirectImagePath(source: string): boolean {
  if (source.startsWith('//') || source.startsWith('\\\\')) {
    return false;
  }
  const lower = source.toLowerCase();
  if (
    lower.startsWith('data:image/')
    || lower.startsWith('http://asset.localhost/')
    || lower.startsWith('https://asset.localhost/')
    || lower.startsWith('asset://localhost/')
    || lower.startsWith('asset:///')
    || lower.startsWith('file:///')
    || lower.startsWith('file://localhost/')
  ) {
    return true;
  }
  if (
    lower.startsWith('http://')
    || lower.startsWith('https://')
    || lower.startsWith('ftp://')
    || lower.startsWith('tauri://')
    || lower.startsWith('app://')
    || lower.startsWith('asset://')
    || lower.startsWith('file://')
    || lower.startsWith('blob:')
  ) {
    return false;
  }
  return source.startsWith('/') || source.startsWith('\\') || /^[a-z]:[\\/]/i.test(source);
}

export async function normalizeTextImagePaths(images: string[]): Promise<string[]> {
  return await Promise.all(images.map(async (rawSource) => {
    const source = rawSource.trim();
    if (!source) {
      const error: ManagedError = { code: 'invalid_input', retryable: false };
      throw error;
    }
    if (source.toLowerCase().startsWith('blob:')) {
      const converted = await blobToDataUrl(source);
      if (!converted.toLowerCase().startsWith('data:image/')) {
        const error: ManagedError = { code: 'invalid_input', retryable: false };
        throw error;
      }
      return converted;
    }
    if (isAllowedDirectImagePath(source)) {
      return source;
    }
    const error: ManagedError = { code: 'invalid_input', retryable: false };
    throw error;
  }));
}

export function createGenerateTextRequest(payload: GenerateTextPayload): GenerateTextRequest {
  const publicModelId = payload.publicModelId.trim();
  const resolvedModel = resolveTextModelSelection(
    useManagedCatalogStore.getState().models,
    publicModelId,
  );
  const reasoningEffort = resolveEffectiveReasoningEffort(
    payload.reasoningEffort,
    resolvedModel,
  );
  const imagePaths = payload.imagePaths && payload.imagePaths.length > 0
    ? [...payload.imagePaths]
    : undefined;
  return {
    public_model_id: publicModelId,
    text: payload.text,
    ...(imagePaths ? { image_paths: imagePaths } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
  };
}

export async function generateText(payload: GenerateTextPayload): Promise<string> {
  const publicModelId = payload.publicModelId.trim();
  if (!publicModelId) {
    const error: ManagedError = { code: 'model_unavailable', retryable: false };
    throw error;
  }

  const imagePaths = await normalizeTextImagePaths(payload.imagePaths ?? []);
  return await invokeGenerateText(createGenerateTextRequest({
    ...payload,
    publicModelId,
    imagePaths,
  }));
}
