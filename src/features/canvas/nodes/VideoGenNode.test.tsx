// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider, useNodesStore } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { sanitizeProjectNodesForPersistence } from '@/stores/projectStore';
import { CANVAS_NODE_TYPES as types, type VideoGenNodeData } from '../domain/canvasNodes';
import { resolveVideoPlan, type VideoModel } from '../application/videoGenerationPlan';
import { resolveSeedanceVideoGraphInputs } from '../application/seedanceVideoGraphInputs';
import { videoResultData } from '../application/videoGenerationRun';
import { createVideoOutputNode } from '../application/videoOutput';
import { VideoGenNode } from './VideoGenNode';
import { VideoResultNode } from './VideoResultNode';

const model: VideoModel = {
  public_model_id: 'studio-video', display_name: '专业视频', capability: 'video', sort_order: 1,
  options: {
    modes: ['text', 'frames', 'reference'], aspect_ratios: ['16:9', '9:16'], resolutions: ['720p', '1080p'],
    durations: [5, 10], default_aspect_ratio: '9:16', default_resolution: '1080p', default_duration: 10,
    max_images: 2, min_images: 0, max_videos: 1, max_audios: 1, max_total: 3, reference_landscape_only: true,
    billing_unit: 'second', sale_prices: { '1080p': 2500 },
  },
};

const origin = { x: 0, y: 0 };
const canvas = useCanvasStore.getState;
let container: HTMLDivElement;
let root: Root;
let source: string;

function data() {
  return canvas().nodes.find(node => node.id === source)!.data as VideoGenNodeData;
}

function Harness() {
  const node = useCanvasStore(state => state.nodes.find(n => n.id === source)!);
  return (
    <ReactFlowProvider>
      <VideoGenNode id={source} type={types.autoVideo} data={node.data as VideoGenNodeData}
        selected={false} dragging={false} draggable selectable deletable isConnectable
        zIndex={0} positionAbsoluteX={0} positionAbsoluteY={0} />
    </ReactFlowProvider>
  );
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  useManagedCatalogStore.getState().setModels([model]);
  source = canvas().addNode(types.autoVideo, origin);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  container.remove();
  useManagedCatalogStore.getState().clear();
  canvas().setCanvasData([], []);
  Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
});

