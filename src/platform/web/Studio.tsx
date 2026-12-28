import '@fontsource-variable/inter';
import './theme.css';
import './nodes.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { managedRestore } from '@/commands/managed';
import { TitleBar } from '@/components/TitleBar';
import { UiButton } from '@/components/ui';
import { Canvas } from '@/features/canvas/Canvas';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { ProjectManager } from '@/features/project/ProjectManager';
import { ProjectRecovery } from '@/features/project/ProjectRecovery';
import { useProjectStore } from '@/stores/projectStore';
import { usePromptTemplateStore } from '@/stores/promptTemplateStore';
import { listenForThemeChanges } from '@/stores/themeStore';
import { useAppShell } from '@/useAppShell';
import { CanvasError } from './http';
import { connectProjectSync } from './projectSync';
import { ProjectStatus } from './ProjectStatus';
import { lockSession, webSession } from './session';

function updateProjectUrl(id: string | null) {
  const url = new URL(location.href);
  if (id) url.searchParams.set('p', id);
  else url.searchParams.delete('p');
  history.replaceState(history.state, '', url);
}

function CatalogStatus() {
  const { t } = useTranslation();
  const ready = useStore(webSession, state => state.status === 'ready');
  const error = useManagedCatalogStore(state => state.error);
  async function refresh() {
    try {
      await useManagedCatalogStore.getState().load(() => webSession.getState().status === 'ready');
    } catch (failure) {
      // The catalog store exposes the failure without unmounting the project.
      if (!(failure instanceof CanvasError)) throw failure;
    }
  }
  useEffect(() => {
    if (ready && !useManagedCatalogStore.getState().loading) void refresh();
  }, [ready]);
  if (!error || !ready) return null;
  return (
    <div role="alert" className="flex items-center justify-center gap-3 py-2 text-sm text-text-dark">
      {t('studio.catalogFailed')}
      <UiButton size="sm" onClick={() => void refresh()}>{t('studio.retry')}</UiButton>
    </div>
  );
}

function Workspace({ openSettings, dialogs }: ReturnType<typeof useAppShell>) {
  const { t } = useTranslation();
  const version = useProjectStore(state => state.canvasVersion);
  const initial = useRef(false);
  const currentProjectId = useProjectStore(state => state.currentProjectId);
  const safeMode = useProjectStore(state => state.safeMode);
  const closeProject = useProjectStore(state => state.closeProject);
  const isHydrated = useProjectStore(state => state.isHydrated);
  const hydrate = useProjectStore(state => state.hydrate);
  const actionError = useProjectStore(state => state.projectActionError);
  useEffect(connectProjectSync, []);
  useEffect(() => {
    if (initial.current) return;
    initial.current = true;
    void hydrate().then(() => {
      const state = useProjectStore.getState();
      const id = new URLSearchParams(location.search).get('p');
      if (!id || !state.isHydrated) return;
      if (state.projects.some(project => project.id === id)) {
        void state.openProject(id).then(() => {
          if (!useProjectStore.getState().currentProjectId) useProjectStore.setState({ projectActionError: true });
        });
      } else {
        updateProjectUrl(null);
      }
    });
  }, [hydrate]);
  useEffect(() => useProjectStore.subscribe((state, prev) => {
    if (state.currentProjectId === prev.currentProjectId) return;
    updateProjectUrl(state.currentProjectId);
  }), []);

  if (!isHydrated) return actionError ? (
    <div className="flex h-full items-center justify-center gap-3" role="alert">
      {t('studio.actionFailed')}
      <UiButton onClick={() => location.reload()}>{t('studio.reload')}</UiButton>
    </div>
  ) : <div role="status">{t('common.loading')}</div>;
  return (
    <ReactFlowProvider>
      <div className="flex h-full w-full flex-col bg-bg-dark">
        <TitleBar
          onSettingsClick={openSettings}
          showBackButton={Boolean(currentProjectId)}
          onBackClick={closeProject}
        />
        <ProjectStatus />
        <CatalogStatus />
        <main className="relative min-h-0 flex-1 overflow-hidden">
          {currentProjectId ? (
            safeMode ? <ProjectRecovery key={currentProjectId} /> : <Canvas key={currentProjectId + version} />
          ) : (
            <ProjectManager />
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
  const shell = useAppShell();
  useEffect(listenForThemeChanges, []);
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
      {initialized && <div className="h-full" hidden={status !== 'ready'}><Workspace {...shell} /></div>}
      {status !== 'ready' && <SessionNotice />}
    </>
  );
}
