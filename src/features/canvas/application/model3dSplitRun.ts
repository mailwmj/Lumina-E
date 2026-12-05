import type { TFunction } from 'i18next';
import { v4 as uuidv4 } from 'uuid';
import { extractManagedError, type ManagedError } from '@/commands/managed';
import { submitModel3dSplitJob } from '@/commands/relay';
import {
  CANVAS_NODE_TYPES, isModel3dResultNode, isModel3dSplitNode, MODEL3D_RESULT_NODE_DEFAULT_HEIGHT, MODEL3D_RESULT_NODE_DEFAULT_WIDTH,
  type CanvasEdge, type CanvasNode, type Model3dResultNodeData, type Model3dSplitNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { resolveImageResultBatchPositions } from '@/features/canvas/application/imageResultPlacement';
import { applyModel3dJobResult, formatModel3dRunErrorMessage } from '@/features/canvas/application/model3dGenerationRun';
import { resolveManagedModel3dSplitModel, useManagedCatalogStore, type Model3dSplitModelDefinition } from '@/features/managed/managedCatalogStore';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';

export const MODEL3D_SPLIT_NODE_WIDTH = 320;
const MODEL3D_SPLIT_NODE_HEIGHT = 56;
const MODEL3D_SPLIT_EXPECTED_DURATION_MS = 60_000;

export type Model3dSplitBlockedReason =
  | 'no-source' | 'source-generating' | 'source-failed' | 'source-parts' | 'source-job-missing' | 'no-model';

export interface Model3dSplitSourceState {
  ready: boolean;
  reason: Model3dSplitBlockedReason | null;
  sourceNodeId: string | null;
  sourceJobId: string | null;
}

export type Model3dSplitRunErrorCode =
  | 'SOURCE_NOT_READY' | 'MODEL_REQUIRED' | 'SUBMISSION_FAILED' | 'PROJECT_CHANGED'
  | 'SOURCE_NODE_REMOVED' | 'RESULT_DETACHED' | 'ALREADY_RUNNING';

export class Model3dSplitRunError extends Error {
  constructor(
    readonly code: Model3dSplitRunErrorCode,
    message: string,
    readonly managedError?: ManagedError | null,
    readonly blockedReason?: Model3dSplitBlockedReason
  ) {
    super(message);
    this.name = 'Model3dSplitRunError';
  }
}

export const MODEL3D_SPLIT_BLOCKED_I18N: Record<Model3dSplitBlockedReason, string> = {
  'no-source': 'model3d.split.blocked.noSource',
  'source-generating': 'model3d.split.blocked.sourceGenerating',
  'source-failed': 'model3d.split.blocked.sourceFailed',
  'source-parts': 'model3d.split.blocked.sourceParts',
  'source-job-missing': 'model3d.split.blocked.sourceJobMissing',
  'no-model': 'model3d.split.blocked.noModel',
};

const SOURCE_EXPIRED_CODES = new Set(['source_expired', 'source_not_found']);
const inFlightSplitNodeIds = new Set<string>();

export function findModel3dSplitSourceNodeId(
  splitNodeId: string,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[]
): string | null {
  for (const edge of edges) {
    if (edge.target !== splitNodeId) continue;
    const source = nodes.find((node) => node.id === edge.source);
    if (source && isModel3dResultNode(source)) return source.id;
  }
  return null;
}

/** Split is only possible while the source result still owns a relay job and is not split itself. */
export function resolveModel3dSplitSourceState(
  splitNodeId: string,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[]
): Model3dSplitSourceState {
  const sourceNodeId = findModel3dSplitSourceNodeId(splitNodeId, nodes, edges);
  if (!sourceNodeId) return { ready: false, reason: 'no-source', sourceNodeId: null, sourceJobId: null };
  const source = nodes.find((node) => node.id === sourceNodeId);
  const data = (source?.data ?? {}) as Partial<Model3dResultNodeData>;
  const jobId = typeof data.relayJobId === 'string' ? data.relayJobId.trim() : '';
  if (data.isGenerating === true) return { ready: false, reason: 'source-generating', sourceNodeId, sourceJobId: null };
  const error = typeof data.generationError === 'string' ? data.generationError.trim() : '';
  if (error) return { ready: false, reason: 'source-failed', sourceNodeId, sourceJobId: null };
  if (data.resultKind === 'parts' || data.parts !== null) {
    return { ready: false, reason: 'source-parts', sourceNodeId, sourceJobId: null };
  }
  if (!jobId) return { ready: false, reason: 'source-job-missing', sourceNodeId, sourceJobId: null };
  return { ready: true, reason: null, sourceNodeId, sourceJobId: jobId };
}

/** Everything that must still hold after the submit await before placeholder nodes appear. */
export function assertModel3dSplitSubmissionTargets(input: {
  splitNodeId: string;
  sourceNodeId: string;
  sourceJobId: string;
  projectId: string;
  /** Retry only: the result node and the edge that connected it to the split node. */
  resultNodeId?: string;
  resultEdgeId?: string;
}): void {
  if (resolveActiveProjectId() !== input.projectId) {
    throw new Model3dSplitRunError('PROJECT_CHANGED', 'The active project changed before the split was submitted.');
  }
  const latest = useCanvasStore.getState();
  if (!latest.nodes.some((node) => node.id === input.splitNodeId)) {
    throw new Model3dSplitRunError('SOURCE_NODE_REMOVED', 'The split node was removed.');
  }
  if (!latest.nodes.some((node) => node.id === input.sourceNodeId)) {
    throw new Model3dSplitRunError('SOURCE_NODE_REMOVED', 'The source result node was removed.');
  }
  const currentState = resolveModel3dSplitSourceState(input.splitNodeId, latest.nodes, latest.edges);
  if (currentState.sourceNodeId !== input.sourceNodeId || currentState.sourceJobId !== input.sourceJobId) {
    // The source was regenerated (new relay job) while this split was in flight.
    throw new Model3dSplitRunError('SOURCE_NODE_REMOVED', 'The source result changed before the split was submitted.');
  }
  if (input.resultNodeId) {
    if (!latest.nodes.some((node) => node.id === input.resultNodeId)) {
      throw new Model3dSplitRunError('RESULT_DETACHED', 'The split result node was removed.');
    }
    const currentProducer = findModel3dSplitProducerNodeId(input.resultNodeId, latest.nodes, latest.edges);
    const currentEdge = latest.edges.find((edge) => edge.target === input.resultNodeId && edge.source === currentProducer);
    if (currentProducer !== input.splitNodeId || currentEdge?.id !== input.resultEdgeId) {
      throw new Model3dSplitRunError('RESULT_DETACHED', 'The split result was reconnected.');
    }
  }
}

function resolveActiveProjectId(): string {
  const projectState = useProjectStore.getState();
  return projectState.getCurrentProject()?.id ?? projectState.currentProjectId ?? '';
}

function resolveSplitModel(data: Model3dSplitNodeData): Model3dSplitModelDefinition | null {
  return resolveManagedModel3dSplitModel(useManagedCatalogStore.getState().models, data.model);
}

export interface RunModel3dSplitNodeOptions {
  t: TFunction;
}

export interface Model3dSplitNodeRunResult {
  splitNodeId: string;
  resultNodeIds: string[];
  jobId: string;
}

/**
 * Submits a component split for the connected 3D result. Placeholder result nodes are
 * only created after the submit succeeded, is still on the same project and the source
 * result node still exists.
 */
export async function runModel3dSplitNode(
  splitNodeId: string,
  options: RunModel3dSplitNodeOptions
): Promise<Model3dSplitNodeRunResult> {
  if (inFlightSplitNodeIds.has(splitNodeId)) {
    throw new Model3dSplitRunError('ALREADY_RUNNING', `Split node ${splitNodeId} is already submitting.`);
  }
  inFlightSplitNodeIds.add(splitNodeId);
  try {
    const canvas = useCanvasStore.getState();
    const splitNode = canvas.nodes.find((node) => node.id === splitNodeId);
    if (!splitNode || !isModel3dSplitNode(splitNode)) {
      throw new Model3dSplitRunError('SOURCE_NOT_READY', 'Split node not found', null, 'no-source');
    }
    const sourceState = resolveModel3dSplitSourceState(splitNodeId, canvas.nodes, canvas.edges);
    if (!sourceState.ready || !sourceState.sourceJobId || !sourceState.sourceNodeId) {
      throw new Model3dSplitRunError('SOURCE_NOT_READY', 'The source result cannot be split', null, sourceState.reason ?? 'no-source');
    }
    const model = resolveSplitModel(splitNode.data);
    if (!model) throw new Model3dSplitRunError('MODEL_REQUIRED', 'No split model is configured', null, 'no-model');

    const projectId = resolveActiveProjectId();
    const sourceNodeId = sourceState.sourceNodeId;
    const job = await submitModel3dSplitJob({
      public_model_id: model.id,
      project_id: projectId,
      client_request_id: uuidv4(),
      source_job_id: sourceState.sourceJobId,
    });
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw new Model3dSplitRunError(
        'SUBMISSION_FAILED',
        formatModel3dRunErrorMessage(options.t, job.error),
        job.error ? extractManagedError(job.error) : null
      );
    }

    // Re-check after the await: project switches, deletions and regenerated sources must not create nodes.
    assertModel3dSplitSubmissionTargets({
      splitNodeId,
      sourceNodeId,
      sourceJobId: sourceState.sourceJobId,
      projectId,
    });
    const latest = useCanvasStore.getState();

    const placements = resolveImageResultBatchPositions({
      sourceNodeId: splitNodeId,
      nodes: latest.nodes,
      edges: latest.edges,
      resultSize: { width: MODEL3D_RESULT_NODE_DEFAULT_WIDTH, height: MODEL3D_RESULT_NODE_DEFAULT_HEIGHT },
      resultCount: 1,
    });
    const splitTitle = resolveNodeDisplayName(splitNode.type, splitNode.data);
    const [resultNodeId] = latest.addNodeBatch([{
      type: CANVAS_NODE_TYPES.model3dResult,
      position: placements[0] ?? { x: splitNode.position.x + MODEL3D_SPLIT_NODE_WIDTH + 72, y: splitNode.position.y },
      width: MODEL3D_RESULT_NODE_DEFAULT_WIDTH,
      height: MODEL3D_RESULT_NODE_DEFAULT_HEIGHT,
      data: {
        displayName: `${splitTitle} · ${options.t('model3d.result.title')}`,
        resultKind: 'parts',
        previewImageUrl: null,
        modelUrl: null,
        extraFiles: [],
        parts: null,
        requestedModelFormat: null,
        faceCount: null,
        relayJobId: job.job_id,
        completedAt: null,
        isGenerating: true,
        generationStartedAt: Date.now(),
        generationDurationMs: MODEL3D_SPLIT_EXPECTED_DURATION_MS,
        generationModelName: model.displayName,
        // 'unknown' keeps the debug context free of upstream naming.
        generationDebugContext: { sourceType: 'unknown', modelName: model.displayName, requestModel: model.id },
      } satisfies Partial<Model3dResultNodeData>,
    }]);
    useCanvasStore.getState().addEdge(splitNodeId, resultNodeId);
    if (job.status === 'succeeded') applyModel3dJobResult(resultNodeId, job);
    return { splitNodeId, resultNodeIds: [resultNodeId], jobId: job.job_id };
  } finally {
    inFlightSplitNodeIds.delete(splitNodeId);
  }
}

