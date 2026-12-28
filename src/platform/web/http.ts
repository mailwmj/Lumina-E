import { webSession, lockSession } from './session';
import { CanvasError, request, type RequestOptions } from './transport';
export { CanvasError } from './transport';

export function canvasRequest(path: `/${string}`, options: RequestOptions & { responseType: 'blob' }): Promise<Blob>;
export function canvasRequest<T>(path: `/${string}`, options?: RequestOptions): Promise<T>;
export async function canvasRequest<T>(path: `/${string}`, options: RequestOptions = {}): Promise<T> {
  const { status, session, organizationId } = webSession.getState();
  if (status !== 'ready' || !session) throw new CanvasError('auth_expired', false, 'locked');
  const headers = new Headers(options.headers);
  headers.set('X-Canvas-Actor', organizationId + ':' + session.account.user_id);
  try {
    return await request<T>('/api/canvas' + path, { ...options, headers });
  } catch (error) {
    // Focus checks replace the session object, but the page's actor is fixed.
    if (error instanceof CanvasError && webSession.getState().status === 'ready') {
      if (error.status === 401) lockSession();
      if (error.status === 403) lockSession('unavailable');
    }
    throw error;
  }
}

// Allow for a slow uplink (32 KiB/s) in addition to the normal response deadline.
export function transferTimeout(bytes: number) {
  return 30000 + Math.ceil(bytes / 32768) * 1000;
}
