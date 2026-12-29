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

export function flushCanvasPersist(): boolean {
  if (!flushPendingCanvasPersist) return false;
  flushPendingCanvasPersist();
  return true;
}

export const pendingCanvas = createStore(() => ({ imports: 0, scheduled: false, writing: false }));
export const hasPendingImports = () => pendingCanvas.getState().imports > 0;

export function trackCanvasImport<T>(task: Promise<T>): Promise<T> {
  if (isDesktop()) return task;
  pendingCanvas.setState(({ imports }) => ({ imports: imports + 1 }));
  return task.finally(() => pendingCanvas.setState(({ imports }) => ({ imports: imports - 1 })));
}
