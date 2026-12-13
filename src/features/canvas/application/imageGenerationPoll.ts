import type { TFunction } from 'i18next';
import { embedStoryboardImageMetadata } from '@/commands/image';
import { extractManagedError, type ManagedError } from '@/commands/managed';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';
import { canvasAiGateway } from './canvasServices';
import { completeImageGenerationResult } from './completeImageGenerationResult';
import { isGenerationJobCurrent } from './generationJobGuard';
import {
  resolveGenerationPollDelay,
  resolveImageGenerationRecoveryState,
} from './generationJobRecovery';
import {
  CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
  createNodeImagePreview,
} from './imageData';

interface GenerationStoryboardMetadata {
  gridRows: number;
  gridCols: number;
  frameNotes: string[];
}

export interface PollExportImageJobOptions {
  nodeId: string;
  projectId?: string;
  t: TFunction;
  isMounted: () => boolean;
  pollIntervalMs?: number;
  sleep?: (delayMs: number) => Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 1400;

function formatRecoveryError(t: TFunction, lastError: ManagedError | string | null | undefined): string | null {
  if (!lastError) {
    return null;
  }
  if (typeof lastError === 'string') {
    const managed = extractManagedError(lastError);
    return managed ? getManagedErrorMessage(t, managed) : lastError;
  }
  return getManagedErrorMessage(t, lastError);
}

function failExportImageNode(
  nodeId: string,
  errorMessage: string,
  errorCode: string | null,
  retryable: boolean
): void {
  useCanvasStore.getState().updateNodeData(nodeId, {
    isGenerating: false,
    generationStartedAt: null,
    generationJobId: null,
    generationProviderId: null,
    generationProviderName: null,
    generationModelName: null,
    generationClientSessionId: null,
    generationStoryboardMetadata: undefined,
    generationError: errorMessage,
    generationErrorCode: errorCode,
    generationErrorRetryable: retryable,
    generationErrorDetails: errorCode,
    generationRecoveryState: null,
    generationRetryCount: 0,
    generationNextRetryAt: null,
    generationRetryError: null,
  });
}

export async function pollExportImageGenerationJob({
  nodeId,
  projectId,
  t,
  isMounted,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  sleep = (delayMs) => new Promise<void>((resolve) => {
    window.setTimeout(resolve, delayMs);
  }),
}: PollExportImageJobOptions): Promise<void> {
  while (true) {
    if (!isMounted()) {
      break;
    }

    const store = useCanvasStore.getState();
    const currentNode = store.nodes.find((node) => node.id === nodeId);
    if (!currentNode) {
      break;
    }

    const currentData = currentNode.data as Record<string, unknown>;
    const jobId = typeof currentData.generationJobId === 'string' ? currentData.generationJobId : '';
    const isGenerating = currentData.isGenerating === true;
    if (!jobId || !isGenerating) {
      break;
    }

    const shouldRetryAfterManualIntervention = currentData.generationRecoveryState === 'retry_requested';
    let status;
    try {
      status = shouldRetryAfterManualIntervention
        ? await canvasAiGateway.retryGenerateImageJob(jobId)
        : await canvasAiGateway.getGenerateImageJob(jobId);
    } catch (error) {
      if (!isMounted()) {
        break;
      }
      const managedError = extractManagedError(error);
      logger.warn('[GenerationJob] poll failed', {
        nodeId,
        jobId,
        manualRequery: shouldRetryAfterManualIntervention,
        errorCode: managedError?.code ?? 'unknown',
      });
      if (managedError) {
        failExportImageNode(
          nodeId,
          getManagedErrorMessage(t, managedError),
          managedError.code,
          managedError.retryable
        );
        break;
      }
      await sleep(pollIntervalMs);
      continue;
    }

    if (!isMounted()) {
      break;
    }

    if (status.status === 'running') {
      const recoveryState = resolveImageGenerationRecoveryState(status.recovery);
      const recoveryRetryCount = status.recovery?.retry_count ?? 0;
      const recoveryNextRetryAt = status.recovery?.next_retry_at ?? null;
      const recoveryError = formatRecoveryError(t, status.recovery?.last_error);
      if (
        currentData.generationRecoveryState !== recoveryState
        || currentData.generationRetryCount !== recoveryRetryCount
        || currentData.generationNextRetryAt !== recoveryNextRetryAt
        || currentData.generationRetryError !== recoveryError
      ) {
        useCanvasStore.getState().updateNodeDataWithoutHistory(nodeId, {
          generationRecoveryState: recoveryState,
          generationRetryCount: recoveryRetryCount,
          generationNextRetryAt: recoveryNextRetryAt,
          generationRetryError: recoveryError,
        });
      }

      if (recoveryState === 'attention_required') {
        break;
      }

      await sleep(resolveGenerationPollDelay(status.recovery, Date.now(), pollIntervalMs));
      continue;
    }

    if (status.status === 'succeeded' && typeof status.local_path === 'string' && status.local_path.trim()) {
      if (!isGenerationJobCurrent(nodeId, jobId)) {
        break;
      }

      const localImagePath = status.local_path.trim();
      const storyboardMetadataRaw = currentData.generationStoryboardMetadata as GenerationStoryboardMetadata | undefined;
      const hasStoryboardMetadata = Boolean(
        storyboardMetadataRaw
        && Number.isFinite(storyboardMetadataRaw.gridRows)
        && Number.isFinite(storyboardMetadataRaw.gridCols)
        && Array.isArray(storyboardMetadataRaw.frameNotes)
      );
      let imageWithMetadata = localImagePath;
      if (hasStoryboardMetadata && storyboardMetadataRaw) {
        imageWithMetadata = await embedStoryboardImageMetadata(localImagePath, {
          gridRows: Math.max(1, Math.round(storyboardMetadataRaw.gridRows)),
          gridCols: Math.max(1, Math.round(storyboardMetadataRaw.gridCols)),
          frameNotes: storyboardMetadataRaw.frameNotes,
        }, projectId).catch((error) => {
          logger.warn('[GenerationJob] embed storyboard metadata failed', {
            nodeId,
            error,
          });
          return localImagePath;
        });

        if (!isGenerationJobCurrent(nodeId, jobId)) {
          break;
        }
      }

      const preview = await createNodeImagePreview(
        imageWithMetadata,
        CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
        projectId
      ).catch((error) => {
        logger.warn('[GenerationJob] Failed to create image preview, using original image', {
          nodeId,
          error,
        });
        return null;
      });

      if (!isGenerationJobCurrent(nodeId, jobId)) {
        break;
      }

      completeImageGenerationResult(nodeId, {
        imageUrl: imageWithMetadata,
        previewImageUrl: preview?.previewImageUrl ?? imageWithMetadata,
        referenceImageUrl: preview?.referenceImageUrl ?? imageWithMetadata,
        generatedImageHasAlpha: preview?.sourceHasAlpha,
        aspectRatio: typeof currentData.aspectRatio === 'string' ? currentData.aspectRatio : undefined,
      });
      break;
    }

    const managedError = status.error ? extractManagedError(status.error) : null;
    if (managedError) {
      failExportImageNode(
        nodeId,
        getManagedErrorMessage(t, managedError),
        managedError.code,
        managedError.retryable
      );
    } else if (status.status === 'cancelled') {
      failExportImageNode(nodeId, t('managed.error.cancelled'), 'cancelled', false);
    } else if (status.status === 'not_found') {
      failExportImageNode(nodeId, t('node.imageNode.jobNotFound'), 'invalid_input', false);
    } else {
      failExportImageNode(nodeId, t('managed.error.unknown'), 'unknown', false);
    }
    break;
  }
}
