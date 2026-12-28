import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from 'i18next';
import zh from '../../src/i18n/locales/zh.json';
import { FakeCanvas } from './fakeCanvas';

const nativeFetch = fetch;
let api: FakeCanvas;
const cleanups: (() => void)[] = [];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const posts = () => api.requests.filter(req => req.method === 'POST');
const puts = () => api.requests.filter(req => req.method === 'PUT');
const path = (id: string) => '/projects/' + id;
const detail = async (id: string) => (await api.fetch('/api/canvas' + path(id), {
  headers: { 'X-Canvas-Actor': api.actor },
})).json();

beforeEach(async () => {
  await i18n.init({ lng: 'zh', resources: { zh: { translation: zh } } });
  api = new FakeCanvas();
  vi.useFakeTimers();
  vi.stubGlobal('fetch', (url, init) => String(url).startsWith('data:') ? nativeFetch(url, init) : api.fetch(url, init));
  vi.stubGlobal('window', Object.assign(new EventTarget(), { localStorage: { getItem: () => null, setItem: vi.fn() } }));
  vi.stubGlobal('document', new EventTarget());
});
afterEach(() => {
  cleanups.splice(0).forEach(stop => stop());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function tab() {
  vi.resetModules();
  vi.doMock('@/platform/runtime', () => ({
    isDesktop: () => false, supportsCommand: () => true, preferenceKey: (key: string) => 'studio:' + key,
  }));
  vi.doMock('@tauri-apps/api/core', () => import('@/platform/web/core'));
  const session = await import('@/platform/web/session');
  await session.restoreSession();
  const store = await import('@/stores/projectStore');
  const state = store.useProjectStore.getState;
  await state().hydrate();
  const sync = await import('@/platform/web/projectSync');
  cleanups.push(sync.connectProjectSync());
  const { projectNotice } = await import('@/platform/web/commands/projects');
  const records = await import('@/commands/projectState');
  const images = await import('@/commands/image');
  const edit = (label: string, data = {}) => state().saveCurrentProject([{
    id: label, type: 'uploadNode', position: { x: 0, y: 0 }, data: { imageUrl: null, ...data },
  }], []);
  return { state, edit, projectNotice, ...store, ...session, ...sync, ...records, ...images };
}

async function create() {
  const a = await tab();
  const id = a.state().createProject('First');
  expect(await a.flushAllPendingPersists()).toBe(true);
  return { a, id };
}

it.each([false, true])('holds image paste across first save (503 = %s)', async fail => {
  const a = await tab();
  const gate = api.hold('PUT /projects/*', fail ? { status: 503 } : {});
  const id = a.state().createProject('Paste');
  await gate.started;
  const paste = a.prepareNodeImageBinary(png, 1024, id);
  await vi.advanceTimersByTimeAsync(0);
  expect(posts()).toHaveLength(0);
  gate.release();
  if (fail) {
    expect(await a.flushAllPendingPersists()).toBe(false);
    expect(posts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
  }
  const image = await paste;
  expect(posts()).toHaveLength(1);
  expect(image.imagePath).toMatch(/^\/api\/canvas\/assets\/.+\/content$/);
  expect(await a.createImagePreview(image.imagePath)).toMatchObject({ aspectRatio: '1:1', sourceHasAlpha: true });
  expect(await a.autoSaveImageToProject(image.imagePath, id)).toBe(image.imagePath);
  expect(posts()).toHaveLength(1);
});

it('coalesces five edits while another write is in flight and restores history and viewport', async () => {
  const { a, id } = await create();
  const gate = api.hold('PUT ' + path(id));
  a.edit('base');
  const flushed = a.flushAllPendingPersists();
  await gate.started;
  const history = { past: [{ nodes: a.state().currentProject!.nodes, edges: [] }], future: [] };
  const edges = [{ id: 'edge', source: 'base', target: '4' }];
  const viewport = { x: 10, y: 24, zoom: 1.5 };
  for (let i = 0; i < 5; i++) {
    a.state().saveCurrentProject([...history.past[0].nodes, { ...history.past[0].nodes[0], id: String(i) }], edges, viewport, history);
  }
  gate.release();
  expect(await flushed).toBe(true);
  expect(await Promise.all(puts().map(async req => (await req.json()).baseRevision))).toEqual([null, 1, 2]);
  const b = await tab();
  await b.state().openProject(id);
  expect(b.state().currentProject).toMatchObject({ nodes: [{ id: 'base' }, { id: '4' }], edges, viewport, history });
});

async function conflict() {
  const { a, id } = await create();
  const image = await a.prepareNodeImageBinary(png, 1024, id);
  const b = await tab();
  await b.state().openProject(id);
  b.edit('B');
  expect(await b.flushAllPendingPersists()).toBe(true);
  const { listProjectSummaries } = a;
  await listProjectSummaries();
  a.state().saveCurrentProjectViewport({ x: 1, y: 2, zoom: 1 });
  expect(await a.flushAllPendingPersists()).toBe(true);
  const gate = api.hold('PUT ' + path(id));
  a.edit('A');
  const saving = a.flushAllPendingPersists();
  await gate.started;
  a.edit('latest', { imageUrl: image.imagePath, isGenerating: true, generationJobId: 'job', videoRequestId: 'request', relayJobId: 'relay' });
  gate.release();
  expect(await saving).toBe(false);
  expect(a.state().persistError?.conflict).toBe(true);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('B');
  return { a, b, id, image };
}

it('reloads the winner and never resends queued changes or accepts a stale read', async () => {
  const { a, b, id } = await conflict();
  const count = puts().length;
  const gate = api.hold('GET ' + path(id));
  const late = a.getProjectRecord(id);
  await gate.started;
  await a.resolveConflict('reload');
  expect(a.state().currentProject!.nodes[0].id).toBe('B');
  await vi.advanceTimersByTimeAsync(10000);
  expect(puts()).toHaveLength(count);
  b.edit('B2');
  expect(await b.flushAllPendingPersists()).toBe(true);
  gate.release();
  await late;
  a.edit('A2');
  expect(await a.flushAllPendingPersists()).toBe(false);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('B2');
});

it('saves the latest conflict snapshot separately, retains the pooled image and clears running jobs', async () => {
  const { a, id, image } = await conflict();
  await a.resolveConflict('copy');
  expect(await a.flushAllPendingPersists()).toBe(true);
  const copy = a.state().currentProject!;
  expect(copy.id).not.toBe(id);
  expect(copy.nodes[0]).toMatchObject({ id: 'latest', data: {
    isGenerating: false, generationJobId: null, relayJobId: null, videoRequestId: null,
  } });
  expect(JSON.parse((await detail(copy.id)).historyJson).imagePool).toContain(image.imagePath);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('B');
  await a.state().deleteProject(id);
  expect((await api.fetch(image.imagePath)).ok).toBe(true);
});

it.each([{ disconnect: true }, { status: 503 }])('keeps the canvas on failed close and retries without an edit %j', async fault => {
  const { a, id } = await create();
  const gate = api.hold('PUT ' + path(id), fault);
  a.edit('draft');
  const closing = a.state().closeProject();
  await gate.started;
  expect(a.state().currentProjectId).toBe(id);
  a.edit('latest');
  gate.release();
  await closing;
  expect(a.state().currentProjectId).toBe(id);
  expect(await a.flushAllPendingPersists()).toBe(false);
  const leave = new Event('beforeunload', { cancelable: true });
  Object.defineProperty(leave, 'returnValue', { writable: true });
  window.dispatchEvent(leave);
  expect(leave.defaultPrevented).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('latest');
  await a.state().closeProject();
  expect(a.state().currentProjectId).toBeNull();
});

it('resumes 401 only for the same actor without another edit or focus-triggered saves', async () => {
  const { a, id } = await create();
  api.next('PUT ' + path(id), { status: 401 });
  a.edit('draft');
  expect(await a.flushAllPendingPersists()).toBe(false);
  expect(a.webSession.getState().status).toBe('expired');
  expect(a.state().currentProject!.nodes[0].id).toBe('draft');
  await a.restoreSession();
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('draft');
  await a.restoreSession();
  await vi.advanceTimersByTimeAsync(5000);
  expect(puts()).toHaveLength(3);
});

it.each(['user', 'organization'] as const)('prevents retries and save-as under a changed %s', async key => {
  const { a, id } = await conflict();
  api.session[key].id = 'new';
  await a.resolveConflict('copy');
  await a.flushAllPendingPersists();
  expect(a.webSession.getState().status).toBe('expired');
  await a.restoreSession();
  expect(a.webSession.getState().status).toBe('changed');
  const count = puts().length;
  await a.resolveConflict('copy');
  a.state().retryCurrentProjectPersist();
  await vi.advanceTimersByTimeAsync(10000);
  expect(puts()).toHaveLength(count);
  expect(await detail(id)).toMatchObject({ code: 'not_found' });
  expect(await (await api.fetch('/api/canvas/projects', { headers: { 'X-Canvas-Actor': api.actor } })).json()).toEqual({ items: [] });
});

it('uses metadata and local references only, validates video duration and reports missing assets', async () => {
  const { a, id } = await create();
  const { importVideoReference } = await import('@/commands/media');
  const { validateVideoMedia } = await import('@/features/canvas/application/videoMediaLimits');
  const video = await importVideoReference(new File([readFileSync(new URL('mock.mp4', import.meta.url))], 'sample.mp4'), id, 'videos');
  const request = { videos: [video], audios: [] };
  await validateVideoMedia(request, { video_max_ms: 15000 }, key => key);
  await expect(validateVideoMedia(request, { video_max_ms: 100 }, key => key)).rejects.toThrow('clipMax');
  await expect(a.persistImageSource('https://example.org/outside.png', id)).rejects.toThrow(/外站|external/i);
  const data = 'data:image/png;base64,' + png.toString('base64');
  const image = await a.persistImageSource(data, id);
  expect(await a.createImageDisplayTiers(image)).toMatchObject({ topWidth: 1, topHeight: 1 });
  await a.deleteProjectUploadFile(id, image);
  a.edit('removed', { imageUrl: image });
  expect(await a.flushAllPendingPersists()).toBe(true);
  expect(a.projectNotice.getState().missing).toBe(1);
});

it('locks on 401 even if a focus check replaced the session during the save', async () => {
  const { a, id } = await create();
  const gate = api.hold('PUT ' + path(id), { status: 401 });
  a.edit('not confirmed');
  const saved = a.flushAllPendingPersists();
  await gate.started;
  await a.restoreSession();
  expect(puts()).toHaveLength(2);
  gate.release();
  expect(await saved).toBe(false);
  expect(a.webSession.getState().status).toBe('expired');
  await a.restoreSession();
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('not confirmed');
});

it('waits past the desktop close deadline and includes edits made while waiting', async () => {
  const { a, id } = await create();
  const gate = api.hold('PUT ' + path(id));
  a.edit('initial');
  const closing = a.state().closeProject();
  await gate.started;
  await vi.advanceTimersByTimeAsync(6000);
  a.edit('during close');
  gate.release();
  await closing;
  expect(a.state().currentProjectId).toBeNull();
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('during close');
});

it('keeps a failed viewport patch separate and resumes the latest viewport online', async () => {
  const { a, id } = await create();
  api.next('PATCH ' + path(id), { disconnect: true });
  a.state().saveCurrentProjectViewport({ x: 1, y: 1, zoom: 1 });
  expect(await a.flushAllPendingPersists()).toBe(false);
  const latest = { x: 20, y: 30, zoom: 1.25 };
  a.state().saveCurrentProjectViewport(latest);
  await a.state().openProject(id);
  expect(a.state().currentProject!.viewport).toEqual(latest);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(0);
  const record = await detail(id);
  expect(record.revision).toBe(1);
  expect(JSON.parse(record.viewportJson)).toEqual(latest);
});

it('flushes the canvas timer on hide and pauses a lost response before another writer can be overwritten', async () => {
  const { a, id } = await create();
  const { registerCanvasPersistFlush } = await import('@/features/canvas/application/canvasPersistFlush');
  const stop = registerCanvasPersistFlush(() => a.edit('hidden'));
  api.next('PUT ' + path(id), { loseResponse: true });
  Object.assign(document, { hidden: true });
  document.dispatchEvent(new Event('visibilitychange'));
  stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(a.state().persistError?.retryable).toBe(true);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('hidden');
  const b = await tab();
  await b.state().openProject(id);
  b.edit('other');
  await b.flushAllPendingPersists();
  await vi.advanceTimersByTimeAsync(2000);
  expect(a.state().persistError?.conflict).toBe(true);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('other');
});

it('prevents reopening a project during deletion, and a failed delete leaves it available', async () => {
  const { a, id } = await create();
  await a.state().closeProject();
  const gate = api.hold('DELETE ' + path(id), { status: 503 });
  const deleting = a.state().deleteProject(id);
  await gate.started;
  await a.state().openProject(id);
  expect(a.state().currentProjectId).toBeNull();
  gate.release();
  await deleting;
  expect(a.state().projectActionError).toBe(true);
  await a.state().openProject(id);
  expect(a.state().currentProjectId).toBe(id);
});

it('does not let a delayed list rename issue a full snapshot against an open editor', async () => {
  const { a, id } = await create();
  await a.state().closeProject();
  const gate = api.hold('PATCH ' + path(id));
  const rename = a.state().renameProject(id, 'Renamed');
  await gate.started;
  await a.state().openProject(id);
  gate.release();
  await rename;
  await a.flushAllPendingPersists();
  expect(puts()).toHaveLength(1);
  expect(a.state().currentProject!.name).toBe('Renamed');
});

it.each([false, true])('recovers a lost PUT response (later edit = %s)', async laterEdit => {
  const { a, id } = await create();
  api.next('PUT ' + path(id), { loseResponse: true });
  a.edit('saved');
  expect(await a.flushAllPendingPersists()).toBe(false);
  if (laterEdit) a.edit('newer');

  await vi.advanceTimersByTimeAsync(40000);
  expect(a.state().persistError).toBeNull();
  expect(a.hasPendingPersists()).toBe(false);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe(laterEdit ? 'newer' : 'saved');
  await a.prepareNodeImageBinary(png, 1024, id);
  expect(posts()).toHaveLength(1);
});

it('keeps the first upload waiting across a lost creation response', async () => {
  const a = await tab();
  const gate = api.hold('PUT /projects/*', { loseResponse: true });
  const id = a.state().createProject('Paste');
  await gate.started;
  const paste = Promise.allSettled([a.prepareNodeImageBinary(png, 1024, id)]);
  gate.release();
  expect(await a.flushAllPendingPersists()).toBe(false);
  expect(posts()).toHaveLength(0);
  a.edit('latest');
  await vi.advanceTimersByTimeAsync(40000);
  expect(a.state().persistError).toBeNull();
  expect(await paste).toMatchObject([{ status: 'fulfilled' }]);
  expect(posts()).toHaveLength(1);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('latest');
});

it.each(['first', 'second'])('reconciles two unknown writes when the %s reached storage', async landed => {
  const { a, id } = await create();
  api.next('PUT ' + path(id), landed === 'first' ? { loseResponse: true } : { status: 503 });
  api.next('PUT ' + path(id), { loseResponse: true });
  a.edit('first');
  expect(await a.flushAllPendingPersists()).toBe(false);
  a.edit('second');
  await vi.advanceTimersByTimeAsync(1000);
  expect(a.state().persistError?.retryable).toBe(true);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe(landed);
  a.edit('third');
  await vi.advanceTimersByTimeAsync(2000);
  expect(a.state().persistError).toBeNull();
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('third');
});

it.each([{ disconnect: true }, { status: 404 }])('retries a failed conflict check %j without losing edits', async fault => {
  const { a, id } = await create();
  api.next('PUT ' + path(id), { loseResponse: true });
  a.edit('saved');
  expect(await a.flushAllPendingPersists()).toBe(false);
  api.next('GET ' + path(id), fault);
  await vi.advanceTimersByTimeAsync(1000);
  expect(a.state().persistError).toMatchObject({ conflict: false, retryable: true });
  a.edit('latest');
  await vi.advanceTimersByTimeAsync(2000);
  expect(a.state().persistError).toBeNull();
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('latest');
});

it('ignores rename and viewport patches when matching the lost snapshot', async () => {
  const { a, id } = await create();
  api.next('PUT ' + path(id), { loseResponse: true });
  a.edit('original');
  expect(await a.flushAllPendingPersists()).toBe(false);
  await a.renameProjectRecord(id, 'Changed', Date.now());
  await a.updateProjectViewportRecord(id, JSON.stringify({ x: 21, y: 12, zoom: 2 }));
  a.edit('updated');
  await vi.advanceTimersByTimeAsync(1000);
  expect(a.state().persistError).toBeNull();
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('updated');
});

it.each(['PUT', 'PATCH'])('resets retry backoff only after a successful %s', async method => {
  const { a, id } = await create();
  const write = method + ' ' + path(id);
  const edit = (n: number) => method === 'PUT'
    ? a.edit(String(n))
    : a.state().saveCurrentProjectViewport({ x: n, y: 0, zoom: 1 });
  const writes = () => api.requests.filter(r => r.method === method).length;
  api.next(write, { status: 503 });
  api.next(write, { status: 503 });
  edit(1);
  expect(await a.flushAllPendingPersists()).toBe(false);
  const initial = writes();
  await vi.advanceTimersByTimeAsync(2999);
  expect(writes()).toBe(initial + 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(a.state().persistError).toBeNull();

  api.next(write, { disconnect: true });
  edit(2);
  expect(await a.flushAllPendingPersists()).toBe(false);
  await vi.advanceTimersByTimeAsync(999);
  expect(writes()).toBe(initial + 3);
  await vi.advanceTimersByTimeAsync(1);
  expect(writes()).toBe(initial + 4);
  expect(a.state().persistError).toBeNull();
});

it.each(['nodes', 'edges', 'history', 'revision'])('keeps a real conflict when only %s differs', async difference => {
  const { a, id } = await create();
  api.next('PUT ' + path(id), difference === 'revision' ? { loseResponse: true } : { disconnect: true });
  a.edit('candidate');
  expect(await a.flushAllPendingPersists()).toBe(false);

  const b = await tab();
  await b.state().openProject(id);
  b.edit(difference === 'nodes' ? 'other' : 'candidate');
  const { nodes } = b.state().currentProject!;
  if (difference === 'edges') {
    b.state().saveCurrentProject(nodes, [{ id: 'e', source: 'candidate', target: 'target' }]);
  }
  if (difference === 'history') {
    b.state().saveCurrentProject(nodes, [], undefined, { past: [{ nodes: [], edges: [] }], future: [] });
  }
  expect(await b.flushAllPendingPersists()).toBe(true);
  const winner = await detail(id);
  a.edit('unsaved');
  await vi.advanceTimersByTimeAsync(40000);
  expect(a.state().persistError).toMatchObject({ status: 409, conflict: true });
  expect(a.state().currentProject!.nodes[0].id).toBe('unsaved');
  expect(await detail(id)).toEqual(winner);
});

it('does not resume a write while the session is locked during the check', async () => {
  const { a, id } = await create();
  api.next('PUT ' + path(id), { loseResponse: true });
  a.edit('saved');
  expect(await a.flushAllPendingPersists()).toBe(false);
  a.edit('pending');
  const gate = api.hold('GET ' + path(id));
  await vi.advanceTimersByTimeAsync(1000);
  await gate.started;
  a.lockSession();
  const count = puts().length;
  gate.release();
  await vi.advanceTimersByTimeAsync(40000);
  expect(puts()).toHaveLength(count);
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('saved');
  await a.restoreSession();
  await a.flushAllPendingPersists();
  expect(JSON.parse((await detail(id)).nodesJson)[0].id).toBe('pending');
});

it('reports failed saves to the host, refuses to close and clears unsaved after automatic recovery', async () => {
  const { a, id } = await create();
  const origin = 'https://pic.test';
  const postMessage = vi.fn();
  const parent = { postMessage };
  Object.assign(window, { parent, location: { origin } });
  Object.assign(document, { querySelectorAll: () => [] });
  const { connectHost } = await import('@/platform/web/host');
  cleanups.push(connectHost());
  const send = (data: unknown, source = parent, from = origin) => {
    window.dispatchEvent(Object.assign(new Event('message'), { data, source, origin: from }));
  };
  const reported = (unsaved: boolean) => expect(postMessage).toHaveBeenLastCalledWith(
    { type: 'studio:state', projectId: id, unsaved }, origin);
  reported(false);
  api.next('PUT ' + path(id), { status: 503 });
  a.edit('draft');
  reported(true);
  const hide = { type: 'studio:visible', visible: false };
  send(hide, { postMessage: vi.fn() });
  send(hide, parent, 'https://other.test');
  expect(puts()).toHaveLength(1);
  send(hide);
  await vi.advanceTimersByTimeAsync(0);
  expect(puts()).toHaveLength(2);
  send({ type: 'studio:open', projectId: null });
  await vi.advanceTimersByTimeAsync(0);
  expect(a.state().currentProjectId).toBe(id);
  reported(true);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(0);
  expect((await detail(id)).nodesJson).toContain('draft');
  reported(false);
});
