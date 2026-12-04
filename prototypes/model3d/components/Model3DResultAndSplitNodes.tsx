import { useEffect, useRef, useState } from 'react';
import { UiButton, UiChipButton, UiPanel } from '@/components/ui';
import { AlertTriangle, Check, Download, Eye, Loader2, RefreshCw } from '@/components/ui/icons';
import { NODE_CONTROL_FOOTER_CLASS, NODE_CONTROL_ICON_CLASS, NODE_CONTROL_PRIMARY_BUTTON_CLASS } from '@/features/canvas/ui/nodeControlStyles';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { NodeProgressOverlay } from '@/features/canvas/ui/NodeProgressOverlay';
import { resolveNodeStatusSurfaceClass, resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { SPLIT_MODEL_OPTIONS, SPLIT_PARTS, type DemoImageNodeData } from '../types';
import { ChatAddGlyph, CompactChipDropdown, CubeGlyph, HandleDot, OPTION_IDLE_CLASS, SplitGlyph } from './PrototypeControls';

const TOOLBAR_BTN = 'h-8 rounded-full px-2.5 text-xs !border-transparent !bg-transparent text-text-dark hover:!border-transparent hover:!bg-[var(--ui-hover)]';

export function Model3DResultNode({
  title, previewSrc, selected = false, partCount, metadataText, extraFormat = 'FBX',
  addedToChat = false, showRightHandle = true, status = 'ready', progress = 0.64,
  waitingLabel = '正在生成 3D 模型…', isSplitPlaceholder = false, errorMessage,
  width = 264, height = 264,
  onSelect, onView, onSplit, onToggleChat, onDownloadNotice, onRetry, onErrorDetails,
}: {
  title: string; previewSrc?: string; selected?: boolean; partCount?: number; metadataText?: string; extraFormat?: string;
  addedToChat?: boolean; showRightHandle?: boolean; status?: 'ready' | 'generating' | 'failed';
  progress?: number; waitingLabel?: string; isSplitPlaceholder?: boolean; errorMessage?: string;
  width?: number; height?: number;
  onSelect?: () => void; onView?: () => void; onSplit?: () => void; onToggleChat?: () => void;
  onDownloadNotice?: (label: string) => void; onRetry?: () => void; onErrorDetails?: () => void;
}) {
  const [downloadOpen, setDownloadOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!downloadOpen) return;
    const onDown = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node | null)) setDownloadOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDownloadOpen(false); };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown, true); document.removeEventListener('keydown', onKey); };
  }, [downloadOpen]);

  const dl = (msg: string) => { setDownloadOpen(false); onDownloadNotice?.(msg); };
  const isReady = status === 'ready';
  const isGenerating = status === 'generating';
  const isFailed = status === 'failed';

  return (
    <div
      style={{ width, height }}
      aria-busy={isGenerating}
      onClick={onSelect}
      onDoubleClick={(e) => { e.stopPropagation(); if (isReady) onView?.(); }}
      className={`group relative cursor-pointer overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/85 p-0 transition-colors duration-150 ${
        isFailed ? resolveNodeStatusSurfaceClass('danger', selected) : resolveNodeSurfaceStateClass(selected)
      }`}
    >
      {selected && isReady && (
        <div ref={menuRef} className="absolute bottom-[calc(100%+16px)] left-1/2 z-30 -translate-x-1/2" onClick={(e) => e.stopPropagation()}>
          <UiPanel className="flex h-12 items-center gap-0.5 whitespace-nowrap rounded-full px-1.5 py-1 shadow-[var(--ui-shadow-toolbar)]">
            <UiChipButton className={TOOLBAR_BTN} onClick={onView}><Eye className="h-3.5 w-3.5" />查看</UiChipButton>
            <div className="relative">
              <UiChipButton active={downloadOpen} className={TOOLBAR_BTN} onClick={() => setDownloadOpen((p) => !p)}>
                <Download className="h-3.5 w-3.5" />下载
              </UiChipButton>
              {downloadOpen && (
                <UiPanel className="absolute left-0 top-[calc(100%+8px)] z-40 min-w-[200px] space-y-0.5 p-1.5">
                  {partCount ? (
                    <>
                      <button type="button" className={`flex h-8 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs ${OPTION_IDLE_CLASS}`} onClick={() => dl(`已导出全部部件 (${partCount} 个 · ZIP)`)}>
                        <span>全部部件 ZIP</span><span className="font-mono text-[10px] text-text-muted">{partCount} 个</span>
                      </button>
                      <div className="my-1 border-t border-[var(--ui-border-soft)]" />
                      {SPLIT_PARTS.map((part) => (
                        <button key={part.id} type="button" className={`flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs ${OPTION_IDLE_CLASS}`} onClick={() => dl(`已下载 ${part.fileName}`)}>
                          <span className="truncate">{part.name}</span><span className="font-mono text-[10px] text-text-muted">GLB</span>
                        </button>
                      ))}
                    </>
                  ) : (
                    <>
                      <button type="button" className={`flex h-8 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs ${OPTION_IDLE_CLASS}`} onClick={() => dl('已下载 model-a7f2c1.glb')}>
                        <span>下载 GLB</span><span className="font-mono text-[10px] text-text-muted">4.2 MB</span>
                      </button>
                      {extraFormat && extraFormat !== 'GLB' && (
                        <button type="button" className={`flex h-8 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs ${OPTION_IDLE_CLASS}`} onClick={() => dl(`已下载 model-a7f2c1.${extraFormat.toLowerCase()}`)}>
                          <span>下载 {extraFormat}</span><span className="font-mono text-[10px] text-text-muted">附加格式</span>
                        </button>
                      )}
                    </>
                  )}
                </UiPanel>
              )}
            </div>
            {onSplit && <UiChipButton className={TOOLBAR_BTN} onClick={onSplit}><SplitGlyph className="h-3.5 w-3.5" />组件拆分</UiChipButton>}
            {onToggleChat && (
              <UiChipButton className={TOOLBAR_BTN} disabled={addedToChat} onClick={onToggleChat}>
                {addedToChat ? <Check className="h-3.5 w-3.5" /> : <ChatAddGlyph className="h-3.5 w-3.5" />}
                {addedToChat ? '已加入对话' : '加入对话'}
              </UiChipButton>
            )}
          </UiPanel>
        </div>
      )}

      <HandleDot side="left" />
      {showRightHandle && <HandleDot side="right" />}

      <div className={`relative h-full w-full overflow-hidden rounded-[var(--node-radius)] ${isFailed ? 'bg-transparent' : 'bg-bg-dark'}`}>
        {isReady && previewSrc ? (
          <>
            <img src={previewSrc} alt={title} draggable={false} className="h-full w-full object-cover" />
            <span className="pointer-events-none absolute left-2 top-2 inline-flex items-center gap-1 rounded-md border border-white/15 bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white/90 backdrop-blur-sm">
              <CubeGlyph className="h-3 w-3" />3D
            </span>
            {typeof partCount === 'number' && (
              <span className="pointer-events-none absolute right-2 top-2 inline-flex items-center gap-1 rounded-md border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-2 py-0.5 text-[11px] font-medium text-text-dark shadow-sm">
                <SplitGlyph className="h-3 w-3 text-text-muted" />{partCount} 个部件
              </span>
            )}
          </>
        ) : isFailed ? (
          <div className="flex h-full w-full flex-col justify-between p-2.5">
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-danger">
              <AlertTriangle className="h-6 w-6 opacity-90" />
              <span className="text-center text-xs font-medium leading-5 text-danger">生成失败</span>
              <div className="flex items-center gap-2">
                <UiButton type="button" size="sm" variant="muted" className="gap-1.5" onClick={(e) => { e.stopPropagation(); onRetry?.(); }}>
                  <RefreshCw className="h-3.5 w-3.5" />重试
                </UiButton>
                <UiButton type="button" size="sm" variant="muted" onClick={(e) => { e.stopPropagation(); onErrorDetails?.(); }}>
                  详情
                </UiButton>
              </div>
            </div>
            <NodeInlineError message={errorMessage || '生成失败，请重试'} />
          </div>
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-text-muted/85">
            {isSplitPlaceholder ? <SplitGlyph className="h-7 w-7 opacity-60" /> : <CubeGlyph className="h-7 w-7 opacity-60" />}
            <span className="px-4 text-center text-[12px] leading-5">{waitingLabel}</span>
            <span className="font-mono text-[11px] tabular-nums text-text-muted">{Math.round(progress * 100)}%</span>
          </div>
        )}
        {isGenerating && <NodeProgressOverlay progress={progress} />}
      </div>

      {selected && isReady && metadataText && (
        <div className="pointer-events-none absolute left-0 top-[calc(100%+10px)] z-10 flex w-full justify-center px-2">
          <div className="flex min-w-0 max-w-full items-center gap-2 rounded-md border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] px-2 py-1 font-mono text-[11px] text-text-dark shadow-[var(--ui-shadow-tooltip)]">
            <span className="truncate">{metadataText}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function Model3DSplitNode({ previewSrc, selected = false, modelName, isSubmitting = false, onSelect, onModelChange, onRunSplit }: {
  previewSrc: string; selected?: boolean; modelName: string; isSubmitting?: boolean;
  onSelect?: () => void; onModelChange: (m: string) => void; onRunSplit: () => void;
}) {
  return (
    <div onClick={onSelect} className={`group relative flex w-[264px] flex-col gap-2 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2 transition-colors duration-150 ${resolveNodeSurfaceStateClass(selected)}`}>
      <HandleDot side="left" />
      <HandleDot side="right" />
      <div className="flex items-center gap-1 text-[10px] font-medium text-text-muted"><SplitGlyph className="h-3 w-3" />3D 组件拆分</div>
      <div className="relative h-[204px] w-full overflow-hidden rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]">
        <img src={previewSrc} alt="待拆分的 3D 模型预览" draggable={false} className="h-full w-full object-cover" />
      </div>
      <div className={`${NODE_CONTROL_FOOTER_CLASS} gap-1`}>
        <CompactChipDropdown ariaLabel="选择拆分模型" value={modelName} options={SPLIT_MODEL_OPTIONS} onChange={onModelChange} mono width={176} />
        <div className="ml-auto" />
        <UiButton type="button" variant="primary" disabled={isSubmitting} aria-busy={isSubmitting} className={`min-w-[72px] shrink-0 ${NODE_CONTROL_PRIMARY_BUTTON_CLASS}`} onClick={(e) => { e.stopPropagation(); onRunSplit(); }}>
          {isSubmitting ? <Loader2 className={`${NODE_CONTROL_ICON_CLASS} animate-spin`} strokeWidth={2.8} /> : <SplitGlyph className={NODE_CONTROL_ICON_CLASS} />}
          {isSubmitting ? '提交中' : '拆分'}
        </UiButton>
      </div>
    </div>
  );
}

export function DemoImageNode({ node, size, highlighted = false }: { node: DemoImageNodeData; size: number; highlighted?: boolean }) {
  return (
    <div style={{ width: size, height: size }} className={`group relative overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/85 p-0 transition-all duration-150 ${highlighted ? 'border-accent locate-highlight' : 'border-[var(--ui-border-strong)] hover:border-accent/35'} ${node.dimmed ? 'opacity-65' : ''}`}>
      <HandleDot side="right" />
      <div className={`relative h-full w-full overflow-hidden rounded-[var(--node-radius)] ${node.transparent ? 'checkerboard-surface' : 'bg-bg-dark'}`}>
        <img src={node.src} alt={node.title} draggable={false} className={`h-full w-full ${node.transparent ? 'object-contain p-1.5' : 'object-cover'}`} />
      </div>
      <div className="pointer-events-none absolute inset-x-0 -top-5 flex justify-start">
        <span className="max-w-full truncate text-[10px] font-medium text-text-muted">{node.title}</span>
      </div>
    </div>
  );
}
