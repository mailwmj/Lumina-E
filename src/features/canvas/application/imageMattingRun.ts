import type { TFunction } from 'i18next';
import { v4 as uuidv4 } from 'uuid';
import { extractManagedError, type ManagedError, type PublicModel } from '@/commands/managed';
import {
  getRelayJob, submitImageMattingJob,
  type PublicRelayJob,
} from '@/commands/relay';
import {
  CANVAS_NODE_TYPES, DEFAULT_ASPECT_RATIO, EXPORT_RESULT_NODE_DEFAULT_WIDTH,
  EXPORT_RESULT_NODE_LAYOUT_HEIGHT, EXPORT_RESULT_NODE_MIN_HEIGHT, EXPORT_RESULT_NODE_MIN_WIDTH,
  isExportImageNode, isUploadNode,
  type CanvasNode, type ExportImageNodeData, type View3d,
} from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { resolveGenerationPollDelay, resolveImageGenerationRecoveryState } from '@/features/canvas/application/generationJobRecovery';
import { resolveFittedImageNodeSize } from '@/features/canvas/application/imageNodeSizing';
import { resolveImageCommandSource } from '@/features/canvas/application/imageCommandSource';
import { resolveImageResultBatchPositions } from '@/features/canvas/application/imageResultPlacement';
import {
  CANVAS_IMAGE_PREVIEW_MAX_DIMENSION, createNodeImagePreview, loadImageElement,
} from '@/features/canvas/application/imageData';
import {
  MODEL3D_VIEW_ORDER, resolveModel3dViewsState, rewireModel3dViewEdges,
} from '@/features/canvas/application/model3dViewBinding';
import {
  listManagedImageMattingModels, useManagedCatalogStore, type ImageMattingModelDefinition,
} from '@/features/managed/managedCatalogStore';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';

export type ImageMattingRunErrorCode =
  | 'NODE_NOT_FOUND'
  | 'IMAGE_UNAVAILABLE'
  | 'MODEL_REQUIRED'
  | 'SUBMISSION_FAILED'
  | 'PROJECT_CHANGED'
  | 'ALREADY_RUNNING';

export class ImageMattingRunError extends Error {
  constructor(
    readonly code: ImageMattingRunErrorCode,
    message: string,
    readonly managedError?: ManagedError | null
  ) {
    super(message);
    this.name = 'ImageMattingRunError';
  }
}

export interface ImageMattingNodeRunResult {
  sourceNodeId: string;
  resultNodeId: string;
  jobId: string;
  status: 'succeeded' | 'failed' | 'stopped';
}

export interface Model3dMattingViewResult {
  view: View3d;
  resultNodeId: string | null;
  status: 'succeeded' | 'failed';
}

export interface Model3dMattingRunResult {
  targetNodeId: string;
  results: Model3dMattingViewResult[];
  rewiredViewCount: number;
  partialErrorMessage?: string;
}

export interface RunImageMattingNodeOptions {
  t: TFunction;
  onResultNodesCreated?: (resultNodeIds: readonly string[]) => void;
}

export interface RunModel3dViewMattingOptions extends RunImageMattingNodeOptions {
  /** Restricts the run to specific view slots (single-cell menu); defaults to every filled view. */
  views?: readonly View3d[];
}

const MATTING_POLL_INTERVAL_MS = 1400;
const MATTING_EXPECTED_DURATION_MS = 45_000;
/** Transient relay/control-plane failures keep the job id and are retried with backoff. */
const MAX_TRANSIENT_POLL_BACKOFF_MS = 30_000;
/** Downscaled alpha scan: enough to see a single transparent pixel without decoding 4K images. */
const TRANSPARENCY_SCAN_MAX_EDGE = 96;
const MAX_CACHED_TRANSPARENCY = 256;
const inFlightKeys = new Set<string>();

const CLEARED_ERROR_FIELDS = {
  generationError: null,
  generationErrorCode: null,
  generationErrorRetryable: null,
  generationErrorDetails: null,
  generationDebugContext: undefined,
  generationRecoveryState: null,
  generationRetryCount: 0,
  generationNextRetryAt: null,
  generationRetryError: null,
} as const;

