import type { FormEventHandler, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2 } from '@/components/ui/icons';
import { UiButton, UiPanel } from '@/components/ui';

interface ManagedAuthFormProps {
  action: 'login' | 'changePassword';
  onSubmit: FormEventHandler<HTMLFormElement>;
  canSubmit: boolean;
  submitting: boolean;
  notice: string | null;
  children: ReactNode;
  secondaryAction?: ReactNode;
}

export function ManagedAuthForm({
  action, onSubmit, canSubmit, submitting, notice, children, secondaryAction,
}: ManagedAuthFormProps) {
  const { t } = useTranslation();
  return (
    <div className="ui-scrollbar flex h-full flex-col overflow-y-auto p-4">
      <UiPanel className="m-auto w-full max-w-sm p-6">
        <header className="mb-6 flex items-center gap-3">
          <img src="/app-icon.png" alt="" className="h-14 w-14 shrink-0" />
          <div>
            <h1 className="text-xl font-semibold leading-tight">{t(`managed.${action}.title`)}</h1>
            <p className="mt-1 text-sm leading-normal text-text-muted">{t(`managed.${action}.hint`)}</p>
          </div>
        </header>
        <form className="space-y-4" onSubmit={onSubmit} aria-busy={submitting}>
          {children}
          {notice && (
            <p role="alert" className="flex items-start gap-2 break-words text-sm leading-normal text-danger">
              <AlertTriangle className="h-5 w-4 shrink-0" />
              {notice}
            </p>
          )}
          <div className="space-y-2 pt-2">
            <UiButton type="submit" variant="primary" className="w-full gap-2" disabled={submitting || !canSubmit}>
              {submitting && <Loader2 className="h-4 w-4 motion-safe:animate-spin" />}
              {submitting ? t(`managed.${action}.submitting`) : t(`managed.${action}.submit`)}
            </UiButton>
            {secondaryAction}
          </div>
        </form>
      </UiPanel>
    </div>
  );
}
