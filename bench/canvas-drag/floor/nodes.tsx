// Bench floor: the cheapest possible node component, used by --floor to measure
// how much of a frame React Flow itself costs. Bench-only, never bundled in src/.
import {
  BaseEdge,
  Handle,
  Position,
  getStraightPath,
  type EdgeProps,
  type NodeProps,
} from '@xyflow/react';

export function FloorNode({ selected }: NodeProps) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        background: selected ? '#4c4c58' : '#2c2c34',
        border: '1px solid #3a3a44',
        boxSizing: 'border-box',
      }}
    >
      <Handle type="target" position={Position.Left} id="target" />
      <Handle type="source" position={Position.Right} id="source" />
    </div>
  );
}

export const nodeTypes = {
  exportImageNode: FloorNode,
  exportVideoNode: FloorNode,
  groupNode: FloorNode,
  imageNode: FloorNode,
  model3dGenNode: FloorNode,
  model3dResultNode: FloorNode,
  model3dSplitNode: FloorNode,
  audioUploadNode: FloorNode,
  videoUploadNode: FloorNode,
  audioUploadRefNode: FloorNode,
  videoUploadRefNode: FloorNode,
  sd2VideoGenNode: FloorNode,
  storyboardGenNode: FloorNode,
  storyboardNode: FloorNode,
  textAnnotationNode: FloorNode,
  textGenerationNode: FloorNode,
  uploadNode: FloorNode,
  videoFrameNode: FloorNode,
  videoSingleNode: FloorNode,
  autoVideoNode: FloorNode,
};

export function FloorEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  selected,
}: EdgeProps) {
  const [path] = getStraightPath({ sourceX, sourceY, targetX, targetY });
  return (
    <BaseEdge
      path={path}
      style={{
        stroke: selected ? '#8b5cf6' : '#6b7280',
        strokeWidth: 2,
      }}
    />
  );
}

export const edgeTypes = {
  straight: FloorEdge,
};
