import { recordRuntimeAction } from '@/lib/logger/runtimeEvents';
import { selectProjectThumbnail } from '@/features/project/application/projectThumbnail';
import { logger } from '@/lib/logger';
import { create } from 'zustand';
import { v4 as uuidv4 } from 'uuid';
import type { Viewport } from '@xyflow/react';
import { isDesktop } from '@/platform/runtime';
import { flushCanvasPersist, hasPendingImports, pendingCanvas } from '@/features/canvas/application/canvasPersistFlush';
import { DEFAULT_VIEWPORT, createEmptyHistory, fromProjectRecord, toProjectRecord, toProjectSummary } from './projectCodec';
export { sanitizeProjectNodesForPersistence } from './projectCodec';
import {
  useCanvasStore,
  type CanvasEdge,
  type CanvasHistoryState,
  type CanvasNode,
} from './canvasStore';
import {
  deleteProjectRecord,
  getProjectRecord,
  listProjectSummaries,
  renameProjectRecord,
  createProjectDirs,
  updateProjectViewportRecord,
  upsertProjectRecord,
} from '@/commands/projectState';

let openProjectRequestSeq = 0;
export const projectNavigationVersion = () => openProjectRequestSeq;
const UPSERT_DEBOUNCE_MS = 260;
const VIEWPORT_UPSERT_DEBOUNCE_MS = 280;
const VIEWPORT_EPSILON = 0.001;
const IDLE_PERSIST_TIMEOUT_MS = 1200;
const FALLBACK_IDLE_DELAY_MS = 64;
const queuedProjectUpserts = new Map<string, Project>();
const projectUpsertTimers = new Map<string, ReturnType<typeof setTimeout>>();
const projectUpsertsInFlight = new Set<string>();
const idleProjectFlushes = new Map<string, () => void>();
const immediateProjectUpserts = new Set<string>();
const queuedViewportUpserts = new Map<string, string>();
const viewportUpsertTimers = new Map<string, ReturnType<typeof setTimeout>>();
const viewportUpsertsInFlight = new Set<string>();
const deletingProjectIds = new Set<string>();
const projectDeletesInFlight = new Set<string>();
const activePersistencePromises = new Set<Promise<void>>();
// The queue may coalesce edits. Only a successful full write acknowledges its node snapshot.
const savedNodes = new WeakSet<CanvasNode[]>();

export function confirmedProjectNodes() {
  const project = useProjectStore.getState().currentProject;
  return project && savedNodes.has(project.nodes) ? project.nodes : [];
}

let persistenceFailureCount = 0;
let pendingCloseFlushes = 0;
const CLOSE_PERSIST_TIMEOUT_MS = 5000;

function trackPersistence(promise: Promise<void>): void {
  activePersistencePromises.add(promise);
  void promise.finally(() => {
    activePersistencePromises.delete(promise);
    if (!isDesktop()) pendingCanvas.setState({ writing: hasPendingPersists() });
  });
}

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  nodeCount: number;
  thumbnailUrl?: string | null;
}

export interface Project extends ProjectSummary {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: Viewport;
  history: CanvasHistoryState;
}

interface PersistProjectOptions {
  immediate?: boolean;
  debounceMs?: number;
}

interface PersistViewportOptions {
  immediate?: boolean;
  debounceMs?: number;
}

function scheduleIdlePersist(task: () => void): void {
  const idleHost = globalThis as typeof globalThis & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  };

  if (typeof idleHost.requestIdleCallback === 'function') {
    idleHost.requestIdleCallback(task, { timeout: IDLE_PERSIST_TIMEOUT_MS });
    return;
  }

  setTimeout(task, FALLBACK_IDLE_DELAY_MS);
}

function hasViewportMeaningfulDelta(current: Viewport, next: Viewport): boolean {
  return (
    Math.abs(current.x - next.x) > VIEWPORT_EPSILON ||
    Math.abs(current.y - next.y) > VIEWPORT_EPSILON ||
    Math.abs(current.zoom - next.zoom) > VIEWPORT_EPSILON
  );
}

