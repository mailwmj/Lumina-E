import { describe, it, expect, vi } from 'vitest';
import { TypeValidationError } from '@ai-sdk/provider';
import { logger } from '../index';
import { serializeFields } from '../serialize';
import { globalTransport } from '../transport';

describe('serializeFields', () => {
  it('passes through primitives', () => {
    expect(serializeFields({ a: 1, b: 'x', c: true, d: null })).toEqual({
      a: 1, b: 'x', c: true, d: null,
    });
  });

  it('marks circular references', () => {
    const a: any = { x: 1 };
    a.self = a;
    const result = serializeFields({ a });
    expect((result.a as any).self).toBe('<circular>');
  });

  it('extracts Error info', () => {
    const err = new Error('boom');
    const result = serializeFields({ err });
    expect((result.err as any).__error).toBe(true);
    expect((result.err as any).message).toBe('boom');
  });

  it('truncates the result when serialized JSON exceeds size limit', () => {
    const big = 'x'.repeat(20_000);
    const result = serializeFields({ big });
    // truncateIfLarge replaces the whole object when over limit
    expect((result as any).__truncated).toBe(true);
    expect((result as any).original_bytes).toBeGreaterThan(10 * 1024);
  });

  it('handles undefined input', () => {
    expect(serializeFields(undefined)).toEqual({});
  });

  it('redacts AI SDK and agent errors to code only in both serializeFields and logger emit', () => {
    const rawValue = {
      internal_model: 'upstream-model-a',
      request_url: 'https://upstream.invalid/v1',
      api_key: 'test-key-SENTINEL-log',
    };
    const sdkError = TypeValidationError.wrap({ value: rawValue, cause: new Error('bad schema') });

    const serialized = serializeFields({ err: sdkError });
    expect(serialized).toEqual({
      err: { __error: true, code: 'upstream_error' },
    });
    const serializedJson = JSON.stringify(serialized);
    for (const sentinel of ['upstream-model-a', 'upstream.invalid', 'test-key-SENTINEL-log']) {
      expect(serializedJson).not.toContain(sentinel);
    }

    const sendSpy = vi.spyOn(globalTransport, 'send').mockImplementation(() => undefined);
    try {
      logger.error('agent failure', { err: sdkError });
      logger.error('agent failure direct', sdkError);
      const entryDump = JSON.stringify(sendSpy.mock.calls);
      expect(entryDump).toContain('upstream_error');
      for (const sentinel of ['upstream-model-a', 'upstream.invalid', 'test-key-SENTINEL-log']) {
        expect(entryDump).not.toContain(sentinel);
      }
    } finally {
      sendSpy.mockRestore();
    }
  });
});