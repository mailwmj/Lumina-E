import { NodeTextField } from '../ui/NodeTextField';
import { useLiveOutputs } from '../application/liveImageSubmission';
import { isDesktop, supportsCommand } from '@/platform/runtime';
import { imageSale } from '@/features/managed/generationCredits';
import { CREDIT_BUTTON_CLASS, GenerationPrice, generationLabel } from '@/features/managed/GenerationPrice';
import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import {
  type KeyboardEvent,
  memo,
  useMemo,
  useState,
  useCallback,
  useEffect,
  useRef,
} from 'react';
import {
  Position,
  useReactFlow,
  useUpdateNodeInternals,
  type NodeProps,
} from '@xyflow/react';
import { Loader2, Sparkles, Wand2 } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';

import {
  DEFAULT_IMAGE_OUTPUT_COUNT,
  type ImageEditNodeData,
  type ImageSize,
} from '@/features/canvas/domain/canvasNodes';
import { useContinueFromImageFocus } from '@/features/canvas/ui/useContinueFromImageFocus';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import {
  ImageGenerationRunError,
  runImageGenerationNode,
} from '@/features/canvas/application/imageGenerationRun';
import {
  createTextGenerationInputsResolver,
} from '@/features/canvas/application/textGenerationInputs';
import {
  materializeImageReferencePrompt,
} from '@/features/canvas/application/imageReferencePrompt';
import { showErrorDialog } from '@/features/canvas/application/errorDialog';
import {
  beginCompositionInput,
  commitCompositionInputOnBlur,
  completeCompositionInput,
  createCompositionInputState,
  updateCompositionInputDraft,
} from '@/features/canvas/application/compositionInputState';
import {
  TEXT_GENERATION_MAX_HEIGHT,
  TEXT_GENERATION_MAX_WIDTH,
  resolveTextGenerationLayout,
} from '@/features/canvas/application/textGenerationLayout';
import {
  buildImageModelAspectRatioOptions,
  isPinnedImageSelectionUnavailable,
  listConfiguredImageModels,
  pricedResolutions,
  resolveConfiguredImageModel,
  resolveImageModelAspectRatio,
  resolveImageModelResolution,
  UNCONFIGURED_IMAGE_MODEL,
} from '@/features/canvas/models';
import {
  NODE_CONTROL_CHIP_CLASS,
  NODE_CONTROL_FOOTER_CLASS,
  NODE_CONTROL_ICON_BUTTON_CLASS,
  NODE_CONTROL_ICON_CLASS,
  NODE_CONTROL_MODEL_CHIP_CLASS,
  NODE_CONTROL_PARAMS_CHIP_CLASS,
  NODE_CONTROL_PRIMARY_BUTTON_CLASS,
} from '@/features/canvas/ui/nodeControlStyles';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { ModelParamsControls } from '@/features/canvas/ui/ModelParamsControls';
import { UiButton, UiTooltip } from '@/components/ui';
import { extractManagedError } from '@/commands/managed';
import { useCanvasStore } from '@/stores/canvasStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { polishText } from '@/features/canvas/infrastructure/textPolishService';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import { areReferencesPending, createNodeInputGraphSelector } from '@/features/canvas/application/canvasNodeSelectors';
import { locateReferencedNode } from '@/features/canvas/application/referencedNodeLocation';
import { TextGenerationUpstreamContext } from './TextGenerationUpstreamContext';
import { usePreserveNodeCenterOnAutoResize } from '@/features/canvas/ui/usePreserveNodeCenterOnAutoResize';
import { useRevealGeneratedResults } from '@/features/canvas/ui/useRevealGeneratedResults';
import {
  ImageReferencePromptInput,
  type ImageReferencePromptInputHandle,
} from '@/features/canvas/ui/ImageReferencePromptInput';

type ImageEditNodeProps = NodeProps & {
  id: string;
  data: ImageEditNodeData;
  selected?: boolean;
};

interface AspectRatioChoice {
  value: string;
  label: string;
}

