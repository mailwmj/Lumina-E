import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { UiButton } from '@/components/ui';
import { getAppVersion, updateErrorKeys } from './appUpdateIpc';
import type { AppUpdateController } from './useAppUpdate';

export type UpdateSettings = Pick<AppUpdateController, 'check' | 'feedback' | 'checking' | 'notice' | 'confirming'>;

export function AppUpdateSettings({ update }: { update: UpdateSettings }) {
  const { t } = useTranslation();
  const [version, setVersion] = useState<Awaited<ReturnType<typeof getAppVersion>> | null>(null);
  const { checking, feedback, notice, confirming } = update;

  useEffect(() => {
    let active = true;
    void getAppVersion().then((result) => { if (active) setVersion(result); });
    return () => { active = false; };
  }, []);

  return (
    <div className="mb-4 border-b border-[var(--ui-border-soft)] pb-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-text-dark">
          {version?.ok ? t('appUpdate.currentVersion', { version: version.value })
            : version && t('appUpdate.versionUnavailable')}
        </p>
        <UiButton
          type="button"
          size="sm"
          disabled={checking || notice?.phase === 'downloading' || notice?.phase === 'installing' || confirming !== null}
          onClick={() => void update.check(true)}
        >
          {checking ? t('appUpdate.checking') : t('appUpdate.check')}
        </UiButton>
      </div>
      {feedback && (
        <p role="status" className="mt-2 text-xs text-text-muted">
          {'error' in feedback ? t(updateErrorKeys[feedback.error]) : feedback.info
            ? t('appUpdate.available', { version: feedback.info.version }) : t('appUpdate.upToDate')}
        </p>
      )}
    </div>
  );
}