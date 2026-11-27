// @vitest-environment happy-dom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicModel } from '@/commands/managed';
import { persistImageSource } from '@/commands/image';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import i18n from '@/i18n';
import { useSettingsStore } from '@/stores/settingsStore';
import {
  createDefaultFixedCanvasDraft,
  type BatchCropImageItem,
} from '../domain';
import { renderBatchFixedCanvas } from '../infrastructure/tauriBatchImageCropGateway';
import { useBatchAiFill } from './useBatchAiFill';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
}));
vi.mock('@/commands/image', () => ({ persistImageSource: vi.fn() }));
vi.mock('../infrastructure/tauriBatchImageCropGateway', () => ({
  renderBatchFixedCanvas: vi.fn(),
}));

const editCatalogModel: PublicModel = {
  public_model_id: 'studio-edit-v1',
  display_name: '影棚补全模型',
  capability: 'image',
  sort_order: 1,
  supports_edit: true,
  max_reference_images: 4,
  options: {
    aspect_ratios: ['1:1'],
    resolutions: ['1K', '2K'],
    default_aspect_ratio: '1:1',
    default_resolution: '2K',
  },
};

const noEditCatalogModel: PublicModel = {
  public_model_id: 'studio-no-edit-v1',
  display_name: '影棚仅文生',
  capability: 'image',
  sort_order: 2,
  supports_edit: false,
  options: {
    aspect_ratios: ['1:1'],
    resolutions: ['1K', '2K'],
    default_aspect_ratio: '1:1',
    default_resolution: '2K',
  },
};

function createItem(): BatchCropImageItem {
  return {
    id: 'image-1',
    sourcePath: '/fixtures/source.jpg',
    fileName: 'source.jpg',
    fileSize: 1024,
    previewPath: '/fixtures/preview.jpg',
    thumbnailPath: '/fixtures/thumbnail.jpg',
    width: 100,
    height: 200,
    rotationDegrees: 0,
    compositionMode: 'fixed',
    status: 'fixedReady',
    cropStatus: 'auto',
    crop: { x: 0, y: 0, width: 1, height: 1 },
    automaticCrop: { x: 0, y: 0, width: 1, height: 1 },
    requiresReview: false,
    lowResolution: false,
    fixedCanvas: {
      ...createDefaultFixedCanvasDraft('default prompt'),
      stage: 'fill',
      ready: true,
    },
  };
}

