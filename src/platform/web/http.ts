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
    if (error instanceof CanvasError && session === webSession.getState().session) {
      if (error.status === 401) lockSession();
      if (error.status === 403) lockSession('unavailable');
    }
    throw error;
  }
}