function normalizeViewport(viewport: Viewport): Viewport {
  return {
    x: Number(viewport.x.toFixed(2)),
    y: Number(viewport.y.toFixed(2)),
    zoom: Number(viewport.zoom.toFixed(4)),
  };
}

function clearQueuedProjectUpsert(projectId: string): void {
  const timer = projectUpsertTimers.get(projectId);
  if (timer) {
    clearTimeout(timer);
    projectUpsertTimers.delete(projectId);
  }
  queuedProjectUpserts.delete(projectId);
  immediateProjectUpserts.delete(projectId);
}

function clearQueuedViewportUpsert(projectId: string): void {
  const timer = viewportUpsertTimers.get(projectId);
  if (timer) {
    clearTimeout(timer);
    viewportUpsertTimers.delete(projectId);
  }
  queuedViewportUpserts.delete(projectId);
}

function paused(id: string) {
  return !isDesktop() && useProjectStore.getState().persistError?.projectId === id;
}

function pausePersistence(projectId: string, error: unknown) {
  const cause = error as { status?: number; retryable?: boolean };
  useProjectStore.setState({
    persistError: {
      projectId, message: String(error), conflict: cause.status === 409 || cause.status === 404,
      retryable: cause.retryable, status: cause.status,
    },
  });
}

export function hasPendingPersists() {
  return queuedProjectUpserts.size > 0 || queuedViewportUpserts.size > 0
    || projectUpsertsInFlight.size > 0 || viewportUpsertsInFlight.size > 0;
}

interface FlushProjectUpsertOptions {
  bypassIdle?: boolean;
}

function flushProjectUpsert(projectId: string, options?: FlushProjectUpsertOptions): void {
  if (
    paused(projectId)
    || deletingProjectIds.has(projectId)
    || projectUpsertsInFlight.has(projectId)
    || viewportUpsertsInFlight.has(projectId)
  ) {
    return;
  }

  const project = queuedProjectUpserts.get(projectId);
  if (!project) {
    return;
  }

  queuedProjectUpserts.delete(projectId);
  const bypassIdle = immediateProjectUpserts.delete(projectId)
    || options?.bypassIdle
    || pendingCloseFlushes > 0;
  projectUpsertsInFlight.add(projectId);

  const settle = () => {
    projectUpsertsInFlight.delete(projectId);

    if (deletingProjectIds.has(projectId)) {
      flushProjectDelete(projectId);
      return;
    }

    if (queuedProjectUpserts.has(projectId)) {
      flushProjectUpsert(projectId);
    } else {
      flushViewportUpsert(projectId);
    }
  };

  const executePersist = async () => {
    try {
      if (!deletingProjectIds.has(projectId)) {
        await upsertProjectRecord(toProjectRecord(project));
        if (!isDesktop()) savedNodes.add(project.nodes);
        if (useProjectStore.getState().persistError?.projectId === projectId) {
          useProjectStore.setState({ persistError: null });
        }
      }
    } catch (error) {
      persistenceFailureCount += 1;
      if (!isDesktop()) {
        if (!queuedProjectUpserts.has(projectId)) queuedProjectUpserts.set(projectId, project);
        pausePersistence(projectId, error);
        return;
      }
      logger.error('Failed to persist project record', error);
      if (useProjectStore.getState().currentProjectId === projectId) {
        useProjectStore.setState({
          persistError: { projectId, message: error instanceof Error ? error.message : String(error) },
        });
      }
    } finally {
      settle();
    }
  };

  if (bypassIdle) {
    trackPersistence(executePersist());
    return;
  }

  let started = false;
  const runIdlePersist = () => {
    if (started) return;
    started = true;
    idleProjectFlushes.delete(projectId);
    trackPersistence(executePersist());
  };
  idleProjectFlushes.set(projectId, runIdlePersist);
  scheduleIdlePersist(runIdlePersist);
}

