// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PublicModel, PublicVideoOptions } from '@/commands/managed';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES as kind } from '@/features/canvas/domain/canvasNodes';
import { buildWorkflow } from '@/features/canvas-agent/application/workflowBuild';
import { selectWorkflowImage } from '@/features/canvas-agent/application/workflowSelection';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { assertWorkflowReview, createWorkflowReview, validateWorkflowNodes, workflowReviewSchema } from './workflowApproval';

const projectId = 'review-project';
const canvas = useCanvasStore.getState;
const options: PublicVideoOptions = {
  modes: ['text', 'reference', 'frames'], durations: [5, 10], default_duration: 5,
  aspect_ratios: ['16:9'], default_aspect_ratio: '16:9', resolutions: ['720p'], default_resolution: '720p',
  min_images: 0, max_images: 2, max_audios: 0, max_videos: 0, max_total: 2,
  reference_landscape_only: false, billing_unit: 'second', sale_prices: { '720p': 1500 },
};
const image: PublicModel = {
  public_model_id: 'still', display_name: 'Still', capability: 'image', sort_order: 1,
  supports_edit: true, max_reference_images: 2,
  options: { aspect_ratios: ['1:1'], resolutions: ['1K'], supports_transparent_background: true },
};
const video: PublicModel = {
  public_model_id: 'film', display_name: 'Film', capability: 'video', sort_order: 2, options,
};
const asset = canvasNodeFactory.createNode(kind.upload, { x: 0, y: 0 }, {
  imageUrl: '/private/reference.png', previewImageUrl: 'data:image/png;base64,AAAA',
});

function signIn(userId: string) {
  useManagedSessionStore.setState({ status: 'authenticated', session: { account: {
    user_id: userId, display_name: 'User', enterprise_name: '', username: 'user', must_change_password: false,
  } } });
}

beforeEach(() => {
  signIn('private-user-id');
  useManagedCatalogStore.getState().setModels([image, video]);
  useProjectStore.setState({ currentProjectId: projectId, currentProject: {
    id: projectId, name: 'Review', nodes: [], edges: [], history: { past: [], future: [] },
    viewport: { x: 0, y: 0, zoom: 1 }, nodeCount: 0, createdAt: 1, updatedAt: 1,
  } });
  canvas().setCanvasData([asset], []);
});

afterEach(() => {
  canvas().setCanvasData([], []);
  useProjectStore.setState({ currentProjectId: null, currentProject: null });
  useManagedCatalogStore.getState().clear();
  useManagedSessionStore.setState({ session: null, status: 'idle' });
});

async function prepare() {
  const { shots } = await buildWorkflow({
    type: 'build_workflow', projectId, baseRevision: 'test',
    shots: [{ id: 'A', label: 'Dawn',
      image: { prompt: 'Clouds over @图1', references: [asset.id], outputCount: 2 },
      video: { prompt: 'Pan to @图2', inputMode: 'first-last', references: [asset.id, '$image'] },
    }],
  }, () => {});
  return [shots[0].image!.nodeId, shots[0].video!.nodeId];
}

it('reviews real ordered inputs before charging, round-trips and excludes private data', async () => {
  const ids = await prepare();
  canvas().updateNodeData(ids[0], { extraParams: { token: 'never-serialize-this' } });
  const review = await createWorkflowReview(projectId, ids);
  expect(review.imageCount).toBe(2);
  expect(review.items).toMatchObject([
    { kind: 'image', label: '01 · Dawn', modelName: 'Still', count: 2, resolution: '1K',
      aspectRatio: '1:1', prompt: 'Clouds over 图片 1', references: [asset.id], estimate: null },
    { kind: 'video', label: '01 · Dawn', modelName: 'Film', count: 1, resolution: '720p',
      aspectRatio: '16:9', prompt: 'Pan to @图片2', references: [asset.id, ids[0]], dependency: ids[0],
      duration: 5, estimate: 0.75, inputMode: 'first-last' },
  ]);
  const raw = JSON.stringify(review);
  expect(raw).not.toMatch(/private|base64|never-serialize/);
  const restored = workflowReviewSchema.parse(JSON.parse(raw));
  const guard = await assertWorkflowReview(restored, ids);
  expect(guard).not.toThrow();
  expect(canvas().nodes.some(n => n.data.isGenerating)).toBe(false);
  restored.items[1].estimate = 0;
  expect(guard).toThrow('workflow_changed');
  await expect(assertWorkflowReview(restored, ids)).rejects.toThrow();
});

