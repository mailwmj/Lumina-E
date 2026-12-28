import type { TFunction } from 'i18next';
import { v4 as uuidv4 } from 'uuid';
import { extractManagedError } from '@/commands/managed';
import { getRelayJob, recoverVideoJob, submitVideoJob, type PublicRelayJob } from '@/commands/relay';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { isDesktop } from '@/platform/runtime';
import { useCanvasStore } from '@/stores/canvasStore';
import { flushAllPendingPersists, useProjectStore } from '@/stores/projectStore';
import { isExportVideoNode, type ExportVideoNodeData } from '../domain/canvasNodes';
import { querySubmittedJob, VideoPreparationError, waitForGenerationPoll } from './generationJobRecovery';
import { flushCanvasPersist } from './canvasPersistFlush';
import { createVideoOutputNode } from './videoOutput';
import { validateVideoMedia } from './videoMediaLimits';
import type { VideoModel, VideoRequest } from './videoGenerationPlan';

function videoError(t: TFunction, error: unknown) {
  const managed = extractManagedError(error);
  return managed ? getManagedErrorMessage(t, managed) : t('managed.error.unknown');
}

export function videoResultData(job: PublicRelayJob, t: TFunction): Partial<ExportVideoNodeData> {
  const finished = {
    isGenerating: false, generationStartedAt: null, generationRecoveryState: null, videoRequestId: null,
    generationRetryCount: 0, generationRetryError: null, generationError: null,
  };
  if (job.task !== 'video_generate') return { ...finished, generationError: t('managed.error.unknown') };
  if (job.status === 'running') return { isGenerating: true, relayJobId: job.job_id, videoRequestId: null, generationRecoveryState: null, generationRetryError: null };
  if (job.status === 'succeeded') {
    const video = job.result?.files.find(file => file.role === 'video' && file.format === 'mp4');
    if (video?.path) return { ...finished, videoUrl: video.path };
    return { ...finished, generationError: t('managed.error.download_failed') };
  }
  return {
    ...finished,
    generationError: job.status === 'cancelled' ? t('managed.error.cancelled') : videoError(t, job.error),
  };
}

export async function generateVideo(
  sourceNodeId: string, request: VideoRequest, model: VideoModel, t: TFunction,
  guard?: { onResultCreated: (id: string) => Promise<void>; assertCurrent: () => void },
): Promise<void> {
  const projectId = useProjectStore.getState().currentProjectId;
  if (!projectId) throw new Error(t('node.videoGen.projectChanged'));
  if (model.options.rules) {
    await validateVideoMedia(request, model.options.rules, t);
    guard?.assertCurrent();
    if (useProjectStore.getState().currentProjectId !== projectId) throw new Error(t('node.videoGen.projectChanged'));
  }
  const canvas = useCanvasStore.getState();
  const { resolution, seconds, aspect_ratio } = request.params;
  const videoRequestId = uuidv4();
  const resultId = createVideoOutputNode({
    sourceNodeId, existingNodes: canvas.nodes, existingEdges: canvas.edges,
    addNodeBatch: canvas.addNodeBatch, addEdge: canvas.addEdge,
    data: {
      videoRequestId, isGenerating: true, generationStartedAt: Date.now(),
      generationModelName: model.display_name, model: request.public_model_id,
      videoMode: request.params.mode, resolution, duration: seconds, aspectRatio: aspect_ratio, prompt: request.prompt, hasAudio: undefined,
    },
  });
  if (!resultId) throw new Error(t('node.videoGen.generationFailed'));

  const failBeforeSubmit = (message: string) => canvas.updateNodeDataWithoutHistory(resultId, {
    isGenerating: false, videoRequestId: null, generationStartedAt: null, generationError: message,
  });
  try {
    if (guard) {
      await guard.onResultCreated(resultId);
      guard.assertCurrent();
    }
  } catch (error) {
    if (projectId === useProjectStore.getState().currentProjectId) failBeforeSubmit(t('project.saveFailed'));
    throw error;
  }

  // Persist the correlation ID before sending a paid request, including when the response may be lost.
  const snapshot = useCanvasStore.getState();
  useProjectStore.getState().saveCurrentProject(snapshot.nodes, snapshot.edges, snapshot.currentViewport, snapshot.history);
  const saved = await flushAllPendingPersists();
  const isCurrent = () => projectId === useProjectStore.getState().currentProjectId
    && getVideoNode(resultId)?.videoRequestId === videoRequestId;
  if (!isCurrent()) return;
  if (!saved) {
    failBeforeSubmit(t('project.saveFailed'));
    return;
  }
  try {
    guard?.assertCurrent();
  } catch (error) {
    failBeforeSubmit(t('node.videoGen.projectChanged'));
    throw error;
  }
  let update: Partial<ExportVideoNodeData>;
  try {
    const job = await submitVideoJob({ ...request, client_request_id: videoRequestId, project_id: projectId });
    update = videoResultData(job, t);
  } catch (error) {
    if (error instanceof VideoPreparationError) {
      if (!isCurrent()) return;
      const managed = extractManagedError(error.cause);
      failBeforeSubmit(managed ? getManagedErrorMessage(t, managed) : error.message);
      flushCanvasPersist();
      return;
    }
    const managed = extractManagedError(error);
    const uncertain = !managed || managed.code === 'control_plane_unavailable' || managed.code === 'upstream_timeout';
    update = uncertain
      ? { generationRecoveryState: 'retry_requested', generationRetryError: videoError(t, error) }
      : { videoRequestId: null, isGenerating: false, generationStartedAt: null, generationError: videoError(t, error) };
  }
  if (!isCurrent()) return;
  canvas.updateNodeDataWithoutHistory(resultId, update);
  flushCanvasPersist();
}

