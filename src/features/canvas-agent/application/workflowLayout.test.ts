import { afterEach, describe, expect, it } from 'vitest';

import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { createImageOutputBatchNodes } from '@/features/canvas/application/imageOutputBatch';
import { resolveCanvasNodeRects } from '@/features/canvas/application/imageResultPlacement';
import { createVideoOutputNode } from '@/features/canvas/application/videoOutput';
import { CANVAS_NODE_TYPES as T, type CanvasNode } from '@/features/canvas/domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import { selectWorkflowImage } from './workflowSelection';
import { resolveCanvasAgentColumnLayout } from './canvasAgentLayout';
import { arrangeWorkflow, arrangeWorkflowSelection, layoutWorkflow, projectWorkflowEdges } from './workflowLayout';

const viewport = {
  currentViewport: { x: 0, y: 0, zoom: 1 },
  canvasViewportSize: { width: 1200, height: 900 },
};
const node = (type: CanvasNode['type'], id: string) => ({
  ...canvasNodeFactory.createNode(type, { x: 0, y: 0 }, {
    aspectRatio: '9:16', requestAspectRatio: '16:9', outputCount: 4,
  }),
  id,
});
function shot(index: number) {
  return {
    shotId: String(index), batchId: 'batch', groupId: 'group-' + index, label: 'Shot ' + index,
    assets: Array.from({ length: 3 }, (_, i) => node(T.upload, index + '-asset-' + i)),
    video: node(T.autoVideo, 'video-' + index),
  };
}

