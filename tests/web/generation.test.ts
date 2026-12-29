import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SeedanceConnectedMedia } from '@/features/canvas/application/seedanceVideoRequestPlan';
import { FakeCanvas } from './fakeCanvas';

const nativeFetch = fetch;
let api: FakeCanvas;
const cleanups: (() => void)[] = [];
const jobs = () => api.requests.filter(r => r.url.endsWith('/jobs') && r.method === 'POST');
const queries = () => api.requests.filter(r => r.url.includes('/jobs/') && r.method === 'GET');
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const content = /^\/api\/canvas\/assets\/[\da-f-]+\/content$/;

beforeEach(() => {
  api = new FakeCanvas();
  vi.useFakeTimers();
  vi.stubGlobal('fetch', (url, init) => /^(blob|data):/.test(url) ? nativeFetch(url, init) : api.fetch(url, init));
  vi.stubGlobal('window', Object.assign(new EventTarget(), { localStorage: { getItem: () => null, setItem: vi.fn() }, setTimeout, clearTimeout }));
  vi.stubGlobal('document', new EventTarget());
});
afterEach(() => {
  cleanups.splice(0).forEach(stop => stop());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function tab(projectId?: string) {
  vi.resetModules();
  vi.doMock('@/platform/runtime', () => ({
    isDesktop: () => false, supportsCommand: (name: string) => name !== 'embed_storyboard_image_metadata',
    preferenceKey: (key: string) => 'studio:' + key,
  }));
  vi.doMock('@tauri-apps/api/core', () => import('@/platform/web/core'));
  const session = await import('@/platform/web/session');
  await session.restoreSession();
  const { useProjectStore, flushAllPendingPersists } = await import('@/stores/projectStore');
  const { useCanvasStore } = await import('@/stores/canvasStore');
  const { useManagedCatalogStore } = await import('@/features/managed/managedCatalogStore');
  const { connectProjectSync } = await import('@/platform/web/projectSync');
  const { generateVideo, pollVideoResultJob } = await import('@/features/canvas/application/videoGenerationRun');
  const { isVideoModel, resolveVideoPlan, videoModelDefaults } = await import('@/features/canvas/application/videoGenerationPlan');
  const { runImageGenerationNode } = await import('@/features/canvas/application/imageGenerationRun');
  const { pollExportImageGenerationJob } = await import('@/features/canvas/application/imageGenerationPoll');
  const { default: i18n } = await import('@/i18n');
  await i18n.changeLanguage('zh');
  const t = i18n.t.bind(i18n);
  const state = useProjectStore.getState;
  const canvas = useCanvasStore.getState;
  const catalog = useManagedCatalogStore.getState;
  await state().hydrate();
  cleanups.push(connectProjectSync());
  if (projectId) {
    await state().openProject(projectId);
    const { nodes, edges, history } = state().currentProject!;
    canvas().setCanvasData(nodes, edges, history);
  }
  const data = (id: string) => canvas().nodes.find(n => n.id === id)!.data;
  const result = () => canvas().nodes.filter(n => n.type === 'exportVideoNode').at(-1)!;
  const video = async (prompt = 'clip', media: SeedanceConnectedMedia[] = [], frames = false) => {
    const model = catalog().models.find(isVideoModel)!;
    const defaults = videoModelDefaults(model);
    const nodeId = canvas().addNode('autoVideoNode', { x: 0, y: 0 }, defaults);
    const plan = resolveVideoPlan(model, { ...defaults, prompt, videoUrl: null }, prompt, media, frames, t);
    expect(plan.error).toBeNull();
    await generateVideo(nodeId, plan.request, model, t);
    return result().id;
  };
  const image = async (prompt = '画一棵树', outputCount: 1 | 4 = 1) => {
    const source = canvas().addNode('imageNode', { x: 0, y: 0 }, { model: 'mock-image', prompt, outputCount, size: '1K' });
    const run = await runImageGenerationNode(source);
    expect(run.submissions.map(s => s.status)).toEqual(Array(outputCount).fill('submitted'));
    return run.resultNodeIds;
  };
  const poll = (nodeId: string) => {
    const options = { nodeId, projectId: state().currentProjectId!, isMounted: () => true, t, pollIntervalMs: 1400 };
    return canvas().nodes.find(n => n.id === nodeId)!.type === 'exportVideoNode'
      ? pollVideoResultJob(options) : pollExportImageGenerationJob(options);
  };
  return { state, data, catalog, video, result, image, poll, canvas, flushAllPendingPersists, ...session };
}

async function project() {
  const a = await tab();
  await a.catalog().load();
  const id = a.state().createProject('Generation');
  expect(await a.flushAllPendingPersists()).toBe(true);
  return { ...a, id };
}

it('can retry the catalog on the open canvas and holds both text-only submits until PUT succeeds', async () => {
  const a = await tab();
  const gate = api.hold('PUT /projects/*');
  const projectId = a.state().createProject('First');
  await gate.started;
  api.next('GET /models', { status: 503 });
  await expect(a.catalog().load()).rejects.toMatchObject({ retryable: true });
  expect(a.state().currentProjectId).toBe(projectId);
  await a.catalog().load();
  const both = Promise.all([a.image(), a.video()]);
  await vi.advanceTimersByTimeAsync(0);
  expect(jobs()).toHaveLength(0);
  gate.release();
  await both;
  expect((await Promise.all(jobs().map(r => r.json()))).map(b => b.kind).sort()).toEqual(['image', 'video']);
});

it.each([
  { reason: 'offline', fault: { disconnect: true }, url: png, message: '无法连接服务，请稍后重试' },
  { reason: '503', fault: { status: 503 }, url: png, message: '无法连接服务，请稍后重试' },
  { reason: 'external URL', fault: null, url: 'https://example.org/photo.png', message: '不支持外站素材，请先将文件保存到本机再导入。' },
])('ends video generation before submission on reference failure ($reason)', async ({ fault, url, message }) => {
  const a = await project();
  if (fault) api.next('POST /projects/' + a.id + '/assets', fault);
  const node = await a.video('参考', [{ sourceNodeId: 'ref', type: 'image', url }]);
  expect(api.requests.filter(r => r.url.endsWith('/assets'))).toHaveLength(fault ? 1 : 0);
  expect(a.data(node)).toMatchObject({
    isGenerating: false, generationStartedAt: null, videoRequestId: null, generationError: message,
  });
  expect(a.data(node).generationRecoveryState).toBeFalsy();
  await a.poll(node);
  expect(api.requests.filter(r => r.url.includes('/jobs'))).toHaveLength(0);
});

it('gives four outputs distinct keys, jobs and assets', async () => {
  const a = await project();
  const nodes = await a.image('四张', 4);
  expect(new Set((await Promise.all(jobs().map(r => r.json()))).map(b => b.clientRequestId)).size).toBe(4);
  const ids = nodes.map(n => a.data(n).generationJobId as string);
  expect(new Set(ids).size).toBe(4);
  ids.forEach(id => api.finish(id));
  await Promise.all(nodes.map(a.poll));
  const urls = nodes.map(n => a.data(n).imageUrl);
  urls.forEach(url => expect(url).toMatch(content));
  expect(new Set(urls).size).toBe(4);
});

it.each(['image', 'video'])('%s replays at most three identical POSTs including the first, then only looks up the key', async kind => {
  const a = await project();
  for (let i = 0; i < 3; i++) api.next('POST /jobs', { loseResponse: true });
  const start = kind === 'video' ? a.video() : a.image().then(ids => ids[0]);
  await vi.advanceTimersByTimeAsync(10000);
  const node = await start;
  const done = a.poll(node);
  await vi.advanceTimersByTimeAsync(5000);
  await done;
  expect(jobs()).toHaveLength(3);
  const bodies = await Promise.all(jobs().map(r => r.text()));
  expect(new Set(bodies).size).toBe(1);
  expect(api.jobCount).toBe(1);
  expect(queries()[0].url).toContain('/by-request/' + JSON.parse(bodies[0]).clientRequestId);
  expect(a.data(node)[kind + 'Url']).toMatch(content);
});

it('reloads the saved video key before POST commits, survives 404 then 503, and never submits again', async () => {
  const a = await project();
  const post = api.hold('POST /jobs');
  const submitting = a.video();
  await post.started;
  const key = (await jobs()[0].json()).clientRequestId;
  const b = await tab(a.id);
  const node = b.result().id;
  expect(b.data(node)).toMatchObject({ videoRequestId: key, generationRecoveryState: 'retry_requested' });
  const path = 'GET /jobs/by-request/' + key;
  const first = api.hold(path);
  const second = api.hold(path, { status: 503 });
  const third = api.hold(path);
  const done = b.poll(node);
  await first.started;
  first.release();
  await vi.advanceTimersByTimeAsync(30000);
  await second.started;
  expect(b.data(node).videoRequestId).toBe(key);
  second.release();
  await vi.advanceTimersByTimeAsync(30000);
  await third.started;
  expect(b.data(node).videoRequestId).toBe(key);
  post.release();
  await submitting;
  api.finish(a.result().data.relayJobId as string);
  third.release();
  await done;
  expect(queries()).toHaveLength(3);
  expect(jobs()).toHaveLength(1);
  expect(b.data(node).videoUrl).toMatch(content);
});

it.each(['image', 'video'])('%s keeps a known id through six network/503 failures and 429 including manual query', async kind => {
  const a = await project();
  const node = kind === 'video' ? await a.video() : (await a.image())[0];
  const field = kind === 'video' ? 'relayJobId' : 'generationJobId';
  const id = a.data(node)[field] as string;
  const path = 'GET /jobs/' + id;
  for (let i = 0; i < 6; i++) api.next(path, i % 2 ? { status: 503 } : { disconnect: true });
  api.next(path, { status: 429 });
  const last = api.hold(path);
  api.finish(id);
  a.canvas().updateNodeDataWithoutHistory(node, { generationRecoveryState: 'retry_requested' });
  const done = a.poll(node);
  await vi.advanceTimersByTimeAsync(220000);
  expect(queries()).toHaveLength(8);
  await last.started;
  expect(a.data(node)).toMatchObject({ [field]: id, isGenerating: true });
  last.release();
  await done;
  expect(a.data(node)[kind + 'Url']).toMatch(content);
  expect(jobs()).toHaveLength(1);
});

it.each(['image', 'video'])('%s treats known-id 404 as terminal', async kind => {
  const a = await project();
  const node = kind === 'video' ? await a.video() : (await a.image())[0];
  api.next('GET /jobs/*', { status: 404 });
  await a.poll(node);
  expect(a.data(node)).toMatchObject({ isGenerating: false, generationError: '找不到任务' });
  expect(jobs()).toHaveLength(1);
});

it('keeps an unconfirmed key for manual lookup after two minutes', async () => {
  const a = await project();
  const post = api.hold('POST /jobs');
  const submitting = a.video();
  await post.started;
  const b = await tab(a.id);
  const { id, data } = b.result();
  const poll = b.poll(id);
  await vi.advanceTimersByTimeAsync(150000);
  await poll;
  expect(b.data(id)).toMatchObject({ videoRequestId: data.videoRequestId, generationRecoveryState: 'attention_required' });
  post.release();
  await submitting;
  api.finish(a.result().data.relayJobId as string);
  b.canvas().updateNodeDataWithoutHistory(id, { generationRecoveryState: 'retry_requested' });
  await b.poll(id);
  expect(b.data(id).videoUrl).toMatch(content);
  expect(jobs()).toHaveLength(1);
});

it('a failed preview preparation still exposes the original as the lowest display tier', async () => {
  const a = await project();
  const [node] = await a.image();
  api.finish(a.data(node).generationJobId as string);
  api.next('GET /assets/*', { status: 503 });
  await a.poll(node);
  const { resolveCanvasImageLowestDisplayUrl } = await import('@/features/canvas/application/canvasImageRenderPolicy');
  expect(a.data(node).imageUrl).toMatch(content);
  expect(resolveCanvasImageLowestDisplayUrl(a.data(node))).toBe(a.data(node).imageUrl);
});

it('uploads storyboard grid and blob just once across lost response and polls the resulting image', async () => {
  const a = await project();
  const { canvasAiGateway } = await import('@/features/canvas/application/canvasServices');
  const blob = URL.createObjectURL(await (await nativeFetch(png)).blob());
  try {
    api.next('POST /jobs', { loseResponse: true });
    const submitting = canvasAiGateway.submitGenerateImageJob({
      publicModelId: 'mock-image', prompt: '分镜', resolution: '1K', aspectRatio: '1:1',
      referenceImages: [blob, png], outputScope: { type: 'project', project_id: a.id },
    });
    // Blob reads use real time; wait for the lost request before advancing its retry timer.
    await vi.waitFor(() => expect(jobs()).toHaveLength(1), 4000);
    await vi.advanceTimersByTimeAsync(5000);
    const id = await submitting;
    const node = a.canvas().addNode('exportImageNode', { x: 0, y: 0 }, {
      generationJobId: id, isGenerating: true, generationSourceType: 'storyboardGen',
      generationStoryboardMetadata: { gridRows: 1, gridCols: 1, frameNotes: ['第一格'] },
    });
    api.finish(id);
    await a.poll(node);
    expect(a.data(node).imageUrl).toMatch(content);
    expect(api.requests.filter(r => r.url.endsWith('/assets'))).toHaveLength(2);
    const bodies = await Promise.all(jobs().map(r => r.json()));
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual(bodies[1]);
    expect(new Set(bodies[0].referenceAssetIds).size).toBe(2);
    expect(api.jobCount).toBe(1);
  } finally {
    URL.revokeObjectURL(blob);
  }
});

it('validates the catalog video duration rule and preserves the order of every reference kind and both frames', async () => {
  const a = await project();
  const { uploadAsset } = await import('@/platform/web/commands/assets');
  const { assetUrl } = await import('@/platform/assetUrl');
  // 1 second of 8-bit mono PCM silence at 8 kHz.
  const wav = new Blob([Buffer.from('52494646641f000057415645666d74201000000001000100401f0000401f00000100080064617461401f0000', 'hex'),
    new Uint8Array(8000).fill(128)], { type: 'audio/wav' });
  const refs: SeedanceConnectedMedia[] = [];
  const ids = { image: [], video: [], audio: [] } as Record<string, string[]>;
  for (const type of ['image', 'video', 'audio', 'video', 'image', 'audio'] as const) {
    const file = type === 'image' ? await (await nativeFetch(png)).blob()
      : type === 'video' ? new Blob([readFileSync(new URL('mock.mp4', import.meta.url))]) : wav;
    const { id } = await uploadAsset(a.id, type, file);
    refs.push({ sourceNodeId: id, type, url: assetUrl(id) });
    ids[type].push(id);
  }
  await a.video('文字');
  await a.video('参考', refs);
  await a.video('首尾帧', refs.filter(r => r.type === 'image').reverse(), true);
  const bodies = await Promise.all(jobs().map(r => r.json()));
  expect(bodies.map(b => b.mode)).toEqual(['text', 'reference', 'frames']);
  expect(bodies[1]).toMatchObject({ imageAssetIds: ids.image, videoAssetIds: ids.video, audioAssetIds: ids.audio });
  expect(bodies[2].imageAssetIds).toEqual([...ids.image].reverse());
  expect(api.jobCount).toBe(3);
});

it('rejects nonproject scope and nonempty extra params before any submit', async () => {
  const a = await project();
  const { submitGenerateImageJob } = await import('@/commands/ai');
  const input = { public_model_id: 'mock-image', prompt: '图', resolution: '1K', aspect_ratio: '1:1', reference_images: [] };
  await expect(submitGenerateImageJob({ ...input, output_scope: { type: 'batch_crop', batch_id: a.id } }))
    .rejects.toMatchObject({ code: 'invalid_input' });
  await expect(submitGenerateImageJob({ ...input, output_scope: { type: 'project', project_id: a.id }, extra_params: { a: 1 } }))
    .rejects.toMatchObject({ code: 'invalid_input' });
  expect(jobs()).toHaveLength(0);
});

it('reports retryable failure, cancels both kinds and respects a completion that won the cancel race', async () => {
  const a = await project();
  const { cancelGenerateImageJob } = await import('@/commands/ai');
  const { cancelRelayJob } = await import('@/commands/relay');
  const [failed] = await a.image('[mock:fail]');
  const [image] = await a.image();
  const video = await a.video();
  const won = await a.video();
  api.finish(a.data(failed).generationJobId as string);
  api.finish(a.data(won).relayJobId as string);
  await cancelGenerateImageJob(a.data(image).generationJobId as string);
  await cancelRelayJob(a.data(video).relayJobId as string);
  await cancelRelayJob(a.data(won).relayJobId as string);
  await Promise.all([failed, image, video, won].map(a.poll));
  expect(a.data(failed)).toMatchObject({ generationError: '任务失败', generationErrorRetryable: true, isGenerating: false });
  for (const node of [image, video]) {
    expect(a.data(node).isGenerating).toBe(false);
    expect(a.data(node).generationError).toBeTruthy();
    expect(a.data(node).videoUrl || a.data(node).imageUrl).toBeFalsy();
  }
  expect(a.data(won).videoUrl).toMatch(content);
  expect(api.jobCount).toBe(4);
});

it('wakes immediately on visibility, waits for the same actor after 401 and stops when the actor changes', async () => {
  const a = await project();
  const [image] = await a.image();
  const video = await a.video();
  const done = a.poll(image);
  await vi.advanceTimersByTimeAsync(0);
  expect(queries()).toHaveLength(1);
  api.finish(a.data(image).generationJobId as string);
  api.next('GET /jobs/*', { status: 401 });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(0);
  expect(a.webSession.getState().status).toBe('expired');
  await vi.advanceTimersByTimeAsync(90000);
  expect(queries()).toHaveLength(2);
  await a.restoreSession();
  await done;
  expect(a.data(image).imageUrl).toMatch(content);
  api.session.organization.id = 'other';
  await a.restoreSession();
  void a.poll(video);
  await vi.advanceTimersByTimeAsync(90000);
  expect(queries()).toHaveLength(3);
  expect(jobs()).toHaveLength(2);
});

it('stops a replay after a lost response if the user changes', async () => {
  const a = await project();
  const gate = api.hold('POST /jobs', { loseResponse: true });
  const video = a.video();
  await gate.started;
  gate.release();
  await vi.advanceTimersByTimeAsync(0);
  api.session.user.id = 'other';
  await a.restoreSession();
  await vi.advanceTimersByTimeAsync(30000);
  await video;
  expect(jobs()).toHaveLength(1);
});

it('stops unconfirmed video lookup when its node is removed mid-backoff', async () => {
  const a = await project();
  const post = api.hold('POST /jobs');
  const submitting = a.video();
  await post.started;
  const b = await tab(a.id);
  const done = b.poll(b.result().id);
  await vi.advanceTimersByTimeAsync(0);
  expect(queries()).toHaveLength(1);
  b.canvas().setCanvasData([], []);
  await vi.advanceTimersByTimeAsync(30000);
  post.release();
  await submitting;
  expect(queries()).toHaveLength(1);
  await done;
  expect(jobs()).toHaveLength(1);
});

it('recovers a video from an unreadable success body without clearing its key or creating a second job', async () => {
  const a = await project();
  let corrupt = true;
  vi.stubGlobal('fetch', async (url, init) => {
    const response = await api.fetch(url, init);
    if (url.endsWith('/jobs') && corrupt) {
      corrupt = false;
      return Response.json({}, { status: 202 });
    }
    return response;
  });
  const start = a.video();
  await vi.advanceTimersByTimeAsync(10000);
  const node = await start;
  const done = a.poll(node);
  await vi.advanceTimersByTimeAsync(5000);
  await done;
  expect(a.data(node).videoUrl).toMatch(content);
  expect(api.jobCount).toBe(1);
  expect(new Set(await Promise.all(jobs().map(r => r.text()))).size).toBe(1);
});

it('does not silently ignore video extra_params', async () => {
  const a = await project();
  const { invoke } = await import('@/platform/web/core');
  const req = { project_id: a.id, client_request_id: crypto.randomUUID(), public_model_id: 'mock-video',
    prompt: 'clip', images: [], videos: [], audios: [], extra_params: { seed: 42 },
    params: { mode: 'text', seconds: 5, resolution: '720p', aspect_ratio: '16:9' } };
  await expect(invoke('submit_video_job', { req })).rejects.toMatchObject({ code: 'invalid_input' });
  expect(jobs()).toHaveLength(0);
});

it('a manual image lookup after a 404 window keeps the same key and never posts again', async () => {
  const a = await project();
  for (let i = 0; i < 3; i++) api.next('POST /jobs', { loseResponse: true });
  const start = a.image();
  await vi.advanceTimersByTimeAsync(4000);
  const [node] = await start;
  const key = (await jobs()[0].clone().json()).clientRequestId;
  const lookup = '/jobs/by-request/' + key;
  const fetch = api.fetch;
  vi.stubGlobal('fetch', (url, init) => {
    if (url.includes(lookup)) api.next('GET ' + lookup, { status: 404 });
    return fetch(url, init);
  });
  const done = a.poll(node);
  await vi.advanceTimersByTimeAsync(125000);
  await done;
  expect(a.data(node)).toMatchObject({ generationRecoveryState: 'attention_required', isGenerating: true });
  expect(queries().every(r => r.url.includes(lookup))).toBe(true);
  vi.stubGlobal('fetch', fetch);
  a.canvas().updateNodeDataWithoutHistory(node, { generationRecoveryState: 'retry_requested' });
  await a.poll(node);
  expect(a.data(node).imageUrl).toMatch(content);
  expect(queries().at(-1)!.url).toContain(lookup);
  expect(jobs()).toHaveLength(3);
  expect(api.jobCount).toBe(1);
});

it('only a deliberate retry of a confirmed failure creates a new image task', async () => {
  const a = await project();
  const [node] = await a.image('[mock:fail]');
  api.finish(a.data(node).generationJobId as string);
  await a.poll(node);
  expect(a.data(node)).toMatchObject({ isGenerating: false, generationErrorRetryable: true });
  expect(jobs()).toHaveLength(1);
  const { retryImageGenerationResult, findImageGenerationSource } = await import('@/features/canvas/application/imageGenerationRetry');
  const source = findImageGenerationSource(node, a.canvas().nodes, a.canvas().edges)!;
  a.canvas().updateNodeData(source, { prompt: '日出' });
  await retryImageGenerationResult(node);
  api.finish(a.data(node).generationJobId as string);
  await a.poll(node);
  expect(a.data(node).imageUrl).toMatch(content);
  expect(api.jobCount).toBe(2);
  expect(jobs()).toHaveLength(2);
});

it.each([['image', 503], ['image', 0], ['video', 503], ['video', 0]] as const)(
  '%s finishes automatically after six consecutive failures (0 = offline, status %i)', async (kind, status) => {
    const a = await project();
    const node = kind === 'image' ? (await a.image())[0] : await a.video();
    const id = a.data(node)[kind === 'image' ? 'generationJobId' : 'relayJobId'] as string;
    for (let i = 0; i < 6; i++) api.next('GET /jobs/' + id, status ? { status } : { disconnect: true });
    api.finish(id);
    const done = a.poll(node);
    await vi.advanceTimersByTimeAsync(180000);
    expect(queries().map(q => q.url.split('/').at(-1))).toEqual(Array(7).fill(id));
    await done;
    expect(a.data(node)[kind + 'Url']).toMatch(content);
    expect(jobs()).toHaveLength(1);
  }
);

it('live preserves catalog order, blocks removed choices and prices only exact tiers in yuan', async () => {
  api.live = true;
  const a = await project();
  expect(a.catalog().mode).toBe('live');
  const { resolveConfiguredImageModel } = await import('@/features/canvas/models');
  const { generationLabel } = await import('@/features/managed/GenerationPrice');
  const { imageSale } = await import('@/features/managed/generationCredits');
  const { default: i18n } = await import('@/i18n');
  const model = resolveConfiguredImageModel()!;
  expect(model.id).toBe('studio-art');
  expect(resolveConfiguredImageModel({}, 'removed')).toBeNull();
  const label = (refs: number, count: number) =>
    generationLabel(i18n.t, '生成', imageSale(model.imagePrices, '4K', refs, count));
  expect(label(0, 4)).toBe('生成 · ¥1.20');
  expect(label(1, 1)).toBe('生成 · ¥0.3501');
  expect(imageSale(model.imagePrices, '1K', 1, 1)).toBeNull();
  api.liveModels = [];
  await a.catalog().load();
  expect(a.catalog().mode).toBe('live');
  expect(resolveConfiguredImageModel()).toBeNull();
});

it('live never buys a fallback when a selected tier, price or aspect ratio disappears', async () => {
  api.live = true;
  const a = await project();
  const { runImageGenerationNode } = await import('@/features/canvas/application/imageGenerationRun');
  for (const changes of [{ model: 'removed' }, { size: '4K' }, { requestAspectRatio: '7:5' }]) {
    const source = a.canvas().addNode('imageNode', { x: 0, y: 0 }, {
      model: 'studio-basic', prompt: '画树', size: '2K', requestAspectRatio: '1:1', ...changes,
    });
    await expect(runImageGenerationNode(source)).rejects.toMatchObject({ code: 'MODEL_REQUIRED' });
    expect(a.data(source)).toMatchObject(changes);
  }
  expect(jobs()).toHaveLength(0);
});

async function liveProject(count: 1 | 4 = 1) {
  api.live = true;
  const a = await project();
  const { registerCanvasPersistFlush } = await import('@/features/canvas/application/canvasPersistFlush');
  cleanups.push(registerCanvasPersistFlush(() => {
    const { nodes, edges, history } = a.canvas();
    a.state().saveCurrentProject(nodes, edges, undefined, history);
  }));
  const source = a.canvas().addNode('imageNode', { x: 0, y: 0 }, {
    model: 'studio-art', prompt: '喷泉', size: '4K', requestAspectRatio: '1:1', outputCount: count, transparentBackground: true,
  });
  const { runImageGenerationNode } = await import('@/features/canvas/application/imageGenerationRun');
  const run = () => runImageGenerationNode(source, { reuseFailedResults: true });
  return { ...a, source, run };
}

it('saves all four live keys in the confirmed project before charging and sends the displayed unit price', async () => {
  const a = await liveProject(4);
  const gate = api.hold('PUT /projects/' + a.id);
  const running = a.run();
  await vi.advanceTimersByTimeAsync(0);
  expect(jobs()).toHaveLength(0);
  await gate.started;
  const snapshot = await api.requests.filter(r => r.method === 'PUT').at(-1)!.json();
  const handles = JSON.parse(snapshot.nodesJson).filter(n => n.type === 'exportImageNode').map(n => n.data.generationJobId);
  expect(new Set(handles).size).toBe(4);
  gate.release();
  const result = await running;
  expect(api.jobCount).toBe(4);
  const inputs = await Promise.all(jobs().map(r => r.json()));
  expect(inputs.map(i => 'request:' + a.id + ':' + i.clientRequestId).sort()).toEqual(handles.sort());
  inputs.forEach(input => expect(input).toMatchObject({ expectedUnitPrice: 3000, transparentBackground: true, resolution: '4K' }));
  result.resultNodeIds.forEach(id => expect(a.data(id).generationJobId).toMatch(/^[a-f0-9-]{36}$/));
});

it.each(['conflict', 'offline', 'switch', 'removed', 'actor'])('live cannot submit after %s during project save', async fault => {
  const a = await liveProject();
  const gate = api.hold('PUT /projects/' + a.id, { status: fault === 'conflict' ? 409 : undefined, disconnect: fault === 'offline' });
  const running = a.run();
  await vi.advanceTimersByTimeAsync(0);
  expect(jobs()).toHaveLength(0);
  await gate.started;
  const leaving = fault === 'switch' ? a.state().closeProject() : undefined;
  if (fault === 'removed') a.canvas().deleteNode(a.source);
  if (fault === 'actor') {
    api.session.user.id = 'bob';
    await a.restoreSession();
  }
  gate.release();
  await running;
  await leaving;
  expect(jobs()).toHaveLength(0);
});

it('live result uses the delivered original and dimensions even when preview fails', async () => {
  const a = await liveProject();
  api.outputRatio = '2:1';
  const { resultNodeIds: [node] } = await a.run();
  const id = a.data(node).generationJobId;
  a.canvas().updateNodeData(node, { isSizeManuallyAdjusted: true });
  api.finish(id);
  api.next('GET /assets/*', { status: 503 });
  await a.poll(node);
  const { output } = await (await api.fetch('/api/canvas/jobs/' + id, { headers: { 'X-Canvas-Actor': api.actor } })).json();
  expect(a.data(node)).toMatchObject({ imageUrl: '/api/canvas/assets/' + output.assetId + '/content',
    aspectRatio: '2:1', isSizeManuallyAdjusted: false, liveBilling: 'charged' });
  const { width, height } = a.canvas().nodes.find(n => n.id === node)!;
  expect(width! / height!).toBeCloseTo(2, 1);
});

it('live quote change requires a second click, including when a tier is withdrawn', async () => {
  const a = await liveProject();
  api.liveModels[0].options.image_prices.generate['4K'] = 4800;
  const { resultNodeIds: [node] } = await a.run();
  expect(a.data(node).generationError).toContain('价格已更新，请再次点击生成');
  expect(a.catalog().models[0].options?.image_prices?.generate['4K']).toBe(4800);
  expect(jobs()).toHaveLength(1);
  expect(api.jobCount).toBe(0);
  api.liveModels.shift();
  await a.run();
  expect((await jobs()[1].json()).expectedUnitPrice).toBe(4800);
  expect(a.data(node).generationError).toContain('所选模型或规格已停用，请重新选择');
  await expect(a.run()).rejects.toMatchObject({ code: 'MODEL_REQUIRED' });
  expect(jobs()).toHaveLength(2);
  expect(api.jobCount).toBe(0);
});

it('live retries only the one rejected output while its three siblings are running', async () => {
  const a = await liveProject(4);
  api.next('POST /jobs', { status: 422, code: 'budget_insufficient' });
  const { resultNodeIds } = await a.run();
  expect(api.jobCount).toBe(3);
  const refused = resultNodeIds.find(id => a.data(id).generationError)!;
  expect(a.data(refused).generationError).toContain('预算不足，请联系管理员处理。');
  const siblings = resultNodeIds.filter(n => n !== refused);
  const originalIds = siblings.map(n => a.data(n).generationJobId);
  expect((await a.run()).resultNodeIds).toEqual([refused]);
  expect(siblings.map(n => a.data(n).generationJobId)).toEqual(originalIds);
  for (const id of siblings) {
    api.finish(a.data(id).generationJobId);
    await a.poll(id);
    expect(a.data(id).imageUrl).toMatch(content);
  }
  expect(jobs()).toHaveLength(5);
  expect(api.jobCount).toBe(4);
});

it('live refresh after response loss keeps querying through a long outage without buying again', async () => {
  const a = await liveProject();
  api.next('POST /jobs', { loseResponse: true });
  const { resultNodeIds: [node] } = await a.run();
  const b = await tab(a.id);
  await b.catalog().load();
  expect(b.data(node).generationJobId).toMatch(/^request:/);
  expect(b.data(node).generationSubmitting).toBeFalsy();
  for (let i = 0; i < 9; i++) api.next('GET /jobs/by-request/*', { status: i % 2 ? 429 : 503 });
  const polling = b.poll(node);
  await vi.advanceTimersByTimeAsync(290000);
  await polling;
  expect(b.data(node).imageUrl).toMatch(content);
  expect(jobs()).toHaveLength(1);
});

it('live missing submission after two minutes reuses its saved key even if the prompt changed', async () => {
  const a = await liveProject();
  const gate = api.hold('POST /jobs');
  const running = a.run();
  await gate.started;
  const b = await tab(a.id);
  await b.catalog().load();
  const node = b.canvas().nodes.find(n => n.type === 'exportImageNode')!.id;
  const polling = b.poll(node);
  await vi.advanceTimersByTimeAsync(119000);
  expect(b.data(node).isGenerating).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  await polling;
  expect(b.data(node).generationError).toContain('图片还没有提交，未扣费');
  expect(jobs()).toHaveLength(1);
  gate.release();
  await running;
  const { registerCanvasPersistFlush } = await import('@/features/canvas/application/canvasPersistFlush');
  cleanups.push(registerCanvasPersistFlush(() => {
    const { nodes, edges, history } = b.canvas();
    b.state().saveCurrentProject(nodes, edges, undefined, history);
  }));
  b.canvas().updateNodeData(a.source, { prompt: '改用暖色' });
  const { runImageGenerationNode } = await import('@/features/canvas/application/imageGenerationRun');
  await runImageGenerationNode(a.source, { reuseFailedResults: true });
  const inputs = await Promise.all(jobs().map(r => r.json()));
  expect(inputs[1].clientRequestId).toBe(inputs[0].clientRequestId);
  expect(inputs[1].prompt).not.toBe(inputs[0].prompt);
  expect(b.data(node).generationJobId).toContain(inputs[0].clientRequestId);
  api.finish(a.data(node).generationJobId);
  await b.poll(node);
  expect(b.data(node).imageUrl).toMatch(content);
  expect(api.jobCount).toBe(1);
});

it.each(['charged_failure', 'upstream_rejected', 'unknown_timeout'])('live settles %s without offering paid retries on a charged failure', async code => {
  const a = await liveProject();
  const { resultNodeIds: [node] } = await a.run();
  const id = a.data(node).generationJobId;
  const charged = code === 'charged_failure';
  api.failImage(id, code, charged);
  await a.poll(node);
  expect(a.data(node)).toMatchObject({ isGenerating: false, liveBilling: charged ? 'charged' : 'uncharged',
    liveJobId: id, generationErrorRetryable: !charged });
  expect(a.data(node).generationError).toContain(charged ? '已扣费' : '未扣费');
  const { retryImageGenerationResult } = await import('@/features/canvas/application/imageGenerationRetry');
  if (charged) {
    await expect(retryImageGenerationResult(node)).rejects.toMatchObject({ code: 'RESULT_NOT_RETRYABLE' });
    expect(jobs()).toHaveLength(1);
  } else {
    expect((await a.run()).resultNodeIds).toEqual([node]);
    expect(api.jobCount).toBe(2);
  }
});

it('live checks a cancelled job until billing is final and never buys a replacement', async () => {
  const a = await liveProject();
  const { resultNodeIds: [node] } = await a.run();
  const id = a.data(node).generationJobId;
  const { cancelGenerateImageJob } = await import('@/commands/ai');
  await cancelGenerateImageJob(id);
  const poll = a.poll(node);
  await vi.advanceTimersByTimeAsync(0);
  expect(a.data(node)).toMatchObject({ isGenerating: true, liveBilling: 'pending', liveCancelled: true });
  const { retryImageGenerationResult } = await import('@/features/canvas/application/imageGenerationRetry');
  await expect(retryImageGenerationResult(node)).rejects.toMatchObject({ code: 'RESULT_NOT_RETRYABLE' });
  api.settleCancellation(id, true);
  await vi.advanceTimersByTimeAsync(1500);
  await poll;
  expect(a.data(node)).toMatchObject({ isGenerating: false, liveBilling: 'charged', generationErrorRetryable: false });
  expect(a.data(node).generationError).toContain('已扣费');
  expect(jobs()).toHaveLength(1);
});

it('live hides audio and video from both menu directions and rejects dropped or pasted media before upload', async () => {
  const a = await liveProject();
  const { getMenuNodeDefinitions, getConnectMenuNodeTypes } = await import('@/features/canvas/domain/nodeRegistry');
  const { prepareCanvasMediaImportBatch, createCanvasMediaImportDialogFilters } = await import('@/features/canvas/application/canvasMediaImport');
  for (const menu of [getMenuNodeDefinitions().map(n => n.type), getConnectMenuNodeTypes('source'), getConnectMenuNodeTypes('target')]) {
    expect(menu.join()).not.toMatch(/audio|video|textGeneration/i);
  }
  expect(createCanvasMediaImportDialogFilters({ images: '图片', videos: '视频', audio: '音频' })
    .flatMap(group => group.extensions)).toEqual(['jpg', 'jpeg', 'png', 'webp']);
  const files = [new File(['x'], 'movie.mp4', { type: 'video/mp4' }), new File(['x'], 'music.wav', { type: 'audio/wav' })];
  const result = await prepareCanvasMediaImportBatch(files, a.id, true);
  expect(result.items).toEqual([]);
  expect(api.requests.filter(r => r.method === 'POST')).toHaveLength(0);
});

it('live preserves an unsubmitted key across a failed save and never purchases an extra output', async () => {
  const a = await liveProject();
  api.next('POST /jobs', { disconnect: true });
  const { resultNodeIds: [node] } = await a.run();
  const handle = a.data(node).generationJobId;
  const poll = a.poll(node);
  await vi.advanceTimersByTimeAsync(125000);
  await poll;
  api.next('PUT /projects/' + a.id, { disconnect: true });
  await a.run();
  expect(jobs()).toHaveLength(1);
  expect(a.data(node).generationJobId).toBe(handle);
  a.state().retryCurrentProjectPersist();
  await a.flushAllPendingPersists();
  expect((await a.run()).resultNodeIds).toEqual([node]);
  expect((await jobs()[1].json()).clientRequestId).toBe(handle.split(':')[2]);
  expect(api.jobCount).toBe(1);
});

it('live known job missing offers lookup without opening another purchase', async () => {
  const a = await liveProject();
  const { resultNodeIds: [node] } = await a.run();
  const id = a.data(node).generationJobId;
  api.next('GET /jobs/' + id, { status: 404 });
  await a.poll(node);
  expect(a.data(node)).toMatchObject({ generationRecoveryState: 'attention_required', generationJobId: id });
  expect(a.data(node).generationRetryError).toContain('找不到这次生成记录');
  const { retryImageGenerationResult } = await import('@/features/canvas/application/imageGenerationRetry');
  await expect(retryImageGenerationResult(node)).rejects.toMatchObject({ code: 'RESULT_NOT_RETRYABLE' });
  api.finish(id);
  a.canvas().updateNodeDataWithoutHistory(node, { generationRecoveryState: 'retry_requested' });
  await a.poll(node);
  expect(a.data(node).imageUrl).toMatch(content);
  expect(jobs()).toHaveLength(1);
});

it('live undo and redo never resurrect a settled job from an earlier edit', async () => {
  const a = await liveProject();
  const { resultNodeIds: [node] } = await a.run();
  const id = a.data(node).generationJobId;
  a.canvas().updateNodeData(a.source, { prompt: '喷泉与花园' });
  api.failImage(id, 'charged_failure', true);
  await a.poll(node);
  for (const action of ['undo', 'redo'] as const) {
    expect(a.canvas()[action]()).toBe(true);
    expect(a.data(node)).toMatchObject({ isGenerating: false, generationJobId: null, liveBilling: 'charged', liveJobId: id });
  }
});

it('live edit enforces the reference limit and sends only a priced tier', async () => {
  const a = await liveProject();
  const add = () => {
    const ref = a.canvas().addNode('uploadNode', { x: 0, y: 0 }, { imageUrl: png });
    a.canvas().addEdge(ref, a.source);
    return ref;
  };
  add();
  add();
  const extra = add();
  await expect(a.run()).rejects.toMatchObject({ code: 'TOO_MANY_REFERENCE_IMAGES' });
  a.canvas().deleteNode(extra);
  a.canvas().updateNodeData(a.source, { size: '1K' });
  await expect(a.run()).rejects.toMatchObject({ code: 'MODEL_REQUIRED' });
  a.canvas().updateNodeData(a.source, { size: '4K' });
  await a.run();
  expect(jobs()).toHaveLength(1);
  const input = await jobs()[0].json();
  expect(input.referenceAssetIds).toHaveLength(2);
  expect(input.expectedUnitPrice).toBe(3501);
});

it.each(['queued', 'generating', 'fetching'])('live accepts a second batch during %s and preserves both results', async phase => {
  const a = await liveProject();
  api.manual = true;
  api.livePhase = phase;
  const { resultNodeIds: [first] } = await a.run();
  const id = a.data(first).generationJobId;
  if (phase === 'fetching') api.fetching(id);
  const polling = a.poll(first);
  await vi.advanceTimersByTimeAsync(0);
  expect(a.data(first).livePhase).toBe(phase);
  a.canvas().updateNodeData(a.source, { prompt: '日落下的喷泉' });
  const { resultNodeIds: [second] } = await a.run();
  expect(second).not.toBe(first);
  const inputs = await Promise.all(jobs().map(req => req.json()));
  expect(inputs.map(input => input.prompt)).toEqual(['喷泉', '日落下的喷泉']);
  expect(inputs[0].clientRequestId).not.toBe(inputs[1].clientRequestId);
  api.finish(a.data(second).generationJobId);
  await a.poll(second);
  expect(a.data(first)).toMatchObject({ generationJobId: id, isGenerating: true });
  api.finish(id);
  await vi.advanceTimersByTimeAsync(1500);
  await polling;
  expect(a.data(first).imageUrl).toMatch(content);
  expect(a.data(second).imageUrl).toMatch(content);
  expect(a.data(second).imageUrl).not.toBe(a.data(first).imageUrl);
});

it('live blocks duplicate orders until the key resolves and reconciliation ends', async () => {
  const a = await liveProject();
  api.manual = true;
  api.livePhase = 'reconciling';
  api.next('POST /jobs', { loseResponse: true });
  const { resultNodeIds: [node] } = await a.run();
  expect(a.data(node).generationJobId).toMatch(/^request:/);
  await expect(a.run()).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
  const polling = a.poll(node);
  await vi.advanceTimersByTimeAsync(0);
  expect(a.data(node)).toMatchObject({ generationJobId: api.jobIds[0], livePhase: 'reconciling' });
  await expect(a.run()).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
  expect(jobs()).toHaveLength(1);
  api.fetching(api.jobIds[0]);
  await vi.advanceTimersByTimeAsync(1500);
  expect((await a.run()).resultNodeIds).not.toContain(node);
  api.finish(api.jobIds[0]);
  await vi.advanceTimersByTimeAsync(1500);
  await polling;
});

it('live keeps failures from overlapping batches within the four-output submission limit', async () => {
  const a = await liveProject(4);
  const first = await a.run();
  const second = await a.run();
  const failed = [...first.resultNodeIds, second.resultNodeIds[0]];
  for (const node of failed) {
    api.failImage(a.data(node).generationJobId, 'upstream_rejected', false);
    await a.poll(node);
  }
  const charged = second.resultNodeIds[1];
  api.failImage(a.data(charged).generationJobId, 'charged_failure', true);
  await a.poll(charged);
  expect((await a.run()).resultNodeIds).toEqual(first.resultNodeIds);
  expect(a.data(failed[4])).toMatchObject({ isGenerating: false, liveBilling: 'uncharged' });
  expect((await a.run()).resultNodeIds).toEqual([failed[4]]);
  expect(a.data(charged)).toMatchObject({ isGenerating: false, liveBilling: 'charged' });
  expect(jobs()).toHaveLength(13);
});

it('live unlocks a failed generation after reconciliation and waits for manual retry', async () => {
  const a = await liveProject();
  api.manual = true;
  api.livePhase = 'reconciling';
  const { resultNodeIds: [node] } = await a.run();
  const id = a.data(node).generationJobId;
  const polling = a.poll(node);
  await vi.advanceTimersByTimeAsync(0);
  await expect(a.run()).rejects.toMatchObject({ code: 'ALREADY_RUNNING' });
  api.failImage(id, 'generation_failed', false);
  await vi.advanceTimersByTimeAsync(1500);
  expect(a.data(node)).toMatchObject({
    isGenerating: false, liveBilling: 'uncharged', generationErrorRetryable: true,
    generationError: '生成失败，未扣费。可以再次生成',
  });
  await polling;
  expect(jobs()).toHaveLength(1);
  expect((await a.run()).resultNodeIds).toEqual([node]);
  expect(api.jobCount).toBe(2);
});
