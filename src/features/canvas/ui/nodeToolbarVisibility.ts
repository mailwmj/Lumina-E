import {
  isExportImageNode,
  isModel3dResultNode,
  type CanvasWorkflowNode,
} from '@/features/canvas/domain/canvasNodes';
import { getNodeDefinition } from '@/features/canvas/domain/nodeRegistry';

export function canShowNodeActionToolbar(node: CanvasWorkflowNode): boolean {
  if (!getNodeDefinition(node.type).capabilities.toolbar) {
    return false;
  }

  if (isExportImageNode(node) && node.data.isGenerating === true) {
    return false;
  }

  if (isModel3dResultNode(node) && node.data.isGenerating === true) {
    return false;
  }

  return true;
}
