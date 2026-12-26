import type { ResultPlacement } from '@/features/canvas/application/imageResultPlacement';
import { CANVAS_NODE_TYPES, type CanvasNode, type CanvasNodeData, type CanvasNodeType } from '@/features/canvas/domain/canvasNodes';

export interface BatchNodeInput extends ResultPlacement {
  type: CanvasNodeType;
  data?: Partial<CanvasNodeData>;
  width?: number;
  height?: number;
}

/** Create the children and expand their owning frames in the same undo snapshot. */
export function planCanvasNodeBatch(
  existing: CanvasNode[],
  inputs: BatchNodeInput[],
  create: (input: BatchNodeInput, imageNodeOffset: number) => CanvasNode,
) {
  let imageNodeOffset = 0;
  const parentSizes = new Map<string, { width: number; height: number }>();
  const added = inputs.map(input => {
    const { type, width, height, parentId, parentSize } = input;
    const node = create(input, imageNodeOffset);
    if (type === CANVAS_NODE_TYPES.imageEdit) imageNodeOffset++;
    if (parentId) {
      node.parentId = parentId;
      if (parentSize) {
        node.extent = 'parent';
        parentSizes.set(parentId, parentSize);
      }
    }
    if (typeof width !== 'number' || !Number.isFinite(width) || width <= 1
      || typeof height !== 'number' || !Number.isFinite(height) || height <= 1) return node;
    const size = { width: Math.round(width), height: Math.round(height) };
    return { ...node, ...size, style: { ...node.style, ...size } };
  });
  const resized = parentSizes.size ? existing.map(node => {
    const size = parentSizes.get(node.id);
    if (!size || (node.width === size.width && node.height === size.height)) return node;
    return { ...node, ...size, measured: undefined, style: { ...node.style, ...size } };
  }) : existing;
  return { nodes: [...resized, ...added], ids: added.map(node => node.id) };
}
