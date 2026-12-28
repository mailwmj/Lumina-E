import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { UiButton } from '@/components/ui';
import { pendingImports } from '@/features/canvas/application/canvasPersistFlush';
import { useProjectStore } from '@/stores/projectStore';
import { projectNotice } from './commands/projects';
import { resolveConflict } from './projectSync';
import { webSession } from './session';

function Conflict({ deleted, importing }: { deleted: boolean; importing: boolean }) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.focus();
    return () => element.close();
  }, []);
  async function choose(action: 'reload' | 'copy') {
    setBusy(true);
    try {
      await resolveConflict(action);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="conflict-title" onCancel={event => event.preventDefault()}
      onKeyDown={event => event.stopPropagation()} onPaste={event => event.stopPropagation()}
      className="ui-panel m-auto max-w-md rounded-2xl border p-6 text-sm leading-relaxed text-text-dark backdrop:bg-black/50">
      <h2 id="conflict-title" className="mb-3 text-base font-semibold">{t(deleted ? 'studio.deleted' : 'studio.conflict')}</h2>
      {!deleted && <p>{t('studio.choices')}</p>}
      {failed && <p className="mt-3 text-danger" role="alert">{t('studio.loadFailed')}</p>}
      {importing && <p role="status">{t('studio.importing')}</p>}
      <div className="mt-6 flex flex-wrap justify-end gap-3">
        {!deleted && <UiButton disabled={busy || importing} onClick={() => void choose('reload')}>{t('studio.load')}</UiButton>}
        <UiButton variant="primary" disabled={busy || importing} onClick={() => void choose('copy')}>{t('studio.copy')}</UiButton>
      </div>
    </dialog>
  );
}

export function ProjectStatus() {
  const { t } = useTranslation();
  const error = useProjectStore(state => state.persistError);
  const actionError = useProjectStore(state => state.projectActionError);
  const retry = useProjectStore(state => state.retryCurrentProjectPersist);
  const ready = useStore(webSession, state => state.status === 'ready');
  const missing = useStore(projectNotice, state => state.missing);
  const importing = useStore(pendingImports, state => state.count > 0);
  if (!ready) return null;
  if (error?.conflict) return <Conflict deleted={error.status === 404} importing={importing} />;
  if (!error && !missing && !actionError && !importing) return null;
  const failure = error?.status === 413 ? 'studio.tooLarge' : error?.retryable ? 'studio.retrying' : 'studio.saveFailed';
  return (
    <div role="alert" className="flex items-center justify-center gap-3 bg-surface-dark px-4 py-2 text-sm text-text-dark">
      {error ? (
        <>
          <span>{t(failure)}</span>
          <UiButton size="sm" onClick={retry}>{t('project.retrySave')}</UiButton>
        </>
      ) : actionError || missing ? (
        <>
          <span>{actionError ? t('studio.actionFailed') : t('studio.missing', { count: missing })}</span>
          <UiButton size="sm" onClick={() => actionError
            ? useProjectStore.setState({ projectActionError: false })
            : projectNotice.setState({ missing: 0 })}>{t('common.close')}</UiButton>
        </>
      ) : t('studio.importing')}
    </div>
  );
}
