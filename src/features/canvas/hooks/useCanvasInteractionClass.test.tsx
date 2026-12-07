// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import {
  CANVAS_DRAGGING_CLASS,
  CANVAS_INTERACTING_CLASS,
  CANVAS_VIEWPORT_MOVING_CLASS,
  useCanvasInteractionClass,
  type CanvasInteractionKind,
} from './useCanvasInteractionClass';

describe('useCanvasInteractionClass', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useCanvasImageQualityStore.getState().setInteractionActive(false);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useCanvasImageQualityStore.getState().setInteractionActive(false);
    vi.unstubAllGlobals();
  });

  it('toggles interaction classes imperatively without re-rendering the host component', () => {
    let renderCount = 0;
    let controls: {
      setInteractionKind: (kind: CanvasInteractionKind, active: boolean) => void;
      resetInteractions: () => void;
    } | null = null;

    function Host() {
      renderCount += 1;
      const { interactionContainerRef, setInteractionKind, resetInteractions } = useCanvasInteractionClass();
      controls = { setInteractionKind, resetInteractions };
      return <div ref={interactionContainerRef} data-testid="canvas-shell" />;
    }

    act(() => {
      root.render(<Host />);
    });

    const shell = container.querySelector<HTMLDivElement>('[data-testid="canvas-shell"]');
    expect(shell).not.toBeNull();
    expect(renderCount).toBe(1);
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(false);
    expect(shell?.classList.contains(CANVAS_VIEWPORT_MOVING_CLASS)).toBe(false);

    // Pan / zoom sets both interacting and viewport-moving classes.
    act(() => {
      controls?.setInteractionKind('moving', true);
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(true);
    expect(shell?.classList.contains(CANVAS_VIEWPORT_MOVING_CLASS)).toBe(true);
    expect(useCanvasImageQualityStore.getState().isInteractionActive).toBe(true);
    expect(renderCount).toBe(1);

    act(() => {
      controls?.setInteractionKind('moving', false);
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(false);
    expect(shell?.classList.contains(CANVAS_VIEWPORT_MOVING_CLASS)).toBe(false);
    expect(useCanvasImageQualityStore.getState().isInteractionActive).toBe(false);
    expect(renderCount).toBe(1);

    // Node drag with overlapping auto-pan keeps canvas-interacting and canvas-dragging active without viewport-moving.
    act(() => {
      controls?.setInteractionKind('dragging', true);
      controls?.setInteractionKind('moving', true);
      controls?.setInteractionKind('moving', false);
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(true);
    expect(shell?.classList.contains(CANVAS_DRAGGING_CLASS)).toBe(true);
    expect(shell?.classList.contains(CANVAS_VIEWPORT_MOVING_CLASS)).toBe(false);
    expect(useCanvasImageQualityStore.getState().isInteractionActive).toBe(true);

    act(() => {
      controls?.setInteractionKind('dragging', false);
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(false);
    expect(shell?.classList.contains(CANVAS_DRAGGING_CLASS)).toBe(false);
    expect(useCanvasImageQualityStore.getState().isInteractionActive).toBe(false);

    // Resize toggles canvas-interacting and restores on end without any host re-render.
    act(() => {
      controls?.setInteractionKind('resizing', true);
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(true);
    expect(shell?.classList.contains(CANVAS_VIEWPORT_MOVING_CLASS)).toBe(false);

    act(() => {
      controls?.setInteractionKind('resizing', false);
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(false);
    expect(renderCount).toBe(1);
  });

  it('resets stuck dragging/resizing on window pointerup, pointercancel, and blur without clearing moving', () => {
    let controls: {
      setInteractionKind: (kind: CanvasInteractionKind, active: boolean) => void;
    } | null = null;

    function Host() {
      const { interactionContainerRef, setInteractionKind } = useCanvasInteractionClass();
      controls = { setInteractionKind };
      return <div ref={interactionContainerRef} data-testid="canvas-shell" />;
    }

    act(() => {
      root.render(<Host />);
    });

    const shell = container.querySelector<HTMLDivElement>('[data-testid="canvas-shell"]');
    expect(shell).not.toBeNull();

    // Dragging stuck without onNodeDragStop -> cleared by window pointerup.
    act(() => {
      controls?.setInteractionKind('dragging', true);
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(true);
    expect(shell?.classList.contains(CANVAS_DRAGGING_CLASS)).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('pointerup'));
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(false);
    expect(shell?.classList.contains(CANVAS_DRAGGING_CLASS)).toBe(false);
    expect(useCanvasImageQualityStore.getState().isInteractionActive).toBe(false);

    // Resizing stuck -> cleared by window pointercancel.
    act(() => {
      controls?.setInteractionKind('resizing', true);
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('pointercancel'));
    });
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(false);

    // Overlapping dragging + moving -> window blur clears dragging but leaves moving active.
    act(() => {
      controls?.setInteractionKind('dragging', true);
      controls?.setInteractionKind('moving', true);
    });
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(shell?.classList.contains(CANVAS_DRAGGING_CLASS)).toBe(false);
    expect(shell?.classList.contains(CANVAS_INTERACTING_CLASS)).toBe(true);
    expect(shell?.classList.contains(CANVAS_VIEWPORT_MOVING_CLASS)).toBe(true);
    expect(useCanvasImageQualityStore.getState().isInteractionActive).toBe(true);
  });
});