function getVideoNode(nodeId: string) {
  const node = useCanvasStore.getState().nodes.find(n => n.id === nodeId);
  return isExportVideoNode(node) && node.data.isGenerating ? node.data : null;
}

interface VideoPollOptions {
  nodeId: string;
  t: TFunction;
  isMounted: () => boolean;
  pollIntervalMs: number;
}

export async function pollVideoResultJob({ nodeId, t, isMounted, pollIntervalMs }: VideoPollOptions) {
  const projectId = useProjectStore.getState().currentProjectId;
  const pending = getVideoNode(nodeId);
  if (!pending || !projectId) return;
  const update = (data: Partial<ExportVideoNodeData>) =>
    useCanvasStore.getState().updateNodeDataWithoutHistory(nodeId, data);
  const active = () => isMounted() && useProjectStore.getState().currentProjectId === projectId;
  if (!pending.relayJobId && pending.videoRequestId) {
    const requestId = pending.videoRequestId;
    const currentRequest = () => active() && getVideoNode(nodeId)?.videoRequestId === requestId;
    try {
      const job = await querySubmittedJob(() => recoverVideoJob(projectId, requestId), currentRequest);
      if (!job || !currentRequest()) return;
      update(videoResultData(job, t));
      if (!isDesktop()) flushCanvasPersist();
    } catch (error) {
      if (!currentRequest()) return;
      if (isDesktop() && extractManagedError(error)?.code === 'job_not_found') {
        update({ isGenerating: false, generationStartedAt: null, videoRequestId: null, generationError: videoError(t, error) });
      } else {
        update({ generationRecoveryState: 'attention_required', generationRetryError: videoError(t, error) });
      }
      return;
    }
  }
  const jobId = getVideoNode(nodeId)?.relayJobId;
  if (!jobId) return;
  const current = () => active() && getVideoNode(nodeId)?.relayJobId === jobId;
  let failures = 0;
  while (current()) {
    let job: PublicRelayJob | undefined;
    let problem: unknown;
    try {
      job = await getRelayJob(jobId);
    } catch (error) {
      problem = error;
    }
    if (!current()) return;
    if (job && job.status !== 'running') {
      update(videoResultData(job, t));
      flushCanvasPersist();
      return;
    }
    if (!job || job.recovery) {
      problem = job?.recovery?.last_error ?? problem;
      failures += 1;
      // Never resubmit a paid job. Manual recovery re-queries the saved ID.
      const managed = extractManagedError(problem);
      const pause = (isDesktop() && failures >= 5) || job?.recovery?.requires_manual_requery || !managed?.retryable;
      update({
        generationRecoveryState: pause ? 'attention_required' : 'retrying',
        generationRetryCount: failures, generationRetryError: videoError(t, problem),
      });
      if (pause) return;
    } else if (getVideoNode(nodeId)?.generationRecoveryState) {
      failures = 0;
      update({ generationRecoveryState: null, generationRetryCount: 0, generationRetryError: null });
    }
    const delay = Math.min(30_000, Math.max(3_000, pollIntervalMs) * 2 ** failures);
    await waitForGenerationPoll(delay);
  }
}
