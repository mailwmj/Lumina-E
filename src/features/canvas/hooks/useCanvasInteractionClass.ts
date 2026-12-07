import { useCallback, useEffect, useRef } from 'react';

import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';

export type CanvasInteractionKind = 'moving' | 'dragging' | 'resizing';

export const CANVAS_INTERACTING_CLASS = 'canvas-interacting';
export const CANVAS_VIEWPORT_MOVING_CLASS = 'canvas-viewport-moving';

export function useCanvasInteractionClass() {
  const interactionContainerRef = useRef<HTMLDivElement | null>(null);
  const activeKindsRef = useRef<Record<CanvasInteractionKind, boolean>>({
    moving: false,
    dragging: false,
    resizing: false,
  });
  const stateRef = useRef({ active: false, viewportMoving: false });

  const sync = useCallback(() => {
    const { moving, dragging, resizing } = activeKindsRef.current;
    const nextActive = moving || dragging || resizing;
    const nextViewportMoving = moving && !dragging && !resizing;
    const el = interactionContainerRef.current;
    if (nextViewportMoving !== stateRef.current.viewportMoving) {
      stateRef.current.viewportMoving = nextViewportMoving;
      el?.classList.toggle(CANVAS_VIEWPORT_MOVING_CLASS, nextViewportMoving);
    }
    if (nextActive !== stateRef.current.active) {
      stateRef.current.active = nextActive;
      el?.classList.toggle(CANVAS_INTERACTING_CLASS, nextActive);
      useCanvasImageQualityStore.getState().setInteractionActive(nextActive);
    }
  }, []);

  const setInteractionKind = useCallback((kind: CanvasInteractionKind, active: boolean) => {
    if (activeKindsRef.current[kind] === active) return;
    activeKindsRef.current[kind] = active;
    sync();
  }, [sync]);

  const resetInteractions = useCallback(() => {
    activeKindsRef.current = { moving: false, dragging: false, resizing: false };
    sync();
  }, [sync]);

  useEffect(() => resetInteractions, [resetInteractions]);

  return { interactionContainerRef, setInteractionKind, resetInteractions };
}
