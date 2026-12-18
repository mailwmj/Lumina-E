import { recordRuntimeAction } from '@/lib/logger/runtimeEvents';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UiPanel, UiTooltip } from '@/components/ui';
import { Cube, Download, Eye, EyeOff, Loader2, RotateCcw, X } from '@/components/ui/icons';
import { UI_CONTENT_OVERLAY_INSET_CLASS } from '@/components/ui/motion';
import { autoSaveImageToProject } from '@/commands/image';
import {
  downloadModel3dFile,
  downloadModel3dPartsZip,
  listModel3dDownloadOptions,
  resolveModel3dDefaultFormat,
  resolveModel3dDownloadFileName,
  resolveModel3dPartFileName,
  resolveModel3dPartsZipFileName,
} from '@/features/canvas/application/model3dDownload';
import type { Model3dResultNodeData } from '@/features/canvas/domain/canvasNodes';
import { isCanvasTypingTarget } from '@/features/canvas/application/imageClipboard';
import { logger } from '@/lib/logger';
import { MODEL3D_OPTION_ACTIVE_CLASS, MODEL3D_OPTION_IDLE_CLASS } from './Model3DControls';
import { Model3DDownloadMenu } from './Model3DDownloadMenu';
import { useModel3dScene, type Model3dRenderMode } from './useModel3dScene';
import { useSettingsStore } from '@/stores/settingsStore';

export interface Model3DViewerModalProps {
  open: boolean;
  nodeId: string;
  data: Model3dResultNodeData;
  projectId?: string | null;
  onClose: () => void;
  onPreviewCaptured?: (previewImageUrl: string) => void;
}

const VIEWER_CONTROL_CLASS =
  'inline-flex h-9 items-center justify-center rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-3 text-xs text-text-dark shadow-[var(--ui-shadow-toolbar)]';

