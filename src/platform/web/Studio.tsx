import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { managedRestore } from '@/commands/managed';
import { TitleBar } from '@/components/TitleBar';
import { UiButton } from '@/components/ui';
import { Canvas } from '@/features/canvas/Canvas';
import { ProjectManager } from '@/features/project/ProjectManager';
import { ProjectRecovery } from '@/features/project/ProjectRecovery';
import { useProjectStore } from '@/stores/projectStore';
import { usePromptTemplateStore } from '@/stores/promptTemplateStore';
import { useAppShell } from '@/useAppShell';
import { supportsCommand } from '@/platform/runtime';
import { lockSession, webSession } from './session';

const projectsEnabled = supportsCommand('list_project_summaries');

function Workspace() {
  const { t } = useTranslation();
  const { openSettings, dialogs } = useAppShell();
  const [preview, setPreview] = useState(false);
  const currentProjectId = useProjectStore(state => state.currentProjectId);
  const safeMode = useProjectStore(state => state.safeMode);
  const closeProject = useProjectStore(state => state.closeProject);
  const isHydrated = useProjectStore(state => state.isHydrated);
  const hydrate = useProjectStore(state => state.hydrate);
  useEffect(() => {
    if (projectsEnabled) void hydrate();
  }, [hydrate]);

  if (projectsEnabled && !isHydrated) return <div role="status">{t('common.loading')}</div>;
  return (
    <ReactFlowProvider>
      <div className="flex h-full w-full flex-col bg-bg-dark">
        <TitleBar
          onSettingsClick={openSettings}
          showBackButton={preview || Boolean(currentProjectId)}
          onBackClick={preview ? () => setPreview(false) : closeProject}
          contextTitle={preview ? t('studio.previewTitle') : undefined}
        />
        <main className="relative min-h-0 flex-1 overflow-hidden">
          {currentProjectId || preview ? (
            safeMode ? <ProjectRecovery key={currentProjectId} /> : <Canvas key={currentProjectId} />
          ) : (
            <ProjectManager onPreview={projectsEnabled ? undefined : () => setPreview(true)} />
          )}
        </main>
        {dialogs}
      </div>
    </ReactFlowProvider>
  );
}

function SessionNotice() {
  const { t } = useTranslation();
  const status = useStore(webSession, state => state.status);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} onCancel={event => event.preventDefault()}
      onKeyDown={event => event.stopPropagation()} onPaste={event => event.stopPropagation()}
      className="ui-panel m-auto max-w-md rounded-2xl border p-8 text-center text-sm leading-relaxed text-text-dark backdrop:bg-bg-dark">
      <p role="status">{status === 'idle' ? t('common.loading') : t(`studio.${status}`)}</p>
      {status !== 'idle' && (
        <div className="mt-5 flex items-center justify-center gap-4">
          {status === 'changed' ? (
            <UiButton variant="primary" onClick={() => location.reload()}>{t('studio.reload')}</UiButton>
          ) : (
            <>
              <a className="text-accent-ink" href="/" target="_blank" rel="noopener">
                {t('studio.back')}
              </a>
              {status !== 'unavailable' && (
                <UiButton variant="primary" onClick={() => void managedRestore()}>{t('studio.retry')}</UiButton>
              )}
            </>
          )}
        </div>
      )}
    </dialog>
  );
}

export default function Studio() {
  const { session, organizationId, status } = useStore(webSession);
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    const check = () => { void managedRestore(); };
    const visible = () => { if (!document.hidden) check(); };
    const authChanged = (event: StorageEvent) => {
      if (event.key !== 'pic-agent:production-auth-epoch' && event.key !== null) return;
      if (webSession.getState().session) lockSession();
      check();
    };
    check();
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('storage', authChanged);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('storage', authChanged);
    };
  }, []);

  useEffect(() => {
    if (initialized || status !== 'ready' || !session || !organizationId) return;
    const persist = usePromptTemplateStore.persist;
    const scope = [organizationId, session.account.user_id].map(encodeURIComponent).join(':');
    persist.setOptions({ name: `studio:${scope}:prompt-template-storage` });
    void persist.rehydrate();
    setInitialized(true);
  }, [initialized, session, organizationId, status]);

  return (
    <>
      {initialized && <div className="h-full" hidden={status !== 'ready'}><Workspace /></div>}
      {status !== 'ready' && <SessionNotice />}
    </>
  );
}
