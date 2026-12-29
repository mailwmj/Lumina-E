// node tests/canvas/overlay.browser.mjs [case ...]
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const origin = 'http://127.0.0.1:55640';
const server = await createServer({ mode: 'web', server: { host: '127.0.0.1', port: 55640, strictPort: true } });
await server.listen();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
const errors = [];
let page;
const frame = () =>
  page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const capture = async (name) => {
  if (process.env.CAPTURE) await page.screenshot({ path: process.env.CAPTURE + '/' + name + '.png' });
};
async function check(name, run, width = 1440, height = 900) {
  if (process.argv.length > 2 && !process.argv.slice(2).includes(name)) return;
  page = await browser.newPage({ viewport: { width, height }, locale: 'zh-CN' });
  page.on('pageerror', (e) => {
    console.log(e.message.slice(0, 130));
    errors.push(e.message);
  });
  await page.route('**/*', (r) => (r.request().url().startsWith(origin) ? r.continue() : r.abort()));
  try {
    await page.goto(origin + '/studio/tests/canvas/overlay.html');
    await page.locator('.react-flow__pane').waitFor();
    await run();
    console.log('PASS', name);
  } catch (e) {
    console.log('FAIL', name, e.message.slice(0, 260));
    errors.push(name);
  } finally {
    await page.close();
  }
}
async function setup(x = 520, y = 320, type = 'exportImageNode') {
  await page.evaluate(
    async ({ x, y, type }) => {
      const imageUrl = location.origin + '/studio/designs/batch-fashion-image-crop/assets/model-coat-clean.jpg';
      const node = factory.createNode(
        type,
        { x: 0, y: 0 },
        {
          imageUrl,
          previewImageUrl: imageUrl + '?preview',
          referenceImageUrl: imageUrl,
          prompt: '沙发',
          videoUrl: '/studio/tests/web/mock.mp4',
          generationRecord: {
            displayPrompt: '雨后街道，自然光，灰色背景。'.repeat(6),
            modelId: 'mock-image',
            size: '2K',
            requestAspectRatio: '3:4',
            resolvedAspectRatio: '3:4',
            outputCount: 1,
            referenceImageCount: 0,
            createdAt: 1,
          },
        },
      );
      canvas().setCanvasData([node], []);
      canvas().onNodesChange([{ type: 'select', id: node.id, selected: true }]);
      await flow.setViewport({ x, y, zoom: 1 });
    },
    { x, y, type },
  );
  await frame();
}
async function more(label) {
  await page.locator('.selection-panel [aria-haspopup=menu]').click();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
  await frame();
}
async function noTooltip() {
  const seen = await page.evaluate(async () => {
    const start = performance.now();
    while (performance.now() - start < 1000) {
      await new Promise(requestAnimationFrame);
      const tip = document.querySelector('[role=tooltip]');
      if (tip) return tip.textContent;
    }
    return null;
  });
  assert.equal(seen, null);
}
async function inBounds(selector) {
  const geometry = await page.evaluate((selector) => {
    const rect = (s) => document.querySelector(s)?.getBoundingClientRect();
    const r = rect(selector),
      v = rect('.canvas-surface');
    const overlaps = (b) => b && b.left < r.right && r.left < b.right && b.top < r.bottom && r.top < b.bottom;
    return {
      x: r.x,
      y: r.y,
      w: r.width,
      h: r.height,
      fits:
        r.top >= v.top &&
        r.bottom <= v.bottom &&
        r.left >= v.left &&
        r.right <= v.right &&
        !overlaps(rect('.canvas-toolbar')) &&
        !overlaps(rect('.selection-panel [aria-haspopup=menu]')),
    };
  }, selector);
  assert.ok(geometry.fits, JSON.stringify(geometry));
}
try {
  for (const [name, x, y] of [
    ['top', 540, 26],
    ['bottom', 540, 766],
    ['left', -65, 270],
    ['right', 1350, 422],
    ['small', 350, 230],
  ]) {
    await check(
      name,
      async () => {
        await setup(x, y);
        await more('生成信息');
        const panel = '[role=dialog]';
        await inBounds(panel);
        if (name === 'small' || name === 'top') await capture('record-' + name);
        await page.evaluate(() => flow.setViewport({ x: 60, y: 110, zoom: 1.5 }));
        await frame();
        await inBounds(panel);
      },
      ...(name === 'small' ? [900, 600] : []),
    );
  }
  await check('resize', async () => {
    await setup(970, 520);
    await more('生成信息');
    await page.setViewportSize({ width: 1024, height: 720 });
    await page.evaluate(() => flow.setViewport({ x: 84, y: 100, zoom: 2 }));
    await noTooltip();
    await inBounds('[role=dialog]');
    await capture('resized');
  });
  await check('more-tip', async () => {
    await setup();
    await more('生成信息');
    await noTooltip();
  });
  const settings = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.locator('.settings-dialog').waitFor();
  };
  await check('mouse', async () => {
    await settings();
    await noTooltip();
  });
  await check('keyboard', async () => {
    await settings();
    const button = page.locator('.settings-dialog button[aria-label="关闭"]');
    await button.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    assert.ok(await button.evaluate((b) => b === document.activeElement));
    const tip = page.getByRole('tooltip', { name: '关闭' });
    await tip.waitFor();
    const a = await button.boundingBox(),
      b = await tip.boundingBox();
    assert.ok(
      Math.abs(a.x + a.width / 2 - b.x - b.width / 2) < 5 && Math.abs(a.y - b.y - b.height) <= 12,
      JSON.stringify({ a, b }),
    );
    await capture('keyboard');
  });
  await check('hover', async () => {
    await settings();
    const close = page.locator('.settings-dialog button[aria-label="关闭"]');
    await close.hover();
    const tip = page.getByRole('tooltip', { name: '关闭' });
    await tip.waitFor();
    const a = await close.boundingBox(),
      b = await tip.boundingBox();
    assert.ok(Math.abs(a.x + a.width / 2 - b.x - b.width / 2) < 5);
    await close.click();
    await noTooltip();
  });
  await check('modal', async () => {
    await setup();
    await page.evaluate(() => canvas().addNode('imageNode', { x: 360, y: 0 }));
    await settings();
    const count = await page.locator('.react-flow__node.selected').count();
    await page.keyboard.press('Control+a');
    assert.equal(await page.locator('.react-flow__node.selected').count(), count);
  });
  await check('annotate', async () => {
    await setup();
    await page.route('**/model-coat-clean.jpg', async (route) => {
      // Hold the original until the editor has painted its first frames.
      await page.locator('.editor-stage').waitFor();
      await frame();
      await route.continue();
    });
    await page.evaluate(() => {
      window.sizes = [];
      const sample = () => {
        const stage = document.querySelector('.konvajs-content');
        if (stage) sizes.push(stage.clientWidth + 'x' + stage.clientHeight);
        requestAnimationFrame(sample);
      };
      sample();
    });
    await more('标注');
    await page.locator('.konvajs-content canvas').first().waitFor();
    await frame();
    const sizes = await page.evaluate(() => [...new Set(window.sizes)]);
    assert.equal(sizes.length, 1, JSON.stringify(sizes));
    assert.notEqual(sizes[0], '820x480');
    await capture('annotate');
  });
  for (const key of ['Control', 'Meta']) {
    await check(key, async () => {
      await setup(120, 170);
      await page.evaluate(() => canvas().addNode('imageNode', { x: 360, y: 0 }, { prompt: '沙发' }));
      await frame();
      await page.mouse.click(50, 80);
      await page.keyboard.press(key + '+a');
      await frame();
      assert.deepEqual(
        await page.evaluate(() => [canvas().nodes.filter((n) => n.selected).length, getSelection().toString()]),
        [2, ''],
      );
      await capture('all');
    });
  }
  await check('video', async () => {
    await setup(600, 640, 'exportVideoNode');
    await page.locator('.media-result > button').last().click();
    await frame();
    await inBounds('.media-result > .nowheel');
  });
  await check('tooltip-click', async () => {
    await setup();
    const trigger = page.locator('.selection-panel [aria-haspopup=menu]');
    await trigger.hover();
    await page.getByRole('tooltip').waitFor();
    await trigger.click();
    await noTooltip();
    await page.mouse.move(50, 80);
    await trigger.hover();
    await page.getByRole('tooltip').waitFor();
  });
  await check(
    'side',
    async () => {
      await setup(370, 270);
      await more('生成信息');
      await noTooltip();
      await inBounds('[role=dialog]');
      const sizes = await page.locator('[role=dialog]').evaluate((el) => [el.scrollHeight, el.clientHeight]);
      assert.equal(sizes[0], sizes[1]);
      await capture('side');
    },
    900,
    600,
  );
  for (const [type, selector] of [
    ['autoVideoNode', 'textarea'],
    ['storyboardGenNode', '.storyboard-grid textarea'],
  ]) {
    await check(
      type,
      async () => {
        await setup(80, 130, type);
        await page.evaluate(() => {
          const state = canvas();
          const id = state.addNode(
            'uploadNode',
            { x: -500, y: 0 },
            { imageUrl: '/studio/tests/web/preview.webp' },
          );
          state.addEdge(id, state.nodes[0].id);
        });
        await frame();
        const field = page.locator(selector).first();
        await field.click();
        const box = await field.boundingBox();
        await page.evaluate(({ x, y }) => flow.setViewport({ x: 80 + 850 - x, y: 130 + 455 - y, zoom: 1 }), box);
        await frame();
        await page.keyboard.type('@');
        await frame();
        await inBounds('.react-flow__node .nowheel.absolute:has(> .ui-scrollbar > button)');
      },
      900,
      600,
    );
  }
  for (const tool of ['crop', 'split']) {
    await check(tool, async () => {
      await setup();
      if (tool === 'crop') await page.locator('.selection-panel [data-action=crop]').click();
      else await more('切割');
      const image = page.locator('.editor-stage img:visible');
      await image.waitFor();
      await image.evaluate((img) => img.decode());
      await frame();
      const box = await image.boundingBox();
      await noTooltip();
      assert.deepEqual(await image.boundingBox(), box);
    });
  }
  await check('textarea', async () => {
    await setup(240, 140, 'autoVideoNode');
    const field = page.locator('textarea').first();
    await field.click();
    await page.keyboard.press('Control+a');
    assert.equal(await field.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), '沙发');
  });
  await check(
    'scroll',
    async () => {
      await setup(235, 215);
      await more('生成信息');
      await inBounds('[role=dialog]');
      const panel = page.locator('[role=dialog]');
      assert.ok(await panel.evaluate((el) => el.scrollHeight > el.clientHeight));
      await panel.hover();
      await page.mouse.wheel(0, 400);
      await frame();
      assert.ok(await panel.evaluate((el) => el.scrollTop > 0));
      await inBounds('[role=dialog]');
    },
    640,
    480,
  );
  await check('input', async () => {
    await setup(340, 230, 'imageNode');
    await page.locator('[contenteditable=true]').click();
    await page.keyboard.press('Control+a');
    assert.equal(await page.evaluate(() => getSelection().toString()), '沙发');
  });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
}
