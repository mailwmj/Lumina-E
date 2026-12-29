// Run from repo root with node tests/canvas/nodeDrag.browser.mjs.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const server = await createServer({ server: { host: '127.0.0.1', port: 55640, strictPort: true } });
await server.listen();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
const page = await browser.newPage({ viewport: { width: 1800, height: 1100 }, locale: 'zh-CN' });
const origin = 'http://127.0.0.1:55640';
const sample = '春夏秋冬春夏秋冬';
const field = '[contenteditable=true],textarea';
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const selected = () => page.evaluate(() => canvas().nodes.filter(n => n.selected).map(n => n.id));
const editing = () => page.evaluate(() => document.activeElement.matches('textarea,[contenteditable=true]'));

async function setup(type = 'imageNode', zoom = 1, selector = field, text = sample) {
  await page.evaluate(async ({ type, zoom, text }) => {
    document.activeElement.blur();
    getSelection().removeAllRanges();
    const data = { prompt: text, inputText: text, generatedText: text, content: text, globalPrompt: text };
    if (type.startsWith('storyboard')) {
      data.frames = Array.from({ length: 4 }, (_, i) => ({
        id: 'frame' + i, order: i, description: text, note: text, imageUrl: null,
      }));
    }
    if (type === 'exportVideoNode' || type === 'videoUploadNode') data.videoUrl = '/tests/web/mock.mp4';
    const node = factory.createNode(type, { x: 0, y: 0 }, data);
    // Reserve a visible line below the SD2 controls even at the desktop minimum size.
    if (type === 'sd2VideoGenNode') node.height = 360;
    canvas().setCanvasData([node], []);
    await flow.setViewport({ x: 240, y: 210, zoom });
  }, { type, zoom, text });
  const editor = page.locator('.react-flow__node-' + type).first().locator(selector).first();
  await editor.waitFor({ state: 'attached' });
  await frame();
  return editor;
}

async function drag(locator, distance = 120) {
  const box = await locator.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + distance, y, { steps: Math.min(distance, 20) });
  await page.mouse.up();
  await frame();
  return (await locator.boundingBox()).x - box.x;
}

async function checkField(type, selector, zoom = 1) {
  const editor = await setup(type, zoom, selector);
  const surface = type === 'textAnnotationNode' ? page.locator('.markdown-body') : editor;
  const dx = await drag(surface);
  assert.ok(dx >= 110 && dx <= 121, 'screen displacement ' + dx);
  assert.equal(await editing(), false);
  assert.equal(await page.evaluate(() => getSelection().toString()), '');
  assert.equal((await selected()).length, 1);
  // Click just after the second full-width character at the actual visual scale.
  const point = await surface.evaluate((el, zoom) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const font = parseFloat(style.fontSize);
    return {
      x: box.left + (el.clientLeft + parseFloat(style.paddingLeft) + 2 * font) * zoom,
      y: box.top + (el.clientTop + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2) * zoom,
    };
  }, zoom);
  await page.mouse.click(point.x, point.y);
  await page.keyboard.type('X');
  assert.equal(await page.evaluate(() => document.activeElement.value ?? document.activeElement.innerText.slice(0, 30)), '春夏X秋冬春夏秋冬');
  await page.keyboard.press('Escape');
  assert.equal(await editing(), false);
  assert.equal((await selected()).length, 1);
  console.log(type, selector, zoom, dx);
}

const cases = [
  ...[0.5, 1, 2].map(zoom => ['imageNode', '[contenteditable=true]', zoom]),
  ['autoVideoNode', 'textarea'], ['sd2VideoGenNode', 'textarea'],
  ['textGenerationNode', '[contenteditable=true]'], ['textGenerationNode', 'textarea'],
  ['model3dGenNode', 'textarea'], ['storyboardGenNode', '.storyboard-prompt textarea'],
  ['storyboardGenNode', '.storyboard-grid textarea'], ['storyboardNode', 'textarea'],
  ['textAnnotationNode', '.markdown-body'],
];
async function check(name, run) {
  if (process.argv.length > 2 && !process.argv.slice(2).includes(name)) return;
  try {
    await run();
    console.log('PASS', name);
  } catch (error) {
    errors.push(name + ' ' + error.stack.split('\n').slice(0, 12).join(' '));
  }
}

