import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import { UiButton } from '@/components/ui';
import { AlertTriangle, Blocks, Cube, RefreshCw } from '@/components/ui/icons';
import {
  CANVAS_NODE_TYPES, MODEL3D_RESULT_NODE_DEFAULT_HEIGHT, MODEL3D_RESULT_NODE_DEFAULT_WIDTH,
  MODEL3D_RESULT_NODE_MIN_HEIGHT, MODEL3D_RESULT_NODE_MIN_WIDTH, type Model3dResultNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';
import { findModel3dGenerationSource, formatModel3dRunErrorMessage, retryModel3dResultNode } from '@/features/canvas/application/model3dGenerationRun';
import {
  canRetryModel3dSplitResult,
  findModel3dSplitProducerNodeId,
  formatModel3dSplitError,
  retryModel3dSplitResultNode,
} from '@/features/canvas/application/model3dSplitRun';
import { ImageGenerationFailureActions } from '@/features/canvas/ui/ImageGenerationFailureActions';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { NodeProgressOverlay } from '@/features/canvas/ui/NodeProgressOverlay';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import { resolveNodeStatusSurfaceClass, resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { canvasEventBus } from '@/features/canvas/application/canvasServices';
import { Model3DViewerModal } from '@/features/canvas/ui/Model3DViewerModal';
import {
  closeModel3dViewerSession,
  getModel3dViewerSession,
  openModel3dViewerSession,
  useModel3dViewerSession,
} from '@/features/canvas/application/model3dViewerSession';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';

type Model3DResultNodeProps = NodeProps & { id: string; data: Model3dResultNodeData; selected?: boolean };
const dim = (value: number | undefined, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) && value > 1 ? Math.round(value) : fallback;

export const Model3DResultNode = memo(({ id, data, selected, width, height }: Model3DResultNodeProps) => {
  const { t } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const setSelectedNode = useCanvasStore((s) => s.setSelectedNode);
  const updateNodeDataWithoutHistory = useCanvasStore((s) => s.updateNodeDataWithoutHistory);
  const sourceNodeId = useCanvasStore((s) => findModel3dGenerationSource(id, s.nodes, s.edges));
  const getCurrentProject = useProjectStore((s) => s.getCurrentProject);
  const [now, setNow] = useState(() => Date.now());
  const viewerSession = useModel3dViewerSession();
  const isViewerOpen = viewerSession?.nodeId === id;

  const resolvedWidth = dim(width, MODEL3D_RESULT_NODE_DEFAULT_WIDTH);
  const resolvedHeight = dim(height, MODEL3D_RESULT_NODE_DEFAULT_HEIGHT);
  const resolvedTitle = useMemo(() => resolveNodeDisplayName(CANVAS_NODE_TYPES.model3dResult, data), [data]);

  const isGenerating = data.isGenerating === true;
  const generationError = typeof data.generationError === 'string' ? data.generationError.trim() : '';
  const isFailed = !isGenerating && generationError.length > 0;
  const recoveryState = data.generationRecoveryState === 'retrying' || data.generationRecoveryState === 'attention_required' || data.generationRecoveryState === 'retry_requested'
    ? data.generationRecoveryState : null;
  const requiresManualRequery = isGenerating && recoveryState === 'attention_required';
  const isReady = !isGenerating && !isFailed;
  const isSplitResult = data.resultKind === 'parts' || data.parts !== null;
  const partCount = data.parts?.length ?? 0;
  const previewSrc = data.previewImageUrl ? resolveImageDisplayUrl(data.previewImageUrl) : null;

  useEffect(() => { updateNodeInternals(id); }, [id, resolvedHeight, resolvedWidth, updateNodeInternals]);
  // Single entry point for the toolbar event and double click: one session token.
  const openViewer = useCallback(() => {
    openModel3dViewerSession(id, getCurrentProject()?.id ?? null);
  }, [getCurrentProject, id]);

  useEffect(() => canvasEventBus.subscribe('model3d-viewer/open', ({ nodeId }) => {
    if (nodeId === id) openViewer();
  }), [id, openViewer]);

  // Unmount or a project switch ends the session so a remounted node does not reopen it.
  useEffect(() => () => closeModel3dViewerSession(id), [id]);
  useEffect(() => useProjectStore.subscribe((state, previous) => {
    if (state.currentProjectId !== previous.currentProjectId) closeModel3dViewerSession(id);
  }), [id]);

  const handlePreviewCaptured = useCallback((previewImageUrl: string) => {
    const current = getModel3dViewerSession();
    // Bound to the session this modal instance was rendered for; stale captures are dropped.
    if (!viewerSession || viewerSession.nodeId !== id) return;
    if (!current || current.seq !== viewerSession.seq) return;
    if (!viewerSession.projectId || getCurrentProject()?.id !== viewerSession.projectId) return;
    updateNodeDataWithoutHistory(id, { previewImageUrl });
  }, [getCurrentProject, id, updateNodeDataWithoutHistory, viewerSession]);
  useEffect(() => {
    if (!isGenerating) return;
    const timer = window.setInterval(() => setNow(Date.now()), 300);
    return () => window.clearInterval(timer);
  }, [isGenerating]);

  const simulatedProgress = useMemo(() => {
    if (!isGenerating) return 0;
    const startedAt = typeof data.generationStartedAt === 'number' ? data.generationStartedAt : now;
    const duration = Math.max(1000, typeof data.generationDurationMs === 'number' ? data.generationDurationMs : 120_000);
    return Math.min(Math.max(0, now - startedAt) / duration, 0.96);
  }, [data.generationDurationMs, data.generationStartedAt, isGenerating, now]);

  const waitingLabel = recoveryState === 'retrying' || recoveryState === 'retry_requested'
    ? t('node.imageNode.recoveringResult')
    : (isSplitResult ? t('model3d.result.generatingParts') : t('model3d.result.generatingModel'));

  const metadataText = useMemo(() => {
    if (!isReady) return null;
    const parts = isSplitResult && data.parts
      ? [t('model3d.result.partCount', { count: data.parts.length })]
      : [
          ...(data.requestedModelFormat ? [data.requestedModelFormat.toUpperCase()] : []),
          ...(typeof data.faceCount === 'number' && Number.isFinite(data.faceCount) ? [t('model3d.result.faceCountMeta', { count: data.faceCount })] : []),
        ];
    return parts.length > 0 ? parts.join(' · ') : null;
  }, [data.faceCount, data.parts, data.requestedModelFormat, isReady, isSplitResult, t]);

  const splitProducerNodeId = useCanvasStore((state) => findModel3dSplitProducerNodeId(id, state.nodes, state.edges));
  const canRetrySplitResult = isSplitResult
    && splitProducerNodeId !== null
    && canRetryModel3dSplitResult(data);
  const canRetry = canRetrySplitResult || (data.resultKind === 'model' && data.generationErrorRetryable === true);
  const handleRetry = useCallback(async () => {
    try {
      if (isSplitResult) await retryModel3dSplitResultNode(id, { t });
      else await retryModel3dResultNode(id, { t });
    } catch (error) {
      throw new Error(isSplitResult ? formatModel3dSplitError(t, error) : formatModel3dRunErrorMessage(t, error));
    }
  }, [id, isSplitResult, t]);

  const badges = (
    <>
      <span className="pointer-events-none absolute left-2 top-2 inline-flex items-center gap-1 rounded-md border border-white/15 bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white/90 backdrop-blur-sm">
        <Cube className="h-3 w-3" />{t('model3d.result.badge')}
      </span>
      {isSplitResult && (
        <span className="pointer-events-none absolute right-2 top-2 inline-flex items-center gap-1 rounded-md border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-2 py-0.5 text-[11px] font-medium text-text-dark shadow-sm">
          <Blocks className="h-3 w-3 text-text-muted" />{t('model3d.result.partCount', { count: partCount })}
        </span>
      )}
    </>
  );

  return (
    <div
      style={{ width: resolvedWidth, height: resolvedHeight }} aria-busy={isGenerating}
      onClick={() => setSelectedNode(id)}
      onDoubleClick={(event) => { event.stopPropagation(); if (isReady) openViewer(); }}
      className={`group relative overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/85 p-0 transition-colors duration-150 ${
        isFailed ? resolveNodeStatusSurfaceClass('danger', selected)
          : requiresManualRequery ? resolveNodeStatusSurfaceClass('warning', selected)
            : resolveNodeSurfaceStateClass(selected)
      }`}
    >
      <div className={`relative h-full w-full overflow-hidden rounded-[var(--node-radius)] ${isFailed ? 'bg-transparent' : 'bg-bg-dark'}`}>
        {isReady && previewSrc ? (
          <>
            <img src={previewSrc} alt={resolvedTitle} draggable={false} className="h-full w-full object-cover" />
            {badges}
          </>
        ) : isReady ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-text-muted/90">
            {badges}
            {isSplitResult ? <Blocks className="h-7 w-7 opacity-65" /> : <Cube className="h-7 w-7 opacity-65" />}
            <span className="px-4 text-center text-[12px] leading-5">
              {isSplitResult ? t('model3d.result.partsReadyNoPreview', { count: partCount }) : t('model3d.result.readyNoPreview')}
            </span>
          </div>
        ) : isFailed ? (
          <div className="flex h-full w-full flex-col justify-between p-2.5">
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-danger">
              <AlertTriangle className="h-6 w-6 opacity-90" />
              <span className="text-center text-xs font-medium leading-5 text-danger">{t('model3d.result.failed')}</span>
              <ImageGenerationFailureActions
                id={id} data={data} canRetry={canRetry}
                retryDisabled={isSplitResult ? splitProducerNodeId === null : !sourceNodeId}
                retryTooltip={(isSplitResult ? splitProducerNodeId === null : !sourceNodeId)
                  ? t('model3d.error.retrySourceMissing')
                  : t('node.imageNode.retry')}
                onRetry={handleRetry}
              />
            </div>
            <NodeInlineError message={generationError} />
          </div>
        ) : requiresManualRequery ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-warning">
            <AlertTriangle className="h-6 w-6 opacity-90" />
            <span className="text-center text-xs font-medium leading-5">{t('node.imageNode.requeryRequired')}</span>
            {typeof data.generationRetryError === 'string' && data.generationRetryError.trim() && (
              <span className="max-h-[44px] overflow-y-auto break-words text-center text-node-sm text-warning/80">{data.generationRetryError}</span>
            )}
            <UiButton
              type="button" size="sm" variant="muted"
              className="nodrag nowheel z-10 gap-1.5 border-warning/35 bg-warning/10 text-warning hover:bg-warning/20"
              onClick={(e) => {
                e.stopPropagation();
                updateNodeDataWithoutHistory(id, { generationRecoveryState: 'retry_requested', generationNextRetryAt: null, generationRetryError: null });
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />{t('node.imageNode.requeryTask')}
            </UiButton>
          </div>
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-text-muted/85">
            {isSplitResult ? <Blocks className="h-7 w-7 opacity-60" /> : <Cube className="h-7 w-7 opacity-60" />}
            <span className="px-4 text-center text-[12px] leading-5">{waitingLabel}</span>
            <span className="font-mono text-[11px] tabular-nums text-text-muted">{Math.round(simulatedProgress * 100)}%</span>
          </div>
        )}
        {isGenerating && !requiresManualRequery && <NodeProgressOverlay progress={simulatedProgress} />}
      </div>

      {selected && isReady && metadataText && (
        <div className="pointer-events-none absolute left-0 top-[calc(100%+10px)] z-10 flex w-full justify-center px-2">
          <div className="flex min-w-0 max-w-full items-center gap-2 rounded-md border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] px-2 py-1 font-mono text-[11px] text-text-dark shadow-[var(--ui-shadow-tooltip)]">
            <span className="truncate">{metadataText}</span>
          </div>
        </div>
      )}

      <Handle type="target" id="target" position={Position.Left} />
      {!isSplitResult && <Handle type="source" id="source" position={Position.Right} />}
      <NodeResizeHandle minWidth={MODEL3D_RESULT_NODE_MIN_WIDTH} minHeight={MODEL3D_RESULT_NODE_MIN_HEIGHT} maxWidth={1200} maxHeight={1200} />

      {isViewerOpen && typeof document !== 'undefined' && createPortal(
        <Model3DViewerModal
          open={isViewerOpen}
          nodeId={id}
          data={data}
          projectId={viewerSession?.projectId ?? null}
          onClose={() => closeModel3dViewerSession(id)}
          onPreviewCaptured={handlePreviewCaptured}
        />,
        document.body
      )}
    </div>
  );
});

Model3DResultNode.displayName = 'Model3DResultNode';
