// Full-viewport visual diff & mid-pan / rapid-zoom verification tool (DPR 2, no extra npm deps).
//
//   node bench/canvas-drag/grid-diff.mjs capture .reports/L8b-shots/baseline
//   node bench/canvas-drag/grid-diff.mjs capture .reports/L8b-shots/branch
//   node bench/canvas-drag/grid-diff.mjs compare .reports/L8b-shots/baseline .reports/L8b-shots/branch .reports/L8b-shots/compare
//   node bench/canvas-drag/grid-diff.mjs rapid-zoom .reports/L8b-shots/rapid-zoom
//   node bench/canvas-drag/grid-diff.mjs mid-pan .reports/L8b-shots/mid-pan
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
const ZOOMS = [0.25, 0.62, 1, 2, 4];
const THEMES = ['dark', 'light'];
const VIEWPORT = { width: 1600, height: 1000 };
const DPR = 2;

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

async function buildProductionBench() {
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
  return { buildDir, assetDir };
}

function viewportForZoom(zoom) {
  if (zoom === 0.62) return { x: 40, y: 40, zoom: 0.62 };
  // Anchor around the selected edge (edit-main -> result-1 midpoint at 1380, 350)
  // with non-integer pan offsets so nodes, text, images, selected edge, and blank grid are all in frame.
  return {
    x: Math.round(VIEWPORT.width / 2 - 1380 * zoom) + 13.5,
    y: Math.round(VIEWPORT.height / 2 - 350 * zoom) + 7.25,
    zoom,
  };
}

async function freezeAnimationsForShot(page) {
  await page.evaluate(() => {
    for (const anim of document.getAnimations()) {
      const timing = anim.effect?.getTiming?.();
      if (timing && timing.iterations === Infinity) {
        anim.pause();
        anim.currentTime = 0;
      } else {
        anim.finish();
      }
    }
  });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function waitForVisualSettle(page) {
  await page.waitForTimeout(600);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const prevSrcs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('img')).map((img) => img.currentSrc || img.getAttribute('src') || '')
    );
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('img')).every((img) => {
        const src = img.getAttribute('src');
        return !src || (img.complete && img.naturalWidth > 0);
      }),
      null,
      { timeout: 10_000 }
    );
    await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll('img')).filter((img) => img.getAttribute('src'));
      await Promise.all(imgs.map((img) => (typeof img.decode === 'function' ? img.decode().catch(() => {}) : Promise.resolve())));
    });
    await page.waitForTimeout(200);
    const nextSrcs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('img')).map((img) => img.currentSrc || img.getAttribute('src') || '')
    );
    if (prevSrcs.length === nextSrcs.length && prevSrcs.every((s, i) => s === nextSrcs[i])) {
      break;
    }
  }
}