function verifyGeometry(nodes: CanvasNode[]) {
  const rects = resolveCanvasNodeRects(nodes, []);
  nodes.forEach((item, i) => {
    const rect = rects.get(item.id)!;
    if (item.parentId) {
      const parent = rects.get(item.parentId)!;
      expect(rect.x).toBeGreaterThanOrEqual(parent.x);
      expect(rect.y).toBeGreaterThanOrEqual(parent.y);
      expect(rect.x + rect.width).toBeLessThanOrEqual(parent.x + parent.width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(parent.y + parent.height);
    }
    for (const other of nodes.slice(i + 1)) {
      if (item.parentId !== other.parentId) continue;
      const b = rects.get(other.id)!;
      expect(rect.x >= b.x + b.width || rect.y >= b.y + b.height
        || rect.x + rect.width <= b.x || rect.y + rect.height <= b.y, item.id + ' / ' + other.id).toBe(true);
    }
  });
}

describe('shot layout', () => {
  afterEach(() => useCanvasStore.getState().setCanvasData([], []));

  it('uses the native auto-video width before measurement', () => {
    expect(resolveCanvasAgentColumnLayout([], [{ key: 'video', nodeType: T.autoVideo }])[0].width).toBe(680);
  });

  it('keeps 12 sources local to four shots and clears moved groups on append', () => {
    const shots = [1, 2, 3, 4].map(shot);
    const existingNodes = layoutWorkflow({ viewport, shots, shared: [], edges: [], existingNodes: [] });
    const groups = existingNodes.filter(n => n.type === T.group);
    expect(groups.map(n => n.data.displayName)).toEqual(shots.map(s => s.label));
    expect(new Set(groups.map(n => n.position.x)).size).toBe(1);
    expect(existingNodes.filter(n => n.type === T.upload && n.parentId)).toHaveLength(12);
    groups[0].position.x += 200;
    const before = structuredClone(existingNodes);
    const added = layoutWorkflow({ viewport, shots: [shot(5)], shared: [], existingNodes, edges: [] });
    expect(existingNodes).toEqual(before);
    verifyGeometry([...existingNodes, ...added]);
  });

  it('keeps a clear connection from each of three landscape imports to the video editor', () => {
    const request = shot(1);
    request.video.data.aspectRatio = '16:9';
    for (const asset of request.assets) asset.data.aspectRatio = '16:9';
    const edges = request.assets.map(n => ({ id: n.id, source: n.id, target: request.video.id }));
    const nodes = layoutWorkflow({ viewport, shots: [request], shared: [], existingNodes: [], edges });
    const assets = nodes.filter(n => n.type === T.upload);
    expect(new Set(assets.map(n => n.position.x)).size).toBe(1);
    expect(assets.map(n => n.position.y)).toEqual([...assets.map(n => n.position.y)].sort((a, b) => a - b));
    expect(nodes[0].height).toBe(640);
    verifyGeometry(nodes);
    request.video.data.aspectRatio = '9:16';
    const portrait = layoutWorkflow({ viewport, shots: [request], shared: [], existingNodes: [], edges });
    expect(portrait[0].height).toBe(673);
    verifyGeometry(portrait);
  });

  it('restores selected positions without moving a hand-edited sibling', () => {
    const nodes = layoutWorkflow({ viewport, shots: [shot(1)], shared: [], existingNodes: [], edges: [] });
    const before = structuredClone(nodes);
    nodes[1].position.x += 18;
    nodes[2].position.x += 24;
    nodes[3].position.y += 12;
    const arranged = arrangeWorkflowSelection(nodes, [], [nodes[1].id, nodes[2].id]);
    expect(arranged.slice(1, 3)).toEqual(before.slice(1, 3));
    expect(arranged[3]).toBe(nodes[3]);
    verifyGeometry(arranged);
  });

  it('exposes shared edges on focus without changing references or their order', () => {
    const shots = Array.from({ length: 10 }, (_, i) => ({ ...shot(i), assets: [] }));
    const shared = [node(T.upload, 'shared')];
    const edges = shots.map(s => ({ id: s.shotId, source: 'shared', target: s.video.id }));
    const nodes = layoutWorkflow({ viewport, shots, shared, edges, existingNodes: [] });
    expect(nodes.filter(n => n.type === T.upload)).toHaveLength(1);
    expect(projectWorkflowEdges(nodes, edges, []).filter(e => !e.hidden)).toHaveLength(0);
    expect(projectWorkflowEdges(nodes, edges, ['group-2']).filter(e => !e.hidden)).toEqual([edges[2]]);
    expect(projectWorkflowEdges(nodes, edges, ['shared'])).toEqual(edges);
    expect(edges[2]).not.toHaveProperty('hidden');
    verifyGeometry(nodes);
  });

  it.each([0, 500])('finds space for a blocked rerun with %i px extra width, preserving hand edits', extra => {
    const source = { ...shot(1), assets: [] };
    const [group, editor] = layoutWorkflow({ viewport, shots: [source], shared: [], existingNodes: [], edges: [] });
    group.width! += extra;
    group.style = { ...group.style, width: group.width };
    editor.position.y += 31;
    const blocker = {
      ...node(T.textAnnotation, 'right'), width: 1024, height: 1100,
      position: { x: group.position.x + group.width! + 64, y: group.position.y },
    };
    const { getState } = useCanvasStore;
    getState().setCanvasData([group, editor, blocker], []);
    const generate = () => {
      const state = getState();
      return createVideoOutputNode({
        sourceNodeId: editor.id, data: { aspectRatio: '9:16' },
        existingNodes: state.nodes, existingEdges: state.edges,
        addNodeBatch: state.addNodeBatch, addEdge: state.addEdge,
      });
    };
    const first = generate()!;
    getState().updateNodePosition(first, { x: 774, y: 72 });
    const before = structuredClone(getState().nodes);
    const second = generate()!;
    const after = getState().nodes;
    expect(after.slice(1, 4)).toEqual(before.slice(1, 4));
    expect(after.find(n => n.id === second)).toMatchObject({ parentId: group.id, extent: 'parent' });
    expect(after[0].width).toBe(group.width);
    if (extra) expect(after[0].height).toBe(group.height);
    else expect(after[0].height).toBeGreaterThan(group.height!);
    verifyGeometry(after);
    const start = resolveCanvasNodeRects(after, []).get(second)!;
    const position = { x: group.position.x - 100, y: group.position.y + 40 };
    for (const dragging of [true, false]) {
      getState().onNodesChange([{ type: 'position', id: group.id, position, dragging }]);
    }
    expect(resolveCanvasNodeRects(getState().nodes, []).get(second)).toMatchObject({ x: start.x - 100, y: start.y + 40 });
    getState().undo();
    getState().undo();
    expect(getState().nodes).toEqual(before);
  });

  it('keeps a boxed-in rerun attached above the frame instead of jumping over a wide obstacle', () => {
    const source = { ...shot(1), assets: [] };
    const [group, editor] = layoutWorkflow({ viewport, shots: [source], shared: [], existingNodes: [], edges: [] });
    const { x, y } = group.position;
    const right = { ...node(T.textAnnotation, 'right'), width: 5000, height: 700, position: { x: x + group.width! + 64, y } };
    const bottom = { ...node(T.textAnnotation, 'bottom'), width: 5000, height: 5000, position: { x, y: y + 800 } };
    const { getState } = useCanvasStore;
    getState().setCanvasData([group, editor, right, bottom], []);
    for (let run = 0; run < 2; run++) {
      const state = getState();
      createVideoOutputNode({
        sourceNodeId: editor.id, data: { aspectRatio: '9:16' },
        existingNodes: state.nodes, existingEdges: state.edges,
        addNodeBatch: state.addNodeBatch, addEdge: state.addEdge,
      });
    }
    const { nodes } = getState();
    const rerun = nodes[nodes.length - 1];
    expect(rerun.parentId).toBe(group.id);
    expect(rerun.extent).toBeUndefined();
    expect(rerun.position.y + rerun.height!).toBe(-48);
    expect(rerun.position.x).toBeGreaterThan(0);
    expect(rerun.position.x + rerun.width!).toBeLessThan(group.width!);
  });

  it('fits five four-image runs and videos in reverse order, keeping a rerun in shot three', () => {
    const shots = [1, 2, 3, 4, 5].map(i => ({ ...shot(i), image: node(T.imageEdit, 'image-' + i) }));
    shots.forEach(s => {
      s.video.data = { ...s.video.data, workflowImageNodeId: s.image.id, workflowImageOrder: 0 };
    });
    const nodes = layoutWorkflow({ viewport, shots, shared: [], existingNodes: [], edges: [] });
    const { getState } = useCanvasStore;
    getState().setCanvasData(nodes, []);
    const image = (index: number) => {
      const state = getState();
      createImageOutputBatchNodes({
        sourceNodeId: 'image-' + index, outputCount: 4, aspectRatio: '16:9',
        resultNodeTitle: 'Result', generationStartedAt: Date.now(), generationDurationMs: 100,
        existingNodes: state.nodes, existingEdges: state.edges,
        addNodeBatch: state.addNodeBatch, addEdge: state.addEdge,
      });
    };
    for (let i = 5; i >= 1; i--) {
      const state = getState();
      createVideoOutputNode({
        sourceNodeId: 'video-' + i, data: { aspectRatio: '9:16' },
        existingNodes: state.nodes, existingEdges: state.edges,
        addNodeBatch: state.addNodeBatch, addEdge: state.addEdge,
      });
      image(i);
    }
    const before = getState().nodes;
    expect(before.filter(n => n.type === T.exportImage && n.parentId)).toHaveLength(20);
    expect(before.filter(n => n.type === T.exportVideo && n.parentId)).toHaveLength(5);
    const candidates = before.filter(n => n.type === T.exportImage && n.parentId === 'group-3');
    expect(new Set(candidates.map(n => n.position.x)).size).toBe(2);
    expect(new Set(candidates.map(n => n.position.y)).size).toBe(2);
    expect(candidates[1].position.x + candidates[1].width!).toBeLessThan(before.find(n => n.id === 'video-3')!.position.x);
    verifyGeometry(before);
    for (const candidate of [...candidates].reverse()) {
      getState().updateNodeDataWithoutHistory(candidate.id, { imageUrl: candidate.id + '.png', isGenerating: false });
    }
    selectWorkflowImage({ videoNodeId: 'video-3', imageNodeId: candidates[2].id });
    const selected = getState().edges.find(e => e.target === 'video-3');
    expect(selected?.source).toBe(candidates[2].id);
    image(3);
    expect(getState().edges.filter(e => e.target === 'video-3')).toEqual([selected]);
    const after = getState().nodes;
    expect(after.slice(-4).every(n => n.parentId === 'group-3')).toBe(true);
    verifyGeometry(after);
    const rerunId = after[after.length - 1].id;
    const projected = (selected: string[]) =>
      projectWorkflowEdges(after, getState().edges, selected).find(edge => edge.target === rerunId);
    expect(projected([])?.hidden).toBe(true);
    expect(projected([rerunId])?.hidden).not.toBe(true);
    const arranged = arrangeWorkflow(after, getState().edges, ['group-3']);
    const others = (list: CanvasNode[]) => list.filter(n => n.id !== 'group-3' && n.parentId !== 'group-3');
    expect(others(arranged)).toEqual(others(before));
    verifyGeometry(arranged);
  });
});
