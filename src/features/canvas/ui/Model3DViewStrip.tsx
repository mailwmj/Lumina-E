import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { UiButton, UiPanel, UiTooltip } from '@/components/ui';
import { AlertTriangle, CenterFocus, Eraser, Image as ImageIcon, Loader2, Upload, X } from '@/components/ui/icons';
import type { View3d } from '@/features/canvas/domain/canvasNodes';
import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';
import { MODEL3D_VIEW_ORDER, type CanvasImagePickerCandidate, type Model3dViewBindingsMap } from '@/features/canvas/application/model3dViewBinding';
import { MODEL3D_OPTION_IDLE_CLASS, Model3DViewAngleIcon } from './Model3DControls';

/** Transparent view thumbnails are decoded down to this edge so 4K RGBA images stay cheap. */
const ALPHA_THUMBNAIL_MAX_EDGE = 112;

let alphaDecodeChain: Promise<unknown> = Promise.resolve();

/** One decode at a time: several 4K RGBA bitmaps at once would blow the canvas memory budget. */
function enqueueAlphaDecode<T>(task: () => Promise<T>): Promise<T> {
  const next = alphaDecodeChain.then(task, task);
  alphaDecodeChain = next.catch(() => undefined);
  return next;
}

/** Small PNG (alpha preserved) for the checkerboard preview; `null` falls back to the preview image. */
async function createAlphaThumbnailUrl(source: string): Promise<string | null> {
  if (typeof fetch !== 'function' || typeof createImageBitmap !== 'function') return null;
  const response = await fetch(resolveImageDisplayUrl(source));
  if (!response.ok) return null;
  const blob = await response.blob();
  const bitmap = await enqueueAlphaDecode(() => createImageBitmap(blob, {
    resizeWidth: ALPHA_THUMBNAIL_MAX_EDGE,
    resizeQuality: 'medium',
  }));
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, bitmap.width);
    canvas.height = Math.max(1, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    return pngBlob ? URL.createObjectURL(pngBlob) : null;
  } finally {
    bitmap.close?.();
  }
}

const VIEW_LABEL_KEYS: Record<View3d, string> = {
  front: 'model3d.view.front', back: 'model3d.view.back', left: 'model3d.view.left', right: 'model3d.view.right',
  left_front: 'model3d.view.left_front', right_front: 'model3d.view.right_front', top: 'model3d.view.top', bottom: 'model3d.view.bottom',
};

export interface Model3DViewStripProps {
  bindings: Model3dViewBindingsMap;
  frontMissingError: boolean;
  /** Views whose image is smaller than the upstream minimum edge length. */
  invalidViews?: readonly View3d[];
  canvasImageCandidates: readonly CanvasImagePickerCandidate[];
  slotTransparency?: Partial<Record<View3d, boolean>>;
  /** Views whose source node supports in-place background removal; omits entry/warning for others. */
  mattableViews?: ReadonlySet<View3d>;
  mattingNotice?: string | null;
  disabled?: boolean;
  isRemovingBackground?: boolean;
  onRemoveAllBackgrounds?: () => void;
  onRemoveSlotBackground?: (slot: View3d) => void;
  onLocateSource: (sourceNodeId: string) => void;
  onRemoveSlot: (slot: View3d) => void;
  onSwapSlots: (from: View3d, to: View3d) => void;
  onPickFromCanvas: (slot: View3d, sourceNodeId: string) => void;
  onLocalUpload: (slot: View3d) => void;
}

