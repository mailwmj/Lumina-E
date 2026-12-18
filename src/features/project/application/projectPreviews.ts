import { isStoryboardSplitNode, type CanvasNode, type StoryboardFrameItem } from '@/features/canvas/domain/canvasNodes';

export function projectImageSources(nodes: CanvasNode[]): string[] {
  const sources = new Set<string>();
  for (const node of nodes) {
    if (typeof node.data.imageUrl === 'string' && node.data.imageUrl) sources.add(node.data.imageUrl);
    if (isStoryboardSplitNode(node)) {
      for (const frame of node.data.frames) if (frame.imageUrl) sources.add(frame.imageUrl);
    }
  }
  return [...sources];
}

export function setPausedPreviews(nodes: CanvasNode[], paused: ReadonlySet<string>): CanvasNode[] {
  const apply = <T extends CanvasNode['data'] | StoryboardFrameItem>(data: T) => {
    if (typeof data.imageUrl !== 'string' || !data.imageUrl) return data;
    return { ...data, imagePreviewBlockedFor: paused.has(data.imageUrl) ? data.imageUrl : null };
  };
  return nodes.map(node => {
    if (isStoryboardSplitNode(node)) {
      return { ...node, data: { ...node.data, frames: node.data.frames.map(apply) } };
    }
    return typeof node.data.imageUrl === 'string' ? { ...node, data: apply(node.data) } : node;
  });
}
