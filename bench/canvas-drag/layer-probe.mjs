// CDP LayerTree probe: inspects composited layers, paint counts, DOM owners,
// and grid layer memory at 1440x900@DPR2 and 1600x1000@DPR2, plus drag layer attribution.
import { createServer } from 'node:http';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(benchDir, '../..');
const reportsDir = path.join(repoRoot, '.reports/bench');
const buildDir = path.join(reportsDir, 'build');
const assetDir = path.join(reportsDir, 'assets');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function resolveChromium() {
  const cache = path.join(os.homedir(), '.cache/ms-playwright');
  const dir = readdirSync(cache).find((entry) => entry.startsWith('chromium-'));
  return path.join(cache, dir, 'chrome-linux64/chrome');
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startServer(port) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const filePath = url.pathname.startsWith('/bench-img/')
      ? path.join(assetDir, path.basename(url.pathname))
      : path.join(buildDir, url.pathname === '/' ? '/index.html' : url.pathname);
    if (!existsSync(filePath)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream' });
    createReadStream(filePath).pipe(res);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return server;
}

async function describeLayers(cdp, layers) {
  const out = [];
  for (const layer of layers) {
    let owner = '(none)';
    if (layer.backendNodeId) {
      try {
        const { node } = await cdp.send('DOM.describeNode', { backendNodeId: layer.backendNodeId });
        const attrs = node.attributes ?? [];
        const clsIdx = attrs.indexOf('class');
        const idIdx = attrs.indexOf('id');
        const dataIdIdx = attrs.indexOf('data-id');
        owner = `<${node.localName || node.nodeName}`
          + (idIdx >= 0 ? `#${attrs[idIdx + 1]}` : '')
          + (clsIdx >= 0 ? `.${attrs[clsIdx + 1].split(/\s+/).slice(0, 3).join('.')}` : '')
          + (dataIdIdx >= 0 ? `[data-id=${attrs[dataIdIdx + 1]}]` : '')
          + '>';
      } catch {
        owner = `backendNodeId=${layer.backendNodeId}`;
      }
    }
    let reasons = [];
    try {
      const res = await cdp.send('LayerTree.compositingReasons', { layerId: layer.layerId });
      reasons = res.compositingReasonIds ?? res.compositingReasons ?? [];
    } catch {
      reasons = [];
    }
    out.push({
      layerId: layer.layerId,
      owner,
      width: Math.round(layer.width),
      height: Math.round(layer.height),
      paintCount: layer.paintCount,
      drawsContent: layer.drawsContent,
      reasons,
    });
  }
  return out;
}

const port = await getFreePort();
const server = await startServer(port);
const browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
  args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-gpu'],
});

try {
  // Part 1: Drag layer attribution (1600x1000 @ DPR 1, matching drag bench)
  {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    let latestLayers = [];
    const paintedLayerIds = new Map();
    cdp.on('LayerTree.layerTreeDidChange', (event) => {
      if (event.layers) latestLayers = event.layers;
    });
    cdp.on('LayerTree.layerPainted', (event) => {
      const prev = paintedLayerIds.get(event.layerId) ?? { count: 0, rects: [] };
      prev.count += 1;
      if (prev.rects.length < 3) prev.rects.push(event.clip);
      paintedLayerIds.set(event.layerId, prev);
    });
    await page.goto(`http://127.0.0.1:${port}/?fixture=F1&grid=1`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__bench?.ready === true, null, { timeout: 60_000 });
    await cdp.send('DOM.enable');
    await cdp.send('DOM.getDocument', { depth: 0 });
    await cdp.send('LayerTree.enable');
    await page.evaluate(() => {
      document.body.style.outline = '1px solid transparent';
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });

    const dragId = await page.evaluate(() => window.__bench.dragNodeId);
    const rect = await page.evaluate((id) => window.__bench.getNodeRect(id), dragId);
    await page.mouse.click(rect.x + rect.width / 2, rect.y + 8);
    await page.waitForTimeout(300);

    paintedLayerIds.clear();
    const layersBefore = await describeLayers(cdp, latestLayers);
    const startX = rect.x + rect.width / 2;
    const startY = rect.y + 10;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    for (let step = 1; step <= 20; step += 1) {
      await page.mouse.move(startX + step * 4, startY);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(0))));
    }
    const layersDuring = await describeLayers(cdp, latestLayers);
    await page.mouse.up();
    await page.waitForTimeout(100);

    console.log('=== DRAG LAYER ATTRIBUTION (20 steps @ 1600x1000 DPR 1) ===');
    console.log('Total layers:', layersDuring.length);
    for (const layer of layersDuring) {
      const before = layersBefore.find((b) => b.layerId === layer.layerId);
      const paintDelta = before ? layer.paintCount - before.paintCount : layer.paintCount;
      const paintedEvent = paintedLayerIds.get(layer.layerId);
      if (layer.drawsContent || paintDelta > 0 || paintedEvent) {
        console.log(
          `  layer=${layer.layerId} owner=${layer.owner} size=${layer.width}x${layer.height} ` +
          `paintCount=${layer.paintCount}(+${paintDelta}) paintedEvents=${paintedEvent?.count ?? 0} ` +
          `sampleClip=${paintedEvent ? JSON.stringify(paintedEvent.rects[0]) : '-'} ` +
          `reasons=${layer.reasons.join(',')}`
        );
      }
    }
    await context.close();
  }

  // Part 2: Grid layer memory at 1440x900@DPR2 and 1600x1000@DPR2
  for (const vp of [
    { width: 1440, height: 900, dpr: 2 },
    { width: 1600, height: 1000, dpr: 2 },
  ]) {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    let latestLayers = [];
    cdp.on('LayerTree.layerTreeDidChange', (event) => {
      if (event.layers) latestLayers = event.layers;
    });
    await page.goto(`http://127.0.0.1:${port}/?fixture=F1&grid=1`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__bench?.ready === true, null, { timeout: 60_000 });
    await cdp.send('DOM.enable');
    await cdp.send('DOM.getDocument', { depth: 0 });
    await cdp.send('LayerTree.enable');
    await page.evaluate(() => {
      document.body.style.outline = '1px solid transparent';
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    await page.waitForTimeout(200);
    const described = await describeLayers(cdp, latestLayers);
    console.log(`\n=== GRID LAYER MEMORY (${vp.width}x${vp.height} @ DPR ${vp.dpr}, layers=${described.length}) ===`);
    for (const layer of described) {
      if (layer.drawsContent) {
        const devW = layer.width * vp.dpr;
        const devH = layer.height * vp.dpr;
        const rgbaMB = (devW * devH * 4) / (1024 * 1024);
        console.log(
          `  layer=${layer.layerId} owner=${layer.owner} css=${layer.width}x${layer.height} ` +
          `devPx=${devW}x${devH} fullBitmapRGBA=${rgbaMB.toFixed(1)}MB reasons=${layer.reasons.join(',')}`
        );
      }
    }
    await context.close();
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