export function Model3DViewStrip({
  bindings, frontMissingError, invalidViews, canvasImageCandidates, slotTransparency, mattableViews,
  mattingNotice, disabled = false,
  isRemovingBackground = false,
  onRemoveAllBackgrounds, onRemoveSlotBackground, onLocateSource, onRemoveSlot, onSwapSlots,
  onPickFromCanvas, onLocalUpload,
}: Model3DViewStripProps) {
  const { t } = useTranslation();
  const [dragFrom, setDragFrom] = useState<View3d | null>(null);
  const [dragOver, setDragOver] = useState<View3d | null>(null);
  const [menu, setMenu] = useState<{ slot: View3d; left: number; top: number; mode: 'root' | 'canvas' } | null>(null);
  const [alphaThumbnails, setAlphaThumbnails] = useState<Record<string, string>>({});
  const alphaThumbnailUrlsRef = useRef(new Map<string, string>());
  const menuRef = useRef<HTMLDivElement>(null);

  const invalidViewSet = new Set<View3d>(invalidViews ?? []);
  // Unknown transparency (unreadable alpha) and non-mattable sources are neither flagged nor blocking.
  const hasNonTransparent = Boolean(
    onRemoveAllBackgrounds && MODEL3D_VIEW_ORDER.some((v) =>
      Boolean(bindings[v]) && (!mattableViews || mattableViews.has(v)) && slotTransparency?.[v] === false
    )
  );

  const transparentSources = useMemo(
    () => MODEL3D_VIEW_ORDER.flatMap((view) => {
      const item = bindings[view];
      if (!item || slotTransparency?.[view] !== true) return [];
      const source = item.imageUrl ?? item.referenceImageUrl ?? '';
      return source ? [source] : [];
    }),
    [bindings, slotTransparency]
  );

  useEffect(() => {
    let cancelled = false;
    const wanted = new Set(transparentSources);
    for (const [source, url] of alphaThumbnailUrlsRef.current) {
      if (wanted.has(source)) continue;
      URL.revokeObjectURL(url);
      alphaThumbnailUrlsRef.current.delete(source);
      setAlphaThumbnails(Object.fromEntries(alphaThumbnailUrlsRef.current));
    }
    for (const source of wanted) {
      if (alphaThumbnailUrlsRef.current.has(source)) continue;
      void createAlphaThumbnailUrl(source).then((url) => {
        if (!url) return;
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        alphaThumbnailUrlsRef.current.set(source, url);
        setAlphaThumbnails(Object.fromEntries(alphaThumbnailUrlsRef.current));
      }).catch(() => undefined);
    }
    return () => { cancelled = true; };
  }, [transparentSources]);

  useEffect(() => () => {
    for (const url of alphaThumbnailUrlsRef.current.values()) URL.revokeObjectURL(url);
    alphaThumbnailUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node | null)) setMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown, true); document.removeEventListener('keydown', onKey); };
  }, [menu]);

  const dropHandlers = (key: View3d) => ({
    onDragOver: (e: DragEvent) => { if (dragFrom) { e.preventDefault(); setDragOver(key); } },
    onDragLeave: () => setDragOver((prev) => (prev === key ? null : prev)),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      if (dragFrom && dragFrom !== key) onSwapSlots(dragFrom, key);
      setDragFrom(null); setDragOver(null);
    },
  });

  return (
    <section className="min-w-0 shrink-0">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[10px] font-medium text-text-muted">{t('model3d.views.title')}</span>
        {onRemoveAllBackgrounds && (
          <UiButton
            type="button" variant="muted" size="sm" disabled={disabled || isRemovingBackground || !hasNonTransparent}
            className="nodrag nowheel !h-5 !rounded-md !px-2 !text-[10px] gap-1"
            onClick={(e) => { e.stopPropagation(); onRemoveAllBackgrounds(); }}
          >
            {isRemovingBackground ? <Loader2 className="h-3 w-3 animate-spin" /> : <Eraser className="h-3 w-3" />}
            {t(isRemovingBackground ? 'nodeToolbar.removeBackgroundRunning' : 'model3d.views.removeBackground')}
          </UiButton>
        )}
      </div>

      <div className="flex items-center justify-between rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] p-2">
        {MODEL3D_VIEW_ORDER.map((key) => {
          const item = bindings[key];
          const label = t(VIEW_LABEL_KEYS[key]);
          const isFrontError = key === 'front' && !item && frontMissingError;
          const isDropTarget = dragFrom !== null && dragOver === key && dragFrom !== key;

          if (!item) {
            return (
              <button
                key={key} type="button" disabled={disabled} data-slot={key} data-slot-state={isFrontError ? 'error' : 'empty'}
                {...dropHandlers(key)}
                onClick={(e) => {
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect();
                  const maxLeft = typeof window !== 'undefined' ? window.innerWidth - 260 : r.left;
                  setMenu({ slot: key, left: Math.max(8, Math.min(r.left, maxLeft)), top: r.bottom + 6, mode: 'root' });
                }}
                className={`nodrag nowheel relative flex h-14 w-14 shrink-0 flex-col items-center justify-center gap-1 rounded-md border transition-colors ${
                  isFrontError ? 'border-danger bg-danger/10 text-danger'
                    : isDropTarget ? 'border-accent bg-accent/10 text-text-dark'
                      : 'border-dashed border-[var(--ui-border-soft)] bg-surface-dark/45 text-text-muted hover:border-[var(--ui-border-strong)] hover:bg-[var(--ui-hover)] hover:text-text-dark'
                }`}
              >
                <Model3DViewAngleIcon view={key} />
                <span className="text-[10px] leading-none">{label}</span>
              </button>
            );
          }

          const isTooSmall = invalidViewSet.has(key);
          const isSlotMattable = !mattableViews || mattableViews.has(key);
          const isTransparent = slotTransparency?.[key] === true;
          const isOpaque = isSlotMattable && slotTransparency?.[key] === false;
          // Thumbnails are usually opaque JPEGs, which would hide the checkerboard: transparent
          // views render a small alpha-preserving PNG instead (preview until it is decoded).
          const previewSource = item.previewImageUrl ?? item.imageUrl;
          const displaySource = isTransparent
            ? alphaThumbnails[item.imageUrl ?? item.referenceImageUrl ?? ''] ?? previewSource
            : previewSource;

          return (
            <div
              key={key} data-slot={key} data-slot-state={isTransparent ? 'transparent' : isOpaque ? 'opaque' : 'filled'}
              aria-invalid={isTooSmall ? true : undefined}
              draggable={!disabled}
              onDragStart={(e) => { setDragFrom(key); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', key); }}
              onDragEnd={() => { setDragFrom(null); setDragOver(null); }}
              {...dropHandlers(key)} onClick={(e) => e.stopPropagation()}
              className={`nodrag nowheel group/slot relative h-14 w-14 shrink-0 cursor-grab rounded-md border transition-colors active:cursor-grabbing ${
                isTooSmall ? 'border-danger bg-danger/10'
                  : isDropTarget ? 'border-accent ring-1 ring-accent' : 'border-[var(--ui-border-soft)] hover:border-[var(--ui-border-strong)]'
              }`}
            >
              <div className={`relative h-full w-full overflow-hidden rounded-[5px] ${isTransparent ? 'checkerboard-surface' : 'bg-bg-dark'}`}>
                {displaySource ? (
                  <img src={displaySource.startsWith('blob:') ? displaySource : resolveImageDisplayUrl(displaySource)} alt={label} draggable={false} className={`h-full w-full ${isTransparent ? 'object-contain p-0.5' : 'object-cover'}`} />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-danger"><AlertTriangle className="h-4 w-4" /></div>
                )}
                {!disabled && <div className="pointer-events-none absolute inset-0 bg-black/45 opacity-0 transition-opacity duration-150 group-hover/slot:opacity-100 group-focus-within/slot:opacity-100" />}
              </div>

              <span aria-hidden="true" className="pointer-events-none absolute inset-x-0.5 bottom-0.5 flex justify-center transition-opacity duration-150 group-hover/slot:opacity-0">
                <span className="rounded-[3px] bg-black/70 px-1 text-[9px] leading-[13px] text-white">{label}</span>
              </span>

              {isTooSmall && (
                <UiTooltip content={t('model3d.views.tooSmall')} delay={120}>
                  <span className="absolute left-0.5 top-0.5 z-20 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-danger text-white">
                    <AlertTriangle className="h-2.5 w-2.5" />
                  </span>
                </UiTooltip>
              )}

              {isOpaque && (
                <span className="absolute bottom-0.5 right-0.5 z-20 inline-flex">
                  <UiTooltip content={t('model3d.views.opaqueWarning')} delay={120}>
                    <button type="button" data-bg-warning={key} aria-label={t('model3d.views.opaqueWarning')} onClick={(e) => e.stopPropagation()} className="nodrag nowheel inline-flex h-3.5 w-3.5 items-center justify-center rounded-full">
                      <span className="block h-2 w-2 rounded-full bg-warning ring-[1.5px] ring-[var(--surface)] shadow-sm" />
                    </button>
                  </UiTooltip>
                </span>
              )}

              {!disabled && (
                <div className="pointer-events-none absolute left-1/2 top-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 items-center gap-0.5 rounded-md border border-[var(--ui-border-strong)] bg-[var(--ui-surface-elevated)] p-0.5 opacity-0 shadow-[var(--ui-shadow-toolbar)] transition-opacity duration-150 group-hover/slot:pointer-events-auto group-hover/slot:opacity-100 group-focus-within/slot:pointer-events-auto group-focus-within/slot:opacity-100">
                  {onRemoveSlotBackground && isSlotMattable && (
                    <UiTooltip content={isTransparent ? t('model3d.views.backgroundRemoved') : t('model3d.views.removeBackground')} delay={120}>
                      <button type="button" aria-label={t('model3d.views.removeBackground')} disabled={isTransparent || isRemovingBackground} onClick={(e) => { e.stopPropagation(); onRemoveSlotBackground(key); }} className="nodrag nowheel inline-flex h-5 w-5 items-center justify-center rounded text-text-dark transition-colors hover:bg-[var(--ui-hover)] disabled:cursor-not-allowed disabled:opacity-35">
                        <Eraser className="h-3 w-3" />
                      </button>
                    </UiTooltip>
                  )}
                  <UiTooltip content={t('model3d.views.locate')} delay={120}>
                    <button type="button" aria-label={t('model3d.views.locate')} onClick={(e) => { e.stopPropagation(); onLocateSource(item.sourceNodeId); }} className="nodrag nowheel inline-flex h-5 w-5 items-center justify-center rounded text-text-dark transition-colors hover:bg-[var(--ui-hover)]">
                      <CenterFocus className="h-3 w-3" />
                    </button>
                  </UiTooltip>
                  <UiTooltip content={t('model3d.views.remove')} delay={120}>
                    <button type="button" aria-label={t('model3d.views.remove')} onClick={(e) => { e.stopPropagation(); onRemoveSlot(key); }} className="nodrag nowheel inline-flex h-5 w-5 items-center justify-center rounded text-text-dark transition-colors hover:bg-danger/15 hover:text-danger">
                      <X className="h-3 w-3" />
                    </button>
                  </UiTooltip>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {mattingNotice && (
        <p role="status" className="mt-1 px-0.5 text-[10px] leading-4 text-text-muted">
          {mattingNotice}
        </p>
      )}

      {menu && typeof document !== 'undefined' && createPortal(
        <div ref={menuRef} className="nodrag nowheel fixed z-[110]" style={{ left: menu.left, top: menu.top, width: menu.mode === 'canvas' ? 248 : 152 }}>
          <UiPanel className="p-1.5">
            {menu.mode === 'root' ? (
              <div className="space-y-0.5">
                <button type="button" className={`nodrag nowheel flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs ${MODEL3D_OPTION_IDLE_CLASS}`} onClick={(e) => { e.stopPropagation(); setMenu((p) => (p ? { ...p, mode: 'canvas' } : null)); }}>
                  <ImageIcon className="h-3.5 w-3.5 shrink-0" /><span>{t('model3d.views.pickFromCanvas')}</span>
                </button>
                <button type="button" className={`nodrag nowheel flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs ${MODEL3D_OPTION_IDLE_CLASS}`} onClick={(e) => { e.stopPropagation(); const slot = menu.slot; setMenu(null); onLocalUpload(slot); }}>
                  <Upload className="h-3.5 w-3.5 shrink-0" /><span>{t('model3d.views.localUpload')}</span>
                </button>
              </div>
            ) : (
              <div>
                <div className="px-1.5 pb-1.5 pt-0.5 text-[10px] font-medium text-text-muted">{t('model3d.views.pickCanvasTitle')}</div>
                {canvasImageCandidates.length > 0 ? (
                  <div className="ui-scrollbar-y grid max-h-56 grid-cols-3 gap-1.5 overflow-y-auto p-0.5">
                    {canvasImageCandidates.map((c) => (
                      <button key={c.nodeId} type="button" title={c.displayName} className={`nodrag nowheel group flex flex-col items-center gap-1 rounded-md p-1 text-left transition-colors ${MODEL3D_OPTION_IDLE_CLASS}`} onClick={(e) => { e.stopPropagation(); const slot = menu.slot; setMenu(null); onPickFromCanvas(slot, c.nodeId); }}>
                        <span className="aspect-square w-full overflow-hidden rounded border border-[var(--ui-border-soft)] bg-bg-dark">
                          <img src={resolveImageDisplayUrl(c.thumbnailUrl)} alt={c.displayName} draggable={false} className="h-full w-full object-cover" />
                        </span>
                        <span className="w-full truncate text-center text-[10px] leading-tight">{c.displayName}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="px-2 py-4 text-center text-xs text-text-muted">{t('model3d.views.noCanvasImages')}</div>
                )}
              </div>
            )}
          </UiPanel>
        </div>,
        document.body
      )}
    </section>
  );
}
