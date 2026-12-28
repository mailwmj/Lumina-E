import { z } from 'zod';
import { createStore } from 'zustand/vanilla';
import type { PublicSession } from '@/commands/managed';
import { CanvasError, request } from './transport';

const id = z.string().min(1);
const sessionSchema = z.object({
  user: z.object({ id, account: id, name: id }),
  organization: z.object({ id, name: id }),
  canvas: z.boolean(),
});

type Status = 'idle' | 'ready' | 'expired' | 'changed' | 'unavailable' | 'error';
interface SessionState {
  status: Status;
  session: PublicSession | null;
  organizationId: string | null;
}

export const webSession = createStore<SessionState>(() => ({
  status: 'idle', session: null, organizationId: null,
}));

let generation = 0;

export function lockSession(status: 'expired' | 'unavailable' = 'expired') {
  if (webSession.getState().status === 'changed') return;
  generation++;
  webSession.setState({ status });
}

export async function restoreSession(): Promise<PublicSession | null> {
  const previous = webSession.getState();
  if (previous.status === 'changed') return null;
  const current = ++generation;
  let result;
  try {
    result = sessionSchema.parse(await request('/api/auth/session'));
  } catch (error) {
    if (current !== generation) return null;
    if (error instanceof CanvasError && error.status === 401) {
      if (previous.session) lockSession();
      else {
        const next = location.pathname + location.search + location.hash;
        location.assign('/login?next=' + encodeURIComponent(next));
      }
    } else if (error instanceof CanvasError && error.status === 403) {
      lockSession('unavailable');
    } else if (error instanceof CanvasError || error instanceof z.ZodError) {
      // A transient focus check cannot invalidate an active canvas.
      if (previous.status !== 'ready') webSession.setState({ status: 'error' });
    } else throw error;
    return null;
  }
  if (current !== generation) return null;
  const { organization, user, canvas } = result;
  if (previous.session && (previous.organizationId !== organization.id || previous.session.account.user_id !== user.id)) {
    webSession.setState({ status: 'changed' });
    return null;
  }
  if (!canvas) {
    lockSession('unavailable');
    return null;
  }
  const session: PublicSession = { account: {
    user_id: user.id, username: user.account, display_name: user.name,
    enterprise_name: organization.name, must_change_password: false,
  } };
  webSession.setState({ status: 'ready', session, organizationId: organization.id });
  return session;
}
