import { describe, expect, it } from 'vitest';

import {
  DEFAULT_IMAGE_POLISH_PROMPT,
  DEFAULT_TEXT_POLISH_PROMPT,
  PRESET_VIDEO_APIS,
  createPromptPolishConfig,
  type TextApiConfig,
} from '@/stores/settingsStore';

import {
  deriveCapabilities,
  textProviderHealth,
  videoProviderHealth,
  type SettingsHealthInput,
} from './settingsHealth';

function textApi(overrides: Partial<TextApiConfig> = {}): TextApiConfig {
  return {
    id: 'relay',
    name: 'Relay',
    apiKey: 'test-key-SENTINEL-text-1',
    baseUrl: 'https://upstream.invalid/v1',
    modelId: '',
    modelCatalog: null,
    selectedModelIds: ['upstream-model-a'],
    enabled: false,
    ...overrides,
  };
}

function emptySettings(overrides: Partial<SettingsHealthInput> = {}): SettingsHealthInput {
  return {
    textApis: [],
    imagePolishConfig: createPromptPolishConfig(DEFAULT_IMAGE_POLISH_PROMPT),
    textPolishConfig: createPromptPolishConfig(DEFAULT_TEXT_POLISH_PROMPT),
    ...overrides,
  };
}

function capability(input: SettingsHealthInput, key: string) {
  return deriveCapabilities(input).find((item) => item.key === key)!;
}

describe('settingsHealth', () => {
  it('reports only polish capabilities (omitting managed image and hidden video entries)', () => {
    expect(deriveCapabilities(emptySettings()).map((item) => [item.key, item.level])).toEqual([
      ['imagePolish', 'missing'],
      ['textPolish', 'missing'],
    ]);
  });

  it('only counts enabled Seedance 2.0 video providers with a connection as ready', () => {
    const [preset] = PRESET_VIDEO_APIS;
    expect(videoProviderHealth({ ...preset, apiKey: 'test-key-SENTINEL-vid' })).toBe('ready');
    expect(videoProviderHealth({ ...preset, apiKey: 'test-key-SENTINEL-vid', enabled: false })).toBe('disabled');
    expect(videoProviderHealth({ ...preset, apiKey: '' })).toBe('unconfigured');
    expect(videoProviderHealth({ ...preset, apiKey: 'test-key-SENTINEL-vid', modelId: 'other-model' })).toBe('noModels');
  });

  it('does not count a text provider without a key as usable for polish', () => {
    const settings = emptySettings({ textApis: [textApi({ apiKey: '' })] });

    expect(textProviderHealth(settings.textApis[0])).toBe('unconfigured');
    expect(capability(settings, 'imagePolish')).toMatchObject({
      level: 'missing',
      target: { kind: 'services', providerKind: 'text' },
    });
  });

  it('resolves polish to the fallback text model when no explicit model is chosen', () => {
    const settings = emptySettings({ textApis: [textApi()] });

    expect(capability(settings, 'textPolish')).toMatchObject({
      level: 'ready',
      polishModelLabel: 'Relay / upstream-model-a',
    });
  });

  it('warns when the explicitly chosen polish model is no longer selected on its provider', () => {
    const settings = emptySettings({
      textApis: [textApi()],
      imagePolishConfig: {
        ...createPromptPolishConfig(DEFAULT_IMAGE_POLISH_PROMPT),
        textApiId: 'relay',
        textModelId: 'removed-model',
      },
    });

    expect(capability(settings, 'imagePolish')).toMatchObject({
      level: 'warn',
      target: { kind: 'generation' },
    });
  });
});
