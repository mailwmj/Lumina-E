import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiInput, UiPanel } from '@/components/ui/primitives';
import { getManagedErrorMessage } from './managedErrorMessage';
import { useManagedSessionStore } from './managedSessionStore';

export function LoginPage() {
  const { t } = useTranslation();
  const login = useManagedSessionStore((state) => state.login);
  const lastSessionReason = useManagedSessionStore((state) => state.lastSessionReason);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const sessionNotice =
    !errorMessage && (lastSessionReason === 'expired' || lastSessionReason === 'disabled')
      ? t(`managed.session.${lastSessionReason}`)
      : null;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!username.trim() || !password || submitting || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await login(username.trim(), password);
    } catch (error) {
      setErrorMessage(getManagedErrorMessage(t, error));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full w-full items-center justify-center bg-bg-dark p-6">
      <UiPanel className="w-full max-w-sm p-6">
        <h1 className="mb-5 text-base font-semibold text-text-dark">{t('managed.login.title')}</h1>
        <form className="space-y-4" onSubmit={handleSubmit}>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-text-muted">{t('managed.login.username')}</span>
            <UiInput
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              autoFocus
              disabled={submitting}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-text-muted">{t('managed.login.password')}</span>
            <UiInput
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              disabled={submitting}
            />
          </label>
          {(errorMessage || sessionNotice) && (
            <p role="alert" className="text-xs text-[rgb(var(--danger-rgb))]">
              {errorMessage ?? sessionNotice}
            </p>
          )}
          <UiButton
            type="submit"
            variant="primary"
            className="w-full"
            disabled={submitting || !username.trim() || !password}
          >
            {submitting ? t('managed.login.submitting') : t('managed.login.submit')}
          </UiButton>
        </form>
      </UiPanel>
    </div>
  );
}
