import { createStore } from 'zustand/vanilla';
import type { ProjectRecord, ProjectSummaryRecord } from '@/commands/projectState';
import type { Handler } from '../commands';
import { canvasRequest, CanvasError, transferTimeout } from '../http';
import { webSession } from '../session';

type Summary = ProjectSummaryRecord & { revision: number };
type Saved = { revision: number; updatedAt: number; missingAssetIds: string[] };
type Target = { projectId: string };
const revisions = new Map<string, number>();
const reads = new Map<string, symbol>();
const waiters = new Map<string, Set<{ resolve: () => void; reject: (error: unknown) => void }>>();

export const projectNotice = createStore(() => ({ missing: 0 }));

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
    const { revision, ...record } = await canvasRequest<ProjectRecord & { revision: number }>(`/projects/${id}`);
    if (reads.get(id) !== token) return null;
    revisions.set(id, revision);
    return record;
  } catch (error) {
    if (error instanceof CanvasError && error.status === 404) return null;
    throw error;
  } finally {
    if (reads.get(id) === token) reads.delete(id);
  }
}

async function save(record: ProjectRecord) {
  const { id, createdAt, updatedAt, ...snapshot } = record;
  const baseRevision = revisions.get(id) ?? null;
  reads.delete(id);
  if (baseRevision === null && !waiters.has(id)) waiters.set(id, new Set());
  try {
    const result = await canvasRequest<Saved>(`/projects/${id}`, json('PUT', {
      ...snapshot, thumbnailUrl: record.thumbnailUrl ?? null, baseRevision,
    }));
    reads.delete(id);
    revisions.set(id, result.revision);
    finishCreation(id);
    projectNotice.setState({ missing: result.missingAssetIds.length });
  } catch (error) {
    const resumable = error instanceof CanvasError
      && (error.retryable || error.status === 401 || error.status === 403 || error.kind === 'locked');
    if (!resumable || webSession.getState().status === 'changed') {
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
  update_project_viewport_record: args => {
    const { projectId, viewportJson } = args as Target & { viewportJson: string };
    return canvasRequest(`/projects/${projectId}`, json('PATCH', { viewportJson }));
  },
  rename_project_record: args => {
    const { projectId, name } = args as Target & { name: string };
    return canvasRequest(`/projects/${projectId}`, json('PATCH', { name }));
  },
  delete_project_record: async args => {
    const { projectId } = args as Target;
    await canvasRequest(`/projects/${projectId}`, { method: 'DELETE' });
    reads.delete(projectId);
    revisions.delete(projectId);
  },
  create_project_dirs: () => undefined,
} as const satisfies Record<string, Handler>;
