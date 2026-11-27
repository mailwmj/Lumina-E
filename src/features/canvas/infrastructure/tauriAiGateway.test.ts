import { beforeEach, describe, expect, it, vi } from 'vitest';

import { tauriAiGateway } from './tauriAiGateway';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

const imageData = vi.hoisted(() => ({
  persistImageLocally: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  isTauri: () => true,
}));

vi.mock('@/features/canvas/application/imageData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/canvas/application/imageData')>();
  return {
    ...actual,
    persistImageLocally: imageData.persistImageLocally,
  };
});

describe('tauriAiGateway managed image IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('revalidates only after asynchronous data-URL normalization and before submit', async () => {
    let finishNormalization: ((path: string) => void) | undefined;
    imageData.persistImageLocally.mockReturnValue(new Promise<string>((resolve) => {
      finishNormalization = resolve;
    }));
    const order: string[] = [];
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'submit_generate_image_job') {
        order.push('submit');
        return 'job-1';
      }
      return null;
    });

    const submission = tauriAiGateway.submitGenerateImageJobs({
      publicModelId: 'studio-v1',
      prompt: 'Generate one image',
      resolution: '1K',
      aspectRatio: '1:1',
      referenceImages: ['data:image/png;base64,AAAA'],
      outputScope: { type: 'project', project_id: 'project-1' },
    }, 1, vi.fn(), () => {
      order.push('guard');
    });

    await Promise.resolve();
    expect(order).toEqual([]);
    finishNormalization?.('/project/uploads/grid.png');
    await submission;

    expect(order).toEqual(['guard', 'submit']);
    expect(tauri.invoke).toHaveBeenCalledWith('submit_generate_image_job', {
      input: {
        public_model_id: 'studio-v1',
        prompt: 'Generate one image',
        aspect_ratio: '1:1',
        resolution: '1K',
        reference_images: ['/project/uploads/grid.png'],
        output_scope: { type: 'project', project_id: 'project-1' },
      },
    });
  });

  it('passes local reference paths directly without TOS upload or re-persisting', async () => {
    tauri.invoke.mockResolvedValue('job-local-1');

    const jobId = await tauriAiGateway.submitGenerateImageJob({
      publicModelId: 'studio-edit-v1',
      prompt: 'Edit portrait',
      aspectRatio: '3:4',
      resolution: '2K',
      referenceImages: ['/projects/p1/uploads/a.png', 'file:///projects/p1/uploads/b.png'],
      outputScope: { type: 'batch_crop', batch_id: 'batch-1' },
      extraParams: { seed: 12 },
    });

    expect(jobId).toBe('job-local-1');
    expect(imageData.persistImageLocally).not.toHaveBeenCalled();
    expect(tauri.invoke).toHaveBeenCalledWith('submit_generate_image_job', {
      input: {
        public_model_id: 'studio-edit-v1',
        prompt: 'Edit portrait',
        aspect_ratio: '3:4',
        resolution: '2K',
        reference_images: ['/projects/p1/uploads/a.png', 'file:///projects/p1/uploads/b.png'],
        output_scope: { type: 'batch_crop', batch_id: 'batch-1' },
        extra_params: { seed: 12 },
      },
    });
  });

  it('rejects remote reference image URLs with invalid_input before invoking Rust', async () => {
    await expect(tauriAiGateway.submitGenerateImageJob({
      publicModelId: 'studio-edit-v1',
      prompt: 'Edit portrait',
      aspectRatio: '1:1',
      resolution: '1K',
      referenceImages: ['https://upstream.invalid/remote.png'],
      outputScope: { type: 'project', project_id: 'p1' },
    })).rejects.toEqual({ code: 'invalid_input', retryable: false });

    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it('rejects protocol-relative // and Windows UNC \\\\ reference paths with invalid_input before invoking Rust', async () => {
    await expect(tauriAiGateway.submitGenerateImageJob({
      publicModelId: 'studio-edit-v1',
      prompt: 'Edit portrait',
      aspectRatio: '1:1',
      resolution: '1K',
      referenceImages: ['//upstream.invalid/share/ref.png'],
      outputScope: { type: 'project', project_id: 'p1' },
    })).rejects.toEqual({ code: 'invalid_input', retryable: false });

    await expect(tauriAiGateway.submitGenerateImageJob({
      publicModelId: 'studio-edit-v1',
      prompt: 'Edit portrait',
      aspectRatio: '1:1',
      resolution: '1K',
      referenceImages: ['\\\\fileserver\\share\\ref.png'],
      outputScope: { type: 'project', project_id: 'p1' },
    })).rejects.toEqual({ code: 'invalid_input', retryable: false });

    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it('polls, retries, and cancels jobs via managed IPC without providerConfig', async () => {
    tauri.invoke
      .mockResolvedValueOnce({
        job_id: 'job-9',
        status: 'succeeded',
        local_path: '/projects/p1/outputs/images/luminae_studio_9.png',
        error: null,
        recovery: null,
      })
      .mockResolvedValueOnce({
        job_id: 'job-9',
        status: 'running',
        local_path: null,
        error: null,
        recovery: null,
      })
      .mockResolvedValueOnce(undefined);

    await expect(tauriAiGateway.getGenerateImageJob('job-9')).resolves.toMatchObject({
      job_id: 'job-9',
      status: 'succeeded',
      local_path: '/projects/p1/outputs/images/luminae_studio_9.png',
    });
    await expect(tauriAiGateway.retryGenerateImageJob('job-9')).resolves.toMatchObject({
      job_id: 'job-9',
      status: 'running',
    });
    await tauriAiGateway.cancelGenerateImageJob('job-9');

    expect(tauri.invoke).toHaveBeenNthCalledWith(1, 'get_generate_image_job', { jobId: 'job-9' });
    expect(tauri.invoke).toHaveBeenNthCalledWith(2, 'retry_generate_image_job', { jobId: 'job-9' });
    expect(tauri.invoke).toHaveBeenNthCalledWith(3, 'cancel_generate_image_job', { jobId: 'job-9' });
  });
});