const NON_RETRYABLE_SPLIT_CODES = new Set(['source_expired', 'source_not_found']);

export function canRetryModel3dSplitResult(data: Model3dResultNodeData): boolean {
  if (data.generationErrorRetryable !== true) return false;
  const code = typeof data.generationErrorCode === 'string' ? data.generationErrorCode : '';
  return !NON_RETRYABLE_SPLIT_CODES.has(code);
}

/** Split node that produced this parts result (via its outgoing edge). */
export function findModel3dSplitProducerNodeId(
  resultNodeId: string,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[]
): string | null {
  for (const edge of edges) {
    if (edge.target !== resultNodeId) continue;
    const source = nodes.find((node) => node.id === edge.source);
    if (source && isModel3dSplitNode(source)) return source.id;
  }
  return null;
}

/** Retries a failed split result by re-submitting the original split source job. */
export async function retryModel3dSplitResultNode(
  resultNodeId: string,
  options: { t: TFunction }
): Promise<void> {
  const canvas = useCanvasStore.getState();
  const splitNodeId = findModel3dSplitProducerNodeId(resultNodeId, canvas.nodes, canvas.edges);
  if (!splitNodeId) throw new Model3dSplitRunError('SOURCE_NOT_READY', 'The split node was removed', null, 'no-source');
  const splitNode = canvas.nodes.find((node) => node.id === splitNodeId);
  if (!splitNode || !isModel3dSplitNode(splitNode)) {
    throw new Model3dSplitRunError('SOURCE_NOT_READY', 'The split node was removed', null, 'no-source');
  }
  const sourceState = resolveModel3dSplitSourceState(splitNodeId, canvas.nodes, canvas.edges);
  if (!sourceState.ready || !sourceState.sourceJobId) {
    throw new Model3dSplitRunError('SOURCE_NOT_READY', 'The source result cannot be split', null, sourceState.reason ?? 'no-source');
  }
  const model = resolveSplitModel(splitNode.data);
  if (!model) throw new Model3dSplitRunError('MODEL_REQUIRED', 'No split model is configured', null, 'no-model');

  const producerEdge = canvas.edges.find((edge) => edge.target === resultNodeId && edge.source === splitNodeId);
  const projectId = resolveActiveProjectId();
  let job;
  try {
    job = await submitModel3dSplitJob({
      public_model_id: model.id,
      project_id: projectId,
      client_request_id: uuidv4(),
      source_job_id: sourceState.sourceJobId,
    });
  } catch (error) {
    const managed = extractManagedError(error);
    if (managed && SOURCE_EXPIRED_CODES.has(managed.code)) {
      // A retried split whose source expired is terminal: show it and drop the retry action.
      const expired = managed.code === 'source_expired';
      useCanvasStore.getState().updateNodeData(resultNodeId, {
        isGenerating: false,
        relayJobId: null,
        generationStartedAt: null,
        generationError: options.t(expired ? 'model3d.split.error.sourceExpired' : 'model3d.split.error.sourceNotFound'),
        generationErrorCode: managed.code,
        generationErrorRetryable: false,
        generationRecoveryState: null,
        generationRetryCount: 0,
        generationNextRetryAt: null,
        generationRetryError: null,
      });
      return;
    }
    throw error;
  }
  if (job.status === 'failed' || job.status === 'cancelled') {
    throw new Model3dSplitRunError(
      'SUBMISSION_FAILED',
      formatModel3dRunErrorMessage(options.t, job.error),
      job.error ? extractManagedError(job.error) : null
    );
  }
  assertModel3dSplitSubmissionTargets({
    splitNodeId,
    sourceNodeId: sourceState.sourceNodeId!,
    sourceJobId: sourceState.sourceJobId,
    projectId,
    resultNodeId,
    resultEdgeId: producerEdge?.id,
  });
  useCanvasStore.getState().updateNodeData(resultNodeId, {
    isGenerating: true,
    relayJobId: job.job_id,
    generationStartedAt: Date.now(),
    generationDurationMs: MODEL3D_SPLIT_EXPECTED_DURATION_MS,
    completedAt: null,
    generationError: null,
    generationErrorCode: null,
    generationErrorRetryable: null,
    generationRecoveryState: null,
    generationRetryCount: 0,
    generationNextRetryAt: null,
    generationRetryError: null,
  });
  if (job.status === 'succeeded') applyModel3dJobResult(resultNodeId, job);
}

