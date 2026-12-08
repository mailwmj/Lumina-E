// Bench-only fixture builder. Seeds the real canvas store with the two
// measurement fixtures from docs/plans/2026-12-07-canvas-drag-perf.md.
// Model ids are placeholders; nothing here is shipped in the production bundle.
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import {
  CANVAS_NODE_TYPES,
  type CanvasEdge,
  type CanvasNode,
  type CanvasNodeData,
  type CanvasNodeType,
} from '@/features/canvas/domain/canvasNodes';

export type BenchFixtureId = 'F1' | 'F2' | 'F3';

/** Ten-node cluster in F2 used by the marquee multi-select drag (hub first). */
const F2_MARQUEE_NODE_IDS = [
  'n-16', 'n-15', 'n-17', 'n-18', 'n-19',
  'n-31', 'n-32', 'n-33', 'n-34', 'n-35',
];
export type BenchDragMode = 'single' | 'marquee10';

export interface BenchFixture {
  id: BenchFixtureId;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: { x: number; y: number; zoom: number };
  dragNodeId: string;
  dragMode: BenchDragMode;
  /** Node ids used by the 10-node multi-select drag (dragNodeId first). */
  marqueeNodeIds: string[];
}

const PLACEHOLDER_IMAGE_MODEL = 'bench-placeholder-image-model';
const PLACEHOLDER_MODEL3D_MODEL = 'bench-placeholder-3d-model';

function node(
  id: string,
  type: CanvasNodeType,
  x: number,
  y: number,
  width: number,
  height: number,
  data: Partial<CanvasNodeData> = {}
): CanvasNode {
  const created = canvasNodeFactory.createNode(type, { x, y }, data);
  return { ...created, id, width, height, style: { width, height } };
}

function edge(
  source: string,
  target: string,
  data?: { valueType?: 'image' | 'text'; inputOrder?: number }
): CanvasEdge {
  return {
    id: `e-${source}-${target}`,
    source,
    target,
    sourceHandle: 'source',
    targetHandle: 'target',
    type: 'disconnectableEdge',
    data: data ? { ...data } : undefined,
  };
}

function imageAssetUrl(index: number): string {
  return `/bench-img/bench-${index}.png`;
}

function imagePreviewUrl(index: number): string {
  return `/bench-img/bench-${index}-preview.png`;
}

function imageFields(index: number) {
  return {
    imageUrl: imageAssetUrl(index),
    previewImageUrl: imagePreviewUrl(index),
    referenceImageUrl: imageAssetUrl(index),
  };
}

const LONG_PROMPT = [
  'A cinematic product still of a ceramic tea cup on a wet slate counter,',
  'single warm key light from camera left, soft bounce fill, shallow depth of field,',
  'fine clay grain and steam visible, muted sage and bone palette,',
  'editorial composition with generous negative space on the right third,',
  'shot on a 100mm macro lens, natural color, no text, no watermark.',
].join(' ');

function editNode(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  assetIndex: number,
  prompt: string
): CanvasNode {
  return node(id, CANVAS_NODE_TYPES.imageEdit, x, y, width, height, {
    ...imageFields(assetIndex),
    prompt,
    model: PLACEHOLDER_IMAGE_MODEL,
    aspectRatio: '1:1',
    isSizeManuallyAdjusted: true,
  });
}

function resultNode(
  id: string,
  x: number,
  y: number,
  size: number,
  assetIndex: number
): CanvasNode {
  return node(id, CANVAS_NODE_TYPES.exportImage, x, y, size, size, {
    ...imageFields(assetIndex),
    aspectRatio: '1:1',
    isSizeManuallyAdjusted: true,
  });
}

function model3dNode(id: string, x: number, y: number, width: number, height: number): CanvasNode {
  return node(id, CANVAS_NODE_TYPES.model3dGen, x, y, width, height, {
    prompt: 'Hand-thrown ceramic cup, matte bone glaze, subtle spiral on the foot ring.',
    model: PLACEHOLDER_MODEL3D_MODEL,
    outputCount: '8' as never,
  });
}

