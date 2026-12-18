import { useEffect, useRef } from 'react';

import {
  collectCanvasImageDisplayTiersJobs,
  collectCanvasImagePreviewJobs,
  createBlockedPreviewPatch,
  createCanvasImageDisplayTiersPatch,
  createCanvasImagePreviewPatch,
  getCanvasImageBackfillJobKey,
  getCanvasImagePreviewJobKey,
  type CanvasImageBackfillJob,
} from '@/features/canvas/application/canvasImagePreviewBackfill';
import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import {
  CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
  createNodeImageDisplayTiers,
  createNodeImagePreview,
  isPermanentImageFailure,
} from '@/features/canvas/application/imageData';
import type {
  CanvasImageDisplayTiers,
  CanvasNodeData,
  CanvasWorkflowNode,
} from '@/features/canvas/domain/canvasNodes';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';

const BACKFILL_IDLE_DELAY_MS = 700;
const MAX_TIER_ATTEMPTS = 3;

interface BackfillResult {
  preview?: { previewImageUrl: string; referenceImageUrl: string };
  tiers?: CanvasImageDisplayTiers;
}

interface PendingBackfillResult extends BackfillResult {
  job: CanvasImageBackfillJob;
}

interface UseCanvasImagePreviewBackfillInput {
  projectId: string | null;
  workflowNodes: readonly CanvasWorkflowNode[];
  updateNodeDataWithoutHistory: (nodeId: string, data: Partial<CanvasNodeData>) => void;
}