function queueProjectUpsert(project: Project, options?: PersistProjectOptions): void {
  const projectId = project.id;
  if (deletingProjectIds.has(projectId)) {
    return;
  }
  queuedProjectUpserts.set(projectId, project);
  if (!isDesktop()) pendingCanvas.setState({ writing: true });
  if (options?.immediate) immediateProjectUpserts.add(projectId);

  const existingTimer = projectUpsertTimers.get(projectId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    projectUpsertTimers.delete(projectId);
  }

  const debounceMs = options?.immediate ? 0 : (options?.debounceMs ?? UPSERT_DEBOUNCE_MS);
  if (debounceMs <= 0) {
    flushProjectUpsert(projectId, { bypassIdle: true });
    return;
  }

  const timer = setTimeout(() => {
    projectUpsertTimers.delete(projectId);
    flushProjectUpsert(projectId);
  }, debounceMs);
  projectUpsertTimers.set(projectId, timer);
}

function persistProject(project: Project, options?: PersistProjectOptions): void {
  clearQueuedViewportUpsert(project.id);
  queueProjectUpsert(project, options);
}

function flushViewportUpsert(projectId: string): void {
  // Full snapshots include a viewport. Serialize both channels per project,
  // including snapshots waiting for idle time, so older writes cannot win.
  if (
    paused(projectId)
    || deletingProjectIds.has(projectId)
    || viewportUpsertsInFlight.has(projectId)
    || projectUpsertsInFlight.has(projectId)
    || queuedProjectUpserts.has(projectId)
  ) {
    return;
  }

  const viewportJson = queuedViewportUpserts.get(projectId);
  if (typeof viewportJson !== 'string') {
    return;
  }

  queuedViewportUpserts.delete(projectId);
  viewportUpsertsInFlight.add(projectId);

  const persistPromise = updateProjectViewportRecord(projectId, viewportJson)
    .catch((error) => {
      persistenceFailureCount += 1;
      if (!isDesktop()) {
        if (!queuedProjectUpserts.has(projectId) && !queuedViewportUpserts.has(projectId)) {
          queuedViewportUpserts.set(projectId, viewportJson);
        }
        pausePersistence(projectId, error);
        return;
      }
      logger.error('Failed to persist project viewport', error);
    })
    .finally(() => {
      viewportUpsertsInFlight.delete(projectId);

      if (deletingProjectIds.has(projectId)) {
        flushProjectDelete(projectId);
        return;
      }

      if (queuedProjectUpserts.has(projectId)) {
        flushProjectUpsert(projectId);
      } else if (queuedViewportUpserts.has(projectId)) {
        flushViewportUpsert(projectId);
      }
    });
  trackPersistence(persistPromise);
}