describe('managed video canvas', () => {
  it('selects and plays a web video result with one click', async () => {
    vi.stubEnv('MODE', 'web');
    const result = { id: 'clip', position: origin, data: { videoUrl: 'blob:clip', aspectRatio: '16:9', model: model.public_model_id } };
    function Clip() {
      const selected = useNodesStore(state => state.nodes[0].selected);
      return <VideoResultNode id={result.id} data={result.data} type={types.exportVideo}
        selected={!!selected} dragging={false} draggable selectable deletable isConnectable
        zIndex={0} positionAbsoluteX={0} positionAbsoluteY={0} />;
    }
    await act(async () => root.render(<ReactFlowProvider defaultNodes={[result]}><Clip /></ReactFlowProvider>));
    const video = container.querySelector('video')!;
    const play = vi.spyOn(video, 'play').mockResolvedValue();
    expect(video.controls).toBe(false);
    const marker = container.querySelector<HTMLButtonElement>('button[aria-label="播放视频"]');
    expect(marker).toBeTruthy();
    await act(async () => marker!.click());
    expect(play).toHaveBeenCalledOnce();
    expect(video.controls).toBe(true);
    expect(marker!.isConnected).toBe(false);
  });

  it('hides reference limits and unavailable pricing while editing a valid prompt', async () => {
    canvas().updateNodeData(source, { model: model.public_model_id, resolution: '720p', prompt: '风吹过树林' });
    await act(async () => root.render(<Harness />));
    expect(data().resolution).toBe('720p');
    expect(container.textContent).not.toContain('售价未配置');
    expect(container.textContent).not.toContain('预计 ¥');
    expect(container.textContent).not.toContain('最多 2 图');
  });

  it('shows a neutral web status while the connected image is pending and keeps errors distinct', async () => {
    vi.stubEnv('MODE', 'web');
    canvas().updateNodeData(source, { prompt: '森林' });
    const image = canvas().addNode(types.imageEdit, origin);
    expect(canvas().addEdge(image, source)).toBeTruthy();
    await act(async () => root.render(<Harness />));
    const generate = container.querySelector<HTMLButtonElement>('button[aria-label^="生成视频"]');
    expect(generate?.disabled).toBe(true);
    expect(container.querySelector('[role=alert]')).toBeNull();
    expect(container.querySelector('[role=status]')?.textContent).toBe(i18n.t('node.videoGen.validation.media_url_required'));

    await act(async () => {
      const failed = canvas().addNode(types.exportImage, origin, { generationError: '失败' });
      canvas().addEdge(failed, source);
    });
    expect(container.querySelector('[role=alert]')).toBeTruthy();
    expect(generate?.disabled).toBe(true);

    await act(async () => {
      canvas().addEdge(canvas().addNode(types.upload, origin, { imageUrl: '/extra.png' }), source);
    });
    expect(container.querySelector('[role=alert]')?.textContent).toContain('最多 2 图');
    expect(generate?.disabled).toBe(true);
  });

  it('only offers a web video model menu when there is a choice', async () => {
    vi.stubEnv('MODE', 'web');
    await act(async () => root.render(<Harness />));
    const trigger = container.querySelector<HTMLButtonElement>('.video-model button')!;
    expect(trigger.disabled).toBe(true);
    await act(async () => useManagedCatalogStore.getState().setModels([model, { ...model, public_model_id: 'second' }]));
    expect(trigger.disabled).toBe(false);
  });

  it('blocks a pending workflow candidate instead of charging for text-only video', async () => {
    canvas().updateNodeData(source, { prompt: '视频', workflowImageNodeId: 'pending' });
    await act(async () => root.render(<Harness />));
    const generate = Array.from(container.querySelectorAll('button')).find(b => b.getAttribute('aria-label')?.startsWith('生成视频'));
    expect(generate?.disabled).toBe(true);
    expect(container.textContent).toContain('请先选用');
    expect(container.querySelector('[role=alert]')).toBeNull();
  });

  it.each([0, 1])('reserves generated frame %i without mislabeling an external frame', async order => {
    const image = canvas().addNode(types.upload, origin, { imageUrl: '/frame.png' });
    canvas().updateNodeData(source, {
      prompt: '视频 @图片1 @图片2', inputMode: 'first-last', workflowImageNodeId: 'pending', workflowImageOrder: order,
    });
    canvas().addEdge(image, source);
    await act(async () => root.render(<Harness />));
    expect(container.querySelector('img')?.alt).toBe(i18n.t(order === 0 ? 'node.videoGen.lastFrame' : 'node.videoGen.firstFrame'));
    const previews = Array.from(container.querySelectorAll('[data-highlight-ref]')).map(n => n.getAttribute('data-preview-url'));
    expect(previews[order]).toBe('');
    expect(previews[1 - order]).toContain('frame.png');
    expect(container.textContent).toContain(i18n.t('node.videoGen.firstFrame'));
    expect(container.textContent).toContain(i18n.t('node.videoGen.lastFrame'));
  });

  it('uses the white-label catalog and stops submission when a model goes offline', async () => {
    canvas().updateNodeData(source, { prompt: '风吹过树林' });
    await act(async () => root.render(<Harness />));
    expect(container.textContent).toContain('专业视频');
    const price = container.querySelector('button[title="生成视频 · 预计消耗 25 积分"]');
    expect(price?.textContent).toBe('25');
    expect(price?.querySelector('svg')).toBeTruthy();
    expect(data()).toMatchObject({ model: 'studio-video', resolution: '1080p', duration: 10, aspectRatio: '9:16' });
    const generate = () => Array.from(container.querySelectorAll('button')).find(b => b.getAttribute('aria-label')?.startsWith('生成视频'));
    expect(generate()?.disabled).toBe(false);
    await act(async () => canvas().updateNodeData(source, { duration: 5 }));
    expect(generate()?.textContent).toBe('12.5');
    await act(async () => canvas().updateNodeData(source, { resolution: '720p' }));
    expect(generate()?.textContent).toBe('生成视频');
    await act(async () => useManagedCatalogStore.getState().clear());
    expect(generate()?.disabled).toBe(true);
    expect(container.textContent).toContain('受支持的视频模型');
  });

  it('inserts numbered references from image, video result and audio inputs', async () => {
    const image = canvas().addNode(types.upload, origin, { imageUrl: '/photo.png' });
    const video = canvas().addNode(types.exportVideo, origin, { videoUrl: '/result.mp4' });
    const audio = canvas().addNode(types.audioUpload, origin, { audioUrl: '/voice.mp3' });
    for (const id of [image, video, audio]) expect(canvas().addEdge(id, source)).toBeTruthy();
    await act(async () => root.render(<Harness />));
    const editor = container.querySelector('textarea')!;
    editor.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '@');
      editor.setSelectionRange(1, 1);
      editor.dispatchEvent(new InputEvent('input', { data: '@', inputType: 'insertText', bubbles: true }));
    });
    const buttons = Array.from(container.querySelectorAll('button'));
    const labels = buttons.map(b => b.textContent?.trim());
    expect(labels).toEqual(expect.arrayContaining(['图片1', '视频1', '音频1']));
    await act(async () => buttons[labels.indexOf('图片1')].click());
    expect(data().prompt.trim()).toBe('@图片1');
    const media = resolveSeedanceVideoGraphInputs(source, canvas().nodes, canvas().edges);
    const prompt = '拍摄 @图1，参考 @视频1 和 @音频1';
    const plan = resolveVideoPlan(model, data(), prompt, media, false, i18n.t);
    expect(plan.error).toBeNull();
    expect(plan.request).toEqual({
      public_model_id: 'studio-video', prompt: '拍摄 @图片1，参考 @视频1 和 @音频1',
      images: ['/photo.png'], videos: ['/result.mp4'], audios: ['/voice.mp3'],
      params: { mode: 'reference', resolution: '1080p', aspect_ratio: '16:9', seconds: 10 },
    });
    expect(resolveVideoPlan(model, data(), prompt, media, true, i18n.t).error).toBeTruthy();
    expect(resolveVideoPlan(model, data(), '@图片2', media, false, i18n.t).error).toContain('素材编号');
  });

  it('keeps mixed local references in order when two relay providers share the catalog', async () => {
    const mixed: VideoModel = {
      public_model_id: 'mixed-video', display_name: '多尺寸视频', capability: 'video', sort_order: 2,
      options: {
        modes: ['text', 'reference'], aspect_ratios: ['16:9'], default_aspect_ratio: '16:9',
        resolutions: ['720p', '1080p', '2160p'], default_resolution: '720p',
        durations: Array.from({ length: 26 }, (_, i) => i + 5), default_duration: 5,
        max_images: 30, min_images: 0, max_videos: 10, max_audios: 10, max_total: 50,
        reference_landscape_only: false, billing_unit: 'second', sale_prices: { '720p': 2700 },
      },
    };
    useManagedCatalogStore.getState().setModels([model, mixed]);
    const previous = source;
    source = canvas().addNode(types.autoVideo, origin, { model: mixed.public_model_id, prompt: '@图片2 @视频1 @音频1' });
    const inputs = [
      canvas().addNode(types.upload, origin, { imageUrl: '/first.png' }),
      canvas().addNode(types.videoUpload, origin, { videoUrl: 'asset://localhost/ref%20one.mp4' }),
      canvas().addNode(types.audioUpload, origin, { audioUrl: '/tone.mp3' }),
      canvas().addNode(types.upload, origin, { imageUrl: '/second.png' }),
    ];
    for (const id of inputs) expect(canvas().addEdge(id, source)).toBeTruthy();
    await act(async () => root.render(<Harness />));
    expect(container.textContent).toContain('多尺寸视频');
    const media = resolveSeedanceVideoGraphInputs(source, canvas().nodes, canvas().edges);
    const plan = resolveVideoPlan(mixed, data(), data().prompt, media, false, i18n.t);
    expect(plan.error).toBeNull();
    expect(plan.request).toEqual({
      public_model_id: 'mixed-video', prompt: '@图片2 @视频1 @音频1',
      images: ['/first.png', '/second.png'], videos: ['/ref one.mp4'], audios: ['/tone.mp3'],
      params: { mode: 'reference', resolution: '720p', aspect_ratio: '16:9', seconds: 5 },
    });
    expect(plan.estimatedSale).toBe(1.35);
    expect(canvas().nodes.find(node => node.id === previous)?.data).toMatchObject({
      model: model.public_model_id, duration: 10, resolution: '1080p',
    });
  });

  it('shows the current flat rate and eligible durations only on hover for per-video models', async () => {
    const fixed: VideoModel = { ...model, options: { ...model.options, billing_unit: 'video',
      durations: [5, 10, 15], sale_prices: { '720p': 46000, '1080p': 70000 } } };
    useManagedCatalogStore.getState().setModels([fixed]);
    canvas().updateNodeData(source, { model: fixed.public_model_id, resolution: '720p' });
    await act(async () => root.render(<Harness />));
    const info = () => container.querySelector('[aria-label="按条计费说明"]');
    const hint = () => document.querySelector('[role="tooltip"]')?.textContent;
    expect(info()).toBeTruthy();
    expect(hint()).toBeUndefined();
    await act(async () => {
      info()!.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
      await new Promise(resolve => setTimeout(resolve, 500));
    });
    expect(hint()).toContain('46 积分/条');
    expect(hint()).toContain('5、10、15 秒价格相同');
    await act(async () => {
      canvas().updateNodeData(source, { resolution: '1080p' });
      useManagedCatalogStore.getState().setModels([{ ...fixed, options: { ...fixed.options,
        durations: [5, 6, 7, 8, 10, 11, 12], rules: { short_seconds_max_images: 0 } } }]);
      canvas().addEdge(canvas().addNode(types.upload, origin, { imageUrl: '/ref.png' }), source);
    });
    expect(hint()).toContain('70 积分/条');
    expect(hint()).toContain('6–8、10–12 秒价格相同');
    await act(async () => useManagedCatalogStore.getState().setModels([model]));
    expect(info()).toBeNull();
    expect(hint()).toBeUndefined();
  });

  it('retains frame order, fixed duration and per-video prices, including a missing price', () => {
    const fixed: VideoModel = { ...model, options: { ...model.options, billing_unit: 'video', durations: [0],
      default_duration: 0, modes: ['frames'], min_images: 1, reference_landscape_only: false } };
    const media = ['start', 'end'].map(name => ({ type: 'image' as const, url: '/' + name + '.png', sourceNodeId: name }));
    const frames = resolveVideoPlan(fixed, data(), '过渡', media, true, i18n.t);
    expect(frames.error).toBeNull();
    expect(frames.request.images).toEqual(['/start.png', '/end.png']);
    expect(frames.request.params).toMatchObject({ mode: 'frames', seconds: 0 });
    expect(frames.estimatedSale).toBe(0.25);
    expect(resolveVideoPlan(fixed, { ...data(), resolution: '720p' }, '过渡', media, true, i18n.t).estimatedSale).toBeNull();
    expect(resolveVideoPlan(fixed, data(), '过渡', [], true, i18n.t).error).toBeTruthy();
    expect(resolveVideoPlan(model, data(), '过渡', [...media, media[0]], false, i18n.t).error).toContain('最多 2 图');
  });

  it('uses canvas order after swapping the start and end images', () => {
    canvas().updateNodeData(source, { inputMode: 'first-last' });
    const start = canvas().addNode(types.upload, origin, { imageUrl: '/start.png' });
    const end = canvas().addNode(types.upload, origin, { imageUrl: '/end.png' });
    canvas().addEdge(start, source);
    canvas().addEdge(end, source);
    expect(canvas().reorderNodeInput(source, 'image', end, start)).toBe(true);
    const media = resolveSeedanceVideoGraphInputs(source, canvas().nodes, canvas().edges);
    expect(resolveVideoPlan(model, data(), '过渡', media, true, i18n.t).request.images).toEqual(['/end.png', '/start.png']);
  });

  it('recovers a request saved before the relay returned a job ID', () => {
    const videoRequestId = 'beaffe50-4572-4781-a1d7-a70955a43852';
    const id = canvas().addNode(types.exportVideo, origin, { isGenerating: true, videoRequestId });
    canvas().setCanvasData(JSON.parse(JSON.stringify(sanitizeProjectNodesForPersistence(canvas().nodes))), []);
    expect(canvas().nodes.find(node => node.id === id)?.data).toMatchObject({
      isGenerating: true, videoRequestId, generationRecoveryState: 'retry_requested',
    });
  });

  it('preserves pending relay IDs on reload, distinguishes MP4 success from missing video files', () => {
    const pending = { task: 'video_generate', job_id: 'video-task', status: 'running', error: null, result: null, recovery: null } as const;
    const id = createVideoOutputNode({
      sourceNodeId: source, existingNodes: canvas().nodes, existingEdges: canvas().edges,
      addNodeBatch: canvas().addNodeBatch, addEdge: canvas().addEdge, data: videoResultData(pending, i18n.t),
    });
    expect(canvas().edges.some(edge => edge.source === source && edge.target === id)).toBe(true);
    canvas().setCanvasData(JSON.parse(JSON.stringify(sanitizeProjectNodesForPersistence(canvas().nodes))), canvas().edges);
    expect(canvas().nodes.find(n => n.id === id)?.data).toMatchObject({ isGenerating: true, relayJobId: 'video-task' });
    const completed = { ...pending, status: 'succeeded' } as const;
    expect(videoResultData(completed, i18n.t).generationError).toBeTruthy();
    expect(videoResultData({ ...completed, result: { files: [{ role: 'video', format: 'mp4', path: '/p/out.mp4', index: null }] } }, i18n.t))
      .toMatchObject({ videoUrl: '/p/out.mp4', isGenerating: false, generationError: null });
  });
});

