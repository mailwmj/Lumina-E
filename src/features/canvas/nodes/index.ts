import { isDesktop } from '@/platform/runtime';
import { memo, type ComponentType } from 'react';
import type { NodeTypes } from '@xyflow/react';

import { GroupNode } from './GroupNode';
import { ImageEditNode } from './ImageEditNode';
import { ImageNode } from './ImageNode';
import { Model3DGenNode } from './Model3DGenNode';
import { Model3DResultNode } from './Model3DResultNode';
import { Model3DSplitNode } from './Model3DSplitNode';
import { AudioUploadNode } from './SD2AudioUploadNode';
import { SD2VideoGenNode } from './SD2VideoGenNode';
import { VideoUploadNode } from './SD2VideoUploadNode';
import { StoryboardGenNode } from './StoryboardGenNode';
import { StoryboardNode } from './StoryboardNode';
import { TextAnnotationNode } from './TextAnnotationNode';
import { TextGenerationNode } from './TextGenerationNode';
import { UploadNode } from './UploadNode';
import { VideoGenNode } from './VideoGenNode';
import { VideoResultNode } from './VideoResultNode';

// Audited across all node components in src/features/canvas/nodes/: none read
// these React Flow wrapper props during render.
export const DEFAULT_IGNORED_CANVAS_NODE_PROPS: ReadonlySet<string> = new Set([
  'positionAbsoluteX',
  'positionAbsoluteY',
  'dragging',
  'zIndex',
]);

export function areCanvasNodePropsEqual(
  prevProps: Record<string, unknown>,
  nextProps: Record<string, unknown>,
  ignoredProps: ReadonlySet<string> = DEFAULT_IGNORED_CANVAS_NODE_PROPS
): boolean {
  if (prevProps === nextProps) return true;
  for (const key of Object.keys(prevProps)) {
    if (!ignoredProps.has(key) && !Object.is(prevProps[key], nextProps[key])) return false;
  }
  for (const key of Object.keys(nextProps)) {
    if (!ignoredProps.has(key) && !Object.prototype.hasOwnProperty.call(prevProps, key) && nextProps[key] !== undefined) {
      return false;
    }
  }
  return true;
}

export function wrapCanvasNodeComponent<TProps extends object>(
  Component: ComponentType<TProps>,
  ignoredProps: ReadonlySet<string> = DEFAULT_IGNORED_CANVAS_NODE_PROPS
): ComponentType<TProps> {
  const MemoizedNode = memo(
    Component,
    (prev, next) => areCanvasNodePropsEqual(prev as Record<string, unknown>, next as Record<string, unknown>, ignoredProps)
  );
  MemoizedNode.displayName = `CanvasNode(${Component.displayName || Component.name || 'Node'})`;
  return MemoizedNode as unknown as ComponentType<TProps>;
}

const rawNodeTypes = {
  exportImageNode: ImageNode,
  exportVideoNode: VideoResultNode,
  groupNode: GroupNode,
  imageNode: ImageEditNode,
  ...(isDesktop() && {
    model3dGenNode: Model3DGenNode,
    model3dResultNode: Model3DResultNode,
    model3dSplitNode: Model3DSplitNode,
    textGenerationNode: TextGenerationNode,
  }),
  audioUploadNode: AudioUploadNode,
  videoUploadNode: VideoUploadNode,
  audioUploadRefNode: AudioUploadNode,
  videoUploadRefNode: VideoUploadNode,
  sd2VideoGenNode: SD2VideoGenNode,
  storyboardGenNode: StoryboardGenNode,
  storyboardNode: StoryboardNode,
  textAnnotationNode: TextAnnotationNode,
  uploadNode: UploadNode,
  videoFrameNode: VideoGenNode,
  videoSingleNode: VideoGenNode,
  autoVideoNode: VideoGenNode,
} satisfies NodeTypes;

export const nodeTypes: NodeTypes = Object.fromEntries(
  Object.entries(rawNodeTypes).map(([type, Component]) => [
    type,
    wrapCanvasNodeComponent(Component as unknown as ComponentType<Record<string, unknown>>),
  ])
) as NodeTypes;

export { AudioUploadNode, GroupNode, ImageEditNode, ImageNode, Model3DGenNode, Model3DResultNode, Model3DSplitNode, SD2VideoGenNode, StoryboardGenNode, StoryboardNode, TextAnnotationNode, TextGenerationNode, UploadNode, VideoGenNode, VideoResultNode, VideoUploadNode };
