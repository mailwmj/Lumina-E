import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiInput } from '@/components/ui';
import { ManagedAuthForm } from './ManagedAuthForm';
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
    <ManagedAuthForm
      action="changePassword"
      onSubmit={handleSubmit}
      canSubmit={Boolean(currentPassword && newPassword && confirmPassword)}
      submitting={submitting}
      notice={errorMessage}
      secondaryAction={(
        <UiButton type="button" variant="ghost" className="w-full" disabled={submitting} onClick={() => void logout()}>
          {t('managed.account.logout')}
        </UiButton>
      )}
    >
      <label className="flex flex-col gap-2">
        <span className="text-sm font-medium">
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
      <label className="flex flex-col gap-2">
        <span className="text-sm font-medium">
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
      <label className="flex flex-col gap-2">
        <span className="text-sm font-medium">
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
    </ManagedAuthForm>
  );
}
