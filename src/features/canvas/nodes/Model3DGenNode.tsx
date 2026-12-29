import { NodeTextField } from '../ui/NodeTextField';
import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { Position, useReactFlow, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { UiButton, UiModal, UiSelect } from '@/components/ui';
import { Loader2, Sparkles } from '@/components/ui/icons';
import { DEFAULT_MODEL3D_PARAMS, type Model3dGenNodeData, type Model3dOutputCount, type Model3dParams, type View3d } from '@/features/canvas/domain/canvasNodes';
import { createNodeInputGraphSelector, selectWorkflowNodes } from '@/features/canvas/application/canvasNodeSelectors';
import { beginCompositionInput, commitCompositionInputOnBlur, completeCompositionInput, createCompositionInputState, updateCompositionInputDraft } from '@/features/canvas/application/compositionInputState';
import { CANVAS_IMAGE_PREVIEW_MAX_DIMENSION, prepareNodeImageFromFile } from '@/features/canvas/application/imageData';
import { locateReferencedNode } from '@/features/canvas/application/referencedNodeLocation';
import { createTextGenerationInputsResolver, type ResolvedImageInput } from '@/features/canvas/application/textGenerationInputs';
import { getImageDimensions } from '@/features/canvas/application/imageDimensions';
import { connectImageToModel3dView, createUploadNodeForModel3dView, disconnectModel3dViewSlot, listCanvasImagePickerCandidates, MODEL3D_MIN_VIEW_EDGE, MODEL3D_VIEW_ORDER, resolveModel3dViewsState, swapModel3dViewSlots } from '@/features/canvas/application/model3dViewBinding';
import { formatModel3dRunErrorMessage, normalizeModel3dOutputCount, normalizeModel3dParamsForOptions, resolveModel3dValidationErrorCode, runModel3dGenerationNode, type Model3dGenerationRunErrorCode } from '@/features/canvas/application/model3dGenerationRun';
import {
  canReplaceNodeImageInPlace,
  formatImageMattingErrorMessage,
  ImageMattingRunError,
  resolveImageTransparency,
  runModel3dViewMatting,
  useIsModel3dMattingRunning,
} from '@/features/canvas/application/imageMattingRun';
import { listManagedImageMattingModels, listManagedModel3dModels, resolveManagedModel3dModel, useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { NODE_CONTROL_CHIP_CLASS, NODE_CONTROL_FOOTER_CLASS, NODE_CONTROL_ICON_CLASS, NODE_CONTROL_PRIMARY_BUTTON_CLASS } from '@/features/canvas/ui/nodeControlStyles';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { useRevealGeneratedResults } from '@/features/canvas/ui/useRevealGeneratedResults';
import { MODEL3D_OPTION_ACTIVE_CLASS, MODEL3D_OPTION_IDLE_CLASS, MODEL3D_SEGMENTED_GROUP_CLASS } from '@/features/canvas/ui/Model3DControls';
import { Model3DParamsGrid } from '@/features/canvas/ui/Model3DParamsGrid';
import { Model3DViewStrip } from '@/features/canvas/ui/Model3DViewStrip';
import { TextGenerationUpstreamContext } from './TextGenerationUpstreamContext';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { logger } from '@/lib/logger';

type Model3DGenNodeProps = NodeProps & { id: string; data: Model3dGenNodeData; selected?: boolean };

const EMPTY_IMAGE_INPUTS: ResolvedImageInput[] = [];
const NOOP = () => undefined;
const KNOWN_STYLE_KEYS: Record<string, string> = {
  qinghuaci: 'model3d.style.qinghuaci', china_style: 'model3d.style.china_style',
  sculpture: 'model3d.style.sculpture', cartoon: 'model3d.style.cartoon', cyberpunk: 'model3d.style.cyberpunk',
};
const VALIDATION_KEYS: Partial<Record<Model3dGenerationRunErrorCode, string>> = {
  TEXT_AND_IMAGE_CONFLICT: 'model3d.error.textAndImageConflict',
  VIEW_IMAGE_TOO_SMALL: 'model3d.error.viewImageTooSmall',
  FRONT_VIEW_REQUIRED: 'model3d.error.frontViewRequired',
  VIEW_IMAGE_UNAVAILABLE: 'model3d.error.viewImageUnavailable',
  TEXT_INPUT_UNSUPPORTED: 'model3d.error.textInputUnsupported',
  IMAGE_INPUT_UNSUPPORTED: 'model3d.error.imageInputUnsupported',
  MULTIVIEW_UNSUPPORTED: 'model3d.error.multiviewUnsupported',
};

export const Model3DGenNode = memo(({ id, data, selected }: Model3DGenNodeProps) => {
  const { t } = useTranslation();
  const reactFlow = useReactFlow();
  const updateNodeInternals = useUpdateNodeInternals();
  const revealGeneratedResults = useRevealGeneratedResults(id);

  const [submitError, setSubmitError] = useState<string | null>(null);
  const [mattingNotice, setMattingNotice] = useState<string | null>(null);
  const [tooSmallViews, setTooSmallViews] = useState<View3d[]>([]);
  const [isProbingViews, setIsProbingViews] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [slotTransparency, setSlotTransparency] = useState<Partial<Record<View3d, boolean>>>({});
  const [isProbingTransparency, setIsProbingTransparency] = useState(false);
  const isRemovingBackground = useIsModel3dMattingRunning(id);
  const [opaqueConfirmOpen, setOpaqueConfirmOpen] = useState(false);
  const submissionInFlightRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingUploadSlotRef = useRef<View3d | null>(null);
  const [promptDraft, setPromptDraft] = useState(() => data.prompt ?? '');
  const promptCompRef = useRef(createCompositionInputState(data.prompt ?? ''));

  const inputGraphSelector = useMemo(() => createNodeInputGraphSelector(id), [id]);
  const { workflowNodes, edges } = useCanvasStore(inputGraphSelector);
  const allWorkflowNodes = useCanvasStore(selectWorkflowNodes);
  const allEdges = useCanvasStore((s) => s.edges);
  const resolveTextInputs = useMemo(() => createTextGenerationInputsResolver(id), [id]);
  const setSelectedNode = useCanvasStore((s) => s.setSelectedNode);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const updateNodeDataCoalesced = useCanvasStore((s) => s.updateNodeDataCoalesced);
  const updateNodeDataWithoutHistory = useCanvasStore((s) => s.updateNodeDataWithoutHistory);
  const deleteEdge = useCanvasStore((s) => s.deleteEdge);
  const reorderNodeInput = useCanvasStore((s) => s.reorderNodeInput);
  const managedModels = useManagedCatalogStore((s) => s.models);
  const getCurrentProject = useProjectStore((s) => s.getCurrentProject);
  const useUploadFilenameAsNodeTitle = useSettingsStore((s) => s.useUploadFilenameAsNodeTitle);

  const workflowInputs = resolveTextInputs(workflowNodes, edges);
  const viewsState = useMemo(() => resolveModel3dViewsState(id, workflowNodes, edges), [edges, id, workflowNodes]);
  const canvasImageCandidates = useMemo(() => listCanvasImagePickerCandidates(id, allWorkflowNodes, allEdges), [allEdges, allWorkflowNodes, id]);
  const model3dModels = useMemo(() => listManagedModel3dModels(managedModels), [managedModels]);
  // Background removal is an entitlement: no image_matting model means no entry point, no warning.
  const hasImageMattingModel = useMemo(() => listManagedImageMattingModels(managedModels).length > 0, [managedModels]);
  const selectedModel = useMemo(() => resolveManagedModel3dModel(managedModels, data.model), [data.model, managedModels]);
  const modelOptions = selectedModel?.options ?? {};
  const normalizedParams = useMemo(() => normalizeModel3dParamsForOptions(data.params ?? DEFAULT_MODEL3D_PARAMS, modelOptions), [data.params, modelOptions]);
  const outputCount = useMemo(() => normalizeModel3dOutputCount(data.outputCount, modelOptions), [data.outputCount, modelOptions]);
  const styleOptions = modelOptions.styles ?? [];
  const unsetFaceCount = (data.params ?? DEFAULT_MODEL3D_PARAMS).faceCount === null;
  /** Keeps `faceCount` unset (following the catalog default) until the user edits that field. */
  const normalizeForNode = useCallback((patch?: Partial<Model3dParams>) => {
    const merged = normalizeModel3dParamsForOptions({ ...normalizedParams, ...(patch ?? {}) }, modelOptions);
    const keepUnset = unsetFaceCount && !(patch && 'faceCount' in patch);
    return keepUnset ? { ...merged, faceCount: null } : merged;
  }, [modelOptions, normalizedParams, unsetFaceCount]);
  const maxOutputs = typeof modelOptions.max_outputs === 'number' && modelOptions.max_outputs >= 1 ? Math.min(3, Math.floor(modelOptions.max_outputs)) : 0;

  const hasUpstreamNonEmptyText = useMemo(() => workflowInputs.textInputs.some((i) => i.text.trim().length > 0), [workflowInputs.textInputs]);
  const validationCode = useMemo(
    () => resolveModel3dValidationErrorCode(viewsState, hasUpstreamNonEmptyText, selectedModel?.options, tooSmallViews),
    [hasUpstreamNonEmptyText, selectedModel?.options, tooSmallViews, viewsState]
  );
  const validationErrorMessage = validationCode && VALIDATION_KEYS[validationCode] ? t(VALIDATION_KEYS[validationCode]!) : null;

  useEffect(() => { updateNodeInternals(id); }, [id, viewsState.hasAnyView, data.paramsCollapsed, workflowInputs.textInputs.length, updateNodeInternals]);

  useEffect(() => {
    let cancelled = false;
    const pending = MODEL3D_VIEW_ORDER.flatMap((view) => {
      const source = viewsState.bindings[view]?.imageUrl ?? viewsState.bindings[view]?.referenceImageUrl;
      return source ? [{ view, source }] : [];
    });
    if (pending.length === 0) {
      setTooSmallViews([]);
      setIsProbingViews(false);
      return;
    }
    setIsProbingViews(true);
    void Promise.all(pending.map(async ({ view, source }) => {
      const dimensions = await getImageDimensions(source);
      return dimensions && Math.min(dimensions.width, dimensions.height) < MODEL3D_MIN_VIEW_EDGE ? view : null;
    })).then((views) => {
      if (cancelled) return;
      setTooSmallViews(views.filter((view): view is View3d => view !== null));
      setIsProbingViews(false);
    });
    return () => { cancelled = true; };
  }, [viewsState]);

  useEffect(() => {
    let cancelled = false;
    if (!hasImageMattingModel) {
      setSlotTransparency({});
      setIsProbingTransparency(false);
      return;
    }
    const entries = MODEL3D_VIEW_ORDER
      .map((view) => [view, viewsState.bindings[view]?.imageUrl ?? viewsState.bindings[view]?.referenceImageUrl ?? null] as const)
      .filter((entry): entry is readonly [View3d, string] => Boolean(entry[1]));
    const probe = async ([view, source]: readonly [View3d, string]) => [view, await resolveImageTransparency(source)] as const;
    if (entries.length === 0) {
      setSlotTransparency({});
      setIsProbingTransparency(false);
      return;
    }
    // Generation waits for the alpha result: otherwise the confirmation could be skipped.
    setIsProbingTransparency(true);
    void Promise.all(entries.map(probe))
      .then((results) => {
        if (cancelled) return;
        const next: Partial<Record<View3d, boolean>> = {};
        for (const [view, transparent] of results) if (transparent !== null) next[view] = transparent;
        setSlotTransparency(next);
        setIsProbingTransparency(false);
      });
    return () => { cancelled = true; };
  }, [hasImageMattingModel, viewsState]);

  useEffect(() => {
    const ext = data.prompt ?? '';
    if (promptCompRef.current.isComposing || ext === promptCompRef.current.committedValue) return;
    promptCompRef.current = createCompositionInputState(ext);
    setPromptDraft(promptCompRef.current.draft);
  }, [data.prompt]);

  useEffect(() => {
    if (!selectedModel) return;
    const patch: Partial<Model3dGenNodeData> = {};
    if (data.model !== selectedModel.id) patch.model = selectedModel.id;
    const cur = data.params ?? DEFAULT_MODEL3D_PARAMS;
    const normalizedForNode = normalizeForNode();
    if ((Object.keys(normalizedForNode) as Array<keyof Model3dParams>).some((k) => !Object.is(cur[k], normalizedForNode[k]))) {
      patch.params = normalizedForNode;
    }
    if (data.outputCount !== outputCount) patch.outputCount = outputCount;
    if (data.style && !styleOptions.includes(data.style)) patch.style = null;
    if (Object.keys(patch).length > 0) updateNodeDataWithoutHistory(id, patch);
  }, [data.model, data.outputCount, data.params, data.style, id, normalizeForNode, outputCount, selectedModel, styleOptions, updateNodeDataWithoutHistory]);

  const filledSig = viewsState.filledViews.join(',');
  useEffect(() => { setSubmitError(null); setMattingNotice(null); }, [promptDraft, workflowInputs.effectivePrompt, filledSig, data.model, data.params]);

  const applyPromptTransition = useCallback((tr: ReturnType<typeof updateCompositionInputDraft>) => {
    promptCompRef.current = tr.state;
    setPromptDraft(tr.state.draft);
    if (tr.committedValue !== null && !promptCompRef.current.isComposing) {
      updateNodeDataCoalesced(id, { prompt: tr.committedValue }, 'model3d-prompt');
    }
  }, [id, updateNodeDataCoalesced]);

  const handleLocate = useCallback((nodeId: string) => {
    void locateReferencedNode(nodeId, { setSelectedNode, getInternalNode: reactFlow.getInternalNode, getViewport: reactFlow.getViewport, setCenter: reactFlow.setCenter });
  }, [reactFlow, setSelectedNode]);

  const handleParamsChange = useCallback((patch: Partial<Model3dParams>) => {
    updateNodeData(id, { params: normalizeForNode(patch) });
  }, [id, normalizeForNode, updateNodeData]);

  const handleLocalFileChange = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    const slot = pendingUploadSlotRef.current;
    event.target.value = '';
    pendingUploadSlotRef.current = null;
    if (!file || !slot || !file.type.startsWith('image/')) return;
    try {
      const prepared = await prepareNodeImageFromFile(file, CANVAS_IMAGE_PREVIEW_MAX_DIMENSION, getCurrentProject()?.id);
      createUploadNodeForModel3dView(id, slot, {
        ...prepared, sourceFileName: file.name, ...(useUploadFilenameAsNodeTitle ? { displayName: file.name } : {}),
      });
    } catch (error) {
      logger.error('[Model3DGenNode] local upload failed', error);
      setSubmitError(t('managed.error.unknown'));
    }
  }, [getCurrentProject, id, t, useUploadFilenameAsNodeTitle]);

  const handleRemoveBackgrounds = useCallback(async (views?: readonly View3d[], skippedUnsupportedHintCount = 0) => {
    if (isRemovingBackground) return;
    setSubmitError(null);
    setMattingNotice(null);
    try {
      const result = await runModel3dViewMatting(id, { t, views });
      const totalSkipped = Math.max(skippedUnsupportedHintCount, result.skippedUnsupportedCount);
      if (totalSkipped > 0) setMattingNotice(t('model3d.matting.skippedUnsupportedViews', { count: totalSkipped }));
      if (result.partialErrorMessage) setSubmitError(result.partialErrorMessage);
    } catch (error) {
      if (error instanceof ImageMattingRunError && (error.code === 'ALREADY_RUNNING' || error.code === 'PROJECT_CHANGED')) {
        return;
      }
      setSubmitError(formatImageMattingErrorMessage(t, error));
    }
  }, [id, isRemovingBackground, t]);

  const handleGenerate = useCallback(async () => {
    if (!selectedModel || validationErrorMessage || isProbingViews || isProbingTransparency || submissionInFlightRef.current) return;
    submissionInFlightRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const result = await runModel3dGenerationNode(id, { t, onResultNodesCreated: revealGeneratedResults });
      if (result.partialErrorMessage) setSubmitError(result.partialErrorMessage);
    } catch (error) {
      setSubmitError(formatModel3dRunErrorMessage(t, error));
    } finally {
      submissionInFlightRef.current = false;
      setIsSubmitting(false);
    }
  }, [id, isProbingTransparency, isProbingViews, revealGeneratedResults, selectedModel, t, validationErrorMessage]);

  const { mattableViews, unsupportedViews } = useMemo(() => {
    const nodesById = new Map(workflowNodes.map((node) => [node.id, node] as const));
    const mattable = new Set<View3d>();
    const unsupported: View3d[] = [];
    for (const view of viewsState.filledViews) {
      const sourceId = viewsState.bindings[view]?.sourceNodeId;
      if (sourceId && canReplaceNodeImageInPlace(nodesById.get(sourceId))) mattable.add(view);
      else unsupported.push(view);
    }
    return { mattableViews: mattable, unsupportedViews: unsupported };
  }, [viewsState.bindings, viewsState.filledViews, workflowNodes]);

  // Only confirmed opaque views whose source supports in-place replacement trigger the warning/confirmation.
  const opaqueViews = useMemo(
    () => MODEL3D_VIEW_ORDER.filter((view) => mattableViews.has(view) && slotTransparency[view] === false),
    [mattableViews, slotTransparency]
  );
  /** Batch input: every mattable filled view that is not already proven transparent. */
  const mattingViews = useMemo(
    () => MODEL3D_VIEW_ORDER.filter((view) => mattableViews.has(view) && slotTransparency[view] !== true),
    [mattableViews, slotTransparency]
  );

  const requestGenerate = useCallback(() => {
    // Opaque references bake the background into the mesh; ask once before submitting.
    if (opaqueViews.length > 0) { setOpaqueConfirmOpen(true); return; }
    void handleGenerate();
  }, [handleGenerate, opaqueViews.length]);

  const handlePromptKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); requestGenerate(); }
  };

  const activeError = validationErrorMessage ?? submitError;
  const modelDropdownOptions = useMemo(() => model3dModels.map((m) => ({ value: m.id, label: m.displayName })), [model3dModels]);
  const countDropdownOptions = useMemo(
    () => Array.from({ length: maxOutputs }, (_, i) => ({ value: String(i + 1), label: t('model3d.outputCountOption', { count: i + 1 }) })),
    [maxOutputs, t]
  );

  return (
    <div
      className={`group relative flex w-[560px] flex-col gap-2 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2 transition-colors duration-150 ${resolveNodeSurfaceStateClass(selected)}`}
      onClick={() => setSelectedNode(id)}
    >
      <Handle type="target" id="target" position={Position.Left} />
      <Handle type="source" id="source" position={Position.Right} />
      <input ref={fileInputRef} type="file" accept="image/*" className="nodrag nowheel hidden" onChange={(e) => { void handleLocalFileChange(e); }} />

      <Model3DViewStrip
        bindings={viewsState.bindings} frontMissingError={viewsState.frontMissingError} invalidViews={tooSmallViews}
        canvasImageCandidates={canvasImageCandidates} slotTransparency={slotTransparency}
        mattableViews={mattableViews}
        mattingNotice={mattingNotice}
        isRemovingBackground={isRemovingBackground}
        onLocateSource={handleLocate}
        onRemoveAllBackgrounds={hasImageMattingModel && (viewsState.filledViews.length === 0 || mattableViews.size > 0)
          ? () => { void handleRemoveBackgrounds(mattingViews, unsupportedViews.length); }
          : undefined}
        onRemoveSlotBackground={hasImageMattingModel
          ? (slot) => { void handleRemoveBackgrounds([slot]); }
          : undefined}
        onRemoveSlot={(slot) => { disconnectModel3dViewSlot(id, slot); }}
        onSwapSlots={(from, to) => { swapModel3dViewSlots(id, from, to); }}
        onPickFromCanvas={(slot, sourceNodeId) => { connectImageToModel3dView(sourceNodeId, id, slot); }}
        onLocalUpload={(slot) => { pendingUploadSlotRef.current = slot; fileInputRef.current?.click(); }}
      />

      {workflowInputs.textInputs.length > 0 && (
        <TextGenerationUpstreamContext
          textInputs={workflowInputs.textInputs} imageInputs={EMPTY_IMAGE_INPUTS}
          textContextHeight={workflowInputs.textInputs.length === 1 ? 64 : 88} referenceImagesHeight={0}
          onLocate={handleLocate} onDisconnect={deleteEdge} onInsertReference={NOOP}
          onReorder={(kind, dragged, target) => { reorderNodeInput(id, kind, dragged, target); }}
        />
      )}

      {!viewsState.hasAnyView && (
        <>
          <section className="min-w-0 shrink-0">
            <div className="mb-1 text-[10px] font-medium text-text-muted">{t('model3d.prompt.label')}</div>
            <NodeTextField className="rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]">
              <textarea
                rows={3} aria-label={t('model3d.prompt.label')} value={promptDraft} placeholder={t('model3d.prompt.placeholder')}
                onKeyDown={handlePromptKeyDown}
                onCompositionStart={() => { promptCompRef.current = beginCompositionInput(promptCompRef.current); }}
                onCompositionEnd={(e) => applyPromptTransition(completeCompositionInput(promptCompRef.current, e.currentTarget.value))}
                onBlur={(e) => applyPromptTransition(commitCompositionInputOnBlur(promptCompRef.current, e.currentTarget.value))}
                onChange={(e) => applyPromptTransition(updateCompositionInputDraft(promptCompRef.current, e.target.value, Boolean((e.nativeEvent as InputEvent | undefined)?.isComposing)))}
                className="ui-scrollbar-y block w-full resize-none bg-transparent px-2.5 py-2 text-xs leading-5 text-text-dark outline-none placeholder:text-text-muted/70"
              />
            </NodeTextField>
          </section>

          {styleOptions.length > 0 && (
            <section className="flex items-center justify-between gap-3">
              <span className="shrink-0 text-[11px] text-text-muted">{t('model3d.style.label')}</span>
              <div role="radiogroup" aria-label={t('model3d.style.label')} className={`flex-1 ${MODEL3D_SEGMENTED_GROUP_CLASS}`}>
                <button
                  type="button" role="radio" aria-checked={data.style === null}
                  onClick={(e) => { e.stopPropagation(); updateNodeData(id, { style: null }); }}
                  className={`nodrag nowheel h-6 min-w-0 flex-1 rounded-[7px] text-[11px] font-medium transition-colors ${data.style === null ? MODEL3D_OPTION_ACTIVE_CLASS : MODEL3D_OPTION_IDLE_CLASS}`}
                >
                  {t('model3d.style.none')}
                </button>
                {styleOptions.map((styleKey) => (
                  <button
                    key={styleKey} type="button" role="radio" aria-checked={data.style === styleKey}
                    onClick={(e) => { e.stopPropagation(); updateNodeData(id, { style: styleKey }); }}
                    className={`nodrag nowheel h-6 min-w-0 flex-1 truncate rounded-[7px] px-1 text-[11px] font-medium transition-colors ${data.style === styleKey ? MODEL3D_OPTION_ACTIVE_CLASS : MODEL3D_OPTION_IDLE_CLASS}`}
                  >
                    {KNOWN_STYLE_KEYS[styleKey] ? t(KNOWN_STYLE_KEYS[styleKey]) : styleKey}
                  </button>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      <Model3DParamsGrid
        params={normalizedParams} options={modelOptions} isMultiview={viewsState.hasFrontView && viewsState.hasOtherView}
        collapsed={Boolean(data.paramsCollapsed)}
        onToggleCollapse={() => updateNodeData(id, { paramsCollapsed: !data.paramsCollapsed })}
        onChange={handleParamsChange}
      />

      <div className={`${NODE_CONTROL_FOOTER_CLASS} gap-1`}>
        {selectedModel ? (
          <div className="nodrag nowheel w-[184px] shrink-0" onClick={(e) => e.stopPropagation()}>
            <UiSelect
              aria-label={t('model3d.selectModel')} value={selectedModel.id} className="nodrag nowheel !h-6 !rounded-[6px] !px-1.5 font-mono !text-[10px]"
              onChange={(e) => {
                const nextModel = model3dModels.find((m) => m.id === e.target.value);
                if (!nextModel) return;
                // Normalize the stored params against the newly selected model, not the
                // previous one, so tiered face counts and hidden parameters snap immediately.
                const nextParams = normalizeModel3dParamsForOptions(
                  data.params ?? DEFAULT_MODEL3D_PARAMS,
                  nextModel.options
                );
                updateNodeData(id, {
                  model: nextModel.id,
                  params: unsetFaceCount ? { ...nextParams, faceCount: null } : nextParams,
                  outputCount: normalizeModel3dOutputCount(outputCount, nextModel.options),
                  style: data.style && nextModel.options.styles?.includes(data.style) ? data.style : null,
                });
              }}
            >
              {modelDropdownOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </UiSelect>
          </div>
        ) : (
          <UiButton type="button" variant="muted" size="sm" disabled className={`nodrag nowheel shrink-0 ${NODE_CONTROL_CHIP_CLASS}`}>
            {t('model3d.noModel')}
          </UiButton>
        )}

        {maxOutputs > 0 && (
          <div className="nodrag nowheel w-[96px] shrink-0" onClick={(e) => e.stopPropagation()}>
            <UiSelect
              aria-label={t('model3d.outputCountLabel')} value={String(outputCount)} className="nodrag nowheel !h-6 !rounded-[6px] !px-1.5 !text-[10px]"
              onChange={(e) => { const n = Number(e.target.value); if (n === 1 || n === 2 || n === 3) updateNodeData(id, { outputCount: n as Model3dOutputCount }); }}
            >
              {countDropdownOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </UiSelect>
          </div>
        )}

        <div className="ml-auto" />
        <UiButton
          type="button" variant="primary" disabled={!selectedModel || Boolean(validationErrorMessage) || isProbingViews || isProbingTransparency || isSubmitting} aria-busy={isSubmitting}
          className={`nodrag nowheel min-w-[88px] shrink-0 ${NODE_CONTROL_PRIMARY_BUTTON_CLASS}`}
          onClick={(e) => { e.stopPropagation(); requestGenerate(); }}
        >
          {isSubmitting ? <Loader2 className={`${NODE_CONTROL_ICON_CLASS} animate-spin`} strokeWidth={2.8} /> : <Sparkles className={NODE_CONTROL_ICON_CLASS} strokeWidth={2.8} />}
          {isSubmitting ? t('model3d.submitting') : t('canvas.generate')}
        </UiButton>
      </div>

      {activeError && <NodeInlineError message={activeError} />}

      {typeof document !== 'undefined' && createPortal(
        <UiModal
          isOpen={opaqueConfirmOpen}
          title={t('model3d.matting.confirmTitle')}
          closeLabel={t('common.close')}
          onClose={() => setOpaqueConfirmOpen(false)}
          widthClassName="w-[420px] max-w-[calc(100vw-24px)]"
          footer={(
            <>
              <UiButton
                type="button"
                onClick={() => { setOpaqueConfirmOpen(false); void handleGenerate(); }}
              >
                {t('model3d.matting.confirmGenerate')}
              </UiButton>
              <UiButton
                type="button"
                variant="primary"
                onClick={() => { setOpaqueConfirmOpen(false); void handleRemoveBackgrounds(mattingViews, unsupportedViews.length); }}
              >
                {t('model3d.matting.confirmRemoveBackground')}
              </UiButton>
            </>
          )}
        >
          <p className="text-xs leading-5 text-text-muted">
            {t('model3d.matting.confirmBody', { count: opaqueViews.length })}
          </p>
        </UiModal>,
        document.body
      )}
    </div>
  );
});

Model3DGenNode.displayName = 'Model3DGenNode';