function buildF1(): BenchFixture {
  const editA = editNode('edit-a', 0, 0, 520, 360, 1, LONG_PROMPT);
  const editMain = editNode('edit-main', 700, 300, 560, 380, 2, LONG_PROMPT);
  const editC = editNode('edit-c', 700, 940, 520, 360, 3, LONG_PROMPT);
  const gen3d = model3dNode('gen-3d', 0, 760, 560, 520);

  // Nine image-result nodes: a 3x3 block to the right of the edit column.
  const results: CanvasNode[] = [];
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      const index = row * 3 + column;
      results.push(
        resultNode(
          `result-${index + 1}`,
          1500 + column * 400,
          40 + row * 400,
          340,
          ((index + 4) % 9) + 1
        )
      );
    }
  }

  const nodes = [editA, editMain, editC, gen3d, ...results];
  const edges = [
    edge('edit-a', 'edit-main', { valueType: 'image', inputOrder: 0 }),
    edge('edit-c', 'edit-main', { valueType: 'image', inputOrder: 1 }),
    edge('edit-main', 'result-1', { valueType: 'image', inputOrder: 0 }),
    edge('edit-main', 'result-2', { valueType: 'image', inputOrder: 0 }),
    edge('edit-a', 'result-3', { valueType: 'image', inputOrder: 0 }),
    edge('edit-a', 'result-4', { valueType: 'image', inputOrder: 0 }),
    edge('edit-c', 'result-5', { valueType: 'image', inputOrder: 0 }),
    edge('edit-c', 'result-6', { valueType: 'image', inputOrder: 0 }),
    edge('result-5', 'gen-3d', { valueType: 'image', inputOrder: 0 }),
    edge('result-6', 'gen-3d', { valueType: 'image', inputOrder: 1 }),
    edge('result-7', 'gen-3d', { valueType: 'image', inputOrder: 2 }),
    edge('result-8', 'gen-3d', { valueType: 'image', inputOrder: 3 }),
    edge('result-3', 'edit-c', { valueType: 'image', inputOrder: 1 }),
    edge('result-4', 'edit-c', { valueType: 'image', inputOrder: 2 }),
    edge('result-7', 'edit-main', { valueType: 'image', inputOrder: 2 }),
    edge('result-9', 'edit-a', { valueType: 'image', inputOrder: 1 }),
  ];

  return {
    id: 'F1',
    nodes,
    edges,
    viewport: { x: 40, y: 40, zoom: 0.62 },
    dragNodeId: 'edit-main',
    dragMode: 'single',
    marqueeNodeIds: ['edit-main'],
  };
}

