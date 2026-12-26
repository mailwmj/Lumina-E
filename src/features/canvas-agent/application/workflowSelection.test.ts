import { afterEach, describe, expect, it } from 'vitest';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES as kind } from '@/features/canvas/domain/canvasNodes';
import { resolveSeedanceVideoGraphInputs } from '@/features/canvas/application/seedanceVideoGraphInputs';
import { useCanvasStore } from '@/stores/canvasStore';
import { findWorkflowVideo, selectWorkflowImage } from './workflowSelection';

afterEach(() => useCanvasStore.getState().setCanvasData([], []));

describe('workflow candidate editing', () => {
  it('retains frame order on replacement and drag, and undoes selection as one edit', () => {
    const position = { x: 5, y: 10 };
    const source = canvasNodeFactory.createNode(kind.imageEdit, position);
    const last = canvasNodeFactory.createNode(kind.upload, position, { imageUrl: 'last.png' });
    const [first, second, foreign] = ['first', 'second', 'foreign'].map(imageUrl =>
      canvasNodeFactory.createNode(kind.exportImage, position, { imageUrl }));
    const video = canvasNodeFactory.createNode(kind.autoVideo, position, {
      inputMode: 'first-last', workflowImageNodeId: source.id, workflowImageOrder: 0,
    });
    const canvas = useCanvasStore.getState();
    canvas.setCanvasData([source, first, second, foreign, last, video], []);
    canvas.addEdge(source.id, first.id);
    canvas.addEdge(source.id, second.id);
    canvas.addEdge(last.id, video.id);
    const inputs = () => {
      const { nodes, edges } = useCanvasStore.getState();
      return resolveSeedanceVideoGraphInputs(video.id, nodes, edges).map(item => item.sourceNodeId);
    };
    const choose = (imageNodeId: string) => selectWorkflowImage({ videoNodeId: video.id, imageNodeId });
    const { nodes, edges } = useCanvasStore.getState();
    expect(findWorkflowVideo(first.id, nodes, edges)?.id).toBe(video.id);
    expect(() => choose(foreign.id)).toThrow();
    choose(first.id);
    expect(inputs()).toEqual([first.id, last.id]);
    canvas.updateNodePosition(second.id, { x: -500, y: -300 });
    expect(inputs()).toEqual([first.id, last.id]);
    choose(second.id);
    expect(inputs()).toEqual([second.id, last.id]);
    canvas.undo();
    expect(inputs()).toEqual([first.id, last.id]);
    canvas.updateNodeData(second.id, { isGenerating: true });
    expect(() => choose(second.id)).toThrow();
    expect(inputs()).toEqual([first.id, last.id]);
  });
});
