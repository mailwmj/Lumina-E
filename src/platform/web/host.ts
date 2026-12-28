import { pendingCanvas } from '@/features/canvas/application/canvasPersistFlush';
import { useProjectStore } from '@/stores/projectStore';
import { flushProject } from './projectSync';
import { webSession } from './session';

export async function openStudioProject(id: string) {
  const state = useProjectStore.getState();
  if (!state.projects.some(project => project.id === id)) return;
  await state.openProject(id);
  if (!useProjectStore.getState().currentProjectId) useProjectStore.setState({ projectActionError: true });
}

export function connectHost() {
  const { parent, location } = window;
  let last: { projectId: string | null; unsaved: boolean } | undefined;
  function report() {
    const { currentProjectId: projectId } = useProjectStore.getState();
    const { imports, scheduled, writing } = pendingCanvas.getState();
    const unsaved = imports > 0 || scheduled || writing;
    if (last?.projectId === projectId && last.unsaved === unsaved) return;
    last = { projectId, unsaved };
    parent.postMessage({ type: 'studio:state', ...last }, location.origin);
  }

  async function open(id: string | null) {
    const state = useProjectStore.getState();
    if (webSession.getState().status === 'ready' && state.currentProjectId !== id) {
      if (id === null) await state.closeProject();
      else await openStudioProject(id);
    }
    // A failed close leaves the original project open. Restore its address in the shell.
    if (useProjectStore.getState().currentProjectId !== id) {
      last = undefined;
      report();
    }
  }

  function receive(event: MessageEvent) {
    if (event.origin !== location.origin || event.source !== parent) return;
    const data = event.data;
    if (data?.type === 'studio:open' && (data.projectId === null || typeof data.projectId === 'string')) {
      void open(data.projectId);
    } else if (data?.type === 'studio:visible' && data.visible === false) {
      flushProject();
      document.querySelectorAll<HTMLMediaElement>('audio, video').forEach(media => media.pause());
    }
  }

  const stopProjects = useProjectStore.subscribe(report);
  const stopPending = pendingCanvas.subscribe(report);
  window.addEventListener('message', receive);
  report();
  return () => {
    stopProjects();
    stopPending();
    window.removeEventListener('message', receive);
  };
}
