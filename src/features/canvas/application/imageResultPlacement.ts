import {
  CANVAS_NODE_TYPES,
  DEFAULT_NODE_WIDTH,
  type CanvasEdge,
  type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import { resolveTextGenerationLayout, VIDEO_GENERATION_DEFAULT_WIDTH } from './textGenerationLayout';

export interface ImageResultBatchSize {
  width: number;
  height: number;
}

export interface ImageResultBatchPlacementInput {
  sourceNodeId: string;
  nodes: readonly CanvasNode[];
  /** Identifies the source's earlier outputs, which a new batch may stack below. */
  edges: readonly Pick<CanvasEdge, 'source' | 'target' | 'data'>[];
  resultSize: ImageResultBatchSize;
  resultCount: number;
}

export interface CanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Horizontal distance from the source node, leaving room for the visible connection. */
export const IMAGE_RESULT_SOURCE_GAP = 72;
/** Distance between results of one batch; smaller than the batch gap so a batch reads as a unit. */
export const IMAGE_RESULT_ITEM_GAP = 16;
/** Minimum clearance between a new batch and any existing node, including earlier batches. */
export const IMAGE_RESULT_BATCH_GAP = 48;

const FALLBACK_ORIGIN = { x: 100, centerY: 100 };

function resolveNodeSize(node: CanvasNode, hasImageContext: boolean, hasTextContext: boolean): ImageResultBatchSize {
  const styleWidth = typeof node.style?.width === 'number' ? node.style.width : null;
  const styleHeight = typeof node.style?.height === 'number' ? node.style.height : null;
  const declaredWidth = typeof node.width === 'number' ? node.width : null;
  const declaredHeight = typeof node.height === 'number' ? node.height : null;

  // A submission can create its outputs before React Flow measures the editor.
  const isVideo = node.type === CANVAS_NODE_TYPES.autoVideo;
  const initial = node.type === CANVAS_NODE_TYPES.imageEdit || isVideo
    ? resolveTextGenerationLayout({
      hasImageContext: hasImageContext || (isVideo && !!node.data.workflowImageNodeId),
      hasTextContext, hasResult: false,
    })
    : { width: DEFAULT_NODE_WIDTH, height: 200 };
  return {
    width: node.measured?.width ?? declaredWidth ?? styleWidth ?? (isVideo ? VIDEO_GENERATION_DEFAULT_WIDTH : initial.width),
    height: node.measured?.height ?? declaredHeight ?? styleHeight ?? initial.height,
  };
}

function resolveAbsolutePosition(
  node: CanvasNode,
  nodesById: ReadonlyMap<string, CanvasNode>
): { x: number; y: number } {
  let x = node.position.x;
  let y = node.position.y;
  let parentId = node.parentId;
  const visited = new Set<string>();

  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = nodesById.get(parentId);
    if (!parent) {
      break;
    }
    x += parent.position.x;
    y += parent.position.y;
    parentId = parent.parentId;
  }

  return { x, y };
}

export function resolveCanvasNodeRects(
  nodes: readonly CanvasNode[],
  edges: readonly Pick<CanvasEdge, 'source' | 'target' | 'data'>[],
): Map<string, CanvasRect> {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const withImages = new Set<string>();
  const withText = new Set<string>();
  for (const edge of edges) {
    if (edge.data?.valueType === 'text') withText.add(edge.target);
    else withImages.add(edge.target);
  }
  return new Map(nodes.map((node) => [node.id, {
    ...resolveAbsolutePosition(node, nodesById),
    ...resolveNodeSize(node, withImages.has(node.id), withText.has(node.id)),
  }]));
}

export function rectsCollide(left: CanvasRect, right: CanvasRect): boolean {
  return (
    left.x < right.x + right.width + IMAGE_RESULT_BATCH_GAP
    && left.x + left.width + IMAGE_RESULT_BATCH_GAP > right.x
    && left.y < right.y + right.height + IMAGE_RESULT_BATCH_GAP
    && left.y + left.height + IMAGE_RESULT_BATCH_GAP > right.y
  );
}

export function resolveImageResultGrid(resultCount: number, size: ImageResultBatchSize) {
  // 1 result: single slot; 2: vertical comparison strip; 3-4: 2x2 grid.
  const columns = resultCount > 2 ? 2 : 1;
  const rows = Math.ceil(resultCount / columns);
  return {
    columns,
    block: {
      width: columns * size.width + (columns - 1) * IMAGE_RESULT_ITEM_GAP,
      height: rows * size.height + (rows - 1) * IMAGE_RESULT_ITEM_GAP,
    },
  };
}

interface PlacementObstacle extends CanvasRect {
  /** Earlier outputs of the same source; a new batch may stack past them, never past others. */
  owned: boolean;
}

