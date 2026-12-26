import { isCanvasProgrammaticConnectionValid } from '@/features/canvas/application/canvasConnection';
import {
  isExportImageNode, isVideoGenNode, type CanvasEdge, type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';

export function findWorkflowVideo(
  imageNodeId: string, nodes: readonly CanvasNode[], edges: readonly CanvasEdge[],
) {
  const origins = new Set(edges.filter(edge => edge.target === imageNodeId).map(edge => edge.source));
  return nodes.find(node => isVideoGenNode(node) && node.data.workflowImageNodeId
    && origins.has(node.data.workflowImageNodeId));
}

interface Selection {
  videoNodeId: string;
  imageNodeId: string;
}

/** Replace only the candidate slot. Other frame inputs and manual reordering survive. */
export function selectWorkflowImage({ videoNodeId, imageNodeId }: Selection) {
  const canvas = useCanvasStore.getState();
  const { nodes, edges } = canvas;
  const video = nodes.find(node => node.id === videoNodeId);
  const image = nodes.find(node => node.id === imageNodeId);
  if (!isVideoGenNode(video) || !isExportImageNode(image)
    || !image.data.imageUrl || image.data.isGenerating || image.data.generationError
    || !video.data.workflowImageNodeId
    || !edges.some(edge => edge.source === video.data.workflowImageNodeId && edge.target === imageNodeId)) {
    throw new Error('workflow_candidate_unavailable');
  }

  const inputs = edges.filter(edge => edge.target === videoNodeId && edge.data?.valueType === 'image')
    .sort((a, b) => Number(a.data?.inputOrder) - Number(b.data?.inputOrder));
  const previous = inputs.find(edge => edge.source === video.data.workflowSelectedImageId);
  const attached = inputs.find(edge => edge.source === imageNodeId);
  if (previous && previous === attached) return { videoNodeId, imageNodeId };
  const remaining = edges.filter(edge => edge !== previous);
  if (!attached && !isCanvasProgrammaticConnectionValid({
    source: imageNodeId, target: videoNodeId, sourceHandle: 'source', targetHandle: 'target',
  }, nodes, remaining)) {
    throw new Error('workflow_candidate_connection_invalid');
  }
  const order = previous ? inputs.indexOf(previous) : video.data.workflowImageOrder;
  const others = inputs.filter(edge => edge !== previous && edge !== attached);
  canvas.beginHistoryBatch();
  try {
    if (previous) canvas.deleteEdge(previous.id);
    if (!attached) {
      if (!canvas.addEdge(imageNodeId, videoNodeId)) throw new Error('workflow_candidate_connection_invalid');
      if (order !== undefined && others[order]) {
        canvas.reorderNodeInput(videoNodeId, 'image', imageNodeId, others[order].source);
      }
    }
    canvas.updateNodeData(videoNodeId, { workflowSelectedImageId: imageNodeId });
    return { videoNodeId, imageNodeId };
  } finally {
    canvas.endHistoryBatch();
  }
}