try {
  await page.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
  await page.goto(origin + '/tests/canvas/nodeDrag.html');
  await page.locator('.react-flow__pane').waitFor();
  for (const [type, selector, zoom] of cases) {
    await check([type, selector, zoom].join('/'), () => checkField(type, selector, zoom));
  }
  await check('threshold', async () => {
    const editor = await setup();
    assert.equal(await drag(editor, 4), 0);
    assert.equal(await editing(), true);
    await page.keyboard.type('!');
    assert.equal(await editor.innerText(), sample + '!');
    await page.keyboard.press('Escape');
    assert.equal(await editing(), false);
    assert.ok(await drag(editor, 9) > 0);
    assert.equal(await editing(), false);
  });
  await check('ime', async () => {
    const editor = await setup();
    await editor.click();
    await editor.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
    assert.equal(await editing(), true);
    await page.keyboard.press('Escape');
    assert.equal(await editing(), false);
  });
  await check('selection', async () => {
    const editor = await setup();
    await editor.click({ position: { x: 14, y: 18 } });
    const box = await editor.boundingBox();
    await page.mouse.move(box.x + 14, box.y + 18);
    await page.mouse.down();
    await page.mouse.move(box.x + 75, box.y + 18, { steps: 6 });
    await page.mouse.up();
    assert.ok(await page.evaluate(() => getSelection().toString().length > 1));
    assert.equal((await editor.boundingBox()).x, box.x);
    await page.keyboard.press('Tab');
    assert.equal(await editing(), false);
  });
  for (const key of ['Shift', 'Control', 'Meta']) {
    await check(key, async () => {
      const editor = await setup();
      await page.evaluate(() => {
        const second = canvas().addNode('textAnnotationNode', { x: 750, y: 0 }, { content: '同行' });
        canvas().onNodesChange([{ type: 'select', id: second, selected: true }]);
      });
      await frame();
      await editor.click({ modifiers: [key] });
      assert.equal(await editing(), false);
      assert.equal((await selected()).length, 2);
      const other = page.locator('.react-flow__node-textAnnotationNode');
      const x = (await other.boundingBox()).x;
      const dx = await drag(editor);
      assert.ok(dx > 100);
      assert.equal((await other.boundingBox()).x - x, dx);
      assert.equal(await editing(), false);
    });
  }
  async function pinch(target) {
    const before = await page.evaluate(() => flow.getZoom());
    const prevented = await target.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      const event = new WheelEvent('wheel', {
        bubbles: true, cancelable: true, ctrlKey: true, deltaY: -10,
        clientX: x + width / 2, clientY: y + height / 2, view: window,
      });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    });
    await frame();
    const after = await page.evaluate(() => flow.getZoom());
    assert.deepEqual({ prevented, zoomed: after > before }, { prevented: true, zoomed: true });
  }
  for (const state of ['selected', 'editing']) {
    await check('pinch-' + state, async () => {
      const editor = await setup();
      await editor.click();
      if (state === 'selected') await page.keyboard.press('Escape');
      assert.equal((await selected()).length, 1);
      await pinch(editor);
      assert.equal(await editing(), state === 'editing');
    });
  }
  await check('pinch-grid', async () => {
    await setup('storyboardNode', 1, 'textarea');
    await pinch(page.locator('[data-storyboard-scroll]'));
    await pinch(page.locator('[data-frame-index] .nodrag').first());
  });
  async function addReferences(count) {
    await page.evaluate(count => {
      const state = canvas();
      for (let i = 0; i < count; i++) {
        const imageUrl = `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="${100 + i}" height="100"/>`;
        const id = state.addNode('uploadNode', { x: 800, y: i * 220 }, { imageUrl });
        canvas().addEdge(id, state.nodes[0].id);
      }
    }, count);
    await frame();
  }
  for (const [name, type, selector, picker] of [
    ['pinch-picker', 'storyboardGenNode', '.storyboard-grid textarea', '.storyboard-grid ~ .nowheel button'],
    ['pinch-video-picker', 'autoVideoNode', 'textarea', '.composer-field .nowheel.absolute button'],
  ]) {
    await check(name, async () => {
      const editor = await setup(type, 1, selector, '');
      await addReferences(1);
      await editor.click();
      await page.keyboard.type('@');
      await frame();
      const choice = page.locator(picker).first();
      assert.ok(await choice.isVisible());
      await pinch(choice);
      assert.ok(await editing());
    });
  }
  await check('pinch-strip', async () => {
    await setup();
    await addReferences(10);
    const strip = page.locator('[data-horizontal-wheel]');
    const thumbnail = strip.locator('article').nth(1);
    await thumbnail.hover();
    await page.mouse.wheel(0, 50);
    await frame();
    const scroll = await strip.evaluate(el => el.scrollLeft);
    assert.ok(scroll > 0);
    assert.equal(await page.evaluate(() => flow.getZoom()), 1);
    await pinch(thumbnail);
    assert.equal(await strip.evaluate(el => el.scrollLeft), scroll);
  });
  await check('wheel', async () => {
    const editor = await setup('autoVideoNode', 1, 'textarea', '内容\n'.repeat(100));
    await editor.hover();
    await page.mouse.wheel(0, 120);
    await frame();
    assert.ok(await page.evaluate(() => flow.getZoom() < 1));
    await editor.click();
    await page.keyboard.press('Escape');
    const zoom = await page.evaluate(() => flow.getZoom());
    await editor.hover();
    await page.mouse.wheel(0, 120);
    await frame();
    assert.equal(await page.evaluate(() => flow.getZoom()), zoom);
    assert.ok(await editor.evaluate(e => e.scrollTop > 0));
  });
  for (const type of ['exportVideoNode', 'videoUploadNode']) {
    await check(type, async () => {
      const video = await setup(type, 1, 'video');
      assert.ok(await drag(video) > 100);
      assert.equal(await video.evaluate(v => v.controls), true);
    });
  }
  await check('video-release', async () => {
    const video = await setup('videoUploadNode', 1, 'video');
    const box = await video.boundingBox();
    // Drop over Chrome's native play control, then scrub the timeline.
    const x = box.x + box.width * 0.22;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 120, y, { steps: 12 });
    await page.mouse.up();
    await frame();
    assert.equal(await page.locator('.react-flow__node.dragging').count(), 0);
    const moved = await video.boundingBox();
    assert.ok(moved.x > box.x + 100);
    assert.ok(await video.evaluate(v => v.controls && getComputedStyle(v).pointerEvents !== 'none'));
    const trackY = moved.y + moved.height - 22;
    await page.mouse.move(moved.x + 35, trackY);
    await page.mouse.down();
    await page.mouse.move(moved.x + 80, trackY, { steps: 6 });
    await page.mouse.up();
    await frame();
    assert.equal((await video.boundingBox()).x, moved.x);
  });
  await check('new-note', async () => {
    await setup();
    await page.mouse.dblclick(1040, 310);
    await page.locator('.node-picker button').filter({ hasText: /文本注释|Text Annotation/ }).click();
    await page.locator('.react-flow__node-textAnnotationNode').waitFor();
    await frame();
    assert.ok(await page.evaluate(() => document.activeElement.matches('.react-flow__node-textAnnotationNode textarea')));
    await page.keyboard.type('note');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.markdown-body').innerText(), 'note');
  });
  await check('tab-delete', async () => {
    const editor = await setup();
    await page.locator('.react-flow__node').focus();
    await page.keyboard.press('Tab');
    assert.ok(await editing());
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    assert.equal(await editor.innerText(), sample.slice(0, -1));
    await page.keyboard.press('Escape');
    await page.mouse.click(245, 318);
    assert.equal((await selected()).length, 1);
    await page.keyboard.press('Delete');
    assert.equal(await page.locator('.react-flow__node').count(), 0);
  });
  await check('picker', async () => {
    const editor = await setup('imageNode', 1, '[contenteditable=true]', '');
    await page.evaluate(() => {
      const state = canvas();
      const id = state.addNode('uploadNode', { x: 800, y: 0 }, {
        imageUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>',
      });
      state.addEdge(id, state.nodes[0].id);
    });
    await frame();
    await editor.click();
    await page.keyboard.type('@');
    await frame();
    assert.equal(await page.locator('[role=listbox]').count(), 1);
    await page.keyboard.press('Escape');
    assert.ok(await editing());
    assert.equal(await page.locator('[role=listbox]').count(), 0);
    await page.keyboard.press('Escape');
    assert.equal(await editing(), false);
  });
  await check('single-move', async () => {
    const editor = await setup();
    const box = await editor.boundingBox();
    await page.mouse.move(box.x + 50, box.y + 30);
    await page.mouse.down();
    await page.mouse.move(box.x + 70, box.y + 30);
    await page.mouse.up();
    assert.equal(await editing(), false);
  });
  await check('coalesced', async () => {
    const editor = await setup();
    const box = await editor.boundingBox();
    await page.mouse.move(box.x + 20, box.y + 16);
    await page.mouse.down();
    await page.mouse.move(box.x + 140, box.y + 16);
    await page.mouse.up();
    await frame();
    assert.equal((await editor.boundingBox()).x - box.x, 120);
    await page.keyboard.press('Control+z');
    await frame();
    assert.equal((await editor.boundingBox()).x, box.x);
  });
  await check('marquee', async () => {
    await setup('textAnnotationNode', 1, '.markdown-body');
    await page.keyboard.press('v');
    await page.mouse.move(180, 165);
    await page.mouse.down();
    await page.mouse.move(550, 420, { steps: 12 });
    await page.mouse.up();
    await frame();
    assert.equal((await selected()).length, 1);
    assert.equal(await editing(), false);
    assert.ok(await page.locator('.markdown-body').isVisible());
  });
  await check('frame-sort', async () => {
    await setup('storyboardNode', 1, 'textarea');
    const cards = page.locator('[data-frame-index]');
    const a = await cards.nth(0).boundingBox();
    const b = await cards.nth(1).boundingBox();
    await page.mouse.move(a.x + 45, a.y + 40);
    await page.mouse.down();
    await page.mouse.move(b.x + 45, b.y + 40, { steps: 12 });
    await page.mouse.up();
    await frame();
    const order = await page.evaluate(() => canvas().nodes[0].data.frames.slice().sort((a, b) => a.order - b.order).map(f => f.id));
    assert.equal(order[0], 'frame1');
    assert.equal((await cards.nth(0).boundingBox()).x, a.x);
  });
  await check('story-picker', async () => {
    const editor = await setup('storyboardGenNode', 1, '.storyboard-grid textarea', '');
    await page.evaluate(() => {
      const state = canvas();
      const imageUrl = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>';
      const id = state.addNode('uploadNode', { x: 800, y: 0 }, { imageUrl });
      state.addEdge(id, state.nodes[0].id);
    });
    await frame();
    await editor.click({ position: { x: 72, y: 18 } });
    await page.keyboard.type('@');
    await frame();
    const picker = page.locator('.storyboard-grid ~ .nowheel, .storyboard-grid .nowheel.absolute').first();
    assert.ok(await picker.isVisible());
    await page.keyboard.press('Escape');
    assert.ok(await editing());
    assert.equal(await picker.count(), 0);
    await page.keyboard.press('Backspace');
    await page.keyboard.type('@');
    await page.keyboard.press('Enter');
    assert.ok((await editor.inputValue()).includes('1'));
    assert.ok(await page.locator('[data-highlight-ref]').count());
  });
  await check('blur-save', async () => {
    const editor = await setup();
    await editor.click();
    await page.keyboard.type('!');
    await page.mouse.click(100, 100);
    assert.equal(await editing(), false);
    assert.equal(await page.evaluate(() => canvas().nodes[0].data.prompt), sample + '!');
  });
  await check('cursor', async () => {
    const editor = await setup();
    const node = page.locator('.react-flow__node');
    const cursor = locator => locator.evaluate(el => getComputedStyle(el).cursor);
    assert.equal(await cursor(editor), await cursor(node));
    const box = await editor.boundingBox();
    await page.mouse.move(box.x + 40, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x + 70, box.y + 20, { steps: 5 });
    await frame();
    const dragging = await cursor(editor);
    await page.mouse.up();
    assert.equal(dragging, 'grabbing');
    await editor.click();
    assert.equal(await cursor(editor), 'text');
    const bounds = await node.boundingBox();
    await page.mouse.move(bounds.x + 4, bounds.y + 40);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 50, bounds.y + 40, { steps: 10 });
    await page.mouse.up();
    await frame();
    assert.ok((await node.boundingBox()).x > bounds.x + 30);
    assert.equal(await editing(), false);
  });
  await check('independent-cells', async () => {
    const editor = await setup('storyboardGenNode', 1, '.storyboard-grid textarea');
    await editor.click();
    assert.ok(await editing());
    const other = page.locator('.storyboard-grid textarea').nth(1);
    assert.ok(await drag(other) > 100);
    assert.equal(await editing(), false);
    await other.click();
    assert.ok(await other.evaluate(e => e === document.activeElement));
  });
  await check('text-blank', async () => {
    const editor = await setup('autoVideoNode', 1, 'textarea', 'abc def');
    await editor.click();
    await page.keyboard.type('!');
    assert.equal(await editor.inputValue(), 'abc def!');
    await editor.dblclick({ position: { x: 12, y: 14 } });
    assert.ok(await editor.evaluate(e => e.selectionEnd - e.selectionStart >= 3));
  });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
}
