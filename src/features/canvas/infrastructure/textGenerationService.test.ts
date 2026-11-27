import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createGenerateTextRequest,
  generateText,
  normalizeTextImagePaths,
} from './textGenerationService';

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

describe('text generation service', () => {
  it('builds a white-label generate_text request without credentials or prompt-polish fields', () => {
    const request = createGenerateTextRequest({
      publicModelId: 'studio-text-v1',
      text: '原始用户文本',
      imagePaths: ['/projects/p1/uploads/ref.png', 'asset://localhost/ref2.png'],
      reasoningEffort: 'high',
    });

    expect(request).toEqual({
      public_model_id: 'studio-text-v1',
      text: '原始用户文本',
      image_paths: ['/projects/p1/uploads/ref.png', 'asset://localhost/ref2.png'],
      reasoning_effort: 'high',
    });
    for (const forbidden of ['api_key', 'base_url', 'model', 'reference_images', 'custom_prompt', 'prompt_type']) {
      expect(request).not.toHaveProperty(forbidden);
    }
  });

  it('passes local paths directly to generate_text without converting them to data URLs', async () => {
    tauri.invoke.mockResolvedValueOnce('生成结果');

    const output = await generateText({
      publicModelId: 'studio-text-v1',
      text: '总结这两张图',
      imagePaths: ['/projects/p1/uploads/a.png', 'file:///projects/p1/uploads/b.png'],
      reasoningEffort: 'low',
    });

    expect(output).toBe('生成结果');
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    expect(tauri.invoke).toHaveBeenCalledWith('generate_text', {
      request: {
        public_model_id: 'studio-text-v1',
        text: '总结这两张图',
        image_paths: ['/projects/p1/uploads/a.png', 'file:///projects/p1/uploads/b.png'],
        reasoning_effort: 'low',
      },
    });
    expect(tauri.invoke.mock.calls.some(([cmd]) => cmd === 'convert_image_to_data_url')).toBe(false);
  });

  it('accepts local paths, asset/file URLs, and data URLs while rejecting remote URLs', async () => {
    await expect(normalizeTextImagePaths([
      '/tmp/ok.png',
      'asset://localhost/ok.png',
      'file:///tmp/ok.png',
      'file://localhost/tmp/ok.png',
      'data:image/png;base64,AAAA',
    ])).resolves.toEqual([
      '/tmp/ok.png',
      'asset://localhost/ok.png',
      'file:///tmp/ok.png',
      'file://localhost/tmp/ok.png',
      'data:image/png;base64,AAAA',
    ]);

    await expect(normalizeTextImagePaths(['https://upstream.invalid/remote.png']))
      .rejects.toEqual({ code: 'invalid_input', retryable: false });
    await expect(normalizeTextImagePaths(['file://upstream.invalid/share/remote.png']))
      .rejects.toEqual({ code: 'invalid_input', retryable: false });
  });
});
