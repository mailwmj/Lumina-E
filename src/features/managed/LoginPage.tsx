import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { UiInput } from '@/components/ui';
import { ManagedAuthForm } from './ManagedAuthForm';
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
    <ManagedAuthForm
      action="login"
      onSubmit={handleSubmit}
      canSubmit={Boolean(username.trim() && password)}
      submitting={submitting}
      notice={errorMessage ?? sessionNotice}
    >
      <label className="flex flex-col gap-2">
        <span className="text-sm font-medium">{t('managed.login.username')}</span>
        <UiInput
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          autoComplete="username"
          autoFocus
          disabled={submitting}
        />
      </label>
      <label className="flex flex-col gap-2">
        <span className="text-sm font-medium">{t('managed.login.password')}</span>
        <UiInput
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="current-password"
          disabled={submitting}
        />
      </label>
    </ManagedAuthForm>
  );
}
