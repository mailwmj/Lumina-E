import type { PublicModel } from '@/commands/managed';
import { isSeedance20Model } from '@/features/canvas/application/seedanceVideoRequestPlan';
import {
  listConfiguredTextModels,
  resolveTextModelSelection,
} from '@/features/canvas/application/textModelSelection';
import type {
  PromptPolishConfig,
  VideoApiConfig,
} from '@/stores/settingsStore';

/** Persisted readiness of one provider entry; connection tests are transient and not part of it. */
export type ProviderHealth = 'ready' | 'unconfigured' | 'noModels' | 'disabled';

export type CapabilityKey = 'imagePolish' | 'textPolish';
export type CapabilityLevel = 'ready' | 'warn' | 'missing';

export interface Capability {
  key: CapabilityKey;
  level: CapabilityLevel;
  /** Where the user should go to act on this capability. */
  target: { kind: 'generation' };
  /** Number of usable providers or resolved polish model count. */
  providerCount: number;
  modelCount: number;
  polishModelLabel?: string;
}

export interface SettingsHealthInput {
  managedModels: readonly PublicModel[];
  imagePolishConfig: PromptPolishConfig;
  textPolishConfig: PromptPolishConfig;
}

function hasConnection(config: { apiKey: string; baseUrl: string }): boolean {
  return config.apiKey.trim().length > 0 && config.baseUrl.trim().length > 0;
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
  managedModels: readonly PublicModel[]
): Capability {
  const target = { kind: 'generation' } as const;
  const availableModels = listConfiguredTextModels(managedModels);
  if (availableModels.length === 0) {
    return {
      key,
      level: 'missing',
      target,
      providerCount: 0,
      modelCount: 0,
    };
  }

  const resolved = resolveTextModelSelection(managedModels, config.publicModelId);
  if (!resolved) {
    return { key, level: 'warn', target, providerCount: 0, modelCount: availableModels.length };
  }
  return {
    key,
    level: 'ready',
    target,
    providerCount: 1,
    modelCount: 1,
    polishModelLabel: resolved.displayName,
  };
}

export function deriveCapabilities(input: SettingsHealthInput): Capability[] {
  return [
    polishCapability('imagePolish', input.imagePolishConfig, input.managedModels),
    polishCapability('textPolish', input.textPolishConfig, input.managedModels),
  ];
}
