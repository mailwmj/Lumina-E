// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from 'vitest';
import { asSchema } from 'ai';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES as kind } from '@/features/canvas/domain/canvasNodes';
import { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { TurnBudgetCounter } from '../turnBudget';
import { createWorkflowReview, type WorkflowReview } from '../workflowApproval';
import { createWorkflowTools } from './workflowTools';

const projectId = 'chat-tools';
const requestId = 'approved-request';
const options = { toolCallId: 'call', messages: [], context: {} };
const canvas = useCanvasStore.getState;
const asset = canvasNodeFactory.createNode(kind.upload, { x: 0, y: 0 }, {
  imageUrl: '/private/source.png', displayName: 'Reference', sourceFileName: '/private/source.png',
});
const shots = [{
  id: 'A', image: { prompt: 'Sunrise', outputCount: 2 as const, references: [asset.id] },
  video: { prompt: 'Zoom in', references: ['$image', asset.id], inputMode: 'first-last' as const },
}];

function setup(limit: number) {
  const runs = new WorkflowRuns();
  const budget = new TurnBudgetCounter(limit, 0);
  const approved = new Map<string, { requestId: string; review: WorkflowReview }>();
  const tools = createWorkflowTools({ projectId, runs, budget, approved, imageModelId: 'selected', imageResolution: '2K' });
  return { tools, runs, budget, approved };
}

beforeEach(() => {
  useProjectStore.setState({ currentProjectId: projectId, currentProject: {
    id: projectId, name: 'Tools', nodes: [], edges: [], history: { past: [], future: [] },
    viewport: { x: 0, y: 0, zoom: 1 }, nodeCount: 0, createdAt: 1, updatedAt: 1,
  } });
  useManagedSessionStore.setState({ status: 'authenticated', session: { account: {
    user_id: 'private-user', display_name: 'User', enterprise_name: '', username: 'user', must_change_password: false,
  } } });
  useManagedCatalogStore.getState().setModels([{
    public_model_id: 'selected', display_name: 'Still', capability: 'image', sort_order: 1,
    supports_edit: true, max_reference_images: 2, options: { aspect_ratios: ['1:1'], resolutions: ['1K', '2K'] },
  }, {
    public_model_id: 'film', display_name: 'Film', capability: 'video', sort_order: 2,
    options: {
      aspect_ratios: ['16:9'], resolutions: ['720p'], durations: [5], default_duration: 5,
      default_resolution: '720p', default_aspect_ratio: '16:9', min_images: 1, max_images: 2,
      max_videos: 0, max_audios: 0, max_total: 2, modes: ['frames'],
      reference_landscape_only: false, billing_unit: 'second', sale_prices: { '720p': 100 },
    },
  }]);
  canvas().setCanvasData([asset], []);
});

afterEach(() => {
  canvas().setCanvasData([], []);
  useProjectStore.setState({ currentProjectId: null, currentProject: null });
  useManagedSessionStore.setState({ session: null, status: 'idle' });
  useManagedCatalogStore.getState().clear();
  localStorage.clear();
});

async function prepare(limit: number) {
  const ctx = setup(limit);
  await ctx.tools.build_workflow.execute({ shots }, options);
  const imageId = canvas().nodes.find(node => node.type === kind.imageEdit)!.id;
  const videoId = canvas().nodes.find(node => node.type === kind.autoVideo)!.id;
  const nodeIds = [imageId, videoId];
  const review = await createWorkflowReview(projectId, nodeIds);
  ctx.approved.set(options.toolCallId, { requestId, review });
  return { ...ctx, imageId, videoId, nodeIds };
}

it('round-trips provider-facing JSON schemas and validates their inputs with AI SDK', async () => {
  const { tools } = setup(4);
  const inputs = {
    list_models: {}, get_workflow_context: { offset: 0 }, build_workflow: { shots },
    update_workflow: { updates: [{ nodeId: 'generator', prompt: 'Zoom in slowly' }] },
    run_workflow: { nodeIds: ['generator'] }, workflow_status: { requestId },
    select_workflow_image: { imageNodeId: 'image', videoNodeId: 'video' },
  };
  for (const [name, specification] of Object.entries(tools)) {
    const input = inputs[name as keyof typeof inputs];
    const schema = asSchema<unknown>(specification.inputSchema);
    const parsed = JSON.parse(JSON.stringify(await schema.jsonSchema));
    expect(parsed).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(parsed.properties).sort()).toEqual(Object.keys(input).sort());
    expect(await schema.validate!(input)).toMatchObject({ success: true, value: input });
    expect(!!specification.needsApproval).toBe(name === 'run_workflow');
  }
});

