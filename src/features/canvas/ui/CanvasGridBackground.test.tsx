// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storeState = vi.hoisted(() => {
  type Transform = [number, number, number];
  type Listener = (state: { transform: Transform }) => void;
  const listeners = new Set<Listener>();
  const state: { transform: Transform } = { transform: [0, 0, 1] };
  return {
    store: {
      getState: () => state,
      subscribe: (listener: Listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    setTransform(next: Transform) {
      state.transform = next;
      for (const listener of listeners) {
        listener(state);
      }
    },
    reset() {
      state.transform = [0, 0, 1];
      listeners.clear();
    },
  };
});

vi.mock('@xyflow/react', () => ({
  useStoreApi: () => storeState.store,
}));

import {
  CANVAS_GRID_SETTLE_DELAY_MS,
  CanvasGridBackground,
  resolveCanvasGridPattern,
  resolveCanvasGridTransform,
} from './CanvasGridBackground';

describe('resolveCanvasGridPattern', () => {
  it('matches the reference grid at the default viewport', () => {
    expect(resolveCanvasGridPattern(72, 0, 0, 1)).toEqual({
      size: 72,
      x: 0,
      y: 0,
    });
  });

  it('scales the spacing and normalizes negative viewport offsets', () => {
    const pattern = resolveCanvasGridPattern(72, -800, -640, 1.8);

    expect(pattern.size).toBeCloseTo(129.6);
    expect(pattern.x).toBeCloseTo(107.2);
    expect(pattern.y).toBeCloseTo(8);
  });
});

describe('resolveCanvasGridTransform', () => {
  it('keeps tile origins aligned modulo target tile size without rebasing inside safe scale bounds', () => {
    const anchor = {
      zoom: 0.5,
      pattern: resolveCanvasGridPattern(72, -40, 25, 0.5),
    };
    const next = resolveCanvasGridTransform(anchor, 72, -310, 145, 2);
    const targetSize = 72 * 2;

    expect(next.needsRebase).toBe(false);
    expect(next.scale).toBeCloseTo(4);
    expect(next.tx).toBeGreaterThanOrEqual(-targetSize);
    expect(next.tx).toBeLessThan(0);
    expect(next.ty).toBeGreaterThanOrEqual(-targetSize);
    expect(next.ty).toBeLessThan(0);

    const effectiveX = (((next.tx + next.scale * anchor.pattern.x) % targetSize) + targetSize) % targetSize;
    const expectedX = (((-310) % targetSize) + targetSize) % targetSize;
    expect(effectiveX).toBeCloseTo(expectedX, 6);
  });

  it('requests a rebase when continuous zoom crosses overscan limits', () => {
    const anchor = {
      zoom: 2,
      pattern: resolveCanvasGridPattern(72, 0, 0, 2),
    };

    expect(resolveCanvasGridTransform(anchor, 72, 0, 0, 0.5).needsRebase).toBe(true);
    expect(resolveCanvasGridTransform(anchor, 72, 0, 0, 10).needsRebase).toBe(true);
  });
});

describe('CanvasGridBackground', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    storeState.reset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('only updates transform during pan/zoom and repaints background size/position after settling', () => {
    act(() => {
      root.render(<CanvasGridBackground gap={72} />);
    });

    const layer = container.querySelector<HTMLDivElement>('.canvas-grid-background__layer');
    expect(layer).not.toBeNull();
    expect(layer?.style.getPropertyValue('--canvas-grid-size')).toBe('72px');
    expect(layer?.style.getPropertyValue('--canvas-grid-x')).toBe('0px');
    expect(layer?.style.getPropertyValue('--canvas-grid-y')).toBe('0px');
    expect(layer?.style.transform).toBe('translate3d(0px, 0px, 0px)');

    // Pan and zoom continuously: CSS background vars must stay untouched.
    act(() => {
      storeState.setTransform([-120, -45, 1.5]);
      storeState.setTransform([-240, -90, 2]);
    });

    expect(layer?.style.getPropertyValue('--canvas-grid-size')).toBe('72px');
    expect(layer?.style.getPropertyValue('--canvas-grid-x')).toBe('0px');
    expect(layer?.style.getPropertyValue('--canvas-grid-y')).toBe('0px');
    expect(layer?.style.transform).toContain('scale(2)');

    // Still interacting before settle delay elapses.
    act(() => {
      vi.advanceTimersByTime(CANVAS_GRID_SETTLE_DELAY_MS - 10);
    });
    expect(layer?.style.getPropertyValue('--canvas-grid-size')).toBe('72px');

    // After settling, background size/position update once to the new zoom and transform resets.
    act(() => {
      vi.advanceTimersByTime(20);
    });
    const expected = resolveCanvasGridPattern(72, -240, -90, 2);
    expect(layer?.style.getPropertyValue('--canvas-grid-size')).toBe(`${expected.size}px`);
    expect(layer?.style.getPropertyValue('--canvas-grid-x')).toBe(`${expected.x}px`);
    expect(layer?.style.getPropertyValue('--canvas-grid-y')).toBe(`${expected.y}px`);
    expect(layer?.style.transform).toBe('translate3d(0px, 0px, 0px)');
  });

  it('immediately rebases when zooming far out across the overscan threshold to prevent edge gaps', () => {
    act(() => {
      root.render(<CanvasGridBackground gap={72} />);
    });

    const layer = container.querySelector<HTMLDivElement>('.canvas-grid-background__layer');
    expect(layer?.style.getPropertyValue('--canvas-grid-size')).toBe('72px');

    act(() => {
      storeState.setTransform([-50, 30, 0.25]);
    });

    const expected = resolveCanvasGridPattern(72, -50, 30, 0.25);
    expect(layer?.style.getPropertyValue('--canvas-grid-size')).toBe(`${expected.size}px`);
    expect(layer?.style.getPropertyValue('--canvas-grid-x')).toBe(`${expected.x}px`);
    expect(layer?.style.getPropertyValue('--canvas-grid-y')).toBe(`${expected.y}px`);
    expect(layer?.style.transform).toBe('translate3d(0px, 0px, 0px)');
  });
});
