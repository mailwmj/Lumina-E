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
