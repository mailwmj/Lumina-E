import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import './zodConfig';

describe('zodConfig', () => {
  it('enables jitless mode so schema parsing does not invoke dynamic Function compilation under strict CSP', () => {
    expect(z.config().jitless).toBe(true);

    const OriginalFunction = globalThis.Function;
    let dynamicFunctionCalls = 0;
    globalThis.Function = new Proxy(OriginalFunction, {
      construct(target, args) {
        dynamicFunctionCalls += 1;
        return new target(...args);
      },
      apply(target, thisArg, args) {
        dynamicFunctionCalls += 1;
        return target.apply(thisArg, args);
      },
    });

    try {
      const schema = z.object({
        model: z.string(),
        count: z.number().int().positive(),
        refs: z.array(z.string()),
      });
      expect(schema.parse({ model: 'studio-image-1', count: 2, refs: ['n1'] })).toEqual({
        model: 'studio-image-1',
        count: 2,
        refs: ['n1'],
      });
      expect(dynamicFunctionCalls).toBe(0);
    } finally {
      globalThis.Function = OriginalFunction;
    }
  });
});
