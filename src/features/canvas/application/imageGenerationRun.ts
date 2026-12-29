import { currentCanvas, liveOutputs, ownsSubmission, saveLiveRequests } from './liveImageSubmission';
import { buildGenerationRecord } from './generationRecordSnapshot';
import {
  AUTO_REQUEST_ASPECT_RATIO,
  DEFAULT_IMAGE_OUTPUT_COUNT,
  isImageEditNode,
  type ImageOutputCount,
  type ImageSize,
} from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import {
  buildImageReferenceModelPrompt,
  materializeImageReferencePrompt,
} from '@/features/canvas/application/imageReferencePrompt';
import {
  resolveEffectivePromptForNode,
  resolveTextGenerationInputs,
} from '@/features/canvas/application/textGenerationInputs';
import { detectAspectRatio, parseAspectRatio } from '@/features/canvas/application/imageData';
import {
  buildGenerationErrorReport,
  CURRENT_RUNTIME_SESSION_ID,
  createReferenceImagePlaceholders,
  getRuntimeDiagnostics,
  type GenerationDebugContext,
} from '@/features/canvas/application/generationErrorReport';
import {
  createImageOutputBatchNodes,
  findReusableImageOutputs,
  selectReusableImageOutputBatch,
  markImageOutputNodeFailed,
} from '@/features/canvas/application/imageOutputBatch';
import {
  pricedResolutions,
  isPinnedImageSelectionUnavailable,
  resolveConfiguredImageModel,
  type ImageModelDefinition,
} from '@/features/canvas/models';
import { canvasAiGateway } from '@/features/canvas/application/canvasServices';
import { selectWorkflowNodes } from '@/features/canvas/application/canvasNodeSelectors';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore } from '@/stores/settingsStore';

export interface ImageGenerationSubmissionResult {
  resultNodeId: string;
  outputIndex: number;
  status: 'submitted' | 'failed';
  jobId?: string;
  errorMessage?: string;
  errorDetails?: string;
  errorReport?: string;
}

export interface ImageGenerationNodeRunResult {
  sourceNodeId: string;
  resultNodeIds: string[];
  submissions: ImageGenerationSubmissionResult[];
}

export interface ImageGenerationBatchRunResult {
  runs: Array<
    | ({ status: 'started' } & ImageGenerationNodeRunResult)
    | { status: 'failed'; sourceNodeId: string; error: string }
  >;
}

export type ImageGenerationRunErrorCode =
  | 'SOURCE_NODE_NOT_FOUND'
  | 'RESULT_NOT_RETRYABLE'
  | 'ALREADY_RUNNING'
  | 'NODE_NOT_FOUND'
  | 'MODEL_REQUIRED'
  | 'EDIT_UNSUPPORTED'
  | 'TOO_MANY_REFERENCE_IMAGES'
  | 'REFERENCE_IMAGES_UNAVAILABLE'
  | 'PROMPT_REQUIRED';

export class ImageGenerationRunError extends Error {
  constructor(
    readonly code: ImageGenerationRunErrorCode,
    message: string,
    readonly meta?: { maxReferenceImages?: number }
  ) {
    super(message);
    this.name = 'ImageGenerationRunError';
  }
}

export interface RunImageGenerationNodeOptions {
  targetResultNodeIds?: readonly string[];
  reuseFailedResults?: boolean;
  fallbackResultTitle?: string;
  fallbackErrorMessage?: string;
  diagnostics?: ReturnType<typeof getRuntimeDiagnostics>;
  assertCurrent?: (ownedResultNodeIds?: readonly string[]) => void;
  onSubmissionStarting?: () => void;
  /** A workflow must durably link placeholders to its request before any paid submission. */
  reserveResultNodes?: (ids: readonly string[]) => Promise<void>;
  /** Fires once the batch's result nodes exist on the canvas, before the provider responds. */
  onResultNodesCreated?: (resultNodeIds: readonly string[]) => void;
}

const inFlightSourceNodeIds = new Set<string>();

export function isImageGenerationNodeInFlight(sourceNodeId: string): boolean {
  return inFlightSourceNodeIds.has(sourceNodeId);
}

class ImageGenerationAuthorizationError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'ImageGenerationAuthorizationError';
  }
}