function buildF2(): BenchFixture {
  // 150 nodes / 220 edges, mixed in the F1 ratio (9 results : 3 edits : 1 model3d),
  // laid out as a 15x10 grid. Images are shared between nodes so decoded bitmaps
  // stay bounded while the DOM and store size match a large canvas.
  const columns = 15;
  const rows = 10;
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const cellWidth = 560;
  const cellHeight = 620;

  for (let index = 0; index < columns * rows; index += 1) {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = column * cellWidth;
    const y = row * cellHeight;
    const slot = index % 13;
    const asset = (index % 3) + 1;
    if (slot < 9) {
      nodes.push(
        resultNode(`n-${index}`, x, y, 340, asset)
      );
    } else if (slot < 12) {
      nodes.push(editNode(`n-${index}`, x, y, 520, 360, asset, LONG_PROMPT));
    } else {
      nodes.push(model3dNode(`n-${index}`, x, y, 560, 400));
    }
  }

  // Hub node with degree 4 (2 in / 2 out) is the single-drag target.
  const hubId = 'n-16';
  const hubTargets = ['n-21', 'n-36'];
  const hubSources = ['n-11', 'n-1'];
  const usedPairs = new Set<string>();
  const pushEdge = (source: string, target: string) => {
    const key = `${source}->${target}`;
    if (usedPairs.has(key)) return;
    usedPairs.add(key);
    edges.push(edge(source, target, { valueType: 'image', inputOrder: 0 }));
  };

  for (const target of hubTargets) pushEdge(hubId, target);
  for (const source of hubSources) pushEdge(source, hubId);

  // Remaining edges follow the row grid so the graph stays acyclic-ish and local.
  let cursor = 0;
  for (let row = 0; row < rows && edges.length < 220; row += 1) {
    for (let column = 0; column < columns - 1 && edges.length < 220; column += 1) {
      const source = `n-${row * columns + column}`;
      const target = `n-${row * columns + column + 1}`;
      if (cursor % 3 === 0) {
        pushEdge(source, target);
      }
      cursor += 1;
    }
  }
  for (let index = 0; index < columns * (rows - 1) && edges.length < 220; index += 1) {
    const source = `n-${index}`;
    const target = `n-${index + columns}`;
    if (index % 2 === 0) pushEdge(source, target);
  }
  for (let index = 0; edges.length < 220 && index < columns * rows - 20; index += 5) {
    pushEdge(`n-${index}`, `n-${index + 20 > columns * rows - 1 ? index + 10 : index + 20}`);
  }

  return {
    id: 'F2',
    nodes,
    edges,
    viewport: { x: 60, y: 60, zoom: 0.15 },
    dragNodeId: hubId,
    dragMode: 'single',
    marqueeNodeIds: F2_MARQUEE_NODE_IDS,
  };
}

/** Small canvas (5 nodes): the "few nodes, same DPR" control for the pan bench. */
function buildF3(): BenchFixture {
  const editA = editNode('edit-a', 0, 0, 520, 360, 1, LONG_PROMPT);
  const editMain = editNode('edit-main', 700, 300, 560, 380, 2, LONG_PROMPT);
  const nodes = [
    editA,
    editMain,
    resultNode('result-1', 1500, 40, 340, 4),
    resultNode('result-2', 1500, 440, 340, 5),
    resultNode('result-3', 1500, 840, 340, 6),
  ];
  const edges = [
    edge('edit-a', 'edit-main', { valueType: 'image', inputOrder: 0 }),
    edge('edit-main', 'result-1', { valueType: 'image', inputOrder: 0 }),
    edge('edit-main', 'result-2', { valueType: 'image', inputOrder: 0 }),
    edge('edit-main', 'result-3', { valueType: 'image', inputOrder: 0 }),
  ];
  return {
    id: 'F3',
    nodes,
    edges,
    viewport: { x: 40, y: 40, zoom: 0.62 },
    dragNodeId: 'edit-main',
    dragMode: 'single',
    marqueeNodeIds: ['edit-main'],
  };
}

export interface BenchFixtureOptions {
  /** A/B probe `no-3d`: drop the 3D generation node and every edge touching it. */
  without3d?: boolean;
}

function without3dNodes(fixture: BenchFixture): BenchFixture {
  const dropped = new Set(
    fixture.nodes
      .filter((node) => node.type === CANVAS_NODE_TYPES.model3dGen)
      .map((node) => node.id)
  );
  if (dropped.size === 0) return fixture;
  return {
    ...fixture,
    nodes: fixture.nodes.filter((node) => !dropped.has(node.id)),
    edges: fixture.edges.filter((edge) => !dropped.has(edge.source) && !dropped.has(edge.target)),
    marqueeNodeIds: fixture.marqueeNodeIds.filter((id) => !dropped.has(id)),
  };
}

export function buildFixture(id: BenchFixtureId, options: BenchFixtureOptions = {}): BenchFixture {
  const fixture = id === 'F2' ? buildF2() : id === 'F3' ? buildF3() : buildF1();
  return options.without3d ? without3dNodes(fixture) : fixture;
}
