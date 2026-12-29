import { getViewportForBounds, useReactFlow, useReactFlowStoreApi, type Viewport } from '@xyflow/react';
import { useCallback, useEffect, useRef } from 'react';

import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import { collectAgentNodeIds } from '@/features/agent/application/referenceContext';
import { useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import { fitViewPadding } from '@/features/canvas/application/fitViewPadding';
import { resolveCanvasNodeRects } from '@/features/canvas/application/imageResultPlacement';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';

const REVEAL_DELAY_MS = 180;

function isActiveThread(threadId: string) {
  const { panelOpen, activeThreadId } = useAgentUiStore.getState();
  return panelOpen && activeThreadId === threadId;
}

export function useAgentCanvasCamera(threadId: string, busy: boolean, messages: readonly CanvasAgentUIMessage[]) {
  const { getViewport, setViewport } = useReactFlow();
  const { optionsStore, viewportStore } = useReactFlowStoreApi();
  const seen = useRef<Set<string> | null>(null);
  const pending = useRef(new Set<string>());
  const startView = useRef<Viewport | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const transition = useRef<Promise<boolean> | null>(null);

  const cancel = useCallback(() => {
    window.clearTimeout(timer.current);
    pending.current.clear();
    startView.current = null;
    if (transition.current) {
      transition.current = null;
      // Setting the current transform without a duration interrupts React Flow's running tween.
      void setViewport(getViewport());
    }
  }, [getViewport, setViewport]);

  useEffect(() => {
    const interrupt = (event: Event) => {
      if (event.target instanceof Node && optionsStore.getState().domNode?.contains(event.target)) cancel();
    };
    const unsubscribe = useAgentUiStore.subscribe(() => {
      if (!isActiveThread(threadId)) cancel();
    });
    document.addEventListener('pointerdown', interrupt, true);
    document.addEventListener('wheel', interrupt, true);
    document.addEventListener('input', interrupt, true);
    return () => {
      cancel();
      unsubscribe();
      document.removeEventListener('pointerdown', interrupt, true);
      document.removeEventListener('wheel', interrupt, true);
      document.removeEventListener('input', interrupt, true);
    };
  }, [cancel, optionsStore, threadId]);

  const frame = useCallback((ids: readonly string[], automatic: boolean) => {
    const { width, height } = viewportStore.getState();
    const { minZoom, domNode } = optionsStore.getState();
    if (!width || !height || !isActiveThread(threadId)) return;
    const canvas = useCanvasStore.getState();
    const view = getViewport();
    if (automatic) {
      const initial = startView.current;
      if (!initial || initial.x !== view.x || initial.y !== view.y || initial.zoom !== view.zoom
        || document.hidden || canvas.imageViewer.isOpen || canvas.activeToolDialog
        || useCanvasImageQualityStore.getState().isInteractionActive
        || domNode?.contains(document.activeElement) && document.activeElement?.matches('input,textarea,[contenteditable="true"]')
      ) return;
    }

    const rects = resolveCanvasNodeRects(canvas.nodes, canvas.edges);
    const targets = ids.flatMap((id) => rects.get(id) ?? []);
    if (!targets.length) return;
    const x = Math.min(...targets.map((rect) => rect.x));
    const y = Math.min(...targets.map((rect) => rect.y));
    const right = Math.max(...targets.map((rect) => rect.x + rect.width));
    const bottom = Math.max(...targets.map((rect) => rect.y + rect.height));
    if (automatic && x * view.zoom + view.x >= 16 && right * view.zoom + view.x <= width - 16
      && y * view.zoom + view.y >= 16 && bottom * view.zoom + view.y <= height - 16) return;

    const maxZoom = automatic ? Math.min(1, view.zoom) : 1;
    const target = getViewportForBounds({ x, y, width: right - x, height: bottom - y }, width, height, minZoom, maxZoom, fitViewPadding(0.18));
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 320;
    const moving = setViewport(target, { duration, interpolate: 'linear' });
    transition.current = moving;
    void moving.finally(() => {
      if (transition.current === moving) transition.current = null;
    });
  }, [getViewport, optionsStore, setViewport, threadId, viewportStore]);

  useEffect(() => {
    if (busy && isActiveThread(threadId)) startView.current = getViewport();
  }, [busy, getViewport, threadId]);

  useEffect(() => {
    const ids = collectAgentNodeIds(messages);
    if (!seen.current) {
      seen.current = new Set(ids);
      return;
    }
    const fresh = new Set(ids.filter((id) => !seen.current!.has(id)));
    fresh.forEach((id) => seen.current!.add(id));
    if (!fresh.size || !startView.current) return;
    for (const node of useCanvasStore.getState().nodes) {
      if (!fresh.has(node.id)) continue;
      if (node.data.workflowGroup === true || node.type === CANVAS_NODE_TYPES.exportImage
        || node.type === CANVAS_NODE_TYPES.exportVideo) pending.current.add(node.id);
    }
    if (!pending.current.size) return;
    // Coalesce parallel batches. The final tool output repeats the same IDs as its progress updates.
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      frame([...pending.current], true);
      pending.current.clear();
      startView.current = null;
    }, REVEAL_DELAY_MS);
  }, [messages, frame]);

  const revealGroup = useCallback((ids: readonly string[]) => {
    cancel();
    frame(ids, false);
  }, [cancel, frame]);

  const locate = useCallback((nodeId: string) => {
    const canvas = useCanvasStore.getState();
    if (!isActiveThread(threadId) || !canvas.nodes.some((node) => node.id === nodeId)) return;
    canvas.onNodesChange(canvas.nodes.map((item) => ({ id: item.id, type: 'select' as const, selected: item.id === nodeId })));
    canvas.setSelectedNode(nodeId);
    revealGroup([nodeId]);
  }, [revealGroup, threadId]);

  return { revealGroup, locate };
}
