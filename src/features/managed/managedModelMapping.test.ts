import { afterEach, describe, expect, it } from 'vitest';
import type { PublicModel } from '@/commands/managed';
import {
  listConfiguredImageModels,
  type ImageModelSettings,
} from '@/features/canvas/models/availableModels';
import { useManagedCatalogStore } from './managedCatalogStore';
import {
  extractModel3dOptions, MANAGED_PROVIDER_ID, mapManagedModelToImageDefinition,
  mapManagedModelToModel3dDefinition,
} from './managedModelMapping';

function createEmptySettings(): ImageModelSettings {
  return {
    lastImageModelSelection: null,
  };
}

describe('managedModelMapping and availableModels integration', () => {
  afterEach(() => {
    useManagedCatalogStore.getState().clear();
  });

  it('maps options.aspect_ratios=["1:1"] to an image definition with only 1:1 and managed providerId', () => {
    const model: PublicModel = {
      public_model_id: 'studio-square-v1',
      display_name: 'Studio Square',
      capability: 'image',
      sort_order: 1,
      supports_edit: true,
      max_reference_images: 2,
      options: {
        aspect_ratios: ['1:1'],
        resolutions: ['2K'],
        default_aspect_ratio: '1:1',
        default_resolution: '2K',
      },
    };

    const mapped = mapManagedModelToImageDefinition(model);
    expect(mapped.id).toBe('studio-square-v1');
    expect(mapped.displayName).toBe('Studio Square');
    expect(mapped.providerId).toBe(MANAGED_PROVIDER_ID);
    expect(mapped.supportsEdit).toBe(true);
    expect(mapped.maxReferenceImages).toBe(2);
    expect(mapped.aspectRatios).toEqual([{ value: '1:1', label: '1:1' }]);
    expect(mapped.defaultAspectRatio).toBe('1:1');
    expect(mapped.resolutions).toEqual([{ value: '2K', label: '2K' }]);
    expect(mapped.defaultResolution).toBe('2K');
    expect(mapped.resolveRequest({ referenceImageCount: 0 }).requestModel).toBe('studio-square-v1');
    expect(mapped.resolveRequest({ referenceImageCount: 2 }).requestModel).toBe('studio-square-v1');
  });

  it('maps supports_edit=false and omits maxReferenceImages when unset', () => {
    const model: PublicModel = {
      public_model_id: 'studio-txt2img-only',
      display_name: 'Studio Txt2Img',
      capability: 'image',
      sort_order: 2,
      supports_edit: false,
    };

    const mapped = mapManagedModelToImageDefinition(model);
    expect(mapped.supportsEdit).toBe(false);
    expect(mapped.maxReferenceImages).toBeUndefined();
  });

  it.each([undefined, false, true])('only enables transparent backgrounds with capability %s', (capability) => {
    const model: PublicModel = {
      public_model_id: 'studio-alpha-test', display_name: 'Studio Test', capability: 'image', sort_order: 1,
      options: { aspect_ratios: ['1:1'], resolutions: ['2K'], supports_transparent_background: capability },
    };
    useManagedCatalogStore.getState().setModels([model]);
    expect(listConfiguredImageModels()[0].supportsTransparentBackground).toBe(capability === true);
  });

  it('adds only the 2 image models when managed catalog has 2 image models and 1 text model', () => {
    const settings = createEmptySettings();
    const beforeCount = listConfiguredImageModels(settings).length;
    expect(beforeCount).toBe(0);

    useManagedCatalogStore.getState().setModels([
      {
        public_model_id: 'studio-img-1',
        display_name: 'Studio Image 1',
        capability: 'image',
        sort_order: 1,
        options: {
          aspect_ratios: ['1:1', '16:9'],
          resolutions: ['1K', '2K'],
          default_aspect_ratio: '16:9',
          default_resolution: '2K',
        },
      },
      {
        public_model_id: 'studio-text-1',
        display_name: 'Studio Text 1',
        capability: 'text',
        sort_order: 2,
        supports_vision: true,
        supports_tools: true,
      },
      {
        public_model_id: 'studio-img-2',
        display_name: 'Studio Image 2',
        capability: 'image',
        sort_order: 3,
        options: {
          aspect_ratios: ['1:1'],
          resolutions: ['4K'],
          default_aspect_ratio: '1:1',
          default_resolution: '4K',
        },
      },
    ]);

    const models = listConfiguredImageModels(settings);
    expect(models).toHaveLength(beforeCount + 2);
    expect(models.map((m) => m.id)).toEqual(['studio-img-1', 'studio-img-2']);
    expect(models.every((m) => m.providerId === MANAGED_PROVIDER_ID)).toBe(true);
  });

  it('passes face_count.choices and extra_params through to the 3D model definition', () => {
    // Raw control-plane JSON: the two catalog fields are optional additions.
    const raw = JSON.parse(JSON.stringify({
      public_model_id: 'relay-3d-a',
      display_name: 'Relay 3D A',
      capability: 'model3d',
      sort_order: 1,
      options: {
        inputs: ['image', 'multiview'],
        generate_types: ['textured', 'geometry'],
        face_count: {
          min: 50000, max: 2000000, default: 500000,
          choices: [2000000, 50000, 1000000, 500000, 1500000],
        },
        extra_params: ['pbr', 'seamless', 'unknown_future_param'],
        styles: [],
        tex_resolutions: ['2k', '4k'],
        tex_formats: ['png'],
        model_formats: ['glb', 'fbx'],
        max_outputs: 1,
      },
    })) as PublicModel;

    const mapped = mapManagedModelToModel3dDefinition(raw);
    expect(mapped.id).toBe('relay-3d-a');
    expect(mapped.options.face_count).toEqual({
      min: 50000, max: 2000000, default: 500000,
      choices: [50000, 500000, 1000000, 1500000, 2000000],
    });
    expect(mapped.options.extra_params).toEqual(['pbr', 'seamless']);
    // The extractor is the single mapping step the node uses for catalog options.
    expect(extractModel3dOptions(raw.options).extra_params).toEqual(['pbr', 'seamless']);
  });

  it('omits the optional 3D fields when the catalog does not send them', () => {
    const mapped = mapManagedModelToModel3dDefinition({
      public_model_id: 'relay-3d-plain',
      display_name: 'Relay 3D Plain',
      capability: 'model3d',
      sort_order: 1,
      options: {
        inputs: ['text'],
        generate_types: ['textured'],
        face_count: { min: 1000, max: 2000000, default: 500000 },
        styles: [],
        tex_resolutions: ['2k'],
        tex_formats: ['png'],
        model_formats: ['glb'],
        max_outputs: 1,
      },
    });

    expect(mapped.options.face_count).toEqual({ min: 1000, max: 2000000, default: 500000 });
    expect(mapped.options.extra_params).toBeUndefined();
  });
});
