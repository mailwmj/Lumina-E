import type { ManagedError, ManagedErrorCode } from '@/commands/managed';

const apiCodes = new Map<string, ManagedErrorCode>([
  ['unauthenticated', 'auth_expired'], ['forbidden', 'account_disabled'],
  ['not_found', 'source_not_found'], ['asset_expired', 'source_expired'],
  ['payload_too_large', 'input_too_large'], ['budget_insufficient', 'quota_exceeded'],
  ['version_conflict', 'invalid_input'], ['idempotency_conflict', 'invalid_input'],
  ['validation_failed', 'invalid_input'], ['invalid_option', 'invalid_input'],
  ['invalid_scope', 'invalid_input'], ['invalid_transition', 'invalid_input'],
]);

export class CanvasError extends Error implements ManagedError {
  constructor(
    readonly code: ManagedErrorCode,
    readonly retryable: boolean,
    readonly kind: 'network' | 'timeout' | 'http' | 'locked' | 'response',
    readonly status?: number,
    readonly apiCode?: string,
    readonly catalog?: unknown,
  ) {
    super(code);
  }
}

async function responseError(response: Response, path: string) {
  const { status } = response;
  if (status >= 500) return new CanvasError('control_plane_unavailable', true, 'http', status);
  if (status === 429) return new CanvasError('rate_limited', true, 'http', status);

  // A proxy may return an HTML error page. Never forward response text to the UI.
  let apiCode: string | undefined;
  if (response.headers.get('content-type')?.includes('application/json')) {
    try {
      const body = await response.json();
      if (path === '/api/canvas/jobs') {
        if (status === 409 && (body?.code === 'quote_changed' || body?.code === 'model_unavailable')) {
          return new CanvasError('invalid_input', false, 'http', status, body.code, body.catalog);
        }
        if (status === 422 && body?.message === '参考图太大，请减少张数或换小一点的图片') {
          return new CanvasError('input_too_large', false, 'http', status, body.code);
        }
      }
      if (apiCodes.has(body?.code)) apiCode = body.code;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const byStatus: Record<number, ManagedErrorCode> = {
    401: 'auth_expired', 403: 'account_disabled',
    404: path.startsWith('/api/canvas/jobs/') ? 'job_not_found' : 'source_not_found',
    409: 'invalid_input', 413: 'input_too_large',
  };
  return new CanvasError(byStatus[status] ?? apiCodes.get(apiCode ?? '') ?? 'invalid_input', false, 'http', status, apiCode);
}

export type RequestOptions = RequestInit & { timeoutMs?: number; responseType?: 'blob' | 'json' };

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { timeoutMs = 30000, responseType, ...init } = options;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  try {
    const response = await fetch(path, { ...init, credentials: 'same-origin', cache: 'no-store', signal });
    if (!response.ok) throw await responseError(response, path);
    if (response.status === 204) return undefined as T;
    if (responseType === 'blob') return await response.blob() as T;
    return await response.json();
  } catch (error) {
    if (init.signal?.aborted) throw error;
    if (deadline.aborted) throw new CanvasError('upstream_timeout', true, 'timeout');
    if (error instanceof TypeError) throw new CanvasError('control_plane_unavailable', true, 'network');
    if (error instanceof SyntaxError) throw new CanvasError('upstream_error', false, 'response');
    throw error;
  }
}
