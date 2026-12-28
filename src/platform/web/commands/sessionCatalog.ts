import { restoreSession, webSession } from '../session';

export const sessionCatalog = {
  managed_login: 'desktopOnly',
  managed_restore: restoreSession,
  managed_session: () => {
    const { status, session } = webSession.getState();
    return status === 'ready' ? session : null;
  },
  managed_logout: 'desktopOnly',
  managed_change_password: 'desktopOnly',
  managed_catalog: 'pending',
} as const;
