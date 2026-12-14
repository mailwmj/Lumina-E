import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { expect, it } from 'vitest';
import { checkImageSetup } from './check-canvas-setup.mjs';
import { startHttpServer } from '../canvas-agent/src/server/http';
import { canvasAgentToolSchemas, CANVAS_AGENT_PROTOCOL_VERSION } from '../canvas-agent/src/canvas/protocol';
import { canvasNodeFactory } from '../src/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES } from '../src/features/canvas/domain/canvasNodes';
import { canvasNodeDefinitions } from '../src/features/canvas/domain/nodeRegistry';
import { buildCanvasAgentSnapshot } from '../src/features/canvas-agent/application/canvasAgentSnapshot';
import { applyCanvasChangeSet, parsePendingCanvasChangeProposal } from '../src/features/canvas-agent/application/canvasChangeSet';
import { consumeCanvasAgentEvents } from '../src/features/canvas-agent/infrastructure/canvasAgentBridge';
import { useCanvasStore } from '../src/stores/canvasStore';

function snapshot(nodes, edges) {
  return buildCanvasAgentSnapshot({
    projectId: 'winter', projectName: 'Winter', nodes, edges,
    selectedNodeIds: [], viewport: { x: 0, y: 0, zoom: 1 },
  });
}

it('projects every registered node through its declared permissions without exposing media or task data', () => {
  const marker = `test-key-SENTINEL-${randomUUID()}@upstream.invalid`;
  const nodes = Object.values(CANVAS_NODE_TYPES).map(type =>
    canvasNodeFactory.createNode(type, { x: 0, y: 0 }, {
      imageUrl: marker, referenceImageUrl: marker, previewImageUrl: marker, videoUrl: marker,
      audioUrl: marker, generationErrorDetails: marker, generationJobId: marker,
    }));
  const state = snapshot(nodes, []);
  expect(state.protocolVersion).toBe(CANVAS_AGENT_PROTOCOL_VERSION);
  expect(JSON.stringify(state)).not.toContain(marker);
  expect(state.capabilities.nodeTypes).toHaveLength(nodes.length);
  for (const node of nodes) {
    const definition = canvasNodeDefinitions[node.type];
    const capability = state.capabilities.nodeTypes.find(entry => entry.nodeType === node.type);
    expect(capability).toMatchObject({ ...definition.agent, nodeType: node.type });
    expect(capability.readableFields).toEqual(expect.arrayContaining(capability.writableFields));
    expect(new Set(capability.readableFields).size).toBe(capability.readableFields.length);
    expect(new Set(capability.writableFields).size).toBe(capability.writableFields.length);
  }
});

it('round trips each writable field and rejects it on every node outside its declared scope', () => {
  const samples = {
    displayName: 'Edited', prompt: 'A photo', model: 'studio', size: '4K', outputCount: 2,
    requestAspectRatio: '3:4', extraParams: { quality: 'high' }, inputText: 'Question',
    textApiId: 'api', textModelId: 'model', textReasoningEffort: 'medium', content: 'Note',
    gridRows: 3, gridCols: 3, ratioControlMode: 'overall', globalPrompt: 'Scene',
    frames: Array.from({ length: 4 }, (_, i) => ({ id: String(i), description: 'Shot', referenceIndex: null })),
    aspectRatio: '3:4', resolution: '480p', duration: 10, inputMode: 'automatic', hasAudio: true,
    returnLastFrame: true, seed: 123, camerafixed: true, watermark: true, generationMode: 'edit',
  };
  const definitions = Object.values(canvasNodeDefinitions);
  const fields = new Set(definitions.flatMap(definition => definition.agent.writableFields));
  expect(fields).toEqual(new Set(Object.keys(samples)));
  for (const { type, agent } of definitions) {
    const node = canvasNodeFactory.createNode(type, { x: 0, y: 0 });
    for (const field of fields) {
      const data = { [field]: samples[field] };
      const apply = () => applyCanvasChangeSet({ nodes: [node], edges: [] }, {
        projectId: 'winter', baseRevision: 'r17', summary: 'Update',
        operations: [{ type: 'update_node', nodeId: node.id, data }],
      });
      if (!agent.writableFields.includes(field)) {
        expect(apply).toThrow(expect.objectContaining({ code: 'FIELD_NOT_WRITABLE' }));
        continue;
      }
      const after = apply();
      expect(snapshot(after.nodes, after.edges).nodes[0].data, `${type}.${field}`).toMatchObject(data);
    }
  }
});

