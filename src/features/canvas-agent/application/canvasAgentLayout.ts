import { VIDEO_GENERATION_DEFAULT_WIDTH } from '@/features/canvas/application/textGenerationLayout';
import type { Viewport } from '@xyflow/react';

import { rectsCollide, type CanvasRect } from '@/features/canvas/application/imageResultPlacement';
import {
  CANVAS_NODE_TYPES,
  DEFAULT_NODE_WIDTH,
  type CanvasNode,
  type CanvasNodeType,
} from '@/features/canvas/domain/canvasNodes';

export interface CanvasAgentLayoutItem {
  key: string;
  width?: number;
  height?: number;
  nodeType?: CanvasNodeType;
}

export interface CanvasAgentLayoutPlacement {
  key: string;
  position: { x: number; y: number };
  width: number;
  height: number;
}

export const COLUMN_GAP = 160;
export const ROW_GAP = 72;
const EMPTY_CANVAS_ORIGIN = { x: 120, y: 120 };

export interface AgentCanvasViewport {
  currentViewport: Viewport;
  canvasViewportSize: { width: number; height: number };
}

/** Find a free column near the current view without letting distant nodes expand its bounds. */
export function resolveAgentColumnOrigin(
  obstacles: readonly CanvasRect[],
  items: readonly { width: number; height: number }[],
  { currentViewport, canvasViewportSize }: AgentCanvasViewport,
) {
  if (!canvasViewportSize.width || !canvasViewportSize.height) {
    return obstacles.length ? {
      x: Math.max(...obstacles.map((rect) => rect.x + rect.width)) + COLUMN_GAP,
      y: Math.min(...obstacles.map((rect) => rect.y)),
    } : EMPTY_CANVAS_ORIGIN;
  }
  const size = {
    width: Math.max(...items.map((item) => item.width)),
    height: items.reduce((total, item) => total + item.height, 0) + ROW_GAP * (items.length - 1),
  };
  const { x, y, zoom } = currentViewport;
  const origin = {
    x: Math.round((canvasViewportSize.width / 2 - x) / zoom - size.width / 2),
    y: Math.round((canvasViewportSize.height / 2 - y) / zoom - size.height / 2),
  };
  // Slide in each cardinal direction until the entire column fits. Prefer growing down on a tie.
  const candidates = [
    (rect: CanvasRect) => ({ x: origin.x, y: rect.y + rect.height + ROW_GAP }),
    (rect: CanvasRect) => ({ x: rect.x + rect.width + COLUMN_GAP, y: origin.y }),
    (rect: CanvasRect) => ({ x: origin.x, y: rect.y - size.height - ROW_GAP }),
    (rect: CanvasRect) => ({ x: rect.x - size.width - COLUMN_GAP, y: origin.y }),
  ].map((advance) => {
    let position = origin;
    for (;;) {
      const candidate = { ...position, ...size };
      const blocker = obstacles.find((rect) => rectsCollide(candidate, rect));
      if (!blocker) return position;
      position = advance(blocker);
    }
  });
  const distance = (point: typeof origin) => Math.hypot(point.x - origin.x, point.y - origin.y);
  return candidates.sort((left, right) => distance(left) - distance(right))[0];
}

export function resolveCanvasAgentColumnLayout(
  nodes: readonly CanvasNode[],
  items: readonly CanvasAgentLayoutItem[],
  anchor?: { x: number; y: number }
): CanvasAgentLayoutPlacement[] {
  if (items.length === 0) {
    return [];
  }

  const measuredNodes = anchor ? [] : nodes.map((node) => ({
    x: node.position.x,
    y: node.position.y,
    width: resolveNodeWidth(node),
    height: resolveNodeHeight(node),
  }));
  const columnX = anchor?.x ?? (
    measuredNodes.length > 0
      ? Math.max(...measuredNodes.map((node) => node.x + node.width)) + COLUMN_GAP
      : EMPTY_CANVAS_ORIGIN.x
  );
  let nextY = anchor?.y ?? (
    measuredNodes.length > 0
      ? Math.min(...measuredNodes.map((node) => node.y))
      : EMPTY_CANVAS_ORIGIN.y
  );

  return items.map((item) => {
    const estimated = estimateCanvasAgentNodeSize(item.nodeType);
    const width = normalizeDimension(item.width, estimated.width);
    const height = normalizeDimension(item.height, estimated.height);
    const placement = {
      key: item.key,
      position: { x: columnX, y: nextY },
      width,
      height,
    };
    nextY += height + ROW_GAP;
    return placement;
  });
}

function resolveNodeWidth(node: CanvasNode): number {
  return normalizeDimension(
    node.measured?.width ?? node.width,
    estimateCanvasAgentNodeSize(node.type).width
  );
}

function resolveNodeHeight(node: CanvasNode): number {
  return normalizeDimension(
    node.measured?.height ?? node.height,
    estimateCanvasAgentNodeSize(node.type).height
  );
}

function normalizeDimension(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 1
    ? Math.round(value)
    : fallback;
}

function estimateCanvasAgentNodeSize(nodeType?: CanvasNodeType): {
  width: number;
  height: number;
} {
  if (
    nodeType === CANVAS_NODE_TYPES.imageEdit
    || nodeType === CANVAS_NODE_TYPES.textGeneration
    || nodeType === CANVAS_NODE_TYPES.storyboardGen
  ) {
    return { width: 520, height: 380 };
  }
  if (nodeType === CANVAS_NODE_TYPES.autoVideo) {
    return { width: VIDEO_GENERATION_DEFAULT_WIDTH, height: 360 };
  }
  if (
    nodeType === CANVAS_NODE_TYPES.videoFrame
    || nodeType === CANVAS_NODE_TYPES.videoSingle
    || nodeType === CANVAS_NODE_TYPES.sd2VideoGen
  ) {
    return { width: 520, height: 360 };
  }
  if (nodeType === CANVAS_NODE_TYPES.textAnnotation) {
    return { width: 320, height: 180 };
  }
  return { width: DEFAULT_NODE_WIDTH, height: 220 };
}
