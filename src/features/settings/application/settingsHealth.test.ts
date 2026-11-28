import { describe, expect, it } from 'vitest';

import type { PublicModel } from '@/commands/managed';
import {
  DEFAULT_IMAGE_POLISH_PROMPT,
  DEFAULT_TEXT_POLISH_PROMPT,
  createPromptPolishConfig,
  type VideoApiConfig,
} from '@/stores/settingsStore';

import {
  deriveCapabilities,
  videoProviderHealth,
  type SettingsHealthInput,
} from './settingsHealth';

function textModel(overrides: Partial<PublicModel> = {}): PublicModel {
  return {
    public_model_id: 'studio-text-1',
    display_name: 'Studio Text 1',
    capability: 'text',
    sort_order: 1,
    supports_vision: true,
    supports_tools: true,
    ...overrides,
  };
}

function emptySettings(overrides: Partial<SettingsHealthInput> = {}): SettingsHealthInput {
  return {
    managedModels: [],
    imagePolishConfig: createPromptPolishConfig(DEFAULT_IMAGE_POLISH_PROMPT),
    textPolishConfig: createPromptPolishConfig(DEFAULT_TEXT_POLISH_PROMPT),
    ...overrides,
  };
}

function capability(input: SettingsHealthInput, key: string) {
  return deriveCapabilities(input).find((item) => item.key === key)!;
}

describe('settingsHealth', () => {
  it('reports polish capabilities as missing and routed to generation when no managed text models exist', () => {
    expect(deriveCapabilities(emptySettings())).toEqual([
      expect.objectContaining({ key: 'imagePolish', level: 'missing', target: { kind: 'generation' } }),
      expect.objectContaining({ key: 'textPolish', level: 'missing', target: { kind: 'generation' } }),
    ]);
  });

  it('only counts enabled supported video providers with a connection as ready', () => {
    const baseConfig: VideoApiConfig = {
      id: 'custom-video-1',
      name: 'Video 2.0',
      apiKey: '',
      baseUrl: '',
      modelId: 'video-2-0-standard',
      enabled: true,
      protocol: 'video-managed',
    };
    const configured = { ...baseConfig, baseUrl: 'https://video-gateway.example/v1', apiKey: 'test-key-SENTINEL-vid' };
    expect(videoProviderHealth(configured)).toBe('ready');
    expect(videoProviderHealth({ ...configured, enabled: false })).toBe('disabled');
    expect(videoProviderHealth({ ...configured, apiKey: '' })).toBe('unconfigured');
    expect(videoProviderHealth({ ...baseConfig, apiKey: 'test-key-SENTINEL-vid' })).toBe('unconfigured');
    expect(videoProviderHealth({ ...configured, modelId: 'other-model' })).toBe('noModels');
  });

  it('resolves polish to the first managed text model display name when no explicit model is chosen', () => {
    const settings = emptySettings({ managedModels: [textModel()] });

    expect(capability(settings, 'textPolish')).toMatchObject({
      level: 'ready',
      target: { kind: 'generation' },
      polishModelLabel: 'Studio Text 1',
    });
  });

  it('warns when the explicitly chosen polish model is no longer in the managed catalog', () => {
    const settings = emptySettings({
      managedModels: [textModel()],
      imagePolishConfig: {
        ...createPromptPolishConfig(DEFAULT_IMAGE_POLISH_PROMPT),
        publicModelId: 'removed-model',
      },
    });

    expect(capability(settings, 'imagePolish')).toMatchObject({
      level: 'warn',
      target: { kind: 'generation' },
    });
  });
});
