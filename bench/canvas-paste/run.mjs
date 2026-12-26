import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { createServer } from 'vite';

async function paste(page, color) {
  return page.evaluate(async color => {
    const canvas = document.createElement('canvas');
    canvas.width = 40;
    canvas.height = 30;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 40, 30);
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
    const shortcut = new KeyboardEvent('keydown', {
      key: 'v', metaKey: true, bubbles: true, cancelable: true,
    });
    if (document.activeElement.dispatchEvent(shortcut)) document.activeElement.dispatchEvent(event);
    return event.defaultPrevented;
  }, color);
}

async function check(engine, url) {
  const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
  try {
    const page = await browser.newPage();
    page.on('pageerror', error => console.error(error.message));
    page.setDefaultTimeout(10000);
    await page.goto(url);
    await page.waitForSelector('.react-flow__pane');
    await page.mouse.move(250, 190);
    assert.equal(await paste(page, 'red'), true, 'blank canvas must accept image paste');
    await page.waitForFunction(() => window.canvasStore.getState().nodes.length === 1);
    const node = await page.evaluate(() => window.canvasStore.getState().nodes[0]);
    assert.equal(node.type, 'uploadNode');
    assert.match(node.data.imageUrl, /^data:image\/png/);
    assert.deepEqual(node.position, { x: 250, y: 190 });
    const upload = page.locator('.react-flow__node').first();
    await upload.click();
    await page.waitForFunction(() => window.canvasStore.getState().nodes[0].selected);
    assert.equal(await paste(page, 'blue'), true);
    await page.waitForFunction(url => window.canvasStore.getState().nodes[0].data.imageUrl !== url, node.data.imageUrl);
    assert.deepEqual(await page.evaluate(() => window.canvasStore.getState().nodes.map(n => n.id)), [node.id]);

    await page.mouse.click(100, 100);
    await page.waitForFunction(() => !window.canvasStore.getState().nodes[0].selected);
    await page.evaluate(() => document.body.appendChild(document.createElement('textarea')).focus());
    assert.equal(await paste(page, 'yellow'), false);
    await page.evaluate(() => document.activeElement.remove());
    await page.mouse.move(650, 150);
    assert.equal(await paste(page, 'green'), true);
    await page.waitForFunction(() => window.canvasStore.getState().nodes.length === 2);
    await page.evaluate(() => {
      const store = window.canvasStore;
      store.setState({ nodes: store.getState().nodes.map(n => ({ ...n, selected: true })) });
    });
    await page.locator('.react-flow__node.selected').nth(1).waitFor();
    await page.keyboard.press('Control+c');
    await paste(page, 'red');
    await page.waitForFunction(() => window.canvasStore.getState().nodes.length === 4);
    await page.mouse.click(80, 80);
    await page.mouse.move(130, 400);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    assert.equal(await paste(page, 'purple'), true, 'a stale node copy must not block an external image');
    await page.waitForFunction(() => window.canvasStore.getState().nodes.length >= 5);
    const nodes = await page.evaluate(() => window.canvasStore.getState().nodes);
    assert.equal(nodes.length, 5);
    assert.deepEqual(nodes[4].position, { x: 130, y: 400 });
    assert.ok(nodes.slice(0, 4).every(n => n.data.imageUrl !== nodes[4].data.imageUrl));
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => window.canvasStore.getState().nodes.length === 4);
    await page.mouse.move(-1, -1);
    assert.equal(await paste(page, 'orange'), true);
    await page.waitForFunction(() => window.canvasStore.getState().nodes.length === 5);
    const center = await page.evaluate(() => window.canvasStore.getState().nodes[4].position);
    assert.deepEqual(center, { x: 640, y: 360 });
    console.log(engine.name(), 'canvas paste passed');
  } finally {
    await browser.close();
  }
}

const server = await createServer({ server: { port: 0, strictPort: false, host: '127.0.0.1' } });
try {
  await server.listen();
  for (const engine of [chromium, webkit]) await check(engine, server.resolvedUrls.local[0] + 'bench/canvas-paste/');
} finally {
  await server.close();
}
