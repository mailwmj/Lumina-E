import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const PROTO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(PROTO_DIR, 'dist');
const OUT_DIR = path.join(PROTO_DIR, 'screenshots');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

function findChromium() {
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  for (const dir of fs.readdirSync(base).filter((d) => d.startsWith('chromium-')).sort().reverse()) {
    for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const p = path.join(base, dir, sub);
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error('No chromium binary found in ~/.cache/ms-playwright');
}

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  for (const id of ['playwright', 'playwright-core', '/home/mir/Documents/Personal-website/node_modules/playwright-core', '/home/mir/Documents/Thor-paseo/node_modules/playwright-core']) {
    try { return req(id); } catch { /* next */ }
  }
  throw new Error('Could not resolve playwright / playwright-core');
}

function startServer(rootDir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const rel = ((req.url || '/').split('?')[0] === '/' ? 'index.html' : (req.url || '').split('?')[0].replace(/^\/+/, ''));
      const full = path.join(rootDir, rel);
      if (!full.startsWith(rootDir) || !fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      fs.createReadStream(full).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function run() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { chromium } = loadPlaywright();
  const { server, url } = await startServer(DIST_DIR);
  const browser = await chromium.launch({ executablePath: findChromium(), headless: true });

  try {
    const fp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const fErrs = [];
    fp.on('console', (m) => m.type() === 'error' && fErrs.push(m.text()));
    await fp.goto(`file://${path.join(DIST_DIR, 'index.html')}`, { waitUntil: 'networkidle' });
    await fp.waitForTimeout(300);
    const fLen = await fp.evaluate(() => document.getElementById('root')?.innerHTML.length ?? 0);
    console.log(`[file://] rootHTML=${fLen} errors=${fErrs.length}`);
    await fp.close();

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    const shot = async (name, q, fn) => {
      await page.goto(`${url}/${q}`, { waitUntil: 'networkidle' });
      await page.evaluate(() => document.fonts.ready);
      if (fn) await fn(page);
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(OUT_DIR, name) });
      console.log('Saved', name);
    };

    await shot('scene-A-dark.png', '?scene=A&theme=dark');
    await shot('scene-B-dark.png', '?scene=B&theme=dark');
    await shot('scene-B-confirm-dark.png', '?scene=B&theme=dark', async (p) => {
      await p.locator('[data-bg-warning="front"]').hover();
      await p.waitForTimeout(180);
      const tip = await p.getByRole('tooltip').textContent();
      if (!tip?.includes('背景会被生成为模型的一部分')) throw new Error(`Missing bg warning tooltip: ${tip}`);
      await p.getByRole('button', { name: '生成', exact: true }).click();
      await p.waitForTimeout(20);
    });
    await shot('scene-B-matted-dark.png', '?scene=B&theme=dark', (p) => p.getByRole('button', { name: '去除背景' }).first().click());
    await shot('scene-C-dark.png', '?scene=C&theme=dark');
    await shot('scene-C-hover-menu-dark.png', '?scene=C&theme=dark', async (p) => {
      await p.locator('[data-slot="left_front"]').click();
      await p.locator('[data-slot="back"]').hover();
      await p.waitForTimeout(180);
    });
    await shot('scene-D-dark.png', '?scene=D&theme=dark', async (p) => {
      const pbrCount = await p.getByText('PBR 贴图').count();
      if (pbrCount !== 0) throw new Error('Expected texture controls hidden in white-model mode');
    });
    await shot('scene-E-dark.png', '?scene=E&theme=dark');
    await shot('scene-F-dark.png', '?scene=F&theme=dark', async (p) => {
      const nBox = await p.locator('[data-node-id="f-result"]').boundingBox();
      const tBox = await p.locator('[data-node-toolbar="f-result"]').boundingBox();
      const diff = Math.abs((nBox.x + nBox.width / 2) - (tBox.x + tBox.width / 2));
      if (diff > 1.5) throw new Error(`Toolbar not centered on node: diff=${diff.toFixed(2)}px`);
    });
    await shot('scene-F-splitting-dark.png', '?scene=F&theme=dark&split=splitting');
    await shot('scene-F-expired-dark.png', '?scene=F&theme=dark&split=expired');
    await shot('scene-F-download-result-dark.png', '?scene=F&theme=dark', async (p) => {
      await p.getByRole('button', { name: '下载', exact: true }).click();
    });
    await shot('scene-F-download-split-dark.png', '?scene=F&theme=dark', async (p) => {
      await p.locator('[data-node-id="f-split-result"]').click();
      await p.getByRole('button', { name: '下载', exact: true }).click();
    });
    await shot('scene-F-viewer-dark.png', '?scene=F&theme=dark', async (p) => {
      // Verify standard result viewer hides parts list
      await p.getByRole('button', { name: '查看', exact: true }).click();
      if (await p.locator('[data-viewer-parts]').count() !== 0) throw new Error('Normal result viewer should hide parts list');
      await p.keyboard.press('Escape');
      // Open split result viewer (shows parts list + download icons + top-right download button)
      await p.locator('[data-node-id="f-split-result"]').click();
      await p.getByRole('button', { name: '查看', exact: true }).click();
      if (await p.locator('[data-viewer-parts]').count() !== 1) throw new Error('Split result viewer should show parts list');
    });
    await shot('scene-C-light.png', '?scene=C&theme=light');
    await shot('scene-F-light.png', '?scene=F&theme=light');

    // Verify collapsible params summary line
    await page.goto(`${url}/?scene=C&theme=dark`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '参数' }).click();
    const summary = await page.locator('[data-params-summary]').textContent();
    console.log('[collapsed summary]', summary);
    if (!summary?.includes('1200000 面')) throw new Error(`Unexpected summary: ${summary}`);
    if (errs.length) throw new Error(`Page errors: ${errs.join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch((e) => { console.error(e); process.exit(1); });
