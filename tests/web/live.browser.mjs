// Run against npm run dev:web -- --port 55640. Chrome only reaches the local dev server and FakeCanvas.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { runnerImport } from 'vite';

const { module: { FakeCanvas } } = await runnerImport('./tests/web/fakeCanvas.ts');
const origin = 'http://127.0.0.1:55640';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--disable-background-networking'] });
const cases = { storyboard };
try {
  for (const [name, check] of Object.entries(cases)) {
    if (process.argv[3] && process.argv[3] !== name) continue;
    const api = new FakeCanvas();
    api.live = true;
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 960 } });
    page.on('pageerror', e => console.error(e));
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.route('**/api/**', api.route);
    const projectId = crypto.randomUUID();
    const story = name === 'storyboard';
    const nodes = [{ id: 'source', type: story ? 'storyboardGenNode' : 'imageNode', position: { x: 80, y: 80 },
      width: story ? 620 : 470, height: story ? 620 : 360,
      data: { model: 'studio-art', size: '2K', requestAspectRatio: '1:1', transparentBackground: true,
        ...(story ? { gridRows: 2, gridCols: 2,
          frames: ['晨光', '木椅', '扶手细节', '客厅全景'].map((description, i) => ({ id: String(i), description, referenceIndex: null })),
        } : { prompt: '晨光里的原木餐桌，窗外有一棵树', outputCount: 1 }),
      } }];
    const saved = await api.fetch('/api/canvas/projects/' + projectId, {
      method: 'PUT', headers: { 'X-Canvas-Actor': api.actor },
      body: JSON.stringify({ baseRevision: null, name: '春季画册', thumbnailUrl: null, nodeCount: nodes.length,
        nodesJson: JSON.stringify(nodes), edgesJson: '[]', historyJson: '{"past":[],"future":[]}',
        viewportJson: JSON.stringify({ x: 0, y: 0, zoom: 1 }) }),
    });
    assert.ok(saved.ok);
    const url = '/studio/?p=' + projectId;
    await page.route(origin + '/canvas', route => route.fulfill({
      contentType: 'text/html',
      body: '<style>*{margin:0;border:0}iframe{width:100%;height:100%}</style><iframe src="' + url + '"></iframe>',
    }));
    await page.goto(origin + '/canvas');
    const frame = page.frame({ url: origin + url });
    const button = name => frame.getByRole('button', { name, exact: true });
    const shot = async title => {
      if (process.argv[2]) await page.screenshot({ path: join(process.argv[2], title + '.png'), animations: 'disabled' });
    };
    await frame.locator('.react-flow__pane').waitFor();
    const jobs = () => api.requests.filter(r => r.method === 'POST' && r.url.endsWith('/jobs'));
    try {
      await check({ page, frame, button, api, jobs, shot });
    } catch (error) {
      console.error(await frame.locator('body').innerText());
      throw error;
    }
    await page.close();
    console.log('PASS', name);
  }
} finally {
  await browser.close();
}

async function storyboard({ frame, button, api, jobs, shot }) {
  const gate = api.hold('POST /jobs');
  await button('生成 · ¥0.35').click();
  await Promise.race([gate.started, frame.getByRole('dialog').waitFor().then(async () => {
    throw new Error(await frame.locator('body').innerText());
  })]);
  const input = await jobs()[0].json();
  assert.equal(input.expectedUnitPrice, 3500);
  assert.equal(input.transparentBackground, true);
  assert.equal(input.referenceAssetIds.length, 1);
  const saved = await api.requests.filter(r => r.method === 'PUT').at(-1).json();
  const data = JSON.parse(saved.nodesJson).find(n => n.type === 'exportImageNode').data;
  assert.equal(data.generationJobId, 'request:' + input.projectId + ':' + input.clientRequestId);
  assert.equal(data.generationStoryboardMetadata.frameNotes[1], '木椅');
  gate.release();
  await frame.locator('.react-flow__node-exportImageNode img').first().waitFor();
  assert.equal(api.jobCount, 1);
  assert.equal(api.requests.filter(r => r.method === 'POST' && r.url.endsWith('/assets')).length, 1);
  await shot('storyboard');
}