interface MattingSubmission {
  key: string;
  sourceNodeId: string;
  imagePath: string;
  job: PublicRelayJob;
}

function resolveActiveProjectId(): string {
  const projectState = useProjectStore.getState();
  return projectState.getCurrentProject()?.id ?? projectState.currentProjectId ?? '';
}

function resolveImageMattingModel(
  models: readonly PublicModel[]
): ImageMattingModelDefinition | null {
  return listManagedImageMattingModels(models)[0] ?? null;
}

/** Quota failures need an explicit remedy because background removal is billed per image. */
export function formatImageMattingErrorMessage(t: TFunction, error: unknown): string {
  const managed = error instanceof ImageMattingRunError ? error.managedError : extractManagedError(error);
  if (managed) {
    return managed.code === 'quota_exceeded'
      ? t('nodeToolbar.removeBackgroundQuotaExceeded')
      : getManagedErrorMessage(t, managed);
  }
  if (error instanceof ImageMattingRunError) {
    if (error.code === 'MODEL_REQUIRED') return t('nodeToolbar.removeBackgroundNoModel');
    return error.code === 'SUBMISSION_FAILED' && error.message
      ? error.message
      : t('nodeToolbar.removeBackgroundFailed');
  }
  return error instanceof Error && error.message.trim()
    ? error.message
    : t('nodeToolbar.removeBackgroundFailed');
}

const transparencyCache = new Map<string, Promise<boolean | null>>();

