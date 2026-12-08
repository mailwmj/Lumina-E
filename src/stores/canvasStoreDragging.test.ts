import { afterEach, describe, expect, it } from 'vitest';

import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES, type CanvasNode } from '@/features/canvas/domain/canvasNodes';

import { useCanvasStore } from './canvasStore';

function imageNode(id: string): CanvasNode {
  return {
    ...canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 12, y: 34 }, { imageUrl: '/image.png' }),
    id,
    selected: true,
    dragging: true,
  };
}

describe('canvas store dragging normalization', () => {
  afterEach(() => {
    useCanvasStore.getState().setCanvasData([], []);
  });

  it('clears a persisted mid-drag flag so the toolbar is not hidden forever', () => {
    const node = imageNode('stuck');
    useCanvasStore.getState().setCanvasData([node], []);
    const restored = useCanvasStore.getState().nodes[0];

    expect('dragging' in restored).toBe(false);
    expect(restored).toMatchObject({ id: 'stuck', type: CANVAS_NODE_TYPES.exportImage });
    expect(restored.position).toEqual({ x: 12, y: 34 });
    expect(restored.data.imageUrl).toBe('/image.png');
    expect(restored.selected).toBe(true);
  });

  it('clears the flag in restored history snapshots too', () => {
    const node = imageNode('history-stuck');
    useCanvasStore.getState().setCanvasData([], [], {
      past: [{ nodes: [node], edges: [] }],
      future: [{ nodes: [node], edges: [] }],
    });
    const history = useCanvasStore.getState().history;

    for (const snapshot of [...history.past, ...history.future]) {
      expect(snapshot.nodes).toHaveLength(1);
      expect('dragging' in snapshot.nodes[0]).toBe(false);
    }
  });

  it('keeps the live drag flag while a drag is in progress', () => {
    useCanvasStore.getState().setCanvasData([{ ...imageNode('live'), dragging: false }], []);

    useCanvasStore.getState().onNodesChange([
      { id: 'live', type: 'position', position: { x: 90, y: 34 }, dragging: true },
    ]);
    expect(useCanvasStore.getState().nodes[0].dragging).toBe(true);

    useCanvasStore.getState().onNodesChange([
      { id: 'live', type: 'position', position: { x: 120, y: 34 }, dragging: false },
    ]);
    expect(useCanvasStore.getState().nodes[0].dragging).toBe(false);
    expect(useCanvasStore.getState().nodes[0].position).toEqual({ x: 120, y: 34 });
  });
});
