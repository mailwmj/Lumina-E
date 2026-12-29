import { useLayoutEffect, type RefObject } from 'react';

const GAP = 8;
const MIN_SIDE_WIDTH = 280;

// Match the selection toolbar's clearance for the bottom canvas controls.
export function canvasPanelBounds(viewport: Element) {
  const rect = viewport.getBoundingClientRect();
  return { left: rect.left + GAP, right: rect.right - GAP, top: rect.top + GAP, bottom: rect.bottom - 72 };
}

export function opensAbove(above: number, below: number, height: number) {
  return above >= height || above > below;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

/** Measure in screen pixels, then convert to local units for transformed parents. */
export function useCanvasPanel(
  ref: RefObject<HTMLDivElement>,
  open: boolean,
  { video, portalTrigger }: { video?: boolean; portalTrigger?: RefObject<HTMLElement> } = {}
) {
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!open || !panel) return;
    const parent = portalTrigger?.current ?? panel.parentElement!;
    const viewport = parent.closest('.canvas-surface') ?? document.documentElement;
    const toolbar = viewport.querySelector<HTMLElement>('.selection-panel');
    const position = () => {
      const bounds = viewport === document.documentElement
        ? { left: GAP, top: GAP, right: window.innerWidth - GAP, bottom: window.innerHeight - GAP }
        : canvasPanelBounds(viewport);
      const origin = parent.getBoundingClientRect();
      const scale = video ? origin.width / parent.offsetWidth : 1;
      const bar = toolbar?.getBoundingClientRect() ?? origin;
      const above = bar.top - GAP - bounds.top;
      const below = bounds.bottom - (video ? origin.bottom : bar.bottom) - GAP;
      const rightRoom = bounds.right - bar.right - GAP;
      const leftRoom = bar.left - GAP - bounds.left;
      const sideRoom = Math.max(rightRoom, leftRoom);
      const screenWidth = bounds.right - bounds.left;
      panel.style.maxWidth = `${screenWidth / scale}px`;
      const side = Math.max(above, below) < panel.scrollHeight * scale
        && sideRoom >= Math.min(MIN_SIDE_WIDTH, panel.offsetWidth * scale);
      if (side) panel.style.maxWidth = `${Math.min(screenWidth, sideRoom) / scale}px`;
      const width = panel.offsetWidth * scale;
      const height = (panel.scrollHeight + panel.offsetHeight - panel.clientHeight) * scale;
      let x = video ? origin.left : (bar.left + bar.right - width) / 2;
      let y: number;
      let available = bounds.bottom - bounds.top;
      if (video && below >= height) {
        y = origin.bottom;
      } else if (Math.max(above, below) >= height) {
        y = opensAbove(above, below, height) ? bar.top - GAP - height : bar.bottom + GAP;
      } else if (side) {
        x = rightRoom >= leftRoom ? bar.right + GAP : bar.left - GAP - width;
        y = bar.top;
      } else {
        // On short viewports the video can sit behind its own details, but
        // the actions and the canvas toolbar must remain reachable.
        const roomBelow = bounds.bottom - bar.bottom - GAP;
        available = Math.max(above, roomBelow);
        y = above > roomBelow ? bounds.top : bar.bottom + GAP;
      }
      const left = clamp(x, bounds.left, bounds.right - width);
      const top = clamp(y, bounds.top, bounds.bottom - Math.min(height, available));
      panel.style.left = `${portalTrigger ? left : (left - origin.left) / scale - parent.clientLeft}px`;
      panel.style.top = `${portalTrigger ? top : (top - origin.top) / scale - parent.clientTop}px`;
      panel.style.maxHeight = `${available / scale}px`;
    };
    position();
    const resize = new ResizeObserver(position);
    resize.observe(viewport);
    resize.observe(panel);
    const observer = new MutationObserver(position);
    for (const element of [parent, toolbar, toolbar?.parentElement, parent.closest('.react-flow__viewport')]) {
      if (element) observer.observe(element, { attributes: true, attributeFilter: ['style'] });
    }
    return () => {
      resize.disconnect();
      observer.disconnect();
    };
  }, [open, ref, video, portalTrigger]);
}