function scanImageAlpha(image: HTMLImageElement): boolean | null {
  const naturalWidth = image.naturalWidth || image.width;
  const naturalHeight = image.naturalHeight || image.height;
  if (!naturalWidth || !naturalHeight) return null;
  const scale = Math.min(1, TRANSPARENCY_SCAN_MAX_EDGE / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.clearRect(0, 0, width, height);
  context.drawImage(image, 0, 0, width, height);
  let data: Uint8ClampedArray;
  try {
    data = context.getImageData(0, 0, width, height).data;
  } catch (error) {
    // A tainted canvas cannot be sampled; fall back to "unknown" instead of guessing.
    logger.warn('[ImageMatting] alpha scan blocked', { error });
    return null;
  }
  for (let index = 3; index < data.length; index += 4) {
    if (data[index] < 255) return true;
  }
  return false;
}

/** `true` = any transparent pixel, `false` = fully opaque (no alpha or all 255), `null` = unknown. */
export function resolveImageTransparency(source: string): Promise<boolean | null> {
  const commandSource = resolveImageCommandSource(source);
  if (!commandSource || /^(?:https?|data|blob):/i.test(commandSource)) return Promise.resolve(null);
  const cached = transparencyCache.get(commandSource);
  if (cached) return cached;
  const result = loadImageElement(commandSource).then(scanImageAlpha).catch(() => null);
  transparencyCache.set(commandSource, result);
  if (transparencyCache.size > MAX_CACHED_TRANSPARENCY) transparencyCache.delete(transparencyCache.keys().next().value!);
  return result;
}

const waitForPoll = (delayMs: number): Promise<void> =>
  new Promise<void>((resolve) => { globalThis.setTimeout(resolve, Math.max(0, delayMs)); });

function isMattingJobCurrent(nodeId: string, jobId: string): boolean {
  const data = useCanvasStore.getState().nodes.find((node) => node.id === nodeId)?.data as Record<string, unknown> | undefined;
  return data?.relayJobId === jobId && data.isGenerating === true;
}

function resolveSourceAspectRatio(node: CanvasNode | undefined): string {
  const raw = node?.data?.aspectRatio;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_ASPECT_RATIO;
}

/**
 * Creates one transparent-background placeholder per submitted job, next to its source image,
 * inside a single history entry so the batch is one undo step.
 */
function createMattingResultNodes(
  submissions: readonly MattingSubmission[],
  t: TFunction
): Array<string | null> {
  if (submissions.length === 0) return [];
  const store = useCanvasStore.getState();
  store.beginHistoryBatch();
  const nodeIds: Array<string | null> = [];
  try {
    for (const submission of submissions) {
      const state = useCanvasStore.getState();
      const sourceNode = state.nodes.find((node) => node.id === submission.sourceNodeId);
      // The source may be deleted while the submit is in flight; the job result is simply dropped.
      if (!sourceNode) {
        nodeIds.push(null);
        continue;
      }
      const size = resolveFittedImageNodeSize(
        resolveSourceAspectRatio(sourceNode),
        { width: EXPORT_RESULT_NODE_DEFAULT_WIDTH, height: EXPORT_RESULT_NODE_LAYOUT_HEIGHT },
        { minWidth: EXPORT_RESULT_NODE_MIN_WIDTH, minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT });
      const [position] = resolveImageResultBatchPositions({
        sourceNodeId: sourceNode.id,
        nodes: state.nodes,
        edges: state.edges,
        resultSize: size,
        resultCount: 1,
      });
      const title = `${resolveNodeDisplayName(sourceNode.type, sourceNode.data)} · ${t('nodeToolbar.removeBackground')}`;
      const [nodeId] = state.addNodeBatch([{
        type: CANVAS_NODE_TYPES.exportImage,
        position: position ?? { x: 0, y: 0 },
        width: size.width,
        height: size.height,
        data: {
          displayName: title,
          imageUrl: null,
          previewImageUrl: null,
          referenceImageUrl: null,
          aspectRatio: resolveSourceAspectRatio(sourceNode),
          resultKind: 'generic',
          isGenerating: true,
          generationStartedAt: Date.now(),
          generationDurationMs: MATTING_EXPECTED_DURATION_MS,
          generationJobId: null,
          relayJobId: submission.job.job_id,
          ...CLEARED_ERROR_FIELDS,
        } satisfies Partial<ExportImageNodeData>,
      }]);
      if (!nodeId) {
        nodeIds.push(null);
        continue;
      }
      // The history batch snapshot covers node and edge together; the source keeps its own edge.
      useCanvasStore.getState().addEdge(submission.sourceNodeId, nodeId);
      nodeIds.push(nodeId);
    }
  } finally {
    useCanvasStore.getState().endHistoryBatch();
  }
  return nodeIds;
}

function failMattingNode(nodeId: string, message: string, code: string | null, retryable: boolean): void {
  useCanvasStore.getState().updateNodeData(nodeId, {
    ...CLEARED_ERROR_FIELDS,
    isGenerating: false,
    generationStartedAt: null,
    generationJobId: null,
    relayJobId: null,
    generationError: message,
    generationErrorCode: code,
    generationErrorRetryable: retryable,
    generationErrorDetails: code,
  });
}

async function completeMattingNode(nodeId: string, jobId: string, imagePath: string, projectId: string): Promise<void> {
  const preview = await createNodeImagePreview(imagePath, CANVAS_IMAGE_PREVIEW_MAX_DIMENSION, projectId)
    .catch((error) => {
      logger.warn('[ImageMatting] preview failed', { nodeId, error });
      return null;
    });
  if (!isMattingJobCurrent(nodeId, jobId)) return;
  useCanvasStore.getState().updateNodeData(nodeId, {
    imageUrl: imagePath,
    previewImageUrl: preview?.previewImageUrl ?? imagePath,
    referenceImageUrl: preview?.referenceImageUrl ?? imagePath,
    ...(preview?.aspectRatio ? { aspectRatio: preview.aspectRatio } : {}),
    isGenerating: false,
    generationStartedAt: null,
    generationJobId: null,
    relayJobId: null,
    ...CLEARED_ERROR_FIELDS,
  });
}

interface PollMattingOptions {
  nodeId: string;
  projectId: string;
  t: TFunction;
  isActive: () => boolean;
}

const activePollNodeIds = new Set<string>();

/** True while the running app already polls this node, so the resume effect does not double-poll. */
export function isImageMattingPollActive(nodeId: string): boolean {
  return activePollNodeIds.has(nodeId);
}

async function pollMattingJob(options: PollMattingOptions): Promise<'succeeded' | 'failed' | 'stopped'> {
  activePollNodeIds.add(options.nodeId);
  try {
    return await runMattingPollLoop(options);
  } finally {
    activePollNodeIds.delete(options.nodeId);
  }
}

async function runMattingPollLoop({ nodeId, projectId, t, isActive }: PollMattingOptions): Promise<'succeeded' | 'failed' | 'stopped'> {
  while (isActive()) {
    const data = useCanvasStore.getState().nodes.find((node) => node.id === nodeId)?.data as Record<string, unknown> | undefined;
    const jobId = typeof data?.relayJobId === 'string' ? data.relayJobId.trim() : '';
    if (!jobId || data?.isGenerating !== true) return 'stopped';

    let job: PublicRelayJob;
    try {
      job = await getRelayJob(jobId);
    } catch (error) {
      if (!isActive()) return 'stopped';
      const managed = extractManagedError(error);
      logger.warn('[ImageMatting] poll failed', { nodeId, jobId, errorCode: managed?.code ?? 'unknown' });
      if (managed?.retryable && isMattingJobCurrent(nodeId, jobId)) {
        // Keep `relayJobId` so the same job can be queried again after the transient outage.
        const failures = Number(data.generationRetryCount ?? 0) + 1;
        const nextRetryAt = Date.now() + Math.min(
          MAX_TRANSIENT_POLL_BACKOFF_MS,
          MATTING_POLL_INTERVAL_MS * 2 ** Math.min(failures, 4)
        );
        useCanvasStore.getState().updateNodeDataWithoutHistory(nodeId, {
          generationRecoveryState: 'retrying',
          generationRetryCount: failures,
          generationNextRetryAt: nextRetryAt,
          generationRetryError: formatImageMattingErrorMessage(t, error),
        });
        await waitForPoll(nextRetryAt - Date.now());
        continue;
      }
      if (managed) {
        if (isMattingJobCurrent(nodeId, jobId)) {
          failMattingNode(nodeId, formatImageMattingErrorMessage(t, error), managed.code, managed.retryable);
        }
        return 'failed';
      }
      await waitForPoll(MATTING_POLL_INTERVAL_MS);
      continue;
    }

    if (!isActive()) return 'stopped';
    if (job.status === 'running') {
      const recoveryState = resolveImageGenerationRecoveryState(job.recovery);
      const retryCount = job.recovery?.retry_count ?? 0;
      const nextRetryAt = job.recovery?.next_retry_at ?? null;
      const rawLast = job.recovery?.last_error;
      const managedLast = rawLast ? extractManagedError(rawLast) : null;
      const retryError = managedLast
        ? formatImageMattingErrorMessage(t, managedLast)
        : (typeof rawLast === 'string' ? rawLast : null);
      if (data.generationRecoveryState !== recoveryState || data.generationRetryCount !== retryCount
        || data.generationNextRetryAt !== nextRetryAt || data.generationRetryError !== retryError) {
        useCanvasStore.getState().updateNodeDataWithoutHistory(nodeId, {
          generationRecoveryState: recoveryState, generationRetryCount: retryCount,
          generationNextRetryAt: nextRetryAt, generationRetryError: retryError,
        });
      }
      if (recoveryState === 'attention_required') return 'stopped';
      await waitForPoll(resolveGenerationPollDelay(job.recovery, Date.now(), MATTING_POLL_INTERVAL_MS));
      continue;
    }

    if (!isMattingJobCurrent(nodeId, jobId)) return 'stopped';
    if (job.status === 'succeeded') {
      const imagePath = job.result?.files.find((file) => file.role === 'image' && file.path.trim())?.path.trim() ?? '';
      if (!imagePath) {
        failMattingNode(nodeId, t('nodeToolbar.removeBackgroundFailed'), 'invalid_input', false);
        return 'failed';
      }
      await completeMattingNode(nodeId, jobId, imagePath, projectId);
      return 'succeeded';
    }

    const managed = job.error ? extractManagedError(job.error) : null;
    if (managed) {
      failMattingNode(nodeId, formatImageMattingErrorMessage(t, managed), managed.code, managed.retryable);
    } else if (job.status === 'cancelled') {
      failMattingNode(nodeId, t('managed.error.cancelled'), 'cancelled', false);
    } else {
      failMattingNode(nodeId, t('managed.error.unknown'), 'unknown', false);
    }
    return 'failed';
  }
  return 'stopped';
}

export interface PollImageMattingJobOptions {
  nodeId: string;
  t: TFunction;
  isMounted: () => boolean;
}

/** Resumes an in-flight transparent-background placeholder (restart / project reopen). */
export async function pollImageMattingJob({ nodeId, t, isMounted }: PollImageMattingJobOptions): Promise<void> {
  const projectId = resolveActiveProjectId();
  await pollMattingJob({
    nodeId, projectId, t,
    isActive: () => isMounted() && resolveActiveProjectId() === projectId,
  });
}

/** Strips in-flight matting state when duplicating/pasting a placeholder. */
export function sanitizeDuplicatedMattingNodeData<T extends Record<string, unknown>>(sourceData: T): T {
  return {
    ...sourceData,
    isGenerating: false,
    generationStartedAt: null,
    ...(sourceData.relayJobId ? { relayJobId: null } : {}),
  };
}

interface MattingSource {
  key: string;
  sourceNodeId: string;
  imagePath: string;
}

async function submitMattingSources(
  sources: readonly MattingSource[],
  projectId: string,
  t: TFunction
): Promise<{ submissions: MattingSubmission[]; errors: unknown[] }> {
  const model = resolveImageMattingModel(useManagedCatalogStore.getState().models);
  if (!model) throw new ImageMattingRunError('MODEL_REQUIRED', 'No image matting model is configured.');
  const settled = await Promise.allSettled(sources.map(async (source) => {
    const job = await submitImageMattingJob({
      public_model_id: model.id,
      project_id: projectId,
      client_request_id: uuidv4(),
      image_path: source.imagePath,
    });
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw job.error ?? new ImageMattingRunError('SUBMISSION_FAILED', t('nodeToolbar.removeBackgroundFailed'));
    }
    return { ...source, job } satisfies MattingSubmission;
  }));

  const submissions: MattingSubmission[] = [];
  const errors: unknown[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') submissions.push(outcome.value);
    else errors.push(outcome.reason);
  }
  return { submissions, errors };
}

