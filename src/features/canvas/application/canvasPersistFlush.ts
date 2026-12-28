import { createStore } from 'zustand/vanilla';
import { isDesktop } from '@/platform/runtime';

let flushPendingCanvasPersist: (() => void) | null = null;

export function registerCanvasPersistFlush(flush: () => void): () => void {
  flushPendingCanvasPersist = flush;
  return () => {
    if (flushPendingCanvasPersist === flush) {
      flushPendingCanvasPersist = null;
    }
  };
}

export function flushCanvasPersist(): void {
  flushPendingCanvasPersist?.();
}

export const pendingImports = createStore(() => ({ count: 0 }));
export const hasPendingImports = () => pendingImports.getState().count > 0;

export function trackCanvasImport<T>(task: Promise<T>): Promise<T> {
  if (isDesktop()) return task;
  pendingImports.setState(({ count }) => ({ count: count + 1 }));
  return task.finally(() => pendingImports.setState(({ count }) => ({ count: count - 1 })));
}
