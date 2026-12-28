import { createStore } from 'zustand/vanilla';
import type { ProjectRecord, ProjectSummaryRecord } from '@/commands/projectState';
import type { Handler } from '../commands';
import { canvasRequest, CanvasError, transferTimeout } from '../http';
import { webSession } from '../session';

type Summary = ProjectSummaryRecord & { revision: number };
type Detail = ProjectRecord & { revision: number };
type Saved = { revision: number; updatedAt: number; missingAssetIds: string[] };
type Target = { projectId: string };
const revisions = new Map<string, number>();
const uncertain = new Map<string, Set<string>>();
const reads = new Map<string, symbol>();
const waiters = new Map<string, Set<{ resolve: () => void; reject: (error: unknown) => void }>>();

export const projectNotice = createStore(() => ({ missing: 0 }));

let retryDelay = 1000;

export function nextRetryDelay() {
  const delay = retryDelay;
  retryDelay = Math.min(30000, delay * 2);
  return delay;
}

function finishCreation(id: string, error?: unknown) {
  for (const waiter of waiters.get(id) ?? []) {
    if (error) waiter.reject(error);
    else waiter.resolve();
  }
  waiters.delete(id);
}

export async function waitForProject(projectId: string): Promise<void> {
  const queue = waiters.get(projectId);
  if (queue) return new Promise<void>((resolve, reject) => queue.add({ resolve, reject }));
  if (webSession.getState().status !== 'ready') throw new CanvasError('auth_expired', false, 'locked');
  if (!revisions.has(projectId)) throw new CanvasError('source_not_found', false, 'locked');
}

webSession.subscribe(({ status }) => {
  if (status === 'changed') {
    uncertain.clear();
    for (const id of waiters.keys()) finishCreation(id, new CanvasError('auth_expired', false, 'locked'));
  }
});

function json(method: 'PUT' | 'PATCH', value: object) {
  const body = JSON.stringify(value);
  return { method, body, headers: { 'Content-Type': 'application/json' }, timeoutMs: transferTimeout(new Blob([body]).size) };
}

async function load(id: string) {
  const token = Symbol();
  reads.set(id, token);
  try {
    const { revision, ...record } = await canvasRequest<Detail>(`/projects/${id}`);
    if (reads.get(id) !== token) return null;
    uncertain.delete(id);
    revisions.set(id, revision);
    return record;
  } catch (error) {
    if (error instanceof CanvasError && error.status === 404) return null;
    throw error;
  } finally {
    if (reads.get(id) === token) reads.delete(id);
  }
}

// Name and viewport can be patched independently at the same revision.
function contentKey({ nodesJson, edgesJson, historyJson }: ProjectRecord) {
  return JSON.stringify([nodesJson, edgesJson, historyJson]);
}

async function checkUncertainSave(id: string, baseRevision: number | null, candidates: Set<string>) {
  // Unlike load(), this read must not adopt the server revision before matching.
  let detail: Detail;
  try {
    detail = await canvasRequest<Detail>(`/projects/${id}`);
  } catch (error) {
    if (!(error instanceof CanvasError) || error.retryable || error.kind === 'locked'
      || error.status === 401 || error.status === 403) throw error;
    throw new CanvasError(error.code, true, error.kind);
  }
  if (webSession.getState().status !== 'ready') throw new CanvasError('auth_expired', false, 'locked');
  if (uncertain.get(id) !== candidates || detail.revision !== (baseRevision ?? 0) + 1
    || !candidates.has(contentKey(detail))) return false;

  uncertain.delete(id);
  revisions.set(id, detail.revision);
  finishCreation(id);
  return true;
}

async function put(record: ProjectRecord): Promise<Saved> {
  const { id, createdAt, updatedAt, ...snapshot } = record;
  const baseRevision = revisions.get(id) ?? null;
  try {
    return await canvasRequest<Saved>(`/projects/${id}`, json('PUT', {
      ...snapshot, thumbnailUrl: record.thumbnailUrl ?? null, baseRevision,
    }));
  } catch (error) {
    if (!(error instanceof CanvasError) || webSession.getState().status === 'changed') throw error;
    const candidates = uncertain.get(id);
    if (error.kind === 'network' || error.kind === 'timeout' || (error.status ?? 0) >= 500) {
      uncertain.set(id, (candidates ?? new Set<string>()).add(contentKey(record)));
    } else if (error.status === 409 && candidates && await checkUncertainSave(id, baseRevision, candidates)) {
      // The matching set has been consumed. A racing writer still gets a real 409.
      return put(record);
    }
    throw error;
  }
}

async function save(record: ProjectRecord) {
  const { id } = record;
  reads.delete(id);
  if (!revisions.has(id) && !waiters.has(id)) waiters.set(id, new Set());
  try {
    const result = await put(record);
    retryDelay = 1000;
    reads.delete(id);
    uncertain.delete(id);
    revisions.set(id, result.revision);
    finishCreation(id);
    projectNotice.setState({ missing: result.missingAssetIds.length });
  } catch (error) {
    const resumable = error instanceof CanvasError
      && (error.retryable || error.status === 401 || error.status === 403 || error.kind === 'locked');
    if (!resumable || webSession.getState().status === 'changed') {
      uncertain.delete(id);
      finishCreation(id, error);
    }
    throw error;
  }
}

export const projects = {
  list_project_summaries: async () => {
    const { items } = await canvasRequest<{ items: Summary[] }>('/projects');
    return items.map(({ revision, ...item }) => item);
  },
  get_project_record: args => load((args as Target).projectId),
  upsert_project_record: args => save((args as { record: ProjectRecord }).record),
  update_project_viewport_record: async args => {
    const { projectId, viewportJson } = args as Target & { viewportJson: string };
    await canvasRequest(`/projects/${projectId}`, json('PATCH', { viewportJson }));
    retryDelay = 1000;
  },
  rename_project_record: args => {
    const { projectId, name } = args as Target & { name: string };
    return canvasRequest(`/projects/${projectId}`, json('PATCH', { name }));
  },
  delete_project_record: async args => {
    const { projectId } = args as Target;
    await canvasRequest(`/projects/${projectId}`, { method: 'DELETE' });
    reads.delete(projectId);
    uncertain.delete(projectId);
    revisions.delete(projectId);
  },
  create_project_dirs: () => undefined,
} as const satisfies Record<string, Handler>;
