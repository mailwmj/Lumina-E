// node tests/canvas/pickerPosition.browser.mjs [case ...]
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const origin = 'http://127.0.0.1:55640';
const server = await createServer({
  mode: 'web',
  server: { host: '127.0.0.1', port: 55640, strictPort: true },
});
await server.listen();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function check(name, run) {
  if (process.argv.length > 2 && !process.argv.slice(2).includes(name)) return;
  try {
    const result = await run();
    console.log('PASS', name, result);
    if (process.env.CAPTURE && (name === 'more-top' || name === 'image-empty-1')) {
      await page.screenshot({ path: process.env.CAPTURE + '/' + name + '.png' });
    }
  } catch (error) {
    console.log('FAIL', name, error.message.slice(0, 200));
    errors.push(name);
  }
}

async function setup(type, zoom, y) {
  await page.evaluate(async ({type, zoom, y}) => {
    document.activeElement.blur();
    const imageUrl = '/studio/tests/web/preview.webp';
    const image = { imageUrl, previewImageUrl: imageUrl };
    const data = type === 'exportImageNode' ? image : {};
    if (type === 'storyboardGenNode') data.frames = Array.from({ length: 4 }, (_, i) => ({
      id: 'f' + i, order: i, description: '', note: '', imageUrl: null,
    }));
    const node = factory.createNode(type, { x: 0, y: 0 }, data);
    if (type === 'sd2VideoGenNode') node.height = 460;
    canvas().setCanvasData([node], []);
    if (type === 'exportImageNode') {
      canvas().onNodesChange([{type: 'select', id: node.id, selected: true}]);
    } else {
      const ref = canvas().addNode('uploadNode', { x: -320, y: 0 }, image);
      canvas().addEdge(ref, node.id, type === 'sd2VideoGenNode' ? { targetHandle: 'target-images' } : undefined);
    }
    await flow.setViewport({ x: zoom === 1 ? 530 : 340, y, zoom });
  }, {type, zoom, y});
  await frame();
}

async function menu(side) {
  await setup('exportImageNode', 1, side === 'top' ? 445 : 120);
  const frames = await page.evaluate(async () => {
    document.querySelector('.selection-panel [aria-haspopup="menu"]').click();
    const frames = [];
    const start = performance.now();
    do {
      await new Promise(requestAnimationFrame);
      const menu = document.querySelector('.node-more');
      const { top, left } = menu.getBoundingClientRect();
      frames.push([menu.clientHeight, menu.scrollHeight, top, left, menu.dataset.side]);
    } while (performance.now() - start < 220);
    return frames;
  });
  const [height, content, , , actual] = frames[0];
  assert.equal(actual, side);
  assert.equal(height, content, JSON.stringify(frames.map(row => row[0])));
  for (const row of frames) assert.deepEqual(row, frames[0]);
  return frames[0];
}

const fields = [
  ['image', 'imageNode', '[contenteditable=true]'],
  ['video', 'autoVideoNode', 'textarea'],
  ['sd2', 'sd2VideoGenNode', 'textarea'],
  ['global', 'storyboardGenNode', '.storyboard-prompt textarea'],
  ['cell', 'storyboardGenNode', '.storyboard-grid textarea'],
];
async function reference(type, selector, input, zoom, above = false) {
  await setup(type, zoom, zoom === 2 ? -100 : 175);
  const field = page.locator('.react-flow__node-' + type).locator(selector).first();
  const box = await field.boundingBox();
  if (above) await field.click();
  const y = above ? 849 : 350;
  await page.evaluate(async dy => {
    const viewport = flow.getViewport();
    await flow.setViewport({ ...viewport, y: viewport.y + dy });
  }, y - box.y);
  await frame();
  if (!above) await field.click();
  if (input !== 'empty') await page.keyboard.insertText('沙发');
  if (input === 'newline') await page.keyboard.press('Enter');
  if (input === 'fullwidth') await page.keyboard.insertText('＠');
  else await page.keyboard.type('@');
  await frame();
  const caret = await field.evaluate(el => {
    if (el.isContentEditable) return getSelection().getRangeAt(0).getBoundingClientRect().toJSON();
    // Read the actual visible text layer, independent of the textarea measurement code.
    const text = el.parentElement.querySelector('[aria-hidden=true] > div').lastChild.firstChild;
    const range = document.createRange();
    if (!text || !/[@＠]$/.test(text.textContent)) throw new Error('Missing visible trigger');
    range.setStart(text, text.length);
    range.collapse(true);
    return range.getBoundingClientRect().toJSON();
  });
  const picker = page.locator('[role=listbox], .react-flow__node .nowheel.absolute:has(> .ui-scrollbar > button)').first();
  assert.ok(await picker.isVisible(), 'missing picker');
  const rect = await picker.boundingBox();
  const dx = rect.x - caret.left;
  const dy = above ? caret.top - rect.y - rect.height : rect.y - caret.bottom;
  assert.ok(Math.abs(dx) <= 12 && dy >= 0 && dy <= 12, JSON.stringify({ dx, dy }));
  return { dx, dy };
}

try {
  await page.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
  await page.goto(origin + '/studio/tests/canvas/nodeDrag.html');
  await page.evaluate(async () => {
    await import('/studio/src/platform/web/theme.css');
    await import('/studio/src/platform/web/chrome.css');
    await import('/studio/src/platform/web/nodes.css');
    await document.fonts.ready;
  });
  await page.locator('.react-flow__pane').waitFor();
  for (const side of ['top', 'bottom']) await check('more-' + side, () => menu(side));
  await check('more-scroll', async () => {
    await page.setViewportSize({ width: 900, height: 205 });
    try {
      await setup('exportImageNode', 1, 150);
      await page.locator('.selection-panel [aria-haspopup="menu"]').click();
      await frame();
      const menu = page.locator('.node-more');
      await menu.hover();
      await page.mouse.wheel(0, 150);
      await frame();
      assert.ok(await menu.evaluate(el => el.scrollTop > 0));
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  });
  for (const kind of ['context', 'picker']) {
    await check(kind, async () => {
      await setup('exportImageNode', 1, 465);
      if (kind === 'context') await page.locator('.react-flow__node').click({ button: 'right' });
      else await page.mouse.dblclick(1350, 760);
      const menu = page.locator('.node-' + kind);
      await menu.waitFor();
      const frames = await menu.evaluate(async el => {
        const frames = [];
        const start = performance.now();
        do {
          await new Promise(requestAnimationFrame);
          const { left, top, width, height } = el.getBoundingClientRect();
          frames.push([left, top, width, height]);
        } while (performance.now() - start < 220);
        return frames;
      });
      for (const row of frames) assert.deepEqual(row, frames[0]);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      return frames[0];
    });
  }
  for (const [name, type, selector] of fields) {
    if (name === 'video' || name === 'sd2') {
      await check(name + '-fullwidth', () => reference(type, selector, 'fullwidth', 0.5));
    }
    for (const zoom of [0.5, 1, 2]) {
      for (const input of ['empty', 'text', 'newline']) {
        await check([name, input, zoom].join('-'), () => reference(type, selector, input, zoom));
      }
    }
    await check(name + '-above', () => reference(type, selector, 'empty', 1, true));
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
}
