import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/components/beui/lib/utils';
import { CenterFocus, ChevronLeft, ChevronRight, Image, RefreshCw, X } from '@/components/ui/icons';
import type { AgentDraftRef, AgentRef } from '@/features/agent/domain/types';
import { splitAgentMentions } from '@/features/agent/stores/agentUiStore';
import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { useCanvasStore } from '@/stores/canvasStore';
import { nodeThumbnail, useAgentImageNodes } from './agentDraftRefs';

interface ChipItem {
  nodeId: string | null;
  name: string;
  thumbnail: string | null;
}

function preview(items: ChipItem[], target: ChipItem) {
  const { nodes, openImageViewer } = useCanvasStore.getState();
  const images = items.map(({ nodeId, thumbnail }) => {
    const source = nodeId && nodes.find((node) => node.id === nodeId)?.data.imageUrl;
    const url = typeof source === 'string' && source ? resolveImageDisplayUrl(source) : thumbnail;
    return url ? { url, nodeId: nodeId ?? undefined } : null;
  });
  const image = images[items.indexOf(target)];
  if (image) openImageViewer(image.url, images.filter((item) => item !== null), image.nodeId);
}

const OVERLAY = 'absolute top-1 grid size-5 place-items-center rounded-full bg-surface/95 text-text shadow-sm hover:bg-surface';
const MOVE = 'grid size-5 shrink-0 place-items-center rounded text-text-muted enabled:hover:bg-muted enabled:hover:text-text disabled:invisible';

export function DraftRefChips({ refs, onRemove, onMove, onMention, onReplace }: {
  refs: AgentDraftRef[];
  onRemove: (id: string) => void;
  onMove?: (id: string, direction: -1 | 1) => void;
  onMention?: (index: number) => void;
  onReplace?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const strip = useRef<HTMLDivElement>(null);
  const lastCount = useRef(refs.length);
  useEffect(() => {
    if (strip.current && refs.length > lastCount.current) strip.current.scrollLeft = strip.current.scrollWidth;
    lastCount.current = refs.length;
  }, [refs.length]);

  return (
    <div ref={strip} className="ui-scrollbar flex gap-2 overflow-x-auto overscroll-contain p-1">
      {refs.map((ref, index) => {
        const number = { index: index + 1 };
        const label = t('agent.composer.refLabel', { ...number, name: ref.name });
        return (
          <div key={ref.id} className="group relative w-[5.5rem] shrink-0">
            <button
              type="button"
              aria-label={t('agent.composer.previewRef', number)}
              title={label}
              className="block h-16 w-full overflow-hidden rounded-lg border border-[var(--ui-border-soft)] bg-muted"
              onClick={() => preview(refs, ref)}
            >
              <img src={ref.thumbnail} alt="" className="size-full object-cover" />
            </button>
            {onReplace && (
              <button
                type="button"
                className={cn(OVERLAY, 'left-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100')}
                title={t('agent.composer.replaceRef', number)}
                aria-label={t('agent.composer.replaceRef', number)}
                onClick={() => onReplace(ref.id)}
              >
                <RefreshCw className="size-3" />
              </button>
            )}
            <button
              type="button"
              aria-label={t('agent.composer.removeRef', number)}
              title={t('agent.composer.removeRef', number)}
              onClick={() => onRemove(ref.id)}
              className={cn(OVERLAY, 'right-1 hover:text-danger')}
            >
              <X className="size-3.5" />
            </button>
            <div className="mt-0.5 flex items-center justify-center text-[11px] font-medium tabular-nums">
              {onMove && refs.length > 1 && (
                <button type="button" className={MOVE} disabled={!index} aria-label={t('agent.composer.moveLeft', number)}
                  title={t('agent.composer.moveLeft', number)} onClick={() => onMove(ref.id, -1)}>
                  <ChevronLeft className="size-3.5" />
                </button>
              )}
              <button
                type="button"
                className="h-5 flex-1 rounded-md bg-accent/15 text-accent-ink hover:bg-accent/30"
                aria-label={t('agent.composer.insertRef', number)}
                title={t('agent.composer.insertRef', number)}
                disabled={!onMention}
                onClick={() => onMention?.(index)}
              >
                {t('agent.composer.number', number)}
              </button>
              {onMove && refs.length > 1 && (
                <button type="button" className={MOVE} disabled={index === refs.length - 1} aria-label={t('agent.composer.moveRight', number)}
                  title={t('agent.composer.moveRight', number)} onClick={() => onMove(ref.id, 1)}>
                  <ChevronRight className="size-3.5" />
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function useMessageRefs(refs: AgentRef[]): ChipItem[] {
  const { t } = useTranslation();
  const nodes = useAgentImageNodes(refs);
  return refs.map(({ nodeId }) => {
    const node = nodes.find((candidate) => candidate.id === nodeId);
    return {
      nodeId,
      name: node ? resolveNodeDisplayName(node.type, node.data) : t('agent.image.missing'),
      thumbnail: nodeThumbnail(node),
    };
  });
}

export function MessageRefText({ text, refs }: { text: string; refs: AgentRef[] }) {
  const items = useMessageRefs(refs);
  return splitAgentMentions(text).map(({ text, refIndex }, index) => {
    const item = refIndex === null ? null : items[refIndex];
    if (!item?.thumbnail) return text;
    return (
      <button key={index} type="button" title={item.name} onClick={() => preview(items, item)}
        className="mx-0.5 rounded bg-accent/20 text-[0.92em] font-medium hover:bg-accent/35">
        {text}
      </button>
    );
  });
}

export function MessageRefChips({ refs, onLocate, pendingNodeId }: {
  refs: AgentRef[];
  onLocate?: (nodeId: string) => void;
  pendingNodeId?: string;
}) {
  const { t } = useTranslation();
  const items = useMessageRefs(refs);
  return (
    <div className="flex max-w-full flex-wrap gap-1.5">
      {items.map((item, index) => {
        const number = { index: index + 1 };
        if (pendingNodeId && refs[index].nodeId === pendingNodeId) {
          return (
            <button key={pendingNodeId} type="button" onClick={() => onLocate?.(pendingNodeId)}
              className="flex size-[4.5rem] flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border bg-muted px-1 text-[11px] leading-4 hover:text-accent-ink">
              <CenterFocus className="size-3.5" />{t('agent.workflow.pendingImage', number)}
            </button>
          );
        }
        const label = t('agent.composer.refLabel', { ...number, name: item.name });
        return (
          <div key={refs[index].nodeId} className="group relative">
            <button
              type="button"
              aria-label={item.thumbnail ? t('agent.composer.previewRef', number) : label}
              title={label}
              className="grid size-[4.5rem] place-items-center overflow-hidden rounded-lg border border-[var(--ui-border-soft)] bg-muted"
              disabled={!item.thumbnail}
              onClick={() => preview(items, item)}
            >
              {item.thumbnail
                ? <img src={item.thumbnail} alt="" className="size-full object-cover" />
                : <Image className="size-5 text-text-muted" />}
              <span className="absolute bottom-1 left-1 rounded bg-surface/95 px-1.5 text-[11px] font-medium leading-5 text-text">
                {t('agent.composer.number', number)}
              </span>
            </button>
            {onLocate && item.thumbnail && (
              <button type="button" className={cn(OVERLAY, 'right-1')} title={t('agent.composer.locateRef', number)}
                aria-label={t('agent.composer.locateRef', number)} onClick={() => onLocate(refs[index].nodeId)}>
                <CenterFocus className="size-3.5" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
