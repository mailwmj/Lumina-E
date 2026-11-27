import { afterEach, describe, expect, it } from 'vitest';

import type { PublicModel } from '@/commands/managed';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { MANAGED_PROVIDER_ID } from '@/features/managed/managedModelMapping';
import {
  buildImageModelAspectRatioOptions,
  listConfiguredImageModels,
  resolveConfiguredImageModel,
  resolveImageModelAspectRatio,
  resolveImageModelResolution,
} from './availableModels';

const studioAlpha: PublicModel = {
  public_model_id: 'studio-alpha',
  display_name: '影棚 Alpha',
  capability: 'image',
  sort_order: 1,
  supports_edit: true,
  max_reference_images: 4,
  options: {
    aspect_ratios: ['1:1', '16:9'],
    resolutions: ['1K', '2K', '4K'],
    default_aspect_ratio: '16:9',
    default_resolution: '2K',
  },
};

const studioSquare: PublicModel = {
  public_model_id: 'studio-square',
  display_name: '影棚正方',
  capability: 'image',
  sort_order: 2,
  supports_edit: false,
  options: {
    aspect_ratios: ['1:1'],
    resolutions: ['1K'],
    default_aspect_ratio: '1:1',
    default_resolution: '1K',
  },
};

const studioText: PublicModel = {
  public_model_id: 'studio-text',
  display_name: '文本助手',
  capability: 'text',
  sort_order: 3,
};

describe('available image models (managed catalog only)', () => {
  afterEach(() => {
    useManagedCatalogStore.getState().clear();
  });

  it('lists only capability="image" models from managedCatalogStore', () => {
    useManagedCatalogStore.getState().setModels([studioAlpha, studioText, studioSquare]);

    const models = listConfiguredImageModels({});
    expect(models.map((m) => m.id)).toEqual(['studio-alpha', 'studio-square']);
    expect(models.every((m) => m.providerId === MANAGED_PROVIDER_ID)).toBe(true);
  });

  it('returns empty list and null resolution when managed catalog has no image models', () => {
    useManagedCatalogStore.getState().setModels([studioText]);

    expect(listConfiguredImageModels({})).toEqual([]);
    expect(resolveConfiguredImageModel({}, 'studio-alpha')).toBeNull();
  });

  it('resolves requested model, then lastImageModelSelection, then first managed image model', () => {
    useManagedCatalogStore.getState().setModels([studioAlpha, studioSquare]);

    expect(resolveConfiguredImageModel({}, 'studio-square')?.id).toBe('studio-square');
    expect(
      resolveConfiguredImageModel(
        { lastImageModelSelection: { providerId: MANAGED_PROVIDER_ID, modelId: 'studio-square' } },
        'removed-model'
      )?.id
    ).toBe('studio-square');
    expect(resolveConfiguredImageModel({}, 'removed-model')?.id).toBe('studio-alpha');
  });

  it('offers only 1:1 without auto when a model supports a single aspect ratio and falls back to model defaults', () => {
    useManagedCatalogStore.getState().setModels([studioAlpha, studioSquare]);
    const [alpha, square] = listConfiguredImageModels({});

    expect(buildImageModelAspectRatioOptions(square, '自动')).toEqual([
      { value: '1:1', label: '1:1' },
    ]);
    expect(buildImageModelAspectRatioOptions(alpha, '自动').map((o) => o.value)).toEqual([
      'auto',
      '1:1',
      '16:9',
    ]);

    expect(resolveImageModelAspectRatio(square, '16:9', '自动').value).toBe('1:1');
    expect(resolveImageModelAspectRatio(square, 'auto', '自动').value).toBe('1:1');
    expect(resolveImageModelAspectRatio(alpha, '21:9', '自动').value).toBe('16:9');
    expect(resolveImageModelAspectRatio(alpha, 'auto', '自动').value).toBe('auto');

    expect(resolveImageModelResolution(square, '4K').value).toBe('1K');
    expect(resolveImageModelResolution(alpha, '8K').value).toBe('2K');
    expect(resolveImageModelResolution(alpha, '4K').value).toBe('4K');
  });
});
