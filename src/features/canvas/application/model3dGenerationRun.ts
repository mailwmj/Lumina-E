import type { TFunction } from 'i18next';
import { v4 as uuidv4 } from 'uuid';
import { extractManagedError, type ManagedError, type Model3dExtraParam, type PublicModel3dOptions } from '@/commands/managed';
import {
  getRelayJob, submitModel3dJob,
  type Model3dParams as RelayModel3dParams, type PublicRelayFile, type PublicRelayJob,
  type SubmitModel3dJobRequest, type View3d,
} from '@/commands/relay';
import {
  CANVAS_NODE_TYPES, DEFAULT_MODEL3D_OUTPUT_COUNT, DEFAULT_MODEL3D_PARAMS, isModel3dGenNode,
  MODEL3D_RESULT_NODE_DEFAULT_HEIGHT, MODEL3D_RESULT_NODE_DEFAULT_WIDTH,
  type CanvasEdge, type CanvasNode, type CanvasWorkflowNode, type Model3dExtraFile,
  type Model3dGenNodeData, type Model3dOutputCount, type Model3dParams, type Model3dPartFile,
  type Model3dResultNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { selectWorkflowNodes } from '@/features/canvas/application/canvasNodeSelectors';
import { resolveImageCommandSource } from '@/features/canvas/application/imageCommandSource';
import { resolveImageResultBatchPositions } from '@/features/canvas/application/imageResultPlacement';
import { resolveGenerationPollDelay, resolveImageGenerationRecoveryState } from '@/features/canvas/application/generationJobRecovery';
import { MODEL3D_VIEW_ORDER, resolveModel3dViewsState, type ResolvedModel3dViewsState } from '@/features/canvas/application/model3dViewBinding';
import { resolveTextGenerationInputs } from '@/features/canvas/application/textGenerationInputs';
import { resolveManagedModel3dModel, useManagedCatalogStore, type Model3dModelDefinition } from '@/features/managed/managedCatalogStore';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';

export type Model3dGenerationRunErrorCode =
  | 'NODE_NOT_FOUND' | 'SOURCE_NODE_NOT_FOUND' | 'MODEL_REQUIRED' | 'ALREADY_RUNNING'
  | 'TEXT_AND_IMAGE_CONFLICT' | 'FRONT_VIEW_REQUIRED' | 'VIEW_IMAGE_UNAVAILABLE'
  | 'PROMPT_REQUIRED' | 'TEXT_INPUT_UNSUPPORTED' | 'IMAGE_INPUT_UNSUPPORTED'
  | 'MULTIVIEW_UNSUPPORTED' | 'SUBMISSION_FAILED' | 'PROJECT_CHANGED' | 'VIEW_IMAGE_TOO_SMALL';

export class Model3dGenerationRunError extends Error {
  constructor(
    readonly code: Model3dGenerationRunErrorCode,
    message: string,
    readonly managedError?: ManagedError | null
  ) {
    super(message);
    this.name = 'Model3dGenerationRunError';
  }
}

export interface Model3dGenerationNodeRunResult {
  sourceNodeId: string;
  resultNodeIds: string[];
  jobIds: string[];
  partialErrorMessage?: string;
}

export interface RunModel3dGenerationNodeOptions {
  t: TFunction;
  onResultNodesCreated?: (resultNodeIds: readonly string[]) => void;
}

export interface PollModel3dResultJobOptions {
  nodeId: string;
  t: TFunction;
  isMounted: () => boolean;
  pollIntervalMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1400;
const MODEL3D_EXPECTED_DURATION_MS = 120_000;
/** Transient relay/control-plane failures are retried with backoff instead of failing the node. */
const MAX_TRANSIENT_POLL_BACKOFF_MS = 30_000;
const EXTRA_FILE_FORMATS = new Set<Model3dExtraFile['format']>(['obj_zip', 'fbx', 'stl', 'usdz']);
const inFlightSourceIds = new Set<string>();

const CLEARED_ERROR_FIELDS = {
  generationError: null,
  generationErrorCode: null,
  generationErrorRetryable: null,
  generationRecoveryState: null,
  generationRetryCount: 0,
  generationNextRetryAt: null,
  generationRetryError: null,
} as const;

const ERROR_I18N_KEYS: Partial<Record<Model3dGenerationRunErrorCode, string>> = {
  PROJECT_CHANGED: 'model3d.error.projectChanged',
  MODEL_REQUIRED: 'model3d.error.modelRequired',
  TEXT_AND_IMAGE_CONFLICT: 'model3d.error.textAndImageConflict',
  FRONT_VIEW_REQUIRED: 'model3d.error.frontViewRequired',
  VIEW_IMAGE_UNAVAILABLE: 'model3d.error.viewImageUnavailable',
  VIEW_IMAGE_TOO_SMALL: 'model3d.error.viewImageTooSmall',
  PROMPT_REQUIRED: 'model3d.error.promptRequired',
  TEXT_INPUT_UNSUPPORTED: 'model3d.error.textInputUnsupported',
  IMAGE_INPUT_UNSUPPORTED: 'model3d.error.imageInputUnsupported',
  MULTIVIEW_UNSUPPORTED: 'model3d.error.multiviewUnsupported',
  SOURCE_NODE_NOT_FOUND: 'model3d.error.retrySourceMissing',
};

export function isRelayJobCurrent(nodeId: string, jobId: string): boolean {
  const data = useCanvasStore.getState().nodes.find((n) => n.id === nodeId)?.data as Record<string, unknown> | undefined;
  return data?.relayJobId === jobId && data.isGenerating === true;
}

function pickOption(allowed: readonly string[] | undefined, current: string, preferred?: string): string {
  if (!allowed || allowed.length === 0) return current;
  if (allowed.includes(current)) return current;
  return preferred && allowed.includes(preferred) ? preferred : allowed[0];
}

export function normalizeModel3dParamsForOptions(
  rawParams: Partial<Model3dParams> | undefined,
  options: Partial<PublicModel3dOptions>
): Model3dParams {
  const base: Model3dParams = { ...DEFAULT_MODEL3D_PARAMS, ...(rawParams ?? {}) };
  const generateType = (options.generate_types?.length
    ? (options.generate_types.includes(base.generateType) ? base.generateType : options.generate_types[0])
    : base.generateType);
  const requestedFaceCount = typeof base.faceCount === 'number' && Number.isFinite(base.faceCount)
    ? Math.round(base.faceCount)
    : null;
  const faceRange = options.face_count;
  const faceChoices = faceRange?.choices?.length ? faceRange.choices : null;
  let faceCount: number | null;
  if (!faceRange) {
    faceCount = requestedFaceCount;
  } else if (faceChoices) {
    faceCount = requestedFaceCount !== null && faceChoices.includes(requestedFaceCount)
      ? requestedFaceCount
      : faceRange.default;
  } else {
    faceCount = requestedFaceCount === null
      ? faceRange.default
      : Math.min(faceRange.max, Math.max(faceRange.min, requestedFaceCount));
  }

  // Geometry (white model) results carry no OBJ, so that format is not offered there.
  const modelFormats = options.model_formats?.length
    ? options.model_formats.filter((format) => generateType !== 'geometry' || format !== 'obj')
    : options.model_formats;
  // A catalog may narrow the parameter set; unlisted parameters must be submitted
  // with their defaults so the upstream never sees an unsupported value.
  const exposes = (name: Model3dExtraParam) => !options.extra_params || options.extra_params.includes(name);

  return {
    generateType,
    faceCount,
    faceStrict: exposes('face_strict') && Boolean(base.faceStrict),
    pbr: exposes('pbr') && Boolean(base.pbr),
    texResolution: pickOption(options.tex_resolutions, base.texResolution, '4k'),
    texFormat: pickOption(options.tex_formats, base.texFormat, 'png'),
    seamless: exposes('seamless') && Boolean(base.seamless),
    keepLighting: exposes('keep_lighting') && Boolean(base.keepLighting),
    aoStrength: exposes('ao_strength')
      ? (Number.isFinite(base.aoStrength) ? Math.round(Math.min(1, Math.max(0, base.aoStrength)) * 100) / 100 : 0)
      : 0,
    modelFormat: pickOption(modelFormats, base.modelFormat, 'glb'),
  };
}

export function normalizeModel3dOutputCount(
  outputCount: number | undefined,
  options: Partial<PublicModel3dOptions>
): Model3dOutputCount {
  const max = typeof options.max_outputs === 'number' && options.max_outputs >= 1
    ? Math.min(3, Math.floor(options.max_outputs)) : 1;
  const raw = typeof outputCount === 'number' && Number.isFinite(outputCount)
    ? Math.floor(outputCount) : DEFAULT_MODEL3D_OUTPUT_COUNT;
  return Math.min(max, Math.max(1, raw)) as Model3dOutputCount;
}

export function resolveModel3dValidationErrorCode(
  viewsState: ResolvedModel3dViewsState,
  upstreamNonEmptyText: boolean,
  options: Partial<PublicModel3dOptions> | undefined,
  tooSmallViews: readonly View3d[] = []
): Model3dGenerationRunErrorCode | null {
  if (viewsState.hasAnyView && upstreamNonEmptyText) return 'TEXT_AND_IMAGE_CONFLICT';
  if (viewsState.frontMissingError) return 'FRONT_VIEW_REQUIRED';
  if (viewsState.unavailableViewKeys.length > 0) return 'VIEW_IMAGE_UNAVAILABLE';
  if (tooSmallViews.length > 0) return 'VIEW_IMAGE_TOO_SMALL';
  if (options?.inputs?.length) {
    if (viewsState.mode === 'multiview' && !options.inputs.includes('multiview')) return 'MULTIVIEW_UNSUPPORTED';
    if (viewsState.mode === 'image' && !options.inputs.includes('image')) return 'IMAGE_INPUT_UNSUPPORTED';
    if (viewsState.mode === 'text' && !options.inputs.includes('text')) return 'TEXT_INPUT_UNSUPPORTED';
  }
  return null;
}

export function formatModel3dRunErrorMessage(t: TFunction, error: unknown): string {
  if (error instanceof Model3dGenerationRunError) {
    if (error.managedError) return getManagedErrorMessage(t, error.managedError);
    const key = ERROR_I18N_KEYS[error.code];
    return key ? t(key) : (error.message || t('managed.error.unknown'));
  }
  const managed = extractManagedError(error);
  if (managed) return getManagedErrorMessage(t, managed);
  return error instanceof Error && error.message.trim() ? error.message : t('managed.error.unknown');
}

function buildSubmissionPayload(
  sourceNodeId: string,
  sourceData: Model3dGenNodeData,
  workflowNodes: readonly CanvasWorkflowNode[],
  edges: readonly CanvasEdge[],
  model: Model3dModelDefinition,
  projectId: string
): {
  requestWithoutClientId: Omit<SubmitModel3dJobRequest, 'client_request_id'>;
  normalizedParams: Model3dParams;
  faceCount: number;
  outputCount: Model3dOutputCount;
} {
  const viewsState = resolveModel3dViewsState(sourceNodeId, workflowNodes, edges);
  const textResolution = resolveTextGenerationInputs(sourceNodeId, workflowNodes, edges);
  const upstreamText = textResolution.textInputs.map((i) => i.text.trim()).filter(Boolean).join('\n\n');

  const validationCode = resolveModel3dValidationErrorCode(viewsState, upstreamText.length > 0, model.options);
  if (validationCode) throw new Model3dGenerationRunError(validationCode, validationCode);

  const normalizedParams = normalizeModel3dParamsForOptions(sourceData.params, model.options);
  const faceCount = normalizedParams.faceCount ?? model.options.face_count?.default ?? null;
  if (typeof faceCount !== 'number' || !Number.isFinite(faceCount)) {
    throw new Model3dGenerationRunError('MODEL_REQUIRED', 'The selected 3D model does not expose a face count.');
  }
  const outputCount = normalizeModel3dOutputCount(sourceData.outputCount, model.options);
  const isGeometry = normalizedParams.generateType === 'geometry';
  const isMultiviewTextured = viewsState.mode === 'multiview' && !isGeometry;

  const relayParams: RelayModel3dParams = {
    generate_type: normalizedParams.generateType,
    face_count: faceCount,
    face_strict: normalizedParams.faceStrict,
    pbr: isGeometry ? false : normalizedParams.pbr,
    tex_resolution: isGeometry ? pickOption(model.options.tex_resolutions, '4k', '4k') : normalizedParams.texResolution,
    tex_format: isGeometry ? pickOption(model.options.tex_formats, 'png', 'png') : normalizedParams.texFormat,
    seamless: isGeometry ? false : normalizedParams.seamless,
    keep_lighting: isGeometry ? false : normalizedParams.keepLighting,
    ao_strength: isMultiviewTextured ? normalizedParams.aoStrength : 0,
    model_format: normalizedParams.modelFormat,
  };

  if (viewsState.hasAnyView) {
    const views: Partial<Record<View3d, string>> = {};
    for (const viewKey of MODEL3D_VIEW_ORDER) {
      const slot = viewsState.bindings[viewKey];
      if (!slot) continue;
      const rawSource = slot.imageUrl ?? slot.referenceImageUrl;
      const commandPath = rawSource ? resolveImageCommandSource(rawSource) : null;
      if (!commandPath) throw new Model3dGenerationRunError('VIEW_IMAGE_UNAVAILABLE', 'View image unavailable');
      views[viewKey] = commandPath;
    }
    return { requestWithoutClientId: { public_model_id: model.id, project_id: projectId, views, params: relayParams }, normalizedParams, faceCount, outputCount };
  }

  const effectivePrompt = [upstreamText, (sourceData.prompt ?? '').trim()].filter(Boolean).join('\n\n');
  if (!effectivePrompt) throw new Model3dGenerationRunError('PROMPT_REQUIRED', 'Prompt is required');
  const style = sourceData.style && model.options.styles?.includes(sourceData.style) ? sourceData.style : undefined;

  return {
    requestWithoutClientId: { public_model_id: model.id, project_id: projectId, prompt: effectivePrompt, ...(style ? { style } : {}), params: relayParams },
    normalizedParams,
    faceCount,
    outputCount,
  };
}

function resolveActiveProjectId(): string {
  const projectState = useProjectStore.getState();
  return projectState.getCurrentProject()?.id ?? projectState.currentProjectId ?? '';
}

function resolveSubmissionContext(sourceNodeId: string) {
  const canvas = useCanvasStore.getState();
  const sourceNode = canvas.nodes.find((node) => node.id === sourceNodeId);
  if (!sourceNode || !isModel3dGenNode(sourceNode)) {
    throw new Model3dGenerationRunError('NODE_NOT_FOUND', `Model3D node not found: ${sourceNodeId}`);
  }
  const model = resolveManagedModel3dModel(useManagedCatalogStore.getState().models, sourceNode.data.model);
  if (!model) throw new Model3dGenerationRunError('MODEL_REQUIRED', 'No configured 3D model is available.');
  const projectId = resolveActiveProjectId();
  const payload = buildSubmissionPayload(sourceNodeId, sourceNode.data, selectWorkflowNodes(canvas), canvas.edges, model, projectId);
  return { sourceNode, model, projectId, ...payload };
}

function extractResultFiles(job: PublicRelayJob) {
  const files: PublicRelayFile[] = job.result?.files ?? [];
  const previewImageUrl = files.find((f) => f.role === 'preview')?.path ?? null;
  const partFiles: Model3dPartFile[] = files
    .filter((f) => f.role === 'part')
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((f, idx) => ({ index: f.index ?? idx, path: f.path }));
  const isParts = job.task === 'model3d_split' || partFiles.length > 0;
  const modelUrl = files.find((f) => f.role === 'model' && f.format === 'glb')?.path
    ?? files.find((f) => f.role === 'model')?.path ?? null;
  const extraFiles: Model3dExtraFile[] = files
    .filter((f): f is PublicRelayFile & { format: Model3dExtraFile['format'] } =>
      f.role === 'model' && f.path !== modelUrl && EXTRA_FILE_FORMATS.has(f.format as Model3dExtraFile['format']))
    .map((f) => ({ format: f.format, path: f.path }));

  return { resultKind: (isParts ? 'parts' : 'model') as 'model' | 'parts', previewImageUrl, modelUrl, extraFiles, parts: isParts ? partFiles : null };
}

export function applyModel3dJobResult(nodeId: string, job: PublicRelayJob): void {
  useCanvasStore.getState().updateNodeData(nodeId, {
    ...extractResultFiles(job),
    relayJobId: job.job_id,
    completedAt: Date.now(),
    isGenerating: false,
    generationStartedAt: null,
    ...CLEARED_ERROR_FIELDS,
  });
}

function failModel3dResultNode(nodeId: string, errorMessage: string, errorCode: string | null, retryable: boolean): void {
  useCanvasStore.getState().updateNodeData(nodeId, {
    ...CLEARED_ERROR_FIELDS,
    isGenerating: false,
    generationStartedAt: null,
    relayJobId: null,
    generationError: errorMessage,
    generationErrorCode: errorCode,
    generationErrorRetryable: retryable,
  });
}

export async function runModel3dGenerationNode(
  sourceNodeId: string,
  options: RunModel3dGenerationNodeOptions
): Promise<Model3dGenerationNodeRunResult> {
  if (inFlightSourceIds.has(sourceNodeId)) {
    throw new Model3dGenerationRunError('ALREADY_RUNNING', `Model3D node ${sourceNodeId} is already submitting.`);
  }
  inFlightSourceIds.add(sourceNodeId);
  try {
    const { sourceNode, model, projectId, requestWithoutClientId, normalizedParams, faceCount, outputCount } =
      resolveSubmissionContext(sourceNodeId);

    const settled = await Promise.allSettled(
      Array.from({ length: outputCount }, async () => {
        const job = await submitModel3dJob({ ...requestWithoutClientId, client_request_id: uuidv4() });
        if (job.status === 'failed' || job.status === 'cancelled') {
          throw job.error ?? new Error(options.t('managed.error.unknown'));
        }
        return job;
      })
    );

    const succeededJobs: PublicRelayJob[] = [];
    const failedErrors: unknown[] = [];
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') succeededJobs.push(outcome.value);
      else failedErrors.push(outcome.reason);
    }

    // The canvas is swapped on project switch, so results must never land in the new project.
    if (resolveActiveProjectId() !== projectId) {
      throw new Model3dGenerationRunError('PROJECT_CHANGED', 'The active project changed before the 3D job was submitted.');
    }

    if (succeededJobs.length === 0) {
      const firstErr = failedErrors[0];
      throw new Model3dGenerationRunError('SUBMISSION_FAILED', formatModel3dRunErrorMessage(options.t, firstErr), extractManagedError(firstErr));
    }

    const latestCanvas = useCanvasStore.getState();
    const generationStartedAt = Date.now();
    const sourceTitle = resolveNodeDisplayName(sourceNode.type, sourceNode.data);
    const placements = resolveImageResultBatchPositions({
      sourceNodeId,
      nodes: latestCanvas.nodes,
      edges: latestCanvas.edges,
      resultSize: { width: MODEL3D_RESULT_NODE_DEFAULT_WIDTH, height: MODEL3D_RESULT_NODE_DEFAULT_HEIGHT },
      resultCount: succeededJobs.length,
    });

    const resultNodeIds = latestCanvas.addNodeBatch(
      succeededJobs.map((job, index) => ({
        type: CANVAS_NODE_TYPES.model3dResult,
        position: placements[index] ?? { x: sourceNode.position.x + 632, y: sourceNode.position.y },
        width: MODEL3D_RESULT_NODE_DEFAULT_WIDTH,
        height: MODEL3D_RESULT_NODE_DEFAULT_HEIGHT,
        data: {
          displayName: succeededJobs.length === 1
            ? `${sourceTitle} · ${options.t('model3d.result.title')}`
            : `${sourceTitle} · ${options.t('model3d.result.title')} ${index + 1}/${succeededJobs.length}`,
          resultKind: 'model',
          previewImageUrl: null,
          modelUrl: null,
          extraFiles: [],
          parts: null,
          requestedModelFormat: normalizedParams.modelFormat,
          faceCount,
          relayJobId: job.job_id,
          completedAt: null,
          isGenerating: true,
          generationStartedAt,
          generationDurationMs: MODEL3D_EXPECTED_DURATION_MS,
          generationModelName: model.displayName,
          generationDebugContext: { sourceType: 'unknown', modelName: model.displayName, requestModel: model.id, outputCount, outputIndex: index + 1 },
          ...CLEARED_ERROR_FIELDS,
        } satisfies Partial<Model3dResultNodeData>,
      }))
    );

    resultNodeIds.forEach((resultNodeId, index) => {
      useCanvasStore.getState().addEdge(sourceNodeId, resultNodeId);
      if (succeededJobs[index].status === 'succeeded') applyModel3dJobResult(resultNodeId, succeededJobs[index]);
    });

    options.onResultNodesCreated?.(resultNodeIds);
    return {
      sourceNodeId,
      resultNodeIds,
      jobIds: succeededJobs.map((j) => j.job_id),
      ...(failedErrors.length > 0 ? { partialErrorMessage: formatModel3dRunErrorMessage(options.t, failedErrors[0]) } : {}),
    };
  } finally {
    inFlightSourceIds.delete(sourceNodeId);
  }
}

export function findModel3dGenerationSource(
  resultNodeId: string,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[]
): string | null {
  for (const edge of edges) {
    if (edge.target === resultNodeId && nodes.some((n) => n.id === edge.source && isModel3dGenNode(n))) {
      return edge.source;
    }
  }
  return null;
}

export async function retryModel3dResultNode(
  resultNodeId: string,
  options: Pick<RunModel3dGenerationNodeOptions, 't'>
): Promise<PublicRelayJob> {
  const { nodes, edges } = useCanvasStore.getState();
  const sourceNodeId = findModel3dGenerationSource(resultNodeId, nodes, edges);
  if (!sourceNodeId) throw new Model3dGenerationRunError('SOURCE_NODE_NOT_FOUND', 'Upstream 3D generation node not found.');

  const { requestWithoutClientId, normalizedParams, faceCount } = resolveSubmissionContext(sourceNodeId);
  const job = await submitModel3dJob({ ...requestWithoutClientId, client_request_id: uuidv4() });
  if (job.status === 'failed' || job.status === 'cancelled') {
    throw new Model3dGenerationRunError('SUBMISSION_FAILED', formatModel3dRunErrorMessage(options.t, job.error), job.error ? extractManagedError(job.error) : null);
  }

  useCanvasStore.getState().updateNodeData(resultNodeId, {
    ...CLEARED_ERROR_FIELDS,
    isGenerating: true,
    relayJobId: job.job_id,
    generationStartedAt: Date.now(),
    generationDurationMs: MODEL3D_EXPECTED_DURATION_MS,
    requestedModelFormat: normalizedParams.modelFormat,
    faceCount,
    completedAt: null,
  });
  if (job.status === 'succeeded') applyModel3dJobResult(resultNodeId, job);
  return job;
}

const waitForPoll = (delayMs: number): Promise<void> =>
  new Promise<void>((resolve) => { globalThis.setTimeout(resolve, delayMs); });

export async function pollModel3dResultJob({
  nodeId, t, isMounted, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}: PollModel3dResultJobOptions): Promise<void> {
  while (isMounted()) {
    const currentNode = useCanvasStore.getState().nodes.find((n) => n.id === nodeId);
    const currentData = currentNode?.data as Record<string, unknown> | undefined;
    const jobId = typeof currentData?.relayJobId === 'string' ? currentData.relayJobId.trim() : '';
    if (!jobId || currentData?.isGenerating !== true) break;

    let job: PublicRelayJob;
    try {
      job = await getRelayJob(jobId);
    } catch (error) {
      if (!isMounted()) break;
      const managed = extractManagedError(error);
      logger.warn('[Model3dJob] poll failed', { nodeId, jobId, errorCode: managed?.code ?? 'unknown' });
      if (managed?.retryable && isRelayJobCurrent(nodeId, jobId)) {
        // Transient (e.g. control_plane_unavailable): keep the job id so the poll can resume.
        const transientFailures = Number(currentData.generationRetryCount ?? 0) + 1;
        const nextRetryAt = Date.now() + Math.min(
          MAX_TRANSIENT_POLL_BACKOFF_MS,
          pollIntervalMs * 2 ** Math.min(transientFailures, 4)
        );
        useCanvasStore.getState().updateNodeDataWithoutHistory(nodeId, {
          generationRecoveryState: 'retrying',
          generationRetryCount: transientFailures,
          generationNextRetryAt: nextRetryAt,
          generationRetryError: getManagedErrorMessage(t, managed),
        });
        await waitForPoll(Math.min(MAX_TRANSIENT_POLL_BACKOFF_MS, nextRetryAt - Date.now()));
        continue;
      }
      if (managed) {
        if (isRelayJobCurrent(nodeId, jobId)) {
          failModel3dResultNode(nodeId, getManagedErrorMessage(t, managed), managed.code, managed.retryable);
        }
        break;
      }
      await waitForPoll(pollIntervalMs);
      continue;
    }

    if (!isMounted()) break;
    if (job.status === 'running') {
      const recoveryState = resolveImageGenerationRecoveryState(job.recovery);
      const retryCount = job.recovery?.retry_count ?? 0;
      const nextRetryAt = job.recovery?.next_retry_at ?? null;
      const rawLast = job.recovery?.last_error;
      const managedLast = rawLast ? extractManagedError(rawLast) : null;
      const retryError = managedLast ? getManagedErrorMessage(t, managedLast) : (typeof rawLast === 'string' ? rawLast : null);

      if (
        currentData.generationRecoveryState !== recoveryState
        || currentData.generationRetryCount !== retryCount
        || currentData.generationNextRetryAt !== nextRetryAt
        || currentData.generationRetryError !== retryError
      ) {
        useCanvasStore.getState().updateNodeDataWithoutHistory(nodeId, {
          generationRecoveryState: recoveryState, generationRetryCount: retryCount,
          generationNextRetryAt: nextRetryAt, generationRetryError: retryError,
        });
      }
      if (recoveryState === 'attention_required') break;
      await waitForPoll(resolveGenerationPollDelay(job.recovery, Date.now(), pollIntervalMs));
      continue;
    }

    if (!isRelayJobCurrent(nodeId, jobId)) break;
    if (job.status === 'succeeded') {
      applyModel3dJobResult(nodeId, job);
      break;
    }
    const managed = job.error ? extractManagedError(job.error) : null;
    if (managed) failModel3dResultNode(nodeId, getManagedErrorMessage(t, managed), managed.code, managed.retryable);
    else if (job.status === 'cancelled') failModel3dResultNode(nodeId, t('managed.error.cancelled'), 'cancelled', false);
    else failModel3dResultNode(nodeId, t('managed.error.unknown'), 'unknown', false);
    break;
  }
}

/** Strips in-flight relay job state when duplicating/pasting a model3dResult node. */
export function sanitizeDuplicatedModel3dNodeData<T extends Record<string, unknown>>(sourceData: T): T {
  const wasGenerating = sourceData.isGenerating === true;
  const hadError = typeof sourceData.generationError === 'string' && sourceData.generationError.trim().length > 0;
  return {
    ...sourceData,
    ...CLEARED_ERROR_FIELDS,
    isGenerating: false,
    generationStartedAt: null,
    ...((wasGenerating || hadError) && 'relayJobId' in sourceData ? { relayJobId: null } : {}),
  };
}
