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
  it('ships no local video APIs for centrally managed video generation', () => {
    expect(PRESET_VIDEO_APIS).toEqual([]);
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

  it('migrates old settings-storage with legacy text/image/video presets and writes zero credential or vendor fields', async () => {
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
        videoApis: [{
          id: 'volc-seedance-2-0',
          name: 'Seedance 2.0',
          apiKey: '',
          baseUrl: '',
          modelId: 'doubao-seedance-2-0-260128',
          enabled: true,
          protocol: 'volcengine-seedance',
        }, {
          id: 'volc-seedance-2-0-fast',
          name: 'Seedance 2.0 Fast',
          apiKey: '',
          baseUrl: '',
          modelId: 'doubao-seedance-2-0-fast-260128',
          enabled: false,
          protocol: 'volcengine-seedance',
        }],
        activeVideoApiId: 'volc-seedance-2-0',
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
    expect(rawStored!.toLowerCase()).not.toContain('seedance');
    expect(rawStored!.toLowerCase()).not.toContain('doubao');
    expect(rawStored!.toLowerCase()).not.toContain('volcengine');

    const stored = JSON.parse(rawStored!) as { version: number; state: Record<string, unknown> };
    expect(stored.version).toBe(35);
    expect(stored.state).not.toHaveProperty('textApis');
    expect(stored.state).not.toHaveProperty('activeTextApiId');
    expect(stored.state).not.toHaveProperty('openAiImageApi');
    expect(stored.state).not.toHaveProperty('customImageApis');
    expect(stored.state.videoApis).toEqual([]);
    expect(stored.state.activeVideoApiId).toBeNull();

    const paths = collectCredentialPaths(stored.state);
    expect(paths).toEqual([]);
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
        modelId: ' video-2-0-standard ',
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
      modelId: 'video-2-0-standard',
      protocol: 'video-managed',
    });
  });

  it('strips legacy preset video APIs while keeping custom entries during v35 migration', () => {
    const migrated = migrateSettingsState({
      videoApis: [
        {
          id: 'volc-seedance-2-0',
          name: 'Seedance 2.0',
          apiKey: '',
          baseUrl: '',
          modelId: 'doubao-seedance-2-0-260128',
          enabled: true,
          protocol: 'volcengine-seedance',
        },
        {
          id: 'volc-seedance-2-0-fast',
          name: 'Seedance 2.0 Fast',
          apiKey: '',
          baseUrl: '',
          modelId: 'doubao-seedance-2-0-fast-260128',
          enabled: false,
          protocol: 'volcengine-seedance',
        },
        {
          id: 'custom-video-1',
          name: 'Custom Video',
          apiKey: 'token-1',
          baseUrl: 'https://video-gateway.example/v1',
          modelId: 'video-2-0-standard',
          enabled: true,
        },
      ],
      activeVideoApiId: 'volc-seedance-2-0',
    }, 34) as {
      videoApis: Array<{ id: string; modelId: string; protocol?: string }>;
      activeVideoApiId: string | null;
    };

    expect(migrated.videoApis).toHaveLength(1);
    expect(migrated.videoApis[0]).toMatchObject({
      id: 'custom-video-1',
      modelId: 'video-2-0-standard',
      protocol: 'video-managed',
    });
    expect(migrated.activeVideoApiId).toBeNull();

    const keptActive = migrateSettingsState({
      videoApis: [{
        id: 'custom-video-1',
        name: 'Custom Video',
        apiKey: 'token-1',
        baseUrl: 'https://video-gateway.example/v1',
        modelId: 'video-2-0-standard',
        enabled: true,
      }],
      activeVideoApiId: 'custom-video-1',
    }, 34) as { activeVideoApiId: string | null };
    expect(keptActive.activeVideoApiId).toBe('custom-video-1');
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