export function formatModel3dSplitError(t: TFunction, error: unknown): string {
  if (error instanceof Model3dSplitRunError) {
    if (error.blockedReason) return t(MODEL3D_SPLIT_BLOCKED_I18N[error.blockedReason]);
    const code = error.managedError?.code;
    if (code === 'source_expired') return t('model3d.split.error.sourceExpired');
    if (code === 'source_not_found') return t('model3d.split.error.sourceNotFound');
    if (error.code === 'RESULT_DETACHED') return t('model3d.split.error.resultDetached');
    if (error.managedError) return getManagedErrorMessage(t, error.managedError);
    return error.message || t('managed.error.unknown');
  }
  const managed = extractManagedError(error);
  if (managed) {
    if (SOURCE_EXPIRED_CODES.has(managed.code)) {
      return t(managed.code === 'source_expired' ? 'model3d.split.error.sourceExpired' : 'model3d.split.error.sourceNotFound');
    }
    return getManagedErrorMessage(t, managed);
  }
  return error instanceof Error && error.message.trim() ? error.message : t('managed.error.unknown');
}

/** Toolbar entry: places a split node to the right of a ready 3D result and connects it. */
export function createModel3dSplitNodeForResult(resultNodeId: string): string | null {
  const canvas = useCanvasStore.getState();
  const resultNode = canvas.nodes.find((node) => node.id === resultNodeId);
  if (!resultNode || !isModel3dResultNode(resultNode)) return null;
  const placements = resolveImageResultBatchPositions({
    sourceNodeId: resultNodeId,
    nodes: canvas.nodes,
    edges: canvas.edges,
    resultSize: { width: MODEL3D_SPLIT_NODE_WIDTH, height: MODEL3D_SPLIT_NODE_HEIGHT },
    resultCount: 1,
  });
  // One history step for node + edge (a batch suppresses the per-action snapshots).
  canvas.beginHistoryBatch();
  let splitNodeId: string;
  try {
    splitNodeId = useCanvasStore.getState().addNode(
      CANVAS_NODE_TYPES.model3dSplit,
      placements[0] ?? { x: resultNode.position.x + MODEL3D_RESULT_NODE_DEFAULT_WIDTH + 72, y: resultNode.position.y }
    );
    useCanvasStore.getState().addEdge(resultNodeId, splitNodeId);
  } finally {
    useCanvasStore.getState().endHistoryBatch();
  }
  useCanvasStore.getState().setSelectedNode(splitNodeId);
  return splitNodeId;
}
