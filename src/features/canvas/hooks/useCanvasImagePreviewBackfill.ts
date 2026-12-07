import { useEffect, useRef } from 'react';

import {
  collectCanvasImagePreviewJobs,
  createCanvasImagePreviewPatch,
  getCanvasImagePreviewJobKey,
  type CanvasImagePreviewJob,
} from '@/features/canvas/application/canvasImagePreviewBackfill';
import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import {
  CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
  createNodeImagePreview,
} from '@/features/canvas/application/imageData';
import type {
  CanvasNodeData,
  CanvasWorkflowNode,
} from '@/features/canvas/domain/canvasNodes';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';

const BACKFILL_IDLE_DELAY_MS = 700;

interface PendingPreviewResult {
  job: CanvasImagePreviewJob;
  previewImageUrl: string;
  referenceImageUrl: string;
}

interface UseCanvasImagePreviewBackfillInput {
  projectId: string | null;
  workflowNodes: readonly CanvasWorkflowNode[];
  isInteractionActive?: boolean;
  updateNodeDataWithoutHistory: (nodeId: string, data: Partial<CanvasNodeData>) => void;
}

export function useCanvasImagePreviewBackfill({
  projectId,
  workflowNodes,
  isInteractionActive,
  updateNodeDataWithoutHistory,
}: UseCanvasImagePreviewBackfillInput): void {
  const completedJobKeysRef = useRef(new Set<string>());
  const pendingResultsRef = useRef(new Map<string, PendingPreviewResult>());
  const runningRef = useRef(false);
  const projectRunTokenRef = useRef(0);
  // Applying a preview patch changes workflowNodes. The running loop reads the
  // latest nodes from here instead of being cancelled by every re-render, which
  // used to discard the in-flight preview and stall when it outlived the delay.
  const workflowNodesRef = useRef(workflowNodes);
  workflowNodesRef.current = workflowNodes;

  useEffect(() => {
    completedJobKeysRef.current.clear();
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
            const node = useCanvasStore.getState().nodes.find((item) => item.id === pending.job.nodeId);
            if (node) {
              const patch = createCanvasImagePreviewPatch(
                node,
                pending.job,
                pending
              );
              if (patch) {
                updateNodeDataWithoutHistory(pending.job.nodeId, patch);
              }
            }
            completedJobKeysRef.current.add(key);
            pendingResultsRef.current.delete(key);
          }

          const jobs = collectCanvasImagePreviewJobs(workflowNodesRef.current);
          const job = jobs.find((candidate) => !completedJobKeysRef.current.has(
            getCanvasImagePreviewJobKey(candidate)
          ));
          if (!job) {
            return;
          }

          const key = getCanvasImagePreviewJobKey(job);
          try {
            const prepared = await createNodeImagePreview(
              job.imageUrl,
              CANVAS_IMAGE_PREVIEW_MAX_DIMENSION,
              projectId
            );
            if (runToken !== projectRunTokenRef.current) {
              return;
            }
            if (useCanvasImageQualityStore.getState().isInteractionActive) {
              pendingResultsRef.current.set(key, {
                job,
                previewImageUrl: prepared.previewImageUrl,
                referenceImageUrl: prepared.referenceImageUrl,
              });
              return;
            }

            const node = useCanvasStore.getState().nodes.find((item) => item.id === job.nodeId);
            if (node) {
              const patch = createCanvasImagePreviewPatch(node, job, prepared);
              if (patch) {
                updateNodeDataWithoutHistory(job.nodeId, patch);
              }
            }
            completedJobKeysRef.current.add(key);
          } catch (error) {
            if (runToken !== projectRunTokenRef.current) {
              return;
            }
            completedJobKeysRef.current.add(key);
            logger.warn('[canvas-image-preview] unable to create preview', {
              nodeId: job.nodeId,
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

    const schedule = () => {
      clearTimer();
      const interactionActive = isInteractionActive
        ?? useCanvasImageQualityStore.getState().isInteractionActive;
      if (interactionActive) {
        return;
      }
      timer = window.setTimeout(() => {
        timer = null;
        void run();
      }, BACKFILL_IDLE_DELAY_MS);
    };

    schedule();

    const unsubscribe = isInteractionActive === undefined
      ? useCanvasImageQualityStore.subscribe((state, previousState) => {
        if (state.isInteractionActive === previousState.isInteractionActive) {
          return;
        }
        if (state.isInteractionActive) {
          clearTimer();
        } else {
          schedule();
        }
      })
      : null;

    return () => {
      clearTimer();
      unsubscribe?.();
    };
  }, [isInteractionActive, projectId, updateNodeDataWithoutHistory, workflowNodes]);
}