/**
 * Lowest bottom edge a block in the column at `columnX` may reach: the top of the nearest
 * foreign node below the source within the source-to-column span, i.e. the next workflow row.
 */
function resolveRowLimit(
  source: CanvasRect,
  columnX: number,
  obstacles: readonly PlacementObstacle[]
): number {
  const sourceBottom = source.y + source.height;
  return obstacles.reduce((limit, obstacle) => (
    !obstacle.owned
    && obstacle.y >= sourceBottom
    && obstacle.x < columnX
    && obstacle.x + obstacle.width > source.x
      ? Math.min(limit, obstacle.y)
      : limit
  ), Number.POSITIVE_INFINITY);
}

/**
 * Finds the free spot for the whole batch block in the source's result column.
 * Repeated runs stack downward below the source's earlier outputs; the block never passes a
 * foreign node or reaches beside the next workflow row. When the column is exhausted the block
 * moves one column right. An obstacle that only clips the centered slot allows a shift of up to
 * half the block height.
 */
function resolveBatchBlockPosition(
  source: CanvasRect,
  origin: { x: number; centerY: number },
  block: ImageResultBatchSize,
  obstacles: readonly PlacementObstacle[]
): { x: number; y: number } {
  const centeredY = origin.centerY - block.height / 2;
  const maxShift = block.height / 2;
  const top = centeredY - maxShift;
  const bandObstacles = obstacles.filter((obstacle) => (
    obstacle.y + obstacle.height + IMAGE_RESULT_BATCH_GAP > top
  ));
  const candidateXs = Array.from(new Set([
    origin.x,
    ...bandObstacles
      .map((obstacle) => obstacle.x + obstacle.width + IMAGE_RESULT_BATCH_GAP)
      .filter((x) => x > origin.x),
  ])).sort((left, right) => left - right);

  for (const x of candidateXs) {
    const columnObstacles = bandObstacles.filter((obstacle) => (
      obstacle.x < x + block.width + IMAGE_RESULT_BATCH_GAP
      && obstacle.x + obstacle.width + IMAGE_RESULT_BATCH_GAP > x
    ));
    // The centered slot is always allowed so the right-most column guarantees a result.
    const bottomLimit = Math.max(
      resolveRowLimit(source, x, obstacles),
      centeredY + block.height + IMAGE_RESULT_BATCH_GAP
    );
    const passesForeignObstacle = (y: number) => columnObstacles.some((obstacle) => {
      const clearance = obstacle.y + obstacle.height + IMAGE_RESULT_BATCH_GAP;
      return !obstacle.owned && clearance <= y && clearance > centeredY + maxShift;
    });
    const candidateYs = [
      centeredY,
      ...columnObstacles.flatMap((obstacle) => [
        obstacle.y + obstacle.height + IMAGE_RESULT_BATCH_GAP,
        obstacle.y - IMAGE_RESULT_BATCH_GAP - block.height,
      ]),
    ]
      .filter((y) => (
        y >= top
        && y + block.height + IMAGE_RESULT_BATCH_GAP <= bottomLimit
        && !passesForeignObstacle(y)
      ))
      // Nearest to the centered slot first; on a tie, growing downward reads as the next run.
      .sort((left, right) => (
        Math.abs(left - centeredY) - Math.abs(right - centeredY) || right - left
      ));
    const y = candidateYs.find((candidateY) => !columnObstacles.some((obstacle) => (
      rectsCollide({ x, y: candidateY, ...block }, obstacle)
    )));
    if (y !== undefined) {
      return { x, y };
    }
  }

  // Unreachable: the last candidate lies right of every band obstacle, so its centered row is free.
  return { x: candidateXs[candidateXs.length - 1], y: centeredY };
}

/**
 * Places one generation batch to the right of its source node as a single block:
 * one result is centered on the source, two form a vertical strip, four form a 2x2 grid.
 * Later runs of the same source stack below its earlier outputs in one result column, so every
 * connection fans out from the source without crossing earlier results. Space left by deleted
 * results is reused once the whole batch fits. Existing nodes, including groups, are obstacles
 * and are never moved; the block never jumps to the left of the source.
 */