it('applies a multi-shot bridge proposal in reference order with one undo and rejects stale replays', async () => {
  const controller = new AbortController();
  const config = { url: 'http://127.0.0.1:0', token: randomUUID(), origins: [] };
  const server = startHttpServer(config);
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const client = randomUUID();
  const events = new EventEmitter();
  const ready = once(events, 'ready');
  const stream = consumeCanvasAgentEvents({ ...config, url }, client, controller.signal, {
    onOpen: () => events.emit('ready'),
    onEvent: event => events.emit(event.type, event.payload),
  }).catch(error => {
    if (!controller.signal.aborted) events.emit('error', error);
  });
  const post = async (path, body) => {
    const res = await fetch(`${url}${path}?clientId=${client}`, {
      method: 'POST', signal: controller.signal, body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    });
    return res.json();
  };
  const { getState } = useCanvasStore;
  try {
    await ready;
    const refs = ['wool', 'snow'].map(id => ({
      ...canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, { imageUrl: `/private/${id}.png` }), id,
    }));
    getState().setCanvasData(refs, []);
    const original = structuredClone(getState().nodes);
    const state = snapshot(original, []);
    expect(await post('/canvas/state', state)).toMatchObject({ ok: true });
    const request = {
      name: 'canvas_propose_changes',
      input: {
        projectId: state.projectId, baseRevision: state.revision, summary: 'Three shots',
        operations: ['detail', 'full', 'packaging'].flatMap(clientId => [
          { type: 'create_node', nodeType: CANVAS_NODE_TYPES.imageEdit, clientId,
            data: { displayName: clientId, prompt: `图片1 product, 图片2 style: ${clientId}`, model: 'studio', size: '2K', requestAspectRatio: '3:4', outputCount: 2 } },
          ...refs.map(({ id }) => ({ type: 'connect_nodes', sourceNodeId: id, targetNodeId: clientId })),
        ]),
      },
    };
    const uploadIds = refs.map(ref => ref.id);
    expect(checkImageSetup(request.input, uploadIds).result.createdNodeIds).toHaveLength(3);
    const wrongType = structuredClone(request.input);
    wrongType.operations[0].nodeType = 'imageEditNode';
    expect(() => checkImageSetup(wrongType, uploadIds)).toThrow(/Unknown node type/);
    const missingReference = structuredClone(request.input);
    missingReference.operations[0].data.prompt = '图片1 only';
    expect(() => checkImageSetup(missingReference, uploadIds)).toThrow(/图片2/);
    missingReference.operations[0].data.prompt = 'wool product, snow style';
    expect(checkImageSetup(missingReference, uploadIds).result.createdNodeIds).toHaveLength(3);
    const proposed = once(events, 'change_proposal', { signal: AbortSignal.timeout(3000) });
    const response = post('/api/tools', request);
    const [payload] = await proposed;
    const { proposalId, changeSet } = parsePendingCanvasChangeProposal(payload);
    const result = getState().applyAgentChangeSet(changeSet);
    await post('/canvas/result', { proposalId, status: 'applied', result });
    expect(await response).toMatchObject({ ok: true, result: { status: 'applied', result } });
    const { nodes, edges } = getState();
    expect(nodes.slice(0, 2)).toEqual(original);
    expect(new Set(nodes.slice(2).map(node => node.position.y)).size).toBe(3);
    expect(edges).toHaveLength(6);
    for (const node of nodes.slice(2)) {
      expect(node.data).toMatchObject({ outputCount: 2, requestAspectRatio: '3:4', size: '2K' });
      expect(edges.filter(edge => edge.target === node.id).map(edge => [edge.source, edge.data.inputOrder]))
        .toEqual([['wool', 0], ['snow', 1]]);
    }
    await post('/canvas/state', snapshot(nodes, edges));
    expect(await post('/api/tools', request)).toMatchObject({ ok: false, error: { code: 'REVISION_STALE' } });
    expect(getState().undo()).toBe(true);
    expect(getState().nodes).toEqual(original);
    expect(getState().edges).toHaveLength(0);
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await stream;
    getState().setCanvasData([], []);
  }
});

