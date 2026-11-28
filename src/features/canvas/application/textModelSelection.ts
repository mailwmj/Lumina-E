import type { PublicModel } from '@/commands/managed';
import {
  TEXT_REASONING_EFFORTS,
  type TextReasoningEffort,
} from '@/features/canvas/models/types';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';

export interface ConfiguredTextModel {
  publicModelId: string;
  displayName: string;
  supportsVision: boolean;
  supportsTools: boolean;
  reasoningEfforts: TextReasoningEffort[];
}

const VALID_REASONING_EFFORTS = new Set<string>(TEXT_REASONING_EFFORTS);

function normalizeReasoningEfforts(raw?: readonly string[] | null): TextReasoningEffort[] {
  if (!Array.isArray(raw)) {
    return [...TEXT_REASONING_EFFORTS];
  }
  const seen = new Set<TextReasoningEffort>();
  const normalized: TextReasoningEffort[] = [];
  for (const effort of raw) {
    const trimmed = typeof effort === 'string' ? effort.trim() : '';
    if (VALID_REASONING_EFFORTS.has(trimmed) && !seen.has(trimmed as TextReasoningEffort)) {
      seen.add(trimmed as TextReasoningEffort);
      normalized.push(trimmed as TextReasoningEffort);
    }
  }
  return normalized;
}

export function listConfiguredTextModels(
  managedModels?: readonly PublicModel[]
): ConfiguredTextModel[] {
  const source = managedModels ?? useManagedCatalogStore.getState().models;
  const models: ConfiguredTextModel[] = [];
  const seenIds = new Set<string>();

  for (const model of source) {
    if (model.capability !== 'text') {
      continue;
    }
    const publicModelId = model.public_model_id.trim();
    if (!publicModelId || seenIds.has(publicModelId)) {
      continue;
    }
    seenIds.add(publicModelId);
    models.push({
      publicModelId,
      displayName: model.display_name.trim() || publicModelId,
      supportsVision: model.supports_vision !== false,
      supportsTools: model.supports_tools !== false,
      reasoningEfforts: normalizeReasoningEfforts(model.reasoning_efforts),
    });
  }

  return models;
}

export function resolveTextModelSelection(
  managedModels: readonly PublicModel[],
  requestedPublicModelId?: string | null
): ConfiguredTextModel | null {
  const models = listConfiguredTextModels(managedModels);
  const requested = requestedPublicModelId?.trim() ?? '';

  if (requested) {
    return models.find((model) => model.publicModelId === requested) ?? null;
  }

  return models[0] ?? null;
}

export function resolveEffectiveReasoningEffort(
  requested: TextReasoningEffort | null | undefined,
  model: Pick<ConfiguredTextModel, 'reasoningEfforts'> | null | undefined,
): TextReasoningEffort | null {
  if (!requested) {
    return null;
  }
  if (!model) {
    return requested;
  }
  return model.reasoningEfforts.includes(requested) ? requested : null;
}
