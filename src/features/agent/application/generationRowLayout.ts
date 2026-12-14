import {
  COLUMN_GAP,
  ROW_GAP,
  resolveAgentColumnOrigin,
  type AgentCanvasViewport,
} from '@/features/canvas-agent/application/canvasAgentLayout';
import { resolveFittedImageNodeSize } from '@/features/canvas/application/imageNodeSizing';
import {
  IMAGE_RESULT_SOURCE_GAP,
  rectsCollide,
  resolveCanvasNodeRects,
  resolveImageResultGrid,
  type CanvasRect,
} from '@/features/canvas/application/imageResultPlacement';
import { resolveTextGenerationLayout } from '@/features/canvas/application/textGenerationLayout';
import {
  CANVAS_NODE_TYPES,
  DEFAULT_ASPECT_RATIO,
  DEFAULT_IMAGE_OUTPUT_COUNT,
  EXPORT_RESULT_NODE_DEFAULT_WIDTH,
  EXPORT_RESULT_NODE_LAYOUT_HEIGHT,
  EXPORT_RESULT_NODE_MIN_HEIGHT,
  EXPORT_RESULT_NODE_MIN_WIDTH,
  type CanvasEdge,
  type CanvasNode,
  type ImageEditNodeData,
} from '@/features/canvas/domain/canvasNodes';

export interface GenerationRowRequest {
  outputCount: number;
  aspectRatio?: string;
}

export interface GenerationRowLayoutInput {
  nodes: readonly CanvasNode[];
  edges: readonly CanvasEdge[];
  viewport: AgentCanvasViewport;
  threadNodeIds: readonly string[];
  referenceNodeIds: readonly string[];
  rows: readonly GenerationRowRequest[];
}

function estimateRow(
  { outputCount, aspectRatio }: GenerationRowRequest,
  source: { width: number; height: number },
) {
  const ratio = aspectRatio && /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(aspectRatio) ? aspectRatio : DEFAULT_ASPECT_RATIO;
  const item = resolveFittedImageNodeSize(
    ratio,
    { width: EXPORT_RESULT_NODE_DEFAULT_WIDTH, height: EXPORT_RESULT_NODE_LAYOUT_HEIGHT },
    { minWidth: EXPORT_RESULT_NODE_MIN_WIDTH, minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT },
  );
  const { block } = resolveImageResultGrid(outputCount, item);
  return {
    width: source.width + IMAGE_RESULT_SOURCE_GAP + block.width,
    height: Math.max(source.height, block.height),
  };
}

export function resolveGenerationRowPositions({
  nodes, edges, viewport, threadNodeIds, referenceNodeIds, rows,
}: GenerationRowLayoutInput): Array<{ x: number; y: number }> {
  if (!rows.length) return [];
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const rects = resolveCanvasNodeRects(nodes, edges);
  const withResults = new Set(edges
    .filter((edge) => nodesById.get(edge.target)?.type === CANVAS_NODE_TYPES.exportImage)
    .map((edge) => edge.source));
  // Concurrent calls install their editor before their results. Reserve the whole row until
  // real outputs exist, after which their live positions take precedence.
  const occupied = new Map(rects);
  for (const node of nodes) {
    if (node.type !== CANVAS_NODE_TYPES.imageEdit || withResults.has(node.id)) continue;
    const rect = rects.get(node.id)!;
    const data = node.data as ImageEditNodeData;
    const row = estimateRow({
      outputCount: data.outputCount ?? DEFAULT_IMAGE_OUTPUT_COUNT,
      aspectRatio: data.requestAspectRatio,
    }, rect);
    occupied.set(node.id, { ...row, x: rect.x, y: rect.y + (rect.height - row.height) / 2 });
  }
  const obstacles = [...occupied.values()];
  const thread = threadNodeIds.flatMap((id) => nodesById.get(id) ?? []);
  const last = [...thread].reverse().find((node) => node.type === CANVAS_NODE_TYPES.imageEdit)
    ?? thread[thread.length - 1];
  const reference = referenceNodeIds.flatMap((id) => rects.get(id) ?? [])[0];
  const editor = resolveTextGenerationLayout({ hasImageContext: !!reference, hasResult: false });
  const sizes = rows.map((row) => estimateRow(row, editor));
  let columnX: number;
  let rowTop: number;
  if (last) {
    // Older sources and individual outputs may have been dragged away.
    const anchor = occupied.get(last.id)!;
    columnX = anchor.x;
    rowTop = anchor.y + anchor.height + ROW_GAP;
  } else if (reference) {
    columnX = reference.x + reference.width + COLUMN_GAP;
    rowTop = reference.y + reference.height / 2 - sizes[0].height / 2;
  } else {
    const origin = resolveAgentColumnOrigin(obstacles, sizes, viewport);
    columnX = origin.x;
    rowTop = origin.y;
  }

  return sizes.map((size) => {
    for (;;) {
      const candidate: CanvasRect = { x: columnX, y: rowTop, ...size };
      const blocker = obstacles.find((obstacle) => rectsCollide(candidate, obstacle));
      if (!blocker) break;
      rowTop = blocker.y + blocker.height + ROW_GAP;
    }
    const position = {
      x: Math.round(columnX),
      y: Math.round(rowTop + (size.height - editor.height) / 2),
    };
    rowTop += size.height + ROW_GAP;
    return position;
  });
}