it('rejects unknown operations, overlong batches and invalid action bounds at the protocol boundary', () => {
  const operation = { type: 'move_node', nodeId: 'node', position: { x: 0, y: 0 } };
  const proposal = operations => canvasAgentToolSchemas.canvas_propose_changes.safeParse({
    projectId: 'p', baseRevision: 'r', summary: 'Move', operations,
  }).success;
  expect(proposal(Array(100).fill(operation))).toBe(true);
  expect(proposal(Array(101).fill(operation))).toBe(false);
  expect(proposal([{ type: 'delete_node', nodeId: 'node' }])).toBe(false);
  for (const tool of ['canvas_run_nodes', 'canvas_wait_for_nodes', 'canvas_get_node_images']) {
    const parse = n => canvasAgentToolSchemas[tool].safeParse({
      projectId: 'p', ...(tool === 'canvas_run_nodes' ? { baseRevision: 'r' } : {}),
      nodeIds: Array.from({ length: n }, (_, i) => String(i)),
    });
    expect(parse(13).success).toBe(false);
    expect(parse(0).success).toBe(false);
    expect(parse(12).success).toBe(true);
  }
});

it('round trips Agent writes through snapshots and rejects wrong types and out-of-scope fields atomically', () => {
  const apply = (graph, operations) => applyCanvasChangeSet(graph, {
    projectId: 'winter', baseRevision: 'r17', summary: 'Set output count', operations,
  });
  const create = outputCount => ({
    type: 'create_node', clientId: 'shot', nodeType: CANVAS_NODE_TYPES.imageEdit, data: { outputCount },
  });
  const initial = apply({ nodes: [], edges: [] }, [create(2)]);
  const update = data => ({ type: 'update_node', nodeId: initial.nodes[0].id, data });
  const readBack = graph => snapshot(graph.nodes, graph.edges).nodes[0].data;
  const updated = apply(initial, [update({ outputCount: 4 })]);
  expect(readBack(initial).outputCount).toBe(2);
  expect(readBack(updated).outputCount).toBe(4);
  for (const value of ['1', 0, 3, 5, false, null, {}, []]) {
    expect(() => apply(initial, [create(value)])).toThrow(/unsupported/);
    expect(() => apply(initial, [update({ outputCount: value })])).toThrow(/unsupported/);
  }
  for (const field of ['imageUrl', 'referenceImageUrl', 'generationJobId', 'transparentBackground']) {
    expect(() => apply(initial, [update({ outputCount: 4 }), update({ [field]: true })])).toThrow(/not writable/);
  }
  expect(readBack(initial)).not.toHaveProperty('transparentBackground');
  expect(readBack(initial).outputCount).toBe(2);
  const batch = Array.from({ length: 50 }, (_, index) => [
    { ...create(1), clientId: String(index) },
    { ...update({ outputCount: 4 }), nodeId: String(index) },
  ]).flat();
  const graph = apply({ nodes: [], edges: [] }, batch);
  expect(snapshot(graph.nodes, []).nodes.map(node => node.data.outputCount)).toEqual(Array(50).fill(4));
});
