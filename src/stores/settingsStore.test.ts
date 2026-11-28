// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_EXTERNAL_AGENT_URL,
  DEFAULT_TEXT_POLISH_PROMPT,
  PRESET_VIDEO_APIS,
  createPromptPolishConfig,
  migrateSettingsState,
  normalizePromptPolishConfig,
  normalizeExternalAgentConnectionConfig,
  useSettingsStore,
} from './settingsStore';

describe('prompt polishing settings', () => {
  it('ships only Seedance 2.0 series video API presets with empty default base URLs', () => {
    expect(PRESET_VIDEO_APIS).not.toHaveLength(0);
    expect(PRESET_VIDEO_APIS.every((api) => api.modelId.includes('seedance-2-0'))).toBe(true);
    expect(PRESET_VIDEO_APIS.every((api) => api.baseUrl === '')).toBe(true);
  });

  it('creates an independent empty selection for a new profile', () => {
    expect(createPromptPolishConfig('template')).toEqual({
      publicModelId: null,
      reasoningEffort: null,
      prompt: 'template',
    });
  });

  it('keeps an explicit publicModelId reference without credentials', () => {
    expect(normalizePromptPolishConfig({
      publicModelId: 'studio-polish-v1',
      reasoningEffort: 'high',
      prompt: 'Keep the meaning.',
    }, DEFAULT_TEXT_POLISH_PROMPT)).toEqual({
      publicModelId: 'studio-polish-v1',
      reasoningEffort: 'high',
      prompt: 'Keep the meaning.',
    });
  });

  it('uses safe defaults for malformed or legacy BYOK persisted values', () => {
    expect(normalizePromptPolishConfig({
      textApiId: 'legacy-provider',
      textModelId: 'upstream-model-a',
      publicModelId: '  ',
      reasoningEffort: 'unsupported',
    }, 'fallback template')).toEqual({
      publicModelId: null,
      reasoningEffort: null,
      prompt: 'fallback template',
    });
  });

  it('drops legacy textApis, activeTextApiId, and BYOK text selections while preserving templates during migration', () => {
    const sentinelKey = 'test-key-SENTINEL-text-migrate';
    const migrated = migrateSettingsState({
      textApis: [{
        id: 'legacy-provider',
        name: 'Legacy Provider',
        apiKey: sentinelKey,
        baseUrl: 'https://upstream.invalid/v1',
        modelId: 'upstream-model-a',
        selectedModelIds: ['upstream-model-a'],
        enabled: true,
      }],
      activeTextApiId: 'legacy-provider',
      textPolishReasoningEffort: 'high',
      imagePolishPrompt: 'legacy image template',
      lastTextGenerationModelSelection: { apiId: 'legacy-provider', modelId: 'upstream-model-a' },
    }, 33) as Record<string, unknown>;

    expect(migrated).not.toHaveProperty('textApis');
    expect(migrated).not.toHaveProperty('activeTextApiId');
    expect(migrated.imagePolishConfig).toEqual({
      publicModelId: null,
      reasoningEffort: 'high',
      prompt: 'legacy image template',
    });
    expect(migrated.textPolishConfig).toMatchObject({
      publicModelId: null,
      reasoningEffort: 'high',
      prompt: DEFAULT_TEXT_POLISH_PROMPT,
    });
    expect(migrated.lastTextGenerationModelSelection).toBeNull();

    const serialized = JSON.stringify(migrated);
    expect(serialized).not.toContain(sentinelKey);
    expect(serialized).not.toContain('upstream.invalid');
    expect(serialized).not.toContain('upstream-model-a');
  });

  it('drops legacy image API configs, keys, and legacy image selections during migration', () => {
    const sentinelKey1 = 'test-key-SENTINEL-img-1';
    const sentinelKey2 = 'test-key-SENTINEL-img-2';
    const migrated = migrateSettingsState({
      openAiImageApi: {
        apiKey: sentinelKey1,
        baseUrl: 'https://upstream.invalid/v1',
        modelCatalog: { models: [{ id: 'upstream-model-a' }], refreshedAt: 1 },
        selectedModelIds: ['upstream-model-a'],
      },
      legacySecondImageApi: {
        apiKey: sentinelKey2,
        baseUrl: 'https://upstream.invalid/v1',
      },
      customImageApis: [{
        id: 'custom-openai:legacy',
        name: 'Legacy Gateway',
        protocol: 'openai-images',
        apiKey: sentinelKey2,
        baseUrl: 'https://upstream.invalid/v1',
        modelCatalog: { models: [{ id: 'custom-openai:legacy/upstream-model-a' }], refreshedAt: 1 },
        selectedModelIds: ['custom-openai:legacy/upstream-model-a'],
      }],
      lastImageModelSelection: {
        providerId: 'custom-openai:legacy',
        modelId: 'custom-openai:legacy/upstream-model-a',
      },
    }, 32) as Record<string, unknown>;

    expect(migrated).not.toHaveProperty('openAiImageApi');
    expect(migrated).not.toHaveProperty('legacySecondImageApi');
    expect(migrated).not.toHaveProperty('customImageApis');
    expect(migrated.lastImageModelSelection).toBeNull();
    const serialized = JSON.stringify(migrated);
    expect(serialized).not.toContain(sentinelKey1);
    expect(serialized).not.toContain(sentinelKey2);
    expect(serialized).not.toContain('upstream.invalid');
  });

  it('retains managed lastImageModelSelection and lastTextGenerationModelSelection across setter and migration', () => {
    useSettingsStore.getState().setLastImageModelSelection({
      providerId: 'managed',
      modelId: 'studio-image-v1',
    });
    useSettingsStore.getState().setLastTextGenerationModelSelection('studio-text-v1');
    expect(useSettingsStore.getState().lastImageModelSelection).toEqual({
      providerId: 'managed',
      modelId: 'studio-image-v1',
    });
    expect(useSettingsStore.getState().lastTextGenerationModelSelection).toBe('studio-text-v1');

    const migrated = migrateSettingsState({
      lastImageModelSelection: { providerId: 'managed', modelId: 'studio-image-v1' },
      lastTextGenerationModelSelection: 'studio-text-v1',
    }, 34) as { lastImageModelSelection: unknown; lastTextGenerationModelSelection: unknown };
    expect(migrated.lastImageModelSelection).toEqual({
      providerId: 'managed',
      modelId: 'studio-image-v1',
    });
    expect(migrated.lastTextGenerationModelSelection).toBe('studio-text-v1');
  });

  it('migrates old settings-storage with textApis[].apiKey and writes apiKey/baseUrl only under videoApis', async () => {
    function collectCredentialPaths(value: unknown, prefix = ''): string[] {
      if (!value || typeof value !== 'object') return [];
      if (Array.isArray(value)) {
        return value.flatMap((item, index) => collectCredentialPaths(item, `${prefix}[${index}]`));
      }
      return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
        const nextPath = prefix ? `${prefix}.${key}` : key;
        const own = key === 'apiKey' || key === 'baseUrl' ? [nextPath] : [];
        return [...own, ...collectCredentialPaths(child, nextPath)];
      });
    }

    window.localStorage.setItem('settings-storage', JSON.stringify({
      version: 33,
      state: {
        textApis: [{
          id: 'legacy-text',
          name: 'Legacy Text',
          apiKey: 'test-key-SENTINEL-text-storage',
          baseUrl: 'https://upstream.invalid/v1',
          modelId: 'upstream-model-a',
          modelCatalog: null,
          selectedModelIds: ['upstream-model-a'],
          enabled: true,
        }],
        activeTextApiId: 'legacy-text',
        openAiImageApi: {
          apiKey: 'test-key-SENTINEL-storage',
          baseUrl: 'https://upstream.invalid/v1',
          modelCatalog: null,
          selectedModelIds: [],
        },
        customImageApis: [{
          id: 'custom-openai:old',
          name: 'Old',
          protocol: 'openai-images',
          apiKey: 'test-key-SENTINEL-custom',
          baseUrl: 'https://upstream.invalid/v1',
          modelCatalog: null,
          selectedModelIds: [],
        }],
      },
    }));
    await useSettingsStore.persist.rehydrate();
    useSettingsStore.getState().setLastImageModelSelection({
      providerId: 'managed',
      modelId: 'studio-image-v1',
    });

    const rawStored = window.localStorage.getItem('settings-storage');
    expect(rawStored).toBeTruthy();
    expect(rawStored).not.toContain('test-key-SENTINEL-text-storage');
    expect(rawStored).not.toContain('test-key-SENTINEL-storage');
    expect(rawStored).not.toContain('test-key-SENTINEL-custom');
    expect(rawStored).not.toContain('upstream.invalid');
    expect(rawStored).not.toContain('upstream-model-a');

    const stored = JSON.parse(rawStored!) as { version: number; state: Record<string, unknown> };
    expect(stored.version).toBe(34);
    expect(stored.state).not.toHaveProperty('textApis');
    expect(stored.state).not.toHaveProperty('activeTextApiId');
    expect(stored.state).not.toHaveProperty('openAiImageApi');
    expect(stored.state).not.toHaveProperty('customImageApis');

    const paths = collectCredentialPaths(stored.state);
    expect(paths).toEqual([
      'videoApis[0].apiKey',
      'videoApis[0].baseUrl',
      'videoApis[1].apiKey',
      'videoApis[1].baseUrl',
    ]);
  });

  it('keeps only valid persisted image-generation defaults', () => {
    const migrated = migrateSettingsState({
      lastImageGenerationOptions: {
        size: '4K',
        requestAspectRatio: '3:4',
        outputCount: 2,
        extraParams: {
          thinking_level: 'high',
          enable_search: true,
          invalid: { nested: true },
        },
        storyboardGridRows: 3,
        storyboardGridCols: 4,
        storyboardRatioControlMode: 'overall',
      },
    }, 26) as {
      lastImageGenerationOptions: unknown;
    };

    expect(migrated.lastImageGenerationOptions).toEqual({
      size: '4K',
      requestAspectRatio: '3:4',
      outputCount: 2,
      extraParams: {
        thinking_level: 'high',
        enable_search: true,
      },
      storyboardGridRows: 3,
      storyboardGridCols: 4,
      storyboardRatioControlMode: 'overall',
    });
  });

  it('persists only the batch AI model and resolution selection', () => {
    const migrated = migrateSettingsState({
      lastBatchAiFillSelection: {
        modelId: '  provider/edit-model  ',
        resolution: '  2K  ',
        prompt: 'must not be persisted',
      },
    }, 29) as {
      lastBatchAiFillSelection: unknown;
    };

    expect(migrated.lastBatchAiFillSelection).toEqual({
      modelId: 'provider/edit-model',
      resolution: '2K',
    });
  });

  it('normalizes persisted video APIs to the video protocol with trimmed fields', () => {
    const migrated = migrateSettingsState({
      videoApis: [{
        id: ' custom-video-gateway ',
        name: ' Video Gateway A ',
        apiKey: ' gateway-token ',
        baseUrl: ' https://video-gateway.example/v1 ',
        modelId: ' doubao-seedance-2-0-260128 ',
        enabled: true,
      }],
    }, 30) as {
      videoApis: Array<{
        id: string;
        apiKey: string;
        baseUrl: string;
        modelId: string;
        protocol?: string;
      }>;
    };

    expect(migrated.videoApis.find((api) => api.id === 'custom-video-gateway')).toMatchObject({
      apiKey: 'gateway-token',
      baseUrl: 'https://video-gateway.example/v1',
      modelId: 'doubao-seedance-2-0-260128',
      protocol: 'volcengine-seedance',
    });
  });

  it('keeps an edited preset instead of adding a second configuration with its original model', () => {
    const editedPreset = {
      ...PRESET_VIDEO_APIS[0],
      modelId: 'doubao-seedance-2-0-260201',
    };
    const migrated = migrateSettingsState({
      videoApis: [editedPreset, PRESET_VIDEO_APIS[1]],
    }, 31) as {
      videoApis: Array<{ id: string; modelId: string }>;
    };

    expect(migrated.videoApis).toHaveLength(PRESET_VIDEO_APIS.length);
    expect(migrated.videoApis.find((api) => api.id === editedPreset.id)).toMatchObject({
      modelId: 'doubao-seedance-2-0-260201',
    });
  });
});

describe('external Agent connection settings', () => {
  it('keeps an authenticated loopback endpoint', () => {
    expect(normalizeExternalAgentConnectionConfig({
      enabled: true,
      url: 'http://127.0.0.1:19000/',
      token: '  local-token  ',
    })).toEqual({
      enabled: true,
      url: 'http://127.0.0.1:19000',
      token: 'local-token',
    });
  });

  it('does not persist a remote bridge endpoint', () => {
    expect(normalizeExternalAgentConnectionConfig({
      enabled: true,
      url: 'https://agent.example.com',
      token: 'local-token',
    })).toEqual({
      enabled: false,
      url: DEFAULT_EXTERNAL_AGENT_URL,
      token: 'local-token',
    });
  });

  it('rejects loopback URLs with path, query, or fragment routing', () => {
    expect(normalizeExternalAgentConnectionConfig({
      enabled: true,
      url: 'http://127.0.0.1:19000/proxy?token=unsafe#bridge',
      token: 'local-token',
    })).toEqual({
      enabled: false,
      url: DEFAULT_EXTERNAL_AGENT_URL,
      token: 'local-token',
    });
  });
});
