import { isDesktop } from '@/platform/runtime';
import type { TFunction } from 'i18next';
import { v4 as uuidv4 } from 'uuid';
import { create } from 'zustand';
import { extractManagedError, type ManagedError, type PublicModel } from '@/commands/managed';
import { getRelayJob, submitImageMattingJob, type PublicRelayJob } from '@/commands/relay';
import { isExportImageNode, isUploadNode, type CanvasWorkflowNode, type View3d } from '@/features/canvas/domain/canvasNodes';
import { resolveGenerationPollDelay, resolveImageGenerationRecoveryState } from '@/features/canvas/application/generationJobRecovery';
import { resolveImageCommandSource } from '@/features/canvas/application/imageCommandSource';
import { loadImageElement, reduceAspectRatio } from '@/features/canvas/application/imageData';
import { getImageDimensions } from '@/features/canvas/application/imageDimensions';
import { MODEL3D_VIEW_ORDER, resolveModel3dViewsState } from '@/features/canvas/application/model3dViewBinding';
import { listManagedImageMattingModels, useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';

export type ImageMattingRunErrorCode =
  | 'NODE_NOT_FOUND' | 'IMAGE_UNAVAILABLE' | 'MODEL_REQUIRED'
  | 'SUBMISSION_FAILED' | 'PROJECT_CHANGED' | 'ALREADY_RUNNING';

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

export interface ImageMattingNodeState {
  status: 'running' | 'error';
  startedAt: number | null;
  errorMessage: string | null;
  projectId: string;
  sourceImageKey?: string;
  runToken?: symbol;
}

/** Memory-only busy and error states for in-place background removal (never persisted to node data). */
export const useImageMattingStore = create<{
  nodes: Record<string, ImageMattingNodeState>;
  runningModel3dIds: Record<string, symbol>;
}>(() => ({ nodes: {}, runningModel3dIds: {} }));

export interface ImageMattingNodeRunResult {
  sourceNodeId: string;
  jobId: string;
  status: 'succeeded' | 'failed' | 'stopped';
  imagePath?: string;
  errorMessage?: string;
}

export interface Model3dMattingViewResult {
  view: View3d;
  sourceNodeId: string;
  status: 'succeeded' | 'failed';
}

export interface Model3dMattingRunResult {
  targetNodeId: string;
  results: Model3dMattingViewResult[];
  replacedNodeCount: number;
  skippedUnsupportedCount: number;
  partialErrorMessage?: string;
}

export interface RunImageMattingNodeOptions {
  t: TFunction;
}

export interface RunModel3dViewMattingOptions extends RunImageMattingNodeOptions {
  /** Restricts the run to specific view slots (single-cell menu); defaults to every filled view. */
  views?: readonly View3d[];
}

interface ActiveModel3dRun {
  token: symbol;
  childTasks: Array<{ sourceNodeId: string; flightKey: string; token: symbol }>;
}

export const MATTING_EXPECTED_DURATION_MS = 45_000;
const MATTING_POLL_INTERVAL_MS = 1400;
const MAX_TRANSIENT_POLL_BACKOFF_MS = 30_000;
/** Downscaled alpha scan: enough to see a single transparent pixel without decoding 4K images. */
const TRANSPARENCY_SCAN_MAX_EDGE = 96;
const MAX_CACHED_TRANSPARENCY = 256;

const inFlightNodeTokens = new Map<string, symbol>();
const inFlightModel3dTokens = new Map<string, ActiveModel3dRun>();
const activeLegacyPollNodeIds = new Set<string>();

const CLEARED_LEGACY_ERROR_FIELDS = {
  generationError: null, generationErrorCode: null, generationErrorRetryable: null,
  generationErrorDetails: null, generationDebugContext: undefined, generationRecoveryState: null,
  generationRetryCount: 0, generationNextRetryAt: null, generationRetryError: null,
} as const;

const resolveActiveProjectId = (): string => {
  const projectState = useProjectStore.getState();
  return projectState.getCurrentProject()?.id ?? projectState.currentProjectId ?? '';
};

const isNodeTokenActive = (flightKey: string, token: symbol): boolean =>
  inFlightNodeTokens.get(flightKey) === token;

const isModel3dTokenActive = (flightKey: string, token: symbol): boolean =>
  inFlightModel3dTokens.get(flightKey)?.token === token;

let lastObservedProjectId = isDesktop() ? resolveActiveProjectId() : null;
if (isDesktop()) useProjectStore.subscribe(() => {
  const nextProjectId = resolveActiveProjectId();
  if (nextProjectId === lastObservedProjectId) return;
  lastObservedProjectId = nextProjectId;
  useImageMattingStore.setState({ nodes: {}, runningModel3dIds: {} });
});

if (isDesktop()) useCanvasStore.subscribe((state, prevState) => {
  if (state.nodes === prevState.nodes) return;
  const runtime = useImageMattingStore.getState();
  if (
    Object.keys(runtime.nodes).length === 0
    && Object.keys(runtime.runningModel3dIds).length === 0
    && inFlightNodeTokens.size === 0
    && inFlightModel3dTokens.size === 0
  ) {
    return;
  }

  const projectId = resolveActiveProjectId();
  const prefix = `${projectId}:`;
  const presentIds = new Set(state.nodes.map((node) => node.id));
  const removedNodeIds = new Set<string>();
  const removedModel3dIds = new Set<string>();

  // Deleting a 3D node cancels its batch lock and releases child source locks immediately.
  for (const [flightKey, activeRun] of Array.from(inFlightModel3dTokens.entries())) {
    if (!flightKey.startsWith(prefix)) continue;
    const targetId = flightKey.slice(prefix.length);
    if (presentIds.has(targetId)) continue;
    inFlightModel3dTokens.delete(flightKey);
    removedModel3dIds.add(targetId);
    for (const child of activeRun.childTasks) {
      if (inFlightNodeTokens.get(child.flightKey) === child.token) inFlightNodeTokens.delete(child.flightKey);
      if (runtime.nodes[child.sourceNodeId]?.runToken === child.token) removedNodeIds.add(child.sourceNodeId);
    }
  }

  for (const flightKey of Array.from(inFlightNodeTokens.keys())) {
    if (!flightKey.startsWith(prefix)) continue;
    const nodeId = flightKey.slice(prefix.length);
    if (!presentIds.has(nodeId)) {
      inFlightNodeTokens.delete(flightKey);
      removedNodeIds.add(nodeId);
    }
  }

  for (const [nodeId, entry] of Object.entries(runtime.nodes)) {
    if (entry.projectId === projectId && !presentIds.has(nodeId)) removedNodeIds.add(nodeId);
  }
  for (const targetId of Object.keys(runtime.runningModel3dIds)) {
    if (!presentIds.has(targetId)) removedModel3dIds.add(targetId);
  }

  if (removedNodeIds.size === 0 && removedModel3dIds.size === 0) return;
  useImageMattingStore.setState((current) => {
    let nodesChanged = false;
    const nextNodes = { ...current.nodes };
    for (const nodeId of removedNodeIds) {
      if (nodeId in nextNodes) { delete nextNodes[nodeId]; nodesChanged = true; }
    }
    let model3dChanged = false;
    const nextModel3d = { ...current.runningModel3dIds };
    for (const targetId of removedModel3dIds) {
      if (targetId in nextModel3d) { delete nextModel3d[targetId]; model3dChanged = true; }
    }
    if (!nodesChanged && !model3dChanged) return current;
    return {
      ...(nodesChanged ? { nodes: nextNodes } : {}),
      ...(model3dChanged ? { runningModel3dIds: nextModel3d } : {}),
    };
  });
});

const resolveImageMattingModel = (models: readonly PublicModel[]) => listManagedImageMattingModels(models)[0] ?? null;

/** Only upload and export-image nodes own a single top-level image that can be replaced in place. */
export const canReplaceNodeImageInPlace = (node: CanvasWorkflowNode | undefined): boolean =>
  Boolean(node && (isUploadNode(node) || isExportImageNode(node)));

function resolveNodeImageSnapshot(node: CanvasWorkflowNode | undefined): string | null {
  if (!node || !canReplaceNodeImageInPlace(node)) return null;
  const data = node.data as { imageUrl?: string | null; referenceImageUrl?: string | null };
  const raw = data.imageUrl ?? data.referenceImageUrl ?? '';
  return raw ? resolveImageCommandSource(raw) : null;
}

const isSourceNodeStillValid = (sourceNodeId: string, expectedImagePath: string): boolean =>
  resolveNodeImageSnapshot(useCanvasStore.getState().nodes.find((item) => item.id === sourceNodeId)) === expectedImagePath;

async function resolveMattingAspectRatio(imagePath: string): Promise<string | undefined> {
  try {
    const dims = await getImageDimensions(imagePath);
    return dims && dims.width > 0 && dims.height > 0 ? reduceAspectRatio(dims.width, dims.height) : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps alpha intact on canvas by pointing all three image fields directly at the cutout PNG. */
const buildReplacedImagePatch = (imagePath: string, aspectRatio?: string) => ({
  imageUrl: imagePath,
  previewImageUrl: imagePath,
  referenceImageUrl: imagePath,
  ...(aspectRatio ? { aspectRatio } : {}),
});

function patchNodeMattingState(nodeId: string, runToken: symbol, nextState: ImageMattingNodeState | null): void {
  if (nextState && resolveActiveProjectId() !== nextState.projectId) return;
  useImageMattingStore.setState((state) => {
    const current = state.nodes[nodeId];
    if (nextState === null) {
      if (!current || current.runToken !== runToken) return state;
      const next = { ...state.nodes };
      delete next[nodeId];
      return { nodes: next };
    }
    if (nextState.status === 'error' && current && current.runToken !== runToken) return state;
    return { nodes: { ...state.nodes, [nodeId]: nextState } };
  });
}

function recordNodeMattingError(
  nodeId: string,
  projectId: string,
  flightKey: string,
  runToken: symbol,
  expectedImagePath: string,
  errorMessage: string
): boolean {
  if (
    resolveActiveProjectId() !== projectId
    || !isNodeTokenActive(flightKey, runToken)
    || !isSourceNodeStillValid(nodeId, expectedImagePath)
  ) {
    patchNodeMattingState(nodeId, runToken, null);
    return false;
  }
  patchNodeMattingState(nodeId, runToken, {
    status: 'error', startedAt: null, errorMessage, projectId, sourceImageKey: expectedImagePath, runToken,
  });
  return true;
}

function setModel3dMattingRunning(targetNodeId: string, runToken: symbol, active: boolean): void {
  useImageMattingStore.setState((state) => {
    if (active) return { runningModel3dIds: { ...state.runningModel3dIds, [targetNodeId]: runToken } };
    if (state.runningModel3dIds[targetNodeId] !== runToken) return state;
    const next = { ...state.runningModel3dIds };
    delete next[targetNodeId];
    return { runningModel3dIds: next };
  });
}

/** Reads memory-only matting state for one image node; hides errors once the image changes or project switches. */
export function useImageMattingNodeState(
  nodeId: string,
  currentImageSource?: string | null
): ImageMattingNodeState | null {
  const entry = useImageMattingStore((state) => state.nodes[nodeId] ?? null);
  const activeProjectId = useProjectStore((state) => state.currentProject?.id ?? state.currentProjectId ?? '');
  if (!entry || entry.projectId !== activeProjectId) return null;
  if (entry.status === 'error' && currentImageSource !== undefined && entry.sourceImageKey !== undefined) {
    const currentKey = currentImageSource ? resolveImageCommandSource(currentImageSource) ?? '' : '';
    if (currentKey !== entry.sourceImageKey) return null;
  }
  return entry;
}

export const useIsModel3dMattingRunning = (nodeId: string): boolean =>
  useImageMattingStore((state) => Boolean(state.runningModel3dIds[nodeId]));

export function clearImageMattingNodeError(nodeId: string): void {
  useImageMattingStore.setState((state) => {
    const current = state.nodes[nodeId];
    if (!current || current.status !== 'error') return state;
    const next = { ...state.nodes };
    delete next[nodeId];
    return { nodes: next };
  });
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
    return error.code === 'SUBMISSION_FAILED' && error.message ? error.message : t('nodeToolbar.removeBackgroundFailed');
  }
  return t('nodeToolbar.removeBackgroundFailed');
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
    logger.warn('[ImageMatting] alpha scan blocked', { error });
    return null;
  }
  for (let index = 3; index < data.length; index += 4) if (data[index] < 255) return true;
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

type TerminalPollOutcome =
  | { status: 'succeeded'; imagePath: string }
  | { status: 'failed'; errorCode: string; errorMessage: string; retryable: boolean }
  | { status: 'stopped' };

async function pollRelayMattingToTerminal(options: {
  jobId: string;
  nodeId: string;
  initialJob?: PublicRelayJob;
  t: TFunction;
  isActive: () => boolean;
  onTransientRetry?: (nextRetryAt: number, errorMessage: string) => void;
  onRunning?: (job: PublicRelayJob) => 'continue' | 'stop' | { failCode: string; failMessage: string };
}): Promise<TerminalPollOutcome> {
  const { jobId, nodeId, t, isActive, onTransientRetry, onRunning } = options;
  let transientFailures = 0;
  let pendingInitial = options.initialJob && options.initialJob.status !== 'running' ? options.initialJob : null;

  while (isActive()) {
    let job: PublicRelayJob;
    if (pendingInitial) {
      job = pendingInitial;
      pendingInitial = null;
    } else {
      try {
        job = await getRelayJob(jobId);
      } catch (error) {
        if (!isActive()) return { status: 'stopped' };
        const managed = extractManagedError(error);
        logger.warn('[ImageMatting] poll failed', { nodeId, jobId, errorCode: managed?.code ?? 'unknown' });
        if (managed?.retryable) {
          transientFailures += 1;
          const nextRetryAt = Date.now() + Math.min(MAX_TRANSIENT_POLL_BACKOFF_MS, MATTING_POLL_INTERVAL_MS * 2 ** Math.min(transientFailures, 4));
          onTransientRetry?.(nextRetryAt, formatImageMattingErrorMessage(t, error));
          await waitForPoll(nextRetryAt - Date.now());
          continue;
        }
        if (managed) {
          return { status: 'failed', errorCode: managed.code, errorMessage: formatImageMattingErrorMessage(t, managed), retryable: managed.retryable };
        }
        await waitForPoll(MATTING_POLL_INTERVAL_MS);
        continue;
      }
    }

    if (!isActive()) return { status: 'stopped' };
    if (job.status === 'running') {
      const action = onRunning?.(job) ?? 'continue';
      if (action === 'stop') return { status: 'stopped' };
      if (typeof action === 'object') {
        return { status: 'failed', errorCode: action.failCode, errorMessage: action.failMessage, retryable: false };
      }
      await waitForPoll(resolveGenerationPollDelay(job.recovery, Date.now(), MATTING_POLL_INTERVAL_MS));
      continue;
    }

    if (job.status === 'succeeded') {
      const resultPath = job.result?.files.find((file) => file.role === 'image' && file.path.trim())?.path.trim() ?? '';
      return resultPath
        ? { status: 'succeeded', imagePath: resultPath }
        : { status: 'failed', errorCode: 'invalid_input', errorMessage: t('nodeToolbar.removeBackgroundFailed'), retryable: false };
    }

    const managed = job.error ? extractManagedError(job.error) : null;
    return managed
      ? { status: 'failed', errorCode: managed.code, errorMessage: formatImageMattingErrorMessage(t, managed), retryable: managed.retryable }
      : {
        status: 'failed',
        errorCode: job.status === 'cancelled' ? 'cancelled' : 'unknown',
        errorMessage: t(job.status === 'cancelled' ? 'managed.error.cancelled' : 'managed.error.unknown'),
        retryable: false,
      };
  }
  return { status: 'stopped' };
}

type InPlacePollOutcome =
  | { status: 'succeeded'; imagePath: string; aspectRatio?: string }
  | { status: 'failed'; errorCode: string | null; errorMessage: string }
  | { status: 'stopped' };

async function settleInPlaceMattingJob(
  initialJob: PublicRelayJob,
  context: { sourceNodeId: string; expectedImagePath: string; projectId: string; isActive: () => boolean; t: TFunction }
): Promise<InPlacePollOutcome> {
  const { sourceNodeId, isActive, t } = context;
  const terminal = await pollRelayMattingToTerminal({
    jobId: initialJob.job_id, nodeId: sourceNodeId, initialJob, t, isActive,
    onRunning: (job) => {
      if (resolveImageGenerationRecoveryState(job.recovery) !== 'attention_required') return 'continue';
      const lastManaged = job.recovery?.last_error ? extractManagedError(job.recovery.last_error) : null;
      return {
        failCode: lastManaged?.code ?? 'unknown',
        failMessage: lastManaged ? formatImageMattingErrorMessage(t, lastManaged) : t('nodeToolbar.removeBackgroundFailed'),
      };
    },
  });
  if (terminal.status !== 'succeeded') return terminal;
  const aspectRatio = await resolveMattingAspectRatio(terminal.imagePath);
  return isActive() ? { status: 'succeeded', imagePath: terminal.imagePath, aspectRatio } : { status: 'stopped' };
}

async function submitSingleMattingJob(modelId: string, projectId: string, imagePath: string, t: TFunction): Promise<PublicRelayJob> {
  const job = await submitImageMattingJob({
    public_model_id: modelId, project_id: projectId, client_request_id: uuidv4(), image_path: imagePath,
  });
  if (job.status === 'failed' || job.status === 'cancelled') {
    throw job.error ?? new ImageMattingRunError('SUBMISSION_FAILED', t('nodeToolbar.removeBackgroundFailed'));
  }
  return job;
}

/** Runs background removal for one image node and replaces its image in place (one undo step). */
export async function runImageMattingForNode(
  sourceNodeId: string,
  options: RunImageMattingNodeOptions
): Promise<ImageMattingNodeRunResult> {
  const projectId = resolveActiveProjectId();
  const flightKey = `${projectId}:${sourceNodeId}`;
  if (inFlightNodeTokens.has(flightKey)) {
    throw new ImageMattingRunError('ALREADY_RUNNING', `Image node ${sourceNodeId} is already removing its background.`);
  }
  const sourceNode = useCanvasStore.getState().nodes.find((node) => node.id === sourceNodeId);
  if (!canReplaceNodeImageInPlace(sourceNode)) throw new ImageMattingRunError('NODE_NOT_FOUND', `Image node not found: ${sourceNodeId}`);
  const imagePath = resolveNodeImageSnapshot(sourceNode);
  if (!imagePath) throw new ImageMattingRunError('IMAGE_UNAVAILABLE', 'The source image is unavailable.');
  const model = resolveImageMattingModel(useManagedCatalogStore.getState().models);
  if (!model) throw new ImageMattingRunError('MODEL_REQUIRED', 'No image matting model is configured.');

  const token = Symbol('matting-node');
  const isActive = () =>
    resolveActiveProjectId() === projectId
    && isNodeTokenActive(flightKey, token)
    && isSourceNodeStillValid(sourceNodeId, imagePath);
  inFlightNodeTokens.set(flightKey, token);
  patchNodeMattingState(sourceNodeId, token, { status: 'running', startedAt: Date.now(), errorMessage: null, projectId, runToken: token });
  let preserveError = false;

  try {
    let job: PublicRelayJob;
    try {
      job = await submitSingleMattingJob(model.id, projectId, imagePath, options.t);
    } catch (error) {
      if (resolveActiveProjectId() !== projectId) {
        throw new ImageMattingRunError('PROJECT_CHANGED', 'The active project changed before background removal was submitted.');
      }
      if (!isNodeTokenActive(flightKey, token)) {
        return { sourceNodeId, jobId: '', status: 'stopped' };
      }
      const message = formatImageMattingErrorMessage(options.t, error);
      preserveError = recordNodeMattingError(sourceNodeId, projectId, flightKey, token, imagePath, message);
      throw new ImageMattingRunError('SUBMISSION_FAILED', message, extractManagedError(error));
    }

    if (!isActive()) return { sourceNodeId, jobId: job.job_id, status: 'stopped' };
    const outcome = await settleInPlaceMattingJob(job, { sourceNodeId, expectedImagePath: imagePath, projectId, isActive, t: options.t });
    if (outcome.status === 'stopped') return { sourceNodeId, jobId: job.job_id, status: 'stopped' };
    if (outcome.status === 'failed') {
      preserveError = recordNodeMattingError(sourceNodeId, projectId, flightKey, token, imagePath, outcome.errorMessage);
      return { sourceNodeId, jobId: job.job_id, status: 'failed', errorMessage: outcome.errorMessage };
    }
    if (!isActive()) return { sourceNodeId, jobId: job.job_id, status: 'stopped' };
    patchNodeMattingState(sourceNodeId, token, null);
    useCanvasStore.getState().updateNodeData(sourceNodeId, buildReplacedImagePatch(outcome.imagePath, outcome.aspectRatio), { preserveSize: true });
    return { sourceNodeId, jobId: job.job_id, status: 'succeeded', imagePath: outcome.imagePath };
  } finally {
    if (inFlightNodeTokens.get(flightKey) === token) inFlightNodeTokens.delete(flightKey);
    if (!preserveError) patchNodeMattingState(sourceNodeId, token, null);
  }
}

interface DeduplicatedMattingTask {
  sourceNodeId: string;
  imagePath: string;
  views: View3d[];
  flightKey: string;
  token: symbol;
}

/**
 * Removes the background of every requested 3D view (deduplicated by source node), then replaces
 * all still-valid source nodes in one history batch after every job settles (never across an await).
 */
export async function runModel3dViewMatting(
  targetNodeId: string,
  options: RunModel3dViewMattingOptions
): Promise<Model3dMattingRunResult> {
  const projectId = resolveActiveProjectId();
  const model3dFlightKey = `${projectId}:${targetNodeId}`;
  if (inFlightModel3dTokens.has(model3dFlightKey)) {
    throw new ImageMattingRunError('ALREADY_RUNNING', `3D node ${targetNodeId} is already removing backgrounds.`);
  }
  const state = useCanvasStore.getState();
  if (!state.nodes.some((node) => node.id === targetNodeId)) {
    throw new ImageMattingRunError('NODE_NOT_FOUND', `3D node not found: ${targetNodeId}`);
  }
  const model = resolveImageMattingModel(useManagedCatalogStore.getState().models);
  if (!model) throw new ImageMattingRunError('MODEL_REQUIRED', 'No image matting model is configured.');

  const viewsState = resolveModel3dViewsState(targetNodeId, state.nodes, state.edges);
  const requestedViews = (options.views?.length ? options.views : MODEL3D_VIEW_ORDER).filter((view) => Boolean(viewsState.bindings[view]));
  const tasksBySourceId = new Map<string, DeduplicatedMattingTask>();
  let skippedInFlight = 0;
  let skippedUnsupportedCount = 0;

  for (const view of requestedViews) {
    const slot = viewsState.bindings[view]!;
    const sourceNode = state.nodes.find((node) => node.id === slot.sourceNodeId);
    if (!canReplaceNodeImageInPlace(sourceNode)) { skippedUnsupportedCount += 1; continue; }
    const imagePath = resolveNodeImageSnapshot(sourceNode);
    if (!imagePath) continue;
    const existing = tasksBySourceId.get(slot.sourceNodeId);
    if (existing) { existing.views.push(view); continue; }
    const flightKey = `${projectId}:${slot.sourceNodeId}`;
    if (inFlightNodeTokens.has(flightKey)) { skippedInFlight += 1; continue; }
    tasksBySourceId.set(slot.sourceNodeId, {
      sourceNodeId: slot.sourceNodeId, imagePath, views: [view], flightKey, token: Symbol(`matting-view:${slot.sourceNodeId}`),
    });
  }

  const tasks = Array.from(tasksBySourceId.values());
  if (tasks.length === 0) {
    throw new ImageMattingRunError(
      skippedInFlight > 0 ? 'ALREADY_RUNNING' : 'IMAGE_UNAVAILABLE',
      skippedInFlight > 0 ? `3D node ${targetNodeId} views are already removing backgrounds.` : 'No view image is available for background removal.'
    );
  }

  const model3dToken = Symbol('matting-model3d');
  inFlightModel3dTokens.set(model3dFlightKey, {
    token: model3dToken,
    childTasks: tasks.map(({ sourceNodeId, flightKey, token }) => ({ sourceNodeId, flightKey, token })),
  });
  setModel3dMattingRunning(targetNodeId, model3dToken, true);
  for (const task of tasks) {
    inFlightNodeTokens.set(task.flightKey, task.token);
    patchNodeMattingState(task.sourceNodeId, task.token, { status: 'running', startedAt: Date.now(), errorMessage: null, projectId, runToken: task.token });
  }
  const errorNodeIds = new Set<string>();

  try {
    const submitSettled = await Promise.allSettled(
      tasks.map(async (task) => ({ task, job: await submitSingleMattingJob(model.id, projectId, task.imagePath, options.t) }))
    );
    if (resolveActiveProjectId() !== projectId) {
      throw new ImageMattingRunError('PROJECT_CHANGED', 'The active project changed before background removal was submitted.');
    }
    if (!isModel3dTokenActive(model3dFlightKey, model3dToken)) {
      return { targetNodeId, results: [], replacedNodeCount: 0, skippedUnsupportedCount };
    }

    const submitted: Array<{ task: DeduplicatedMattingTask; job: PublicRelayJob }> = [];
    const submitFailures: Array<{ task: DeduplicatedMattingTask; error: unknown; code: string | null }> = [];
    submitSettled.forEach((entry, index) => {
      const task = tasks[index];
      if (!isNodeTokenActive(task.flightKey, task.token)) return;
      if (entry.status === 'fulfilled') { submitted.push(entry.value); return; }
      if (recordNodeMattingError(task.sourceNodeId, projectId, task.flightKey, task.token, task.imagePath, formatImageMattingErrorMessage(options.t, entry.reason))) {
        errorNodeIds.add(task.sourceNodeId);
      }
      if (inFlightNodeTokens.get(task.flightKey) === task.token) inFlightNodeTokens.delete(task.flightKey);
      submitFailures.push({ task, error: entry.reason, code: extractManagedError(entry.reason)?.code ?? null });
    });

    if (submitted.length === 0) {
      if (submitFailures.length === 0) {
        return { targetNodeId, results: [], replacedNodeCount: 0, skippedUnsupportedCount };
      }
      const firstError = submitFailures[0]?.error;
      throw new ImageMattingRunError(
        'SUBMISSION_FAILED',
        firstError ? formatImageMattingErrorMessage(options.t, firstError) : options.t('nodeToolbar.removeBackgroundFailed'),
        extractManagedError(firstError)
      );
    }

    const settled = await Promise.all(submitted.map(async ({ task, job }) => ({
      task,
      outcome: await settleInPlaceMattingJob(job, {
        sourceNodeId: task.sourceNodeId,
        expectedImagePath: task.imagePath,
        projectId,
        isActive: () =>
          resolveActiveProjectId() === projectId
          && isModel3dTokenActive(model3dFlightKey, model3dToken)
          && isNodeTokenActive(task.flightKey, task.token)
          && isSourceNodeStillValid(task.sourceNodeId, task.imagePath),
        t: options.t,
      }),
    })));

    if (resolveActiveProjectId() !== projectId || !isModel3dTokenActive(model3dFlightKey, model3dToken)) {
      return { targetNodeId, results: [], replacedNodeCount: 0, skippedUnsupportedCount };
    }

    const validReplacements: Array<{ task: DeduplicatedMattingTask; outcome: Extract<InPlacePollOutcome, { status: 'succeeded' }> }> = [];
    const viewStatusBySourceId = new Map<string, 'succeeded' | 'failed'>();
    const failedViewCodes: Array<string | null> = [];

    for (const failure of submitFailures) {
      viewStatusBySourceId.set(failure.task.sourceNodeId, 'failed');
      failedViewCodes.push(...failure.task.views.map(() => failure.code));
    }
    for (const { task, outcome } of settled) {
      const tokenAlive = isNodeTokenActive(task.flightKey, task.token);
      if (outcome.status === 'failed' && tokenAlive) {
        viewStatusBySourceId.set(task.sourceNodeId, 'failed');
        failedViewCodes.push(...task.views.map(() => outcome.errorCode));
        if (recordNodeMattingError(task.sourceNodeId, projectId, task.flightKey, task.token, task.imagePath, outcome.errorMessage)) {
          errorNodeIds.add(task.sourceNodeId);
        }
      } else {
        viewStatusBySourceId.set(task.sourceNodeId, 'succeeded');
        if (outcome.status === 'succeeded' && tokenAlive && isSourceNodeStillValid(task.sourceNodeId, task.imagePath)) {
          validReplacements.push({ task, outcome });
        }
      }
    }

    if (validReplacements.length > 0 && resolveActiveProjectId() === projectId && isModel3dTokenActive(model3dFlightKey, model3dToken)) {
      const store = useCanvasStore.getState();
      // One history batch after every await has settled: a single undo restores all replaced nodes.
      store.beginHistoryBatch();
      try {
        for (const { task, outcome } of validReplacements) {
          patchNodeMattingState(task.sourceNodeId, task.token, null);
          useCanvasStore.getState().updateNodeData(task.sourceNodeId, buildReplacedImagePatch(outcome.imagePath, outcome.aspectRatio), { preserveSize: true });
        }
      } finally {
        useCanvasStore.getState().endHistoryBatch();
      }
    }

    const results: Model3dMattingViewResult[] = requestedViews.flatMap((view) => {
      const sourceNodeId = viewsState.bindings[view]?.sourceNodeId;
      return sourceNodeId && viewStatusBySourceId.has(sourceNodeId)
        ? [{ view, sourceNodeId, status: viewStatusBySourceId.get(sourceNodeId)! }]
        : [];
    });
    const quotaFailures = failedViewCodes.filter((code) => code === 'quota_exceeded').length;
    const partialErrorMessage = failedViewCodes.length === 0
      ? undefined
      : quotaFailures === failedViewCodes.length
        ? options.t('nodeToolbar.removeBackgroundQuotaExceeded')
        : [
          options.t('model3d.matting.partialFailure', { count: failedViewCodes.length }),
          ...(quotaFailures > 0 ? [options.t('nodeToolbar.removeBackgroundQuotaExceeded')] : []),
        ].join(' ');

    return {
      targetNodeId,
      results,
      replacedNodeCount: validReplacements.length,
      skippedUnsupportedCount,
      ...(partialErrorMessage ? { partialErrorMessage } : {}),
    };
  } finally {
    if (inFlightModel3dTokens.get(model3dFlightKey)?.token === model3dToken) inFlightModel3dTokens.delete(model3dFlightKey);
    setModel3dMattingRunning(targetNodeId, model3dToken, false);
    for (const task of tasks) {
      if (inFlightNodeTokens.get(task.flightKey) === task.token) inFlightNodeTokens.delete(task.flightKey);
      if (!errorNodeIds.has(task.sourceNodeId)) patchNodeMattingState(task.sourceNodeId, task.token, null);
    }
  }
}

// --- Legacy v0.2.65 placeholder compatibility (no new placeholders are created) ---

const isLegacyMattingJobCurrent = (nodeId: string, jobId: string): boolean => {
  const data = useCanvasStore.getState().nodes.find((node) => node.id === nodeId)?.data as Record<string, unknown> | undefined;
  return data?.relayJobId === jobId && data.isGenerating === true;
};

/** True while a legacy v0.2.65 placeholder node is already being polled. */
export const isImageMattingPollActive = (nodeId: string): boolean => activeLegacyPollNodeIds.has(nodeId);

export interface PollImageMattingJobOptions {
  nodeId: string;
  t: TFunction;
  isMounted: () => boolean;
}

/** Resumes a legacy v0.2.65 transparent-background placeholder saved in older projects. */
export async function pollImageMattingJob({ nodeId, t, isMounted }: PollImageMattingJobOptions): Promise<void> {
  const projectId = resolveActiveProjectId();
  const initialData = useCanvasStore.getState().nodes.find((node) => node.id === nodeId)?.data as Record<string, unknown> | undefined;
  const jobId = typeof initialData?.relayJobId === 'string' ? initialData.relayJobId.trim() : '';
  if (!jobId || initialData?.isGenerating !== true) return;

  const isActive = () => isMounted() && resolveActiveProjectId() === projectId && isLegacyMattingJobCurrent(nodeId, jobId);
  activeLegacyPollNodeIds.add(nodeId);
  try {
    const outcome = await pollRelayMattingToTerminal({
      jobId, nodeId, t, isActive,
      onTransientRetry: (nextRetryAt, errorMessage) => {
        const cur = useCanvasStore.getState().nodes.find((node) => node.id === nodeId)?.data as Record<string, unknown> | undefined;
        useCanvasStore.getState().updateNodeDataWithoutHistory(nodeId, {
          generationRecoveryState: 'retrying', generationRetryCount: Number(cur?.generationRetryCount ?? 0) + 1,
          generationNextRetryAt: nextRetryAt, generationRetryError: errorMessage,
        });
      },
      onRunning: (job) => {
        const recoveryState = resolveImageGenerationRecoveryState(job.recovery);
        const retryCount = job.recovery?.retry_count ?? 0;
        const nextRetryAt = job.recovery?.next_retry_at ?? null;
        const managedLast = job.recovery?.last_error ? extractManagedError(job.recovery.last_error) : null;
        const retryError = managedLast ? formatImageMattingErrorMessage(t, managedLast) : null;
        const cur = useCanvasStore.getState().nodes.find((node) => node.id === nodeId)?.data as Record<string, unknown> | undefined;
        if (cur?.generationRecoveryState !== recoveryState || cur?.generationRetryCount !== retryCount
          || cur?.generationNextRetryAt !== nextRetryAt || cur?.generationRetryError !== retryError) {
          useCanvasStore.getState().updateNodeDataWithoutHistory(nodeId, {
            generationRecoveryState: recoveryState, generationRetryCount: retryCount,
            generationNextRetryAt: nextRetryAt, generationRetryError: retryError,
          });
        }
        return recoveryState === 'attention_required' ? 'stop' : 'continue';
      },
    });
    if (!isActive()) return;
    if (outcome.status === 'succeeded') {
      const aspectRatio = await resolveMattingAspectRatio(outcome.imagePath);
      if (!isActive()) return;
      useCanvasStore.getState().updateNodeData(nodeId, {
        ...buildReplacedImagePatch(outcome.imagePath, aspectRatio),
        isGenerating: false, generationStartedAt: null, generationJobId: null, relayJobId: null,
        ...CLEARED_LEGACY_ERROR_FIELDS,
      });
    } else if (outcome.status === 'failed') {
      useCanvasStore.getState().updateNodeData(nodeId, {
        ...CLEARED_LEGACY_ERROR_FIELDS,
        isGenerating: false, generationStartedAt: null, generationJobId: null, relayJobId: null,
        generationError: outcome.errorMessage, generationErrorCode: outcome.errorCode,
        generationErrorRetryable: outcome.retryable, generationErrorDetails: outcome.errorCode,
      });
    }
  } finally {
    activeLegacyPollNodeIds.delete(nodeId);
  }
}

/** Strips legacy in-flight matting state when duplicating/pasting an older placeholder. */
export function sanitizeDuplicatedMattingNodeData<T extends Record<string, unknown>>(sourceData: T): T {
  return {
    ...sourceData,
    isGenerating: false,
    generationStartedAt: null,
    ...(sourceData.relayJobId ? { relayJobId: null } : {}),
  };
}
