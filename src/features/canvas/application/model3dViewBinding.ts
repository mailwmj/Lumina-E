import {
  CANVAS_NODE_TYPES, DEFAULT_ASPECT_RATIO, EXPORT_RESULT_NODE_MIN_HEIGHT, EXPORT_RESULT_NODE_MIN_WIDTH,
  isExportImageNode, isImageEditNode, isStoryboardGenNode, isStoryboardSplitNode, isUploadNode,
  type CanvasEdge, type CanvasNode, type CanvasWorkflowNode, type View3d,
} from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { resolveFittedImageNodeSize } from '@/features/canvas/application/imageNodeSizing';
import { resolveEdgeValueType } from '@/features/canvas/application/textGenerationInputs';
import { useCanvasStore } from '@/stores/canvasStore';

export const MODEL3D_VIEW_ORDER: readonly View3d[] = [
  'front', 'back', 'left', 'right', 'left_front', 'right_front', 'top', 'bottom',
] as const;

const MODEL3D_VIEW_SET = new Set<string>(MODEL3D_VIEW_ORDER);
const UPLOAD_TARGET_SIZE = { width: 200, height: 200 };
const UPLOAD_MIN_SIZE = { minWidth: EXPORT_RESULT_NODE_MIN_WIDTH, minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT };

/** Upstream rejects images under 128px on any side; the strip flags them before submit. */
export const MODEL3D_MIN_VIEW_EDGE = 128;

export type Model3dInputMode = 'text' | 'image' | 'multiview';

export interface Model3dViewSlotBinding {
  view: View3d;
  edgeId: string;
  sourceNodeId: string;
  displayName: string;
  imageUrl: string | null;
  previewImageUrl: string | null;
  referenceImageUrl: string | null;
}

export type Model3dViewBindingsMap = Partial<Record<View3d, Model3dViewSlotBinding>>;

export interface ResolvedModel3dViewsState {
  bindings: Model3dViewBindingsMap;
  filledViews: View3d[];
  mode: Model3dInputMode;
  hasAnyView: boolean;
  hasFrontView: boolean;
  hasOtherView: boolean;
  frontMissingError: boolean;
  unavailableViewKeys: View3d[];
}

export interface CanvasImagePickerCandidate {
  nodeId: string;
  displayName: string;
  thumbnailUrl: string;
  imageUrl: string;
  connectedView: View3d | null;
}

export interface LocalUploadViewImageData {
  imageUrl: string;
  previewImageUrl?: string | null;
  referenceImageUrl?: string | null;
  aspectRatio?: string;
  sourceFileName?: string | null;
  displayName?: string;
}

export function isValidView3d(value: unknown): value is View3d {
  return typeof value === 'string' && MODEL3D_VIEW_SET.has(value);
}

const trimNonEmpty = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

function extractNodeImageUrls(node: CanvasWorkflowNode) {
  if (isUploadNode(node) || isImageEditNode(node) || isExportImageNode(node) || isStoryboardGenNode(node)) {
    return {
      imageUrl: trimNonEmpty(node.data.imageUrl),
      previewImageUrl: trimNonEmpty(node.data.previewImageUrl),
      referenceImageUrl: trimNonEmpty(node.data.referenceImageUrl),
    };
  }
  if (isStoryboardSplitNode(node)) {
    const first = [...node.data.frames].sort((a, b) => a.order - b.order).find((f) => trimNonEmpty(f.imageUrl));
    return {
      imageUrl: first ? trimNonEmpty(first.imageUrl) : null,
      previewImageUrl: first ? trimNonEmpty(first.previewImageUrl) : null,
      referenceImageUrl: first ? trimNonEmpty(first.referenceImageUrl) : null,
    };
  }
  return { imageUrl: null, previewImageUrl: null, referenceImageUrl: null };
}

function sortInputEdges(edges: readonly CanvasEdge[]): CanvasEdge[] {
  return edges
    .map((edge, index) => ({ edge, index }))
    .sort((a, b) => {
      const ao = Number.isFinite(a.edge.data?.inputOrder) ? Number(a.edge.data?.inputOrder) : a.index;
      const bo = Number.isFinite(b.edge.data?.inputOrder) ? Number(b.edge.data?.inputOrder) : b.index;
      return ao - bo || a.index - b.index;
    })
    .map(({ edge }) => edge);
}

/** Picks the view slot for a newly connected image edge targeting a model3dGen node (front first). */
export function resolveNextModel3dView(
  targetNodeId: string,
  existingEdges: readonly CanvasEdge[],
  preferredView?: View3d
): View3d | undefined {
  const occupied = new Set<View3d>();
  for (const edge of existingEdges) {
    if (edge.target === targetNodeId && isValidView3d(edge.data?.view3d)) {
      occupied.add(edge.data.view3d);
    }
  }
  if (preferredView && isValidView3d(preferredView) && !occupied.has(preferredView)) return preferredView;
  return MODEL3D_VIEW_ORDER.find((view) => !occupied.has(view));
}

