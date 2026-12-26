import { beforeEach, expect, it } from 'vitest';
import type { PublicModel } from '@/commands/managed';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { CANVAS_NODE_TYPES as types } from '@/features/canvas/domain/canvasNodes';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { resolveSeedanceVideoGraphInputs } from '@/features/canvas/application/seedanceVideoGraphInputs';
import { parsePendingCanvasAgentAction } from './canvasAgentAction';
import { buildWorkflow } from './workflowBuild';
import { workflowModels } from './workflowModels';

const options = {
  aspect_ratios: ['1:1', '16:9'], resolutions: ['720p'], durations: [0],
  modes: ['text', 'reference', 'frames'] as const,
  default_duration: 0, default_aspect_ratio: '1:1', default_resolution: '720p',
  min_images: 0, max_images: 3, max_videos: 0, max_audios: 0, max_total: 3,
  reference_landscape_only: true, billing_unit: 'video' as const, sale_prices: { '720p': 1500 },
};
const models: PublicModel[] = [
  { capability: 'image', public_model_id: 'text-only', display_name: 'Text', sort_order: 0,
    supports_edit: false, options: { aspect_ratios: ['1:1'], resolutions: ['1K'] } },
  { capability: 'image', public_model_id: 'edit', display_name: 'Edit', sort_order: 1,
    supports_edit: true, max_reference_images: 2, options: { aspect_ratios: ['1:1'], resolutions: ['2K'] } },
  { capability: 'video', public_model_id: 'film', display_name: 'Film', sort_order: 2,
    options: { ...options, modes: [...options.modes] } },
];
const base = { type: 'build_workflow', projectId: 'test', baseRevision: 'r' } as const;
const store = useCanvasStore.getState;
const assets = Array.from({ length: 12 }, (_, i) => canvasNodeFactory.createNode(types.upload,
  { x: -1000, y: i * 400 }, { imageUrl: 'asset-' + i }));
beforeEach(() => {
  useManagedCatalogStore.getState().setModels(models);
  store().setCanvasData(assets, []);
});

it('parses strictly at the application boundary', () => {
  const parse = (video: unknown) => parsePendingCanvasAgentAction({
    actionId: 'a', createdAt: 1, request: { ...base, shots: [{ id: 'a', video }] },
  });
  expect(parse({ prompt: 'film' }).request.type).toBe('build_workflow');
  expect(() => parse({ prompt: 'film', run: true })).toThrow();
  expect(() => parse({ prompt: 'film', duration: -1 })).toThrow();
});

it('projects public prices and omits private metadata', () => {
  const catalog = workflowModels(models.map(m => ({ ...m, privateData: '/private/secret' })));
  expect(JSON.stringify(catalog)).not.toContain('secret');
  expect(catalog).toContainEqual(expect.objectContaining({
    public_model_id: 'film', sale_prices: { '720p': 1500 }, billing_unit: 'video',
  }));
});

it('preserves ordered references through a 12 image, four shot batch and one undo', async () => {
  const shots = Array.from({ length: 4 }, (_, i) => ({
    id: String(i + 1), video: { prompt: 'move', references: assets.slice(i * 3, i * 3 + 3).reverse().map(n => n.id) },
  }));
  const result = await buildWorkflow({ ...base, shots }, () => {});
  expect(store().nodes).toHaveLength(20);
  result.shots.forEach((shot, i) => {
    expect(shot.video).toMatchObject({ model: 'film', aspectRatio: '16:9', duration: 0 });
    expect(resolveSeedanceVideoGraphInputs(shot.video!.nodeId, store().nodes, store().edges)
      .map(input => input.sourceNodeId)).toEqual(shots[i].video.references);
  });
  store().undo();
  expect(store().nodes.map(n => n.id)).toEqual(assets.map(n => n.id));
  expect(store().edges).toHaveLength(0);
});

it('reserves generated first frame and chooses only compatible edit models', async () => {
  const result = await buildWorkflow({ ...base, shots: [{ id: '01',
    image: { prompt: 'scene', references: [assets[0].id], outputCount: 4 },
    video: { prompt: 'animate', inputMode: 'first-last', references: ['$image', assets[1].id] },
  }] }, () => {});
  const [shot] = result.shots;
  expect(shot.image?.model).toBe('edit');
  expect(store().nodes.find(n => n.id === shot.video?.nodeId)?.data).toMatchObject({
    workflowImageOrder: 0, workflowImageNodeId: shot.image?.nodeId,
  });
  expect(store().nodes.some(n => n.data.isGenerating)).toBe(false);
});

it.each([
  { image: { prompt: 'art', model: 'missing' } },
  { image: { prompt: 'art', model: 'text-only', references: [assets[0].id] } },
  { video: { prompt: 'move', duration: 8 } },
  { video: { prompt: 'move', references: ['$image'] } },
  { video: { prompt: 'move', references: [assets[0].id], aspectRatio: '1:1' } },
])('rejects invalid shots atomically %o', async shot => {
  await expect(buildWorkflow({ ...base, shots: [{ id: 'a', image: { prompt: 'ok' } }, { id: 'b', ...shot }] }, () => {})).rejects.toThrow();
  expect(store().nodes).toHaveLength(12);
});

it('does not advertise or accept undeclared image model resolution presets', async () => {
  const incomplete = { ...models[0], options: null };
  useManagedCatalogStore.getState().setModels([incomplete]);
  expect(workflowModels([incomplete])).toHaveLength(0);
  await expect(buildWorkflow({ ...base, shots: [{
    id: '01', image: { model: incomplete.public_model_id, prompt: 'lake', resolution: '2K' },
  }] }, () => {})).rejects.toThrow();
});