export function Model3DViewerModal({
  open, nodeId, data, projectId, onClose, onPreviewCaptured,
}: Model3DViewerModalProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const capturedRef = useRef(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const downloadPresetPaths = useSettingsStore((state) => state.downloadPresetPaths);
  const isSplit = data.resultKind === 'parts' || data.parts !== null;
  const downloadOptions = useMemo(() => listModel3dDownloadOptions(data), [data]);
  const defaultFormat = useMemo(() => resolveModel3dDefaultFormat(data), [data]);
  const partPaths = useMemo(
    () => (isSplit ? (data.parts ?? []).map((part) => part.path) : null),
    [data.parts, isSplit]
  );
  const modelFileName = isSplit
    ? resolveModel3dPartsZipFileName(nodeId)
    : resolveModel3dDownloadFileName(nodeId, defaultFormat ?? 'glb');

  const { status, partStats, selectedPart, hiddenParts, renderMode, resetView, focusPart, setPartHidden, setRenderMode, capturePreview } =
    useModel3dScene({
      containerRef,
      enabled: open,
      modelUrl: data.modelUrl,
      parts: isSplit ? data.parts : null,
    });

  useEffect(() => {
    if (open) recordRuntimeAction('model-open');
  }, [open]);

  const needsPreviewCapture = isSplit && !data.previewImageUrl;

  useEffect(() => {
    if (!open) {
      setDownloadOpen(false);
      capturedRef.current = false;
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isCanvasTypingTarget(event.target)) return;
      if (downloadOpen) {
        setDownloadOpen(false);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [downloadOpen, onClose, open]);

  useEffect(() => {
    if (!open || status !== 'ready' || !needsPreviewCapture || capturedRef.current) return;
    capturedRef.current = true;
    const previewDataUrl = capturePreview();
    if (!previewDataUrl || !projectId) return;
    void autoSaveImageToProject(previewDataUrl, projectId, undefined, '3D')
      .then((path) => { if (path) onPreviewCaptured?.(path); })
      .catch((error) => logger.warn('[Model3dViewer] preview capture persist failed', error));
  }, [capturePreview, needsPreviewCapture, onPreviewCaptured, open, projectId, status]);

  // Acceptance: one artifact and no preset directory saves straight away.
  const canDownloadDirectly = isSplit
    ? downloadPresetPaths.length === 0
    : downloadOptions.length <= 1 && downloadPresetPaths.length === 0;

  const handleMainDownload = useCallback(async () => {
    if (isSplit) {
      await downloadModel3dPartsZip({ nodeId, partPaths: partPaths ?? [] });
      return;
    }
    const option = downloadOptions[0];
    if (!option) return;
    await downloadModel3dFile({ nodeId, path: option.path, format: option.format });
  }, [downloadOptions, isSplit, nodeId, partPaths]);

  const handlePartDownload = useCallback(async (partIndex: number, path: string) => {
    await downloadModel3dFile({
      nodeId,
      path,
      format: 'glb',
      fileName: resolveModel3dPartFileName(nodeId, { index: partIndex, path }),
    });
  }, [nodeId]);

  if (!open) return null;

  const visibleParts = (data.parts?.length ?? 0) - hiddenParts.size;
  const renderModes: Array<{ id: Model3dRenderMode; label: string }> = [
    { id: 'textured', label: t('model3d.viewer.modeTextured') },
    { id: 'clay', label: t('model3d.viewer.modeClay') },
    { id: 'wireframe', label: t('model3d.viewer.modeWireframe') },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('model3d.viewer.title')}
      className={`fixed ${UI_CONTENT_OVERLAY_INSET_CLASS} z-[100] overflow-hidden bg-black/95`}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div className="absolute right-5 top-5 z-30" onClick={(event) => event.stopPropagation()}>
        <div className="relative">
          <button
            type="button"
            aria-label={t('model3d.viewer.download')}
            aria-expanded={downloadOpen}
            onClick={() => {
              if (canDownloadDirectly) {
                void handleMainDownload();
                return;
              }
              setDownloadOpen((previous) => !previous);
            }}
            className={`${VIEWER_CONTROL_CLASS} gap-1.5 transition-colors hover:bg-[var(--ui-surface-elevated)]`}
          >
            <Download className="h-3.5 w-3.5" /><span>{t('model3d.viewer.download')}</span>
          </button>
          {downloadOpen && (
            <Model3DDownloadMenu
              nodeId={nodeId}
              options={downloadOptions}
              defaultFormat={defaultFormat}
              partPaths={partPaths}
              className="absolute right-0 top-[calc(100%+8px)] z-40 shadow-[var(--ui-shadow-panel)]"
              onClose={() => setDownloadOpen(false)}
            />
          )}
        </div>
      </div>

      {isSplit && (
        <UiPanel
          role="region"
          aria-label={t('model3d.viewer.partsTitle')}
          className="absolute left-5 top-5 z-20 flex max-h-[calc(100%-40px)] w-[264px] flex-col overflow-hidden p-2"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="mb-1.5 flex items-center justify-between border-b border-[var(--ui-border-soft)] px-1.5 pb-1.5">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-dark">
              <Cube className="h-3.5 w-3.5 text-text-muted" />{t('model3d.viewer.partsTitle')}
            </span>
            <span className="font-mono text-[11px] tabular-nums text-text-muted">
              {visibleParts}/{data.parts?.length ?? 0}
            </span>
          </div>
          <div role="list" className="ui-scrollbar-y space-y-0.5 overflow-y-auto">
            {(data.parts ?? []).map((part) => {
              const stats = partStats.find((item) => item.index === part.index);
              const isSelected = selectedPart === part.index;
              const isHidden = hiddenParts.has(part.index);
              const label = t('model3d.viewer.partLabel', { index: part.index + 1 });
              return (
                <div
                  key={part.index}
                  role="listitem"
                  onClick={() => focusPart(part.index)}
                  className={`flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-md px-2 text-xs transition-colors ${
                    isSelected ? MODEL3D_OPTION_ACTIVE_CLASS : MODEL3D_OPTION_IDLE_CLASS
                  } ${isHidden ? 'opacity-45' : ''}`}
                >
                  <span className={`min-w-0 flex-1 truncate font-medium ${isHidden ? 'line-through' : ''}`}>{label}</span>
                  {stats && (
                    <span className="shrink-0 font-mono text-[10px] tabular-nums text-text-muted">
                      {t('model3d.result.faceCountMeta', { count: stats.triangles })}
                    </span>
                  )}
                  <UiTooltip content={isHidden ? t('model3d.viewer.showPart') : t('model3d.viewer.hidePart')} delay={120}>
                    <button
                      type="button"
                      aria-label={t(isHidden ? 'model3d.viewer.showPart' : 'model3d.viewer.hidePart', { index: part.index + 1 })}
                      onClick={(event) => { event.stopPropagation(); setPartHidden(part.index, !isHidden); }}
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-text-dark"
                    >
                      {isHidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </UiTooltip>
                  <UiTooltip content={t('model3d.viewer.downloadPart')} delay={120}>
                    <button
                      type="button"
                      aria-label={t('model3d.viewer.downloadPartLabel', { index: part.index + 1 })}
                      onClick={(event) => { event.stopPropagation(); void handlePartDownload(part.index, part.path); }}
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-text-dark"
                    >
                      <Download className="h-3.5 w-3.5" />
                    </button>
                  </UiTooltip>
                </div>
              );
            })}
          </div>
        </UiPanel>
      )}

      <div className="absolute inset-0 flex items-center justify-center p-8" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
        <div
          ref={containerRef}
          className="relative aspect-square w-[min(560px,72vh)] overflow-hidden rounded-[var(--node-radius)] border border-[var(--ui-border-soft)] bg-[#18181c] shadow-[var(--ui-shadow-panel)]"
          onClick={(event) => event.stopPropagation()}
        >
          {(status === 'loading' || status === 'idle') && (
            <div className="absolute inset-0 flex items-center justify-center text-xs text-white/70">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />{t('model3d.viewer.loading')}
            </div>
          )}
          {status === 'error' && (
            <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-xs text-danger">
              {t('model3d.viewer.loadFailed')}
            </div>
          )}
          <div className="pointer-events-none absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] px-2.5 py-1 text-xs font-medium text-text-dark shadow-sm">
            <Cube className="h-3.5 w-3.5 text-accent" /><span>{t('model3d.viewer.badge')}</span>
          </div>
          <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-2.5 py-0.5 text-[10px] text-text-muted shadow-sm">
            {t('model3d.viewer.hint')}
          </div>
        </div>
      </div>

      <div
        className="absolute bottom-7 left-1/2 z-20 flex -translate-x-1/2 items-center gap-3"
        onClick={(event) => event.stopPropagation()}
      >
        <div role="radiogroup" aria-label={t('model3d.viewer.materialMode')} className={`${VIEWER_CONTROL_CLASS} gap-1 px-1.5`}>
          {renderModes.map((mode) => (
            <button
              key={mode.id}
              type="button"
              role="radio"
              aria-checked={renderMode === mode.id}
              onClick={() => setRenderMode(mode.id)}
              className={`h-7 rounded-full px-2.5 text-xs font-medium transition-colors ${
                renderMode === mode.id ? MODEL3D_OPTION_ACTIVE_CLASS : MODEL3D_OPTION_IDLE_CLASS
              }`}
            >
              {mode.label}
            </button>
          ))}
        </div>
        <div className={`${VIEWER_CONTROL_CLASS} max-w-[240px]`}>
          <span className="truncate font-mono">{modelFileName}</span>
        </div>
        <UiTooltip content={t('model3d.viewer.resetView')} delay={160}>
          <button
            type="button"
            aria-label={t('model3d.viewer.resetView')}
            onClick={resetView}
            className={`${VIEWER_CONTROL_CLASS} w-9 px-0 hover:bg-[var(--ui-surface-elevated)]`}
          >
            <RotateCcw className="h-4 w-4" />
          </button>
        </UiTooltip>
        <UiTooltip content={t('model3d.viewer.close')} delay={160}>
          <button
            type="button"
            aria-label={t('model3d.viewer.close')}
            onClick={onClose}
            className={`${VIEWER_CONTROL_CLASS} w-9 px-0 hover:bg-[var(--ui-surface-elevated)]`}
          >
            <X className="h-4 w-4" />
          </button>
        </UiTooltip>
      </div>
    </div>
  );
}
