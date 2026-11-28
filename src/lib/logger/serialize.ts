import { extractManagedError, type ManagedErrorCode } from '@/commands/managed';
import type { LogFields } from './types';

const MAX_FIELD_BYTES = 10 * 1024;
const CIRCULAR_MARKER = '<circular>';
const AI_SDK_ERROR_MARKER = Symbol.for('vercel.ai.error');

function extractManagedCodeDeep(value: unknown, depth = 0): ManagedErrorCode | null {
  if (depth > 5 || value == null) return null;
  const direct = extractManagedError(value);
  if (direct) return direct.code;
  if (typeof value === 'string') {
    try {
      return extractManagedCodeDeep(JSON.parse(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object') return null;

  const record = value as Record<string, unknown>;
  if ('error' in record && record.error !== undefined) {
    const nested = extractManagedCodeDeep(record.error, depth + 1);
    if (nested) return nested;
  }
  if (typeof record.responseBody === 'string' && record.responseBody.trim()) {
    const fromBody = extractManagedCodeDeep(record.responseBody, depth + 1);
    if (fromBody) return fromBody;
  }
  if ('data' in record && record.data !== undefined) {
    const fromData = extractManagedCodeDeep(record.data, depth + 1);
    if (fromData) return fromData;
  }
  if ('cause' in record && record.cause !== undefined) {
    const fromCause = extractManagedCodeDeep(record.cause, depth + 1);
    if (fromCause) return fromCause;
  }
  if ('lastError' in record && record.lastError !== undefined) {
    const fromLastError = extractManagedCodeDeep(record.lastError, depth + 1);
    if (fromLastError) return fromLastError;
  }
  if (value instanceof Error && value.message) {
    return extractManagedError(value.message)?.code ?? null;
  }
  return null;
}

function isAgentOrAiSdkError(error: Error, depth = 0): boolean {
  if (depth > 4) return false;
  if ((error as unknown as Record<symbol, unknown>)[AI_SDK_ERROR_MARKER] === true) {
    return true;
  }
  if (error.name === 'ManagedStreamError' || error.name.startsWith('AI_')) {
    return true;
  }
  if (extractManagedError(error) !== null) {
    return true;
  }
  const record = error as unknown as Record<string, unknown>;
  if ('responseBody' in record || 'requestBodyValues' in record) {
    return true;
  }
  if (record.cause instanceof Error && isAgentOrAiSdkError(record.cause, depth + 1)) {
    return true;
  }
  if (record.lastError instanceof Error && isAgentOrAiSdkError(record.lastError, depth + 1)) {
    return true;
  }
  return false;
}

export function getRedactedAgentErrorCode(error: Error): ManagedErrorCode | null {
  if (!isAgentOrAiSdkError(error)) {
    return null;
  }
  return extractManagedCodeDeep(error) ?? 'upstream_error';
}

export function serializeFields(fields: LogFields | undefined): LogFields {
  if (!fields) return {};
  const seen = new WeakSet<object>();
  if (fields instanceof Error) {
    return truncateIfLarge({ err: serializeValue(fields, seen) });
  }
  const result: LogFields = {};

  for (const [key, value] of Object.entries(fields)) {
    result[key] = serializeValue(value, seen);
  }

  return truncateIfLarge(result);
}

function serializeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return `[Function: ${value.name || 'anonymous'}]`;
  if (value instanceof Error) {
    const redactedCode = getRedactedAgentErrorCode(value);
    if (redactedCode) {
      return {
        __error: true,
        code: redactedCode,
      };
    }
    return {
      __error: true,
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map) {
    return {
      __map: true,
      entries: Array.from(value.entries()).map(([k, v]) => [k, serializeValue(v, seen)]),
    };
  }
  if (value instanceof Set) {
    return {
      __set: true,
      values: Array.from(value.values()).map((v) => serializeValue(v, seen)),
    };
  }
  if (typeof value === 'object') {
    const obj = value as object;
    if (seen.has(obj)) return CIRCULAR_MARKER;
    seen.add(obj);
    const out: LogFields = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = serializeValue(v, seen);
    }
    return out;
  }
  return String(value);
}

function truncateIfLarge(obj: LogFields): LogFields {
  let serialized: string;
  try {
    serialized = JSON.stringify(obj);
  } catch {
    return { __serialization_error: true };
  }
  if (serialized.length <= MAX_FIELD_BYTES) return obj;
  return {
    __truncated: true,
    preview: serialized.slice(0, MAX_FIELD_BYTES),
    original_bytes: serialized.length,
  };
}