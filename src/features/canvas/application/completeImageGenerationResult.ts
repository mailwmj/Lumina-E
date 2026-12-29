import type { LiveImageStatus } from '@/commands/ai';
import { isDesktop } from '@/platform/runtime';
import { useCanvasStore } from '@/stores/canvasStore';
import { DEFAULT_ASPECT_RATIO } from '../domain/canvasNodes';

/** Shared success finalizer for the polling path. Durable generationRecord is preserved. */
export function completeImageGenerationResult(nodeId: string, image: {
  imageUrl: string; previewImageUrl: string | null; referenceImageUrl: string | null; aspectRatio?: string;
  generatedImageHasAlpha?: boolean;
}, live?: LiveImageStatus): void {
  if (!isDesktop() && !image.previewImageUrl) {
    image = { ...image, previewImageUrl: image.imageUrl, referenceImageUrl: image.imageUrl };
  }
  useCanvasStore.getState().updateNodeData(nodeId, {
    ...image, aspectRatio: image.aspectRatio?.trim() || DEFAULT_ASPECT_RATIO,
    imagePreviewBlockedFor: image.previewImageUrl === null ? image.imageUrl : null,
    isGenerating: false, generationStartedAt: null, generationJobId: null,
    generationProviderId: null, generationProviderName: null, generationModelName: null,
    generationClientSessionId: null,
    ...(live ? { isSizeManuallyAdjusted: false, livePhase: null, liveBilling: live.billing, liveAmountMicros: live.amountMicros }
      : { generationStoryboardMetadata: undefined }),
    generationError: null, generationErrorCode: null, generationErrorRetryable: null,
    generationErrorDetails: null, generationDebugContext: undefined,
    generationRecoveryState: null, generationRetryCount: 0, generationNextRetryAt: null,
    generationRetryError: null,
  });
}