describe('published video constraints', () => {
  it('counts normalized references and limits prompt length per model', () => {
    const limited = { ...model, options: { ...model.options, rules: { prompt_max: 3 } } };
    const image = { type: 'image' as const, url: '/image.png', sourceNodeId: 'a' };
    expect(resolveVideoPlan(limited, data(), '风吹过', [], false, i18n.t).error).toBeNull();
    expect(resolveVideoPlan(limited, data(), '@图1', [image], false, i18n.t).error).toContain('3');
  });

  it('switches available durations with the connected media and recalculates the estimate', () => {
    const limited = { ...model, options: { ...model.options, durations: [4, 5, 10],
      rules: { short_seconds_max_images: 1 } } };
    const plan = (types: Array<'video' | 'audio' | 'image'>) => resolveVideoPlan(limited,
      { ...data(), duration: 4 }, '风吹过', types.map(type => ({ type, sourceNodeId: type, url: '/ref' })), false, i18n.t);
    expect(plan(['image']).estimatedSale).toBe(1);
    for (const item of [plan(['audio']), plan(['video']), plan(['image', 'image'])]) {
      expect(item.durations).toEqual([5, 10]);
      expect(item.request.params.seconds).toBe(5);
      expect(item.estimatedSale).toBe(1.25);
    }
  });

  it('shows the active unit rate, adaptive ratio and reference charge warning', async () => {
    useManagedCatalogStore.getState().setModels([{ ...model, options: { ...model.options,
      aspect_ratios: ['adaptive'], default_aspect_ratio: 'adaptive', reference_landscape_only: false,
      rules: { reference_cost_warning: true } } }]);
    canvas().updateNodeData(source, { prompt: '风吹过' });
    canvas().addEdge(canvas().addNode(types.videoUpload, origin, { videoUrl: '/example.mp4' }), source);
    await act(async () => root.render(<Harness />));
    expect(container.textContent).toContain('自适应');
    expect(container.textContent).toContain('2.5 积分/秒');
    expect(container.textContent).not.toContain('¥');
    expect(container.querySelector('button[title="生成视频 · 预计消耗 25 积分"]')).toBeTruthy();
    expect(container.textContent).toContain('参考视频可能另计费');
  });
});
