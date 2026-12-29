import type { TFunction } from 'i18next';
import { embedStoryboardImageMetadata } from '@/commands/image';
import { extractManagedError, type ManagedError } from '@/commands/managed';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { isDesktop, supportsCommand } from '@/platform/runtime';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';
import { flushCanvasPersist } from './canvasPersistFlush';
import { canvasAiGateway } from './canvasServices';
import { completeImageGenerationResult } from './completeImageGenerationResult';
import { isGenerationJobCurrent } from './generationJobGuard';
import {
  PendingJobLookup,
  querySubmittedJob,
  waitForGenerationPoll,
  resolveGenerationPollDelay,
  resolveImageGenerationRecoveryState,
} from './generationJobRecovery';
import {
  CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
  createNodeImagePreview,
  reduceAspectRatio,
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
  sleep = waitForGenerationPoll,
}: PollExportImageJobOptions): Promise<void> {
  let failures = 0;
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
    const current = () => isMounted() && (isDesktop() || isGenerationJobCurrent(nodeId, jobId));
    let status;
    try {
      status = await querySubmittedJob(() => shouldRetryAfterManualIntervention
        ? canvasAiGateway.retryGenerateImageJob(jobId)
        : canvasAiGateway.getGenerateImageJob(jobId), current, Boolean(currentData.liveBilling));
    } catch (error) {
      if (!current()) {
        break;
      }
      if (currentData.liveBilling && error instanceof PendingJobLookup) {
        store.updateNodeDataWithoutHistory(nodeId, {
          isGenerating: false, generationStartedAt: null, liveBilling: 'uncharged',
          generationError: '图片还没有提交，未扣费。请再次点击生成', generationErrorRetryable: true,
        });
        flushCanvasPersist();
        break;
      }
      if (error instanceof PendingJobLookup) {
        store.updateNodeDataWithoutHistory(nodeId, {
          generationRecoveryState: 'attention_required', generationRetryError: getManagedErrorMessage(t, error),
        });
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

    if (!status || !current()) break;
    if (status.status === 'running') {
      if (!isDesktop() && status.job_id !== jobId) {
        store.updateNodeDataWithoutHistory(nodeId, { generationJobId: status.job_id });
        flushCanvasPersist();
      }
      if (!isDesktop() && status.recovery) {
        failures++;
        status.recovery.retry_count = failures;
        status.recovery.next_retry_at = Date.now() + Math.min(30_000, pollIntervalMs * 2 ** failures);
      } else {
        failures = 0;
      }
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
      const ownsResult = () => (isDesktop() || isMounted()) && isGenerationJobCurrent(nodeId, jobId);
      if (!ownsResult()) {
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
      if (!status.live && hasStoryboardMetadata && storyboardMetadataRaw && supportsCommand('embed_storyboard_image_metadata')) {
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

        if (!ownsResult()) {
          break;
        }
      }

      const preview = await createNodeImagePreview(
        imageWithMetadata,
        CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
        projectId
      ).catch((error) => {
        logger.warn('[GenerationJob] Failed to create image preview', {
          nodeId,
          error,
        });
        return null;
      });

      if (!ownsResult()) {
        break;
      }

      completeImageGenerationResult(nodeId, {
        imageUrl: imageWithMetadata,
        previewImageUrl: preview?.previewImageUrl ?? null,
        referenceImageUrl: preview?.referenceImageUrl ?? null,
        generatedImageHasAlpha: preview?.sourceHasAlpha,
        aspectRatio: status.live?.output
          ? reduceAspectRatio(status.live.output.width, status.live.output.height)
          : typeof currentData.aspectRatio === 'string' ? currentData.aspectRatio : undefined,
      }, status.live);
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
