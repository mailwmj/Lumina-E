import type { ReactNode } from 'react';
import { Music } from '@/components/ui/icons';
import { findReferenceTokens } from '../application/referenceTokenEditing';
import type { ReferenceItem, useReferencePicker } from '../hooks/useReferencePicker';

export function renderPromptWithHighlights(
  prompt: string,
  imageUrls: string[],
  videoUrls: string[],
  audioLabels: string[]
): ReactNode {
  if (!prompt) {
    return ' ';
  }

  const segments: ReactNode[] = [];
  let lastIndex = 0;
  const referenceTokens = findReferenceTokens(prompt, Math.max(imageUrls.length, videoUrls.length, audioLabels.length));

  for (const token of referenceTokens) {
    const matchStart = token.start;
    const matchText = token.token;

    if (matchStart > lastIndex) {
      segments.push(
        <span key={`plain-${lastIndex}`}>{prompt.slice(lastIndex, matchStart)}</span>
      );
    }

    const previewUrl = token.type === 'image' ? imageUrls[token.value - 1]
      : token.type === 'video' ? videoUrls[token.value - 1] : '';
    const previewLabel = matchText.slice(1);

    segments.push(
      <span
        key={`ref-${matchStart}`}
        data-highlight-ref="true"
        data-ref-type={token.type}
        data-ref-index={token.value}
        data-preview-url={previewUrl}
        data-preview-label={previewLabel}
        className="relative z-0 text-[var(--accent-foreground)] before:absolute before:-inset-x-[4px] before:-inset-y-[1px] before:-z-10 before:rounded-[7px] before:bg-accent/85 before:content-['']"
      >
        {matchText}
      </span>
    );

    lastIndex = matchStart + matchText.length;
  }

  if (lastIndex < prompt.length) {
    segments.push(<span key={`plain-${lastIndex}`}>{prompt.slice(lastIndex)}</span>);
  }

  return segments;
}

type VideoPicker = ReturnType<typeof useReferencePicker<null, ReferenceItem>>;

export function VideoReferencePicker({ picker }: { picker: VideoPicker }) {
  if (!picker.anchor) return null;
  return (
    <div
      className="nodrag nowheel absolute z-30 w-[120px] overflow-hidden rounded-[10px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] shadow-[var(--ui-shadow-panel)]"
      style={picker.anchor}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseDownCapture={(event) => event.stopPropagation()}
      onWheelCapture={(event) => event.stopPropagation()}
    >
      <div
        className="ui-scrollbar nowheel max-h-[180px] overflow-y-auto"
        onWheelCapture={(event) => event.stopPropagation()}
      >
        {picker.visibleItems.map((item, index) => (
          <button
            key={`${item.type}-${item.index}`}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              picker.select(index);
            }}
            onMouseEnter={() => picker.setActiveIndex(index)}
            className={`flex w-full items-center gap-2 border border-transparent bg-transparent px-2 py-2 text-left text-sm text-text-dark transition-colors hover:bg-[var(--ui-hover)] ${
              picker.activeIndex === index
                ? 'border-accent/45 bg-accent/10'
                : ''
            }`}
          >
            {item.type === 'image' && (
              <img
                src={item.previewUrl}
                alt={item.label}
                className="h-8 w-8 rounded object-cover"
                draggable={false}
              />
            )}
            {item.type === 'video' && (
              <video
                src={item.previewUrl}
                className="h-8 w-8 rounded object-cover"
                draggable={false}
              />
            )}
            {item.type === 'audio' && (
              <div className="flex h-8 w-8 items-center justify-center rounded bg-[rgb(var(--edge-rgb)/0.16)]">
                <Music className="h-4 w-4 text-[var(--edge)]" />
              </div>
            )}
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