function assertAuthorized(
  assertCurrent: RunImageGenerationNodeOptions['assertCurrent'],
  ownedResultNodeIds?: readonly string[]
): void {
  try {
    assertCurrent?.(ownedResultNodeIds);
  } catch (error) {
    throw new ImageGenerationAuthorizationError(error);
  }
}

function pickClosestModelAspectRatio(
  targetRatio: number,
  model: ImageModelDefinition
): string {
  const candidates = model.aspectRatios.map((option) => option.value);
  if (candidates.length === 0) {
    return model.defaultAspectRatio || '1:1';
  }
  const safeTargetRatio = Number.isFinite(targetRatio) && targetRatio > 0 ? targetRatio : 1;
  let closestValue = candidates[0];
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const ratio = parseAspectRatio(candidate);
    const distance = Math.abs(Math.log(ratio / safeTargetRatio));
    if (distance < closestDistance) {
      closestDistance = distance;
      closestValue = candidate;
    }
  }
  return closestValue;
}

function resolveModelResolution(model: ImageModelDefinition, requested: string | undefined): string {
  if (requested && model.resolutions.some((option) => option.value === requested)) {
    return requested;
  }
  return model.defaultResolution || model.resolutions[0]?.value || '2K';
}

export async function runImageGenerationNodes(
  nodeIds: string[],
  options: Pick<RunImageGenerationNodeOptions, 'assertCurrent'> = {}
): Promise<ImageGenerationBatchRunResult> {
  options.assertCurrent?.();
  const uniqueNodeIds = [...new Set(nodeIds)];
  const diagnostics = getRuntimeDiagnostics();
  let submissionStarted = false;
  const runs = await Promise.all(uniqueNodeIds.map(async (sourceNodeId) => {
    try {
      return {
        status: 'started' as const,
        ...await runImageGenerationNode(sourceNodeId, {
          diagnostics,
          assertCurrent: options.assertCurrent,
          onSubmissionStarting: () => {
            submissionStarted = true;
          },
        }),
      };
    } catch (error) {
      if (error instanceof ImageGenerationAuthorizationError) {
        if (!submissionStarted) {
          throw error.cause;
        }
        return {
          status: 'failed' as const,
          sourceNodeId,
          error: error.message,
        };
      }
      return {
        status: 'failed' as const,
        sourceNodeId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));
  return { runs };
}

export async function runImageGenerationNode(
  sourceNodeId: string,
  options: RunImageGenerationNodeOptions = {}
): Promise<ImageGenerationNodeRunResult> {
  if (inFlightSourceNodeIds.has(sourceNodeId)) {
    throw new ImageGenerationRunError(
      'ALREADY_RUNNING',
      `Image generation node ${sourceNodeId} is already being submitted.`
    );
  }
  inFlightSourceNodeIds.add(sourceNodeId);

  try {
    assertAuthorized(options.assertCurrent);
    const canvas = useCanvasStore.getState();
    const sourceNode = canvas.nodes.find((node) => node.id === sourceNodeId);
    if (!sourceNode || !isImageEditNode(sourceNode)) {
      throw new ImageGenerationRunError(
        'NODE_NOT_FOUND',
        `Image generation node not found: ${sourceNodeId}`
      );
    }

    const { currentProjectId, canvasVersion } = useProjectStore.getState();
    const settings = useSettingsStore.getState();
    const configuredModel = resolveConfiguredImageModel({
      lastImageModelSelection: settings.lastImageModelSelection,
    }, sourceNode.data.model);
    if (!configuredModel || isPinnedImageSelectionUnavailable(sourceNode.data, configuredModel)) {
      throw new ImageGenerationRunError(
        'MODEL_REQUIRED',
        'No configured image model is available.'
      );
    }

    const live = Boolean(configuredModel.quoteVersion);
    const remaining = live ? liveOutputs(sourceNodeId, canvas) : [];
    if (!remaining) throw new ImageGenerationRunError('ALREADY_RUNNING', '正在核对结果，请勿重复生成');
    const targetIds = options.targetResultNodeIds ?? (remaining.length ? remaining : undefined);
    const workflowNodes = selectWorkflowNodes(canvas);
    const workflowInputs = resolveTextGenerationInputs(sourceNodeId, workflowNodes, canvas.edges);
    if (workflowInputs.blockingImageNodeIds.length > 0) {
      throw new ImageGenerationRunError(
        'REFERENCE_IMAGES_UNAVAILABLE',
        `Reference images are unavailable: ${workflowInputs.blockingImageNodeIds.join(', ')}`
      );
    }
    const referenceImageSnapshot = workflowInputs.imageInputs.flatMap((input) => {
      const imageUrl = input.referenceImageUrl ?? input.imageUrl;
      return imageUrl
        ? [{ edgeId: input.edgeId, imageUrl, previewImageUrl: input.previewImageUrl }]
        : [];
    });
    const referenceImages = workflowInputs.referenceImages;
    if (referenceImages.length > 0 && configuredModel.supportsEdit === false) {
      throw new ImageGenerationRunError(
        'EDIT_UNSUPPORTED',
        'The selected image model does not support reference image editing.'
      );
    }
    if (
      typeof configuredModel.maxReferenceImages === 'number'
      && referenceImages.length > configuredModel.maxReferenceImages
    ) {
      throw new ImageGenerationRunError(
        'TOO_MANY_REFERENCE_IMAGES',
        `The selected image model supports at most ${configuredModel.maxReferenceImages} reference images.`,
        { maxReferenceImages: configuredModel.maxReferenceImages }
      );
    }

    if (configuredModel.quoteVersion && !pricedResolutions(configuredModel, referenceImages.length)
      .some(item => item.value === sourceNode.data.size)) {
      throw new ImageGenerationRunError('MODEL_REQUIRED', '所选规格不可用，请重新选择');
    }

    const localPrompt = materializeImageReferencePrompt(
      sourceNode.data.prompt ?? '',
      referenceImageSnapshot
    ).trim();
    const userPrompt = resolveEffectivePromptForNode(
      sourceNodeId,
      localPrompt,
      workflowNodes,
      canvas.edges
    );
    if (!userPrompt.trim()) {
      throw new ImageGenerationRunError('PROMPT_REQUIRED', 'The image generation prompt is empty.');
    }
    const prompt = buildImageReferenceModelPrompt(userPrompt, referenceImageSnapshot);

    const selectedResolution = resolveModelResolution(configuredModel, sourceNode.data.size);
    const outputCount = targetIds?.length
      ? targetIds.length as ImageOutputCount
      : sourceNode.data.outputCount ?? DEFAULT_IMAGE_OUTPUT_COUNT;
    const effectiveExtraParams = { ...(sourceNode.data.extraParams ?? {}) };
    const resolvedRequestAspectRatio = await resolveRequestAspectRatio(
      sourceNode.data.requestAspectRatio,
      referenceImages,
      configuredModel
    );
    const generationStartedAt = Date.now();
    const generationDurationMs = configuredModel.expectedDurationMs ?? 60_000;
    const diagnostics = await (options.diagnostics ?? getRuntimeDiagnostics());
    assertAuthorized(options.assertCurrent);

    const buildDebugContext = (outputIndex: number): GenerationDebugContext => ({
      sourceType: 'imageEdit',
      modelName: configuredModel.displayName,
      requestModel: configuredModel.id,
      requestSize: selectedResolution,
      requestAspectRatio: resolvedRequestAspectRatio,
      prompt,
      extraParams: effectiveExtraParams,
      referenceImageCount: referenceImages.length,
      referenceImagePlaceholders: createReferenceImagePlaceholders(referenceImages.length),
      outputCount,
      outputIndex: outputIndex + 1,
      appVersion: diagnostics.appVersion,
      osName: diagnostics.osName,
      osVersion: diagnostics.osVersion,
      osBuild: diagnostics.osBuild,
      userAgent: diagnostics.userAgent,
    });
    const submissions: ImageGenerationSubmissionResult[] = [];
    let resultNodes: ReturnType<typeof createImageOutputBatchNodes> = [];
    const ensureResultNodes = () => {
      if (resultNodes.length > 0) {
        return;
      }
      assertAuthorized(options.assertCurrent);
      const latestCanvas = useCanvasStore.getState();
      const reusableIds = targetIds || options.reuseFailedResults
        ? findReusableImageOutputs(sourceNodeId, latestCanvas.nodes, latestCanvas.edges)
        : [];
      if (targetIds?.some((nodeId) => !reusableIds.includes(nodeId))) {
        throw new ImageGenerationRunError('RESULT_NOT_RETRYABLE', 'The result is no longer available for retry.');
      }
      resultNodes = createImageOutputBatchNodes({
        targetResultNodeIds: targetIds
          ?? (!live && options.reuseFailedResults
            ? selectReusableImageOutputBatch(reusableIds, latestCanvas.nodes, outputCount)
            : []),
        updateNodeData: latestCanvas.updateNodeData,
        sourceNodeId,
        outputCount,
        aspectRatio: resolvedRequestAspectRatio,
        resultNodeTitle: buildAiResultNodeTitle(
          resolveNodeDisplayName(sourceNode.type, sourceNode.data),
          options.fallbackResultTitle ?? 'AI image result'
        ),
        generationStartedAt,
        generationDurationMs,
        existingNodes: latestCanvas.nodes,
        existingEdges: latestCanvas.edges,
        addNodeBatch: latestCanvas.addNodeBatch,
        addEdge: latestCanvas.addEdge,
      });
      const generationRecord = buildGenerationRecord({
        prompt: sourceNode.data.prompt ?? '',
        displayPrompt: userPrompt,
        modelId: configuredModel.id,
        modelName: configuredModel.displayName,
        providerName: '',
        size: selectedResolution as ImageSize,
        requestAspectRatio: sourceNode.data.requestAspectRatio ?? AUTO_REQUEST_ASPECT_RATIO,
        resolvedAspectRatio: resolvedRequestAspectRatio,
        outputCount,
        extraParams: effectiveExtraParams,
        referenceImageCount: referenceImages.length,
        createdAt: generationStartedAt,
      });
      resultNodes.forEach(({ nodeId, outputIndex }) => latestCanvas.updateNodeDataWithoutHistory(nodeId, {
        generationRecord,
        ...(live && { generationDebugContext: buildDebugContext(outputIndex), generationSourceType: 'imageEdit' }),
      }));
      assertAuthorized(
        options.assertCurrent,
        resultNodes.map((resultNode) => resultNode.nodeId)
      );
      options.onResultNodesCreated?.(resultNodes.map((resultNode) => resultNode.nodeId));
    };
    const prepareProviderSubmission = () => {
      ensureResultNodes();
      if (options.reserveResultNodes) assertAuthorized(options.assertCurrent);
      options.onSubmissionStarting?.();
    };
    const markPendingSubmissionsFailed = (error: unknown) => {
      resultNodes.forEach(({ nodeId, outputIndex }) => {
        if (submissions.some((submission) => submission.resultNodeId === nodeId)) {
          return;
        }
        submissions.push(markFailedSubmission(
          nodeId,
          outputIndex,
          error,
          buildDebugContext(outputIndex),
          options.fallbackErrorMessage
        ));
      });
    };

    const projectState = useProjectStore.getState();
    const projectId = live ? currentProjectId! : projectState.getCurrentProject()?.id ?? projectState.currentProjectId ?? '';
    if (live && !currentCanvas(projectId, canvasVersion)) return { sourceNodeId, resultNodeIds: [], submissions };
    try {
      if (options.reserveResultNodes) {
        ensureResultNodes();
        await options.reserveResultNodes(resultNodes.map(result => result.nodeId));
        assertAuthorized(options.assertCurrent);
      }
      if (live) ensureResultNodes();
      const liveInputs = live ? await saveLiveRequests(projectId, canvasVersion, sourceNodeId,
        resultNodes.map(output => output.nodeId),
        configuredModel.imagePrices![referenceImages.length ? 'edit' : 'generate'][selectedResolution]) : undefined;
      await canvasAiGateway.submitGenerateImageJobs({
        live: liveInputs,
        publicModelId: configuredModel.id,
        prompt,
        resolution: selectedResolution,
        aspectRatio: resolvedRequestAspectRatio,
        referenceImages,
        outputScope: { type: 'project', project_id: projectId },
        transparentBackground: configuredModel.supportsTransparentBackground
          && sourceNode.data.transparentBackground === true,
        extraParams: Object.keys(effectiveExtraParams).length > 0 ? effectiveExtraParams : undefined,
      }, outputCount, (submission, submissionIndex) => {
        if (options.reserveResultNodes && projectId !== useProjectStore.getState().currentProjectId) return;
        if (liveInputs && !ownsSubmission(projectId, liveInputs[submissionIndex])) return;
        const resultNode = resultNodes[submissionIndex];
        if (!resultNode) {
          return;
        }
        const { nodeId, outputIndex } = resultNode;
        if (submission.status === 'fulfilled') {
          useCanvasStore.getState().updateNodeData(nodeId, {
            ...(live && { generationSubmitting: false }),
            generationJobId: submission.jobId,
            generationSourceType: 'imageEdit',
            generationProviderId: null,
            generationProviderName: null,
            generationModelName: configuredModel.displayName,
            generationClientSessionId: CURRENT_RUNTIME_SESSION_ID,
            generationDebugContext: buildDebugContext(outputIndex),
          });
          submissions.push({
            resultNodeId: nodeId,
            outputIndex,
            status: 'submitted',
            jobId: submission.jobId,
          });
          return;
        }
        submissions.push(markFailedSubmission(
          nodeId,
          outputIndex,
          submission.error,
          buildDebugContext(outputIndex),
          options.fallbackErrorMessage
        ));
      }, prepareProviderSubmission);
    } catch (error) {
      if (live && !currentCanvas(projectId, canvasVersion)) return { sourceNodeId, resultNodeIds: [], submissions };
      if (options.reserveResultNodes && projectId !== useProjectStore.getState().currentProjectId) throw error;
      if (error instanceof ImageGenerationAuthorizationError) {
        if (options.reserveResultNodes) markPendingSubmissionsFailed(error);
        throw error;
      }
      ensureResultNodes();
      markPendingSubmissionsFailed(error);
    }

    return {
      sourceNodeId,
      resultNodeIds: resultNodes.map((resultNode) => resultNode.nodeId),
      submissions: submissions.sort((left, right) => left.outputIndex - right.outputIndex),
    };
  } finally {
    inFlightSourceNodeIds.delete(sourceNodeId);
  }
}

export function buildAiResultNodeTitle(sourceTitle: string, fallbackTitle: string): string {
  const normalizedTitle = sourceTitle.trim();
  return `${normalizedTitle || fallbackTitle} · 结果`;
}

async function resolveRequestAspectRatio(
  requestedAspectRatio: string | undefined,
  referenceImages: string[],
  model: ImageModelDefinition
): Promise<string> {
  const allowedRatios = model.aspectRatios.map((option) => option.value);
  if (
    requestedAspectRatio
    && requestedAspectRatio !== AUTO_REQUEST_ASPECT_RATIO
    && (allowedRatios.length === 0 || allowedRatios.includes(requestedAspectRatio))
  ) {
    return requestedAspectRatio;
  }
  if (requestedAspectRatio && requestedAspectRatio !== AUTO_REQUEST_ASPECT_RATIO) {
    return model.defaultAspectRatio || allowedRatios[0] || '1:1';
  }
  if (referenceImages.length === 0) {
    return model.defaultAspectRatio || pickClosestModelAspectRatio(1, model);
  }
  try {
    const sourceAspectRatio = await detectAspectRatio(referenceImages[0]);
    return pickClosestModelAspectRatio(parseAspectRatio(sourceAspectRatio), model);
  } catch {
    return model.defaultAspectRatio || pickClosestModelAspectRatio(1, model);
  }
}

function markFailedSubmission(
  nodeId: string,
  outputIndex: number,
  error: unknown,
  debugContext: GenerationDebugContext,
  fallbackErrorMessage = 'Image generation failed.'
): ImageGenerationSubmissionResult {
  const store = useCanvasStore.getState();
  const output = store.nodes.find(n => n.id === nodeId);
  const live = output && 'generationSubmitting' in output.data && output.data.generationSubmitting;
  const failure = markImageOutputNodeFailed({
    nodeId,
    generationError: error,
    fallbackMessage: fallbackErrorMessage,
    generationDebugContext: debugContext,
    updateNodeData: live ? (id, data) => store.updateNodeDataWithoutHistory(id, {
      ...data, generationSubmitting: false, liveBilling: 'uncharged', generationErrorRetryable: true,
      generationError: String(data.generationError) + '（未扣费）',
    }) : store.updateNodeData,
  });
  return {
    resultNodeId: nodeId,
    outputIndex,
    status: 'failed',
    errorMessage: failure.resolvedError.message,
    errorDetails: failure.resolvedError.details,
    errorReport: buildGenerationErrorReport({
      errorMessage: failure.resolvedError.message,
      errorCode: failure.errorCode,
      errorDetails: failure.errorCode ? undefined : failure.resolvedError.details,
      context: debugContext,
    }),
  };
}
