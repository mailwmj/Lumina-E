import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { UiPanel } from '@/components/ui';
import { isDesktop } from '@/platform/runtime';
import { NODE_TOOLBAR_PANEL_CLASS } from './nodeToolbarConfig';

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
      const dx = Math.max(bounds.left + 8 - rect.left, Math.min(0, bounds.right - 8 - rect.right));
      const dy = Math.max(bounds.top + 8 - rect.top, Math.min(0, bounds.bottom - 72 - rect.bottom));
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
