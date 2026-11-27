import { describe, expect, it } from 'vitest';

import type { PublicModel } from '@/commands/managed';
import {
  listConfiguredTextModels,
  resolveTextModelSelection,
} from './textModelSelection';

function textModel(overrides: Partial<PublicModel> = {}): PublicModel {
  return {
    public_model_id: 'studio-text-a',
    display_name: 'Studio Text A',
    capability: 'text',
    sort_order: 1,
    supports_vision: true,
    supports_tools: true,
    reasoning_efforts: ['low', 'high'],
    ...overrides,
  };
}

function imageModel(overrides: Partial<PublicModel> = {}): PublicModel {
  return {
    public_model_id: 'studio-image-a',
    display_name: 'Studio Image A',
    capability: 'image',
    sort_order: 1,
    supports_edit: true,
    ...overrides,
  };
}

describe('text model selection', () => {
  it('lists only managed text models and deduplicates by public_model_id', () => {
    expect(listConfiguredTextModels([
      imageModel(),
      textModel(),
      textModel({ public_model_id: 'studio-text-a', display_name: 'Duplicate' }),
      textModel({
        public_model_id: 'studio-text-b',
        display_name: 'Studio Text B',
        supports_vision: false,
        supports_tools: false,
        reasoning_efforts: ['medium', 'invalid-level'],
      }),
    ])).toEqual([
      {
        publicModelId: 'studio-text-a',
        displayName: 'Studio Text A',
        supportsVision: true,
        supportsTools: true,
        reasoningEfforts: ['low', 'high'],
      },
      {
        publicModelId: 'studio-text-b',
        displayName: 'Studio Text B',
        supportsVision: false,
        supportsTools: false,
        reasoningEfforts: ['medium'],
      },
    ]);
  });

  it('resolves an explicit public_model_id from the catalog', () => {
    const resolved = resolveTextModelSelection(
      [textModel(), textModel({ public_model_id: 'studio-text-b', display_name: 'Studio Text B' })],
      'studio-text-b'
    );
    expect(resolved?.publicModelId).toBe('studio-text-b');
    expect(resolved?.displayName).toBe('Studio Text B');
  });

  it('falls back to the first catalog text model when no explicit selection is provided', () => {
    const resolved = resolveTextModelSelection([
      imageModel(),
      textModel({ public_model_id: 'studio-text-first', display_name: 'First Text' }),
      textModel({ public_model_id: 'studio-text-second', display_name: 'Second Text' }),
    ]);
    expect(resolved?.publicModelId).toBe('studio-text-first');
  });

  it('does not silently replace an explicit model that was removed from the catalog', () => {
    expect(resolveTextModelSelection([textModel()], 'removed-public-model')).toBeNull();
  });
});
