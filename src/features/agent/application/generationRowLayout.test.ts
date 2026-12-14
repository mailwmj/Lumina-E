import { describe, expect, it } from 'vitest';

import { createImageOutputBatchNodes } from '@/features/canvas/application/imageOutputBatch';
import { resolveCanvasNodeRects } from '@/features/canvas/application/imageResultPlacement';
import { useCanvasStore } from '@/stores/canvasStore';
import { CANVAS_NODE_TYPES, type CanvasNode, type CanvasNodeType } from '@/features/canvas/domain/canvasNodes';
import { resolveGenerationRowPositions } from './generationRowLayout';

function node(
  id: string,
  type: CanvasNodeType,
  rect: { x: number; y: number; width: number; height: number },
  data: Record<string, unknown> = {},
): CanvasNode {
  return {
    id,
    type,
    position: { x: rect.x, y: rect.y },
    measured: { width: rect.width, height: rect.height },
    data,
  } as CanvasNode;
}

const generation = (id: string, x: number, y: number, outputCount = 1) =>
  node(id, CANVAS_NODE_TYPES.imageEdit, { x, y, width: 520, height: 320 }, { outputCount });
const result = (id: string, x: number, y: number) =>
  node(id, CANVAS_NODE_TYPES.exportImage, { x, y, width: 288, height: 288 });

function overlaps(a: { x: number; y: number; width: number; height: number }, b: typeof a): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

describe('resolveGenerationRowPositions', () => {
  const viewport = { currentViewport: { x: 0, y: 0, zoom: 1 }, canvasViewportSize: { width: 0, height: 0 } };
  it('stacks a conversation downward in its own column instead of extending the canvas to the right', () => {
    const nodes = [
      generation('gen-1', 1000, 0),
      result('res-1', 1592, 16),
      // Unrelated work further right must not pull the conversation over.
      node('other', CANVAS_NODE_TYPES.upload, { x: 4000, y: 0, width: 300, height: 300 }),
    ];

    const [position] = resolveGenerationRowPositions({
      viewport, edges: [],
      nodes,
      threadNodeIds: ['gen-1', 'res-1'],
      referenceNodeIds: ['res-1'],
      rows: [{ outputCount: 1 }],
    });

    expect(position.x).toBe(1000);
    expect(position.y).toBeGreaterThanOrEqual(320);
    expect(position.y).toBeLessThan(600);
  });

  it('reserves room for results that have not been created yet', () => {
    // A 2x2 batch on 1:1 is 592px tall, centered on the generation node.
    const [position] = resolveGenerationRowPositions({
      viewport, edges: [],
      nodes: [generation('gen-1', 0, 0, 4)],
      threadNodeIds: ['gen-1'],
      referenceNodeIds: [],
      rows: [{ outputCount: 1 }],
    });

    expect(position.x).toBe(0);
    expect(position.y).toBeGreaterThanOrEqual(160 + 296);
  });

  it('places several rows of one call under each other without overlapping', () => {
    const positions = resolveGenerationRowPositions({
      viewport, edges: [],
      nodes: [],
      threadNodeIds: [],
      referenceNodeIds: [],
      rows: [{ outputCount: 4 }, { outputCount: 2 }, { outputCount: 1 }],
    });

    expect(new Set(positions.map((position) => position.x)).size).toBe(1);
    const tops = positions.map((position) => position.y);
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    // Each row is at least as tall as its result block, so the next generation node starts below it.
    expect(tops[1] - tops[0]).toBeGreaterThanOrEqual(592 / 2 + 320 / 2);
  });

  it('starts a new conversation next to its reference image', () => {
    const [position] = resolveGenerationRowPositions({
      viewport, edges: [],
      nodes: [node('ref', CANVAS_NODE_TYPES.upload, { x: 0, y: 500, width: 300, height: 300 })],
      threadNodeIds: [],
      referenceNodeIds: ['ref'],
      rows: [{ outputCount: 1 }],
    });

    expect(position.x).toBe(460);
    expect(position.y + 347 / 2).toBeCloseTo(650, -1);
  });

  it('starts a new conversation without references in a fresh column right of the canvas', () => {
    const [position] = resolveGenerationRowPositions({
      viewport, edges: [],
      nodes: [generation('earlier-thread', 0, 0), result('earlier-result', 592, 16)],
      threadNodeIds: [],
      referenceNodeIds: [],
      rows: [{ outputCount: 1 }],
    });

    expect(position.x).toBe(592 + 288 + 160);
  });

  it('slides a row below a node the user put in the column, keeping the column', () => {
    const blocker = node('blocker', CANVAS_NODE_TYPES.upload, { x: 1200, y: 420, width: 400, height: 400 });
    const [position] = resolveGenerationRowPositions({
      viewport, edges: [],
      nodes: [generation('gen-1', 1000, 0), blocker],
      threadNodeIds: ['gen-1'],
      referenceNodeIds: [],
      rows: [{ outputCount: 1 }],
    });

    expect(position.x).toBe(1000);
    expect(overlaps({ ...position, width: 520 + 72 + 288, height: 320 }, { x: 1200, y: 420, width: 400, height: 400 }))
      .toBe(false);
    expect(position.y).toBeGreaterThan(820);
  });
});

