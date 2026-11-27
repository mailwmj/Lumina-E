// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import type { PublicSession, SessionChangedEvent } from '@/commands/managed';

const mocks = vi.hoisted(() => ({
  managedLogin: vi.fn(),
  managedRestore: vi.fn(),
  managedSession: vi.fn(),
  managedLogout: vi.fn(),
  managedChangePassword: vi.fn(),
  managedCatalog: vi.fn(),
  sessionChangedListener: null as ((event: SessionChangedEvent) => void) | null,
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
    listenManagedSessionChanged: vi.fn(async (cb: (event: SessionChangedEvent) => void) => {
      mocks.sessionChangedListener = cb;
      return () => {
        mocks.sessionChangedListener = null;
      };
    }),
  };
});

vi.mock('@/features/agent/ui/AgentWorkspace', () => ({
  AgentWorkspace: () => <div data-testid="agent-workspace" />,
}));

vi.mock('@/features/batch-image-crop/BatchImageCropWorkbench', () => ({
  BatchImageCropWorkbench: () => <div data-testid="batch-crop" />,
}));

vi.mock('@/features/project/ProjectManager', () => ({
  ProjectManager: () => <div data-testid="project-manager" />,
}));

import { useManagedSessionStore } from './managedSessionStore';
import { useManagedCatalogStore } from './managedCatalogStore';
import { LoginPage } from './LoginPage';
import { ChangePasswordPage } from './ChangePasswordPage';
import { AccountSettings } from './AccountSettings';
import { SettingsDialog } from '@/components/SettingsDialog';
import App from '@/App';
import { useProjectStore } from '@/stores/projectStore';

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('managed auth UI', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    await i18n.changeLanguage('zh');
    useManagedSessionStore.getState().reset();
    useManagedCatalogStore.getState().clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('LoginPage maps invalid_credentials to Chinese text and never displays raw error details', async () => {
    const rawLeak = 'RAW_UPSTREAM_ERROR_upstream.invalid_test-key-SENTINEL-999';
    mocks.managedLogin.mockRejectedValueOnce({
      code: 'invalid_credentials',
      retryable: false,
      message: rawLeak,
    });

    await act(async () => {
      root.render(<LoginPage />);
    });

    const inputs = Array.from(container.querySelectorAll('input'));
    expect(inputs.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      setInputValue(inputs[0], 'alice');
      setInputValue(inputs[1], 'wrong-pass');
    });

    const form = container.querySelector('form');
    expect(form).toBeTruthy();
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('账号或密码错误');
    expect(container.textContent).not.toContain(rawLeak);
    expect(container.textContent).not.toContain('invalid_credentials');
  });

  it('ChangePasswordPage validates password confirmation and calls changePassword', async () => {
    const updatedSession: PublicSession = {
      account: {
        user_id: 'u-1',
        username: 'alice',
        display_name: 'Alice',
        enterprise_name: 'Acme',
        must_change_password: false,
      },
    };
    mocks.managedChangePassword.mockResolvedValueOnce(updatedSession);
    mocks.managedCatalog.mockResolvedValueOnce([]);

    await act(async () => {
      root.render(<ChangePasswordPage />);
    });

    const inputs = Array.from(container.querySelectorAll('input'));
    expect(inputs.length).toBe(3);

    await act(async () => {
      setInputValue(inputs[0], 'old-pass');
      setInputValue(inputs[1], 'NewPass123!');
      setInputValue(inputs[2], 'Different123!');
    });

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('两次输入的新密码不一致');
    expect(mocks.managedChangePassword).not.toHaveBeenCalled();

    await act(async () => {
      setInputValue(inputs[2], 'NewPass123!');
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.managedChangePassword).toHaveBeenCalledWith('old-pass', 'NewPass123!');
  });

  it('AccountSettings shows enterprise name, display name, and triggers logout', async () => {
    useManagedSessionStore.setState({
      session: {
        account: {
          user_id: 'u-1',
          username: 'alice',
          display_name: '林小光',
          enterprise_name: '星河影业',
          must_change_password: false,
        },
      },
      status: 'authenticated',
      lastSessionReason: null,
    });
    mocks.managedLogout.mockResolvedValueOnce(undefined);
    const onLoggedOut = vi.fn();

    await act(async () => {
      root.render(<AccountSettings onLoggedOut={onLoggedOut} />);
    });

    expect(container.textContent).toContain('星河影业');
    expect(container.textContent).toContain('林小光');

    const logoutBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('退出登录')
    );
    expect(logoutBtn).toBeTruthy();
    await act(async () => {
      logoutBtn!.click();
    });

    expect(mocks.managedLogout).toHaveBeenCalledOnce();
    expect(onLoggedOut).toHaveBeenCalledOnce();
  });

  it('SettingsDialog places account category first and renders AccountSettings', async () => {
    useManagedSessionStore.setState({
      session: {
        account: {
          user_id: 'u-1',
          username: 'alice',
          display_name: '林小光',
          enterprise_name: '星河影业',
          must_change_password: false,
        },
      },
      status: 'authenticated',
      lastSessionReason: null,
    });

    await act(async () => {
      root.render(<SettingsDialog isOpen onClose={() => undefined} />);
    });

    const navButtons = Array.from(container.querySelectorAll('nav button'));
    expect(navButtons[0]?.textContent).toBe('账号');

    await act(async () => {
      navButtons[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.textContent).toContain('星河影业');
    expect(container.textContent).toContain('林小光');
  });

  it('App gates entry on managed_restore, routes must_change_password, and returns to LoginPage on session-changed', async () => {
    mocks.managedRestore.mockResolvedValueOnce(null);
    useProjectStore.setState({ isHydrated: true });

    await act(async () => {
      root.render(<App />);
    });

    expect(mocks.managedRestore).toHaveBeenCalledOnce();
    expect(container.querySelector('h1')?.textContent).toBe('登录');

    await act(async () => {
      useManagedSessionStore.setState({
        session: {
          account: {
            user_id: 'u-1',
            username: 'alice',
            display_name: 'Alice',
            enterprise_name: 'Acme',
            must_change_password: true,
          },
        },
        status: 'authenticated',
        lastSessionReason: null,
      });
    });
    expect(container.querySelector('h1')?.textContent).toBe('修改密码');

    await act(async () => {
      mocks.sessionChangedListener?.({ reason: 'expired' });
    });
    expect(container.querySelector('h1')?.textContent).toBe('登录');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('登录已过期，请重新登录');
  });

  it('App switches from workspace to ChangePasswordPage on password_change_required event without logging out', async () => {
    mocks.managedRestore.mockResolvedValueOnce({
      account: {
        user_id: 'u-1',
        username: 'alice',
        display_name: 'Alice',
        enterprise_name: 'Acme',
        must_change_password: false,
      },
    });
    mocks.managedCatalog.mockResolvedValueOnce([]);
    useProjectStore.setState({ isHydrated: true });

    await act(async () => {
      root.render(<App />);
    });

    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="project-manager"]')).toBeTruthy()
    );

    await act(async () => {
      mocks.sessionChangedListener?.({ reason: 'password_change_required' });
    });

    expect(useManagedSessionStore.getState().session?.account.must_change_password).toBe(true);
    expect(container.querySelector('h1')?.textContent).toBe('修改密码');
  });

  it('LoginPage disables submit button while login is pending and prevents duplicate submits', async () => {
    let releaseLogin!: (session: PublicSession) => void;
    const pendingLogin = new Promise<PublicSession>((resolve) => {
      releaseLogin = resolve;
    });
    mocks.managedLogin.mockReturnValue(pendingLogin);
    mocks.managedCatalog.mockResolvedValue([]);

    await act(async () => {
      root.render(<LoginPage />);
    });

    const inputs = Array.from(container.querySelectorAll('input'));
    await act(async () => {
      setInputValue(inputs[0], 'alice');
      setInputValue(inputs[1], 'pass123');
    });

    const submit = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    const form = container.querySelector('form')!;
    expect(submit.disabled).toBe(false);

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(submit.disabled).toBe(true);

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.managedLogin).toHaveBeenCalledOnce();

    await act(async () => {
      releaseLogin({
        account: {
          user_id: 'u-1',
          username: 'alice',
          display_name: 'Alice',
          enterprise_name: 'Acme',
          must_change_password: false,
        },
      });
      await pendingLogin;
    });
  });
});
