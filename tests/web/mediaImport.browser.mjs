// With npm run dev:web running, run node tests/web/mediaImport.browser.mjs [screenshot-directory].
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { runnerImport } from 'vite';

const { module: { FakeCanvas } } = await runnerImport('./tests/web/fakeCanvas.ts');
const api = new FakeCanvas();
const origin = process.env.STUDIO_ORIGIN || 'http://127.0.0.1:55630';
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const shell = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  await shell.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
  await shell.route('**/api/**', api.route);
  await shell.route(origin + '/canvas', route => route.fulfill({
    contentType: 'text/html',
    body: '<style>*{margin:0;border:0}iframe{width:100%;height:100%}</style><iframe src="/studio/"></iframe>',
  }));
  await shell.goto(origin + '/canvas');
  const frame = shell.frame({ url: origin + '/studio/' });
  const button = name => frame.getByRole('button', { name, exact: true });
  await button('新建项目').click();
  await frame.getByPlaceholder('请输入项目名称').fill('春季画册');
  await button('确认').click();
  await frame.locator('.react-flow__pane').waitFor();
  await checkImports(frame, api, process.argv[2]);
} finally {
  await browser.close();
}

async function checkImports(frame, api, output) {
  const posts = () => api.requests.filter(r => r.method === 'POST' && r.url.endsWith('/assets')).length;
  const text = value => frame.getByText(value, { exact: true });
  const choose = async (trigger, files) => {
    const [chooser] = await Promise.all([frame.page().waitForEvent('filechooser'), trigger.click()]);
    await chooser.setFiles(files);
  };
  const check = async (name, parts, count) => {
    const dialog = frame.getByRole('dialog');
    await dialog.waitFor();
    const message = await dialog.innerText();
    for (const part of parts) assert.ok(message.includes(part), message);
    assert.doesNotMatch(message, /413|422|validation_failed|payload_too_large/);
    assert.equal(posts(), count);
    if (output) {
      await frame.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1');
      await frame.page().screenshot({ path: join(output, 'import-' + name + '.png'), animations: 'disabled' });
    }
    await dialog.getByText('关闭', { exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  const file = (name, mimeType, buffer = Buffer.from('invalid')) => ({ name, mimeType, buffer });
  const png = Buffer.from(await frame.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 400;
    const ctx = canvas.getContext('2d');
    const sky = ctx.createLinearGradient(0, 0, 0, 400);
    sky.addColorStop(0, '#86b7bd');
    sky.addColorStop(1, '#fff2c3');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 640, 400);
    ctx.fillStyle = '#ffdf86';
    ctx.beginPath();
    ctx.arc(440, 180, 75, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#388579';
    ctx.beginPath();
    ctx.moveTo(0, 260);
    ctx.bezierCurveTo(240, 160, 330, 380, 640, 230);
    ctx.lineTo(640, 400);
    ctx.lineTo(0, 400);
    ctx.fill();
    return canvas.toDataURL().split(',')[1];
  }), 'base64');
  await text('添加节点').click();
  await choose(text('上传'), [file('春日.png', 'image/png', png), file('说明.txt', 'text/plain'), file('动图.gif', 'image/gif')]);
  await check('menu', ['格式不支持', 'JPG、PNG、WebP、MP4、MP3、WAV', '说明.txt、动图.gif'], 1);
  const original = frame.locator('.react-flow__node-uploadNode').first();
  await original.locator('img').first().waitFor();
  await original.locator('.upload-node').click();
  await frame.getByRole('button', { name: '更多', exact: true }).click();
  api.next('POST /projects/*', { disconnect: true });
  await choose(text('重新上传'), file('春日新版.png', 'image/png', png));
  await check('reupload', ['网络中断', '重试', '春日新版.png'], 2);
  assert.ok(await text('春日.png').isVisible());

  await frame.locator('.react-flow__pane').click({ position: { x: 100, y: 100 } });
  await frame.evaluate(() => {
    const dataTransfer = new DataTransfer();
    const add = (name, type, mb) => dataTransfer.items.add(new File([new Uint8Array(mb * 1024 * 1024 + 1)], name, { type }));
    add('大图.png', 'image/png', 20);
    add('片头.mp4', 'video/mp4', 35);
    add('配乐.mp3', 'audio/mpeg', 35);
    add('动画.gif', 'image/gif', 0);
    document.querySelector('.react-flow__pane').dispatchEvent(new DragEvent('drop', {
      dataTransfer, bubbles: true, cancelable: true, clientX: 200, clientY: 280,
    }));
  });
  await check('canvas-drop', ['图片超过 20 MB', '大图.png', '视频或音频超过 35 MB', '片头.mp4、配乐.mp3', '格式不支持', '动画.gif'], 2);

  await frame.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 10001;
    canvas.height = 5000;
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([blob], '展板.png', { type: 'image/png' }));
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await check('paste', ['像素过大', '缩小', '展板.png'], 2);

  // Seed empty nodes through the real store. The menu creates an image node only on success.
  await frame.evaluate(async () => {
    const { useCanvasStore } = await import('/studio/src/stores/canvasStore.ts');
    const { addNode } = useCanvasStore.getState();
    addNode('uploadNode', { x: 80, y: 280 });
    addNode('videoUploadNode', { x: 1030, y: 180 });
    addNode('audioUploadNode', { x: 1030, y: 480 });
  });
  const image = text('点击或拖拽上传图片');
  const drop = (target, name, type) => target.evaluate((element, [name, type]) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['invalid'], name, { type }));
    element.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  }, [name, type]);
  api.next('POST /projects/*', { status: 422, message: 'test-only detail' });
  await choose(image, file('封面.png', 'image/png', png));
  await check('node-click', ['文件损坏或无法读取', '重新导出', '封面.png'], 3);
  await drop(image, '草稿.psd', 'image/vnd.adobe.photoshop');
  await check('node-drop', ['格式不支持', '草稿.psd'], 3);
  api.next('POST /projects/*', { status: 413 });
  await choose(text('点击或拖拽上传视频'), file('广告.mp4', 'video/mp4'));
  await check('video', ['视频或音频超过 35 MB', '广告.mp4'], 4);
  await drop(text('点击或拖拽上传音频'), '旁白.wav', 'audio/wav');
  await check('audio', ['文件损坏或无法读取', '旁白.wav'], 5);

  await frame.locator('.react-flow__node-uploadNode').first().locator('.upload-node').click();
  await frame.evaluate(() => {
    const clipboardData = new DataTransfer();
    const file = new File([new Uint8Array(21_076_830)], 'over.png', { type: 'image/png' });
    clipboardData.items.add(file);
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await check('node-paste', ['图片超过 20 MB', 'over.png'], 5);
}
