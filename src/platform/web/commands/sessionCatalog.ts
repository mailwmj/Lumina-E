import { restoreSession, webSession } from '../session';

export const sessionCatalog = {
  managed_login: 'desktopOnly',
  managed_restore: restoreSession,
  managed_session: () => webSession.getState().session,
  managed_logout: 'desktopOnly',
  managed_change_password: 'desktopOnly',
  managed_catalog: 'pending',
} as const;
