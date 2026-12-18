import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ReactFlowProvider } from '@xyflow/react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { AgentWorkspace } from './features/agent/ui/AgentWorkspace';
import { Loader2 } from './components/ui/icons';
import { TitleBar } from './components/TitleBar';
import { LogPanel } from '@/lib/logger/LogPanel';
import { useLogPanelHotkey } from '@/lib/logger/useLogPanelHotkey';
import { SettingsDialog } from './components/SettingsDialog';
import { GlobalErrorDialog } from './components/GlobalErrorDialog';
import { ProjectRecovery } from './features/project/ProjectRecovery';
import { ProjectManager } from './features/project/ProjectManager';
import { BatchImageCropWorkbench } from './features/batch-image-crop/BatchImageCropWorkbench';
import { listenManagedSessionChanged } from './commands/managed';
import { ChangePasswordPage } from './features/managed/ChangePasswordPage';
import { LoginPage } from './features/managed/LoginPage';
import { useManagedSessionStore } from './features/managed/managedSessionStore';
import { useThemeStore } from './stores/themeStore';
import { flushAllPendingPersists, useProjectStore } from './stores/projectStore';
import { useSettingsStore } from './stores/settingsStore';
import { logger } from '@/lib/logger';
import { AppUpdateNotice } from '@/features/app-update/AppUpdateNotice';
import type { UpdateSettings } from '@/features/app-update/AppUpdateSettings';
import { useAppUpdate } from '@/features/app-update/useAppUpdate';
import { useCanvasStore } from '@/stores/canvasStore';
import { flushCanvasPersist } from '@/features/canvas/application/canvasPersistFlush';
import { flushAgentThreadPersists } from '@/features/agent/application/agentThreadService';
import { createWindowCloseHandler } from '@/application/windowClose';
import {
  subscribeOpenGlobalErrorDialog,
  type GlobalErrorDialogDetail,
} from './features/app/errorDialogEvents';
import {
  subscribeOpenSettingsDialog,
  type OpenSettingsEventDetail,
} from './features/settings/settingsEvents';
import {
  getAccentForeground,
  hexToRgbChannels,
  normalizeAccentColor,
} from './features/settings/application/accentColor';

async function flushBeforeExit() {
  flushCanvasPersist();
  const results = await Promise.all([flushAllPendingPersists(), flushAgentThreadPersists()]);
  return results.every(Boolean);
}

function DesktopApp() {
  const update = useAppUpdate({
    flush: flushBeforeExit,
    activeNodes: () => useProjectStore.getState().currentProjectId === null ? [] : useCanvasStore.getState().nodes,
  });
  return <><AppShell appUpdate={update} /><AppUpdateNotice update={update} /></>;
}

