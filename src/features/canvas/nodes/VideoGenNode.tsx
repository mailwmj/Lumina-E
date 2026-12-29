import { isDesktop, supportsCommand } from '@/platform/runtime';
import { credits } from '@/features/managed/generationCredits';
import { CREDIT_BUTTON_CLASS, GenerationPrice, generationLabel } from '@/features/managed/GenerationPrice';
import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { Position, useReactFlowStoreApi, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { Info, Loader2, Music, Video, Wand2 } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';

import {
  CANVAS_NODE_TYPES,
  type AutoVideoInputMode,
  type VideoGenNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import {
  resolveAudioDisplayUrl,
  resolveImageDisplayUrl,
  resolveVideoDisplayUrl,
} from '@/features/canvas/application/imageData';
import { showErrorDialog } from '@/features/canvas/application/errorDialog';
import { polishText } from '@/features/canvas/infrastructure/textPolishService';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import { areReferencesPending, createNodeInputGraphSelector } from '@/features/canvas/application/canvasNodeSelectors';
import type { SeedanceMediaType } from '../application/seedanceVideoRequestPlan';
import { exceedsVideoLimits, isVideoModel, resolveVideoPlan, videoModelDefaults, VIDEO_REFERENCE_LABEL } from '../application/videoGenerationPlan';
import { VideoRuleSummary } from '../ui/VideoRuleSummary';
import { generateVideo } from '../application/videoGenerationRun';
import { shouldSuppressKeyboardCommand } from '../application/compositionInputState';
import { resolveTextareaPickerAnchor, useReferencePicker, type ReferenceItem } from '../hooks/useReferencePicker';
import { VideoReferencePicker, renderPromptWithHighlights } from '../ui/VideoReferencePicker';
import { resolveSeedanceVideoGraphInputs } from '@/features/canvas/application/seedanceVideoGraphInputs';
import { resolveEffectivePromptForNode } from '@/features/canvas/application/textGenerationInputs';
import {
  VIDEO_GENERATION_DEFAULT_WIDTH,
  TEXT_GENERATION_MAX_HEIGHT,
  TEXT_GENERATION_MAX_WIDTH,
  resolveTextGenerationLayout,
} from '@/features/canvas/application/textGenerationLayout';
import {
  NODE_CONTROL_CHIP_CLASS,
  NODE_CONTROL_FOOTER_CLASS,
  NODE_CONTROL_ICON_BUTTON_CLASS,
  NODE_CONTROL_ICON_CLASS,
  NODE_CONTROL_PRIMARY_BUTTON_CLASS,
} from '@/features/canvas/ui/nodeControlStyles';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { extractManagedError } from '@/commands/managed';
import { UiButton, UiSelect, UiTooltip } from '@/components/ui';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { useCanvasStore } from '@/stores/canvasStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { usePreserveNodeCenterOnAutoResize } from '@/features/canvas/ui/usePreserveNodeCenterOnAutoResize';
type VideoGenNodeProps = NodeProps & {
  id: string;
  data: VideoGenNodeData;
  selected?: boolean;
};

const VIDEO_GENERATION_MIN_WIDTH = 640;

interface ReferencePreview {
  type: SeedanceMediaType;
  url: string;
  label: string;
  sourceNodeId: string;
  referenceIndex: number;
}

function durationRanges(durations: number[]) {
  const sorted = [...durations].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i];
    while (sorted[i + 1] === sorted[i] + 1) i++;
    ranges.push(start === sorted[i] ? String(start) : `${start}–${sorted[i]}`);
  }
  return ranges;
}

function PerVideoHint({ durations, amount }: { durations: number[]; amount: number }) {
  const { t } = useTranslation();
  const times = durationRanges(durations).join(t('node.videoGen.durationSeparator'));
  const detail = durations.length > 1
    ? t('node.videoGen.samePrice', { times })
    : durations[0] ? t('node.videoGen.singleDuration', { times }) : t('node.videoGen.fixedDuration');
  return (
    <UiTooltip content={<span>{t('node.videoGen.perVideo', { amount })}<br />{detail}</span>}>
      <button type="button" aria-label={t('node.videoGen.perVideoHelp')}
        className="nodrag ml-1 inline-flex cursor-help items-center rounded-sm align-middle hover:text-text-dark">
        <Info className="size-3" aria-hidden="true" />
      </button>
    </UiTooltip>
  );
}