async function flushPendingWrites(): Promise<boolean> {
  const failureCountAtStart = persistenceFailureCount;
  const deadline = Date.now() + CLOSE_PERSIST_TIMEOUT_MS;

  while (true) {
    if (!isDesktop() && useProjectStore.getState().persistError) return false;
    const projectIds = new Set([
      ...queuedProjectUpserts.keys(),
      ...queuedViewportUpserts.keys(),
      ...projectUpsertsInFlight,
      ...viewportUpsertsInFlight,
      ...idleProjectFlushes.keys(),
    ]);

    for (const projectId of projectIds) {
      const projectTimer = projectUpsertTimers.get(projectId);
      if (projectTimer) {
        clearTimeout(projectTimer);
        projectUpsertTimers.delete(projectId);
      }
      const viewportTimer = viewportUpsertTimers.get(projectId);
      if (viewportTimer) {
        clearTimeout(viewportTimer);
        viewportUpsertTimers.delete(projectId);
      }

      if (idleProjectFlushes.has(projectId)) {
        idleProjectFlushes.get(projectId)?.();
      } else if (queuedProjectUpserts.has(projectId)) {
        flushProjectUpsert(projectId, { bypassIdle: true });
      } else {
        flushViewportUpsert(projectId);
      }
    }

    const pendingPromises = [...activePersistencePromises];
    const hasQueuedWrites = queuedProjectUpserts.size > 0 || queuedViewportUpserts.size > 0;
    if (pendingPromises.length === 0 && !hasQueuedWrites) {
      return persistenceFailureCount === failureCountAtStart;
    }

    // Web requests already have a size-dependent deadline.
    if (!isDesktop()) {
      await Promise.all(pendingPromises);
      continue;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      logger.error('Timed out while flushing pending project persistence');
      return false;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const didTimeout = await Promise.race([
      Promise.all(pendingPromises).then(() => false),
      new Promise<boolean>((resolve) => {
        timeoutId = setTimeout(() => resolve(true), remainingMs);
      }),
    ]);
    if (timeoutId) clearTimeout(timeoutId);
    if (didTimeout) {
      logger.error('Timed out while flushing pending project persistence');
      return false;
    }
  }
}

export function flushAllPendingPersists(): Promise<boolean> {
  pendingCloseFlushes += 1;
  return flushPendingWrites().finally(() => {
    pendingCloseFlushes -= 1;
  });
}

function queueViewportUpsert(
  projectId: string,
  viewport: Viewport,
  options?: PersistViewportOptions
): void {
  if (deletingProjectIds.has(projectId)) {
    return;
  }
  queuedViewportUpserts.set(projectId, JSON.stringify(viewport));
  if (!isDesktop()) pendingCanvas.setState({ writing: true });

  const existingTimer = viewportUpsertTimers.get(projectId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    viewportUpsertTimers.delete(projectId);
  }

  const debounceMs = options?.immediate ? 0 : (options?.debounceMs ?? VIEWPORT_UPSERT_DEBOUNCE_MS);
  if (debounceMs <= 0) {
    flushViewportUpsert(projectId);
    return;
  }

  const timer = setTimeout(() => {
    viewportUpsertTimers.delete(projectId);
    flushViewportUpsert(projectId);
  }, debounceMs);
  viewportUpsertTimers.set(projectId, timer);
}

function flushProjectDelete(projectId: string): void {
  if (
    !deletingProjectIds.has(projectId)
    || projectDeletesInFlight.has(projectId)
    || projectUpsertsInFlight.has(projectId)
    || viewportUpsertsInFlight.has(projectId)
  ) {
    return;
  }

  projectDeletesInFlight.add(projectId);
  void deleteProjectRecord(projectId)
    .catch((error) => {
      logger.error('Failed to delete project record', error);
    })
    .finally(() => {
      projectDeletesInFlight.delete(projectId);
      deletingProjectIds.delete(projectId);
    });
}

function persistProjectDelete(projectId: string): void {
  deletingProjectIds.add(projectId);
  clearQueuedProjectUpsert(projectId);
  clearQueuedViewportUpsert(projectId);
  // Active writes flush this deletion when they settle, without a timeout race.
  flushProjectDelete(projectId);
}

function updateProjectSummary(
  summaries: ProjectSummary[],
  updated: ProjectSummary
): ProjectSummary[] {
  const next = summaries.map((summary) => (summary.id === updated.id ? updated : summary));
  next.sort((a, b) => b.updatedAt - a.updatedAt);
  return next;
}

interface ProjectState {
  projects: ProjectSummary[];
  currentProjectId: string | null;
  currentProject: Project | null;
  persistError: {
    projectId: string;
    message: string;
    conflict?: boolean;
    retryable?: boolean;
    status?: number;
  } | null;
  projectActionError: boolean;
  canvasVersion: number;
  retryCurrentProjectPersist: () => void;
  isHydrated: boolean;
  isOpeningProject: boolean;

  hydrate: () => Promise<void>;
  createProject: (name: string) => string;
  deleteProject: (id: string) => Promise<void>;
  renameProject: (id: string, name: string) => Promise<void>;
  safeMode: boolean;
  openProject: (id: string, mode?: 'safe') => Promise<void>;
  enterRecoveredProject: (id: string, nodes: CanvasNode[]) => void;
  closeProject: () => Promise<void>;
  getCurrentProject: () => Project | null;
  saveCurrentProject: (
    nodes: CanvasNode[],
    edges: CanvasEdge[],
    viewport?: Viewport,
    history?: CanvasHistoryState
  ) => void;
  saveCurrentProjectViewport: (viewport: Viewport) => void;
  cancelPendingViewportPersist: () => void;
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  projects: [],
  projectActionError: false,
  canvasVersion: 0,
  safeMode: false,
  persistError: null,
  currentProjectId: null,
  currentProject: null,
  isHydrated: false,
  isOpeningProject: false,

  hydrate: async () => {
    if (get().isHydrated) {
      return;
    }

    try {
      const records = await listProjectSummaries();
      const projects = records.map(toProjectSummary).sort((a, b) => b.updatedAt - a.updatedAt);
      set({
        projects,
        currentProjectId: null,
        currentProject: null,
        isHydrated: true,
        projectActionError: false,
      });
    } catch (error) {
      if (!isDesktop()) {
        set({ projectActionError: true });
        return;
      }
      logger.error('Failed to hydrate project summaries from SQLite', error);
      set({
        projects: [],
        currentProjectId: null,
        currentProject: null,
        isHydrated: true,
      });
    }
  },

  createProject: (name) => {
    if (!isDesktop() && get().currentProjectId) throw new Error('Close the current project first');
    openProjectRequestSeq += 1;
    const id = uuidv4();
    const now = Date.now();
    const project: Project = {
      id,
      name,
      createdAt: now,
      updatedAt: now,
      nodeCount: 0,
      nodes: [],
      edges: [],
      viewport: DEFAULT_VIEWPORT,
      history: createEmptyHistory(),
    };

    set((state) => ({
      projects: [{ ...project }, ...state.projects],
      persistError: null,
      currentProjectId: id,
      safeMode: false,
      currentProject: project,
      isOpeningProject: false,
    }));
    persistProject(project, { immediate: true });
    void createProjectDirs(id, name).catch((error) => {
      logger.error('Failed to create project directories', error);
    });
    return id;
  },

  deleteProject: async (id) => {
    if (!isDesktop()) {
      if (get().currentProjectId === id || deletingProjectIds.has(id)) return;
      deletingProjectIds.add(id);
      try {
        await deleteProjectRecord(id);
      } catch {
        set({ projectActionError: true });
        return;
      } finally {
        deletingProjectIds.delete(id);
      }
    }
    openProjectRequestSeq += 1;
    set((state) => ({
      projects: state.projects.filter((project) => project.id !== id),
      persistError: state.persistError?.projectId === id ? null : state.persistError,
      safeMode: state.safeMode && state.currentProjectId !== id,
      currentProjectId: state.currentProjectId === id ? null : state.currentProjectId,
      currentProject: state.currentProject?.id === id ? null : state.currentProject,
      isOpeningProject: false,
    }));

    if (isDesktop()) persistProjectDelete(id);
  },

  renameProject: async (id, name) => {
    const now = Date.now();
    const listRename = !isDesktop() && get().currentProjectId !== id;
    if (listRename) {
      try {
        await renameProjectRecord(id, name, now);
      } catch {
        set({ projectActionError: true });
        return;
      }
    }

    set((state) => {
      const projects = state.projects.map((summary) =>
        summary.id === id
          ? {
              ...summary,
              name,
              updatedAt: now,
            }
          : summary
      );

      return {
        projects: projects.sort((a, b) => b.updatedAt - a.updatedAt),
        currentProject:
          state.currentProject?.id === id
            ? {
                ...state.currentProject,
                name,
                updatedAt: now,
              }
            : state.currentProject,
      };
    });

    if (listRename) return;
    const nextCurrentProject = get().currentProject?.id === id ? get().currentProject : null;
    if (nextCurrentProject) {
      persistProject(nextCurrentProject, { immediate: true });
      return;
    }

    void renameProjectRecord(id, name, now).catch((error) => {
      logger.error('Failed to rename project record', error);
    });
  },

  openProject: async (id, mode) => {
    if (!isDesktop() && deletingProjectIds.has(id)) return;
    if (!isDesktop() && get().currentProjectId) {
      await get().closeProject();
      if (get().currentProjectId) return;
    }
    recordRuntimeAction(mode === 'safe' ? 'safe-open' : 'project-open');
    const reqSeq = ++openProjectRequestSeq;
    useCanvasStore.getState().closeImageViewer();
    set({ isOpeningProject: true });

    try {
      const record = await getProjectRecord(id);
      if (reqSeq !== openProjectRequestSeq) {
        return;
      }
      if (!record || (!isDesktop() && deletingProjectIds.has(id))) {
        set({ isOpeningProject: false });
        return;
      }

      const project = fromProjectRecord(record);
      set((state) => ({
        persistError: null,
        currentProjectId: id,
        safeMode: mode === 'safe',
        currentProject: project,
        isOpeningProject: false,
        projects: updateProjectSummary(state.projects, {
          id: project.id,
          name: project.name,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          nodeCount: project.nodeCount,
          thumbnailUrl: project.thumbnailUrl ?? null,
        }),
      }));
    } catch (error) {
      if (reqSeq !== openProjectRequestSeq) {
        return;
      }
      logger.error('Failed to open project', error);
      set({ isOpeningProject: false });
    }
  },

  enterRecoveredProject: (id, nodes) => {
    const { currentProject, safeMode } = get();
    if (!safeMode || currentProject?.id !== id) return;
    // The previous canvas stays in memory after navigating home. Never mount its media before recovery.
    useCanvasStore.getState().setCanvasData(nodes, currentProject.edges, currentProject.history);
    useCanvasStore.getState().setViewportState(currentProject.viewport);
    set({ currentProject: { ...currentProject, nodes }, safeMode: false });
  },

  closeProject: async () => {
    if (!isDesktop()) {
      const seq = ++openProjectRequestSeq;
      do {
        flushCanvasPersist();
        if (hasPendingImports() || !await flushAllPendingPersists()) return;
        if (seq !== openProjectRequestSeq || hasPendingImports()) return;
        flushCanvasPersist();
      } while (hasPendingPersists());
    }
    recordRuntimeAction('project-close');
    openProjectRequestSeq += 1;
    useCanvasStore.getState().closeImageViewer();
    const { currentProjectId, currentProject } = get();
    let persistedSummary: ProjectSummary | null = null;

    // The recovery screen never mounts the canvas. Its store can still belong to a different project.
    if (isDesktop() && !get().safeMode && currentProjectId && currentProject && currentProject.id === currentProjectId) {
      const canvasState = useCanvasStore.getState();
      const nextProject: Project = {
        ...currentProject,
        nodes: canvasState.nodes,
        edges: canvasState.edges,
        viewport: canvasState.currentViewport ?? currentProject.viewport ?? DEFAULT_VIEWPORT,
        history: canvasState.history ?? currentProject.history ?? createEmptyHistory(),
        nodeCount: canvasState.nodes.length,
        updatedAt: Date.now(),
      };

      persistedSummary = {
        id: nextProject.id,
        name: nextProject.name,
        createdAt: nextProject.createdAt,
        updatedAt: nextProject.updatedAt,
        nodeCount: nextProject.nodeCount,
        thumbnailUrl: selectProjectThumbnail(nextProject.nodes),
      };
      persistProject(nextProject, { immediate: true });
    }

    set((state) => ({
      safeMode: false,
      projects: persistedSummary
        ? updateProjectSummary(state.projects, persistedSummary)
        : state.projects,
      persistError: null,
      currentProjectId: null,
      currentProject: null,
      isOpeningProject: false,
    }));
  },

  getCurrentProject: () => {
    const { currentProjectId, currentProject } = get();
    if (!currentProjectId || !currentProject) {
      return null;
    }
    if (currentProject.id !== currentProjectId) {
      return null;
    }
    return currentProject;
  },

  saveCurrentProject: (nodes, edges, viewport, history) => {
    const { currentProjectId, currentProject } = get();
    if (!currentProjectId || !currentProject || currentProject.id !== currentProjectId) {
      return;
    }

    const nextViewport = viewport ?? currentProject.viewport ?? DEFAULT_VIEWPORT;
    const nextHistory = history ?? currentProject.history ?? createEmptyHistory();
    const nextNodeCount = nodes.length;

    const hasViewportChanged =
      currentProject.viewport.x !== nextViewport.x ||
      currentProject.viewport.y !== nextViewport.y ||
      currentProject.viewport.zoom !== nextViewport.zoom;
    const hasChanged =
      currentProject.nodes !== nodes ||
      currentProject.edges !== edges ||
      currentProject.history !== nextHistory ||
      currentProject.nodeCount !== nextNodeCount ||
      hasViewportChanged;
    if (!hasChanged) {
      return;
    }

    const nextProject: Project = {
      ...currentProject,
      nodes,
      edges,
      viewport: nextViewport,
      history: nextHistory,
      nodeCount: nextNodeCount,
      thumbnailUrl: selectProjectThumbnail(nodes),
      updatedAt: Date.now(),
    };

    set((state) => ({
      currentProject: nextProject,
      projects: updateProjectSummary(state.projects, {
        id: nextProject.id,
        name: nextProject.name,
        createdAt: nextProject.createdAt,
        updatedAt: nextProject.updatedAt,
        nodeCount: nextProject.nodeCount,
        thumbnailUrl: selectProjectThumbnail(nextProject.nodes),
      }),
    }));
    persistProject(nextProject);
  },

  retryCurrentProjectPersist: () => {
    if (!isDesktop()) {
      const failure = get().persistError;
      if (!failure || failure.conflict) return;
      flushCanvasPersist();
      set({ persistError: null });
      void flushAllPendingPersists();
      return;
    }
    const project = get().getCurrentProject();
    if (!project) return;
    const canvas = useCanvasStore.getState();
    const snapshot = {
      ...project,
      nodes: canvas.nodes,
      edges: canvas.edges,
      history: canvas.history,
      viewport: canvas.currentViewport ?? project.viewport,
      nodeCount: canvas.nodes.length,
      thumbnailUrl: selectProjectThumbnail(canvas.nodes),
      updatedAt: Date.now(),
    };
    set((state) => ({
      currentProject: snapshot,
      projects: state.projects.map((summary) => summary.id === snapshot.id
        ? { ...summary, thumbnailUrl: snapshot.thumbnailUrl } : summary),
    }));
    persistProject(snapshot, { immediate: true });
  },

  saveCurrentProjectViewport: (viewport) => {
    const { currentProjectId, currentProject } = get();
    if (!currentProjectId || !currentProject || currentProject.id !== currentProjectId) {
      return;
    }

    const nextViewport = normalizeViewport(viewport);
    const hasChanged = hasViewportMeaningfulDelta(currentProject.viewport, nextViewport);
    if (!hasChanged) {
      return;
    }

    const nextProject: Project = {
      ...currentProject,
      viewport: nextViewport,
    };

    set({ currentProject: nextProject });
    queueViewportUpsert(currentProjectId, nextViewport);
  },

  cancelPendingViewportPersist: () => {
    const currentProjectId = get().currentProjectId;
    if (!currentProjectId) {
      return;
    }
    if (isDesktop()) clearQueuedViewportUpsert(currentProjectId);
  },
}));

// A conflict only becomes actionable once the serialized write has settled.
// The mounted canvas is replaced even when the project id stays the same.
export function replaceConflictedProject(project: Project) {
  const state = useProjectStore.getState();
  const id = state.currentProjectId!;
  ++openProjectRequestSeq;
  clearQueuedProjectUpsert(id);
  clearQueuedViewportUpsert(id);
  const summary = toProjectSummary(project);
  useProjectStore.setState({
    persistError: null, currentProjectId: project.id, currentProject: project,
    canvasVersion: state.canvasVersion + 1,
    projects: id === project.id ? updateProjectSummary(state.projects, summary) : [summary, ...state.projects],
  });
  if (id !== project.id) persistProject(project, { immediate: true });
  else pendingCanvas.setState({ writing: hasPendingPersists() });
}
