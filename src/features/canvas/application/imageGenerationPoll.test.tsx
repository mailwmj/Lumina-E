// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import { canvasNodeFactory } from './canvasServices';
import { CANVAS_NODE_TYPES, type ExportImageNodeData } from '../domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import { pollExportImageGenerationJob } from './imageGenerationPoll';
import { ImageGenerationFailureActions } from '../ui/ImageGenerationFailureActions';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

const imageCommands = vi.hoisted(() => ({
  autoSaveImageToProject: vi.fn(),
  embedStoryboardImageMetadata: vi.fn(),
}));

const imageData = vi.hoisted(() => ({
  createNodeImagePreview: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('@/commands/image', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/commands/image')>();
  return {
    ...actual,
    autoSaveImageToProject: imageCommands.autoSaveImageToProject,
    embedStoryboardImageMetadata: imageCommands.embedStoryboardImageMetadata,
  };
});

vi.mock('@/features/canvas/application/imageData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/canvas/application/imageData')>();
  return {
    ...actual,
    createNodeImagePreview: imageData.createNodeImagePreview,
  };
});

describe('managed export image job polling', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    await i18n.changeLanguage('zh');
    imageData.createNodeImagePreview.mockResolvedValue({
      previewImageUrl: '/projects/p1/outputs/images/preview.jpg',
      referenceImageUrl: '/projects/p1/outputs/images/ref.jpg',
      aspectRatio: '1:1',
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    vi.unstubAllGlobals();
  });

  function setupPendingResultNode(jobId = 'job-poll-1') {
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt: 'Portrait',
      model: 'studio-img-1',
    });
    const result = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 400, y: 0 }, {
      isGenerating: true,
      generationJobId: jobId,
      generationDebugContext: {
        sourceType: 'imageEdit',
        modelName: 'Studio Image 1',
        requestModel: 'studio-img-1',
      },
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([source, result], [
      { id: 'edge-src-res', source: source.id, target: result.id },
    ]);
    return { source, result };
  }

  it('uses Rust local_path directly on poll success without calling autoSaveImageToProject', async () => {
    const { result } = setupPendingResultNode('job-ok');
    const localPath = '/projects/p1/outputs/images/luminae_studio-img-1_abc.png';
    tauri.invoke.mockResolvedValueOnce({
      job_id: 'job-ok',
      status: 'succeeded',
      local_path: localPath,
      error: null,
      recovery: null,
    });

    await pollExportImageGenerationJob({
      nodeId: result.id,
      projectId: 'p1',
      t: i18n.t.bind(i18n),
      isMounted: () => true,
      sleep: async () => undefined,
    });

    const updated = useCanvasStore.getState().nodes.find((node) => node.id === result.id)!;
    expect(updated.data).toMatchObject({
      isGenerating: false,
      imageUrl: localPath,
      previewImageUrl: '/projects/p1/outputs/images/preview.jpg',
      referenceImageUrl: '/projects/p1/outputs/images/ref.jpg',
      generationError: null,
    });
    expect(imageCommands.autoSaveImageToProject).not.toHaveBeenCalled();
  });

  it('displays managed.error.route_changed, does not resubmit, and hides retry when get_generate_image_job throws route_changed', async () => {
    const { result } = setupPendingResultNode('job-route-changed');
    tauri.invoke.mockRejectedValueOnce({ code: 'route_changed', retryable: false });

    await pollExportImageGenerationJob({
      nodeId: result.id,
      projectId: 'p1',
      t: i18n.t.bind(i18n),
      isMounted: () => true,
      sleep: async () => undefined,
    });

    const updated = useCanvasStore.getState().nodes.find((node) => node.id === result.id)!;
    expect(updated.data).toMatchObject({
      isGenerating: false,
      generationJobId: null,
      generationError: i18n.t('managed.error.route_changed'),
      generationErrorCode: 'route_changed',
      generationErrorRetryable: false,
    });
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    expect(tauri.invoke).toHaveBeenCalledWith('get_generate_image_job', { jobId: 'job-route-changed' });

    await act(async () => {
      root.render(
        <ImageGenerationFailureActions
          id={result.id}
          data={updated.data as ExportImageNodeData}
        />
      );
    });
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.some((btn) => btn.textContent?.includes(i18n.t('node.imageNode.retry')))).toBe(false);
  });

  it('shows retry action when poll fails with a retryable ManagedError', async () => {
    const { result } = setupPendingResultNode('job-timeout');
    tauri.invoke.mockResolvedValueOnce({
      job_id: 'job-timeout',
      status: 'failed',
      local_path: null,
      error: { code: 'upstream_timeout', retryable: true },
      recovery: null,
    });

    await pollExportImageGenerationJob({
      nodeId: result.id,
      projectId: 'p1',
      t: i18n.t.bind(i18n),
      isMounted: () => true,
      sleep: async () => undefined,
    });

    const updated = useCanvasStore.getState().nodes.find((node) => node.id === result.id)!;
    expect(updated.data).toMatchObject({
      isGenerating: false,
      generationError: i18n.t('managed.error.upstream_timeout'),
      generationErrorCode: 'upstream_timeout',
      generationErrorRetryable: true,
    });

    await act(async () => {
      root.render(
        <ImageGenerationFailureActions
          id={result.id}
          data={updated.data as ExportImageNodeData}
        />
      );
    });
    const retryBtn = Array.from(container.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes(i18n.t('node.imageNode.retry')));
    expect(retryBtn).toBeTruthy();
    expect((retryBtn as HTMLButtonElement).disabled).toBe(false);
  });

  it('checks isGenerationJobCurrent before embedStoryboardImageMetadata and createNodeImagePreview write to disk', async () => {
    const { result } = setupPendingResultNode('job-stale');
    useCanvasStore.getState().updateNodeDataWithoutHistory(result.id, {
      generationStoryboardMetadata: {
        gridRows: 2,
        gridCols: 2,
        frameNotes: ['A', 'B', 'C', 'D'],
      },
    });
    let resolvePoll!: (value: unknown) => void;
    tauri.invoke.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolvePoll = resolve;
      })
    );

    const pollPromise = pollExportImageGenerationJob({
      nodeId: result.id,
      projectId: 'p1',
      t: i18n.t.bind(i18n),
      isMounted: () => true,
      sleep: async () => undefined,
    });

    await vi.waitFor(() => expect(resolvePoll).toBeDefined());
    // Simulate node retried with a newer job while poll is in flight
    useCanvasStore.getState().updateNodeDataWithoutHistory(result.id, {
      generationJobId: 'job-newer',
    });

    resolvePoll({
      job_id: 'job-stale',
      status: 'succeeded',
      local_path: '/projects/p1/outputs/images/stale.png',
      error: null,
      recovery: null,
    });
    await pollPromise;

    expect(imageCommands.embedStoryboardImageMetadata).not.toHaveBeenCalled();
    expect(imageData.createNodeImagePreview).not.toHaveBeenCalled();
  });
});
