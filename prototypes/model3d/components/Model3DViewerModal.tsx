import { useEffect, useState } from 'react';
import { UiPanel, UiTooltip } from '@/components/ui';
import { Eye, EyeOff, RotateCcw, X } from '@/components/ui/icons';
import { UI_CONTENT_OVERLAY_INSET_CLASS } from '@/components/ui/motion';
import { ASSETS, SPLIT_PARTS } from '../types';
import { CubeGlyph, OPTION_ACTIVE_CLASS, OPTION_IDLE_CLASS, SplitGlyph } from './PrototypeControls';

type ViewerRenderMode = 'textured' | 'clay' | 'wireframe';
const VIEWER_CTRL =
  'inline-flex h-9 items-center justify-center rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-3 text-xs text-text-dark shadow-[var(--ui-shadow-toolbar)]';

export function Model3DViewerModal({ open, title, previewSrc, onClose }: {
  open: boolean; title: string; previewSrc: string; onClose: () => void;
}) {
  const [renderMode, setRenderMode] = useState<ViewerRenderMode>('textured');
  const [selectedPartId, setSelectedPartId] = useState<string | null>(SPLIT_PARTS[0].id);
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());
  const [zoomPct, setZoomPct] = useState(100);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const visibleCount = SPLIT_PARTS.length - hiddenIds.size;
  const selectedPart = SPLIT_PARTS.find((p) => p.id === selectedPartId) ?? null;
  const stageSrc = renderMode === 'textured' ? previewSrc : ASSETS.resultClay;
  const togglePart = (id: string) => setHiddenIds((prev) => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next; });

  return (
    <div role="dialog" aria-modal="true" aria-label="3D 模型查看器" className={`fixed ${UI_CONTENT_OVERLAY_INSET_CLASS} z-[100] overflow-hidden bg-black/95`} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <UiPanel className="absolute left-5 top-5 z-20 flex w-[236px] flex-col overflow-hidden p-2" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1.5 flex items-center justify-between border-b border-[var(--ui-border-soft)] px-1.5 pb-1.5">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-dark"><SplitGlyph className="h-3.5 w-3.5 text-text-muted" />部件列表</span>
          <span className="font-mono text-[11px] tabular-nums text-text-muted">{visibleCount}/{SPLIT_PARTS.length}</span>
        </div>
        <div className="space-y-0.5">
          {SPLIT_PARTS.map((part) => {
            const isSelected = selectedPartId === part.id;
            const isHidden = hiddenIds.has(part.id);
            return (
              <div key={part.id} onClick={() => setSelectedPartId(part.id)} className={`flex h-8 cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-xs transition-colors ${isSelected ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS} ${isHidden ? 'opacity-45' : ''}`}>
                <span className={`min-w-0 flex-1 truncate font-medium ${isHidden ? 'line-through' : ''}`}>{part.name}</span>
                <span className="shrink-0 font-mono text-[10px] tabular-nums text-text-muted">{part.faces}</span>
                <UiTooltip content={isHidden ? '显示部件' : '隐藏部件'} delay={120}>
                  <button type="button" aria-label={isHidden ? `显示 ${part.name}` : `隐藏 ${part.name}`} onClick={(e) => { e.stopPropagation(); togglePart(part.id); }} className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-text-dark">
                    {isHidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </UiTooltip>
              </div>
            );
          })}
        </div>
      </UiPanel>

      <div className="absolute inset-0 flex items-center justify-center p-8" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        <div className="relative aspect-square w-[min(560px,72vh)] overflow-hidden rounded-[var(--node-radius)] border border-[var(--ui-border-soft)] bg-[#18181c] shadow-[var(--ui-shadow-panel)] transition-transform duration-150" style={{ transform: `scale(${zoomPct / 100})` }} onClick={(e) => e.stopPropagation()}>
          <img src={stageSrc} alt="3D 视图预览" draggable={false} className={`h-full w-full object-contain transition-opacity duration-150 ${visibleCount === 0 ? 'opacity-15' : 'opacity-100'}`} />
          {renderMode === 'wireframe' && <div aria-hidden="true" className="wireframe-overlay pointer-events-none absolute inset-0" />}
          {selectedPart && !hiddenIds.has(selectedPart.id) && (
            <div aria-hidden="true" className="pointer-events-none absolute rounded-lg border border-accent bg-accent/10 transition-all duration-150" style={{ left: `${selectedPart.box.left}%`, top: `${selectedPart.box.top}%`, width: `${selectedPart.box.width}%`, height: `${selectedPart.box.height}%` }}>
              <span className="absolute -top-6 left-0 whitespace-nowrap rounded border border-accent/60 bg-[var(--ui-surface-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-text-dark shadow-sm">{selectedPart.name}</span>
            </div>
          )}
          {SPLIT_PARTS.filter((p) => hiddenIds.has(p.id)).map((part) => (
            <div key={part.id} aria-hidden="true" className="pointer-events-none absolute rounded-lg border border-dashed border-white/25 bg-[#18181c]/80" style={{ left: `${part.box.left}%`, top: `${part.box.top}%`, width: `${part.box.width}%`, height: `${part.box.height}%` }} />
          ))}
          <div className="pointer-events-none absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] px-2.5 py-1 text-xs font-medium text-text-dark shadow-sm">
            <CubeGlyph className="h-3.5 w-3.5 text-accent" /><span>3D 视图</span>
          </div>
          <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-2.5 py-0.5 text-[10px] text-text-muted shadow-sm">
            拖拽旋转 · 滚轮缩放 · 右键平移（静态占位）
          </div>
        </div>
      </div>

      <div className="absolute bottom-7 left-1/2 z-20 flex -translate-x-1/2 items-center gap-3" onClick={(e) => e.stopPropagation()}>
        <div className={`${VIEWER_CTRL} gap-1 px-1.5`}>
          {([{ id: 'textured', label: '材质' }, { id: 'clay', label: '白模' }, { id: 'wireframe', label: '线框' }] as { id: ViewerRenderMode; label: string }[]).map((m) => (
            <button key={m.id} type="button" onClick={() => setRenderMode(m.id)} className={`h-7 rounded-full px-2.5 text-xs font-medium transition-colors ${renderMode === m.id ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS}`}>{m.label}</button>
          ))}
        </div>
        <div className={`${VIEWER_CTRL} font-mono`}>{title}</div>
        <button type="button" className={`${VIEWER_CTRL} min-w-[70px] font-mono tabular-nums hover:bg-[var(--ui-surface-elevated)]`} onClick={() => setZoomPct((z) => (z >= 120 ? 100 : z + 10))}>{zoomPct}%</button>
        <UiTooltip content="重置视角" delay={160}>
          <button type="button" aria-label="重置视角" onClick={() => { setRenderMode('textured'); setZoomPct(100); setHiddenIds(new Set()); setSelectedPartId(SPLIT_PARTS[0].id); }} className={`${VIEWER_CTRL} w-9 px-0 hover:bg-[var(--ui-surface-elevated)]`}><RotateCcw className="h-4 w-4" /></button>
        </UiTooltip>
        <UiTooltip content="关闭" delay={160}>
          <button type="button" aria-label="关闭" onClick={onClose} className={`${VIEWER_CTRL} w-9 px-0 hover:bg-[var(--ui-surface-elevated)]`}><X className="h-4 w-4" /></button>
        </UiTooltip>
      </div>
    </div>
  );
}
