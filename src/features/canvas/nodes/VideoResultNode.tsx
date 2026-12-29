import { useCanvasPanel } from '../ui/useCanvasPanel';
import { isDesktop } from '@/platform/runtime';
import { CREDIT_BUTTON_CLASS, GenerationPrice, generationLabel } from '@/features/managed/GenerationPrice';
import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Position,
  useReactFlowStoreApi,
  useUpdateNodeInternals,
  type NodeProps,
} from '@xyflow/react';
import { AlertTriangle, Copy, Play, Video, Check, ChevronDown, ChevronUp, RefreshCw, X } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';

import {
  VIDEO_RESULT_NODE_MIN_HEIGHT,
  VIDEO_RESULT_NODE_MIN_WIDTH,
  type ExportVideoNodeData,
  isVideoGenNode,
} from '@/features/canvas/domain/canvasNodes';
import {
  resolveResizeMinConstraintsByAspect,
} from '@/features/canvas/application/imageNodeSizing';
import {
  resolveVideoResultNodeSize,
} from '@/features/canvas/application/videoOutput';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import {
  resolveNodeStatusSurfaceClass,
  resolveNodeSurfaceStateClass,
} from '@/features/canvas/ui/nodeSurfaceStyles';
import { NodeProgressOverlay } from '@/features/canvas/ui/NodeProgressOverlay';
import { useCanvasStore } from '@/stores/canvasStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { createNodeInputGraphSelector } from '../application/canvasNodeSelectors';
import { isVideoModel, resolveVideoPlan } from '../application/videoGenerationPlan';
import { generateVideo } from '../application/videoGenerationRun';
import { resolveSeedanceVideoGraphInputs } from '../application/seedanceVideoGraphInputs';
import { showErrorDialog } from '../application/errorDialog';
import { resolveVideoDisplayUrl } from '@/features/canvas/application/imageData';
import { logger } from '@/lib/logger';
import { UiButton, UiTooltip } from '@/components/ui';

type VideoResultNodeProps = NodeProps & {
  id: string;
  data: ExportVideoNodeData;
  selected?: boolean;
};

function RegenerateVideo({ id, data, retry }: Pick<VideoResultNodeProps, 'id' | 'data'> & { retry?: boolean }) {
  const { t } = useTranslation();
  const [submitting, setSubmitting] = useState(false);
  const inputSelector = useMemo(() => createNodeInputGraphSelector(id), [id]);
  const { workflowNodes, edges } = useCanvasStore(inputSelector);
  const models = useManagedCatalogStore(state => state.models);
  const model = models.filter(isVideoModel).find(m => m.public_model_id === data.model);
  const parentId = edges.find(edge => edge.target === id)?.source;
  const source = workflowNodes.find(node => node.id === parentId);
  if (!isVideoGenNode(source) || !model || !data.prompt) return null;
  const media = data.videoMode === 'text' ? [] : resolveSeedanceVideoGraphInputs(source.id, workflowNodes, edges);
  const plan = resolveVideoPlan(model, { ...source.data, duration: data.duration, resolution: data.resolution,
    aspectRatio: data.aspectRatio }, data.prompt, media, data.videoMode === 'frames', t);
  const { params } = plan.request;
  const changed = params.mode !== data.videoMode || params.seconds !== data.duration
    || params.resolution !== data.resolution || params.aspect_ratio !== data.aspectRatio;
  const action = retry ? t('node.imageNode.retry') : t('node.videoGen.regenerate');
  const label = generationLabel(t, action, plan.estimatedSale);
  const error = plan.error || (changed ? t('node.videoGen.missingSource') : null);
  return (
    <button
      type="button"
      className={`nodrag ${retry ? 'generation-retry' : 'absolute left-2 top-2'} z-20 flex items-center gap-1 rounded bg-black/60 px-2 py-1 text-xs text-white/90 hover:bg-black/80 disabled:opacity-60 ${plan.estimatedSale === null ? '' : CREDIT_BUTTON_CLASS}`}
      disabled={submitting || !!error}
      aria-label={label}
      title={error || label + ' · ' + t('node.videoGen.useCurrentReferences')}
      onClick={async event => {
        event.stopPropagation();
        setSubmitting(true);
        try {
          await generateVideo(source.id, plan.request, model, t);
        } catch (failure) {
          void showErrorDialog(failure instanceof Error ? failure.message : t('managed.error.unknown'), t('common.error'));
        } finally {
          setSubmitting(false);
        }
      }}
    >
      {plan.referenceCostWarning && <span>{t('node.videoGen.referenceWarning')}</span>}
      <GenerationPrice sale={plan.estimatedSale}>
        <RefreshCw className="h-3 w-3" />
        {action}
      </GenerationPrice>
    </button>
  );
}

