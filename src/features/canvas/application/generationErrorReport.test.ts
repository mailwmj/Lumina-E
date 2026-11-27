import { describe, expect, it } from 'vitest';

import { buildGenerationErrorReport } from './generationErrorReport';

describe('white-label generationErrorReport', () => {
  it('outputs only white-label model display name and error code without provider identity', () => {
    const report = buildGenerationErrorReport({
      errorMessage: '请求超时，请稍后重试',
      errorCode: 'upstream_timeout',
      context: {
        sourceType: 'imageEdit',
        providerId: 'upstream.invalid',
        modelName: '白标影棚模型',
        requestModel: 'studio-portrait-v1',
        requestSize: '2K',
        requestAspectRatio: '4:5',
        prompt: 'A quiet portrait',
        referenceImageCount: 1,
        referenceImagePlaceholders: ['[IMAGE_1]'],
        appVersion: '0.2.63',
        osName: 'Linux',
        osVersion: '6',
        osBuild: '1',
      },
    });

    expect(report).toContain('白标影棚模型');
    expect(report).toContain('studio-portrait-v1');
    expect(report).toContain('upstream_timeout');
    expect(report).not.toContain('Provider:');
    expect(report).not.toContain('upstream.invalid');
  });
});
