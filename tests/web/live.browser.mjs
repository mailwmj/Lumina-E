// Run against npm run dev:web -- --port 55640. Chrome only reaches the local dev server and FakeCanvas.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { runnerImport } from 'vite';

const { module: { FakeCanvas } } = await runnerImport('./tests/web/fakeCanvas.ts');
const origin = 'http://127.0.0.1:55640';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--disable-background-networking'] });
const cases = { storyboard, price, partial, cancel, refresh, media, storyQuote, download, declined, overlapping, storyOverlap, paidFetch };
try {
  for (const [name, check] of Object.entries(cases)) {
    if (process.argv[3] && !process.argv.slice(3).includes(name)) continue;
    const api = new FakeCanvas();
    api.live = true;
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 960 } });
    page.on('pageerror', e => console.error(e));
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.route('**/api/**', api.route);
    const projectId = crypto.randomUUID();
    const story = ['storyboard', 'storyQuote', 'download', 'storyOverlap'].includes(name);
    const nodes = [{ id: 'source', type: story ? 'storyboardGenNode' : 'imageNode', position: { x: 80, y: 80 },
      width: story ? 620 : 470, height: story ? 620 : 360,
      data: { model: 'studio-art', size: '2K', requestAspectRatio: '1:1', transparentBackground: true,
        ...(story ? { gridRows: 2, gridCols: 2,
          frames: ['晨光', '木椅', '扶手细节', '客厅全景'].map((description, i) => ({ id: String(i), description, referenceIndex: null })),
        } : { prompt: '晨光里的原木餐桌，窗外有一棵树', outputCount: ['partial', 'declined'].includes(name) ? 4 : 1 }),
      } }];
    if (name === 'download') nodes[0].data.size = '4K';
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
    api.manual = ['cancel', 'refresh', 'declined', 'overlapping', 'storyOverlap', 'paidFetch'].includes(name);
    if (name === 'refresh' || name === 'paidFetch') api.livePhase = 'reconciling';
    await page.goto(origin + '/canvas');
    const frame = page.frame({ url: origin + url });
    const button = name => frame.getByRole('button', { name, exact: true });
    const shot = async title => {
      if (process.argv[2]) await page.screenshot({ path: join(process.argv[2], title + '.png'), animations: 'disabled' });
    };
    await frame.locator('.react-flow__pane').waitFor();
    const jobs = () => api.requests.filter(r => r.method === 'POST' && r.url.endsWith('/jobs'));
    try {
      await check({ page, frame, button, api, jobs, shot, url });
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

async function price({ frame, button, api, jobs, shot }) {
  const generate = button('生成 · ¥0.30');
  await generate.waitFor();
  assert.equal(await generate.getAttribute('title'), '生成 · ¥0.30');
  api.liveModels[0].options.image_prices.generate['2K'] = 4800;
  await generate.click();
  await frame.getByText(/价格已更新，请再次点击生成/).waitFor();
  const next = button('生成 · ¥0.48');
  assert.equal(await next.getAttribute('title'), '生成 · ¥0.48');
  assert.equal(jobs().length, 1);
  assert.equal(api.jobCount, 0);
  await shot('quote');
  await next.click();
  await frame.locator('.react-flow__node-exportImageNode img').first().waitFor();
  assert.equal(api.jobCount, 1);
}

async function partial({ frame, button, api, jobs, shot }) {
  const generate = button('生成 · ¥1.20');
  await generate.waitFor();
  assert.equal(await generate.getAttribute('title'), '生成 · ¥1.20');
  api.next('POST /jobs', { status: 422, code: 'budget_insufficient' });
  await generate.click();
  await frame.getByText(/预算不足/).waitFor();
  const images = frame.locator('.react-flow__node-exportImageNode img');
  await images.nth(2).waitFor();
  assert.equal(api.jobCount, 3);
  const retry = button('补生成 1 张 · ¥0.30');
  await retry.waitFor();
  await shot('partial');
  await retry.click();
  await images.nth(3).waitFor();
  assert.equal(jobs().length, 5);
  assert.equal(api.jobCount, 4);
  assert.equal(await frame.locator('.react-flow__node-exportImageNode').count(), 4);
  await shot('four');
}

async function cancel({ frame, button, api, jobs, shot }) {
  await button('生成 · ¥0.30').click();
  await button('取消生成').click();
  await frame.getByText('已提交，可能仍会扣费').waitFor();
  assert.ok(!api.requests.some(r => r.url.endsWith('/cancel')));
  await shot('confirm');
  await button('确认取消').click();
  await frame.getByText(/已取消，正在核对费用/).waitFor();
  api.settleCancellation(api.jobIds[0], true);
  await frame.getByText(/已取消，图片不再放入画布，已扣费/).waitFor();
  assert.equal(jobs().length, 1);
  await shot('cancelled');
}

async function refresh({ frame, page, button, api, jobs, shot, url }) {
  api.next('POST /jobs', { loseResponse: true });
  await button('生成 · ¥0.30').click();
  await frame.getByText('正在核对结果，请勿重复生成').waitFor();
  assert.ok(await button('生成 · ¥0.30').isDisabled());
  await shot('checking');
  await page.reload();
  const reopened = page.frame({ url: origin + url });
  await reopened.getByText('正在核对结果，请勿重复生成').waitFor();
  api.fetching(api.jobIds[0]);
  await reopened.getByText('图片已生成并扣费，正在取图').waitFor();
  await shot('fetching');
  api.finish(api.jobIds[0]);
  await reopened.locator('.react-flow__node-exportImageNode img').first().waitFor();
  assert.equal(api.jobCount, 1);
  assert.equal(jobs().length, 1);
  await shot('restored');
}

async function media({ frame, page, api, shot }) {
  await frame.locator('.react-flow__pane').dblclick({ position: { x: 880, y: 400 } });
  const menu = frame.getByRole('menu');
  await menu.waitFor();
  assert.doesNotMatch(await menu.innerText(), /视频|音频|文字生成|文本生成/);
  await shot('menu');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), menu.getByText('上传', { exact: true }).click()]);
  assert.equal(await chooser.element().getAttribute('accept'), '.jpg,.jpeg,.png,.webp');
  await chooser.setFiles([]);
  for (const kind of ['drop', 'paste']) {
    await frame.evaluate(kind => {
      const files = new DataTransfer();
      files.items.add(new File(['x'], 'movie.mp4', { type: 'video/mp4' }));
      files.items.add(new File(['x'], 'music.wav', { type: 'audio/wav' }));
      document.querySelector('.react-flow__pane').dispatchEvent(kind === 'paste'
        ? new ClipboardEvent(kind, { clipboardData: files, bubbles: true, cancelable: true })
        : new DragEvent(kind, { dataTransfer: files, bubbles: true, cancelable: true }));
    }, kind);
    const dialog = frame.getByRole('dialog');
    await dialog.getByText(/仅支持 JPG、PNG、WebP 图片/).waitFor();
    await dialog.getByText('关闭', { exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
  assert.equal(api.requests.filter(r => r.method === 'POST').length, 0);
}

async function storyQuote({ frame, button, api, jobs, shot }) {
  const generate = button('生成 · ¥0.35');
  await generate.waitFor();
  api.liveModels[0].options.image_prices.edit['2K'] = 4200;
  await generate.click();
  await button('生成 · ¥0.42').waitFor();
  const output = frame.locator('.react-flow__node-exportImageNode');
  assert.match(await output.innerText(), /价格已更新，请再次点击生成/);
  assert.equal(jobs().length, 1);
  assert.equal(api.jobCount, 0);
  await shot('story-quote');
}

async function download({ page, frame, button, api, shot }) {
  api.outputRatio = '2:1';
  await button('生成 · ¥0.3501').click();
  const output = frame.locator('.react-flow__node-exportImageNode');
  const image = output.locator('img').first();
  await image.waitFor();
  await image.evaluate(el => el.decode());
  const rect = await output.boundingBox();
  assert.ok(Math.abs(rect.width / rect.height - 2) < 0.03);
  await output.click({ position: { x: 10, y: 10 } });
  await shot('original');
  const [file] = await Promise.all([page.waitForEvent('download'), button('下载').click()]);
  const stream = await file.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const { output: original } = await (await api.fetch('/api/canvas/jobs/' + api.jobIds[0], {
    headers: { 'X-Canvas-Actor': api.actor },
  })).json();
  const res = await api.fetch('/api/canvas/assets/' + original.assetId + '/content');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(Buffer.concat(chunks)));
  console.log('Original bytes', Buffer.concat(chunks).length);
}

async function declined({ frame, api, button, shot }) {
  const gate = api.hold('GET /jobs/*');
  await button('生成 · ¥1.20').click();
  await gate.started;
  await frame.locator('.generation-field').nth(3).waitFor();
  assert.equal(api.jobCount, 4);
  api.failImage(api.jobIds[1], 'upstream_rejected', false);
  for (const id of api.jobIds) api.finish(id);
  gate.release();
  await frame.getByText(/模型拒绝了请求/).waitFor();
  await button('补生成 1 张 · ¥0.30').waitFor();
  const images = frame.locator('.react-flow__node-exportImageNode img');
  await images.nth(2).waitFor();
  await images.evaluateAll(elements => Promise.all(elements.map(el => el.decode())));
  await shot('declined');
}

async function overlapping({ frame, button, api, jobs, shot }) {
  const generate = button('生成 · ¥0.30');
  const outputs = frame.locator('.react-flow__node-exportImageNode');
  await generate.click();
  await outputs.first().getByText('生成中', { exact: true }).waitFor();
  const prompt = '午后阳光下的原木餐桌，窗外有两棵树';
  await frame.locator('.composer-prompt [role=textbox]').fill(prompt);
  assert.ok(await generate.isEnabled(), 'accepted first job must allow a second batch');
  await generate.click();
  await outputs.nth(1).getByText('生成中', { exact: true }).waitFor();
  const [first, second] = await Promise.all(jobs().map(req => req.json()));
  assert.equal(first.prompt, '晨光里的原木餐桌，窗外有一棵树');
  assert.equal(second.prompt, prompt);
  assert.notEqual(first.clientRequestId, second.clientRequestId);
  assert.equal(api.jobCount, 2);
  await shot('overlapping');
  api.finish(api.jobIds[1]);
  await outputs.nth(1).locator('img').first().waitFor();
  assert.ok(await outputs.first().getByText('生成中', { exact: true }).isVisible());
  api.finish(api.jobIds[0]);
  await outputs.first().locator('img').first().waitFor();
  await outputs.locator('img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
  assert.equal(jobs().length, 2);
  await shot('both-done');
}

async function storyOverlap({ frame, api, button, jobs }) {
  const generate = button('生成 · ¥0.35');
  const gate = api.hold('POST /jobs');
  await generate.click();
  await gate.started;
  try {
    assert.ok(await generate.isDisabled());
    await generate.hover();
    assert.equal(await generate.getAttribute('title'), '正在核对结果，请勿重复生成');
  } finally {
    gate.release();
  }
  const outputs = frame.locator('.react-flow__node-exportImageNode');
  await outputs.first().getByText('生成中', { exact: true }).waitFor();
  assert.ok(await generate.isEnabled());
  api.livePhase = 'reconciling';
  await generate.click();
  await outputs.nth(1).getByText('正在核对结果，请勿重复生成').waitFor();
  assert.ok(await generate.isDisabled());
  assert.equal(await generate.getAttribute('title'), '正在核对结果，请勿重复生成');
  const inputs = await Promise.all(jobs().map(req => req.json()));
  assert.equal(new Set(inputs.map(input => input.clientRequestId)).size, 2);
  for (const id of api.jobIds) api.finish(id);
  await outputs.locator('img').nth(1).waitFor();
  assert.ok(await generate.isEnabled());
}

async function paidFetch({ frame, api, button, shot }) {
  const generate = button('生成 · ¥0.30');
  await generate.click();
  await frame.getByText('正在核对结果，请勿重复生成').waitFor();
  assert.ok(await generate.isDisabled());
  await generate.hover();
  assert.equal(await generate.getAttribute('title'), '正在核对结果，请勿重复生成');
  await button('取消生成').click();
  await button('确认取消').waitFor();
  api.fetching(api.jobIds[0]);
  await frame.getByText('图片已生成并扣费，正在取图').waitFor();
  assert.equal(await button('确认取消').count(), 0);
  assert.equal(await button('取消生成').count(), 0);
  assert.equal(await frame.getByText('已提交，可能仍会扣费').count(), 0);
  assert.equal(await generate.getAttribute('title'), '生成 · ¥0.30');
  assert.ok(await generate.isEnabled());
  assert.ok(!api.requests.some(req => req.url.endsWith('/cancel')));
  await shot('fetching');
  api.finish(api.jobIds[0]);
  await frame.locator('.react-flow__node-exportImageNode img').first().waitFor();
}