describe('agent generation near the working area', () => {
  const viewport = {
    currentViewport: { x: -1000, y: -500, zoom: 0.5 },
    canvasViewportSize: { width: 900, height: 600 },
  };

  it('keeps a fresh conversation in the visible area despite distant outliers', () => {
    const [position] = resolveGenerationRowPositions({
      nodes: [result('outlier', 88000, -50000)], edges: [], viewport,
      threadNodeIds: [], referenceNodeIds: [], rows: [{ outputCount: 4 }],
    });
    expect(position.x).toBeGreaterThanOrEqual(2000);
    expect(position.x + 1184).toBeLessThanOrEqual(3800);
    expect(position.y).toBeGreaterThanOrEqual(1000);
    expect(position.y + 320).toBeLessThanOrEqual(2200);
  });

  it('continues from the latest generation even if older nodes or outputs were moved', () => {
    const [position] = resolveGenerationRowPositions({
      nodes: [generation('older', -30000, 10000), generation('current', 3200, 1400), result('moved', 3792, 80000)],
      edges: [], viewport,
      threadNodeIds: ['older', 'current', 'moved'], referenceNodeIds: [], rows: [{ outputCount: 1 }],
    });
    expect(position.x).toBe(3200);
    expect(position.y).toBeGreaterThan(1720);
    expect(position.y).toBeLessThan(2000);
  });

  it('reserves the entire result grid of a different conversation before it is measured', () => {
    const ref = result('ref', 0, 0);
    const [position] = resolveGenerationRowPositions({
      nodes: [ref, generation('other', -152, 340, 4)], edges: [], viewport,
      threadNodeIds: [], referenceNodeIds: ['ref'], rows: [{ outputCount: 4 }],
    });
    // The other source's 2x2 results start at x=440, y=204 and end at y=796.
    expect(overlaps({ ...position, width: 520, height: 347 }, { x: 440, y: 204, width: 592, height: 592 })).toBe(false);
  });
});

it('runs the row plan through real changes, concurrent output batches and undo without moving the reference', () => {
  const ref = node('reference', CANVAS_NODE_TYPES.upload, { x: 200, y: 400, width: 240, height: 240 }, {
    imageUrl: 'file:///product.png', aspectRatio: '9:16',
  });
  const canvas = useCanvasStore.getState();
  canvas.setCanvasData([ref], []);
  try {
    const counts = [4, 2, 1] as const;
    const positions = resolveGenerationRowPositions({
      nodes: [ref], edges: [], viewport: canvas, threadNodeIds: [], referenceNodeIds: ['reference'],
      rows: counts.map((outputCount) => ({ outputCount })),
    });
    const created = canvas.applyAgentChangeSet({
      projectId: 'local-layout', baseRevision: 'test', summary: 'Portrait series',
      operations: counts.flatMap((outputCount, i) => [
        {
          type: 'create_node' as const, clientId: String(i), nodeType: CANVAS_NODE_TYPES.imageEdit,
          position: positions[i], data: { prompt: 'product', outputCount },
        },
        { type: 'connect_nodes' as const, sourceNodeId: 'reference', targetNodeId: String(i) },
      ]),
    });
    for (const index of [2, 1, 0]) {
      const state = useCanvasStore.getState();
      const sourceNodeId = created.nodeIdMap[String(index)];
      const results = createImageOutputBatchNodes({
        sourceNodeId, outputCount: counts[index], aspectRatio: '9:16',
        resultNodeTitle: 'Portrait', generationStartedAt: 100, generationDurationMs: 300,
        existingNodes: state.nodes, existingEdges: state.edges,
        addNodeBatch: state.addNodeBatch, addEdge: state.addEdge,
      });
      const next = useCanvasStore.getState();
      const rects = resolveCanvasNodeRects(next.nodes, next.edges);
      const first = rects.get(results[0].nodeId)!;
      const last = rects.get(results[results.length - 1].nodeId)!;
      const source = rects.get(sourceNodeId)!;
      expect(first.x).toBe(source.x + 520 + 72);
      expect(Math.abs((first.y + last.y + last.height) / 2 - (source.y + source.height / 2))).toBeLessThanOrEqual(0.5);
    }
    const { nodes, edges } = useCanvasStore.getState();
    expect(nodes).toHaveLength(11);
    const rects = [...resolveCanvasNodeRects(nodes, edges).values()];
    rects.forEach((rect, i) => {
      expect(rects.slice(i + 1).some((other) => overlaps(rect, other))).toBe(false);
    });
    expect(nodes[0].position).toEqual({ x: 200, y: 400 });
    for (const _ of useCanvasStore.getState().history.past) expect(canvas.undo()).toBe(true);
    expect(useCanvasStore.getState().nodes.map((item) => item.id)).toEqual(['reference']);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
  } finally {
    canvas.setCanvasData([], []);
  }
});
