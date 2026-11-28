import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import * as textPolishService from './textPolishService';
import { polishText } from './textPolishService';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  isTauri: () => true,
}));

beforeEach(() => {
  tauri.invoke.mockReset();
  useManagedCatalogStore.getState().setModels([]);
});

afterEach(() => {
  useManagedCatalogStore.getState().setModels([]);
});

describe('managed textPolishService', () => {
  it('removes legacy testTextApi export', () => {
    expect('testTextApi' in textPolishService).toBe(false);
  });

  it('invokes polish_text with only white-label fields and raw local image paths', async () => {
    tauri.invoke.mockResolvedValueOnce('润色后的提示词');

    const result = await polishText(
      {
        text: '一只橘猫',
        referenceImages: ['/projects/p1/uploads/cat.png', 'asset://localhost/dog.png'],
        customPrompt: '自定义模板',
        promptType: 'image',
        reasoningEffort: 'high',
      },
      'studio-polish-v1'
    );

    expect(result).toEqual({ polished: '润色后的提示词' });
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    expect(tauri.invoke).toHaveBeenCalledWith('polish_text', {
      request: expect.objectContaining({
        public_model_id: 'studio-polish-v1',
        text: '一只橘猫',
        image_paths: ['/projects/p1/uploads/cat.png', 'asset://localhost/dog.png'],
        custom_prompt: '自定义模板',
        prompt_type: 'image',
        reasoning_effort: 'high',
      }),
    });

    const sentRequest = tauri.invoke.mock.calls[0][1].request as Record<string, unknown>;
    for (const forbidden of ['api_key', 'base_url', 'model', 'reference_images']) {
      expect(sentRequest).not.toHaveProperty(forbidden);
    }
    // Never converts local paths via convert_image_to_data_url
    expect(tauri.invoke.mock.calls.some(([cmd]) => cmd === 'convert_image_to_data_url')).toBe(false);
  });

  it('rejects remote image URLs with invalid_input before calling Rust', async () => {
    await expect(polishText(
      {
        text: '一只橘猫',
        referenceImages: ['https://upstream.invalid/cat.png'],
        promptType: 'image',
      },
      'studio-polish-v1'
    )).rejects.toEqual({ code: 'invalid_input', retryable: false });
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it('passes ManagedError rejections through unmodified', async () => {
    const rateLimited = { code: 'rate_limited', retryable: true };
    tauri.invoke.mockRejectedValueOnce(rateLimited);

    await expect(polishText({ text: '猫', promptType: 'image' }, 'studio-polish-v1'))
      .rejects.toEqual(rateLimited);
  });

  it('filters unsupported reasoningEffort to null based on the selected catalog model', async () => {
    useManagedCatalogStore.getState().setModels([
      {
        public_model_id: 'model-low',
        display_name: 'Model Low',
        capability: 'text',
        sort_order: 1,
        reasoning_efforts: ['low'],
      },
      {
        public_model_id: 'model-none',
        display_name: 'Model None',
        capability: 'text',
        sort_order: 2,
        reasoning_efforts: [],
      },
    ]);
    tauri.invoke.mockResolvedValue('已润色');

    await polishText({ text: '猫', promptType: 'text', reasoningEffort: 'high' }, 'model-low');
    await polishText({ text: '猫', promptType: 'text', reasoningEffort: 'low' }, 'model-low');
    await polishText({ text: '猫', promptType: 'text', reasoningEffort: 'low' }, 'model-none');

    expect(tauri.invoke.mock.calls[0][1].request.reasoning_effort).toBeNull();
    expect(tauri.invoke.mock.calls[1][1].request.reasoning_effort).toBe('low');
    expect(tauri.invoke.mock.calls[2][1].request.reasoning_effort).toBeNull();
  });
});
