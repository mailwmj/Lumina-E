import { useEffect, useRef, useState } from 'react';
import { UiButton, UiChipButton, UiPanel } from '@/components/ui';
import { AlertTriangle, Check, Download, Eye, FolderOpen, Loader2, RefreshCw } from '@/components/ui/icons';
import { NODE_CONTROL_ICON_CLASS, NODE_CONTROL_PRIMARY_BUTTON_CLASS } from '@/features/canvas/ui/nodeControlStyles';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { NodeProgressOverlay } from '@/features/canvas/ui/NodeProgressOverlay';
import { resolveNodeStatusSurfaceClass, resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { DOWNLOAD_PRESET_DIRS, SPLIT_MODEL_OPTIONS, type DemoImageNodeData } from '../types';
import {
  ChatAddGlyph, CompactChipDropdown, CubeGlyph, HandleDot,
  OPTION_ACTIVE_CLASS, OPTION_IDLE_CLASS, SEGMENTED_GROUP_CLASS, SplitGlyph,
} from './PrototypeControls';

const TOOLBAR_BTN = 'h-8 rounded-full px-2.5 text-xs !border-transparent !bg-transparent text-text-dark hover:!border-transparent hover:!bg-[var(--ui-hover)]';

/** Shared download menu matching NodeActionToolbar.tsx:514-558 (Save As + preset directories). */
export function Model3DDownloadMenu({
  isSplit = false,
  formats = ['GLB', 'FBX'],
  defaultFormat = 'GLB',
  fileStem = 'model-a7f2c1',
  onSelectTarget,
  className = '',
}: {
  isSplit?: boolean;
  formats?: string[];
  defaultFormat?: string;
  fileStem?: string;
  onSelectTarget: (message: string) => void;
  className?: string;
}) {
  const [selectedFmt, setSelectedFmt] = useState(formats.includes(defaultFormat) ? defaultFormat : formats[0]);
  const fileName = isSplit ? `${fileStem}-parts.zip` : `${fileStem}.${selectedFmt.toLowerCase()}`;

  return (
    <div
      data-download-menu
      onClick={(e) => e.stopPropagation()}
      className={`min-w-[280px] rounded-[10px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] p-2 shadow-[var(--ui-shadow-panel)] ${className}`}
    >
      {isSplit ? (
        <div className="mb-1.5 flex items-center justify-between border-b border-[var(--ui-border-soft)] px-2 pb-2 pt-0.5">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-dark">
            <SplitGlyph className="h-3.5 w-3.5 text-text-muted" />
            全部部件 · zip
          </span>
          <span className="font-mono text-[10px] text-text-muted">{fileName}</span>
        </div>
      ) : (
        <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-[var(--ui-border-soft)] pb-2">
          <span className="px-1 text-[11px] text-text-muted">格式</span>
          <div role="radiogroup" aria-label="下载格式" className={`flex-1 ${SEGMENTED_GROUP_CLASS}`}>
            {formats.map((fmt) => (
              <button
                key={fmt} type="button" role="radio" aria-checked={selectedFmt === fmt}
                onClick={() => setSelectedFmt(fmt)}
                className={`h-6 flex-1 rounded-[7px] font-mono text-[11px] font-medium transition-colors ${selectedFmt === fmt ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS}`}
              >
                {fmt}
              </button>
            ))}
          </div>
        </div>
      )}

      <button
        type="button"
        onClick={() => onSelectTarget(`已另存为 ${fileName}`)}
        className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm text-text-dark transition-colors hover:bg-[var(--ui-hover)]"
      >
        <Download className="h-4 w-4 shrink-0" />
        <span>另存为</span>
      </button>

      <div className="mt-1 space-y-1 border-t border-[var(--ui-border-soft)] pt-2">
        {DOWNLOAD_PRESET_DIRS.map((dir) => (
          <button
            key={dir} type="button" title={dir}
            onClick={() => onSelectTarget(`已保存 ${fileName} 至 ${dir}`)}
            className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-text-dark transition-colors hover:bg-[var(--ui-hover)]"
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-text-muted" />
            <span className="truncate font-mono">{dir}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function Model3DResultNode({
  title, previewSrc, selected = false, partCount, metadataText,
  formats = ['GLB', 'FBX'], defaultFormat = 'FBX',
  addedToChat = false, showRightHandle = true, status = 'ready', progress = 0.64,
  waitingLabel = '正在生成 3D 模型…', isSplitPlaceholder = false, errorMessage,
  width = 264, height = 264, nodeTestId,
  onSelect, onView, onSplit, onToggleChat, onDownloadNotice, onRetry, onErrorDetails,
}: {
  title: string; previewSrc?: string; selected?: boolean; partCount?: number; metadataText?: string;
  formats?: string[]; defaultFormat?: string;
  addedToChat?: boolean; showRightHandle?: boolean; status?: 'ready' | 'generating' | 'failed';
  progress?: number; waitingLabel?: string; isSplitPlaceholder?: boolean; errorMessage?: string;
  width?: number; height?: number; nodeTestId?: string;
  onSelect?: () => void; onView?: () => void; onSplit?: () => void; onToggleChat?: () => void;
  onDownloadNotice?: (label: string) => void; onRetry?: () => void; onErrorDetails?: () => void;
}) {
  const [downloadOpen, setDownloadOpen] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!downloadOpen) return;
    const onDown = (e: MouseEvent) => { if (!toolbarRef.current?.contains(e.target as Node | null)) setDownloadOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDownloadOpen(false); };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown, true); document.removeEventListener('keydown', onKey); };
  }, [downloadOpen]);

  const isReady = status === 'ready';
  const isGenerating = status === 'generating';
  const isFailed = status === 'failed';
  const isSplit = typeof partCount === 'number';

  return (
    <div
      data-node-id={nodeTestId}
      style={{ width, height }}
      aria-busy={isGenerating}
      onClick={onSelect}
      onDoubleClick={(e) => { e.stopPropagation(); if (isReady) onView?.(); }}
      className={`group relative cursor-pointer overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/85 p-0 transition-colors duration-150 ${
        isFailed ? resolveNodeStatusSurfaceClass('danger', selected) : resolveNodeSurfaceStateClass(selected)
      }`}
    >
      {selected && isReady && (
        <div
          ref={toolbarRef}
          data-node-toolbar={nodeTestId}
          className="absolute bottom-[calc(100%+16px)] left-1/2 z-30 w-max -translate-x-1/2"
          onClick={(e) => e.stopPropagation()}
        >
          <UiPanel className="flex h-12 items-center gap-0.5 whitespace-nowrap rounded-full px-1.5 py-1 shadow-[var(--ui-shadow-toolbar)]">
            <UiChipButton className={TOOLBAR_BTN} onClick={onView}><Eye className="h-3.5 w-3.5" />查看</UiChipButton>
            <div className="relative">
              <UiChipButton active={downloadOpen} className={TOOLBAR_BTN} onClick={() => setDownloadOpen((p) => !p)}>
                <Download className="h-3.5 w-3.5" />下载
              </UiChipButton>
              {downloadOpen && (
                <Model3DDownloadMenu
                  isSplit={isSplit} formats={formats} defaultFormat={defaultFormat}
                  className="absolute left-0 top-[calc(100%+8px)] z-40"
                  onSelectTarget={(msg) => { setDownloadOpen(false); onDownloadNotice?.(msg); }}
                />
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
            {isSplit && (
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

/** Compact single-row 3D component split node (~280px wide, no redundant preview). */
export function Model3DSplitNode({ selected = false, modelName, isSubmitting = false, sourceExpired = false, onSelect, onModelChange, onRunSplit }: {
  selected?: boolean; modelName: string; isSubmitting?: boolean; sourceExpired?: boolean;
  onSelect?: () => void; onModelChange: (m: string) => void; onRunSplit: () => void;
}) {
  return (
    <div onClick={onSelect} className={`group relative flex w-[280px] flex-col gap-2 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2 transition-colors duration-150 ${resolveNodeSurfaceStateClass(selected)}`}>
      <HandleDot side="left" />
      <HandleDot side="right" />
      <div className="flex h-8 items-center gap-1.5 px-0.5">
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-text-dark">
          <SplitGlyph className="h-3.5 w-3.5 text-text-muted" />
          3D 组件拆分
        </span>
        <CompactChipDropdown ariaLabel="选择拆分模型" value={modelName} options={SPLIT_MODEL_OPTIONS} onChange={onModelChange} mono width={176} />
        <div className="ml-auto" />
        <UiButton
          type="button" variant="primary" disabled={isSubmitting || sourceExpired} aria-busy={isSubmitting}
          className={`shrink-0 ${NODE_CONTROL_PRIMARY_BUTTON_CLASS}`}
          onClick={(e) => { e.stopPropagation(); onRunSplit(); }}
        >
          {isSubmitting ? <Loader2 className={`${NODE_CONTROL_ICON_CLASS} animate-spin`} strokeWidth={2.8} /> : <SplitGlyph className={NODE_CONTROL_ICON_CLASS} />}
          {isSubmitting ? '提交中' : '拆分'}
        </UiButton>
      </div>
      {sourceExpired && <NodeInlineError message="源模型已过期，请重新生成" />}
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
