import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicModel, PublicSession } from '@/commands/managed';

const mocks = vi.hoisted(() => ({
  managedLogin: vi.fn(),
  managedRestore: vi.fn(),
  managedSession: vi.fn(),
  managedLogout: vi.fn(),
  managedChangePassword: vi.fn(),
  managedCatalog: vi.fn(),
}));

vi.mock('@/commands/managed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/commands/managed')>();
  return {
    ...actual,
    managedLogin: mocks.managedLogin,
    managedRestore: mocks.managedRestore,
    managedSession: mocks.managedSession,
    managedLogout: mocks.managedLogout,
    managedChangePassword: mocks.managedChangePassword,
    managedCatalog: mocks.managedCatalog,
  };
});

import { useManagedCatalogStore } from './managedCatalogStore';
import { useManagedSessionStore } from './managedSessionStore';

const sampleSession: PublicSession = {
  account: {
    user_id: 'u-1',
    username: 'alice',
    display_name: 'Alice',
    enterprise_name: 'Acme',
    must_change_password: false,
  },
};

const sampleModels: PublicModel[] = [
  {
    public_model_id: 'img-b',
    display_name: 'Image B',
    capability: 'image',
    sort_order: 2,
  },
  {
    public_model_id: 'img-a',
    display_name: 'Image A',
    capability: 'image',
    sort_order: 1,
  },
];

describe('managedSessionStore and managedCatalogStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useManagedSessionStore.getState().reset();
    useManagedCatalogStore.getState().clear();
  });

  afterEach(() => {
    useManagedSessionStore.getState().reset();
    useManagedCatalogStore.getState().clear();
  });

  it('login stores session in memory, loads sorted catalog, and clears both on session-changed', async () => {
    mocks.managedLogin.mockResolvedValueOnce(sampleSession);
    mocks.managedCatalog.mockResolvedValueOnce(sampleModels);

    await useManagedSessionStore.getState().login('alice', 'secret');

    expect(useManagedSessionStore.getState().session).toEqual(sampleSession);
    expect(useManagedSessionStore.getState().status).toBe('authenticated');
    expect(useManagedCatalogStore.getState().models.map((m) => m.public_model_id)).toEqual([
      'img-a',
      'img-b',
    ]);

    useManagedSessionStore.getState().handleSessionChanged({ reason: 'expired' });

    expect(useManagedSessionStore.getState().session).toBeNull();
    expect(useManagedSessionStore.getState().status).toBe('unauthenticated');
    expect(useManagedSessionStore.getState().lastSessionReason).toBe('expired');
    expect(useManagedCatalogStore.getState().models).toEqual([]);
  });

  it('skips catalog loading when login requires password change, then loads after password change', async () => {
    const mustChangeSession: PublicSession = {
      account: { ...sampleSession.account, must_change_password: true },
    };
    mocks.managedLogin.mockResolvedValueOnce(mustChangeSession);
    mocks.managedChangePassword.mockResolvedValueOnce(sampleSession);
    mocks.managedCatalog.mockResolvedValueOnce(sampleModels);

    await useManagedSessionStore.getState().login('alice', 'temp');
    expect(mocks.managedCatalog).not.toHaveBeenCalled();

    await useManagedSessionStore.getState().changePassword('temp', 'NewPass123!');
    expect(useManagedSessionStore.getState().session?.account.must_change_password).toBe(false);
    expect(mocks.managedCatalog).toHaveBeenCalledOnce();
    expect(useManagedCatalogStore.getState().models).toHaveLength(2);
  });

  it('discards a late catalog response from account A after switching to account B', async () => {
    const sessionA: PublicSession = {
      account: { ...sampleSession.account, user_id: 'u-a', username: 'A', display_name: 'A' },
    };
    const sessionB: PublicSession = {
      account: { ...sampleSession.account, user_id: 'u-b', username: 'B', display_name: 'B' },
    };
    const bModels: PublicModel[] = [
      {
        public_model_id: 'B-only',
        display_name: 'B Model',
        capability: 'image',
        sort_order: 1,
      },
    ];

    let releaseA!: (models: PublicModel[]) => void;
    const pendingA = new Promise<PublicModel[]>((resolve) => {
      releaseA = resolve;
    });

    mocks.managedLogin.mockImplementation(async (username: string) =>
      username === 'A' ? sessionA : sessionB
    );
    let callIndex = 0;
    mocks.managedCatalog.mockImplementation(() => (callIndex++ === 0 ? pendingA : Promise.resolve(bModels)));

    const loginA = useManagedSessionStore.getState().login('A', 'pass');
    await vi.waitFor(() => expect(callIndex).toBe(1));

    useManagedSessionStore.getState().handleSessionChanged({ reason: 'logout' });
    await useManagedSessionStore.getState().login('B', 'pass');
    expect(useManagedCatalogStore.getState().models.map((m) => m.public_model_id)).toEqual(['B-only']);

    releaseA(sampleModels);
    await loginA;

    expect(useManagedSessionStore.getState().session?.account.username).toBe('B');
    expect(useManagedCatalogStore.getState().models.map((m) => m.public_model_id)).toEqual(['B-only']);
  });

  it('never enters transient authenticated status when catalog returns password_change_required during login or restore', async () => {
    const observedStatuses: string[] = [];
    const unsubscribe = useManagedSessionStore.subscribe((state) => {
      observedStatuses.push(state.status);
    });

    const mustChangeSession: PublicSession = {
      account: { ...sampleSession.account, must_change_password: true },
    };

    mocks.managedLogin.mockResolvedValueOnce(sampleSession);
    mocks.managedCatalog.mockRejectedValueOnce({
      code: 'password_change_required',
      retryable: false,
    });
    mocks.managedSession.mockResolvedValueOnce(mustChangeSession);

    await useManagedSessionStore.getState().login('alice', 'pass');

    expect(observedStatuses).not.toContain('authenticated');
    expect(useManagedSessionStore.getState().status).toBe('password_change_required');
    expect(useManagedSessionStore.getState().session?.account.must_change_password).toBe(true);

    // Same check for restore()
    observedStatuses.length = 0;
    useManagedSessionStore.getState().reset();
    observedStatuses.length = 0;

    mocks.managedRestore.mockResolvedValueOnce(sampleSession);
    mocks.managedCatalog.mockRejectedValueOnce({
      code: 'password_change_required',
      retryable: false,
    });
    mocks.managedSession.mockResolvedValueOnce(mustChangeSession);

    await useManagedSessionStore.getState().restore();

    expect(observedStatuses).not.toContain('authenticated');
    expect(useManagedSessionStore.getState().status).toBe('password_change_required');
    expect(useManagedSessionStore.getState().session?.account.must_change_password).toBe(true);

    unsubscribe();
  });
});
