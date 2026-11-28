import { describe, expect, it } from 'vitest';

import type { VideoApiConfig } from '@/stores/settingsStore';

import { resolveVideoApiConfig } from './videoApiSelection';

const videoApis: VideoApiConfig[] = [
  {
    id: 'video-origin',
    name: 'Video Gateway A',
    apiKey: 'origin-token',
    baseUrl: 'https://video-a.example/v1',
    modelId: 'doubao-seedance-2-0-260128',
    enabled: true,
    protocol: 'volcengine-seedance',
  },
  {
    id: 'video-alt',
    name: 'Video Gateway B',
    apiKey: 'alt-token',
    baseUrl: 'https://video-b.example/v1',
    modelId: 'doubao-seedance-2-0-260128',
    enabled: true,
    protocol: 'volcengine-seedance',
  },
];

describe('video API configuration selection', () => {
  it('uses the persisted configuration ID when multiple endpoints expose the same model', () => {
    expect(resolveVideoApiConfig(
      videoApis,
      'video-alt',
      'doubao-seedance-2-0-260128'
    )).toMatchObject({
      id: 'video-alt',
      apiKey: 'alt-token',
      baseUrl: 'https://video-b.example/v1',
    });
  });

  it('maps a legacy node without configuration ID by its persisted model', () => {
    expect(resolveVideoApiConfig(
      videoApis,
      undefined,
      'doubao-seedance-2-0-260128'
    )?.id).toBe('video-origin');
  });

  it('does not silently reroute a node whose selected configuration was removed', () => {
    expect(resolveVideoApiConfig(
      videoApis,
      'removed-config',
      'doubao-seedance-2-0-260128'
    )).toBeUndefined();
  });
});
