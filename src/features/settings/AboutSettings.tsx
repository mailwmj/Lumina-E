import { useTranslation } from 'react-i18next';

import { ChevronRight, MessageCircle } from '@/components/ui/icons';
import { AppUpdateSettings, type UpdateSettings } from '@/features/app-update/AppUpdateSettings';

interface AboutSettingsProps {
  update: UpdateSettings | undefined;
  onFeedback: () => void;
}

export function AboutSettings({ update, onFeedback }: AboutSettingsProps) {
  const { t } = useTranslation();
  return (
    <div className="mx-auto flex min-h-full max-w-lg flex-col justify-center gap-8 py-8">
      <div className="flex flex-col items-center text-center">
        <img src="/app-icon.png" alt="" className="mb-4 h-20 w-20" />
        <h3 className="text-2xl font-semibold tracking-tight">Lumina</h3>
        <p className="mt-1.5 text-sm text-text-muted">{t('app.subtitle')}</p>
      </div>
      <div className="divide-y divide-[var(--ui-border-soft)] overflow-hidden rounded-xl border border-[var(--ui-border-soft)]">
        {update && <AppUpdateSettings update={update} />}
        <button
          type="button"
          className="flex w-full items-center gap-3 px-5 py-4 text-sm transition-colors hover:bg-[var(--ui-hover)]"
          onClick={onFeedback}
        >
          <MessageCircle size={18} className="text-text-muted" />
          {t('settings.category.feedback')}
          <ChevronRight className="ml-auto text-text-muted" />
        </button>
      </div>
    </div>
  );
}
