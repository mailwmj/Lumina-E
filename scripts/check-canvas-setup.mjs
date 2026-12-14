import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canvasChangeSetSchema } from '../canvas-agent/src/canvas/protocol.ts';
import { canvasNodeFactory } from '../src/features/canvas/application/canvasServices.ts';
import { CANVAS_NODE_TYPES } from '../src/features/canvas/domain/canvasNodes.ts';
import { applyCanvasChangeSet } from '../src/features/canvas-agent/application/canvasChangeSet.ts';

export function checkImageSetup(input, uploadIds) {
  const proposal = canvasChangeSetSchema.parse(input);
  if (new Set(uploadIds).size !== uploadIds.length) throw new Error('Duplicate upload ID');
  const nodes = uploadIds.map(id => ({
    ...canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }), id,
  }));
  const graph = applyCanvasChangeSet({ nodes, edges: [] }, proposal);
  for (const op of proposal.operations) {
    if (op.type === 'connect_nodes') continue;
    if (op.type !== 'create_node' || op.nodeType !== CANVAS_NODE_TYPES.imageEdit) {
      throw new Error('Image setup accepts only new image generation nodes and their connections.');
    }
  }
  for (const shot of graph.nodes.slice(nodes.length)) {
    const inputs = graph.edges.filter(edge => edge.target === shot.id);
    if (!shot.data.prompt.trim()) throw new Error('Missing shot prompt');
    if (inputs.length < 2) continue;
    const references = new Set([...shot.data.prompt.matchAll(/图片\s*(\d+)/gu)].map(match => Number(match[1])));
    const named = new Set(shot.data.prompt.match(/[a-zA-Z0-9_-]+/g));
    for (const edge of inputs) {
      const index = edge.data.inputOrder + 1;
      if (!references.has(index) && !named.has(edge.source)) throw new Error(`${shot.data.displayName}: missing 图片${index} (${edge.source})`);
    }
  }
  return graph;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , file, ...uploadIds] = process.argv;
  if (!file) throw new Error('Usage: npm run check:canvas-setup -- setup.json [upload-id ...]');
  const path = resolve(process.env.INIT_CWD ?? process.cwd(), file);
  const { result } = checkImageSetup(JSON.parse(readFileSync(path, 'utf8')), uploadIds);
  console.log(`${result.createdNodeIds.length} shots, ${result.connectedEdgeIds.length} connections`);
}