async function openSelectedPage(browser, port) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: DPR });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/?fixture=F1&grid=1`, { waitUntil: 'load', timeout: 90_000 });
  await page.waitForFunction(() => window.__bench?.ready === true, null, { timeout: 90_000 });
  const rect = await page.evaluate(() => window.__bench.getNodeRect('result-1'));
  if (!rect) throw new Error('result-1 not rendered');
  await page.mouse.click(rect.x + rect.width / 2, rect.y + 8);
  // Move pointer away so hover handles don't linger unpredictably.
  await page.mouse.move(10, 10);
  await page.waitForTimeout(700);
  return { context, page };
}

async function collectSceneMeta(page) {
  return page.evaluate(() => {
    const toBox = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const nodes = Array.from(document.querySelectorAll('.react-flow__node')).map((el) => ({
      id: el.getAttribute('data-id') ?? '',
      selected: el.classList.contains('selected'),
      rect: toBox(el),
    }));
    const toolbars = Array.from(document.querySelectorAll('.react-flow__node-toolbar')).map(toBox);
    const chrome = Array.from(document.querySelectorAll('.react-flow ~ *')).flatMap((root) => {
      const r = root.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? [toBox(root)] : [];
    });
    const edgePaths = Array.from(document.querySelectorAll('.react-flow__edge-path, .canvas-selected-edge__flow')).map((el) => ({
      isSelectedFlow: el.classList.contains('canvas-selected-edge__flow'),
      rect: toBox(el),
    }));
    const selectedEdge = edgePaths.find((e) => e.isSelectedFlow)?.rect ?? null;
    const gridLayer = document.querySelector('.canvas-grid-background__layer');
    const gridStyle = gridLayer ? getComputedStyle(gridLayer) : null;
    return {
      viewport: window.__bench.getViewport(),
      gridSize: gridStyle ? Number.parseFloat(gridStyle.getPropertyValue('--canvas-grid-size')) : 0,
      gridDot: gridStyle ? gridStyle.getPropertyValue('--canvas-grid-dot').trim() : '',
      gridLine: gridStyle ? gridStyle.getPropertyValue('--canvas-grid-line').trim() : '',
      nodes,
      toolbars,
      chrome,
      edgePaths,
      selectedEdge,
    };
  });
}

async function capture(outDir) {
  const absOut = path.resolve(repoRoot, outDir);
  await mkdir(absOut, { recursive: true });
  const { buildDir, assetDir } = await buildProductionBench();
  const port = await getFreePort();
  const server = await startStaticServer(buildDir, assetDir, port);
  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-gpu'],
  });

  try {
    const { context, page } = await openSelectedPage(browser, port);
    const meta = { viewport: VIEWPORT, dpr: DPR, frames: {} };
    for (const theme of THEMES) {
      await page.evaluate((t) => window.__bench.setTheme?.(t), theme);
      await page.waitForTimeout(150);
      for (const zoom of ZOOMS) {
        const vp = viewportForZoom(zoom);
        await page.evaluate((v) => window.__bench.setViewport(v), vp);
        await waitForVisualSettle(page);
        await freezeAnimationsForShot(page);
        const key = `${theme}-z${zoom}`;
        const file = path.join(absOut, `full-${key}.png`);
        await page.screenshot({ path: file });
        meta.frames[key] = await collectSceneMeta(page);
        console.log(`captured ${path.relative(repoRoot, file)} (theme=${theme}, viewport=${JSON.stringify(vp)})`);
      }
    }
    await writeFile(path.join(absOut, 'meta.json'), JSON.stringify(meta, null, 2));
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function compare(dirA, dirB, outDir = dirB) {
  const absA = path.resolve(repoRoot, dirA);
  const absB = path.resolve(repoRoot, dirB);
  const absOut = path.resolve(repoRoot, outDir);
  await mkdir(absOut, { recursive: true });
  const metaA = JSON.parse(await readFile(path.join(absA, 'meta.json'), 'utf8'));
  const metaB = JSON.parse(await readFile(path.join(absB, 'meta.json'), 'utf8'));

  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    const results = [];
    for (const theme of THEMES) {
      for (const zoom of ZOOMS) {
        const key = `${theme}-z${zoom}`;
        const bufA = await readFile(path.join(absA, `full-${key}.png`));
        const bufB = await readFile(path.join(absB, `full-${key}.png`));
        const frameMeta = metaB.frames[key] ?? metaA.frames[key];

        // Pick a clean blank-grid crop (120x120 CSS px) and a selected-edge crop (120x120 CSS px)
        // for 4x zoomed side-by-side visual inspection.
        const diff = await page.evaluate(async ([b64A, b64B, fMeta, dpr, themeName, z]) => {
          const load = async (b64) => {
            const response = await fetch(`data:image/png;base64,${b64}`);
            const bitmap = await createImageBitmap(await response.blob());
            const canvas = document.createElement('canvas');
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(bitmap, 0, 0);
            return { bitmap, data: ctx.getImageData(0, 0, canvas.width, canvas.height) };
          };
          const a = await load(b64A);
          const b = await load(b64B);
          const { width, height } = a.data;
          if (width !== b.data.width || height !== b.data.height) {
            return { error: `dimension mismatch ${width}x${height} vs ${b.data.width}x${b.data.height}` };
          }

          // Build a mask of non-grid pixels (nodes, toolbars, edge bounding boxes, chrome)
          // inflated by 2 CSS px so we can verify nodes/text/images/edges have 0 pixel diff.
          const isOccupied = new Uint8Array(width * height);
          const markRect = (rect, padCss = 0) => {
            if (!rect || rect.width <= 0 || rect.height <= 0) return;
            const x0 = Math.max(0, Math.min(width, Math.floor((rect.x - padCss) * dpr)));
            const y0 = Math.max(0, Math.min(height, Math.floor((rect.y - padCss) * dpr)));
            const x1 = Math.max(0, Math.min(width, Math.ceil((rect.x + rect.width + padCss) * dpr)));
            const y1 = Math.max(0, Math.min(height, Math.ceil((rect.y + rect.height + padCss) * dpr)));
            if (x1 <= x0 || y1 <= y0) return;
            for (let py = y0; py < y1; py += 1) {
              isOccupied.fill(1, py * width + x0, py * width + x1);
            }
          };
          // Node interior (inset 2px to avoid outer transparent shadow blending with grid behind it)
          const isNodeInterior = new Uint8Array(width * height);
          const markInterior = (rect) => {
            if (!rect || rect.width <= 8 || rect.height <= 8) return;
            const x0 = Math.max(0, Math.min(width, Math.ceil((rect.x + 2) * dpr)));
            const y0 = Math.max(0, Math.min(height, Math.ceil((rect.y + 2) * dpr)));
            const x1 = Math.max(0, Math.min(width, Math.floor((rect.x + rect.width - 2) * dpr)));
            const y1 = Math.max(0, Math.min(height, Math.floor((rect.y + rect.height - 2) * dpr)));
            if (x1 <= x0 || y1 <= y0) return;
            for (let py = y0; py < y1; py += 1) {
              isNodeInterior.fill(1, py * width + x0, py * width + x1);
            }
          };
          for (const n of fMeta.nodes ?? []) {
            markRect(n.rect, 24);
            markInterior(n.rect);
          }
          for (const tb of fMeta.toolbars ?? []) {
            markRect(tb, 24);
          }
          for (const ch of fMeta.chrome ?? []) {
            markRect(ch, 16);
          }
          for (const ep of fMeta.edgePaths ?? []) {
            markRect(ep.rect, 8);
          }

          let diffAny = 0;
          let diffGt2 = 0;
          let maxChannelDiff = 0;
          let nodeInteriorDiffAny = 0;
          let nodeInteriorMaxCh = 0;
          let edgeBoxDiffGt1 = 0;
          let gridOnlyDiffAny = 0;
          let gridOnlyMaxCh = 0;
          let gridOnlyTotal = 0;
          const total = width * height;
          for (let p = 0; p < total; p += 1) {
            const idx = p * 4;
            const m = Math.max(
              Math.abs(a.data.data[idx] - b.data.data[idx]),
              Math.abs(a.data.data[idx + 1] - b.data.data[idx + 1]),
              Math.abs(a.data.data[idx + 2] - b.data.data[idx + 2]),
              Math.abs(a.data.data[idx + 3] - b.data.data[idx + 3]),
            );
            if (m > 0) diffAny += 1;
            if (m > 2) diffGt2 += 1;
            if (m > maxChannelDiff) maxChannelDiff = m;
            if (isNodeInterior[p]) {
              if (m > 0) nodeInteriorDiffAny += 1;
              if (m > nodeInteriorMaxCh) nodeInteriorMaxCh = m;
            }
            if (!isOccupied[p]) {
              gridOnlyTotal += 1;
              if (m > 0) gridOnlyDiffAny += 1;
              if (m > gridOnlyMaxCh) gridOnlyMaxCh = m;
            }
          }

          // Measure grid dot lattice phase offset in a blank grid region via peak cross-correlation.
          // Find a 160x160 CSS px blank patch (not overlapping any node/edge/toolbar/chrome).
          const patchCss = 140;
          let blankPatch = { x: 420, y: 120 };
          outer: for (let gy = 80; gy <= 1000 - patchCss - 80; gy += 40) {
            for (let gx = 120; gx <= 1600 - patchCss - 120; gx += 40) {
              let clean = true;
              for (let py = gy * dpr; py < (gy + patchCss) * dpr && clean; py += 8) {
                for (let px = gx * dpr; px < (gx + patchCss) * dpr; px += 8) {
                  if (isOccupied[py * width + px]) { clean = false; break; }
                }
              }
              if (clean) { blankPatch = { x: gx, y: gy }; break outer; }
            }
          }

          // Measure 2D sub-pixel phase shift (in CSS px) between A and B inside blankPatch
          // by evaluating SAD across integer device-px shifts [-4..4] and parabolic refinement.
          const bx0 = Math.round(blankPatch.x * dpr);
          const by0 = Math.round(blankPatch.y * dpr);
          const bw = Math.round(patchCss * dpr);
          const bh = Math.round(patchCss * dpr);
          const lum = (imgData, px, py) => {
            const i = (py * width + px) * 4;
            return imgData.data[i] + imgData.data[i + 1] + imgData.data[i + 2];
          };
          const sadAt = (dx, dy) => {
            let s = 0;
            for (let y = 6; y < bh - 6; y += 1) {
              for (let x = 6; x < bw - 6; x += 1) {
                s += Math.abs(lum(a.data, bx0 + x, by0 + y) - lum(b.data, bx0 + x + dx, by0 + y + dy));
              }
            }
            return s;
          };
          let bestDx = 0;
          let bestDy = 0;
          let bestSad = Infinity;
          for (let dy = -4; dy <= 4; dy += 1) {
            for (let dx = -4; dx <= 4; dx += 1) {
              const s = sadAt(dx, dy);
              if (s < bestSad) { bestSad = s; bestDx = dx; bestDy = dy; }
            }
          }
          const phaseOffsetPx = Math.hypot(bestDx / dpr, bestDy / dpr);

          // Render 4x zoomed side-by-side comparison PNGs (baseline | branch) for blank grid and selected edge.
          const makeSideBySide4x = (cropX, cropY, cropW, cropH) => {
            const scale = 4;
            const gapPx = 8;
            const sx = Math.max(0, Math.min(width - cropW, Math.round(cropX * dpr)));
            const sy = Math.max(0, Math.min(height - cropH, Math.round(cropY * dpr)));
            const c = document.createElement('canvas');
            c.width = cropW * scale * 2 + gapPx;
            c.height = cropH * scale;
            const ctx = c.getContext('2d');
            ctx.imageSmoothingEnabled = false;
            ctx.fillStyle = '#ff00ff';
            ctx.fillRect(0, 0, c.width, c.height);
            ctx.drawImage(a.bitmap, sx, sy, cropW, cropH, 0, 0, cropW * scale, cropH * scale);
            ctx.drawImage(b.bitmap, sx, sy, cropW, cropH, cropW * scale + gapPx, 0, cropW * scale, cropH * scale);
            return c.toDataURL('image/png').split(',')[1];
          };

          const gridCrop4x = makeSideBySide4x(blankPatch.x, blankPatch.y, 160, 160);
          let edgeCrop4x = null;
          if (fMeta.selectedEdge) {
            const er = fMeta.selectedEdge;
            const cx = er.x + er.width / 2 - 40;
            const cy = er.y + er.height / 2 - 40;
            edgeCrop4x = makeSideBySide4x(cx, cy, 160, 160);
          }

          return {
            theme: themeName,
            zoom: z,
            width,
            height,
            totalPixels: total,
            diffAny,
            diffAnyPct: (diffAny / total) * 100,
            diffGt2,
            diffGt2Pct: (diffGt2 / total) * 100,
            maxChannelDiff,
            nodeInteriorDiffAny,
            nodeInteriorMaxCh,
            edgeBoxDiffGt1,
            gridOnlyTotal,
            gridOnlyDiffAny,
            gridOnlyMaxCh,
            phaseOffsetPx,
            blankPatch,
            gridCrop4x,
            edgeCrop4x,
          };
        }, [bufA.toString('base64'), bufB.toString('base64'), frameMeta, DPR, theme, zoom]);

        if (diff.gridCrop4x) {
          await writeFile(path.join(absOut, `crop4x-grid-${key}.png`), Buffer.from(diff.gridCrop4x, 'base64'));
        }
        if (diff.edgeCrop4x) {
          await writeFile(path.join(absOut, `crop4x-edge-${key}.png`), Buffer.from(diff.edgeCrop4x, 'base64'));
        }
        const { gridCrop4x: _g, edgeCrop4x: _e, ...summary } = diff;
        results.push(summary);
        console.log(
          `${key.padEnd(12)}: diffAny=${summary.diffAnyPct.toFixed(4)}% maxCh=${summary.maxChannelDiff} `
          + `nodeInteriorDiff=${summary.nodeInteriorDiffAny} (maxCh=${summary.nodeInteriorMaxCh}) `
          + `gridOnlyMaxCh=${summary.gridOnlyMaxCh} phaseOffset=${summary.phaseOffsetPx.toFixed(2)}px`
        );
      }
    }
    await writeFile(path.join(absOut, 'diff.json'), JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

async function rapidZoomCheck(outDir, refDir) {
  const absOut = path.resolve(repoRoot, outDir);
  await mkdir(absOut, { recursive: true });
  const { buildDir, assetDir } = await buildProductionBench();
  const port = await getFreePort();
  const server = await startStaticServer(buildDir, assetDir, port);
  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-gpu'],
  });
  try {
    const { context, page } = await openSelectedPage(browser, port);
    // Capture clean settled reference at 0.62
    await page.evaluate(() => window.__bench.setViewport({ x: 40, y: 40, zoom: 0.62 }));
    await waitForVisualSettle(page);
    await freezeAnimationsForShot(page);
    const refFile = path.join(absOut, 'rapid-zoom-ref.png');
    await page.screenshot({ path: refFile });

    // Rapid zoom 0.1 <-> 5 back and forth (L7c rapid-zoom method), then settle at (40, 40, 0.62)
    const seq = [0.1, 5, 0.12, 4.8, 0.1, 5, 0.25, 3.5, 0.1, 5, 0.62];
    for (const z of seq) {
      await page.evaluate((zoom) => window.__bench.setViewport({ x: 40, y: 40, zoom }), z);
      await page.waitForTimeout(30);
    }
    await waitForVisualSettle(page);
    await freezeAnimationsForShot(page);
    const afterFile = path.join(absOut, 'rapid-zoom-after.png');
    await page.screenshot({ path: afterFile });

    const bufA = (await readFile(refFile)).toString('base64');
    const bufB = (await readFile(afterFile)).toString('base64');
    const diff = await page.evaluate(async ([a, b]) => {
      const load = async (b64) => {
        const res = await fetch(`data:image/png;base64,${b64}`);
        const bmp = await createImageBitmap(await res.blob());
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(bmp, 0, 0);
        return ctx.getImageData(0, 0, c.width, c.height);
      };
      const ia = await load(a);
      const ib = await load(b);
      let diffAny = 0; let maxCh = 0;
      for (let i = 0; i < ia.data.length; i += 4) {
        const m = Math.max(
          Math.abs(ia.data[i] - ib.data[i]),
          Math.abs(ia.data[i + 1] - ib.data[i + 1]),
          Math.abs(ia.data[i + 2] - ib.data[i + 2]),
          Math.abs(ia.data[i + 3] - ib.data[i + 3]),
        );
        if (m > 0) diffAny += 1;
        if (m > maxCh) maxCh = m;
      }
      return { total: ia.width * ia.height, diffAny, maxCh };
    }, [bufA, bufB]);
    console.log(`rapid-zoom 0.1<->5 settle diff: diffAny=${diff.diffAny}/${diff.total} maxCh=${diff.maxCh}`);
    await writeFile(path.join(absOut, 'rapid-zoom.json'), JSON.stringify(diff, null, 2));
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
  void refDir;
}

async function midPanShots(outDir) {
  const absOut = path.resolve(repoRoot, outDir);
  await mkdir(absOut, { recursive: true });
  const { buildDir, assetDir } = await buildProductionBench();
  const port = await getFreePort();
  const server = await startStaticServer(buildDir, assetDir, port);
  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-gpu'],
  });
  try {
    const { context, page } = await openSelectedPage(browser, port);
    const startX = 32;
    const startY = 608;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    for (let step = 1; step <= 120; step += 1) {
      await page.mouse.move(startX + step * 8, startY - step * 5);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      if (step === 40 || step === 80 || step === 120) {
        const file = path.join(absOut, `mid-pan-step${step}.png`);
        await page.screenshot({ path: file });
        console.log(`captured ${path.relative(repoRoot, file)}`);
      }
    }
    await page.mouse.up();
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

const [cmd, arg1, arg2, arg3] = process.argv.slice(2);
if (cmd === 'capture' && arg1) {
  await capture(arg1);
} else if (cmd === 'compare' && arg1 && arg2) {
  await compare(arg1, arg2, arg3 || arg2);
} else if (cmd === 'rapid-zoom' && arg1) {
  await rapidZoomCheck(arg1, arg2);
} else if (cmd === 'mid-pan' && arg1) {
  await midPanShots(arg1);
} else {
  console.error('Usage: node bench/canvas-drag/grid-diff.mjs capture <dir> | compare <dirA> <dirB> [outDir] | rapid-zoom <dir> | mid-pan <dir>');
  process.exitCode = 1;
}