function createProcessingItem(id: string, jobId: string): BatchCropImageItem {
  const item = createItem();
  return {
    ...item,
    id,
    fileName: `${id}.jpg`,
    status: 'aiProcessing',
    fixedCanvas: {
      ...item.fixedCanvas,
      ai: {
        ...item.fixedCanvas.ai,
        status: 'processing',
        jobId,
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

describe('useBatchAiFill', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useBatchAiFill>;
  let latestItems: BatchCropImageItem[];
  const onDialogClose = vi.fn();
  const onToast = vi.fn();

  function Harness() {
    const [items, setItems] = useState([createItem()]);
    latestItems = items;
    latest = useBatchAiFill({
      batchId: 'batch-1',
      items,
      selectedItem: items[0] ?? null,
      target: { id: '1440x1440', width: 1440, height: 1440 },
      setItems,
      onDialogClose,
      onToast,
    });
    return null;
  }

  function MultiJobHarness() {
    const [items, setItems] = useState([
      createProcessingItem('image-1', 'job-1'),
      createProcessingItem('image-2', 'job-2'),
    ]);
    latestItems = items;
    latest = useBatchAiFill({
      batchId: 'batch-1',
      items,
      selectedItem: items[0] ?? null,
      target: { id: '1440x1440', width: 1440, height: 1440 },
      setItems,
      onDialogClose,
      onToast,
    });
    return null;
  }

  beforeEach(async () => {
    await i18n.changeLanguage('zh');
    vi.clearAllMocks();
    tauri.invoke.mockReset();
    useManagedCatalogStore.getState().setModels([editCatalogModel, noEditCatalogModel]);
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useSettingsStore.setState({ lastBatchAiFillSelection: null });
    vi.mocked(renderBatchFixedCanvas).mockReset();
    vi.mocked(renderBatchFixedCanvas).mockResolvedValue({
      renderedPath: '/cache/fixed.jpg',
      blankMaskPath: '/cache/fixed-blank-mask.png',
    });
    vi.mocked(persistImageSource).mockResolvedValue('/outputs/should-not-be-called.jpg');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useManagedCatalogStore.getState().clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('auto-accepts a successful result using local_path without calling persistImageSource', async () => {
    vi.mocked(renderBatchFixedCanvas)
      .mockResolvedValueOnce({
        renderedPath: '/cache/fixed.jpg',
        blankMaskPath: '/cache/fixed-blank-mask.png',
      })
      .mockResolvedValueOnce({
        renderedPath: '/cache/protected-fill.jpg',
        blankMaskPath: '/cache/protected-fill-mask.png',
      });
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'submit_generate_image_job') return 'job-1';
      if (cmd === 'get_generate_image_job') {
        return {
          job_id: 'job-1',
          status: 'succeeded',
          local_path: '/outputs/batch-crop/batch-1/job-1.png',
          error: null,
          recovery: null,
        };
      }
      return null;
    });

    await act(async () => latest.submit({
      modelId: editCatalogModel.public_model_id,
      resolution: '1K',
      prompt: 'fill the background',
    }));
    expect(latestItems[0]?.fixedCanvas.ai.status).toBe('processing');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800);
    });

    expect(latestItems[0]?.fixedCanvas.ai.status).toBe('accepted');
    expect(latestItems[0]?.fixedCanvas.ready).toBe(true);
    expect(latestItems[0]?.fixedCanvas.ai.resultPath).toBe('/cache/protected-fill.jpg');
    expect(renderBatchFixedCanvas).toHaveBeenLastCalledWith('batch-1', expect.objectContaining({
      resultSourcePath: '/outputs/batch-crop/batch-1/job-1.png',
    }));
    expect(persistImageSource).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().lastBatchAiFillSelection).toEqual({
      modelId: editCatalogModel.public_model_id,
      resolution: '1K',
    });
    expect(tauri.invoke).toHaveBeenCalledWith('get_generate_image_job', { jobId: 'job-1' });
  });

  it('submits strictly ImageJobInput with batch_crop output_scope and no legacy credential/provider fields', async () => {
    vi.mocked(renderBatchFixedCanvas).mockResolvedValue({
      renderedPath: '/cache/fixed.jpg',
      blankMaskPath: '/cache/fixed-blank-mask.png',
    });
    tauri.invoke.mockResolvedValue('job-mask');

    await act(async () => latest.submit({
      modelId: editCatalogModel.public_model_id,
      resolution: '1K',
      prompt: 'fill the background',
    }));

    expect(tauri.invoke).toHaveBeenCalledWith('submit_generate_image_job', {
      input: {
        public_model_id: 'studio-edit-v1',
        prompt: expect.stringContaining('Only white pixels in the range mask may be generated.'),
        aspect_ratio: '1:1',
        resolution: '1K',
        reference_images: ['/cache/fixed.jpg', '/cache/fixed-blank-mask.png'],
        output_scope: { type: 'batch_crop', batch_id: 'batch-1' },
      },
    });
    const submitPayload = tauri.invoke.mock.calls[0]?.[1] as { input: Record<string, unknown> };
    expect(Object.keys(submitPayload.input).sort()).toEqual([
      'aspect_ratio',
      'output_scope',
      'prompt',
      'public_model_id',
      'reference_images',
      'resolution',
    ]);
    for (const forbidden of ['api_key', 'base_url', 'provider_config', 'provider_id', 'model']) {
      expect(submitPayload.input).not.toHaveProperty(forbidden);
    }
  });

  it('blocks a model with supports_edit=false from managedCatalogStore', async () => {
    await act(async () => latest.submit({
      modelId: noEditCatalogModel.public_model_id,
      resolution: '1K',
      prompt: 'fill the background',
    }));

    expect(renderBatchFixedCanvas).not.toHaveBeenCalled();
    expect(tauri.invoke).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(i18n.t('batchCrop.fixed.ai.rangeInputUnsupported'));
  });

  it('defaults to the first supports_edit=true model when catalog starts with a supports_edit=false model', async () => {
    await act(async () => {
      useSettingsStore.setState({
        lastBatchAiFillSelection: null,
        lastImageModelSelection: {
          providerId: 'managed',
          modelId: noEditCatalogModel.public_model_id,
        },
      });
      useManagedCatalogStore.getState().setModels([noEditCatalogModel, editCatalogModel]);
    });

    expect(latest.defaultModelId).toBe(editCatalogModel.public_model_id);
  });

  it('polls and completes multiple AI jobs independently after navigation', async () => {
    tauri.invoke.mockImplementation(async (cmd: string, args: { jobId?: string }) => {
      if (cmd === 'get_generate_image_job') {
        return {
          job_id: args.jobId,
          status: 'succeeded',
          local_path: `/outputs/batch-crop/batch-1/${args.jobId}.png`,
          error: null,
          recovery: null,
        };
      }
      return null;
    });
    await act(async () => root.render(<MultiJobHarness />));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800);
    });

    expect(tauri.invoke).toHaveBeenCalledTimes(2);
    expect(persistImageSource).not.toHaveBeenCalled();
    expect(latestItems.map((item) => item.fixedCanvas.ai.status)).toEqual(['accepted', 'accepted']);
    expect(latestItems.map((item) => item.status)).toEqual(['aiGenerated', 'aiGenerated']);
  });

  it('cancels an in-flight submission and ignores its late task id', async () => {
    const submission = deferred<string>();
    tauri.invoke.mockReturnValue(submission.promise);

    let pending!: Promise<void>;
    await act(async () => {
      pending = latest.submit({
        modelId: editCatalogModel.public_model_id,
        resolution: '2K',
        prompt: 'fill the background',
      });
      await Promise.resolve();
    });
    expect(latest.submitting).toBe(true);

    await act(async () => latest.cancelSelectedAi());
    expect(latest.submitting).toBe(false);
    submission.resolve('late-job');
    await act(async () => pending);

    expect(latestItems[0]?.fixedCanvas.ai.status).toBe('idle');
    expect(latestItems[0]?.fixedCanvas.ready).toBe(true);
    expect(latestItems[0]?.fixedCanvas.ai.jobId).toBeUndefined();
    expect(useSettingsStore.getState().lastBatchAiFillSelection).toBeNull();
  });

  it('does not invoke submit when cancellation finishes before submission', async () => {
    const rendering = deferred<{ renderedPath: string; blankMaskPath: string }>();
    vi.mocked(renderBatchFixedCanvas).mockReturnValue(rendering.promise);

    let pending!: Promise<void>;
    await act(async () => {
      pending = latest.submit({
        modelId: editCatalogModel.public_model_id,
        resolution: '2K',
        prompt: 'fill the background',
      });
      await Promise.resolve();
    });
    await act(async () => latest.cancelSelectedAi());
    rendering.resolve({
      renderedPath: '/cache/late.jpg',
      blankMaskPath: '/cache/late-blank-mask.png',
    });
    await act(async () => pending);

    expect(tauri.invoke).not.toHaveBeenCalled();
    expect(latestItems[0]?.fixedCanvas.ready).toBe(true);
  });

  it('restores the pre-AI canvas and ignores a result rendered after cancellation', async () => {
    const protectedRender = deferred<{ renderedPath: string; blankMaskPath: string }>();
    vi.mocked(renderBatchFixedCanvas)
      .mockResolvedValueOnce({
        renderedPath: '/cache/fixed.jpg',
        blankMaskPath: '/cache/fixed-blank-mask.png',
      })
      .mockReturnValueOnce(protectedRender.promise);
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'submit_generate_image_job') return 'job-2';
      if (cmd === 'get_generate_image_job') {
        return {
          job_id: 'job-2',
          status: 'succeeded',
          local_path: '/outputs/batch-crop/batch-1/job-2.png',
          error: null,
          recovery: null,
        };
      }
      return null;
    });

    await act(async () => latest.submit({
      modelId: editCatalogModel.public_model_id,
      resolution: '2K',
      prompt: 'fill the background',
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800);
      await Promise.resolve();
    });
    expect(renderBatchFixedCanvas).toHaveBeenCalledTimes(2);
    expect(persistImageSource).not.toHaveBeenCalled();

    await act(async () => latest.cancelSelectedAi());
    expect(latestItems[0]?.fixedCanvas.ai.status).toBe('idle');
    expect(latestItems[0]?.fixedCanvas.ready).toBe(true);

    protectedRender.resolve({
      renderedPath: '/cache/late-protected.jpg',
      blankMaskPath: '/cache/late-protected-mask.png',
    });
    await act(async () => { await Promise.resolve(); });
    expect(latestItems[0]?.fixedCanvas.ai.resultPath).toBeUndefined();
  });
});