function assertSubmittable(
  projectId: string,
  submissions: readonly MattingSubmission[],
  errors: readonly unknown[],
  t: TFunction
): void {
  // The canvas is swapped on project switch, so results must never land in the new project.
  if (resolveActiveProjectId() !== projectId) {
    throw new ImageMattingRunError('PROJECT_CHANGED', 'The active project changed before background removal was submitted.');
  }
  if (submissions.length === 0) {
    throw new ImageMattingRunError(
      'SUBMISSION_FAILED',
      errors.length > 0 ? formatImageMattingErrorMessage(t, errors[0]) : t('nodeToolbar.removeBackgroundFailed'),
      extractManagedError(errors[0])
    );
  }
}

/** Runs background removal for one image node and returns the new transparent-background node. */
export async function runImageMattingForNode(
  sourceNodeId: string,
  options: RunImageMattingNodeOptions
): Promise<ImageMattingNodeRunResult> {
  const flightKey = `node:${sourceNodeId}`;
  if (inFlightKeys.has(flightKey)) {
    throw new ImageMattingRunError('ALREADY_RUNNING', `Image node ${sourceNodeId} is already removing its background.`);
  }
  inFlightKeys.add(flightKey);
  try {
    const state = useCanvasStore.getState();
    const sourceNode = state.nodes.find((node) => node.id === sourceNodeId);
    if (!sourceNode || !(isUploadNode(sourceNode) || isExportImageNode(sourceNode))) {
      throw new ImageMattingRunError('NODE_NOT_FOUND', `Image node not found: ${sourceNodeId}`);
    }
    const rawImage = sourceNode.data.imageUrl ?? sourceNode.data.referenceImageUrl ?? '';
    const imagePath = rawImage ? resolveImageCommandSource(rawImage) : null;
    if (!imagePath) throw new ImageMattingRunError('IMAGE_UNAVAILABLE', 'The source image is unavailable.');

    const projectId = resolveActiveProjectId();
    const { submissions, errors } = await submitMattingSources([{ key: sourceNodeId, sourceNodeId, imagePath }], projectId, options.t);
    assertSubmittable(projectId, submissions, errors, options.t);

    const [resultNodeId] = createMattingResultNodes(submissions, options.t);
    if (!resultNodeId) {
      const sourceStillExists = useCanvasStore.getState().nodes.some((node) => node.id === sourceNodeId);
      throw new ImageMattingRunError(
        sourceStillExists ? 'SUBMISSION_FAILED' : 'NODE_NOT_FOUND',
        sourceStillExists
          ? 'The background removal node could not be created.'
          : 'The source image was removed before background removal finished.'
      );
    }
    options.onResultNodesCreated?.([resultNodeId]);

    const submission = submissions[0];
    const status = await pollMattingJob({
      nodeId: resultNodeId,
      projectId,
      t: options.t,
      isActive: () => resolveActiveProjectId() === projectId,
    });
    // Async failures stay on the produced node; only synchronous submit failures surface at the source.
    return { sourceNodeId, resultNodeId, jobId: submission.job.job_id, status };
  } finally {
    inFlightKeys.delete(flightKey);
  }
}