export const VideoResultNode = memo(({ id, data, selected, width, height }: VideoResultNodeProps) => {
  const { t } = useTranslation();
  const { optionsStore } = useReactFlowStoreApi();
  const videoRef = useRef<HTMLVideoElement>(null);
  const updateNodeInternals = useUpdateNodeInternals();
  const setSelectedNode = useCanvasStore((state) => state.setSelectedNode);
  const updateNodeDataWithoutHistory = useCanvasStore(
    (state) => state.updateNodeDataWithoutHistory
  );
  const [now, setNow] = useState(() => Date.now());
  const [isCopySuccess, setIsCopySuccess] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  const isGenerating = typeof data.isGenerating === 'boolean' ? data.isGenerating : false;
  const generationError =
    typeof data.generationError === 'string'
      ? (data.generationError ?? '').trim()
      : '';
  const hasGenerationError = isGenerating === false && !data.videoUrl && generationError.length > 0;
  const generationRecoveryState =
    data.generationRecoveryState === 'retrying'
    || data.generationRecoveryState === 'attention_required'
    || data.generationRecoveryState === 'retry_requested'
      ? data.generationRecoveryState
      : null;
  const generationRetryError =
    typeof data.generationRetryError === 'string' ? data.generationRetryError.trim() : '';
  const requiresManualRequery =
    isGenerating && generationRecoveryState === 'attention_required';

  const handleCopyError = useCallback(async () => {
    if (!generationError) return;
    setIsCopySuccess(true);
    try {
      await navigator.clipboard.writeText(generationError);
    } catch (error) {
      logger.error('Failed to copy error to clipboard', error);
    }
    setTimeout(() => setIsCopySuccess(false), 1100);
  }, [generationError]);

  const handleCopyVideoUrl = useCallback(async () => {
    if (!data.videoUrl) return;
    setIsCopySuccess(true);
    try {
      await navigator.clipboard.writeText(data.videoUrl);
    } catch (error) {
      logger.error('Failed to copy video URL to clipboard', error);
    }
    setTimeout(() => setIsCopySuccess(false), 1100);
  }, [data.videoUrl]);

  const handleCopyPrompt = useCallback(async () => {
    if (!data.prompt) return;
    setIsCopySuccess(true);
    try {
      await navigator.clipboard.writeText(data.prompt);
    } catch (error) {
      logger.error('Failed to copy prompt to clipboard', error);
    }
    setTimeout(() => setIsCopySuccess(false), 1100);
  }, [data.prompt]);

  const generationStartedAt =
    typeof data.generationStartedAt === 'number' ? data.generationStartedAt : null;
  const generationDurationMs =
    typeof data.generationDurationMs === 'number' ? data.generationDurationMs : 120000;

  const resizeConstraints = resolveResizeMinConstraintsByAspect(data.aspectRatio || '16:9', {
    minWidth: VIDEO_RESULT_NODE_MIN_WIDTH,
    minHeight: VIDEO_RESULT_NODE_MIN_HEIGHT,
  });
  const resizeMinWidth = resizeConstraints.minWidth;
  const resizeMinHeight = resizeConstraints.minHeight;
  const fittedSize = resolveVideoResultNodeSize(data.aspectRatio || '16:9');
  const resolvedWidth = typeof width === 'number' && Number.isFinite(width) && width > 1
    ? Math.round(width)
    : fittedSize.width;
  const resolvedHeight = typeof height === 'number' && Number.isFinite(height) && height > 1
    ? Math.round(height)
    : fittedSize.height;
  useEffect(() => {
    updateNodeInternals(id);
  }, [id, updateNodeInternals, resolvedWidth, resolvedHeight]);

  useEffect(() => {
    if (!isDesktop() || !isGenerating) {
      return;
    }

    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 300);

    return () => {
      window.clearInterval(timer);
    };
  }, [isGenerating]);

  const simulatedProgress = useMemo(() => {
    if (!isGenerating) {
      return 0;
    }

    const startedAt = generationStartedAt ?? Date.now();
    const duration = Math.max(1000, generationDurationMs);
    const elapsed = Math.max(0, now - startedAt);

    return Math.min(elapsed / duration, 0.96);
  }, [generationDurationMs, generationStartedAt, isGenerating, now]);

  const waitedMinutes = useMemo(() => {
    if (!isGenerating || generationStartedAt === null) {
      return 0;
    }

    const elapsed = Math.max(0, now - generationStartedAt);
    return Math.floor(elapsed / 60000);
  }, [generationStartedAt, isGenerating, now]);

  const waitingResultText = useMemo(() => {
    if (generationRecoveryState === 'retrying' || generationRecoveryState === 'retry_requested') {
      return t('node.videoGen.recoveringResult');
    }
    if (!isGenerating || waitedMinutes < 2) {
      return t('node.videoGen.generating');
    }
    return t('node.videoGen.generating') + ` (${waitedMinutes}m)`;
  }, [generationRecoveryState, isGenerating, waitedMinutes, t]);

  // Check if there's any generation info to show
  const hasGenerationInfo = !!(data.prompt || data.model || data.seed !== undefined || data.resolution || data.duration);

  const detailsRef = useRef<HTMLDivElement>(null);
  const detailsOpen = (isDesktop() || selected) && showDetails && hasGenerationInfo && Boolean(data.videoUrl) && !isGenerating;
  useCanvasPanel(detailsRef, detailsOpen, { video: true });

  return (
    <div
      className={`
        media-result group relative overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-0 transition-colors duration-150
        ${hasGenerationError
          ? resolveNodeStatusSurfaceClass('danger', selected)
          : requiresManualRequery
            ? resolveNodeStatusSurfaceClass('warning', selected)
            : resolveNodeSurfaceStateClass(selected)}
      `}
      style={{ width: `${resolvedWidth}px`, height: `${resolvedHeight}px` }}
      aria-busy={isGenerating}
      onClick={() => setSelectedNode(id)}
    >
      {data.videoMode && !isGenerating && selected && (isDesktop() || !hasGenerationError) && <RegenerateVideo id={id} data={data} />}
      {/* Details toggle button - positioned at top right of video area */}
      {(isDesktop() || selected) && hasGenerationInfo && data.videoUrl && !isGenerating && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setShowDetails(!showDetails);
          }}
          className="nodrag absolute right-2 top-2 z-20 flex items-center gap-1 rounded bg-black/60 px-2 py-1 text-xs text-white/80 hover:bg-black/80"
        >
          {showDetails ? (
            <>
              <ChevronUp className="h-3 w-3" />
              <span>{t('common.hideDetails')}</span>
            </>
          ) : (
            <>
              <ChevronDown className="h-3 w-3" />
              <span>{t('common.details')}</span>
            </>
          )}
        </button>
      )}

      <div
        className={`group relative w-full overflow-hidden rounded-[var(--node-radius)] ${hasGenerationError ? 'bg-transparent' : 'bg-bg-dark'}`}
        style={{ height: '100%' }}
      >
        {data.videoUrl ? (
          <>
            <video
              ref={videoRef}
              src={resolveVideoDisplayUrl(data.videoUrl)}
              controls={isDesktop() || selected}
              className={`${selected ? 'nodrag' : 'pointer-events-none'} h-full w-full object-contain`}
              playsInline
            />
            {!isDesktop() && !selected && (
              <button
                type="button"
                className="video-play nodrag nopan"
                aria-label={t('studio.playVideo')}
                onKeyDown={event => event.stopPropagation()}
                onClick={event => {
                  event.stopPropagation();
                  optionsStore.getState().addSelectedNodes([id]);
                  void videoRef.current!.play().catch(error => {
                    logger.error('Failed to play video', error);
                    void showErrorDialog(t('studio.playbackFailed'), t('common.error'));
                  });
                }}
              >
                <Play className="ml-0.5 h-5 w-5 fill-current" aria-hidden="true" />
              </button>
            )}
          </>
        ) : hasGenerationError ? (
          <div className="generation-message flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-danger">
            <AlertTriangle className="h-7 w-7 opacity-90" />
            <span className="text-center text-xs font-medium leading-5 text-danger">
              {t('node.videoGen.generationFailed')}
            </span>
            <div className="relative max-h-[68px] w-full overflow-y-auto">
              <span className="block break-words text-center text-node-sm text-danger/90">
                {!isDesktop() && generationError === t('managed.error.upstream_failed') ? t('studio.upstreamFailed') : generationError}
              </span>
              <UiTooltip content={isCopySuccess ? t('common.copied') : t('common.copy')}>
                <button
                  type="button"
                  aria-label={isCopySuccess ? t('common.copied') : t('common.copy')}
                  onClick={handleCopyError}
                  className="nodrag absolute right-1 top-1 rounded bg-danger/15 p-1 opacity-0 transition-opacity hover:bg-danger/25 group-hover:opacity-100"
                >
                  {isCopySuccess ? (
                    <Check className="h-3 w-3 text-success" />
                  ) : (
                    <Copy className="h-3 w-3 text-danger" />
                  )}
                </button>
              </UiTooltip>
            </div>
            {!isDesktop() && data.videoMode && <RegenerateVideo id={id} data={data} retry />}
          </div>
        ) : requiresManualRequery ? (
          <div className="generation-message flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-warning">
            <AlertTriangle className="h-7 w-7 opacity-90" />
            <span className="text-center text-xs font-medium leading-5">
              {isDesktop() ? t('node.videoGen.requeryRequired') : t('studio.requery')}
            </span>
            {generationRetryError && (
              <span className="max-h-[44px] overflow-y-auto break-words text-center text-node-sm text-warning/80">
                {generationRetryError}
              </span>
            )}
            <UiButton
              type="button"
              size="sm"
              variant="muted"
              className="nodrag nowheel z-10 gap-1.5 border-warning/35 bg-warning/10 text-warning hover:bg-warning/20"
              onClick={(event) => {
                event.stopPropagation();
                updateNodeDataWithoutHistory(id, {
                  generationRecoveryState: 'retry_requested',
                  generationNextRetryAt: null,
                  generationRetryError: null,
                });
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t('node.videoGen.requeryTask')}
            </UiButton>
            {isDesktop() && <span className="text-center text-node-xs text-warning/70">
              {t('node.videoGen.requeryTaskHint')}
            </span>}
          </div>
        ) : !isDesktop() && isGenerating ? (
          <NodeProgressOverlay
            startedAt={generationStartedAt}
            label={generationRecoveryState ? t('studio.checking') : t('studio.generating')}
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-text-muted/85">
            <Video className="h-7 w-7 opacity-60" />
            <span className="px-4 text-center text-[12px] leading-6">
              {isGenerating ? waitingResultText : t('node.videoGen.noVideo')}
            </span>
          </div>
        )}

        {isDesktop() && isGenerating && !requiresManualRequery && (
          <NodeProgressOverlay progress={simulatedProgress} />
        )}

        </div>

      {detailsOpen && (
        <div
          ref={detailsRef}
          className="nodrag nowheel absolute left-0 top-full z-30 max-h-[300px] w-full overflow-y-auto border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] p-3 shadow-[var(--ui-shadow-panel)]"
          style={{ borderRadius: '0 0 var(--node-radius) var(--node-radius)' }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-medium text-text-muted/80">{t('node.videoGen.detailsParams')}</span>
            <UiTooltip content={t('common.close')}>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setShowDetails(false)}
                className="rounded p-1 text-text-muted hover:bg-[var(--ui-hover)] hover:text-text-dark"
              >
                <X className="h-3 w-3" />
              </button>
            </UiTooltip>
          </div>
          <div className="space-y-2 text-xs">
            {/* Model info */}
            {data.model && (
              <div className="flex items-center gap-2">
                <span className="text-text-muted/60">{t('node.videoGen.detailsModel')}:</span>
                <span className="font-mono text-text-dark">{data.generationModelName || data.model}</span>
              </div>
            )}

            {/* Params */}
            <div className="flex flex-wrap items-center gap-2">
              {data.resolution && (
                <span className="rounded bg-[var(--ui-hover)] px-1.5 py-0.5 font-mono text-text-dark">
                  {data.resolution}
                </span>
              )}
              {!!data.duration && (
                <span className="rounded bg-[var(--ui-hover)] px-1.5 py-0.5 font-mono text-text-dark">
                  {data.duration}s
                </span>
              )}
              {data.seed !== undefined && (
                <span className="rounded bg-[var(--ui-hover)] px-1.5 py-0.5 font-mono text-text-dark">
                  {t('node.videoGen.seed')}: {data.seed === -1 ? t('node.videoGen.detailsSeedRandom') : data.seed}
                </span>
              )}
              {data.hasAudio !== undefined && (
                <span className="rounded bg-[var(--ui-hover)] px-1.5 py-0.5 text-text-dark">
                  {data.hasAudio ? t('node.videoGen.detailsAudioOn') : t('node.videoGen.detailsAudioOff')}
                </span>
              )}
            </div>

            {/* Prompt */}
            {data.prompt && (
              <div className="mt-2">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-text-muted/60">{t('node.videoGen.detailsPrompt')}:</span>
                  <UiTooltip content={isCopySuccess ? t('common.copied') : t('common.copy')}>
                    <button
                      type="button"
                      aria-label={isCopySuccess ? t('common.copied') : t('common.copy')}
                      onClick={handleCopyPrompt}
                      className="rounded p-1 text-text-muted hover:bg-[var(--ui-hover)] hover:text-text-dark"
                    >
                      {isCopySuccess ? (
                        <Check className="h-3 w-3 text-green-400" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </UiTooltip>
                </div>
                <p className="whitespace-pre-wrap break-words leading-4 text-text-dark">
                  {data.prompt}
                </p>
              </div>
            )}

            {/* Video URL */}
            {data.videoUrl && (
              <div className="mt-2">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-text-muted/60">{t('node.videoGen.detailsVideoUrl')}:</span>
                  <div className="flex items-center gap-1">
                    <UiTooltip content={isCopySuccess ? t('common.copied') : t('common.copy')}>
                      <button
                        type="button"
                        aria-label={isCopySuccess ? t('common.copied') : t('common.copy')}
                        onClick={handleCopyVideoUrl}
                        className="rounded p-1 text-text-muted hover:bg-[var(--ui-hover)] hover:text-text-dark"
                      >
                        {isCopySuccess ? (
                          <Check className="h-3 w-3 text-green-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </UiTooltip>
                  </div>
                </div>
                <p className="truncate font-mono text-accent/80">{data.videoUrl}</p>
              </div>
            )}
          </div>
        </div>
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
        minWidth={resizeMinWidth}
        minHeight={resizeMinHeight}
        maxWidth={1600}
        maxHeight={1600}
      />
    </div>
  );
});

VideoResultNode.displayName = 'VideoResultNode';
