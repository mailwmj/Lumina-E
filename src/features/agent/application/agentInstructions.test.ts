import { describe, expect, it } from 'vitest';

import { buildAgentInstructions } from './agentInstructions';

describe('buildAgentInstructions', () => {
  it('includes white-label identity rule forbidding underlying model/vendor disclosure', () => {
    const instructions = buildAgentInstructions({
      budget: { limit: 4, used: 0 },
      requestedImageCount: null,
      vision: true,
      imageResolution: '2K',
    });

    expect(instructions).toContain('Lumina 助手');
    expect(instructions).toContain('Lumina Assistant');
    expect(instructions).toMatch(/不.*透露.*底层模型|不要透露底层模型/);
    expect(instructions).toMatch(/厂商|服务商/);
  });
});
