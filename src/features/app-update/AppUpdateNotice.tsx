import { useTranslation } from 'react-i18next';

import { UiButton, UiModal, UiPanel } from '@/components/ui';
import { updateErrorKeys } from './appUpdateIpc';
import { formatReleaseNotes } from './formatReleaseNotes';
import type { AppUpdateController } from './useAppUpdate';

export function AppUpdateNotice({ update }: { update: AppUpdateController }) {
  const { t } = useTranslation();
  const { notice, checking, confirming } = update;
  if (!notice || (notice.phase === 'ready' && notice.deferred)) return null;
  const { phase, info } = notice;
  const title = {
    offered: t('appUpdate.available', { version: info.version }),
    downloading: t('appUpdate.downloading'),
    ready: t('appUpdate.ready', { version: info.version }),
    installing: t('appUpdate.installing'),
  }[phase];
  const actionable = phase === 'offered' || phase === 'ready';
  const notes = phase === 'offered' && info.notes ? formatReleaseNotes(info.notes) : [];

  return (
    <>
      <UiPanel className="fixed bottom-16 right-4 z-50 w-[min(20rem,calc(100vw-2rem))] space-y-3 p-4">
        <h2 className="text-sm font-medium text-text-dark"><span role="status">{title}</span></h2>
        {notes.length > 0 && (
          <details className="text-xs leading-relaxed text-text-muted">
            <summary className="cursor-pointer">{t('appUpdate.releaseNotes')}</summary>
            <div className="ui-scrollbar mt-2 max-h-[min(11rem,30vh)] overflow-y-auto whitespace-pre-wrap break-words">
              {notes.map((line, index) => <p key={index}>{line}</p>)}
            </div>
          </details>
        )}
        {phase === 'downloading' && (
          <progress
            aria-label={title}
            className="block h-2 w-full overflow-hidden rounded-full accent-accent [&:not(:indeterminate)]:appearance-none [&:not(:indeterminate)::-webkit-progress-bar]:bg-[var(--ui-border-strong)] [&:not(:indeterminate)::-webkit-progress-value]:rounded-full [&:not(:indeterminate)::-webkit-progress-value]:bg-accent"
            value={notice.progress.total === null ? undefined : notice.progress.downloaded}
            max={notice.progress.total ?? undefined}
          />
        )}
        {actionable && (
          <>
            {notice.error && (
              <p role="alert" className="text-xs text-text-muted">
                {notice.error === 'save_failed' ? t('project.saveFailed') : t(updateErrorKeys[notice.error])}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <UiButton type="button" size="sm" disabled={checking} onClick={() => update.later(notice)}>
                {t('appUpdate.later')}
              </UiButton>
              <UiButton type="button" variant="primary" size="sm" disabled={checking} onClick={() => {
                if (phase === 'ready') update.restart(info);
                else void update.download(info);
              }}>
                {notice.error ? t('appUpdate.retry') : phase === 'ready' ? t('appUpdate.restart') : t('appUpdate.download')}
              </UiButton>
            </div>
          </>
        )}
      </UiPanel>
      <UiModal
        isOpen={confirming !== null}
        title={t('appUpdate.confirmTitle')}
        closeLabel={t('common.close')}
        onClose={update.cancelRestart}
        footer={confirming && <>
          <UiButton type="button" onClick={update.cancelRestart}>{t('common.cancel')}</UiButton>
          <UiButton type="button" variant="primary" onClick={() => void update.install(confirming, 'confirming')}>
            {t('appUpdate.restart')}
          </UiButton>
        </>}
      >
        <p className="text-sm text-text-muted">{t('appUpdate.confirmBody')}</p>
      </UiModal>
    </>
  );
}