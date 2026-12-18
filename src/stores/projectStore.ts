import { recordRuntimeAction } from '@/lib/logger/runtimeEvents';
import { selectProjectThumbnail } from '@/features/project/application/projectThumbnail';
import { logger } from '@/lib/logger';
import { create } from 'zustand';
import { v4 as uuidv4 } from 'uuid';
import type { Viewport } from '@xyflow/react';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import {
  useCanvasStore,
  type CanvasEdge,
  type CanvasHistoryState,
  type CanvasNode,
  type CanvasNodeData,
} from './canvasStore';
import {
  deleteProjectRecord,
  getProjectRecord,
  listProjectSummaries,
  renameProjectRecord,
  createProjectDirs,
  updateProjectViewportRecord,
  upsertProjectRecord,
  type ProjectRecord,
  type ProjectSummaryRecord,
} from '@/commands/projectState';

const DEFAULT_VIEWPORT: Viewport = {
  x: 0,
  y: 0,
  zoom: 1,
};

function createEmptyHistory(): CanvasHistoryState {
  return {
    past: [],
    future: [],
  };
}

const IMAGE_REF_PREFIX = '__img_ref__:';
let openProjectRequestSeq = 0;
const UPSERT_DEBOUNCE_MS = 260;
const VIEWPORT_UPSERT_DEBOUNCE_MS = 280;
const VIEWPORT_EPSILON = 0.001;
const IDLE_PERSIST_TIMEOUT_MS = 1200;
const FALLBACK_IDLE_DELAY_MS = 64;
const MAX_PERSISTED_HISTORY_STEPS = 12;
const MAX_HISTORY_RESTORE_JSON_CHARS = 1_500_000;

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
let persistenceFailureCount = 0;
let pendingCloseFlushes = 0;
const CLOSE_PERSIST_TIMEOUT_MS = 5000;