it('updates two stages in place without charge, preserving existing selections, connections, and positions in one undo', async () => {
  const { tools, videoId, imageId, budget, approved } = await prepare(3);
  const id = canvas().addNode(kind.exportImage, { x: 0, y: 0 }, { imageUrl: 'picked.png' });
  canvas().addEdge(imageId, id);
  await tools.select_workflow_image.execute({ videoNodeId: videoId, imageNodeId: id }, options);
  const before = canvas();
  const updates = [
    { nodeId: videoId, prompt: 'Track the bird', duration: 5 },
    { nodeId: imageId, resolution: '1K', outputCount: 1 as const },
  ];
  await expect(tools.update_workflow.execute({ updates }, options)).resolves.toEqual({ updatedNodeIds: [videoId, imageId] });
  expect(canvas().nodes.find(n => n.id === imageId)?.data).toMatchObject({ size: '1K', outputCount: 1 });
  expect(canvas().nodes.find(n => n.id === videoId)?.data).toMatchObject({ prompt: 'Track the bird', workflowSelectedImageId: id });
  expect(canvas().nodes.map(n => n.position)).toEqual(before.nodes.map(n => n.position));
  expect(canvas().edges).toEqual(before.edges);
  expect(budget.remaining).toBe(3);
  expect(approved.size).toBe(1);
  canvas().undo();
  expect(canvas().nodes.find(n => n.id === imageId)?.data).toMatchObject({ size: '2K', outputCount: 2 });
  expect(canvas().nodes.find(n => n.id === videoId)?.data).toMatchObject({ prompt: 'Zoom in', workflowSelectedImageId: id });
});

it('validates the reserved first frame, rejects invalid edits atomically and invalidates previous approvals', async () => {
  const { tools, nodeIds, videoId, imageId } = await prepare(3);
  const valid = { nodeId: videoId, prompt: 'Start with @图片1 then reach @图片2' };
  const before = canvas().nodes;
  for (const invalid of [
    { nodeId: imageId }, { nodeId: imageId, duration: 5 }, { nodeId: imageId, model: 'missing' },
    { nodeId: imageId, references: ['other'], prompt: 'replace' }, { nodeId: asset.id, prompt: 'edit' },
    { nodeId: imageId, prompt: 'new', position: { x: 0, y: 99 } }, valid,
  ]) {
    await expect(tools.update_workflow.execute({ updates: [valid, invalid] }, options)).rejects.toThrow();
    expect(canvas().nodes).toBe(before);
  }
  await expect(tools.update_workflow.execute({ updates: [{ ...valid, prompt: '@图片3' }] }, options))
    .rejects.toThrow('invalid_workflow_video_inputs');
  await tools.update_workflow.execute({ updates: [valid] }, options);
  await expect(tools.run_workflow.execute({ nodeIds }, options)).rejects.toThrow('workflow_changed');
  const pending = canvas().addNode(kind.exportImage, { x: 0, y: 0 }, { isGenerating: true });
  canvas().addEdge(imageId, pending);
  await expect(tools.update_workflow.execute({ updates: [{ nodeId: imageId, prompt: 'New' }] }, options))
    .rejects.toThrow('workflow_already_running');
});

it('rejects raw file imports, duplicate shots and unknown models without edits', async () => {
  const { tools } = setup(4);
  const injected = { shots, images: [{ clientId: 'a', source: '/private/file.png' }] };
  for (const input of [injected, { shots: [...shots, ...shots] }, { shots: [{ id: 'x', image: { model: 'offline', prompt: 'x' } }] }]) {
    await expect(tools.build_workflow.execute(input, options)).rejects.toThrow('invalid_workflow');
  }
  expect(canvas().nodes).toEqual([asset]);
});

it('uses panel defaults and canvas references, then pins a candidate without charging or releasing private data', async () => {
  const { tools, imageId, videoId, budget } = await prepare(3);
  await expect(tools.list_models.execute({}, options)).resolves.toMatchObject({
    models: [{ public_model_id: 'selected' }, { public_model_id: 'film', sale_prices: { '720p': 100 } }],
  });
  expect(canvas().nodes.find(n => n.id === imageId)?.data).toMatchObject({ model: 'selected', size: '2K' });
  const candidate = canvas().addNode(kind.exportImage, { x: 0, y: 0 }, { imageUrl: '/private/result.png' });
  canvas().addEdge(imageId, candidate);
  const selection = { imageNodeId: candidate, videoNodeId: videoId };
  await expect(tools.select_workflow_image.execute(selection, options)).resolves.toEqual(selection);
  const context = await tools.get_workflow_context.execute({}, options);
  expect(context).toMatchObject({
    nodes: expect.arrayContaining([expect.objectContaining({ id: candidate, data: expect.objectContaining({ status: 'ready' }) })]),
    edges: expect.arrayContaining([expect.objectContaining({ source: candidate, target: videoId, inputOrder: 0 })]),
  });
  expect(JSON.stringify(context)).not.toMatch(/private|base64/);
  expect(budget.remaining).toBe(3);
  expect(canvas().nodes.some(n => n.data.isGenerating)).toBe(false);
});