/**
 * Removes the background of every requested 3D view, then rewires all successful views to their
 * new transparent nodes in one history batch after the last job settles (never across an await).
 */
export async function runModel3dViewMatting(
  targetNodeId: string,
  options: RunModel3dViewMattingOptions
): Promise<Model3dMattingRunResult> {
  const flightKey = `model3d:${targetNodeId}`;
  if (inFlightKeys.has(flightKey)) {
    throw new ImageMattingRunError('ALREADY_RUNNING', `3D node ${targetNodeId} is already removing backgrounds.`);
  }
  inFlightKeys.add(flightKey);
  try {
    const state = useCanvasStore.getState();
    if (!state.nodes.some((node) => node.id === targetNodeId)) {
      throw new ImageMattingRunError('NODE_NOT_FOUND', `3D node not found: ${targetNodeId}`);
    }
    const viewsState = resolveModel3dViewsState(targetNodeId, state.nodes, state.edges);
    const requested = (options.views?.length ? options.views : MODEL3D_VIEW_ORDER)
      .filter((view) => Boolean(viewsState.bindings[view]));
    const sources: MattingSource[] = [];
    for (const view of requested) {
      const slot = viewsState.bindings[view]!;
      const rawImage = slot.imageUrl ?? slot.referenceImageUrl ?? '';
      const imagePath = rawImage ? resolveImageCommandSource(rawImage) : null;
      if (!imagePath) continue;
      sources.push({ key: view, sourceNodeId: slot.sourceNodeId, imagePath });
    }
    if (sources.length === 0) {
      throw new ImageMattingRunError('IMAGE_UNAVAILABLE', 'No view image is available for background removal.');
    }

    // Snapshot each view's binding and its picture: while the jobs run the user may swap the slot,
    // disconnect it, delete the result, or re-upload a different image behind the same node.
    const bindingSnapshots = new Map<View3d, { sourceNodeId: string; edgeId: string; imageId: string }>();
    for (const view of requested) {
      const slot = viewsState.bindings[view]!;
      bindingSnapshots.set(view, {
        sourceNodeId: slot.sourceNodeId,
        edgeId: slot.edgeId,
        imageId: resolveImageCommandSource(slot.imageUrl ?? slot.referenceImageUrl ?? '') ?? '',
      });
    }

    const projectId = resolveActiveProjectId();
    const { submissions, errors } = await submitMattingSources(sources, projectId, options.t);
    assertSubmittable(projectId, submissions, errors, options.t);

    const resultNodeIds = createMattingResultNodes(submissions, options.t);
    options.onResultNodesCreated?.(resultNodeIds.flatMap((nodeId) => (nodeId ? [nodeId] : [])));

    const polled = await Promise.all(submissions.map(async (submission, index) => {
      const resultNodeId = resultNodeIds[index] ?? null;
      const status = resultNodeId
        ? await pollMattingJob({
          nodeId: resultNodeId, projectId, t: options.t,
          isActive: () => resolveActiveProjectId() === projectId,
        })
        : 'stopped';
      return { view: submission.key as View3d, resultNodeId, status: status === 'succeeded' ? 'succeeded' as const : 'failed' as const };
    }));

    const succeeded = polled.filter((item) => item.status === 'succeeded' && item.resultNodeId);
    let rewiredViewCount = 0;
    if (succeeded.length > 0 && resolveActiveProjectId() === projectId) {
      const stale = (item: { view: View3d; resultNodeId: string | null }) => {
        const snapshot = bindingSnapshots.get(item.view);
        const canvas = useCanvasStore.getState();
        const current = resolveModel3dViewsState(targetNodeId, canvas.nodes, canvas.edges).bindings[item.view];
        const currentImageId = current
          ? resolveImageCommandSource(current.imageUrl ?? current.referenceImageUrl ?? '') ?? ''
          : '';
        const resultData = canvas.nodes.find((node) => node.id === item.resultNodeId)?.data as Record<string, unknown> | undefined;
        return !snapshot || !current
          || current.sourceNodeId !== snapshot.sourceNodeId
          || current.edgeId !== snapshot.edgeId
          || currentImageId !== snapshot.imageId
          // A placeholder (undone completion) has no picture to hand over.
          || resultData?.isGenerating === true
          || typeof resultData?.imageUrl !== 'string'
          || !resultData.imageUrl.trim();
      };
      const eligible = succeeded.filter((item) => !stale(item));
      if (eligible.length > 0) {
        // One history batch for every rewired view: a single undo restores all original edges.
        rewireModel3dViewEdges(targetNodeId, eligible.map((item) => ({
          view: item.view,
          newSourceNodeId: item.resultNodeId!,
        })));
        const after = resolveModel3dViewsState(targetNodeId, useCanvasStore.getState().nodes, useCanvasStore.getState().edges);
        rewiredViewCount = eligible
          .filter((item) => after.bindings[item.view]?.sourceNodeId === item.resultNodeId)
          .length;
      }
    }

    const failures = [
      ...polled.filter((item) => item.status === 'failed').map((item) => ({
        code: (useCanvasStore.getState().nodes.find((node) => node.id === item.resultNodeId)?.data as Record<string, unknown> | undefined)
          ?.generationErrorCode as string | null ?? null,
      })),
      ...errors.map((error) => ({ code: extractManagedError(error)?.code ?? null })),
    ];
    const quotaFailures = failures.filter((failure) => failure.code === 'quota_exceeded').length;
    const partialErrorMessage = failures.length === 0
      ? undefined
      : quotaFailures === failures.length
        ? options.t('nodeToolbar.removeBackgroundQuotaExceeded')
        : [
          options.t('model3d.matting.partialFailure', { count: failures.length }),
          ...(quotaFailures > 0 ? [options.t('nodeToolbar.removeBackgroundQuotaExceeded')] : []),
        ].join(' ');
    return {
      targetNodeId,
      results: polled,
      rewiredViewCount,
      ...(partialErrorMessage ? { partialErrorMessage } : {}),
    };
  } finally {
    inFlightKeys.delete(flightKey);
  }
}
