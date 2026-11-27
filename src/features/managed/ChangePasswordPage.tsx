import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiInput, UiPanel } from '@/components/ui/primitives';
import { getManagedErrorMessage } from './managedErrorMessage';
import { useManagedSessionStore } from './managedSessionStore';

export function ChangePasswordPage() {
  const { t } = useTranslation();
  const changePassword = useManagedSessionStore((state) => state.changePassword);
  const logout = useManagedSessionStore((state) => state.logout);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!currentPassword || !newPassword || !confirmPassword || submitting) return;
    if (newPassword !== confirmPassword) {
      setErrorMessage(t('managed.changePassword.mismatch'));
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await changePassword(currentPassword, newPassword);
    } catch (error) {
      setErrorMessage(getManagedErrorMessage(t, error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full w-full items-center justify-center bg-bg-dark p-6">
      <UiPanel className="w-full max-w-sm p-6">
        <h1 className="mb-5 text-base font-semibold text-text-dark">
          {t('managed.changePassword.title')}
        </h1>
        <form className="space-y-4" onSubmit={handleSubmit}>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-text-muted">
              {t('managed.changePassword.current')}
            </span>
            <UiInput
              type="password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              autoComplete="current-password"
              autoFocus
              disabled={submitting}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-text-muted">
              {t('managed.changePassword.new')}
            </span>
            <UiInput
              type="password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              autoComplete="new-password"
              disabled={submitting}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-text-muted">
              {t('managed.changePassword.confirm')}
            </span>
            <UiInput
              type="password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              autoComplete="new-password"
              disabled={submitting}
            />
          </label>
          {errorMessage && (
            <p role="alert" className="text-xs text-[rgb(var(--danger-rgb))]">{errorMessage}</p>
          )}
          <div className="space-y-2">
            <UiButton
              type="submit"
              variant="primary"
              className="w-full"
              disabled={submitting || !currentPassword || !newPassword || !confirmPassword}
            >
              {submitting ? t('managed.changePassword.submitting') : t('managed.changePassword.submit')}
            </UiButton>
            <UiButton
              type="button"
              variant="ghost"
              className="w-full"
              disabled={submitting}
              onClick={() => void logout()}
            >
              {t('managed.account.logout')}
            </UiButton>
          </div>
        </form>
      </UiPanel>
    </div>
  );
}