export function resolveModel3dViewsState(
  nodeId: string,
  nodes: readonly CanvasWorkflowNode[],
  edges: readonly CanvasEdge[]
): ResolvedModel3dViewsState {
  const nodesById = new Map(nodes.map((node) => [node.id, node] as const));
  const incomingImageEdges = sortInputEdges(
    edges.filter((edge) => {
      if (edge.target !== nodeId) return false;
      const source = nodesById.get(edge.source);
      return Boolean(source && resolveEdgeValueType(edge, source) === 'image');
    })
  );

  const bindings: Model3dViewBindingsMap = {};
  const unassigned: CanvasEdge[] = [];
  const bind = (view: View3d, edge: CanvasEdge, source: CanvasWorkflowNode) => {
    bindings[view] = {
      view, edgeId: edge.id, sourceNodeId: source.id,
      displayName: resolveNodeDisplayName(source.type, source.data),
      ...extractNodeImageUrls(source),
    };
  };

  for (const edge of incomingImageEdges) {
    const view = edge.data?.view3d;
    if (isValidView3d(view) && !bindings[view]) bind(view, edge, nodesById.get(edge.source)!);
    else unassigned.push(edge);
  }
  for (const edge of unassigned) {
    const freeView = MODEL3D_VIEW_ORDER.find((view) => !bindings[view]);
    if (!freeView) break;
    bind(freeView, edge, nodesById.get(edge.source)!);
  }

  const filledViews = MODEL3D_VIEW_ORDER.filter((view) => Boolean(bindings[view]));
  const hasAnyView = filledViews.length > 0;
  const hasFrontView = Boolean(bindings.front);
  const hasOtherView = filledViews.some((view) => view !== 'front');
  const frontMissingError = !hasFrontView && hasOtherView;
  const mode: Model3dInputMode = !hasAnyView ? 'text' : hasOtherView ? 'multiview' : 'image';
  const unavailableViewKeys = filledViews.filter((view) => {
    const slot = bindings[view];
    return !slot || (!slot.imageUrl && !slot.referenceImageUrl);
  });

  return { bindings, filledViews, mode, hasAnyView, hasFrontView, hasOtherView, frontMissingError, unavailableViewKeys };
}

export function connectImageToModel3dView(sourceNodeId: string, targetNodeId: string, view: View3d): string | null {
  const store = useCanvasStore.getState();
  const { bindings } = resolveModel3dViewsState(targetNodeId, store.nodes, store.edges);

  const existing = Object.values(bindings).find((b) => b?.sourceNodeId === sourceNodeId);
  if (existing) {
    if (existing.view !== view) swapModel3dViewSlots(targetNodeId, existing.view, view);
    return existing.edgeId;
  }

  const occupied = bindings[view];
  if (occupied) {
    store.beginHistoryBatch();
    try {
      store.deleteEdge(occupied.edgeId);
      return useCanvasStore.getState().addEdge(sourceNodeId, targetNodeId, { data: { view3d: view }, recordHistory: true });
    } finally {
      useCanvasStore.getState().endHistoryBatch();
    }
  }
  return store.addEdge(sourceNodeId, targetNodeId, { data: { view3d: view }, recordHistory: true });
}

export function swapModel3dViewSlots(targetNodeId: string, fromView: View3d, toView: View3d): boolean {
  if (fromView === toView) return false;
  const store = useCanvasStore.getState();
  const { bindings } = resolveModel3dViewsState(targetNodeId, store.nodes, store.edges);
  const fromEdgeId = bindings[fromView]?.edgeId;
  const toEdgeId = bindings[toView]?.edgeId;
  if (!fromEdgeId && !toEdgeId) return false;

  const updates: Array<{ edgeId: string; data: { view3d: View3d } }> = [];
  if (fromEdgeId) updates.push({ edgeId: fromEdgeId, data: { view3d: toView } });
  if (toEdgeId) updates.push({ edgeId: toEdgeId, data: { view3d: fromView } });
  return store.updateEdgesData(updates);
}

export function disconnectModel3dViewSlot(targetNodeId: string, view: View3d): boolean {
  const store = useCanvasStore.getState();
  const edgeId = resolveModel3dViewsState(targetNodeId, store.nodes, store.edges).bindings[view]?.edgeId;
  if (!edgeId) return false;
  store.deleteEdge(edgeId);
  return true;
}