function trackPersistence(promise: Promise<void>): void {
  activePersistencePromises.add(promise);
  void promise.finally(() => activePersistencePromises.delete(promise));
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

type PersistedProject = Project & {
  imagePool?: string[];
};

function encodeImageReference(
  imageUrl: string | null | undefined,
  imagePool: string[],
  imageIndexMap: Map<string, number>
): string | null | undefined {
  if (typeof imageUrl !== 'string' || imageUrl.length === 0) {
    return imageUrl;
  }

  const existingIndex = imageIndexMap.get(imageUrl);
  if (typeof existingIndex === 'number') {
    return `${IMAGE_REF_PREFIX}${existingIndex}`;
  }

  const nextIndex = imagePool.length;
  imagePool.push(imageUrl);
  imageIndexMap.set(imageUrl, nextIndex);
  return `${IMAGE_REF_PREFIX}${nextIndex}`;
}

function decodeImageReference(
  imageUrl: string | null | undefined,
  imagePool: string[] | undefined
): string | null | undefined {
  if (typeof imageUrl !== 'string' || !imagePool || !imageUrl.startsWith(IMAGE_REF_PREFIX)) {
    return imageUrl;
  }

  const index = Number.parseInt(imageUrl.slice(IMAGE_REF_PREFIX.length), 10);
  if (!Number.isFinite(index) || index < 0) {
    return imageUrl;
  }

  return imagePool[index] ?? null;
}

function mapNodeImageReferences(
  nodes: CanvasNode[],
  mapImageUrl: (imageUrl: string | null | undefined) => string | null | undefined
): CanvasNode[] {
  const imageFields = ['imageUrl', 'previewImageUrl', 'referenceImageUrl', 'imagePreviewBlockedFor'];
  function mapFields(data: Record<string, unknown>) {
    const mapped = { ...data };
    for (const field of imageFields) {
      if (field in data) mapped[field] = mapImageUrl(data[field] as string | null | undefined) ?? null;
    }
    return mapped;
  }

  return nodes.map(node => {
    const data = mapFields(node.data);
    if (Array.isArray(data.frames)) {
      data.frames = data.frames.map(frame =>
        frame && typeof frame === 'object' ? mapFields(frame) : frame
      );
    }
    return { ...node, data: data as CanvasNodeData };
  });
}

function mapHistoryImageReferences(
  history: CanvasHistoryState,
  mapImageUrl: (imageUrl: string | null | undefined) => string | null | undefined
): CanvasHistoryState {
  return {
    past: history.past.map((snapshot) => ({
      ...snapshot,
      nodes: mapNodeImageReferences(snapshot.nodes, mapImageUrl),
    })),
    future: history.future.map((snapshot) => ({
      ...snapshot,
      nodes: mapNodeImageReferences(snapshot.nodes, mapImageUrl),
    })),
  };
}

export function sanitizeProjectNodesForPersistence(nodes: CanvasNode[]): CanvasNode[] {
  return nodes.map((node) => {
    if (node.type !== CANVAS_NODE_TYPES.textGeneration) {
      return node;
    }
    const data = { ...node.data } as Record<string, unknown>;
    delete data.isGenerating;
    delete data.generationError;
    delete data.generationErrorDetails;
    return { ...node, data: data as CanvasNodeData };
  });
}

function sanitizeProjectHistoryForPersistence(history: CanvasHistoryState): CanvasHistoryState {
  return {
    past: history.past.map((snapshot) => ({
      ...snapshot,
      nodes: sanitizeProjectNodesForPersistence(snapshot.nodes),
    })),
    future: history.future.map((snapshot) => ({
      ...snapshot,
      nodes: sanitizeProjectNodesForPersistence(snapshot.nodes),
    })),
  };
}

function trimHistoryForPersistence(history: CanvasHistoryState): CanvasHistoryState {
  return {
    past: history.past.slice(-MAX_PERSISTED_HISTORY_STEPS),
    future: history.future.slice(-MAX_PERSISTED_HISTORY_STEPS),
  };
}

interface EncodedHistory {
  source: CanvasHistoryState;
  pastJson: string;
  futureJson: string;
  imagePool: string[];
  imageIndexMap: Map<string, number>;
}

// Typing and generation progress change nodes without pushing a history step,
// so reuse the encoded history instead of re-serializing every snapshot.
let encodedHistoryCache: EncodedHistory | null = null;

function encodeHistoryForPersistence(history: CanvasHistoryState): EncodedHistory {
  if (encodedHistoryCache?.source === history) {
    return encodedHistoryCache;
  }

  const imagePool: string[] = [];
  const imageIndexMap = new Map<string, number>();
  // Trim before encoding so discarded snapshots do not retain images in the pool.
  const encodedHistory = mapHistoryImageReferences(
    sanitizeProjectHistoryForPersistence(trimHistoryForPersistence(history)),
    (imageUrl) => encodeImageReference(imageUrl, imagePool, imageIndexMap)
  );
  encodedHistoryCache = {
    source: history,
    pastJson: JSON.stringify(encodedHistory.past),
    futureJson: JSON.stringify(encodedHistory.future),
    imagePool,
    imageIndexMap,
  };
  return encodedHistoryCache;
}

function decodeProject(project: PersistedProject): Project {
  const decode = (imageUrl: string | null | undefined) =>
    decodeImageReference(imageUrl, project.imagePool);

  return {
    ...project,
    nodes: mapNodeImageReferences(project.nodes, decode),
    history: mapHistoryImageReferences(project.history, decode),
  };
}

function safeParseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function extractImagePoolFromHistoryJson(historyJson: string): string[] {
  const imagePoolKey = '"imagePool"';
  const keyIndex = historyJson.indexOf(imagePoolKey);
  if (keyIndex < 0) {
    return [];
  }

  const arrayStart = historyJson.indexOf('[', keyIndex + imagePoolKey.length);
  if (arrayStart < 0) {
    return [];
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let arrayEnd = -1;

  for (let index = arrayStart; index < historyJson.length; index += 1) {
    const char = historyJson[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '[') {
      depth += 1;
      continue;
    }

    if (char === ']') {
      depth -= 1;
      if (depth === 0) {
        arrayEnd = index;
        break;
      }
    }
  }

  if (arrayEnd < 0) {
    return [];
  }

  const rawArrayJson = historyJson.slice(arrayStart, arrayEnd + 1);
  const parsed = safeParseJson<unknown>(rawArrayJson, []);
  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed.filter((item): item is string => typeof item === 'string');
}

function toProjectSummary(record: ProjectSummaryRecord): ProjectSummary {
  return {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    nodeCount: record.nodeCount,
    thumbnailUrl: record.thumbnailUrl ?? null,
  };
}

function toProjectRecord(project: Project): ProjectRecord {
  const thumbnailUrl = selectProjectThumbnail(project.nodes);
  const encodedHistory = encodeHistoryForPersistence(project.history);
  const imagePool = [...encodedHistory.imagePool];
  const imageIndexMap = new Map(encodedHistory.imageIndexMap);
  const persistedNodes = mapNodeImageReferences(
    sanitizeProjectNodesForPersistence(project.nodes),
    (imageUrl) => encodeImageReference(imageUrl, imagePool, imageIndexMap)
  );

  return {
    id: project.id,
    name: project.name,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    nodeCount: project.nodeCount,
    thumbnailUrl,
    nodesJson: JSON.stringify(persistedNodes),
    edgesJson: JSON.stringify(project.edges),
    viewportJson: JSON.stringify(project.viewport),
    historyJson: `{"past":${encodedHistory.pastJson},"future":${encodedHistory.futureJson},"imagePool":${JSON.stringify(imagePool)}}`,
  };
}

function fromProjectRecord(record: ProjectRecord): Project {
  const parsedNodes = safeParseJson<CanvasNode[]>(record.nodesJson, []);
  const parsedEdges = safeParseJson<CanvasEdge[]>(record.edgesJson, []);
  const parsedViewport = safeParseJson<Viewport>(record.viewportJson, DEFAULT_VIEWPORT);
  const shouldRestoreHistory = record.historyJson.length <= MAX_HISTORY_RESTORE_JSON_CHARS;
  const extractedImagePool = extractImagePoolFromHistoryJson(record.historyJson);
  const parsedHistoryPayload = shouldRestoreHistory
    ? safeParseJson<{
        past?: CanvasHistoryState['past'];
        future?: CanvasHistoryState['future'];
        imagePool?: string[];
      }>(record.historyJson, {})
    : {};

  if (!shouldRestoreHistory) {
    logger.warn(
      `Skip restoring oversized history payload (${record.historyJson.length} chars) for project ${record.id}`
    );
  }

  const parsedHistory = {
    past: parsedHistoryPayload.past ?? [],
    future: parsedHistoryPayload.future ?? [],
  };

  const persistedProject: PersistedProject = {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    nodeCount: record.nodeCount,
    thumbnailUrl: record.thumbnailUrl ?? null,
    nodes: parsedNodes,
    edges: parsedEdges,
    viewport: parsedViewport ?? DEFAULT_VIEWPORT,
    history: parsedHistory,
    imagePool: parsedHistoryPayload.imagePool ?? extractedImagePool,
  };

  const decodedProject = decodeProject(persistedProject);
  return {
    ...decodedProject,
    nodeCount: parsedNodes.length,
    viewport: decodedProject.viewport ?? DEFAULT_VIEWPORT,
    history: decodedProject.history ?? createEmptyHistory(),
  };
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

interface FlushProjectUpsertOptions {
  bypassIdle?: boolean;
}

function flushProjectUpsert(projectId: string, options?: FlushProjectUpsertOptions): void {
  if (
    deletingProjectIds.has(projectId)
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
        if (useProjectStore.getState().persistError?.projectId === projectId) {
          useProjectStore.setState({ persistError: null });
        }
      }
    } catch (error) {
      persistenceFailureCount += 1;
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
    deletingProjectIds.has(projectId)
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
  persistError: { projectId: string; message: string } | null;
  retryCurrentProjectPersist: () => void;
  isHydrated: boolean;
  isOpeningProject: boolean;

  hydrate: () => Promise<void>;
  createProject: (name: string) => string;
  deleteProject: (id: string) => void;
  renameProject: (id: string, name: string) => void;
  safeMode: boolean;
  openProject: (id: string, mode?: 'safe') => void;
  enterRecoveredProject: (id: string, nodes: CanvasNode[]) => void;
  closeProject: () => void;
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
      });
    } catch (error) {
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

  deleteProject: (id) => {
    openProjectRequestSeq += 1;
    set((state) => ({
      projects: state.projects.filter((project) => project.id !== id),
      persistError: state.persistError?.projectId === id ? null : state.persistError,
      safeMode: state.safeMode && state.currentProjectId !== id,
      currentProjectId: state.currentProjectId === id ? null : state.currentProjectId,
      currentProject: state.currentProject?.id === id ? null : state.currentProject,
      isOpeningProject: false,
    }));

    persistProjectDelete(id);
  },

  renameProject: (id, name) => {
    const now = Date.now();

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

    const nextCurrentProject = get().currentProject?.id === id ? get().currentProject : null;
    if (nextCurrentProject) {
      persistProject(nextCurrentProject, { immediate: true });
      return;
    }

    void renameProjectRecord(id, name, now).catch((error) => {
      logger.error('Failed to rename project record', error);
    });
  },

  openProject: (id, mode) => {
    recordRuntimeAction(mode === 'safe' ? 'safe-open' : 'project-open');
    const reqSeq = ++openProjectRequestSeq;
    useCanvasStore.getState().closeImageViewer();
    set({ isOpeningProject: true });

    void (async () => {
      try {
        const record = await getProjectRecord(id);
        if (reqSeq !== openProjectRequestSeq) {
          return;
        }
        if (!record) {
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
    })();
  },

  enterRecoveredProject: (id, nodes) => {
    const { currentProject, safeMode } = get();
    if (!safeMode || currentProject?.id !== id) return;
    // The previous canvas stays in memory after navigating home. Never mount its media before recovery.
    useCanvasStore.getState().setCanvasData(nodes, currentProject.edges, currentProject.history);
    useCanvasStore.getState().setViewportState(currentProject.viewport);
    set({ currentProject: { ...currentProject, nodes }, safeMode: false });
  },

  closeProject: () => {
    recordRuntimeAction('project-close');
    openProjectRequestSeq += 1;
    useCanvasStore.getState().closeImageViewer();
    const { currentProjectId, currentProject } = get();
    let persistedSummary: ProjectSummary | null = null;

    // The recovery screen never mounts the canvas. Its store can still belong to a different project.
    if (!get().safeMode && currentProjectId && currentProject && currentProject.id === currentProjectId) {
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
    clearQueuedViewportUpsert(currentProjectId);
  },
}));
