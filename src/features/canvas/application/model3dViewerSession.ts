import { useSyncExternalStore } from 'react';

export interface Model3dViewerSession {
  nodeId: string;
  projectId: string | null;
  /** Monotonic token: a stale capture cannot match a newer session. */
  seq: number;
}

// One WebGL viewer at a time: opening a second result closes the first so the page
// never holds two live contexts.
let session: Model3dViewerSession | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getModel3dViewerSession(): Model3dViewerSession | null {
  return session;
}

export function openModel3dViewerSession(nodeId: string, projectId: string | null): Model3dViewerSession {
  seq += 1;
  session = { nodeId, projectId, seq };
  emit();
  return session;
}

export function closeModel3dViewerSession(nodeId?: string): void {
  if (!session) return;
  if (nodeId && session.nodeId !== nodeId) return;
  session = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useModel3dViewerSession(): Model3dViewerSession | null {
  return useSyncExternalStore(subscribe, getModel3dViewerSession, () => null);
}
