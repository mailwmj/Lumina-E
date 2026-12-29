import '@fontsource-variable/inter';
import './theme.css';
import './chrome.css';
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
import { connectHost, openStudioProject } from './host';
import { CanvasError } from './http';
import { connectProjectSync } from './projectSync';
import { ProjectStatus } from './ProjectStatus';
import { lockSession, webSession } from './session';

function CatalogStatus() {
  const { t } = useTranslation();
  const ready = useStore(webSession, state => state.status === 'ready');
  useEffect(() => webSession.subscribe(({ status }) => {
    if (status === 'changed') useManagedCatalogStore.getState().clear();
  }), []);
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
    <div role="alert" className="studio-notice">
      {t('studio.catalogFailed')}
      <UiButton size="sm" onClick={() => void refresh()}>{t('studio.retry')}</UiButton>
    </div>
  );
}

function initialProjectId() {
  return new URLSearchParams(location.search).get('p');
}

function LoadingWorkspace({ openSettings }: Pick<ReturnType<typeof useAppShell>, 'openSettings'>) {
  const closeProject = useProjectStore(state => state.closeProject);
  return (
    <fieldset disabled className="flex h-full min-w-0 flex-col">
      {initialProjectId() ? (
        <>
          <TitleBar onSettingsClick={openSettings} showBackButton onBackClick={closeProject} />
          <main aria-busy="true" className="canvas-surface flex-1" />
        </>
      ) : (
        <ProjectManager onSettingsClick={openSettings} />
      )}
    </fieldset>
  );
}

function Workspace({ openSettings, dialogs }: ReturnType<typeof useAppShell>) {
  const version = useProjectStore(state => state.canvasVersion);
  const initial = useRef(false);
  const [ready, setReady] = useState(false);
  const currentProjectId = useProjectStore(state => state.currentProjectId);
  const safeMode = useProjectStore(state => state.safeMode);
  const closeProject = useProjectStore(state => state.closeProject);
  const isHydrated = useProjectStore(state => state.isHydrated);
  const hydrate = useProjectStore(state => state.hydrate);
  useEffect(connectProjectSync, []);
  useEffect(() => {
    if (initial.current) return;
    initial.current = true;
    void hydrate().then(async () => {
      const id = initialProjectId();
      if (id) await openStudioProject(id);
      setReady(true);
    });
  }, [hydrate]);
  useEffect(() => {
    if (ready) return connectHost();
  }, [ready]);

  if (!ready && !currentProjectId && initialProjectId()) {
    return <LoadingWorkspace openSettings={openSettings} />;
  }

  return (
    <ReactFlowProvider>
      <div className="flex h-full w-full flex-col bg-bg-dark">
        {currentProjectId && (
          <TitleBar onSettingsClick={openSettings} showBackButton onBackClick={closeProject} />
        )}
        {isHydrated && <ProjectStatus />}
        <CatalogStatus />
        <main className="relative min-h-0 flex-1 overflow-hidden">
          {currentProjectId ? (
            safeMode ? <ProjectRecovery key={currentProjectId} /> : <Canvas key={currentProjectId + version} />
          ) : (
            <ProjectManager onSettingsClick={openSettings} />
          )}
        </main>
        {dialogs}
      </div>
    </ReactFlowProvider>
  );
}

type NoticeStatus = Exclude<ReturnType<typeof webSession.getState>['status'], 'idle' | 'ready'>;

function SessionNotice({ status }: { status: NoticeStatus }) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} onCancel={event => event.preventDefault()}
      onKeyDown={event => event.stopPropagation()} onPaste={event => event.stopPropagation()}
      aria-labelledby="session-message" className="ui-panel ui-dialog studio-dialog session-notice">
      <p id="session-message" role="status">{t(`studio.${status}`)}</p>
      <div className="mt-5 flex items-center justify-center gap-4">
        {status === 'changed' ? (
          <UiButton variant="primary" onClick={() => location.replace('/studio/')}>{t('studio.reload')}</UiButton>
        ) : (
          <>
            {status === 'expired' && (
              <a className="text-accent-ink" href="/login" target="_blank" rel="noopener">
                {t('studio.signIn')}
              </a>
            )}
            {status !== 'unavailable' && (
              <UiButton variant="primary" onClick={() => void managedRestore()}>{t('studio.retry')}</UiButton>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}

export default function Studio() {
  useEffect(() => {
    if (window.parent !== window) return;
    const id = initialProjectId();
    location.replace(id ? '/canvas?' + new URLSearchParams({ p: id }) : '/canvas');
  }, []);
  return window.parent === window ? null : <EmbeddedStudio />;
}

function EmbeddedStudio() {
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
      {!initialized && (status === 'idle' || status === 'ready') && <LoadingWorkspace openSettings={shell.openSettings} />}
      {status !== 'idle' && status !== 'ready' && <SessionNotice status={status} />}
    </>
  );
}
