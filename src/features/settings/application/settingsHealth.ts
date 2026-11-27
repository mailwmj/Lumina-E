import { isSeedance20Model } from '@/features/canvas/application/seedanceVideoRequestPlan';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import type {
  PromptPolishConfig,
  TextApiConfig,
  VideoApiConfig,
} from '@/stores/settingsStore';

/** Persisted readiness of one provider entry; connection tests are transient and not part of it. */
export type ProviderHealth = 'ready' | 'unconfigured' | 'noModels' | 'disabled';

export type SettingsProviderKind = 'text';

export type CapabilityKey = 'imagePolish' | 'textPolish';
export type CapabilityLevel = 'ready' | 'warn' | 'missing';

export interface Capability {
  key: CapabilityKey;
  level: CapabilityLevel;
  /** Where the user should go to act on this capability. */
  target: { kind: 'services'; providerKind: SettingsProviderKind } | { kind: 'generation' };
  /** Number of usable providers or resolved polish model count. */
  providerCount: number;
  modelCount: number;
  polishModelLabel?: string;
}

export interface SettingsHealthInput {
  textApis: TextApiConfig[];
  imagePolishConfig: PromptPolishConfig;
  textPolishConfig: PromptPolishConfig;
}

function hasConnection(config: { apiKey: string; baseUrl: string }): boolean {
  return config.apiKey.trim().length > 0 && config.baseUrl.trim().length > 0;
}

export function textProviderHealth(api: TextApiConfig): ProviderHealth {
  if (!hasConnection(api)) {
    return 'unconfigured';
  }
  return api.selectedModelIds.length > 0 || api.modelId.trim() ? 'ready' : 'noModels';
}

export function videoProviderHealth(api: VideoApiConfig): ProviderHealth {
  if (!api.enabled) {
    return 'disabled';
  }
  if (!hasConnection(api)) {
    return 'unconfigured';
  }
  return api.modelId.trim() && isSeedance20Model(api.modelId) ? 'ready' : 'noModels';
}

function polishCapability(
  key: 'imagePolish' | 'textPolish',
  config: PromptPolishConfig,
  textApis: TextApiConfig[]
): Capability {
  const target = { kind: 'generation' } as const;
  const usableApis = textApis.filter((api) => textProviderHealth(api) === 'ready');
  if (usableApis.length === 0) {
    return {
      key,
      level: 'missing',
      target: { kind: 'services', providerKind: 'text' },
      providerCount: 0,
      modelCount: 0,
    };
  }

  const resolved = resolveTextModelSelection(
    usableApis,
    config.textApiId ?? undefined,
    config.textModelId ?? undefined
  );
  if (!resolved) {
    return { key, level: 'warn', target, providerCount: usableApis.length, modelCount: 0 };
  }
  return {
    key,
    level: 'ready',
    target,
    providerCount: 1,
    modelCount: 1,
    polishModelLabel: `${resolved.apiName} / ${resolved.modelId}`,
  };
}

export function deriveCapabilities(input: SettingsHealthInput): Capability[] {
  return [
    polishCapability('imagePolish', input.imagePolishConfig, input.textApis),
    polishCapability('textPolish', input.textPolishConfig, input.textApis),
  ];
}
