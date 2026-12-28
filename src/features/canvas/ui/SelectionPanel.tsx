import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { UiPanel } from '@/components/ui';
import { isDesktop } from '@/platform/runtime';
import { NODE_TOOLBAR_PANEL_CLASS } from './nodeToolbarConfig';

// Use the rendered card sizes. A composer may grow beyond its saved node bounds.
function panelLeft(viewport: HTMLElement, bounds: DOMRect, rect: DOMRect, top: number) {
  const min = bounds.left + 8;
  const max = bounds.right - rect.width - 8;
  const preferred = Math.max(min, Math.min(rect.left, max));
  const cards = viewport.querySelectorAll('.react-flow__node :is(.generation-composer, .media-result, .upload-node, .storyboard-result)');
  const row = Array.from(cards, card => card.getBoundingClientRect())
    .filter(card => card.bottom > top - 4 && card.top < top + rect.height + 4)
    .sort((a, b) => a.left - b.left);

  // Find the nearest gap along the top of the selection.
  let left = min;
  let nearest = preferred;
  let distance = Infinity;
  for (const card of row) {
    const right = Math.min(max, card.left - rect.width - 8);
    if (right >= left) {
      const x = Math.max(left, Math.min(preferred, right));
      if (Math.abs(x - preferred) < distance) {
        nearest = x;
        distance = Math.abs(x - preferred);
      }
    }
    left = Math.max(left, card.right + 8);
  }
  if (left <= max && left - preferred < distance) return Math.max(left, preferred);
  return nearest;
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
    const position = () => {
      const bounds = viewport.getBoundingClientRect();
      const rect = anchor.getBoundingClientRect();
      const dy = Math.max(bounds.top + 8 - rect.top, Math.min(0, bounds.bottom - 72 - rect.bottom));
      const dx = panelLeft(viewport, bounds, rect, rect.top + dy) - rect.left;
      panel.style.translate = `${dx}px ${dy}px`;

      const menu = panel.querySelector<HTMLElement>('[role="menu"]');
      if (!menu) return;
      const above = rect.top + dy - bounds.top - 16;
      const below = bounds.bottom - rect.bottom - dy - 16;
      const flip = above >= menu.scrollHeight + 2 || above > below;
      menu.dataset.side = flip ? 'top' : 'bottom';
      menu.style.maxHeight = `${flip ? above : below}px`;
    };
    position();
    const resize = new ResizeObserver(position);
    resize.observe(viewport);
    resize.observe(panel);
    const observer = new MutationObserver(position);
    observer.observe(anchor, { attributes: true, attributeFilter: ['style'] });
    observer.observe(panel, { childList: true });
    return () => {
      resize.disconnect();
      observer.disconnect();
    };
  }, []);

  return <UiPanel ref={ref} className={`selection-panel ${NODE_TOOLBAR_PANEL_CLASS}`}>{children}</UiPanel>;
}
