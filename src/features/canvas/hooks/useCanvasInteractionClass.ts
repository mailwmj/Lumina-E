import { useCallback, useEffect, useRef } from 'react';

import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';

export type CanvasInteractionKind = 'moving' | 'dragging' | 'resizing';

export const CANVAS_INTERACTING_CLASS = 'canvas-interacting';
export const CANVAS_VIEWPORT_MOVING_CLASS = 'canvas-viewport-moving';
export const CANVAS_DRAGGING_CLASS = 'canvas-dragging';

export function useCanvasInteractionClass() {
  const interactionContainerRef = useRef<HTMLDivElement | null>(null);
  const activeKindsRef = useRef<Record<CanvasInteractionKind, boolean>>({
    moving: false,
    dragging: false,
    resizing: false,
  });
  const stateRef = useRef({ active: false, viewportMoving: false, dragging: false });

  const sync = useCallback(() => {
    const { moving, dragging, resizing } = activeKindsRef.current;
    const nextActive = moving || dragging || resizing;
    const nextViewportMoving = moving && !dragging && !resizing;
    const el = interactionContainerRef.current;
    if (nextViewportMoving !== stateRef.current.viewportMoving) {
      stateRef.current.viewportMoving = nextViewportMoving;
      el?.classList.toggle(CANVAS_VIEWPORT_MOVING_CLASS, nextViewportMoving);
    }
    if (dragging !== stateRef.current.dragging) {
      stateRef.current.dragging = dragging;
      el?.classList.toggle(CANVAS_DRAGGING_CLASS, dragging);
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

  useEffect(() => {
    const clearPointerInteractions = () => {
      if (!activeKindsRef.current.dragging && !activeKindsRef.current.resizing) return;
      activeKindsRef.current.dragging = false;
      activeKindsRef.current.resizing = false;
      sync();
    };
    window.addEventListener('pointerup', clearPointerInteractions, true);
    window.addEventListener('pointercancel', clearPointerInteractions, true);
    window.addEventListener('blur', clearPointerInteractions);
    return () => {
      window.removeEventListener('pointerup', clearPointerInteractions, true);
      window.removeEventListener('pointercancel', clearPointerInteractions, true);
      window.removeEventListener('blur', clearPointerInteractions);
      resetInteractions();
    };
  }, [resetInteractions, sync]);

  return { interactionContainerRef, setInteractionKind, resetInteractions };
}
