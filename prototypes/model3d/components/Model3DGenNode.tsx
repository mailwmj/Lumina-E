import { UiButton } from '@/components/ui';
import { Loader2, Sparkles } from '@/components/ui/icons';
import { NODE_CONTROL_FOOTER_CLASS, NODE_CONTROL_ICON_CLASS, NODE_CONTROL_PRIMARY_BUTTON_CLASS } from '@/features/canvas/ui/nodeControlStyles';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { NodeProgressOverlay } from '@/features/canvas/ui/NodeProgressOverlay';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { MODEL3D_OPTIONS, STYLE_OPTIONS, type CanvasPickOption, type Model3DParams, type StyleOption, type ViewSlotKey, type ViewSlotsMap } from '../types';
import { CompactChipDropdown, HandleDot, OPTION_ACTIVE_CLASS, OPTION_IDLE_CLASS, SEGMENTED_GROUP_CLASS } from './PrototypeControls';
import { Model3DParamsGrid } from './Model3DParamsGrid';
import { Model3DViewStrip } from './Model3DViewStrip';

const COUNT_OPTIONS = ['1 个', '2 个', '3 个'] as const;

export interface Model3DGenNodeProps {
  selected?: boolean; views: ViewSlotsMap; prompt: string; style: StyleOption; params: Model3DParams;
  paramsCollapsed: boolean; modelName: string; outputCount: number; isRunning?: boolean; runningProgress?: number;
  onPromptChange: (prompt: string) => void; onStyleChange: (style: StyleOption) => void;
  onParamsChange: (patch: Partial<Model3DParams>) => void; onToggleParamsCollapse: () => void;
  onModelChange: (model: string) => void; onCountChange: (count: number) => void;
  onRemoveAllBackgrounds: () => void; onRemoveSlotBackground: (slot: ViewSlotKey) => void;
  onLocateSource: (sourceNodeId: string) => void; onRemoveSlot: (slot: ViewSlotKey) => void;
  onSwapSlots: (from: ViewSlotKey, to: ViewSlotKey) => void;
  onPickFromCanvas: (slot: ViewSlotKey, option: CanvasPickOption) => void;
  onLocalUpload: (slot: ViewSlotKey) => void; onGenerate?: () => void;
}

export function Model3DGenNode({
  selected = false, views, prompt, style, params, paramsCollapsed, modelName, outputCount,
  isRunning = false, runningProgress = 0.64,
  onPromptChange, onStyleChange, onParamsChange, onToggleParamsCollapse, onModelChange, onCountChange,
  onRemoveAllBackgrounds, onRemoveSlotBackground, onLocateSource, onRemoveSlot, onSwapSlots,
  onPickFromCanvas, onLocalUpload, onGenerate,
}: Model3DGenNodeProps) {
  const filledKeys = Object.keys(views).filter((k) => Boolean(views[k as ViewSlotKey])) as ViewSlotKey[];
  const hasAnyView = filledKeys.length > 0;
  const hasFrontView = Boolean(views.front);
  const hasOtherView = filledKeys.some((k) => k !== 'front');
  const frontMissingError = !hasFrontView && hasOtherView;

  return (
    <div className={`group relative flex w-[560px] flex-col gap-2 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2 transition-colors duration-150 ${resolveNodeSurfaceStateClass(selected)}`}>
      <HandleDot side="left" />
      <HandleDot side="right" />

      <Model3DViewStrip
        views={views} frontMissingError={frontMissingError} disabled={isRunning}
        onRemoveAllBackgrounds={onRemoveAllBackgrounds} onRemoveSlotBackground={onRemoveSlotBackground}
        onLocateSource={onLocateSource} onRemoveSlot={onRemoveSlot} onSwapSlots={onSwapSlots}
        onPickFromCanvas={onPickFromCanvas} onLocalUpload={onLocalUpload}
      />

      {!hasAnyView && (
        <>
          <section className="min-w-0 shrink-0">
            <div className="mb-1 text-[10px] font-medium text-text-muted">提示词</div>
            <div className="rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]">
              <textarea
                rows={3} aria-label="提示词" disabled={isRunning} value={prompt}
                placeholder="描述想要生成的 3D 角色、道具或产品外观、材质与比例…"
                onClick={(e) => e.stopPropagation()} onChange={(e) => onPromptChange(e.target.value)}
                className="ui-scrollbar-y block w-full resize-none bg-transparent px-2.5 py-2 text-xs leading-5 text-text-dark outline-none placeholder:text-text-muted/70"
              />
            </div>
          </section>
          <section className="flex items-center justify-between gap-3">
            <span className="shrink-0 text-[11px] text-text-muted">风格</span>
            <div role="radiogroup" aria-label="风格" className={`flex-1 ${SEGMENTED_GROUP_CLASS}`}>
              {STYLE_OPTIONS.map((option) => (
                <button
                  key={option} type="button" role="radio" aria-checked={style === option} disabled={isRunning}
                  onClick={(e) => { e.stopPropagation(); onStyleChange(option); }}
                  className={`h-6 min-w-0 flex-1 rounded-[7px] text-[11px] font-medium transition-colors ${style === option ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS}`}
                >
                  {option}
                </button>
              ))}
            </div>
          </section>
        </>
      )}

      <Model3DParamsGrid
        params={params} isMultiview={hasFrontView && hasOtherView} collapsed={paramsCollapsed} disabled={isRunning}
        onToggleCollapse={onToggleParamsCollapse} onChange={onParamsChange}
      />

      <div className={`${NODE_CONTROL_FOOTER_CLASS} gap-1`}>
        <CompactChipDropdown ariaLabel="选择 3D 模型" value={modelName} options={MODEL3D_OPTIONS} onChange={onModelChange} mono width={176} />
        <CompactChipDropdown ariaLabel="选择生成数量" value={`${outputCount} 个`} options={COUNT_OPTIONS} onChange={(v) => onCountChange(Number(v[0]) || 1)} width={104} />
        <div className="ml-auto" />
        <UiButton
          type="button" variant="primary" disabled={frontMissingError || isRunning} aria-busy={isRunning}
          className={`min-w-[88px] shrink-0 ${NODE_CONTROL_PRIMARY_BUTTON_CLASS}`}
          onClick={(e) => { e.stopPropagation(); onGenerate?.(); }}
        >
          {isRunning ? <Loader2 className={`${NODE_CONTROL_ICON_CLASS} animate-spin`} strokeWidth={2.8} /> : <Sparkles className={NODE_CONTROL_ICON_CLASS} strokeWidth={2.8} />}
          {isRunning ? '生成中' : '生成'}
        </UiButton>
      </div>

      {frontMissingError && <NodeInlineError message="多视图模式必须提供正视图，请先补充正视图后再生成。" />}

      {isRunning && (
        <div aria-label="模型生成中" className="pointer-events-none absolute inset-0 z-20 overflow-hidden rounded-[var(--node-radius)] bg-surface-dark/25">
          <NodeProgressOverlay progress={runningProgress} />
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="inline-flex items-center gap-2 rounded-full border border-[var(--ui-border-strong)] bg-[var(--ui-surface-elevated)] px-3 py-1.5 text-xs font-medium text-text-dark shadow-[var(--ui-shadow-toolbar)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
              <span>生成中</span>
              <span className="font-mono text-[11px] tabular-nums text-text-muted">{Math.round(runningProgress * 100)}%</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