it('uses per-video prices and shows missing prices as unknown', async () => {
  const ids = await prepare();
  useManagedCatalogStore.getState().setModels([image, { ...video, options: { ...options, billing_unit: 'video' } }]);
  expect((await createWorkflowReview(projectId, ids)).items[1].estimate).toBe(0.15);
  useManagedCatalogStore.getState().setModels([image, { ...video, options: { ...options, sale_prices: {} } }]);
  expect((await createWorkflowReview(projectId, ids)).items[1].estimate).toBeNull();
});

it('reviews text-to-video without images using a model that has no configurable duration', async () => {
  useManagedCatalogStore.getState().setModels([{ ...video, options: {
    ...options, durations: [0], default_duration: 0, billing_unit: 'video',
  } }]);
  const { shots } = await buildWorkflow({ type: 'build_workflow', projectId, baseRevision: 'test',
    shots: [{ id: 'text', video: { prompt: 'Dusk' } }] }, () => {});
  const review = await createWorkflowReview(projectId, [shots[0].video!.nodeId]);
  expect(review.items).toMatchObject([{ prompt: 'Dusk', duration: 0, estimate: 0.15, references: [] }]);
});

it('validates reserved image ordinals before upstream submission and the live canvas during hashing', async () => {
  const ids = await prepare();
  const pending = createWorkflowReview(projectId, ids);
  canvas().updateNodeData(ids[1], { prompt: 'Frame @图片3' });
  await expect(pending).rejects.toThrow();
  await expect(createWorkflowReview(projectId, ids)).rejects.toThrow('invalid_workflow_video_inputs');
  expect(canvas().nodes.some(node => node.data.isGenerating)).toBe(false);
});

it('requires a selected, connected result or the actual upstream image in the approved batch', async () => {
  const [source, target] = await prepare();
  await expect(createWorkflowReview(projectId, [target])).rejects.toThrow();
  const [result] = canvas().addNodeBatch([{ type: kind.exportImage, position: { x: 0, y: 0 },
    data: { imageUrl: '/private/candidate.png' } }]);
  canvas().addEdge(source, result);
  selectWorkflowImage({ videoNodeId: target, imageNodeId: result });
  const review = await createWorkflowReview(projectId, [target]);
  expect(review.items[0].references).toEqual([asset.id, result]);
  expect(review.items[0].dependency).toBeUndefined();
  expect(review.imageCount).toBe(0);
  canvas().deleteEdge(canvas().edges.find(e => e.source === result && e.target === target)!.id);
  await expect(createWorkflowReview(projectId, [target])).rejects.toThrow();
});

it.each([
  ['account', () => signIn('another-user')],
  ['project', () => useProjectStore.setState({ currentProjectId: 'different' })],
  ['model options', () => useManagedCatalogStore.getState().setModels([{ ...image, max_reference_images: 3 }, video])],
  ['sale price', () => useManagedCatalogStore.getState().setModels([image, { ...video,
    options: { ...options, sale_prices: { '720p': 9000 } } }])],
  ['reference', () => canvas().updateNodeData(asset.id, { imageUrl: '/private/other.png' })],
  ['prompt', (ids: string[]) => canvas().updateNodeData(ids[0], { prompt: 'New prompt' })],
  ['transparent background', (ids: string[]) => canvas().updateNodeData(ids[0], { transparentBackground: true })],
] as const)('rejects changes to %s both before and after the async authorization check', async (_, change) => {
  const ids = await prepare();
  const review = await createWorkflowReview(projectId, ids);
  const guard = await assertWorkflowReview(review, ids);
  change(ids);
  expect(guard).toThrow();
  await expect(assertWorkflowReview(review, ids)).rejects.toThrow();
});

it('rejects changed node order, duplicates, empty prompts, and embedded media in history', async () => {
  const ids = await prepare();
  const review = await createWorkflowReview(projectId, ids);
  await expect(assertWorkflowReview(review, [...ids].reverse())).rejects.toThrow();
  await expect(createWorkflowReview(projectId, [ids[0], ids[0]])).rejects.toThrow();
  canvas().updateNodeData(ids[0], { prompt: ' ' });
  await expect(createWorkflowReview(projectId, ids)).rejects.toThrow();
  review.items[0].prompt = 'data:image/png;base64,AAAA';
  expect(workflowReviewSchema.safeParse(review).success).toBe(false);
  canvas().updateNodeData(ids[0], { prompt: review.items[0].prompt });
  expect(() => validateWorkflowNodes(canvas().nodes, canvas().edges, ids)).toThrow();
});
