import { useSyncExternalStore } from 'react';

// One WebGL viewer at a time: opening a second result closes the first so the page
// never holds two live contexts.
let activeNodeId: string | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getActiveModel3dViewerNodeId(): string | null {
  return activeNodeId;
}

export function openModel3dViewer(nodeId: string): void {
  if (activeNodeId === nodeId) return;
  activeNodeId = nodeId;
  emit();
}

export function closeModel3dViewer(nodeId?: string): void {
  if (nodeId && activeNodeId !== nodeId) return;
  if (activeNodeId === null) return;
  activeNodeId = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useActiveModel3dViewerNodeId(): string | null {
  return useSyncExternalStore(subscribe, getActiveModel3dViewerNodeId, () => null);
}
