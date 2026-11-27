import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiInput, UiPanel } from '@/components/ui/primitives';
import { getManagedErrorMessage } from './managedErrorMessage';
import { useManagedSessionStore } from './managedSessionStore';

interface AccountSettingsProps {
  onLoggedOut?: () => void;
}

export function AccountSettings({ onLoggedOut }: AccountSettingsProps) {
  const { t } = useTranslation();
  const session = useManagedSessionStore((state) => state.session);
  const changePassword = useManagedSessionStore((state) => state.changePassword);
  const logout = useManagedSessionStore((state) => state.logout);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [succeeded, setSucceeded] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!currentPassword || !newPassword || !confirmPassword || submitting) return;
    if (newPassword !== confirmPassword) {
      setErrorMessage(t('managed.changePassword.mismatch'));
      setSucceeded(false);
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    setSucceeded(false);
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setSucceeded(true);
    } catch (error) {
      setErrorMessage(getManagedErrorMessage(t, error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    onLoggedOut?.();
  };

  return (
    <div className="space-y-5 py-5">
      {session && (
        <UiPanel className="grid grid-cols-2 gap-4 p-4">
          <div>
            <div className="text-xs text-text-muted">{t('managed.account.enterprise')}</div>
            <div className="mt-1 text-sm font-medium text-text-dark">{session.account.enterprise_name}</div>
          </div>
          <div>
            <div className="text-xs text-text-muted">{t('managed.account.displayName')}</div>
            <div className="mt-1 text-sm font-medium text-text-dark">{session.account.display_name}</div>
          </div>
        </UiPanel>
      )}
      <UiPanel className="p-4">
        <h3 className="mb-4 text-sm font-medium text-text-dark">{t('managed.changePassword.title')}</h3>
        <form className="max-w-sm space-y-3" onSubmit={handleSubmit}>
          <label className="block space-y-1">
            <span className="text-xs text-text-muted">{t('managed.changePassword.current')}</span>
            <UiInput type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" disabled={submitting} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-text-muted">{t('managed.changePassword.new')}</span>
            <UiInput type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" disabled={submitting} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-text-muted">{t('managed.changePassword.confirm')}</span>
            <UiInput type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} autoComplete="new-password" disabled={submitting} />
          </label>
          {errorMessage && <p role="alert" className="text-xs text-[rgb(var(--danger-rgb))]">{errorMessage}</p>}
          {succeeded && <p role="status" className="text-xs text-[rgb(var(--success-rgb))]">{t('managed.changePassword.success')}</p>}
          <UiButton type="submit" variant="primary" size="sm" disabled={submitting || !currentPassword || !newPassword || !confirmPassword}>
            {submitting ? t('managed.changePassword.submitting') : t('managed.changePassword.submit')}
          </UiButton>
        </form>
      </UiPanel>
      <div>
        <UiButton type="button" variant="danger" size="sm" onClick={() => void handleLogout()}>
          {t('managed.account.logout')}
        </UiButton>
      </div>
    </div>
  );
}