export const ImageEditNode = memo(({ id, data, selected, width, height }: ImageEditNodeProps) => {
  const { t } = useTranslation();
  const reactFlow = useReactFlow();
  const updateNodeInternals = useUpdateNodeInternals();
  const [error, setError] = useState<{ message: string; missingImages?: boolean } | null>(null);
  const [isPolishing, setIsPolishing] = useState(false);
  const [isGenerationSubmitting, setIsGenerationSubmitting] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const generationSubmissionInFlightRef = useRef(false);
  const promptReferenceInputRef = useRef<ImageReferencePromptInputHandle | null>(null);
  useContinueFromImageFocus(id, promptReferenceInputRef);
  const revealGeneratedResults = useRevealGeneratedResults(id);
  const [promptDraft, setPromptDraft] = useState(() => data.prompt ?? '');
  const promptCompositionStateRef = useRef(createCompositionInputState(data.prompt ?? ''));

  const inputGraphSelector = useMemo(() => createNodeInputGraphSelector(id), [id]);
  const { workflowNodes, edges } = useCanvasStore(inputGraphSelector);
  const resolveInputs = useMemo(() => createTextGenerationInputsResolver(id), [id]);
  const setSelectedNode = useCanvasStore((state) => state.setSelectedNode);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const updateNodeDataCoalesced = useCanvasStore((state) => state.updateNodeDataCoalesced);
  const updateNodeDataWithoutHistory = useCanvasStore(
    (state) => state.updateNodeDataWithoutHistory
  );
  const deleteEdge = useCanvasStore((state) => state.deleteEdge);
  const reorderNodeInput = useCanvasStore((state) => state.reorderNodeInput);
  const lastImageModelSelection = useSettingsStore((state) => state.lastImageModelSelection);
  const setLastImageModelSelection = useSettingsStore((state) => state.setLastImageModelSelection);
  const updateLastImageGenerationOptions = useSettingsStore(
    (state) => state.updateLastImageGenerationOptions
  );
  const live = useManagedCatalogStore(state => state.mode === 'live');
  const managedModels = useManagedCatalogStore((state) => state.models);
  const imagePolishConfig = useSettingsStore((state) => state.imagePolishConfig);
  const selectedPolishModel = useMemo(
    () => resolveTextModelSelection(managedModels, imagePolishConfig.publicModelId),
    [imagePolishConfig.publicModelId, managedModels]
  );

  const workflowInputs = resolveInputs(workflowNodes, edges);

  const imageModels = useMemo(
    () =>
      listConfiguredImageModels({
        lastImageModelSelection,
        managedModels,
      }),
    [lastImageModelSelection, managedModels]
  );

  const configuredModel = useMemo(
    () =>
      resolveConfiguredImageModel(
        { lastImageModelSelection, managedModels },
        data.model
      ),
    [data.model, lastImageModelSelection, managedModels]
  );
  const hasConfiguredModel = configuredModel !== null;
  const selectedModel = configuredModel ?? (live
    ? { ...UNCONFIGURED_IMAGE_MODEL, displayName: t('studio.modelUnavailable') }
    : UNCONFIGURED_IMAGE_MODEL);
  const resolutionOptions = pricedResolutions(selectedModel, workflowInputs.referenceImages.length);

  const selectedResolution = useMemo(
    () => resolveImageModelResolution(selectedModel, data.size),
    [data.size, selectedModel]
  );
  const remaining = useLiveOutputs(id, live);
  const outputCount = data.outputCount ?? DEFAULT_IMAGE_OUTPUT_COUNT;
  const chargeCount = remaining?.length || outputCount;
  const action = chargeCount !== outputCount ? t('studio.replaceImages', { count: chargeCount }) : t('canvas.generate');
  const sale = isGenerationSubmitting ? null : imageSale(
    selectedModel.imagePrices, selectedResolution.value, live ? workflowInputs.referenceImages.length : workflowInputs.imageInputs.length, chargeCount
  );
  const label = generationLabel(t, action, sale);
  const autoAspectRatioLabel = t('modelParams.autoAspectRatio');

  const aspectRatioOptions = useMemo<AspectRatioChoice[]>(
    () => buildImageModelAspectRatioOptions(selectedModel, autoAspectRatioLabel),
    [autoAspectRatioLabel, selectedModel]
  );

  const selectedAspectRatio = useMemo(
    () => resolveImageModelAspectRatio(selectedModel, data.requestAspectRatio, autoAspectRatioLabel),
    [autoAspectRatioLabel, data.requestAspectRatio, selectedModel]
  );

  const unavailableSelection = isPinnedImageSelectionUnavailable(data, selectedModel);
  const referenceConstraintError = useMemo(() => {
    if (live) {
      if (!configuredModel) return t('studio.selectModel');
      if (workflowInputs.blockingImageNodeIds.length) return t('studio.missingReference');
      if (selectedAspectRatio.value !== 'auto' && !selectedModel.aspectRatios.some(item => item.value === selectedAspectRatio.value)) {
        return t('studio.selectRatio');
      }
    }
    if (!live && unavailableSelection) return t('node.imageEdit.selectionUnavailable', { model: data.model });
    if (!hasConfiguredModel) {
      return null;
    }
    const referenceCount = workflowInputs.imageInputs.length;
    if (referenceCount > 0 && selectedModel.supportsEdit === false) {
      return t('node.imageEdit.editUnsupported');
    }
    if (
      typeof selectedModel.maxReferenceImages === 'number'
      && referenceCount > selectedModel.maxReferenceImages
    ) {
      return t('node.imageEdit.maxReferenceImagesExceeded', {
        max: selectedModel.maxReferenceImages,
        count: referenceCount,
      });
    }
    if (live && !resolutionOptions.some(item => item.value === selectedResolution.value)) {
      return t('studio.selectResolution');
    }
    return null;
  }, [
    live, configuredModel, workflowInputs.blockingImageNodeIds.length,
    selectedAspectRatio.value, selectedModel.aspectRatios, selectedResolution.value, resolutionOptions,
    hasConfiguredModel,
    unavailableSelection,
    data.model,
    selectedModel.maxReferenceImages,
    selectedModel.supportsEdit,
    t,
    workflowInputs.imageInputs.length,
  ]);

  const layout = resolveTextGenerationLayout({
    width,
    height,
    hasTextContext: workflowInputs.textInputs.length > 0,
    hasImageContext: workflowInputs.imageInputs.length > 0,
    hasResult: false,
    isSizeManuallyAdjusted: data.isSizeManuallyAdjusted,
  });
  const resolvedWidth = layout.width;
  const resolvedHeight = layout.height;

  usePreserveNodeCenterOnAutoResize({
    nodeId: id,
    height: resolvedHeight,
    enabled: !data.isSizeManuallyAdjusted,
  });

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, resolvedHeight, resolvedWidth, updateNodeInternals]);

  useEffect(() => {
    const externalPrompt = data.prompt ?? '';
    if (
      promptCompositionStateRef.current.isComposing ||
      externalPrompt === promptCompositionStateRef.current.committedValue
    ) {
      return;
    }
    const nextState = createCompositionInputState(externalPrompt);
    promptCompositionStateRef.current = nextState;
    setPromptDraft(nextState.draft);
  }, [data.prompt]);

  const commitPromptDraft = useCallback((nextPrompt: string) => {
    if (promptCompositionStateRef.current.isComposing) {
      return;
    }
    updateNodeDataCoalesced(id, { prompt: nextPrompt }, 'image-edit-prompt');
  }, [id, updateNodeDataCoalesced]);

  const applyPromptDraftTransition = useCallback((transition: ReturnType<typeof updateCompositionInputDraft>) => {
    promptCompositionStateRef.current = transition.state;
    setPromptDraft(transition.state.draft);
    if (transition.committedValue !== null) {
      commitPromptDraft(transition.committedValue);
    }
  }, [commitPromptDraft]);

  const beginPromptComposition = useCallback(() => {
    promptCompositionStateRef.current = beginCompositionInput(promptCompositionStateRef.current);
  }, []);

  const handlePromptChange = useCallback((value: string, nativeIsComposing: boolean) => {
    applyPromptDraftTransition(updateCompositionInputDraft(
      promptCompositionStateRef.current,
      value,
      nativeIsComposing
    ));
  }, [applyPromptDraftTransition]);

  const completePromptComposition = useCallback((value: string) => {
    applyPromptDraftTransition(completeCompositionInput(promptCompositionStateRef.current, value));
  }, [applyPromptDraftTransition]);

  const commitPromptOnBlur = useCallback((value: string) => {
    applyPromptDraftTransition(commitCompositionInputOnBlur(promptCompositionStateRef.current, value));
  }, [applyPromptDraftTransition]);

  useEffect(() => {
    if (!hasConfiguredModel || data.workflowStrictModel === true) {
      return;
    }
    // Normalizing to the configured model is not a user edit. Recording it as
    // history made undo restore the stale value, which this effect rewrote and
    // cleared redo, so the user could never undo past it.
    const patch: Partial<typeof data> = {};
    if (data.model !== selectedModel.id) {
      patch.model = selectedModel.id;
    }

    if (data.size !== selectedResolution.value) {
      patch.size = selectedResolution.value as ImageSize;
    }

    if (data.requestAspectRatio !== selectedAspectRatio.value) {
      patch.requestAspectRatio = selectedAspectRatio.value;
    }

    if (live && !selectedModel.supportsTransparentBackground && data.transparentBackground) {
      patch.transparentBackground = false;
    }
    if (Object.keys(patch).length > 0) {
      updateNodeDataWithoutHistory(id, patch);
    }
  }, [
    data.model,
    data.requestAspectRatio,
    data.workflowStrictModel,
    data.size,
    hasConfiguredModel,
    id,
    selectedAspectRatio.value,
    live, selectedModel.supportsTransparentBackground, data.transparentBackground,
    selectedModel.id,
    selectedResolution.value,
    updateNodeDataWithoutHistory,
  ]);

  const waiting = !isDesktop() && !referenceConstraintError && error?.missingImages
    && areReferencesPending(workflowNodes, workflowInputs.blockingImageNodeIds);
  const unavailableReferenceIds = workflowInputs.blockingImageNodeIds.join(',');
  useEffect(() => {
    setError(null);
  }, [promptDraft, workflowInputs.effectivePrompt, unavailableReferenceIds]);

  const handlePolish = useCallback(async () => {
    if (!selectedPolishModel) {
      void showErrorDialog(t('node.textModel.required'), t('settings.polishPrompt'));
      return;
    }
    const prompt = materializeImageReferencePrompt(
      promptDraft,
      workflowInputs.imageInputs
    ).trim();
    if (!prompt) {
      setError({ message: t('node.imageEdit.polishInputRequired') });
      return;
    }
    setError(null);
    setIsPolishing(true);
    try {
      const result = await polishText({
        text: prompt,
        customPrompt: imagePolishConfig.prompt,
        promptType: 'image',
        reasoningEffort: imagePolishConfig.reasoningEffort ?? undefined,
      }, selectedPolishModel.publicModelId);
      if (promptCompositionStateRef.current.isComposing) {
        return;
      }
      const nextState = createCompositionInputState(result.polished);
      promptCompositionStateRef.current = nextState;
      setPromptDraft(nextState.draft);
      updateNodeData(id, { prompt: result.polished });
    } catch (err) {
      const managed = extractManagedError(err);
      const message = managed
        ? getManagedErrorMessage(t, managed)
        : (err instanceof Error ? err.message : t('node.imageEdit.polishFailed'));
      void showErrorDialog(message, t('node.imageEdit.polishFailed'));
    } finally {
      setIsPolishing(false);
    }
  }, [id, imagePolishConfig, promptDraft, selectedPolishModel, t, updateNodeData, workflowInputs.imageInputs]);

  const handleGenerate = useCallback(async () => {
    if (!hasConfiguredModel) {
      const errorMessage = t('node.imageEdit.modelRequired');
      void showErrorDialog(errorMessage, t('common.error'));
      return;
    }

    if (referenceConstraintError) {
      return;
    }

    if (!remaining || generationSubmissionInFlightRef.current) {
      return;
    }
    generationSubmissionInFlightRef.current = true;
    setIsGenerationSubmitting(true);

    try {
      setError(null);
      await runImageGenerationNode(id, {
        reuseFailedResults: true,
        fallbackResultTitle: t('node.imageEdit.resultTitle'),
        fallbackErrorMessage: t('ai.error'),
        onResultNodesCreated: revealGeneratedResults,
      });
    } catch (generationError) {
      let message = generationError instanceof Error
        ? generationError.message
        : t('ai.error');
      if (generationError instanceof ImageGenerationRunError) {
        if (generationError.code === 'MODEL_REQUIRED') {
          message = t('node.imageEdit.modelRequired');
        } else if (generationError.code === 'PROMPT_REQUIRED') {
          message = t('node.imageEdit.promptRequired');
        } else if (generationError.code === 'EDIT_UNSUPPORTED') {
          message = t('node.imageEdit.editUnsupported');
        } else if (generationError.code === 'TOO_MANY_REFERENCE_IMAGES') {
          message = t('node.imageEdit.maxReferenceImagesExceeded', {
            max: selectedModel.maxReferenceImages ?? 0,
            count: workflowInputs.imageInputs.length,
          });
        } else if (generationError.code === 'REFERENCE_IMAGES_UNAVAILABLE') {
          const unavailableNames = workflowInputs.imageInputs
            .flatMap((input, index) => !input.imageUrl
              ? [t('node.imageReference.label', { index: index + 1 })]
              : [])
            .join(', ');
          message = unavailableNames
            ? t('node.textGeneration.imageUnavailableSources', { names: unavailableNames })
            : t('node.textGeneration.imageUnavailable');
        }
      }
      if (generationError instanceof ImageGenerationRunError && (
        generationError.code === 'PROMPT_REQUIRED' || generationError.code === 'REFERENCE_IMAGES_UNAVAILABLE'
      )) {
        setError({ message, missingImages: generationError.code === 'REFERENCE_IMAGES_UNAVAILABLE' });
      } else if (!(generationError instanceof ImageGenerationRunError && generationError.code === 'ALREADY_RUNNING')) {
        void showErrorDialog(message, t('common.error'));
      }
    } finally {
      generationSubmissionInFlightRef.current = false;
      setIsGenerationSubmitting(false);
    }
  }, [
    hasConfiguredModel,
    id,
    referenceConstraintError,
    remaining, revealGeneratedResults,
    selectedModel.maxReferenceImages,
    t,
    workflowInputs.imageInputs,
  ]);

  const handlePromptKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleGenerate();
    }
  };

  return (
    <div
      ref={rootRef}
      className={`
        generation-composer group relative flex h-full flex-col gap-2 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2 transition-colors duration-150
        ${resolveNodeSurfaceStateClass(selected)}
      `}
      style={{ width: resolvedWidth, height: resolvedHeight }}
      onClick={() => setSelectedNode(id)}
    >
      <TextGenerationUpstreamContext
        textInputs={workflowInputs.textInputs}
        imageInputs={workflowInputs.imageInputs}
        textContextHeight={layout.upstreamTextHeight}
        referenceImagesHeight={layout.referenceImagesHeight}
        onLocate={(nodeId) => {
          void locateReferencedNode(nodeId, {
            setSelectedNode,
            getInternalNode: reactFlow.getInternalNode,
            getViewport: reactFlow.getViewport,
            setCenter: reactFlow.setCenter,
          });
        }}
        onDisconnect={deleteEdge}
        onInsertReference={(edgeId) => promptReferenceInputRef.current?.insertReference(edgeId)}
        onReorder={(kind, draggedSourceId, targetSourceId) => {
          reorderNodeInput(id, kind, draggedSourceId, targetSourceId);
        }}
      />
      <section className="composer-prompt min-w-0 shrink-0">
        <div className="mb-1 text-[10px] font-medium text-text-muted">
          {t('node.imageEdit.promptLabel')}
        </div>
        <NodeTextField
          className="composer-field relative overflow-visible rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]"
          style={{ height: layout.promptHeight }}
        >
          <ImageReferencePromptInput
            ref={promptReferenceInputRef}
            value={promptDraft}
            imageInputs={workflowInputs.imageInputs}
            placeholder={t('node.imageEdit.promptPlaceholder')}
            ariaLabel={t('node.imageEdit.promptLabel')}
            onKeyDown={handlePromptKeyDown}
            onCompositionStart={beginPromptComposition}
            onCompositionEnd={completePromptComposition}
            onBlur={commitPromptOnBlur}
            onValueChange={handlePromptChange}
          />
        </NodeTextField>
      </section>

      <div className={`composer-actions ${NODE_CONTROL_FOOTER_CLASS} gap-1`}>
        {hasConfiguredModel || (live && imageModels.length > 0) ? (
          <ModelParamsControls
            imageModels={imageModels}
            selectedModel={selectedModel}
            resolutionOptions={resolutionOptions}
            selectedResolution={selectedResolution}
            selectedAspectRatio={selectedAspectRatio}
            aspectRatioOptions={aspectRatioOptions}
            onModelChange={(modelId) => {
              const model = imageModels.find((item) => item.id === modelId);
              if (!model) {
                return;
              }
              const nextSize = resolveImageModelResolution(model, data.size).value as ImageSize;
              const nextAspectRatio = resolveImageModelAspectRatio(
                model,
                data.requestAspectRatio,
                autoAspectRatioLabel
              ).value;
              updateNodeData(id, {
                model: modelId,
                size: nextSize,
                requestAspectRatio: nextAspectRatio,
                ...(modelId !== selectedModel.id && !model.supportsTransparentBackground
                  ? { transparentBackground: false }
                  : {}),
              });
              setLastImageModelSelection({ providerId: model.providerId, modelId });
            }}
            onResolutionChange={(resolution) => {
              const size = resolution as ImageSize;
              updateNodeData(id, { size });
              updateLastImageGenerationOptions({ size });
            }
            }
            onAspectRatioChange={(aspectRatio) => {
              updateNodeData(id, { requestAspectRatio: aspectRatio });
              updateLastImageGenerationOptions({ requestAspectRatio: aspectRatio });
            }
            }
            transparentBackgroundControl={{
              checked: data.transparentBackground === true,
              onCheckedChange: (checked) => updateNodeData(id, { transparentBackground: checked }),
            }}
            outputCount={outputCount}
            onOutputCountChange={(nextOutputCount) => {
              updateNodeData(id, { outputCount: nextOutputCount });
              updateLastImageGenerationOptions({ outputCount: nextOutputCount });
            }}
            extraParams={data.extraParams}
            onExtraParamChange={(key, value) => {
              const extraParams = {
                ...(data.extraParams ?? {}),
                [key]: value,
              };
              updateNodeData(id, {
                extraParams: {
                  ...extraParams,
                },
              });
              updateLastImageGenerationOptions({ extraParams });
            }}
            triggerSize="sm"
            chipClassName={NODE_CONTROL_CHIP_CLASS}
            modelChipClassName={NODE_CONTROL_MODEL_CHIP_CLASS}
            paramsChipClassName={NODE_CONTROL_PARAMS_CHIP_CLASS}
          />
        ) : (
          <UiButton
            variant="muted"
            size="sm"
            className={`nodrag nowheel shrink-0 ${NODE_CONTROL_CHIP_CLASS}`}
            disabled
          >
            {t('modelParams.noImageModel')}
          </UiButton>
        )}

        {supportsCommand('polish_text') && (
          <UiTooltip content={t('node.imageEdit.polishPrompt')}>
            <UiButton
              aria-label={t('node.imageEdit.polishPrompt')}
              onClick={(event) => {
                event.stopPropagation();
                void handlePolish();
              }}
              variant="muted"
              size="sm"
              className={`nodrag nowheel shrink-0 ${NODE_CONTROL_ICON_BUTTON_CLASS}`}
              disabled={isPolishing}
            >
              {isPolishing ? (
                <Loader2 className={`${NODE_CONTROL_ICON_CLASS} animate-spin`} strokeWidth={2.8} />
              ) : (
                <Wand2 className={NODE_CONTROL_ICON_CLASS} strokeWidth={2.8} />
              )}
            </UiButton>
          </UiTooltip>
        )}

        <div className="ml-auto" />

        <UiButton
          onClick={(event) => {
            event.stopPropagation();
            void handleGenerate();
          }}
          variant="primary"
          className={`nodrag nowheel shrink-0 ${NODE_CONTROL_PRIMARY_BUTTON_CLASS} ${sale === null ? 'min-w-[88px]' : `min-w-14 ${CREDIT_BUTTON_CLASS}`}`}
          id={`image-generate-${id}`}
          disabled={!remaining || !hasConfiguredModel || isGenerationSubmitting || Boolean(referenceConstraintError)}
          title={!remaining || (live && isGenerationSubmitting) ? t('studio.checkingImage') : sale === null ? undefined : label}
          aria-label={isGenerationSubmitting ? t('node.imageEdit.submitting') : label}
          aria-busy={isGenerationSubmitting}
        >
          <GenerationPrice sale={sale}>
            {isGenerationSubmitting ? (
              <Loader2 className={`${NODE_CONTROL_ICON_CLASS} animate-spin`} strokeWidth={2.8} />
            ) : (
              <Sparkles className={NODE_CONTROL_ICON_CLASS} strokeWidth={2.8} />
            )}
            {isGenerationSubmitting ? t('node.imageEdit.submitting') : action}
          </GenerationPrice>
        </UiButton>
      </div>

      {waiting ? (
        <div role="status" className="shrink-0 px-2 py-1 text-node-sm text-text-muted">
          {t('node.videoGen.validation.media_url_required')}
        </div>
      ) : (referenceConstraintError || error) && (
        <NodeInlineError message={referenceConstraintError ?? error?.message ?? ''} className="mt-1" />
      )}

      <Handle
        type="target"
        id="target"
        position={Position.Left}
      />
      <Handle
        type="source"
        id="source"
        position={Position.Right}
      />
      <NodeResizeHandle
        minWidth={layout.minWidth}
        minHeight={layout.minHeight}
        maxWidth={TEXT_GENERATION_MAX_WIDTH}
        maxHeight={TEXT_GENERATION_MAX_HEIGHT}
      />
    </div>
  );
});

ImageEditNode.displayName = 'ImageEditNode';
