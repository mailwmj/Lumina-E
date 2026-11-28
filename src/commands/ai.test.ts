import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as aiCommands from './ai';
import {
  cancelGenerateImageJob,
  generateText,
  getGenerateImageJob,
  normalizeGeneratedTextResponse,
  retryGenerateImageJob,
  submitGenerateImageJob,
  type ImageJobInput,
} from './ai';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  isTauri: () => true,
}));

beforeEach(() => {
  tauri.invoke.mockReset();
});

describe('text generation command response', () => {
  it('uses trimming only to detect emptiness and preserves the complete response', () => {
    expect(normalizeGeneratedTextResponse('  indented result\n')).toBe('  indented result\n');
    expect(() => normalizeGeneratedTextResponse('   \n')).toThrow('API 返回内容为空');
  });
});

describe('managed image generation IPC commands', () => {
  it('removes legacy setApiKey, discoverImageModels, discoverTextModels, and cancelVideoGenerationTask exports', () => {
    expect('setApiKey' in aiCommands).toBe(false);
    expect('discoverImageModels' in aiCommands).toBe(false);
    expect('discoverTextModels' in aiCommands).toBe(false);
    expect('cancelVideoGenerationTask' in aiCommands).toBe(false);
  });

  it('invokes generate_text with only white-label fields and local image paths', async () => {
    tauri.invoke.mockResolvedValueOnce('白标文本输出');

    const result = await generateText({
      public_model_id: 'studio-text-v1',
      text: '描述画面',
      image_paths: ['/projects/p1/uploads/ref.png'],
      reasoning_effort: 'medium',
    });

    expect(result).toBe('白标文本输出');
    expect(tauri.invoke).toHaveBeenCalledWith('generate_text', {
      request: {
        public_model_id: 'studio-text-v1',
        text: '描述画面',
        image_paths: ['/projects/p1/uploads/ref.png'],
        reasoning_effort: 'medium',
      },
    });
    const sent = tauri.invoke.mock.calls[0][1].request as Record<string, unknown>;
    for (const forbidden of ['api_key', 'base_url', 'model', 'reference_images']) {
      expect(sent).not.toHaveProperty(forbidden);
    }
  });

  it('submits ImageJobInput for project scope without legacy credential or provider fields', async () => {
    tauri.invoke.mockResolvedValue('job-project-1');

    const input: ImageJobInput = {
      public_model_id: 'studio-img-v1',
      prompt: 'A quiet studio portrait',
      aspect_ratio: '4:5',
      resolution: '2K',
      reference_images: ['/projects/p1/uploads/ref.png'],
      output_scope: { type: 'project', project_id: 'project-42' },
      extra_params: { seed: 7 },
    };

    const jobId = await submitGenerateImageJob(input);

    expect(jobId).toBe('job-project-1');
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    expect(tauri.invoke).toHaveBeenCalledWith('submit_generate_image_job', {
      input: {
        public_model_id: 'studio-img-v1',
        prompt: 'A quiet studio portrait',
        aspect_ratio: '4:5',
        resolution: '2K',
        reference_images: ['/projects/p1/uploads/ref.png'],
        output_scope: { type: 'project', project_id: 'project-42' },
        extra_params: { seed: 7 },
      },
    });
    const sentPayload = tauri.invoke.mock.calls[0][1] as { input: Record<string, unknown> };
    expect(Object.keys(sentPayload.input).sort()).toEqual([
      'aspect_ratio',
      'extra_params',
      'output_scope',
      'prompt',
      'public_model_id',
      'reference_images',
      'resolution',
    ]);
    for (const forbidden of ['api_key', 'base_url', 'provider_config', 'provider_id', 'model']) {
      expect(sentPayload.input).not.toHaveProperty(forbidden);
    }
  });

  it('submits ImageJobInput for batch_crop scope', async () => {
    tauri.invoke.mockResolvedValue('job-batch-1');

    const jobId = await submitGenerateImageJob({
      public_model_id: 'studio-edit-v1',
      prompt: 'Fill blank region',
      aspect_ratio: '1:1',
      resolution: '1K',
      reference_images: ['/tmp/fixed.jpg', '/tmp/mask.png'],
      output_scope: { type: 'batch_crop', batch_id: 'batch-99' },
    });

    expect(jobId).toBe('job-batch-1');
    expect(tauri.invoke).toHaveBeenCalledWith('submit_generate_image_job', {
      input: {
        public_model_id: 'studio-edit-v1',
        prompt: 'Fill blank region',
        aspect_ratio: '1:1',
        resolution: '1K',
        reference_images: ['/tmp/fixed.jpg', '/tmp/mask.png'],
        output_scope: { type: 'batch_crop', batch_id: 'batch-99' },
      },
    });
  });

  it('polls, retries, and cancels image jobs with only jobId', async () => {
    tauri.invoke.mockResolvedValueOnce({
      job_id: 'job-1',
      status: 'running',
      local_path: null,
      error: null,
      recovery: null,
    });
    const polled = await getGenerateImageJob('job-1');
    expect(polled.status).toBe('running');
    expect(tauri.invoke).toHaveBeenCalledWith('get_generate_image_job', { jobId: 'job-1' });

    tauri.invoke.mockResolvedValueOnce({
      job_id: 'job-1',
      status: 'succeeded',
      local_path: '/projects/p1/outputs/images/luminae_studio_1.png',
      error: null,
      recovery: null,
    });
    const retried = await retryGenerateImageJob('job-1');
    expect(retried.local_path).toBe('/projects/p1/outputs/images/luminae_studio_1.png');
    expect(tauri.invoke).toHaveBeenCalledWith('retry_generate_image_job', { jobId: 'job-1' });

    tauri.invoke.mockResolvedValueOnce(undefined);
    await cancelGenerateImageJob('job-1');
    expect(tauri.invoke).toHaveBeenCalledWith('cancel_generate_image_job', { jobId: 'job-1' });
  });

  it('passes ManagedError through unmodified on invoke failure', async () => {
    const routeChanged = { code: 'route_changed', retryable: false };
    tauri.invoke.mockRejectedValueOnce(routeChanged);
    await expect(getGenerateImageJob('job-1')).rejects.toEqual(routeChanged);

    const rateLimited = { code: 'rate_limited', retryable: true };
    tauri.invoke.mockRejectedValueOnce(rateLimited);
    await expect(submitGenerateImageJob({
      public_model_id: 'studio-img-v1',
      prompt: 'test',
      aspect_ratio: '1:1',
      resolution: '1K',
      reference_images: [],
      output_scope: { type: 'project', project_id: 'p1' },
    })).rejects.toEqual(rateLimited);
  });
});
