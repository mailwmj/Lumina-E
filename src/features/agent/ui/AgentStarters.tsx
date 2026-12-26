import { useTranslation } from 'react-i18next';

import { ArrowRight, Brush, ImagePlus, LayoutGrid, MessageCircle, Sparkles, Video, Wand2 } from '@/components/ui/icons';
import { useAgentUiStore, getAgentDraft } from '@/features/agent/stores/agentUiStore';
import { canAddNodeToAgentChat } from '@/features/canvas/application/agentCanvasIndex';
import { useCanvasStore } from '@/stores/canvasStore';
import { draftRefFromNode } from './agentDraftRefs';

const STARTERS = {
  blank: [['concept', MessageCircle], ['storyboard', Video], ['poster', LayoutGrid], ['scene', Brush]],
  single: [['edit', Wand2], ['animate', Video], ['vary', LayoutGrid], ['analyze', MessageCircle]],
  multiple: [['combine', Wand2], ['sequence', Video], ['style', Brush], ['compare', MessageCircle]],
} as const;

export function AgentStarters({ threadId, onInsert }: { threadId: string; onInsert: (text: string) => void }) {
  const { t } = useTranslation();
  const count = useAgentUiStore((state) => getAgentDraft(state, threadId).refs.length);
  const mode = count > 1 ? 'multiple' : count ? 'single' : 'blank';
  const selectionCount = useCanvasStore((state) => state.nodes.filter(node => node.selected && canAddNodeToAgentChat(node)).length);
  const hasCanvasImages = useCanvasStore((state) => state.nodes.some(canAddNodeToAgentChat));
  const useSelection = () => {
    const selected = useCanvasStore.getState().nodes.flatMap(node => node.selected ? draftRefFromNode(node) ?? [] : []);
    useAgentUiStore.getState().addDraftRefs(threadId, selected);
    onInsert('');
  };
  const examples = {
    first: t('agent.composer.mention', { index: 1 }),
    second: t('agent.composer.mention', { index: 2 }),
  };

  return (
    <div className="ui-scrollbar flex h-full flex-col overflow-y-auto px-4 py-5">
      <div className="mx-auto my-auto w-full max-w-sm">
        <span className="mb-3 grid size-10 place-items-center rounded-xl bg-accent/15 text-accent-ink">
          <Sparkles className="size-5" />
        </span>
        <h2 className="text-lg font-semibold tracking-tight text-foreground">{t(`agent.empty.${mode}`, { count })}</h2>
        <p className="mb-5 mt-1.5 text-[13px] leading-5 text-muted-foreground">
          {t(count ? 'agent.empty.refHint' : hasCanvasImages ? 'agent.empty.canvasHint' : 'agent.empty.hint')}
        </p>
        {mode === 'blank' && selectionCount > 0 && (
          <button type="button" onClick={useSelection} className="mb-2 flex w-full items-center gap-2 rounded-xl bg-accent/15 px-3 py-3 text-left text-sm font-medium text-accent-ink hover:bg-accent/25">
            <ImagePlus className="size-4 shrink-0" />
            {t('agent.empty.useSelection', { count: selectionCount })}
          </button>
        )}
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
          {STARTERS[mode].map(([key, Icon]) => (
            <button key={key} type="button" onClick={() => onInsert(t(`agent.empty.${key}Prompt`, examples))}
              className="group flex w-full items-center gap-3 px-3 py-3 text-left text-sm text-foreground transition-colors hover:bg-muted">
              <Icon className="size-4 shrink-0 text-muted-foreground group-hover:text-accent-ink" />
              <span className="min-w-0 flex-1">{t(`agent.empty.${key}`)}</span>
              <ArrowRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