function resolveLeftUploadPosition(targetNode: CanvasNode, nodes: readonly CanvasNode[], size: { width: number; height: number }) {
  const x = Math.round(targetNode.position.x - size.width - 72);
  let y = Math.round(targetNode.position.y);
  const collides = (cx: number, cy: number) =>
    nodes.some((n) => {
      if (n.id === targetNode.id) return false;
      const w = n.measured?.width ?? (typeof n.width === 'number' ? n.width : 220);
      const h = n.measured?.height ?? (typeof n.height === 'number' ? n.height : 200);
      return cx < n.position.x + w + 12 && cx + size.width + 12 > n.position.x && cy < n.position.y + h + 12 && cy + size.height + 12 > n.position.y;
    });
  for (let step = 0; step < 16 && collides(x, y); step += 1) y += size.height + 24;
  return { x, y };
}

export function createUploadNodeForModel3dView(
  targetNodeId: string,
  view: View3d,
  imageData: LocalUploadViewImageData
): { nodeId: string; edgeId: string } | null {
  const store = useCanvasStore.getState();
  const targetNode = store.nodes.find((node) => node.id === targetNodeId);
  if (!targetNode) return null;

  const aspectRatio = imageData.aspectRatio || DEFAULT_ASPECT_RATIO;
  const uploadSize = resolveFittedImageNodeSize(aspectRatio, UPLOAD_TARGET_SIZE, UPLOAD_MIN_SIZE);
  const position = resolveLeftUploadPosition(targetNode, store.nodes, uploadSize);
  const existing = resolveModel3dViewsState(targetNodeId, store.nodes, store.edges).bindings[view];

  store.beginHistoryBatch();
  try {
    if (existing) store.deleteEdge(existing.edgeId);
    const [nodeId] = useCanvasStore.getState().addNodeBatch([{
      type: CANVAS_NODE_TYPES.upload,
      position,
      width: uploadSize.width,
      height: uploadSize.height,
      data: {
        imageUrl: imageData.imageUrl,
        previewImageUrl: imageData.previewImageUrl ?? null,
        referenceImageUrl: imageData.referenceImageUrl ?? null,
        aspectRatio,
        sourceFileName: imageData.sourceFileName ?? null,
        ...(imageData.displayName ? { displayName: imageData.displayName } : {}),
      },
    }]);
    if (!nodeId) return null;
    const edgeId = useCanvasStore.getState().addEdge(nodeId, targetNodeId, { data: { view3d: view } });
    return edgeId ? { nodeId, edgeId } : null;
  } finally {
    useCanvasStore.getState().endHistoryBatch();
  }
}

/** Atomically replaces one or more view bindings' source nodes in a single undo step (used by L3-4 matting). */
export function rewireModel3dViewEdges(
  targetNodeId: string,
  replacements: ReadonlyArray<{ view: View3d; newSourceNodeId: string }>
): boolean {
  if (replacements.length === 0) return false;
  const store = useCanvasStore.getState();
  const { bindings } = resolveModel3dViewsState(targetNodeId, store.nodes, store.edges);
  let changed = false;

  store.beginHistoryBatch();
  try {
    for (const { view, newSourceNodeId } of replacements) {
      const current = bindings[view];
      if (current?.sourceNodeId === newSourceNodeId) continue;
      if (current) useCanvasStore.getState().deleteEdge(current.edgeId);
      if (useCanvasStore.getState().addEdge(newSourceNodeId, targetNodeId, { data: { view3d: view }, recordHistory: true })) {
        changed = true;
      }
    }
  } finally {
    useCanvasStore.getState().endHistoryBatch();
  }
  return changed;
}

export function listCanvasImagePickerCandidates(
  targetNodeId: string,
  nodes: readonly CanvasWorkflowNode[],
  edges: readonly CanvasEdge[]
): CanvasImagePickerCandidate[] {
  const { bindings } = resolveModel3dViewsState(targetNodeId, nodes, edges);
  const viewBySourceId = new Map<string, View3d>();
  for (const view of MODEL3D_VIEW_ORDER) {
    if (bindings[view]) viewBySourceId.set(bindings[view]!.sourceNodeId, view);
  }
  const candidates: CanvasImagePickerCandidate[] = [];
  for (const node of nodes) {
    if (node.id === targetNodeId) continue;
    const raw = node.data as Record<string, unknown>;
    if (raw.isGenerating === true || (typeof raw.generationError === 'string' && raw.generationError.trim())) continue;
    const { imageUrl, previewImageUrl } = extractNodeImageUrls(node);
    const resolved = imageUrl ?? previewImageUrl;
    if (!resolved) continue;
    candidates.push({
      nodeId: node.id,
      displayName: resolveNodeDisplayName(node.type, node.data),
      thumbnailUrl: previewImageUrl ?? resolved,
      imageUrl: resolved,
      connectedView: viewBySourceId.get(node.id) ?? null,
    });
  }
  return candidates;
}
