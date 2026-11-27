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
});
