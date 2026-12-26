import { resolveFittedImageNodeSize, type ImageNodeSize } from '@/features/canvas/application/imageNodeSizing';
import { resolveImageOutputSize } from '@/features/canvas/application/imageOutputBatch';
import {
  IMAGE_RESULT_ITEM_GAP, IMAGE_RESULT_SOURCE_GAP, rectsCollide, resolveCanvasNodeRects,
  resolveImageResultGrid, WORKFLOW_HEADER as HEADER, WORKFLOW_PADDING as PAD, type CanvasRect,
} from '@/features/canvas/application/imageResultPlacement';
import { resolveVideoResultNodeSize } from '@/features/canvas/application/videoOutput';
import {
  CANVAS_NODE_TYPES as T, DEFAULT_ASPECT_RATIO, EXPORT_RESULT_NODE_MIN_HEIGHT,
  EXPORT_RESULT_NODE_MIN_WIDTH, isImageEditNode, isVideoGenNode, type CanvasEdge, type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import { COLUMN_GAP, ROW_GAP, resolveAgentColumnOrigin, type AgentCanvasViewport } from './canvasAgentLayout';

export interface WorkflowShot {
  batchId: string;
  shotId: string;
  groupId: string;
  label: string;
  assets: readonly CanvasNode[];
  image?: CanvasNode;
  video?: CanvasNode;
}

interface WorkflowLayoutInput {
  existingNodes: readonly CanvasNode[];
  edges: readonly CanvasEdge[];
  viewport: AgentCanvasViewport;
  shared: readonly CanvasNode[];
  shots: readonly WorkflowShot[];
}

function sizeAsset(node: CanvasNode) {
  if (node.width && node.height) return node;
  const size = resolveFittedImageNodeSize(
    String(node.data.aspectRatio ?? DEFAULT_ASPECT_RATIO),
    { width: 280, height: 240 },
    { minWidth: EXPORT_RESULT_NODE_MIN_WIDTH, minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT },
  );
  return { ...node, ...size, style: { ...node.style, ...size } };
}

/** Each stage occupies a compact grid. A slot without nodes reserves the actual native output grid. */
function stage(
  nodes: readonly CanvasNode[], sizes: ReadonlyMap<string, CanvasRect>, columns: number,
  align: 'center' | 'right' = 'center',
) {
  const width = Math.max(...nodes.map(n => sizes.get(n.id)!.width));
  const height = Math.max(...nodes.map(n => sizes.get(n.id)!.height));
  const stepX = width + IMAGE_RESULT_ITEM_GAP;
  const stepY = height + IMAGE_RESULT_ITEM_GAP;
  return {
    width: columns * stepX - IMAGE_RESULT_ITEM_GAP,
    height: Math.ceil(nodes.length / columns) * stepY - IMAGE_RESULT_ITEM_GAP,
    nodes: nodes.map((node, i) => {
      const size = sizes.get(node.id)!;
      return {
        ...node,
        position: {
          x: Math.round(i % columns * stepX + (width - size.width) * (align === 'right' ? 1 : 0.5)),
          y: Math.round(Math.floor(i / columns) * stepY + (height - size.height) / 2),
        },
      };
    }),
  };
}

function pack(group: CanvasNode, children: readonly CanvasNode[], edges: readonly CanvasEdge[]) {
  const sizes = resolveCanvasNodeRects(children, edges);
  const stages: Array<ImageNodeSize & { nodes: CanvasNode[]; slot?: string }> = [];
  const image = children.find(isImageEditNode);
  const video = children.find(isVideoGenNode);
  const candidates = children.filter(n => n.type === T.exportImage);
  const films = children.filter(n => n.type === T.exportVideo);
  const assets = children.filter(n => n !== image && n !== video && !candidates.includes(n) && !films.includes(n));
  if (assets.length) {
    // A short stack leaves all source handles exposed, even with mixed landscape ratios.
    const stack = assets.length <= 3 && assets.every(asset => {
      const { width, height } = sizes.get(asset.id)!;
      return width >= height;
    });
    stages.push(stage(assets, sizes, stack ? 1 : Math.ceil(Math.sqrt(assets.length)), 'right'));
  }
  if (image) stages.push(stage([image], sizes, 1));
  if (candidates.length) {
    stages.push(stage(candidates, sizes, Math.ceil(candidates.length / 2)));
  } else if (image) {
    const ratio = image.data.requestAspectRatio;
    const count = image.data.outputCount ?? 1;
    const size = ratio && ratio !== 'auto'
      ? resolveImageOutputSize(ratio)
      : { width: 400, height: 400 };
    stages.push({ ...resolveImageResultGrid(count, size).block, nodes: [], slot: 'workflowImageSlot' });
  }
  if (video) stages.push(stage([video], sizes, 1));
  if (films.length) {
    stages.push(stage(films, sizes, films.length));
  } else if (video) {
    stages.push({ ...resolveVideoResultNodeSize(video.data.aspectRatio), nodes: [], slot: 'workflowVideoSlot' });
  }
  const height = Math.max(...stages.map(column => column.height));
  const data = { ...group.data };
  delete data.workflowImageSlot;
  delete data.workflowVideoSlot;
  let x = PAD;
  const members: CanvasNode[] = [];
  for (const column of stages) {
    const y = HEADER + Math.round((height - column.height) / 2);
    if (column.slot) data[column.slot] = { x, y, width: column.width, height: column.height };
    for (const node of column.nodes) {
      members.push({
        ...node, parentId: group.id, extent: 'parent',
        position: { x: x + node.position.x, y: y + node.position.y },
      });
    }
    x += column.width + IMAGE_RESULT_SOURCE_GAP;
  }
  const size = { width: x - IMAGE_RESULT_SOURCE_GAP + PAD, height: HEADER + height + PAD };
  return {
    ...size, members,
    group: { ...group, data, ...size, measured: undefined, style: { ...group.style, ...size } },
  };
}

export function layoutWorkflow({ existingNodes, edges, shots, viewport, shared }: WorkflowLayoutInput): CanvasNode[] {
  if (!shots.length) return [];
  const rows = shots.map(({ groupId, batchId, shotId, label, assets, image, video }) => pack({
    id: groupId, type: T.group, position: { x: 0, y: 0 },
    data: { displayName: label, label, workflowGroup: true, workflowBatchId: batchId, workflowShotId: shotId },
  }, [...assets.map(sizeAsset), ...(image ? [image] : []), ...(video ? [video] : [])], edges));
  const sources = shared.map(sizeAsset);
  const rail = sources.length
    ? stage(sources, resolveCanvasNodeRects(sources, edges), Math.ceil(sources.length / 4))
    : undefined;
  const offset = rail ? rail.width + COLUMN_GAP : 0;
  const size = {
    width: Math.max(...rows.map(row => row.width)) + offset,
    height: Math.max(rail?.height ?? 0, rows.reduce((h, row) => h + row.height + ROW_GAP, -ROW_GAP)),
  };
  const obstacles = [...resolveCanvasNodeRects(existingNodes, edges).values()];
  const { currentViewport } = viewport;
  // Keep shot one in view even for a long batch.
  const origin = resolveAgentColumnOrigin(obstacles, [size], {
    ...viewport,
    currentViewport: { ...currentViewport, y: currentViewport.y - (size.height - rows[0].height) * currentViewport.zoom / 2 },
  });
  const nodes: CanvasNode[] = rail?.nodes.map(n => ({
    ...n, position: { x: origin.x + n.position.x, y: origin.y + n.position.y },
  })) ?? [];
  let y = origin.y;
  for (const row of rows) {
    nodes.push({ ...row.group, position: { x: origin.x + offset, y } }, ...row.members);
    y += row.height + ROW_GAP;
  }
  return nodes;
}

/** Explicit tidy is the only operation allowed to replace existing member positions. */
export function arrangeWorkflow(nodes: CanvasNode[], edges: CanvasEdge[], groupIds: string[]): CanvasNode[] {
  const groups = nodes.filter(n => n.data.workflowGroup === true && !n.parentId && groupIds.includes(n.id));
  if (!groups.length) return nodes;
  const ids = new Set(groups.map(n => n.id));
  const rects = resolveCanvasNodeRects(nodes, edges);
  const obstacles = nodes.filter(n => !ids.has(n.id) && !ids.has(n.parentId ?? '')).map(n => rects.get(n.id)!);
  const replacements = new Map<string, CanvasNode>();
  const x = groups[0].position.x;
  let y = groups[0].position.y;
  for (const group of groups) {
    const children = nodes.filter(n => n.parentId === group.id);
    if (!children.length) continue;
    const row = pack(group, children, edges);
    const size = { width: row.width, height: row.height };
    for (;;) {
      const blocker = obstacles.find(r => rectsCollide({ x, y, ...size }, r));
      if (!blocker) break;
      y = blocker.y + blocker.height + ROW_GAP;
    }
    replacements.set(group.id, { ...row.group, position: { x, y } });
    for (const member of row.members) replacements.set(member.id, member);
    y += row.height + ROW_GAP;
  }
  return nodes.map(n => replacements.get(n.id) ?? n);
}

/** Only the renderer sees this projection. The store retains every source and inputOrder. */
export function projectWorkflowEdges(nodes: CanvasNode[], edges: CanvasEdge[], selectedIds: readonly string[]) {
  if (!nodes.some(n => n.data.workflowGroup)) return edges;
  const groups = new Set(nodes.filter(n => n.data.workflowGroup).map(n => n.id));
  const byId = new Map(nodes.map(n => [n.id, n]));
  const videoColumns = new Map(nodes.filter(isVideoGenNode).map(n => [n.parentId, n.position.x]));
  const selected = new Set(selectedIds);
  return edges.map(edge => {
    const target = byId.get(edge.target);
    const group = target?.parentId;
    if (!group || !groups.has(group) || selected.has(group)
      || selected.has(edge.source) || selected.has(edge.target) || edge.selected) return edge;
    // Later takes can extend past the video column. Reveal those long wires only on focus.
    const crossesVideo = target.type === T.exportImage && target.position.x > (videoColumns.get(group) ?? Infinity);
    return byId.get(edge.source)?.parentId !== group || crossesVideo ? { ...edge, hidden: true } : edge;
  });
}

/** Restore only selected members. Reject a partial tidy if a hand-edited sibling occupies its slot. */
export function arrangeWorkflowSelection(nodes: CanvasNode[], edges: CanvasEdge[], selectedIds: string[]) {
  const selected = new Set(selectedIds);
  const arranged = arrangeWorkflow(nodes, edges, selectedIds);
  const rects = resolveCanvasNodeRects(arranged, edges);
  const replacements = new Map<string, CanvasNode>();
  for (const group of arranged) {
    if (!group.data.workflowGroup || selected.has(group.id)) continue;
    const members = arranged.filter(n => n.parentId === group.id);
    if (!members.some(n => selected.has(n.id))) continue;
    const parent = rects.get(group.id)!;
    const targets = pack(group, members, edges).members.filter(n => selected.has(n.id));
    const stationary = members.filter(n => !selected.has(n.id)).map(n => rects.get(n.id)!);
    for (const target of targets) {
      const { width, height } = rects.get(target.id)!;
      const { x, y } = target.position;
      if (x + width > parent.width || y + height > parent.height || stationary.some(r =>
        x + parent.x < r.x + r.width && x + parent.x + width > r.x
        && y + parent.y < r.y + r.height && y + parent.y + height > r.y
      )) return nodes;
      replacements.set(target.id, target);
    }
  }
  return arranged.map(n => replacements.get(n.id) ?? n);
}