export function resolveImageResultBatchPositions({
  sourceNodeId,
  nodes,
  edges,
  resultSize,
  resultCount,
}: ImageResultBatchPlacementInput): Array<{ x: number; y: number }> {
  const safeResultCount = Math.max(0, Math.floor(resultCount));
  if (safeResultCount === 0) {
    return [];
  }

  const { columns, block } = resolveImageResultGrid(safeResultCount, resultSize);
  const rects = resolveCanvasNodeRects(nodes, edges);
  const sourceRect = rects.get(sourceNodeId);
  let blockPosition: { x: number; y: number };

  if (sourceRect) {
    const ownedIds = new Set(
      edges.filter((edge) => edge.source === sourceNodeId).map((edge) => edge.target)
    );
    const obstacles = nodes
      .filter((node) => node.id !== sourceNodeId)
      .map((node) => ({ ...rects.get(node.id)!, owned: ownedIds.has(node.id) }));
    blockPosition = resolveBatchBlockPosition(
      sourceRect,
      {
        x: sourceRect.x + sourceRect.width + IMAGE_RESULT_SOURCE_GAP,
        centerY: sourceRect.y + sourceRect.height / 2,
      },
      block,
      obstacles
    );
  } else {
    blockPosition = { x: FALLBACK_ORIGIN.x, y: FALLBACK_ORIGIN.centerY - block.height / 2 };
  }

  return Array.from({ length: safeResultCount }, (_, index) => ({
    x: Math.round(
      blockPosition.x + (index % columns) * (resultSize.width + IMAGE_RESULT_ITEM_GAP)
    ),
    y: Math.round(
      blockPosition.y + Math.floor(index / columns) * (resultSize.height + IMAGE_RESULT_ITEM_GAP)
    ),
  }));
}

export interface ResultPlacement {
  position: { x: number; y: number };
  parentId?: string;
  parentSize?: ImageResultBatchSize;
}

export function workflowSlot(value: unknown): CanvasRect | undefined {
  if (!value || typeof value !== 'object') return;
  const rect = value as CanvasRect;
  if ([rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    && rect.width > 0 && rect.height > 0) return rect;
}

/**
 * Workflow rows reserve output positions in parent coordinates. Use the free slot even
 * after the editor has been moved. Never resize an ordinary group or move earlier takes.
 */
export function resolveGenerationResultPlacements(input: ImageResultBatchPlacementInput): ResultPlacement[] {
  const { nodes, sourceNodeId, edges, resultCount, resultSize } = input;
  const source = nodes.find(n => n.id === sourceNodeId);
  const group = source?.parentId && nodes.find(n => n.id === source.parentId && n.data.workflowGroup === true);
  if (!group) return resolveImageResultBatchPositions(input).map(position => ({ position }));

  const rects = resolveCanvasNodeRects(nodes, edges);
  const parent = rects.get(group.id)!;
  const slot = workflowSlot(source.type === CANVAS_NODE_TYPES.imageEdit
    ? group.data.workflowImageSlot : group.data.workflowVideoSlot);
  const { columns, block } = resolveImageResultGrid(resultCount, resultSize);
  const obstacles = nodes.filter(n => n.id !== group.id).map(n => rects.get(n.id)!);
  const place = (x: number, y: number, parentSize: ImageResultBatchSize) => Array.from(
    { length: resultCount },
    (_, i) => ({
      parentId: group.id, parentSize,
      position: {
        x: x + i % columns * (resultSize.width + IMAGE_RESULT_ITEM_GAP),
        y: y + Math.floor(i / columns) * (resultSize.height + IMAGE_RESULT_ITEM_GAP),
      },
    }),
  );
  if (slot && block.width <= slot.width && block.height <= slot.height
    && slot.x + slot.width <= parent.width && slot.y + slot.height <= parent.height) {
    const x = Math.round(slot.x + (slot.width - block.width) / 2);
    const y = Math.round(slot.y + (slot.height - block.height) / 2);
    if (!obstacles.some(r => rectsCollide(r, { x: parent.x + x, y: parent.y + y, ...block }))) {
      return place(x, y, { width: parent.width, height: parent.height });
    }
  }

  // Reruns extend just this shot. If the extension is blocked, preserve parent-relative
  // movement outside the frame instead of covering another shot or clamping onto a sibling.
  const x = parent.width + IMAGE_RESULT_BATCH_GAP;
  const y = Math.max(68, Math.round((parent.height - block.height) / 2));
  const expanded = {
    width: x + block.width + IMAGE_RESULT_BATCH_GAP,
    height: Math.max(parent.height, y + block.height + IMAGE_RESULT_BATCH_GAP),
  };
  const clear = nodes.every(n => n.id === group.id || n.parentId === group.id
    || !rectsCollide(rects.get(n.id)!, { ...parent, ...expanded }));
  if (clear && !obstacles.some(r => rectsCollide(r, { x: parent.x + x, y: parent.y + y, ...block }))) {
    return place(x, y, expanded);
  }
  return resolveImageResultBatchPositions(input).map(p => ({
    position: { x: p.x - parent.x, y: p.y - parent.y }, parentId: group.id,
  }));
}
