import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeCanvas } from '../../../tests/web/fakeCanvas';

let api: FakeCanvas;
beforeEach(() => {
  vi.resetModules();
  api = new FakeCanvas();
  vi.stubGlobal('fetch', api.fetch);
});
afterEach(() => vi.unstubAllGlobals());

it('passes raw bytes and options to implementations without wrapping or copying', async () => {
  const { invoke } = await import('./core');
  const { commands } = await import('./commands');
  const handler = vi.fn();
  Object.assign(commands, { prepare_node_image_binary: handler });
  const bytes = new Uint8Array([255, 0, 1]);
  const options = { headers: { 'x-project-id': 'project', 'x-max-preview-dimension': '256', 'x-kind': 'videos' } };
  await invoke('prepare_node_image_binary', bytes, options);
  expect(handler.mock.calls[0][0]).toBe(bytes);
  expect(handler.mock.calls[0][1]).toBe(options);
  await expect(invoke('managed_logout')).rejects.toThrow(/desktopOnly/);
  await expect(invoke('unregistered')).rejects.toThrow(/unregistered/);
  const { listen } = await import('./event');
  expect(await listen('event', vi.fn())).toBeTypeOf('function');
});

it('maps the session, pins the first actor and resumes only after a successful recheck', async () => {
  const { invoke } = await import('./core');
  const { canvasRequest } = await import('./http');
  const { webSession } = await import('./session');
  const states: string[] = [];
  webSession.subscribe(() => states.push(webSession.getState().status));
  expect(await invoke('managed_restore')).toEqual({ account: {
    user_id: api.session.user.id, username: api.session.user.account, display_name: api.session.user.name,
    enterprise_name: api.session.organization.name, must_change_password: false,
  } });
  api.next('GET /projects', { status: 401 });
  await expect(canvasRequest('/projects')).rejects.toMatchObject({ code: 'auth_expired' });
  await expect(canvasRequest('/projects', { method: 'POST' })).rejects.toMatchObject({ code: 'auth_expired' });
  expect(api.requests).toHaveLength(2);
  await invoke('managed_restore');
  await expect(canvasRequest('/projects')).resolves.toEqual({ items: [] });
  expect(states).toEqual(['ready', 'expired', 'ready']);
});

it.each(['user', 'organization'] as const)('blocks writes before and after switching %s', async key => {
  const { restoreSession, webSession } = await import('./session');
  const { canvasRequest } = await import('./http');
  await restoreSession();
  const actor = api.actor;
  api.session[key].id = 'changed';
  await expect(canvasRequest('/projects/x', { method: 'PUT' })).rejects.toMatchObject({ status: 401 });
  expect(api.requests[1].headers.get('X-Canvas-Actor')).toBe(actor);
  await restoreSession();
  expect(webSession.getState().status).toBe('changed');
  await expect(canvasRequest('/projects/y', { method: 'PUT' })).rejects.toMatchObject({ code: 'auth_expired' });
  expect(api.requests).toHaveLength(3);
});

it('keeps the complete relative return URL on initial 401', async () => {
  const { restoreSession } = await import('./session');
  const assign = vi.fn();
  vi.stubGlobal('location', { pathname: '/studio/', search: '?p=a&lang=zh', hash: '#node', assign });
  api.next('GET /api/auth/session', { status: 401 });
  await restoreSession();
  expect(assign).toHaveBeenCalledWith('/login?next=' + encodeURIComponent('/studio/?p=a&lang=zh#node'));
});

it.each([403, false, 500])('handles unavailable and retryable sessions (%s)', async value => {
  const { restoreSession, webSession } = await import('./session');
  if (value === false) api.session.canvas = false;
  else api.next('GET /api/auth/session', { status: value });
  await restoreSession();
  expect(webSession.getState().status).toBe(value === 500 ? 'error' : 'unavailable');
  api.session.canvas = true;
  await restoreSession();
  expect(webSession.getState().status).toBe('ready');
});

it.each([
  [403, 'account_disabled', false], [404, 'source_not_found', false], [409, 'invalid_input', false],
  [413, 'input_too_large', false], [422, 'invalid_input', false], [429, 'rate_limited', true],
  [503, 'control_plane_unavailable', true],
] as const)('classifies HTTP %i without showing server text', async (status, code, retryable) => {
  const { restoreSession } = await import('./session');
  const { canvasRequest } = await import('./http');
  await restoreSession();
  api.next('GET /projects', { status, message: 'private text' });
  const request = canvasRequest('/projects');
  await expect(request).rejects.toMatchObject({ status, code, retryable });
  await expect(request).rejects.not.toThrow(/private text/);
});

it('distinguishes disconnection and deadline while a request is held', async () => {
  const { restoreSession } = await import('./session');
  const { canvasRequest } = await import('./http');
  await restoreSession();
  api.next('GET /projects', { disconnect: true });
  await expect(canvasRequest('/projects')).rejects.toMatchObject({ kind: 'network', retryable: true });
  const gate = api.hold('GET /projects');
  const request = canvasRequest('/projects', { timeoutMs: 10 });
  await gate.started;
  await expect(request).rejects.toMatchObject({ kind: 'timeout', code: 'upstream_timeout' });
  gate.release();
});
