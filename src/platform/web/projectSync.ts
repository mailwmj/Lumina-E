import { v4 as uuid } from 'uuid';
import i18n from 'i18next';
import { getProjectRecord } from '@/commands/projectState';
import { flushCanvasPersist, hasPendingImports } from '@/features/canvas/application/canvasPersistFlush';
import type { CanvasNode } from '@/stores/canvasStore';
import { fromProjectRecord } from '@/stores/projectCodec';
import {
  flushAllPendingPersists, hasPendingPersists, replaceConflictedProject, useProjectStore,
} from '@/stores/projectStore';
import { nextRetryDelay } from './commands/projects';
import { webSession } from './session';

function clearJobs(nodes: CanvasNode[]) {
  return nodes.map(node => {
    const data = { ...node.data };
    if ('isGenerating' in data) data.isGenerating = false;
    for (const key of ['generationStartedAt', 'generationJobId', 'relayJobId', 'videoRequestId',
      'generationRecoveryState', 'generationNextRetryAt', 'generationRetryError', 'generationSubmitting', 'liveBilling']) {
      if (key in data) data[key] = null;
    }
    return { ...node, data };
  });
}

export async function resolveConflict(action: 'reload' | 'copy') {
  if (webSession.getState().status !== 'ready' || hasPendingImports()) return;
  flushCanvasPersist();
  const { currentProject: project, persistError } = useProjectStore.getState();
  if (!project || !persistError?.conflict) return;

  if (action === 'reload') {
    const record = await getProjectRecord(project.id);
    if (!record) throw new Error('Project no longer available');
    if (useProjectStore.getState().persistError === persistError) {
      replaceConflictedProject(fromProjectRecord(record));
    }
    return;
  }

  const history = (steps: typeof project.history.past) =>
    steps.map(step => ({ ...step, nodes: clearJobs(step.nodes) }));
  const now = Date.now();
  replaceConflictedProject({
    ...project, id: uuid(), name: i18n.t('studio.copyName', { name: project.name }),
    createdAt: now, updatedAt: now, nodes: clearJobs(project.nodes),
    history: { past: history(project.history.past), future: history(project.history.future) },
  });
}

export function flushProject() {
  flushCanvasPersist();
  void flushAllPendingPersists();
}

export function connectProjectSync() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const retry = () => {
    const state = useProjectStore.getState();
    if (webSession.getState().status === 'ready' && state.persistError?.retryable) {
      state.retryCurrentProjectPersist();
    }
  };
  const unsubscribe = useProjectStore.subscribe((state, previous) => {
    if (state.persistError === previous.persistError) return;
    clearTimeout(timer);
    if (state.persistError?.retryable) {
      timer = setTimeout(retry, nextRetryDelay());
    }
  });
  const session = webSession.subscribe((next, prev) => {
    if (next.status === 'ready' && prev.status !== 'ready') {
      useProjectStore.getState().retryCurrentProjectPersist();
    }
  });
  const hidden = () => {
    if (document.hidden) flushProject();
  };
  const leave = (event: BeforeUnloadEvent) => {
    flushCanvasPersist();
    if (!hasPendingPersists() && !hasPendingImports()) return;
    event.preventDefault();
    event.returnValue = true;
  };
  window.addEventListener('online', retry);
  window.addEventListener('beforeunload', leave);
  document.addEventListener('visibilitychange', hidden);
  return () => {
    clearTimeout(timer);
    unsubscribe();
    session();
    window.removeEventListener('online', retry);
    window.removeEventListener('beforeunload', leave);
    document.removeEventListener('visibilitychange', hidden);
  };
}
