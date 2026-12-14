import { useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiInput } from '@/components/ui';
import { Building, Check, Eye, EyeOff, LogOut } from '@/components/ui/icons';
import { getManagedErrorMessage } from './managedErrorMessage';
import { useManagedSessionStore } from './managedSessionStore';

interface AccountSettingsProps {
  onLoggedOut?: () => void;
}

interface PasswordFieldProps {
  label: string;
  autoComplete: 'current-password' | 'new-password';
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}

function PasswordField({ label, autoComplete, value, onChange, disabled }: PasswordFieldProps) {
  const { t } = useTranslation();
  const id = useId();
  const [visible, setVisible] = useState(false);
  const Icon = visible ? EyeOff : Eye;
  return (
    <div className="grid grid-cols-[minmax(8rem,1fr)_2.5fr] items-center gap-5">
      <label htmlFor={id} className="text-sm text-text-dark">{label}</label>
      <div
        className="relative"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setVisible(false);
        }}
      >
        <UiInput
          id={id}
          type={visible ? 'text' : 'password'}
          className="h-10 pr-11"
          autoComplete={autoComplete}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
        <button
          type="button"
          disabled={disabled}
          aria-label={t(visible ? 'managed.account.hideField' : 'managed.account.showField', { field: label })}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.currentTarget.focus();
            setVisible(!visible);
          }}
          className="absolute inset-y-1 right-1 grid w-8 place-items-center rounded-md text-text-muted hover:bg-[var(--ui-hover)] hover:text-text-dark"
        >
          <Icon size={17} />
        </button>
      </div>
    </div>
  );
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

  const account = session?.account;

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
    <div className="py-7">
      <div className="flex items-center gap-4 border-b border-[var(--ui-border-soft)] pb-7">
        {account && (
          <>
            <span aria-hidden="true" className="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-accent/20 text-xl font-semibold text-accent-ink">
              {Array.from(account.display_name.trim() || account.username)[0]?.toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="break-words text-lg font-semibold tracking-tight">{account.display_name}</h3>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-muted">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <Building size={15} className="shrink-0" />
                  <span className="sr-only">{t('managed.account.enterprise')}</span>
                  <span className="break-words">{account.enterprise_name}</span>
                </span>
                {account.username !== account.display_name && (
                  <span className="select-text break-all border-l border-[var(--ui-border-strong)] pl-3">
                    <span className="sr-only">{t('managed.login.username')}</span>
                    {account.username}
                  </span>
                )}
              </div>
            </div>
          </>
        )}
        <UiButton
          type="button" size="sm" className="ml-auto shrink-0 gap-2 text-danger" disabled={submitting}
          onClick={() => void handleLogout()}
        >
          <LogOut size={15} />
          {t('managed.account.logout')}
        </UiButton>
      </div>

      <form
        className="pt-6"
        onSubmit={handleSubmit}
        onChange={() => { setErrorMessage(null); setSucceeded(false); }}
        aria-busy={submitting}
      >
        <h3 className="mb-5 text-base font-semibold">{t('managed.changePassword.title')}</h3>
        <div className="space-y-4">
          <PasswordField label={t('managed.changePassword.current')} autoComplete="current-password" value={currentPassword} onChange={setCurrentPassword} disabled={submitting} />
          <PasswordField label={t('managed.changePassword.new')} autoComplete="new-password" value={newPassword} onChange={setNewPassword} disabled={submitting} />
          <PasswordField label={t('managed.changePassword.confirm')} autoComplete="new-password" value={confirmPassword} onChange={setConfirmPassword} disabled={submitting} />
        </div>
        <div className="mt-6 flex items-center justify-end gap-4">
          {errorMessage && <p role="alert" className="text-sm text-danger">{errorMessage}</p>}
          {succeeded && (
            <p role="status" className="flex items-center gap-1.5 text-sm text-success">
              <Check size={16} />{t('managed.changePassword.success')}
            </p>
          )}
          <UiButton type="submit" className="shrink-0" variant="primary" disabled={submitting || !currentPassword || !newPassword || !confirmPassword}>
            {submitting ? t('managed.changePassword.submitting') : t('managed.changePassword.submit')}
          </UiButton>
        </div>
      </form>
    </div>
  );
}
