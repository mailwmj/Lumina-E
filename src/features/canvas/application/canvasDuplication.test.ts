import { afterEach, describe, expect, it } from 'vitest';

import { CANVAS_NODE_TYPES, type CanvasEdge, type CanvasNode } from '../domain/canvasNodes';
import { canvasNodeFactory } from './canvasServices';
import { useCanvasStore } from '@/stores/canvasStore';
import {
  cloneCanvasDuplicationSnapshot,
  createCanvasDuplicationNodeInput,
  remapCanvasDuplicationEdges,
  remapWorkflowCopies,
  selectCanvasDuplicationSource,
  sortCanvasEdgesForDuplication,
} from './canvasDuplication';

afterEach(() => {
  useCanvasStore.getState().setCanvasData([], []);
});

function edge(
  id: string,
  source: string,
  target: string,
  valueType: 'text' | 'image',
  inputOrder: number
): CanvasEdge {
  return { id, source, target, data: { valueType, inputOrder } };
}

describe('canvas subgraph duplication ordering', () => {
  it('preserves each target/type order even when edge groups are interleaved', () => {
    const edges = [
      edge('text-later', 'text-a', 'target', 'text', 1),
      edge('image', 'image-a', 'target', 'image', 0),
      edge('other-target', 'text-c', 'other', 'text', 0),
      edge('text-earlier', 'text-b', 'target', 'text', 0),
    ];

    const sorted = sortCanvasEdgesForDuplication(edges);
    const targetTextSources = sorted
      .filter((item) => item.target === 'target' && item.data?.valueType === 'text')
      .map((item) => item.source);

    expect(targetTextSources).toEqual(['text-b', 'text-a']);
  });
});

describe('canvas duplication sources', () => {
  const node = (id: string, prompt: string, parentId?: string): CanvasNode => ({
    id,
    type: 'imageNode',
    position: { x: 12, y: 24 },
    data: { imageUrl: null, aspectRatio: '1:1', prompt },
    ...(parentId ? { parentId } : {}),
  } as CanvasNode);

  it('pastes snapshot nodes and remaps internal edges after their sources leave the canvas', () => {
    const snapshot = {
      nodes: [node('a', 'copied A'), node('b', 'copied B')],
      edges: [edge('ab', 'a', 'b', 'image', 0), edge('external', 'outside', 'a', 'image', 1)],
    };

    const selected = selectCanvasDuplicationSource(['a', 'b'], [], [], snapshot);
    const remapped = remapCanvasDuplicationEdges(selected.edges, new Map([
      ['a', 'a-copy'],
      ['b', 'b-copy'],
    ]));

    expect(selected.nodes.map((item) => item.data.prompt)).toEqual(['copied A', 'copied B']);
    expect(remapped).toEqual([{
      source: 'a-copy', target: 'b-copy', sourceHandle: undefined, targetHandle: undefined,
    }]);
  });

  it('keeps copied content after the live canvas node is modified', () => {
    const original = node('a', 'before');
    const snapshot = cloneCanvasDuplicationSnapshot({ nodes: [original], edges: [] });
    original.data.prompt = 'after';

    const selected = selectCanvasDuplicationSource(['a'], [original], [], snapshot);

    expect(selected.nodes[0].data.prompt).toBe('before');
  });

  it('duplicates a parented node as a root at its offset position, matching addNode behavior', () => {
    const child = node('child', 'child prompt', 'group');
    const input = createCanvasDuplicationNodeInput(child, { x: child.position.x + 44, y: child.position.y + 30 });

    expect(input).toEqual({
      type: 'imageNode',
      position: { x: 56, y: 54 },
      data: child.data,
    });
    expect(input).not.toHaveProperty('parentId');
  });

  it('copies shot members and remaps candidate selection without retaining the original generator', () => {
    const group = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.group, { x: 30, y: 10 }, {
      workflowGroup: true, workflowBatchId: 'batch',
    });
    const image = node('source', 'edit', group.id);
    const output = { ...node('output', '', group.id), type: CANVAS_NODE_TYPES.exportImage };
    const video = { ...node('video', 'animate', group.id), type: CANVAS_NODE_TYPES.autoVideo,
      data: { ...node('video', '').data, workflowImageNodeId: 'source', workflowSelectedImageId: 'output' } };
    const sources = [group, image, output, video];
    expect(selectCanvasDuplicationSource([group.id], sources, []).nodes).toEqual(sources);
    const copies = sources.map(n => ({ ...n, parentId: undefined, id: n.id + '-copy' }));
    const remapped = remapWorkflowCopies(sources, copies, new Map(sources.map((n, i) => [n.id, copies[i].id])));
    expect(remapped.find(n => n.id === 'video-copy')).toMatchObject({
      parentId: copies[0].id,
      data: { workflowImageNodeId: 'source-copy', workflowSelectedImageId: 'output-copy' },
    });
    expect(remapped.find(n => n.id === copies[0].id)?.data.workflowBatchId).not.toBe('batch');
    const [single] = remapWorkflowCopies([video], [copies[3]], new Map([['video', 'video-copy']]));
    expect(single.data.workflowImageNodeId).toBeUndefined();
    expect(single.data.workflowSelectedImageId).toBeUndefined();
  });

  it('pastes both first-frame and last-frame edges when one image feeds a first/last frame node', () => {
    const create = (type: CanvasNode['type'], id: string, data = {}): CanvasNode => ({
      ...canvasNodeFactory.createNode(type, { x: 0, y: 0 }, data),
      id,
    });
    const source = create(CANVAS_NODE_TYPES.upload, 'frame-src', { imageUrl: '/projects/p1/uploads/frame.png' });
    const video = create(CANVAS_NODE_TYPES.videoFrame, 'video-1');
    useCanvasStore.getState().setCanvasData([source, video], []);
    expect(useCanvasStore.getState().addEdge(source.id, video.id, { targetHandle: 'target-first' })).not.toBeNull();
    expect(useCanvasStore.getState().addEdge(source.id, video.id, { targetHandle: 'target-last' })).not.toBeNull();

    // Paste the pair the way Canvas does: remap ids, then re-add each edge with its handles.
    const remapped = remapCanvasDuplicationEdges(
      sortCanvasEdgesForDuplication(useCanvasStore.getState().edges),
      new Map([[source.id, 'frame-src-copy'], [video.id, 'video-1-copy']])
    );
    const sourceCopy = create(CANVAS_NODE_TYPES.upload, 'frame-src-copy', { imageUrl: '/projects/p1/uploads/frame.png' });
    const videoCopy = create(CANVAS_NODE_TYPES.videoFrame, 'video-1-copy');
    useCanvasStore.getState().setCanvasData(
      [...useCanvasStore.getState().nodes, sourceCopy, videoCopy],
      useCanvasStore.getState().edges
    );
    for (const copied of remapped) {
      useCanvasStore.getState().addEdge(copied.source, copied.target, {
        sourceHandle: copied.sourceHandle ?? 'source',
        targetHandle: copied.targetHandle ?? 'target',
        data: copied.data,
      });
    }

    const pastedHandles = useCanvasStore.getState().edges
      .filter((item) => item.target === 'video-1-copy')
      .map((item) => item.targetHandle)
      .sort();
    expect(pastedHandles).toEqual(['target-first', 'target-last']);
  });
});