function AppShell({ appUpdate }: { appUpdate?: UpdateSettings }) {
  const { t } = useTranslation();
  useLogPanelHotkey();
  const { theme } = useThemeStore();
  const accentColor = useSettingsStore((state) => state.accentColor);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<OpenSettingsEventDetail>({});
  const [globalError, setGlobalError] = useState<GlobalErrorDialogDetail | null>(null);
  const [activeHomeTool, setActiveHomeTool] = useState<'batch-crop' | null>(null);
  const homeToolBackHandlerRef = useRef<() => void>(() => undefined);
  const beforeWindowCloseRef = useRef<(() => boolean) | null>(null);

  const isHydrated = useProjectStore((state) => state.isHydrated);
  const hydrate = useProjectStore((state) => state.hydrate);
  const currentProjectId = useProjectStore((state) => state.currentProjectId);
  const safeMode = useProjectStore(state => state.safeMode);
  const closeProject = useProjectStore((state) => state.closeProject);
  const managedSession = useManagedSessionStore((state) => state.session);
  const managedStatus = useManagedSessionStore((state) => state.status);
  const restoreManagedSession = useManagedSessionStore((state) => state.restore);
  const handleManagedSessionChanged = useManagedSessionStore((state) => state.handleSessionChanged);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  useEffect(() => {
    const root = document.documentElement;
    const isMac =
      typeof navigator !== 'undefined'
      && /(Mac|iPhone|iPad|iPod)/i.test(`${navigator.platform} ${navigator.userAgent}`);
    root.dataset.platform = isMac ? 'macos' : 'default';
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const normalized = normalizeAccentColor(accentColor);
    root.style.setProperty('--accent', normalized);
    root.style.setProperty('--accent-rgb', hexToRgbChannels(normalized));
    root.style.setProperty('--accent-foreground', getAccentForeground(normalized));
  }, [accentColor]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenManagedSessionChanged((event) => {
      if (!disposed) {
        handleManagedSessionChanged(event);
      }
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    void restoreManagedSession();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handleManagedSessionChanged, restoreManagedSession]);

  useEffect(() => {
    if (!managedSession) {
      setShowSettings(false);
      return;
    }
    if (!managedSession.account.must_change_password) {
      void hydrate();
    }
  }, [hydrate, managedSession]);

  useEffect(() => {
    const unsubscribe = subscribeOpenGlobalErrorDialog((detail) => {
      setGlobalError(detail);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeOpenSettingsDialog((detail) => {
      setSettingsTarget(detail);
      setShowSettings(true);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    let unlisten: (() => void) | undefined;
    const appWindow = getCurrentWindow();
    void appWindow.onCloseRequested(createWindowCloseHandler({
      flush: flushBeforeExit,
      destroy: () => appWindow.destroy(),
      beforeClose: () => beforeWindowCloseRef.current?.() ?? true,
      onFlushFailure: () => logger.error('Window is closing after project persistence failed'),
    })).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof window.setTimeout> | null = null;

    const notifyFrontendReady = async (attempt = 1) => {
      if (cancelled) {
        return;
      }

      try {
        await invoke('frontend_ready');
      } catch (error) {
        if (cancelled) {
          return;
        }

        if (attempt === 1 || attempt % 10 === 0) {
          logger.warn('failed to notify frontend readiness', error);
        }

        const retryDelayMs = Math.min(500, 80 * attempt);
        retryTimer = window.setTimeout(() => {
          void notifyFrontendReady(attempt + 1);
        }, retryDelayMs);
      }
    };

    requestAnimationFrame(() => {
      void notifyFrontendReady();
    });

    return () => {
      cancelled = true;
      if (retryTimer) {
        window.clearTimeout(retryTimer);
      }
    };
  }, []);

  const loading = (
    <div role="status" className="flex h-full items-center justify-center gap-2 bg-bg-dark text-sm text-text-muted">
      <Loader2 className="h-4 w-4 motion-safe:animate-spin" />
      {t('common.loading')}
    </div>
  );

  if (managedStatus === 'idle' || managedStatus === 'restoring') return loading;

  if (!managedSession) {
    return (
      <ReactFlowProvider>
        <div className="flex h-full w-full flex-col bg-bg-dark">
          <TitleBar />
          <main className="relative min-h-0 flex-1 overflow-hidden">
            <LoginPage />
          </main>
        </div>
      </ReactFlowProvider>
    );
  }

  if (managedStatus === 'password_change_required' || managedSession.account.must_change_password) {
    return (
      <ReactFlowProvider>
        <div className="flex h-full w-full flex-col bg-bg-dark">
          <TitleBar />
          <main className="relative min-h-0 flex-1 overflow-hidden">
            <ChangePasswordPage />
          </main>
        </div>
      </ReactFlowProvider>
    );
  }

  if (!isHydrated) return loading;

  return (
    <ReactFlowProvider>
      <div className="w-full h-full flex flex-col bg-bg-dark">
        <TitleBar
          onSettingsClick={() => {
            setSettingsTarget({});
            setShowSettings(true);
          }}
          showBackButton={Boolean(currentProjectId || activeHomeTool)}
          onBackClick={activeHomeTool ? () => homeToolBackHandlerRef.current() : closeProject}
          contextTitle={activeHomeTool ? t('batchCrop.entry') : undefined}
        />

        <main className="relative min-h-0 flex-1 overflow-hidden">
          {currentProjectId ? (
            safeMode ? <ProjectRecovery key={currentProjectId} /> : <AgentWorkspace projectId={currentProjectId} />
          ) : activeHomeTool === 'batch-crop' ? (
            <BatchImageCropWorkbench
              beforeWindowCloseRef={beforeWindowCloseRef}
              backHandlerRef={homeToolBackHandlerRef}
              onExit={() => setActiveHomeTool(null)}
            />
          ) : (
            <ProjectManager onOpenBatchCrop={() => setActiveHomeTool('batch-crop')} />
          )}
        </main>

        <SettingsDialog
          isOpen={showSettings}
          onClose={() => setShowSettings(false)}
          initialCategory={settingsTarget.category}
          appUpdate={appUpdate}
        />
        <GlobalErrorDialog
          isOpen={Boolean(globalError)}
          title={globalError?.title ?? ''}
          message={globalError?.message ?? ''}
          details={globalError?.details}
          copyText={globalError?.copyText}
          onClose={() => setGlobalError(null)}
        />
        {import.meta.env.DEV && <LogPanel />}
      </div>
    </ReactFlowProvider>
  );
}

export default function App() {
  return isTauri() ? <DesktopApp /> : <AppShell />;
}
