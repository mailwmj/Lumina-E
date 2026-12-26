import type { CanvasEdge, CanvasEdgeData, CanvasNode, CanvasNodeType } from '../domain/canvasNodes';

export interface CanvasDuplicationSnapshot {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

export interface CanvasDuplicationNodeInput {
  type: CanvasNodeType;
  position: CanvasNode['position'];
  data: CanvasNode['data'];
}

/** Copies clipboard contents so later canvas updates cannot mutate the copy. */
export function cloneCanvasDuplicationSnapshot(snapshot: CanvasDuplicationSnapshot): CanvasDuplicationSnapshot {
  if (typeof structuredClone === 'function') {
    return structuredClone(snapshot);
  }
  return JSON.parse(JSON.stringify(snapshot)) as CanvasDuplicationSnapshot;
}

/** Selects the clipboard snapshot for paste, or the current canvas for regular duplication. */
export function selectCanvasDuplicationSource(
  sourceNodeIds: string[],
  nodes: CanvasNode[],
  edges: CanvasEdge[],
  snapshot?: CanvasDuplicationSnapshot
): CanvasDuplicationSnapshot {
  const source = snapshot ?? { nodes, edges };
  const selectedIds = new Set(sourceNodeIds);
  const shots = new Set(source.nodes.filter(n => selectedIds.has(n.id) && n.data.workflowGroup).map(n => n.id));
  const sourceNodes = source.nodes.filter(n => selectedIds.has(n.id) || shots.has(n.parentId ?? ''));
  const sourceIds = new Set(sourceNodes.map((node) => node.id));

  return {
    nodes: sourceNodes,
    edges: sortCanvasEdgesForDuplication(source.edges.filter(
      (edge) => sourceIds.has(edge.source) && sourceIds.has(edge.target)
    )),
  };
}

/** Mirrors addNode's input contract: parentId is not preserved when duplicating a node. */
export function createCanvasDuplicationNodeInput(
  node: CanvasNode,
  position: CanvasNode['position'],
  data: CanvasNode['data'] = node.data
): CanvasDuplicationNodeInput {
  return { type: node.type as CanvasNodeType, position, data };
}

/**
 * Remaps duplicated nodes' internal edges onto the copied node ids.
 * Slot bindings (`view3d`) travel with the copy: re-deriving them on paste would
 * reassign swapped slots to the first free view.
 */
export function remapCanvasDuplicationEdges(
  edges: CanvasEdge[],
  idMap: Map<string, string>
): Array<{
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
  data?: Partial<CanvasEdgeData>;
}> {
  return edges.flatMap((edge) => {
    const source = idMap.get(edge.source);
    const target = idMap.get(edge.target);
    return source && target
      ? [{
        source,
        target,
        sourceHandle: edge.sourceHandle,
        targetHandle: edge.targetHandle,
        ...(edge.data?.view3d ? { data: { view3d: edge.data.view3d } } : {}),
      }]
      : [];
  });
}

/** Keeps each target/type input list in its user-defined order while duplicating a subgraph. */
export function sortCanvasEdgesForDuplication(edges: CanvasEdge[]): CanvasEdge[] {
  return edges
    .map((edge, index) => ({ edge, index }))
    .sort((left, right) => {
      const leftGroup = `${left.edge.target}\u0000${left.edge.data?.valueType ?? ''}`;
      const rightGroup = `${right.edge.target}\u0000${right.edge.data?.valueType ?? ''}`;
      const groupOrder = leftGroup.localeCompare(rightGroup);
      if (groupOrder !== 0) {
        return groupOrder;
      }
      const inputOrder = Number(left.edge.data?.inputOrder ?? 0)
        - Number(right.edge.data?.inputOrder ?? 0);
      return inputOrder || left.index - right.index;
    })
    .map(({ edge }) => edge);
}

/** Called after all clone IDs exist. Never bind a copied video to a generator in the original shot. */
export function remapWorkflowCopies(
  sources: CanvasNode[], nodes: CanvasNode[], ids: ReadonlyMap<string, string>,
): CanvasNode[] {
  const groups = new Set(sources.filter(n => n.data.workflowGroup).map(n => n.id));
  if (!groups.size && !sources.some(n => n.data.workflowImageNodeId)) return [];
  const byId = new Map(nodes.map(n => [n.id, n]));
  const batchId = ids.get(groups.values().next().value ?? '');
  const replacements: CanvasNode[] = [];
  for (const source of sources) {
    const copy = byId.get(ids.get(source.id) ?? '');
    if (!copy) continue;
    const data = { ...copy.data };
    if (source.data.workflowGroup) data.workflowBatchId = batchId;
    const parentId = source.parentId && groups.has(source.parentId) ? ids.get(source.parentId) : undefined;
    if (typeof source.data.workflowImageNodeId === 'string') {
      data.workflowImageNodeId = ids.get(source.data.workflowImageNodeId);
      data.workflowSelectedImageId = data.workflowImageNodeId && typeof source.data.workflowSelectedImageId === 'string'
        ? ids.get(source.data.workflowSelectedImageId) : undefined;
      if (!data.workflowImageNodeId) data.workflowImageOrder = undefined;
    } else if (!parentId && !source.data.workflowGroup) continue;
    replacements.push({
      ...copy, data,
      ...(parentId && { parentId, position: source.position, extent: source.extent }),
    });
  }
  return replacements;
}
