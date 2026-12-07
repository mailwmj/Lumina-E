// Bench-only render instrumentation. Counts React component renders per node /
// edge component and per frame. The modules are swapped in for Canvas.tsx's
// './nodes' and './edges' imports by a Vite plugin in bench/canvas-drag/vite.config.ts,
// so src/ is never touched. Production React's built-in <Profiler> onRender is a
// no-op in production builds, which is why this counts at the component boundary.
import { Profiler, memo, createElement, type ComponentType } from 'react';

export interface RenderRecord {
  key: string;
  t: number;
}

declare const __BENCH_PROFILE__: boolean;

export interface ProfilerRecord {
  key: string;
  phase: 'mount' | 'update' | 'nested-update';
  actualDuration: number;
  t: number;
}

export const renderRecords: RenderRecord[] = [];
export const profilerRecords: ProfilerRecord[] = [];
let recording = true;
const MAX_RECORDS = 400_000;

export function recordRender(key: string): void {
  if (!recording || renderRecords.length >= MAX_RECORDS) return;
  renderRecords.push({ key, t: performance.now() });
}

export function resetRenderRecords(): void {
  renderRecords.length = 0;
  profilerRecords.length = 0;
}

/**
 * Wraps a node/edge component so each render is counted. The extra memo layer
 * compares props exactly like the inner memo does, so bail-out behaviour and
 * render frequency stay the same as in the app.
 */
export function instrumentComponent(key: string, component: ComponentType<never>) {
  const render = (props: never) => {
    recordRender(key);
    return createElement(component as ComponentType<never>, props);
  };
  // With React's profiling build (<Profiler> is a no-op in production React)
  // this also captures the subtree render duration for the component.
  const Instrumented = __BENCH_PROFILE__
    ? (props: never) => {
      recordRender(key);
      return createElement(
      Profiler,
      {
        id: key,
        onRender: (id: string, phase: ProfilerRecord['phase'], actualDuration: number) => {
          profilerRecords.push({ key: id, phase, actualDuration, t: performance.now() });
          if (profilerRecords.length > 200_000) profilerRecords.splice(0, 100_000);
        },
      },
      createElement(component as ComponentType<never>, props)
      );
    }
    : render;
  const compare = (component as unknown as { compare?: (prev: never, next: never) => boolean }).compare;
  return compare ? memo(Instrumented, compare) : memo(Instrumented);
}
