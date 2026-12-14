import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useRowCursor } from '@/components/beui/lib/hooks/use-row-cursor';
import { cn } from '@/components/beui/lib/utils';
import { Check, ImagePlus, Search, X } from '@/components/ui/icons';
import type { AgentDraftRef } from '@/features/agent/domain/types';
import { useCanvasStore } from '@/stores/canvasStore';
import { draftRefFromNode } from './agentDraftRefs';

export function CanvasImagePicker({ excludedNodeIds, onPick, onDismiss, onUpload }: {
  excludedNodeIds: ReadonlySet<string>;
  onPick: (ref: AgentDraftRef) => void;
  onDismiss?: () => void;
  onUpload?: () => void;
}) {
  const { t } = useTranslation();
  const nodes = useCanvasStore((state) => state.nodes);
  const refs = useMemo(() => nodes.flatMap((node) => draftRefFromNode(node) ?? []), [nodes]);
  const [query, setQuery] = useState('');
  const matches = refs.filter((ref) => ref.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const available = matches.filter((ref) => !excludedNodeIds.has(ref.id));
  const { activeIndex, moveActive, moveTo } = useRowCursor(available, query);
  const active = available[activeIndex];
  const listId = useId();
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' });
  }, [active?.id]);

  return (
    <div
      className="absolute inset-x-0 bottom-full z-30 mb-2 rounded-xl border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] p-1.5 shadow-[var(--ui-shadow-panel)]"
      onMouseDown={(event) => {
        // WebKit can blur the search field without focusing the clicked button.
        if ((event.target as Element).closest('button')) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onDismiss?.();
        }
      }}
    >
      <div className="flex items-center gap-2 border-b border-border px-2 pb-1 text-text-muted">
        <Search className="size-4 shrink-0" />
        <input
          autoFocus
          type="text"
          role="combobox"
          aria-expanded
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={active && `${listId}-${active.id}`}
          aria-label={t('agent.composer.search')}
          placeholder={t('agent.composer.search')}
          className="h-8 min-w-0 flex-1 bg-transparent text-sm text-text outline-none placeholder:text-text-muted"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault();
              moveActive(event.key === 'ArrowDown' ? 1 : -1);
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              if (active) onPick(active);
            }
          }}
        />
        {onDismiss && (
          <button type="button" aria-label={t('common.close')} onClick={onDismiss} className="rounded p-1 hover:bg-muted">
            <X className="size-4" />
          </button>
        )}
      </div>
      <div id={listId} role="listbox" aria-label={t('agent.composer.pickFromCanvas')} className="ui-scrollbar-y mt-1 max-h-[min(28vh,15rem)] overflow-y-auto overscroll-contain">
        {matches.map((ref) => {
          const disabled = excludedNodeIds.has(ref.id);
          return (
            <button
              key={ref.id}
              ref={ref === active ? selected : null}
              type="button"
              role="option"
              tabIndex={-1}
              id={`${listId}-${ref.id}`}
              aria-selected={ref === active}
              disabled={disabled}
              onMouseMove={() => !disabled && ref !== active && moveTo(ref.id)}
              onClick={() => onPick(ref)}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-lg p-1.5 text-left text-xs disabled:opacity-50',
                ref === active && 'bg-muted text-text',
              )}
            >
              <img loading="lazy" src={ref.thumbnail} alt="" className="size-11 shrink-0 rounded-md object-cover" />
              <span className="min-w-0 flex-1 truncate">{ref.name}</span>
              {disabled ? <Check className="size-4" /> : null}
            </button>
          );
        })}
      </div>
      {!matches.length && (
        <p role="status" className="py-4 text-center text-xs text-text-muted">
          {t(refs.length ? 'agent.composer.noMatches' : 'agent.composer.noCanvasImages')}
        </p>
      )}
      {onUpload && (
        <button type="button" onClick={onUpload} className="flex w-full items-center gap-2 rounded-lg p-2 text-xs hover:bg-muted">
          <ImagePlus className="size-4" />
          {t('agent.composer.uploadReplacement')}
        </button>
      )}
    </div>
  );
}