export function useCanvasImagePreviewBackfill({
  projectId,
  workflowNodes,
  updateNodeDataWithoutHistory,
}: UseCanvasImagePreviewBackfillInput): void {
  const completedJobKeysRef = useRef(new Set<string>());
  const tierRetriesRef = useRef(new Map<string, { failures: number; readyAt: number }>());
  const scheduleRef = useRef<((delayMs: number) => void) | null>(null);
  const pendingResultsRef = useRef(new Map<string, PendingBackfillResult>());
  const runningRef = useRef(false);
  const projectRunTokenRef = useRef(0);
  // Applying a preview patch changes workflowNodes. The running loop reads the
  // latest nodes from here instead of being cancelled by every re-render, which
  // used to discard the in-flight preview and stall when it outlived the delay.
  const workflowNodesRef = useRef(workflowNodes);
  workflowNodesRef.current = workflowNodes;

  useEffect(() => {
    completedJobKeysRef.current.clear();
    tierRetriesRef.current.clear();
    pendingResultsRef.current.clear();
    projectRunTokenRef.current += 1;
    // A previous project can still be decoding in Tauri. Its token prevents it
    // from changing the current project's queue after it completes.
    runningRef.current = false;
    return () => {
      projectRunTokenRef.current += 1;
    };
  }, [projectId]);

  useEffect(() => {
    if (!projectId) {
      return;
    }

    let timer: number | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const findJob = (): CanvasImageBackfillJob | undefined => {
      const nodes = workflowNodesRef.current;
      const previewJob = collectCanvasImagePreviewJobs(nodes).find(
        (candidate) => !completedJobKeysRef.current.has(getCanvasImagePreviewJobKey(candidate))
      );
      if (previewJob) return previewJob;

      const now = performance.now();
      let nextRetryAt = Infinity;
      const tierJob = collectCanvasImageDisplayTiersJobs(nodes).find((candidate) => {
        const key = getCanvasImageBackfillJobKey(candidate);
        if (completedJobKeysRef.current.has(key)) return false;
        const retry = tierRetriesRef.current.get(key);
        if (!retry || retry.readyAt <= now) return true;
        nextRetryAt = Math.min(nextRetryAt, retry.readyAt);
        return false;
      });
      if (!tierJob && nextRetryAt < Infinity) scheduleRef.current?.(nextRetryAt - now);
      return tierJob;
    };

    const runJob = async (job: CanvasImageBackfillJob): Promise<BackfillResult | null> => {
      if (job.kind === 'displayTiers') {
        const tiers = await createNodeImageDisplayTiers({
          imageUrl: job.imageUrl,
          previewImageUrl: job.previewImageUrl,
          referenceImageUrl: job.referenceImageUrl,
        }, projectId);
        return tiers ? { tiers } : null;
      }

      const prepared = await createNodeImagePreview(
        job.imageUrl,
        CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
        projectId
      );
      return {
        preview: {
          previewImageUrl: prepared.previewImageUrl,
          referenceImageUrl: prepared.referenceImageUrl,
        },
      };
    };

    const applyResult = (pending: PendingBackfillResult): void => {
      const node = useCanvasStore.getState().nodes.find((item) => item.id === pending.job.nodeId);
      if (!node) {
        return;
      }
      const patch = pending.job.kind !== 'displayTiers'
        ? (pending.preview ? createCanvasImagePreviewPatch(node, pending.job, pending.preview) : null)
        : (pending.tiers ? createCanvasImageDisplayTiersPatch(node, pending.job, pending.tiers) : null);
      if (patch) {
        updateNodeDataWithoutHistory(pending.job.nodeId, patch);
      }
    };

    const run = async () => {
      if (runningRef.current) {
        return;
      }
      const runToken = projectRunTokenRef.current;
      runningRef.current = true;

      try {
        while (
          runToken === projectRunTokenRef.current
          && !useCanvasImageQualityStore.getState().isInteractionActive
        ) {
          for (const [key, pending] of pendingResultsRef.current) {
            applyResult(pending);
            completedJobKeysRef.current.add(key);
            pendingResultsRef.current.delete(key);
          }

          const job = findJob();
          if (!job) {
            return;
          }

          const key = getCanvasImageBackfillJobKey(job);
          try {
            const result = await runJob(job);
            if (runToken !== projectRunTokenRef.current) {
              return;
            }
            tierRetriesRef.current.delete(key);
            if (!result) {
              completedJobKeysRef.current.add(key);
              continue;
            }
            if (useCanvasImageQualityStore.getState().isInteractionActive) {
              pendingResultsRef.current.set(key, { job, ...result });
              return;
            }
            applyResult({ job, ...result });
            completedJobKeysRef.current.add(key);
          } catch (error) {
            if (runToken !== projectRunTokenRef.current) {
              return;
            }
            const failures = (tierRetriesRef.current.get(key)?.failures ?? 0) + 1;
            if (isPermanentImageFailure(error)) {
              const node = useCanvasStore.getState().nodes.find((item) => item.id === job.nodeId);
              const patch = node && createBlockedPreviewPatch(node, job);
              if (patch) updateNodeDataWithoutHistory(job.nodeId, patch);
            } else if (job.kind === 'displayTiers' && failures < MAX_TIER_ATTEMPTS) {
              const delay = BACKFILL_IDLE_DELAY_MS * 2 ** (failures - 1);
              tierRetriesRef.current.set(key, { failures, readyAt: performance.now() + delay });
              continue;
            }
            tierRetriesRef.current.delete(key);
            completedJobKeysRef.current.add(key);
            logger.warn('[canvas-image-preview] unable to backfill image data', {
              nodeId: job.nodeId,
              kind: job.kind,
              error,
            });
          }
        }
      } finally {
        if (runToken === projectRunTokenRef.current) {
          runningRef.current = false;
        }
      }
    };

    const schedule = (delayMs: number) => {
      clearTimer();
      if (useCanvasImageQualityStore.getState().isInteractionActive) {
        return;
      }
      timer = window.setTimeout(() => {
        timer = null;
        void run();
      }, delayMs);
    };

    scheduleRef.current = schedule;
    schedule(BACKFILL_IDLE_DELAY_MS);

    const unsubscribe = useCanvasImageQualityStore.subscribe((state, previousState) => {
      if (state.isInteractionActive === previousState.isInteractionActive) {
        return;
      }
      if (state.isInteractionActive) {
        clearTimer();
      } else {
        schedule(BACKFILL_IDLE_DELAY_MS);
      }
    });

    return () => {
      scheduleRef.current = null;
      clearTimer();
      unsubscribe();
    };
  }, [projectId, updateNodeDataWithoutHistory, workflowNodes]);
}
