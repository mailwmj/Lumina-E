import { canvasPanelBounds, opensAbove } from './useCanvasPanel';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { UiPanel } from '@/components/ui';
import { isDesktop } from '@/platform/runtime';
import { useCanvasImageQualityStore } from '../application/canvasImageQualityStore';
import { NODE_TOOLBAR_PANEL_CLASS } from './nodeToolbarConfig';

// React Flow centers the anchor on the selection. Limiting the center distance
// to half the wider span keeps at least half the narrower span overlapping.
function panelOffset(viewport: HTMLElement, rect: DOMRect) {
  const selected = Array.from(viewport.querySelectorAll('.react-flow__node.selected'), node => node.getBoundingClientRect());
  if (!selected.length) return 0;
  const width = Math.max(...selected.map(r => r.right)) - Math.min(...selected.map(r => r.left));
  const limit = Math.max(width, rect.width) / 2;

  // Measure the actual cards, as a composer can grow beyond its saved bounds.
  const cards = viewport.querySelectorAll('.react-flow__node :is(.generation-composer, .media-result, .upload-node, .storyboard-result)');
  const row = Array.from(cards, card => card.getBoundingClientRect())
    .filter(card => card.bottom > rect.top - 4 && card.top < rect.bottom + 4)
    .sort((a, b) => a.left - b.left);

  // Search outwards from the anchor, independent of the viewport edges.
  let right = 0;
  for (const card of row) {
    if (card.left >= rect.right + right + 8) break;
    right = Math.max(right, card.right + 8 - rect.left);
  }
  let left = 0;
  for (const card of row.reverse()) {
    if (card.right <= rect.left - left - 8) continue;
    left = Math.max(left, rect.right + 8 - card.left);
  }
  if (Math.min(left, right) > limit) return 0;
  return left < right ? -left : right;
}

export function SelectionPanel({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (isDesktop()) return;
    const panel = ref.current!;
    // React Flow moves the portal with a transform. Measure that unshifted
    // anchor and translate only its contents so corrections never accumulate.
    const anchor = panel.parentElement!;
    const viewport = anchor.parentElement!;
    // While panning, only the viewport clamp changes. Re-measure once the gesture ends.
    let offset = 0;
    const position = () => {
      const bounds = canvasPanelBounds(viewport);
      const rect = anchor.getBoundingClientRect();
      const dy = Math.max(bounds.top - rect.top, Math.min(0, bounds.bottom - rect.bottom));
      if (!useCanvasImageQualityStore.getState().isInteractionActive) {
        offset = panelOffset(viewport, rect);
      }
      const dx = Math.max(bounds.left - rect.left, Math.min(offset, bounds.right - rect.right));
      panel.style.translate = `${dx}px ${dy}px`;

      const menu = panel.querySelector<HTMLElement>('[role="menu"]');
      if (!menu) return;
      const above = rect.top + dy - bounds.top - 8;
      const below = bounds.bottom - rect.bottom - dy - 8;
      const flip = opensAbove(above, below, menu.scrollHeight + 2);
      menu.dataset.side = flip ? 'top' : 'bottom';
      menu.style.maxHeight = `${flip ? above : below}px`;
    };
    position();
    const unsubscribe = useCanvasImageQualityStore.subscribe((state, previous) => {
      if (previous.isInteractionActive && !state.isInteractionActive) position();
    });
    const resize = new ResizeObserver(position);
    resize.observe(viewport);
    resize.observe(panel);
    const observer = new MutationObserver(position);
    observer.observe(anchor, { attributes: true, attributeFilter: ['style', 'data-id'] });
    observer.observe(panel, { childList: true });
    return () => {
      unsubscribe();
      resize.disconnect();
      observer.disconnect();
    };
  }, []);

  return <UiPanel ref={ref} className={`selection-panel ${NODE_TOOLBAR_PANEL_CLASS}`}>{children}</UiPanel>;
}
