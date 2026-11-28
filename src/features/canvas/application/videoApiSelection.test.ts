import { describe, expect, it } from 'vitest';

import type { VideoApiConfig } from '@/stores/settingsStore';

import { resolveVideoApiConfig } from './videoApiSelection';

const videoApis: VideoApiConfig[] = [
  {
    id: 'video-origin',
    name: 'Video Gateway A',
    apiKey: 'origin-token',
    baseUrl: 'https://video-a.example/v1',
    modelId: 'video-2-0-standard',
    enabled: true,
    protocol: 'video-managed',
  },
  {
    id: 'video-alt',
    name: 'Video Gateway B',
    apiKey: 'alt-token',
    baseUrl: 'https://video-b.example/v1',
    modelId: 'video-2-0-standard',
    enabled: true,
    protocol: 'video-managed',
  },
];

describe('video API configuration selection', () => {
  it('uses the persisted configuration ID when multiple endpoints expose the same model', () => {
    expect(resolveVideoApiConfig(
      videoApis,
      'video-alt',
      'video-2-0-standard'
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
      'video-2-0-standard'
    )?.id).toBe('video-origin');
  });

  it('does not silently reroute a node whose selected configuration was removed', () => {
    expect(resolveVideoApiConfig(
      videoApis,
      'removed-config',
      'video-2-0-standard'
    )).toBeUndefined();
  });
});