it('blocks stale asynchronous builds and calls from previous accounts', async () => {
  const { tools } = setup(4);
  const pending = tools.build_workflow.execute({ shots }, options);
  canvas().updateNodeData(asset.id, { imageUrl: 'updated' });
  await expect(pending).rejects.toThrow('workflow_changed');
  useManagedSessionStore.setState({ status: 'unauthenticated', session: null });
  await expect(tools.get_workflow_context.execute({}, options)).rejects.toThrow('workflow_account_changed');
  expect(canvas().nodes).toHaveLength(1);
});

it('requires the exact approved call, current canvas and enough budget for every image before reserving a run', async () => {
  const { tools, nodeIds, imageId, budget, runs } = await prepare(1);
  const run = tools.run_workflow.execute;
  await expect(run({ nodeIds }, { ...options, toolCallId: 'other' })).rejects.toThrow('workflow_approval_required');
  await expect(run({ nodeIds }, options)).rejects.toThrow('workflow_budget_exhausted');
  canvas().updateNodeData(imageId, { prompt: 'Changed after approval' });
  await expect(run({ nodeIds }, options)).rejects.toThrow(/workflow_changed|workflow_approval/);
  await expect(runs.status({ projectId, requestId })).rejects.toThrow('workflow_request_not_found');
  expect(budget.remaining).toBe(1);
  expect(canvas().nodes.some(n => n.data.isGenerating)).toBe(false);
});

it('releases the full image reservation when native preflight detects a running job', async () => {
  const { tools, imageId, nodeIds, approved, budget } = await prepare(2);
  const pending = canvas().addNode(kind.exportImage, { x: 0, y: 0 }, { isGenerating: true });
  canvas().addEdge(imageId, pending);
  approved.set(options.toolCallId, { requestId, review: await createWorkflowReview(projectId, nodeIds) });
  await expect(tools.run_workflow.execute({ nodeIds }, options)).rejects.toThrow('workflow_already_running');
  expect(budget.snapshot()).toEqual({ limit: 2, used: 0 });
  await expect(tools.workflow_status.execute({ requestId }, options)).rejects.toThrow('workflow_request_not_found');
});

it('allows a video-only run from a ready upload even when no image budget remains', async () => {
  const { tools, budget, approved } = setup(0);
  await tools.build_workflow.execute({ shots: [{
    id: 'film', video: { prompt: 'Pan', references: [asset.id], inputMode: 'first-last' },
  }] }, options);
  const nodeIds = [canvas().nodes.find(n => n.type === kind.autoVideo)!.id];
  approved.set(options.toolCallId, { requestId, review: await createWorkflowReview(projectId, nodeIds) });
  await expect(tools.run_workflow.execute({ nodeIds }, options)).resolves.toMatchObject({
    requestId, grantedCount: 0, steps: [{ kind: 'video', status: 'submitting' }],
  });
  await expect.poll(() => tools.workflow_status.execute({ requestId }, options)).toMatchObject({
    steps: [{ kind: 'video', status: 'failed' }],
  });
  expect(budget.snapshot()).toEqual({ limit: 0, used: 0 });
  expect(canvas().nodes.some(n => n.type === kind.imageEdit)).toBe(false);
});

it('returns a receipt before completion and reports a blocked video when the real desktop gateway is absent', async () => {
  const { tools, nodeIds, budget, runs, videoId } = await prepare(2);
  const external = runs.createClient();
  const receipt = await tools.run_workflow.execute({ nodeIds }, options);
  expect(receipt).toMatchObject({ requestId, grantedCount: 2, steps: [{ status: 'submitting' }, { status: 'waiting' }] });
  expect(() => external.assertIdle([videoId])).toThrow('workflow_already_running');
  await expect(tools.select_workflow_image.execute({ videoNodeId: videoId, imageNodeId: asset.id }, options))
    .rejects.toThrow('workflow_already_running');
  external.dispose();
  await expect.poll(() => tools.workflow_status.execute({ requestId }, options)).toMatchObject({
    steps: [{ status: 'failed' }, { status: 'blocked' }],
  });
  expect(() => external.assertIdle([videoId])).not.toThrow();
  expect(budget.remaining).toBe(0);
  expect(canvas().nodes.some(n => n.type === kind.exportVideo)).toBe(false);
  const ids = canvas().nodes.map(node => node.id);
  await expect(tools.run_workflow.execute({ nodeIds }, options)).rejects.toThrow('workflow_changed');
  expect(canvas().nodes.map(node => node.id)).toEqual(ids);
  expect(budget.remaining).toBe(0);
  runs.dispose();
});
