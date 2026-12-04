import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { UiButton, UiPanel, UiTooltip } from '@/components/ui';
import { Image as ImageIcon, Upload, X } from '@/components/ui/icons';
import { CANVAS_PICK_OPTIONS, VIEW_SLOTS, type CanvasPickOption, type ViewSlotKey, type ViewSlotsMap } from '../types';
import { LocateGlyph, MattingGlyph, OPTION_IDLE_CLASS, ViewAngleIcon } from './PrototypeControls';

interface Model3DViewStripProps {
  views: ViewSlotsMap;
  frontMissingError: boolean;
  disabled?: boolean;
  onRemoveAllBackgrounds: () => void;
  onRemoveSlotBackground: (slot: ViewSlotKey) => void;
  onLocateSource: (sourceNodeId: string) => void;
  onRemoveSlot: (slot: ViewSlotKey) => void;
  onSwapSlots: (from: ViewSlotKey, to: ViewSlotKey) => void;
  onPickFromCanvas: (slot: ViewSlotKey, option: CanvasPickOption) => void;
  onLocalUpload: (slot: ViewSlotKey) => void;
}

export function Model3DViewStrip({
  views, frontMissingError, disabled = false,
  onRemoveAllBackgrounds, onRemoveSlotBackground, onLocateSource,
  onRemoveSlot, onSwapSlots, onPickFromCanvas, onLocalUpload,
}: Model3DViewStripProps) {
  const [dragFrom, setDragFrom] = useState<ViewSlotKey | null>(null);
  const [dragOver, setDragOver] = useState<ViewSlotKey | null>(null);
  const [menu, setMenu] = useState<{ slot: ViewSlotKey; left: number; top: number; mode: 'root' | 'canvas' } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const hasNonTransparent = Object.values(views).some((v) => v && !v.transparent);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node | null)) setMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown, true); document.removeEventListener('keydown', onKey); };
  }, [menu]);

  const dropHandlers = (key: ViewSlotKey) => ({
    onDragOver: (e: React.DragEvent) => { if (dragFrom) { e.preventDefault(); setDragOver(key); } },
    onDragLeave: () => setDragOver((prev) => (prev === key ? null : prev)),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      if (dragFrom && dragFrom !== key) onSwapSlots(dragFrom, key);
      setDragFrom(null); setDragOver(null);
    },
  });

  return (
    <section className="min-w-0 shrink-0">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[10px] font-medium text-text-muted">视图</span>
        <UiButton
          type="button" variant="muted" size="sm" disabled={disabled || !hasNonTransparent}
          className="!h-5 !rounded-md !px-2 !text-[10px] gap-1"
          onClick={(e) => { e.stopPropagation(); onRemoveAllBackgrounds(); }}
        >
          <MattingGlyph className="h-3 w-3" />去除背景
        </UiButton>
      </div>

      <div className="flex items-center justify-between rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] p-2">
        {VIEW_SLOTS.map(({ key, label }) => {
          const item = views[key];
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
                  setMenu({ slot: key, left: Math.min(r.left, window.innerWidth - 196), top: r.bottom + 6, mode: 'root' });
                }}
                className={`relative flex h-14 w-14 shrink-0 flex-col items-center justify-center gap-1 rounded-md border transition-colors ${
                  isFrontError ? 'border-danger bg-danger/10 text-danger'
                    : isDropTarget ? 'border-accent bg-accent/10 text-text-dark'
                      : 'border-dashed border-[var(--ui-border-soft)] bg-surface-dark/45 text-text-muted hover:border-[var(--ui-border-strong)] hover:bg-[var(--ui-hover)] hover:text-text-dark'
                }`}
              >
                <ViewAngleIcon view={key} />
                <span className="text-[10px] leading-none">{label}</span>
              </button>
            );
          }

          return (
            <div
              key={key} data-slot={key} data-slot-state={item.transparent ? 'transparent' : 'opaque'}
              draggable={!disabled} onDragStart={(e) => { setDragFrom(key); e.dataTransfer.effectAllowed = 'move'; }}
              onDragEnd={() => { setDragFrom(null); setDragOver(null); }} {...dropHandlers(key)} onClick={(e) => e.stopPropagation()}
              className={`group/slot relative h-14 w-14 shrink-0 cursor-grab rounded-md border transition-colors active:cursor-grabbing ${
                isDropTarget ? 'border-accent ring-1 ring-accent' : 'border-[var(--ui-border-soft)] hover:border-[var(--ui-border-strong)]'
              }`}
            >
              <div className={`relative h-full w-full overflow-hidden rounded-[5px] ${item.transparent ? 'checkerboard-surface' : 'bg-bg-dark'}`}>
                <img src={item.src} alt={label} draggable={false} className={`h-full w-full ${item.transparent ? 'object-contain p-0.5' : 'object-cover'}`} />
                {!disabled && <div className="pointer-events-none absolute inset-0 bg-black/45 opacity-0 transition-opacity duration-150 group-hover/slot:opacity-100 group-focus-within/slot:opacity-100" />}
              </div>
              <span aria-hidden="true" className="pointer-events-none absolute inset-x-0.5 bottom-0.5 flex justify-center transition-opacity duration-150 group-hover/slot:opacity-0">
                <span className="rounded-[3px] bg-black/70 px-1 text-[9px] leading-[13px] text-white">{label}</span>
              </span>
              {!item.transparent && (
                <span className="absolute bottom-0.5 right-0.5 z-20 inline-flex">
                  <UiTooltip content="背景会被生成为模型的一部分" delay={120}>
                    <button
                      type="button"
                      data-bg-warning={key}
                      aria-label="背景会被生成为模型的一部分"
                      onClick={(e) => e.stopPropagation()}
                      className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full"
                    >
                      <span className="block h-2 w-2 rounded-full bg-warning ring-[1.5px] ring-[var(--surface)] shadow-sm" />
                    </button>
                  </UiTooltip>
                </span>
              )}
              {!disabled && (
                <div className="pointer-events-none absolute left-1/2 top-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 items-center gap-0.5 rounded-md border border-[var(--ui-border-strong)] bg-[var(--ui-surface-elevated)] p-0.5 opacity-0 shadow-[var(--ui-shadow-toolbar)] transition-opacity duration-150 group-hover/slot:pointer-events-auto group-hover/slot:opacity-100 group-focus-within/slot:pointer-events-auto group-focus-within/slot:opacity-100">
                  <UiTooltip content={item.transparent ? '背景已去除' : '去除背景'} delay={120}>
                    <button type="button" aria-label="去除背景" disabled={item.transparent} onClick={(e) => { e.stopPropagation(); onRemoveSlotBackground(key); }} className="inline-flex h-5 w-5 items-center justify-center rounded text-text-dark transition-colors hover:bg-[var(--ui-hover)] disabled:cursor-not-allowed disabled:opacity-35">
                      <MattingGlyph />
                    </button>
                  </UiTooltip>
                  <UiTooltip content="定位" delay={120}>
                    <button type="button" aria-label="定位" onClick={(e) => { e.stopPropagation(); onLocateSource(item.sourceNodeId); }} className="inline-flex h-5 w-5 items-center justify-center rounded text-text-dark transition-colors hover:bg-[var(--ui-hover)]">
                      <LocateGlyph />
                    </button>
                  </UiTooltip>
                  <UiTooltip content="移除" delay={120}>
                    <button type="button" aria-label="移除" onClick={(e) => { e.stopPropagation(); onRemoveSlot(key); }} className="inline-flex h-5 w-5 items-center justify-center rounded text-text-dark transition-colors hover:bg-danger/15 hover:text-danger">
                      <X className="h-3 w-3" />
                    </button>
                  </UiTooltip>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {menu && createPortal(
        <div ref={menuRef} className="fixed z-[110]" style={{ left: menu.left, top: menu.top, width: menu.mode === 'canvas' ? 188 : 148 }}>
          <UiPanel className="p-1">
            {menu.mode === 'root' ? (
              <div className="space-y-0.5">
                <button type="button" className={`flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs ${OPTION_IDLE_CLASS}`} onClick={(e) => { e.stopPropagation(); setMenu((p) => (p ? { ...p, mode: 'canvas' } : null)); }}>
                  <ImageIcon className="h-3.5 w-3.5 shrink-0" /><span>从画布选择</span>
                </button>
                <button type="button" className={`flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs ${OPTION_IDLE_CLASS}`} onClick={(e) => { e.stopPropagation(); onLocalUpload(menu.slot); setMenu(null); }}>
                  <Upload className="h-3.5 w-3.5 shrink-0" /><span>本地上传</span>
                </button>
              </div>
            ) : (
              <div className="space-y-0.5">
                <div className="px-2 py-1 text-[10px] font-medium text-text-muted">选择画布图片</div>
                {CANVAS_PICK_OPTIONS.map((opt) => (
                  <button key={opt.id} type="button" className={`flex h-9 w-full items-center gap-2 rounded-md px-1.5 text-left text-xs ${OPTION_IDLE_CLASS}`} onClick={(e) => { e.stopPropagation(); onPickFromCanvas(menu.slot, opt); setMenu(null); }}>
                    <span className={`h-6 w-6 shrink-0 overflow-hidden rounded border border-[var(--ui-border-soft)] ${opt.transparent ? 'checkerboard-surface' : 'bg-bg-dark'}`}>
                      <img src={opt.src} alt={opt.label} className="h-full w-full object-cover" />
                    </span>
                    <span className="truncate">{opt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </UiPanel>
        </div>,
        document.body,
      )}
    </section>
  );
}
