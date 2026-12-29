import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { useReactFlowStoreApi } from '@xyflow/react';

interface CanvasGridBackgroundProps {
  gap: number;
}

export interface CanvasGridPattern {
  size: number;
  x: number;
  y: number;
}

export interface CanvasGridAnchor {
  zoom: number;
  pattern: CanvasGridPattern;
}

export interface CanvasGridTransform {
  tx: number;
  ty: number;
  scale: number;
  needsRebase: boolean;
}

export const CANVAS_GRID_SETTLE_DELAY_MS = 160;
// Layer size is `150% + tileSize` (<64MB @ 1600x1000 DPR2), so scale >= 2/3 always
// covers the viewport without gaps; rebase at 0.68 (subpixel safety) and 4.2.
export const CANVAS_GRID_REBASE_MIN_SCALE = 0.68;
export const CANVAS_GRID_REBASE_MAX_SCALE = 4.2;

function normalizeOffset(offset: number, size: number): number {
  return ((offset % size) + size) % size;
}

export function resolveCanvasGridPattern(gap: number, x: number, y: number, zoom: number): CanvasGridPattern {
  const scaledSize = gap * zoom;
  const size = Number.isFinite(scaledSize) && scaledSize > 0 ? scaledSize : 1;
  return { size, x: normalizeOffset(x, size), y: normalizeOffset(y, size) };
}

export function resolveCanvasGridTransform(
  anchor: CanvasGridAnchor,
  gap: number,
  x: number,
  y: number,
  zoom: number
): CanvasGridTransform {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const safeAnchorZoom = Number.isFinite(anchor.zoom) && anchor.zoom > 0 ? anchor.zoom : 1;
  const scale = safeZoom / safeAnchorZoom;
  const needsRebase = !Number.isFinite(scale)
    || scale < CANVAS_GRID_REBASE_MIN_SCALE
    || scale > CANVAS_GRID_REBASE_MAX_SCALE;
  const targetSize = resolveCanvasGridPattern(gap, x, y, safeZoom).size;
  return {
    tx: normalizeOffset(x - scale * anchor.pattern.x, targetSize) - targetSize,
    ty: normalizeOffset(y - scale * anchor.pattern.y, targetSize) - targetSize,
    scale,
    needsRebase,
  };
}

function applySettledGridStyle(element: HTMLDivElement, pattern: CanvasGridPattern): void {
  element.style.setProperty('--canvas-grid-size', `${pattern.size}px`);
  element.style.setProperty('--canvas-grid-x', `${pattern.x}px`);
  element.style.setProperty('--canvas-grid-y', `${pattern.y}px`);
  element.style.transform = 'translate3d(0px, 0px, 0px)';
}

export const CanvasGridBackground = memo(({ gap }: CanvasGridBackgroundProps) => {
  const store = useReactFlowStoreApi().viewportStore;
  const layerRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<CanvasGridAnchor | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const settleAt = (element: HTMLDivElement, x: number, y: number, zoom: number) => {
    const pattern = resolveCanvasGridPattern(gap, x, y, zoom);
    anchorRef.current = { zoom, pattern };
    applySettledGridStyle(element, pattern);
  };

  useLayoutEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const [x, y, zoom] = store.getState().transform;
    settleAt(layer, x, y, zoom);
  }, [gap, store]);

  useEffect(() => {
    let last = store.getState().transform;
    const clearSettle = () => {
      if (settleTimerRef.current !== null) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    };

    const unsubscribe = store.subscribe((state) => {
      const next = state.transform;
      if (next === last || (next[0] === last[0] && next[1] === last[1] && next[2] === last[2])) {
        return;
      }
      last = next;
      const layer = layerRef.current;
      if (!layer) return;

      const [x, y, zoom] = next;
      const anchor = anchorRef.current;
      if (!anchor) {
        settleAt(layer, x, y, zoom);
        return;
      }

      const gridTransform = resolveCanvasGridTransform(anchor, gap, x, y, zoom);
      if (gridTransform.needsRebase) {
        settleAt(layer, x, y, zoom);
        clearSettle();
        return;
      }

      layer.style.transform = gridTransform.scale === 1
        ? `translate3d(${gridTransform.tx}px, ${gridTransform.ty}px, 0px)`
        : `translate3d(${gridTransform.tx}px, ${gridTransform.ty}px, 0px) scale(${gridTransform.scale})`;
      clearSettle();
      // Pure panning keeps scale === 1 and wraps modulo tile size, so no post-gesture settle repaint is needed.
      if (gridTransform.scale === 1) {
        return;
      }
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null;
        const target = layerRef.current;
        if (!target) return;
        const [sx, sy, sz] = store.getState().transform;
        settleAt(target, sx, sy, sz);
      }, CANVAS_GRID_SETTLE_DELAY_MS);
    });

    return () => {
      clearSettle();
      unsubscribe();
    };
  }, [gap, store]);

  return (
    <div className="canvas-grid-background" aria-hidden="true">
      <div ref={layerRef} className="canvas-grid-background__layer" />
    </div>
  );
});

CanvasGridBackground.displayName = 'CanvasGridBackground';