export const VideoGenNode = memo(({ id, data, selected, width, height }: VideoGenNodeProps) => {
  const { t } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const inputGraphSelector = useMemo(() => createNodeInputGraphSelector(id), [id]);
  const { workflowNodes, edges } = useCanvasStore(inputGraphSelector);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const updateNodeDataCoalesced = useCanvasStore((state) => state.updateNodeDataCoalesced);
  const reorderNodeInput = useCanvasStore((state) => state.reorderNodeInput);
  const setSelectedNode = useCanvasStore((state) => state.setSelectedNode);
  const flowStore = useReactFlowStoreApi().viewportStore;
  const managedModels = useManagedCatalogStore((state) => state.models);
  const imagePolishConfig = useSettingsStore((state) => state.imagePolishConfig);
  const selectedPolishModel = useMemo(
    () => resolveTextModelSelection(managedModels, imagePolishConfig.publicModelId),
    [imagePolishConfig.publicModelId, managedModels]
  );
  const nodeType = workflowNodes.find((node) => node.id === id)?.type;
  const isLegacyVideoFrame = nodeType === CANVAS_NODE_TYPES.videoFrame;
  const videoModels = useMemo(() => managedModels.filter(isVideoModel).filter(model =>
    !isLegacyVideoFrame || model.options.modes.includes('frames')
  ), [isLegacyVideoFrame, managedModels]);
  const model = data.model ? videoModels.find(m => m.public_model_id === data.model) : videoModels[0];
  const options = model?.options;
  const canUseFrames = options?.modes.includes('frames');
  const canUseAutomatic = !isLegacyVideoFrame && options?.modes.some(mode => mode !== 'frames');
  const isFirstLastMode = isLegacyVideoFrame || !!canUseFrames && (!canUseAutomatic || data.inputMode === 'first-last');
  const inputMode = isFirstLastMode ? 'first-last' : 'automatic';
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const [promptDraft, setPromptDraft] = useState(data.prompt || '');
  const [isPolishing, setIsPolishing] = useState(false);
  const [polishError, setPolishError] = useState<string | null>(null);
  const promptContainerRef = useRef<HTMLDivElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const promptHighlightRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const draggedReferenceSourceIdRef = useRef<string | null>(null);

  const media = useMemo(() => {
    const inputs = resolveSeedanceVideoGraphInputs(id, workflowNodes, edges);
    if (isLegacyVideoFrame) {
      inputs.sort((a, b) => Number(a.targetHandle === 'target-last') - Number(b.targetHandle === 'target-last'));
    }
    return inputs;
  }, [id, workflowNodes, edges, isLegacyVideoFrame]);
  const effectivePrompt = useMemo(
    () => resolveEffectivePromptForNode(id, promptDraft, workflowNodes, edges),
    [edges, id, promptDraft, workflowNodes]
  );
  const plan = model ? resolveVideoPlan(model, data, effectivePrompt, media, isFirstLastMode, t) : null;
  const selectedResolution = plan?.request.params.resolution;
  const selectedDuration = plan?.request.params.seconds;
  const aspectRatio = plan?.request.params.aspect_ratio;
  const missing = isDesktop() ? [] : media.filter(input => !input.url).map(input => input.sourceNodeId);
  const overLimit = options && missing.length > 0 && exceedsVideoLimits(media, options);
  const generationDisabledReason = overLimit ? t('node.videoGen.mediaLimits', { ...options })
    : plan ? plan.error : t('node.videoGen.validation.video_model_required');
  const estimate = plan?.estimatedSale ?? null;
  const label = generationLabel(t, t('node.videoGen.generateVideo'), estimate);

  // The generated image is a visual reservation only. Never submit a placeholder URL.
  const pendingImage = data.workflowImageNodeId && !media.some(input =>
    input.type === 'image' && input.sourceNodeId === data.workflowSelectedImageId)
    ? data.workflowImageNodeId : undefined;
  const referencePreviews = useMemo<ReferencePreview[]>(() => {
    const nextIndexes: Record<SeedanceMediaType, number> = {
      image: 0,
      video: 0,
      audio: 0,
    };
    const inputs = media.map(({ type, url, sourceNodeId }) => ({ type, url, sourceNodeId }));
    if (pendingImage) {
      const images = inputs.filter(input => input.type === 'image');
      const before = images[data.workflowImageOrder ?? 0];
      inputs.splice(before ? inputs.indexOf(before) : inputs.length, 0,
        { type: 'image', url: '', sourceNodeId: pendingImage });
    }
    return inputs.flatMap((input) => {
      const url = input.url?.trim() ?? '';
      if (!url && input.sourceNodeId !== pendingImage) {
        return [];
      }
      nextIndexes[input.type] += 1;
      const referenceIndex = nextIndexes[input.type];
      const label = isFirstLastMode && input.type === 'image'
        ? referenceIndex === 1
          ? t('node.videoGen.firstFrame')
          : referenceIndex === 2
            ? t('node.videoGen.lastFrame')
            : t('node.videoGen.referenceImage', { index: referenceIndex })
        : t(`node.videoGen.reference${input.type[0].toUpperCase()}${input.type.slice(1)}`, {
          index: referenceIndex,
        });
      return [{
        type: input.type,
        url,
        label,
        sourceNodeId: input.sourceNodeId,
        referenceIndex,
      }];
    });
  }, [data.workflowImageOrder, isFirstLastMode, media, pendingImage, t]);

  const layout = resolveTextGenerationLayout({
    width,
    height,
    hasImageContext: referencePreviews.length > 0,
    hasResult: false,
    isSizeManuallyAdjusted: data.isSizeManuallyAdjusted,
  });
  const resolvedWidth = data.isSizeManuallyAdjusted
    ? Math.max(layout.width, VIDEO_GENERATION_MIN_WIDTH)
    : VIDEO_GENERATION_DEFAULT_WIDTH;
  const waiting = !polishError && model && !overLimit && (
    missing.length ? areReferencesPending(workflowNodes, missing) : pendingImage
  );
  const notice = polishError || (effectivePrompt.trim() || !model || media.length ? generationDisabledReason : null);
  const resolvedHeight = layout.height;

  usePreserveNodeCenterOnAutoResize({
    nodeId: id,
    height: resolvedHeight,
    enabled: !data.isSizeManuallyAdjusted,
  });

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, resolvedHeight, resolvedWidth, updateNodeInternals]);

  // Update promptDraft when data.prompt changes externally
  useEffect(() => {
    setPromptDraft(data.prompt || '');
  }, [data.prompt]);

  const commitPromptDraft = useCallback((nextPrompt: string) => {
    setPromptDraft(nextPrompt);
    updateNodeDataCoalesced(id, { prompt: nextPrompt }, 'video-gen-prompt');
  }, [id, updateNodeDataCoalesced]);

  const syncPromptHighlightScroll = useCallback(() => {
    if (!promptRef.current || !promptHighlightRef.current) {
      return;
    }
    promptHighlightRef.current.scrollTop = promptRef.current.scrollTop;
    promptHighlightRef.current.scrollLeft = promptRef.current.scrollLeft;
  }, []);

  useEffect(() => {
    setPolishError(null);
  }, [promptDraft, media]);

  const handlePolish = useCallback(async () => {
    if (!selectedPolishModel) {
      void showErrorDialog(t('node.textModel.required'), t('settings.polishPrompt'));
      return;
    }

    const connectedImages = media.flatMap(
      (input) => input.type === 'image' && input.url ? [input.url] : []
    );
    if (isFirstLastMode && connectedImages.length === 0) {
      setPolishError(t('node.videoGen.polishImageRequired'));
      return;
    }

    const prompt = promptDraft.trim();
    const referenceKinds = [
      connectedImages.length > 0 ? '参考图片' : null,
      media.some((input) => input.type === 'video' && input.url) ? '参考视频' : null,
      media.some((input) => input.type === 'audio' && input.url) ? '参考音频' : null,
    ].filter((value): value is string => Boolean(value));
    const referenceText = isFirstLastMode
      ? connectedImages.length > 1
        ? '图1（首帧）、图2（尾帧）'
        : '图1（首帧）'
      : referenceKinds.join('、');

    let textToPolish: string;
    if (prompt) {
      textToPolish = referenceText
        ? `${referenceText}\n\n请根据以上参考内容优化这个视频提示词：${prompt}`
        : `请优化这个视频提示词：${prompt}`;
    } else if (isFirstLastMode) {
      textToPolish = `请根据以下首尾帧图片生成一个适合AI视频的提示词：\n${referenceText}`;
    } else if (referenceText) {
      textToPolish = `请根据以下参考内容生成一个适合AI视频的提示词：\n${referenceText}`;
    } else {
      textToPolish = '请生成一个适合AI视频的提示词。';
    }

    setPolishError(null);
    setIsPolishing(true);
    try {
      const result = await polishText({
        text: textToPolish,
        referenceImages: connectedImages,
        videoDuration: selectedDuration ? String(selectedDuration) : undefined,
        videoResolution: selectedResolution,
        videoAspectRatio: aspectRatio,
        isVideoFrame: isFirstLastMode,
        promptType: 'video',
        reasoningEffort: imagePolishConfig.reasoningEffort ?? undefined,
      }, selectedPolishModel.publicModelId);
      setPromptDraft(result.polished);
      updateNodeData(id, { prompt: result.polished });
    } catch (err) {
      const managed = extractManagedError(err);
      const message = managed
        ? getManagedErrorMessage(t, managed)
        : (err instanceof Error ? err.message : t('node.videoGen.polishFailed'));
      void showErrorDialog(message, t('node.videoGen.polishFailed'));
    } finally {
      setIsPolishing(false);
    }
  }, [
    aspectRatio,
    id,
    imagePolishConfig.reasoningEffort,
    isFirstLastMode,
    promptDraft,
    media,
    selectedDuration,
    selectedPolishModel,
    selectedResolution,
    t,
    updateNodeData,
  ]);

  const handleGenerate = async () => {
    if (!model || !plan || plan.error || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      if (!data.model) updateNodeData(id, { model: model.public_model_id });
      await generateVideo(id, plan.request, model, t);
    } catch (error) {
      void showErrorDialog(error instanceof Error ? error.message : t('managed.error.unknown'), t('common.error'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const items = useMemo<ReferenceItem[]>(() => referencePreviews.filter(item => item.url).map(({ type, referenceIndex, url }) => ({
    type,
    index: referenceIndex,
    label: VIDEO_REFERENCE_LABEL[type] + referenceIndex,
    previewUrl: type === 'image' ? resolveImageDisplayUrl(url) : type === 'video'
      ? resolveVideoDisplayUrl(url) : resolveAudioDisplayUrl(url),
  })), [referencePreviews]);
  const picker = useReferencePicker({
    rootRef, items, syncScroll: syncPromptHighlightScroll,
    onSelect: (_field: null, value) => commitPromptDraft(value),
  });
  const promptBindings = picker.inputProps(null, Math.max(0, ...items.map(item => item.index)), (textarea, cursor) =>
    resolveTextareaPickerAnchor(promptContainerRef.current, textarea, cursor, flowStore.getState().transform[2], 20));
  const urls = (type: SeedanceMediaType) => {
    const values = items.flatMap(item => item.type === type && item.previewUrl ? [item.previewUrl] : []);
    if (type === 'image' && pendingImage) values.splice(data.workflowImageOrder ?? 0, 0, '');
    return values;
  };

  const handleReferenceDragStart = useCallback((event: DragEvent<HTMLDivElement>, reference: ReferencePreview) => {
    if (!isFirstLastMode || reference.type !== 'image') {
      return;
    }
    draggedReferenceSourceIdRef.current = reference.sourceNodeId;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', reference.sourceNodeId);
  }, [isFirstLastMode]);

  const handleReferenceDrop = useCallback((event: DragEvent<HTMLDivElement>, reference: ReferencePreview) => {
    event.preventDefault();
    event.stopPropagation();
    const draggedSourceId = draggedReferenceSourceIdRef.current;
    draggedReferenceSourceIdRef.current = null;
    if (!isFirstLastMode || reference.type !== 'image' || !draggedSourceId) {
      return;
    }
    reorderNodeInput(id, 'image', draggedSourceId, reference.sourceNodeId);
  }, [id, isFirstLastMode, reorderNodeInput]);

  return (
    <div
      ref={rootRef}
      className={`generation-composer group relative flex h-full flex-col gap-2 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2 transition-colors duration-150 ${resolveNodeSurfaceStateClass(selected)}`}
      style={{ width: resolvedWidth, height: resolvedHeight }}
      onClick={() => setSelectedNode(id)}
    >
      {isLegacyVideoFrame ? (
        <>
          <span className="pointer-events-none absolute left-3 top-[35%] z-10 -translate-y-1/2 text-[10px] font-medium text-text-muted">
            {t('node.videoGen.firstFrame')}
          </span>
          <Handle type="target" id="target-first" position={Position.Left} style={{ top: '35%' }} />
          <span className="pointer-events-none absolute left-3 top-[65%] z-10 -translate-y-1/2 text-[10px] font-medium text-text-muted">
            {t('node.videoGen.lastFrame')}
          </span>
          <Handle type="target" id="target-last" position={Position.Left} style={{ top: '65%' }} />
        </>
      ) : (
        <Handle type="target" id="target" position={Position.Left} />
      )}

      {referencePreviews.length > 0 && (
        <section className="min-w-0 shrink-0" aria-label={t('node.videoGen.referenceInputs')}>
          <div className="mb-1 text-[10px] font-medium text-text-muted">
            {t('node.videoGen.referenceInputs')}
          </div>
          <div
            className="no-scrollbar nowheel flex min-w-0 gap-1.5 overflow-x-auto overflow-y-hidden rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]/70 p-2"
            style={{ height: layout.referenceImagesHeight }}
          >
            {referencePreviews.map((reference) => {
              if (!reference.url) return (
                <div key={reference.sourceNodeId}
                  className="flex h-16 w-16 shrink-0 flex-col items-center justify-center rounded-md border border-dashed border-[var(--ui-border-strong)] text-[11px] text-text-muted"
                >
                  <span>{reference.label}</span>
                  <span>{t('nodeToolbar.candidates')}</span>
                </div>
              );
              const isAudio = reference.type === 'audio';
              return (
                <div
                  key={`${reference.sourceNodeId}-${reference.type}-${reference.referenceIndex}`}
                  draggable={isFirstLastMode && reference.type === 'image'}
                  title={isFirstLastMode && reference.type === 'image'
                    ? `${reference.label} · ${t('node.videoGen.firstLastDragHint')}`
                    : reference.label}
                  onDragStart={(event) => handleReferenceDragStart(event, reference)}
                  onDragOver={(event) => {
                    if (isFirstLastMode && reference.type === 'image') {
                      event.preventDefault();
                    }
                  }}
                  onDrop={(event) => handleReferenceDrop(event, reference)}
                  className={`nodrag nowheel relative h-16 shrink-0 overflow-hidden rounded-md border border-[var(--ui-border-soft)] bg-bg-dark ${
                    isAudio ? 'w-40' : 'w-16'
                  } ${isFirstLastMode && reference.type === 'image' ? 'cursor-grab active:cursor-grabbing' : ''
                  }`}
                >
                  {reference.type === 'image' ? (
                    <img
                      src={resolveImageDisplayUrl(reference.url)}
                      alt={reference.label}
                      className="h-full w-full rounded-[inherit] object-cover"
                      draggable={false}
                    />
                  ) : reference.type === 'video' ? (
                    <video
                      src={resolveVideoDisplayUrl(reference.url)}
                      aria-label={reference.label}
                      className="h-full w-full rounded-[inherit] object-cover"
                      muted
                      playsInline
                      preload="metadata"
                    />
                  ) : (
                    <div className="flex h-full items-center gap-1.5 px-2">
                      <Music className="h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
                      <audio
                        controls
                        src={resolveAudioDisplayUrl(reference.url)}
                        aria-label={reference.label}
                        className="h-7 min-w-0 flex-1"
                        preload="metadata"
                      />
                    </div>
                  )}
                  <span className="pointer-events-none absolute bottom-0.5 right-0.5 z-10 max-w-[calc(100%-4px)] truncate rounded border border-white/25 bg-black/70 px-1 text-[10px] font-semibold leading-4 text-white shadow-md">
                    {reference.label}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Prompt Input (labeled section, flex-1, only region that scrolls) */}
      <section className="composer-prompt video-prompt min-w-0 flex-1">
        <div className="mb-1 text-[10px] font-medium text-text-muted">
          <span>{t('node.videoGen.promptLabel')}</span>
          {options && !isFirstLastMode && (
            <UiTooltip content={<VideoRuleSummary options={options} />}>
              <button type="button" className="nodrag ml-2 text-text-muted underline decoration-dotted underline-offset-2">
                {t('node.videoGen.limits')}
              </button>
            </UiTooltip>
          )}
          {isFirstLastMode && <span className="ml-3">{t('node.videoGen.frameHint')}</span>}
          {estimate != null && (
            <span className="float-right font-mono text-text-dark">
              {plan?.referenceCostWarning && <span className="mr-2 text-amber-500">{t('node.videoGen.referenceWarning')}</span>}
              {isDesktop() && plan?.unitSale != null && (
                <span className="mr-2 text-text-muted">
                  {t(options?.billing_unit === 'second' ? 'node.videoGen.perSecond' : 'node.videoGen.perVideo', { amount: credits(plan.unitSale) })}
                  {options?.billing_unit === 'video' && plan.durations.length > 0 && (
                    <PerVideoHint durations={plan.durations} amount={credits(plan.unitSale)} />
                  )}
                </span>
              )}
            </span>
          )}
        </div>
        <div
          className="composer-field nodrag nowheel relative overflow-visible rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]"
          ref={promptContainerRef}
          style={{ height: layout.promptHeight - (notice ? 40 : 0) }}
        >
          <div className="relative h-full min-h-0">
            <div
              ref={promptHighlightRef}
              aria-hidden="true"
              className="ui-scrollbar absolute inset-0 overflow-y-auto overflow-x-hidden text-sm leading-6 text-text-dark pointer-events-none"
              style={{ scrollbarGutter: 'stable' }}
            >
              <div className="min-h-full whitespace-pre-wrap break-words px-1 py-0.5">
                {renderPromptWithHighlights(promptDraft, urls('image'), urls('video'), urls('audio'))}
              </div>
            </div>
            <textarea
              ref={promptRef}
              aria-label={t('node.videoGen.promptLabel')}
              value={promptDraft}
              {...promptBindings}
              onChange={(event) => commitPromptDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                promptBindings.onKeyDown(event);
                if (event.defaultPrevented || shouldSuppressKeyboardCommand(event.nativeEvent)) return;
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void handleGenerate();
                }
              }}
              onScroll={syncPromptHighlightScroll}
              onMouseDown={(e) => e.stopPropagation()}
              placeholder={t('node.videoGen.promptPlaceholder')}
              className="ui-scrollbar nodrag nowheel relative z-10 h-full w-full resize-none overflow-y-auto overflow-x-hidden border-none bg-transparent px-1 py-0.5 text-sm leading-6 text-transparent caret-text-dark outline-none selection:text-transparent placeholder:text-text-muted/80 focus:border-transparent whitespace-pre-wrap break-words"
              style={{ scrollbarGutter: 'stable' }}
            />
          </div>
          <VideoReferencePicker picker={picker} />
        </div>
      </section>

      {notice && (waiting
        ? <div role="status" className="shrink-0 rounded-md bg-white/5 px-2 py-1 text-node-sm text-text-muted">{notice}</div>
        : <NodeInlineError message={notice} />)}

      {/* Footer (32px) */}
      <div className={`composer-actions ${NODE_CONTROL_FOOTER_CLASS} gap-1`}>
        <div className="video-model w-[8.75rem] shrink-0">
          <UiSelect
            className={`nodrag nowheel ${NODE_CONTROL_CHIP_CLASS} !h-6 !w-full !min-w-0 !justify-between font-mono text-text-dark`}
            value={model?.public_model_id ?? ''}
            onChange={event => {
              const next = videoModels.find(m => m.public_model_id === event.target.value);
              if (next) updateNodeData(id, videoModelDefaults(next));
            }}
            aria-label={t('node.videoGen.model')}
            menuMinWidth={272}
            disabled={!videoModels.length || (!isDesktop() && !!model && videoModels.length === 1)}
            compact
          >
            {!model && <option value="" disabled>{t('node.videoGen.model')}</option>}
            {videoModels.map(m => <option key={m.public_model_id} value={m.public_model_id}>{m.display_name}</option>)}
          </UiSelect>
        </div>

        <div className="w-[5.75rem] shrink-0">
          <UiSelect
            className={`nodrag nowheel ${NODE_CONTROL_CHIP_CLASS} !h-6 !w-full !min-w-0 !justify-between text-text-dark`}
            value={inputMode}
            onChange={event => updateNodeData(id, { inputMode: event.target.value as AutoVideoInputMode })}
            disabled={!canUseFrames || !canUseAutomatic}
            aria-label={t('node.videoGen.inputMode')}
            compact
          >
            {canUseAutomatic && <option value="automatic">{t('node.videoGen.automaticMode')}</option>}
            {canUseFrames && <option value="first-last">{t('node.videoGen.firstLastMode')}</option>}
          </UiSelect>
        </div>

        <div className="w-[4.5rem] shrink-0">
          <UiSelect
            className={`nodrag nowheel ${NODE_CONTROL_CHIP_CLASS} !h-6 !w-full !min-w-0 !justify-between font-mono text-text-dark`}
            value={aspectRatio ?? ''}
            onChange={event => updateNodeData(id, { aspectRatio: event.target.value })}
            disabled={!plan || plan.aspectRatios.length < 2}
            aria-label={t('node.videoGen.size')}
            compact
          >
            {plan?.aspectRatios.map((ratio) => (
              <option key={ratio} value={ratio}>{ratio === 'adaptive' ? t('node.videoGen.adaptive') : ratio}</option>
            ))}
          </UiSelect>
        </div>

        <div className="w-[4.75rem] shrink-0">
          <UiSelect
            className={`nodrag nowheel ${NODE_CONTROL_CHIP_CLASS} !h-6 !w-full !min-w-0 !justify-between font-mono text-text-dark`}
            value={selectedResolution ?? ''}
            onChange={event => updateNodeData(id, { resolution: event.target.value })}
            disabled={!options || options.resolutions.length < 2}
            aria-label={t('node.videoGen.resolution')}
            compact
          >
            {options?.resolutions.map((resolution) => (
              <option key={resolution} value={resolution}>
                {resolution}
              </option>
            ))}
          </UiSelect>
        </div>

        <div className="w-[4.25rem] shrink-0">
          <UiSelect
            className={`nodrag nowheel ${NODE_CONTROL_CHIP_CLASS} !h-6 !w-full !min-w-0 !justify-between font-mono text-text-dark`}
            value={selectedDuration ?? ''}
            onChange={event => updateNodeData(id, { duration: Number(event.target.value) })}
            disabled={!plan || plan.durations.length < 2}
            aria-label={t('node.videoGen.duration')}
            compact
          >
            {plan?.durations.map((d) => (
              <option key={d} value={d}>
                {d ? d + t('node.videoGen.durationUnit') : t('node.videoGen.fixed')}
              </option>
            ))}
          </UiSelect>
        </div>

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
              disabled={isPolishing || !model || !!pendingImage}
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
          className={`nodrag nowheel shrink-0 ${NODE_CONTROL_PRIMARY_BUTTON_CLASS} ${estimate === null ? '' : `min-w-14 ${CREDIT_BUTTON_CLASS}`}`}
          disabled={submitting || !!generationDisabledReason}
          aria-label={label}
          title={generationDisabledReason ?? label}
        >
          <GenerationPrice sale={estimate}>
            <Video className={NODE_CONTROL_ICON_CLASS} strokeWidth={2.8} />
            {t('node.videoGen.generateVideo')}
          </GenerationPrice>
        </UiButton>
      </div>

      <Handle type="source" id="source" position={Position.Right} />

      <NodeResizeHandle
        minWidth={VIDEO_GENERATION_MIN_WIDTH}
        minHeight={layout.minHeight}
        maxWidth={TEXT_GENERATION_MAX_WIDTH}
        maxHeight={TEXT_GENERATION_MAX_HEIGHT}
      />
    </div>
  );
});

VideoGenNode.displayName = 'VideoGenNode';
