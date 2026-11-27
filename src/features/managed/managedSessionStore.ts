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

export type ManagedSessionStatus =
  | 'idle'
  | 'restoring'
  | 'authenticated'
  | 'password_change_required'
  | 'unauthenticated';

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

let sessionGeneration = 0;

function statusForSession(session: PublicSession): ManagedSessionStatus {
  return session.account.must_change_password ? 'password_change_required' : 'authenticated';
}

export const useManagedSessionStore = create<ManagedSessionState>((set, get) => {
  const finalizeAuthSession = async (
    callGen: number,
    session: PublicSession
  ): Promise<PublicSession> => {
    if (sessionGeneration !== callGen) {
      return session;
    }

    if (session.account.must_change_password) {
      useManagedCatalogStore.getState().clear();
      set({ session, status: 'password_change_required', lastSessionReason: null });
      return session;
    }

    try {
      await useManagedCatalogStore.getState().load(() => sessionGeneration === callGen);
      if (sessionGeneration !== callGen) {
        return session;
      }
      set({ session, status: 'authenticated', lastSessionReason: null });
      return session;
    } catch (error) {
      if (sessionGeneration !== callGen) {
        return session;
      }
      const managedError = extractManagedError(error);
      if (managedError?.code === 'password_change_required') {
        const refreshed = await managedSession().catch(() => null);
        if (sessionGeneration !== callGen) {
          return session;
        }
        const nextSession: PublicSession = refreshed ?? {
          account: { ...session.account, must_change_password: true },
        };
        useManagedCatalogStore.getState().clear();
        set({
          session: nextSession,
          status: 'password_change_required',
          lastSessionReason: null,
        });
        return nextSession;
      }
      if (
        managedError?.code === 'auth_expired' ||
        managedError?.code === 'account_disabled' ||
        managedError?.code === 'enterprise_suspended' ||
        managedError?.code === 'enterprise_expired'
      ) {
        useManagedCatalogStore.getState().clear();
        set({
          session: null,
          status: 'unauthenticated',
          lastSessionReason: managedError.code === 'auth_expired' ? 'expired' : 'disabled',
        });
        return session;
      }
      set({ session, status: 'authenticated', lastSessionReason: null });
      return session;
    }
  };

  return {
    session: null,
    status: 'idle',
    lastSessionReason: null,

    restore: async () => {
      const startGen = sessionGeneration;
      set({ status: 'restoring' });
      try {
        const session = await managedRestore();
        if (sessionGeneration !== startGen) {
          return get().session;
        }
        if (!session) {
          useManagedCatalogStore.getState().clear();
          set({ session: null, status: 'unauthenticated' });
          return null;
        }
        const callGen = ++sessionGeneration;
        await finalizeAuthSession(callGen, session);
        return get().session;
      } catch {
        if (sessionGeneration !== startGen) {
          return get().session;
        }
        useManagedCatalogStore.getState().clear();
        set({ session: null, status: 'unauthenticated' });
        return null;
      }
    },

    login: async (username, password) => {
      const startGen = sessionGeneration;
      const session = await managedLogin(username, password);
      if (sessionGeneration !== startGen) {
        return session;
      }
      const callGen = ++sessionGeneration;
      return await finalizeAuthSession(callGen, session);
    },

    changePassword: async (currentPassword, newPassword) => {
      const startGen = sessionGeneration;
      const session = await managedChangePassword(currentPassword, newPassword);
      if (sessionGeneration !== startGen) {
        return session;
      }
      const callGen = ++sessionGeneration;
      return await finalizeAuthSession(callGen, session);
    },

    logout: async () => {
      sessionGeneration += 1;
      try {
        await managedLogout();
      } finally {
        useManagedCatalogStore.getState().clear();
        set({ session: null, status: 'unauthenticated', lastSessionReason: null });
      }
    },

    refreshSession: async () => {
      const callGen = sessionGeneration;
      const session = await managedSession();
      if (sessionGeneration !== callGen) {
        return get().session;
      }
      if (!session) {
        useManagedCatalogStore.getState().clear();
        set({ session: null, status: 'unauthenticated' });
        return null;
      }
      set({ session, status: statusForSession(session) });
      return session;
    },

    handleSessionChanged: (event) => {
      if (event.reason === 'password_changed') {
        void get().refreshSession();
        return;
      }
      if (event.reason === 'password_change_required') {
        sessionGeneration += 1;
        useManagedCatalogStore.getState().clear();
        const current = get().session;
        if (current) {
          set({
            session: {
              account: { ...current.account, must_change_password: true },
            },
            status: 'password_change_required',
            lastSessionReason: null,
          });
        } else {
          void get().refreshSession();
        }
        return;
      }
      sessionGeneration += 1;
      useManagedCatalogStore.getState().clear();
      set({
        session: null,
        status: 'unauthenticated',
        lastSessionReason: event.reason,
      });
    },

    reset: () => {
      sessionGeneration += 1;
      useManagedCatalogStore.getState().clear();
      set({ session: null, status: 'idle', lastSessionReason: null });
    },
  };
});
