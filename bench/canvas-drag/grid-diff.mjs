// Captures settled grid screenshots at zooms 0.25/0.5/1/2/4 (DPR 2) and compares
// two capture directories pixel-by-pixel inside Chromium (no extra npm deps).
//
//   node bench/canvas-drag/grid-diff.mjs capture .reports/bench/grid-baseline
//   node bench/canvas-drag/grid-diff.mjs capture .reports/bench/grid-after
//   node bench/canvas-drag/grid-diff.mjs compare .reports/bench/grid-baseline .reports/bench/grid-after
import { createServer } from 'node:http';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { ensureAssets } from './assets.mjs';

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(benchDir, '../..');
const reportsDir = path.join(repoRoot, '.reports/bench');
const ZOOMS = [0.25, 0.5, 1, 2, 4];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function resolveChromium() {
  const candidates = [];
  if (process.env.BENCH_CHROME_PATH) candidates.push(process.env.BENCH_CHROME_PATH);
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), '.cache/ms-playwright'),
    path.join(os.homedir(), 'Library/Caches/ms-playwright'),
  ].filter(Boolean);
  for (const cacheRoot of cacheRoots) {
    if (!existsSync(cacheRoot)) continue;
    for (const entry of readdirSync(cacheRoot)) {
      if (!entry.startsWith('chromium-')) continue;
      for (const relative of [
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      ]) {
        const candidate = path.join(cacheRoot, entry, relative);
        if (existsSync(candidate)) candidates.push(candidate);
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error('no Chromium found');
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function startStaticServer(rootDir, assetDir, port) {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    const filePath = url.pathname.startsWith('/bench-img/')
      ? path.join(assetDir, path.basename(url.pathname))
      : path.join(rootDir, url.pathname === '/' ? '/index.html' : url.pathname);
    if (!existsSync(filePath)) {
      response.writeHead(404).end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream' });
    createReadStream(filePath).pipe(response);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return server;
}

async function capture(outDir) {
  const absOut = path.resolve(repoRoot, outDir);
  await mkdir(absOut, { recursive: true });
  const assetDir = path.join(reportsDir, 'assets');
  await ensureAssets(assetDir, 9, 2048);
  const buildDir = path.join(reportsDir, 'build');
  process.env.BENCH_OUT_DIR = buildDir;
  process.env.BENCH_PROFILE_REACT = '0';
  process.env.BENCH_PROBES = '';
  await build({
    configFile: path.join(benchDir, 'vite.config.ts'),
    logLevel: 'warn',
    build: { outDir: buildDir },
    mode: 'production',
  });

  const port = await getFreePort();
  const server = await startStaticServer(buildDir, assetDir, port);
  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-gpu'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 800, height: 600 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/?fixture=F1&grid=1`, { waitUntil: 'load', timeout: 90_000 });
    await page.waitForFunction(() => window.__bench?.ready === true, null, { timeout: 90_000 });
    // Hide everything except the grid background so every pixel is pure grid.
    await page.addStyleTag({
      content: `
        .react-flow > :not(.canvas-grid-background),
        .react-flow ~ * { display: none !important; }
      `,
    });

    for (const zoom of ZOOMS) {
      // Apply a realistic non-zero pan offset that exercises offset normalization at every zoom.
      const viewport = { x: -137.5 * zoom + 43, y: -89.25 * zoom + 29, zoom };
      await page.evaluate((vp) => window.__bench.setViewport(vp), viewport);
      // Wait past any settle timer so the grid has settled to its static appearance.
      await page.waitForTimeout(400);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const file = path.join(absOut, `grid-z${zoom}.png`);
      await page.screenshot({ path: file });
      console.log(`captured ${path.relative(repoRoot, file)} (viewport=${JSON.stringify(viewport)})`);
    }
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function compare(dirA, dirB) {
  const absA = path.resolve(repoRoot, dirA);
  const absB = path.resolve(repoRoot, dirB);
  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    const results = [];
    for (const zoom of ZOOMS) {
      const bufA = await readFile(path.join(absA, `grid-z${zoom}.png`));
      const bufB = await readFile(path.join(absB, `grid-z${zoom}.png`));
      const b64A = bufA.toString('base64');
      const b64B = bufB.toString('base64');
      const diff = await page.evaluate(async ([a, b]) => {
        const load = async (b64) => {
          const response = await fetch(`data:image/png;base64,${b64}`);
          const bitmap = await createImageBitmap(await response.blob());
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(bitmap, 0, 0);
          return ctx.getImageData(0, 0, canvas.width, canvas.height);
        };
        const imgA = await load(a);
        const imgB = await load(b);
        if (imgA.width !== imgB.width || imgA.height !== imgB.height) {
          return { error: `dimension mismatch ${imgA.width}x${imgA.height} vs ${imgB.width}x${imgB.height}` };
        }
        const total = imgA.width * imgA.height;
        let diffAny = 0;
        let diffGt2 = 0;
        let diffGt8 = 0;
        let maxChannelDiff = 0;
        for (let index = 0; index < imgA.data.length; index += 4) {
          const dr = Math.abs(imgA.data[index] - imgB.data[index]);
          const dg = Math.abs(imgA.data[index + 1] - imgB.data[index + 1]);
          const db = Math.abs(imgA.data[index + 2] - imgB.data[index + 2]);
          const da = Math.abs(imgA.data[index + 3] - imgB.data[index + 3]);
          const m = Math.max(dr, dg, db, da);
          if (m > 0) diffAny += 1;
          if (m > 2) diffGt2 += 1;
          if (m > 8) diffGt8 += 1;
          if (m > maxChannelDiff) maxChannelDiff = m;
        }
        return {
          width: imgA.width,
          height: imgA.height,
          totalPixels: total,
          diffAny,
          diffAnyPct: (diffAny / total) * 100,
          diffGt2,
          diffGt2Pct: (diffGt2 / total) * 100,
          diffGt8,
          diffGt8Pct: (diffGt8 / total) * 100,
          maxChannelDiff,
        };
      }, [b64A, b64B]);
      results.push({ zoom, ...diff });
      console.log(
        `zoom=${zoom}: any=${diff.diffAnyPct.toFixed(4)}% (${diff.diffAny}/${diff.totalPixels}), ` +
        `>2=${diff.diffGt2Pct.toFixed(4)}%, >8=${diff.diffGt8Pct.toFixed(4)}%, maxCh=${diff.maxChannelDiff}`
      );
    }
    await writeFile(path.join(absB, 'diff.json'), JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

const [cmd, arg1, arg2] = process.argv.slice(2);
if (cmd === 'capture' && arg1) {
  await capture(arg1);
} else if (cmd === 'compare' && arg1 && arg2) {
  await compare(arg1, arg2);
} else {
  console.error('Usage: node bench/canvas-drag/grid-diff.mjs capture <dir> | compare <dirA> <dirB>');
  process.exitCode = 1;
}
