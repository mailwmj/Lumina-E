import { create } from 'zustand';
import {
  extractManagedError,
  managedChangePassword,
  managedLogin,
  managedLogout,
  managedRestore,
  managedSession,
  type PublicSession,
  type SessionChangedEvent,
  type SessionChangedReason,
} from '@/commands/managed';
import { useManagedCatalogStore } from './managedCatalogStore';

export type ManagedSessionStatus = 'idle' | 'restoring' | 'authenticated' | 'unauthenticated';

interface ManagedSessionState {
  session: PublicSession | null;
  status: ManagedSessionStatus;
  lastSessionReason: SessionChangedReason | null;
  restore: () => Promise<PublicSession | null>;
  login: (username: string, password: string) => Promise<PublicSession>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<PublicSession>;
  logout: () => Promise<void>;
  refreshSession: () => Promise<PublicSession | null>;
  handleSessionChanged: (event: SessionChangedEvent) => void;
  reset: () => void;
}

async function syncCatalogAfterAuth(
  session: PublicSession,
  refreshSession: () => Promise<PublicSession | null>
): Promise<void> {
  if (session.account.must_change_password) {
    useManagedCatalogStore.getState().clear();
    return;
  }
  try {
    await useManagedCatalogStore.getState().load();
  } catch (error) {
    const managedError = extractManagedError(error);
    if (managedError?.code === 'password_change_required') {
      await refreshSession();
    }
  }
}

export const useManagedSessionStore = create<ManagedSessionState>((set, get) => ({
  session: null,
  status: 'idle',
  lastSessionReason: null,

  restore: async () => {
    set({ status: 'restoring' });
    try {
      const session = await managedRestore();
      if (!session) {
        useManagedCatalogStore.getState().clear();
        set({ session: null, status: 'unauthenticated' });
        return null;
      }
      set({ session, status: 'authenticated', lastSessionReason: null });
      await syncCatalogAfterAuth(session, get().refreshSession);
      return get().session;
    } catch {
      useManagedCatalogStore.getState().clear();
      set({ session: null, status: 'unauthenticated' });
      return null;
    }
  },

  login: async (username, password) => {
    const session = await managedLogin(username, password);
    set({ session, status: 'authenticated', lastSessionReason: null });
    await syncCatalogAfterAuth(session, get().refreshSession);
    return get().session ?? session;
  },

  changePassword: async (currentPassword, newPassword) => {
    const session = await managedChangePassword(currentPassword, newPassword);
    set({ session, status: 'authenticated', lastSessionReason: null });
    await syncCatalogAfterAuth(session, get().refreshSession);
    return get().session ?? session;
  },

  logout: async () => {
    try {
      await managedLogout();
    } finally {
      useManagedCatalogStore.getState().clear();
      set({ session: null, status: 'unauthenticated', lastSessionReason: null });
    }
  },

  refreshSession: async () => {
    const session = await managedSession();
    if (!session) {
      useManagedCatalogStore.getState().clear();
      set({ session: null, status: 'unauthenticated' });
      return null;
    }
    set({ session, status: 'authenticated' });
    return session;
  },

  handleSessionChanged: (event) => {
    if (event.reason === 'password_changed') {
      void get().refreshSession();
      return;
    }
    useManagedCatalogStore.getState().clear();
    set({
      session: null,
      status: 'unauthenticated',
      lastSessionReason: event.reason,
    });
  },

  reset: () => {
    useManagedCatalogStore.getState().clear();
    set({ session: null, status: 'idle', lastSessionReason: null });
  },
}));
