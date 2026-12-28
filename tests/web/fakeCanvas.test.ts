import { expect, it } from 'vitest';
import { FakeCanvas } from './fakeCanvas';

it('enforces revisions, reference retention, actor isolation, range reads and lost job responses', async () => {
  const api = new FakeCanvas();
  const send = (method: string, path: string, body?: object) => api.fetch('/api/canvas' + path, {
    method, headers: { 'X-Canvas-Actor': api.actor }, body: body instanceof FormData ? body : JSON.stringify(body),
  });
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const project = { baseRevision: null, name: 'a', nodeCount: 0, nodesJson: '[]', edgesJson: '[]',
    historyJson: '{}', viewportJson: '{}', thumbnailUrl: null };
  const gate = api.hold('PUT /projects/' + first);
  const saved = send('PUT', '/projects/' + first, project);
  await gate.started;
  expect(await (await send('GET', '/projects')).json()).toEqual({ items: [] });
  gate.release();
  expect(await (await saved).json()).toMatchObject({ revision: 1 });
  expect((await send('PUT', '/projects/' + first, project)).status).toBe(409);
  const input = { kind: 'image', modelId: 'mock-image', prompt: 'test', aspectRatio: '1:1', resolution: '1K',
    referenceAssetIds: [], transparentBackground: false, clientRequestId: crypto.randomUUID(), projectId: first };
  api.next('POST /jobs', { loseResponse: true });
  await expect(send('POST', '/jobs', input)).rejects.toThrow();
  const replay = await send('POST', '/jobs', input);
  expect(replay.status).toBe(200);
  expect((await send('POST', '/jobs', { ...input, prompt: 'different' })).status).toBe(409);
  const { id } = await replay.json();
  api.finish(id);
  const { output } = await (await send('GET', '/jobs/' + id)).json();
  const content = '/api/canvas/assets/' + output.assetId + '/content';
  await send('PUT', '/projects/' + second, { ...project, historyJson: JSON.stringify({ imagePool: [content] }) });
  await send('DELETE', '/projects/' + first);
  const response = await api.fetch(content, { headers: { Range: 'bytes=0-3' } });
  expect(response.status).toBe(206);
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([137, 80, 78, 71]);
  const file = new FormData();
  file.append('file', await (await api.fetch(content)).blob(), 'test.png');
  file.append('kind', 'image');
  expect(await (await send('POST', '/projects/' + second + '/assets', file)).json()).toMatchObject({ width: 1024, height: 1024, hasAlpha: false });
  api.session.user.id = 'other';
  expect((await api.fetch(content)).status).toBe(404);
});

it('rejects payloads outside the canvas schema and models the three video modes', async () => {
  const api = new FakeCanvas();
  const headers = { 'X-Canvas-Actor': api.actor, 'content-type': 'application/json' };
  const projectId = crypto.randomUUID();
  const project = { baseRevision: null, name: 'test', nodeCount: 0, nodesJson: '[]', edgesJson: '[]',
    historyJson: '{}', viewportJson: '{}', thumbnailUrl: null };
  const save = (body: unknown) => api.fetch('/api/canvas/projects/' + projectId, { headers, method: 'PUT', body: JSON.stringify(body) });
  expect((await save({ ...project, createdAt: 123 })).status).toBe(422);
  expect((await save(project)).status).toBe(200);
  const input = { kind: 'video', modelId: 'mock-video', mode: 'text', seconds: 5, prompt: 'clip', aspectRatio: '16:9', resolution: '720p',
    imageAssetIds: [], videoAssetIds: [], audioAssetIds: [], clientRequestId: crypto.randomUUID(), projectId };
  const submit = (body: unknown) => api.fetch('/api/canvas/jobs', { headers, method: 'POST', body: JSON.stringify(body) });
  for (const patch of [{ mode: 'frames' }, { mode: 'reference' }, { extra_params: {} }, { aspectRatio: '4:3' }]) {
    expect((await submit({ ...input, ...patch })).status).toBe(422);
  }
  const { id } = await (await submit(input)).json();
  const lookup = '/api/canvas/jobs/by-request/' + input.clientRequestId + '?kind=video&projectId=' + projectId;
  expect(await (await api.fetch(lookup, { headers })).json()).toMatchObject({ id, status: 'running' });
  await api.fetch('/api/canvas/jobs/' + id + '/cancel', { method: 'POST', headers });
  api.finish(id);
  expect(await (await api.fetch(lookup, { headers })).json()).toMatchObject({ status: 'cancelled', output: null });
});

it('returns missing for unreadable inputs and reports lost delivery on lookup, replay and cancel', async () => {
  const api = new FakeCanvas();
  const projectId = crypto.randomUUID();
  const send = async (method: string, path: string, body?: object) => api.fetch('/api/canvas' + path, {
    method, headers: { 'X-Canvas-Actor': api.actor }, body: JSON.stringify(body),
  });
  await send('PUT', '/projects/' + projectId, { baseRevision: null, name: 'a', nodeCount: 0, nodesJson: '[]',
    edgesJson: '[]', historyJson: '{}', viewportJson: '{}', thumbnailUrl: null });
  const request = { kind: 'image', modelId: 'mock-image', prompt: 'test', aspectRatio: '1:1', resolution: '1K',
    referenceAssetIds: [], transparentBackground: false, clientRequestId: crypto.randomUUID(), projectId };
  expect((await send('POST', '/jobs', { ...request, referenceAssetIds: [crypto.randomUUID()] })).status).toBe(404);
  const { id } = await (await send('POST', '/jobs', request)).json();
  api.finish(id);
  await send('DELETE', '/projects/' + projectId);
  for (const response of [await send('GET', '/jobs/' + id), await send('POST', '/jobs', request),
    await send('POST', '/jobs/' + id + '/cancel')]) {
    expect(await response.json()).toMatchObject({ id, status: 'failed', output: null, error: { code: 'source_not_found', retryable: false } });
  }
});

it('matches P1 lookup validation and its two-second video fixture', async () => {
  const api = new FakeCanvas();
  const projectId = crypto.randomUUID();
  const send = async (method: string, path: string, body?: object) => api.fetch('/api/canvas' + path, {
    method, headers: { 'X-Canvas-Actor': api.actor }, body: JSON.stringify(body),
  });
  await send('PUT', '/projects/' + projectId, { baseRevision: null, name: 'p', nodeCount: 0,
    nodesJson: '[]', edgesJson: '[]', historyJson: '{}', viewportJson: '{}', thumbnailUrl: null });
  const clientRequestId = crypto.randomUUID();
  const { id } = await (await send('POST', '/jobs', {
    kind: 'video', modelId: 'mock-video', prompt: 'clip', mode: 'text', seconds: 5,
    aspectRatio: '16:9', resolution: '720p', imageAssetIds: [], videoAssetIds: [], audioAssetIds: [], projectId, clientRequestId,
  })).json();
  api.finish(id);
  const { output } = await (await send('GET', '/jobs/' + id)).json();
  const file = await (await send('GET', '/assets/' + output.assetId + '/content')).blob();
  const { Input, BlobSource, MP4 } = await import('mediabunny');
  const input = new Input({ source: new BlobSource(file), formats: [MP4] });
  try {
    expect(await input.computeDuration()).toBe(2);
  } finally {
    input.dispose();
  }
  const lookup = '/jobs/by-request/' + clientRequestId + '?kind=video&projectId=' + projectId;
  expect((await send('GET', lookup + '&unknown=true')).status).toBe(404);
  expect((await send('GET', '/jobs/' + id + '/cancel')).status).toBe(404);
});
