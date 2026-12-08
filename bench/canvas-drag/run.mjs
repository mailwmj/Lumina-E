// Canvas drag bench runner.
//
//   npm run bench:canvas-drag -- --fixture F1 --throttle 1 --runs 3
//
// Builds bench/canvas-drag (separate Vite config, never the app build), serves
// it on a random free port, drives a real mouse drag with playwright-core, and
// records a Chromium trace per run. Output JSON goes to .reports/bench/.
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright-core';
import { build } from 'vite';
import { ensureAssets } from './assets.mjs';
import { analyzeInteractionTrace, analyzeTrace, findLongestTasks } from './trace.mjs';

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(benchDir, '../..');
const reportsDir = path.join(repoRoot, '.reports/bench');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function parseArgs(argv) {
  const args = {
    fixture: 'F1',
    throttle: 1,
    floor: false,
    runs: 3,
    steps: 120,
    stepPx: 4,
    drag: 'single',
    headless: true,
    keepTrace: false,
    profileReact: false,
    rebuild: true,
    routing: 'spline',
    css: '',
    scenario: 'drag',
    zoomGroup: 'both',
    zoomMin: 0.5,
    zoomMax: 2,
    jitterCase: 'after-zoom-0',
    probe: '',
    engine: 'chromium',
    gpu: 'auto',
    grid: false,
    out: reportsDir,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      return argv[index];
    };
    switch (arg) {
      case '--fixture': args.fixture = next().toUpperCase(); break;
      case '--throttle': args.throttle = Number(next()); break;
      case '--floor': args.floor = true; break;
      case '--runs': args.runs = Number(next()); break;
      case '--steps': args.steps = Number(next()); break;
      case '--step-px': args.stepPx = Number(next()); break;
      case '--drag': args.drag = next(); break;
      case '--routing': args.routing = next(); break;
      case '--css': args.css = next(); break;
      case '--scenario': args.scenario = next(); break;
      case '--zoom-group': args.zoomGroup = next(); break;
      case '--zoom-min': args.zoomMin = Number(next()); break;
      case '--zoom-max': args.zoomMax = Number(next()); break;
      case '--jitter-case': args.jitterCase = next(); break;
      case '--probe': args.probe = next(); break;
      case '--engine': args.engine = next(); break;
      case '--gpu': args.gpu = next(); break;
      case '--grid': args.grid = true; break;
      case '--out': args.out = path.resolve(repoRoot, next()); break;
      case '--headed': args.headless = false; break;
      case '--headless': args.headless = true; break;
      case '--keep-trace': args.keepTrace = true; break;
      case '--profile-react': args.profileReact = true; break;
      case '--no-build': args.rebuild = false; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (args.drag !== 'single' && args.drag !== 'marquee10' && args.drag !== 'edge-autopan') {
    throw new Error(`--drag must be single, marquee10 or edge-autopan (got ${args.drag})`);
  }
  if (!['drag', 'zoom', 'jitter'].includes(args.scenario)) {
    throw new Error(`--scenario must be drag, zoom or jitter (got ${args.scenario})`);
  }
  if (!['chromium', 'webkit'].includes(args.engine)) {
    throw new Error(`--engine must be chromium or webkit (got ${args.engine})`);
  }
  return args;
}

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
  candidates.push(
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
  );
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error('no Chromium found; set BENCH_CHROME_PATH');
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
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
      let filePath;
      if (url.pathname.startsWith('/bench-img/')) {
        filePath = path.join(assetDir, path.basename(url.pathname));
      } else {
        const relative = url.pathname === '/' ? '/index.html' : url.pathname;
        filePath = path.join(rootDir, relative);
      }
      if (!existsSync(filePath)) {
        response.writeHead(404).end('not found');
        return;
      }
      response.writeHead(200, {
        'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      createReadStream(filePath).pipe(response);
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return server;
}

async function buildBench(outDir) {
  await build({
    configFile: path.join(benchDir, 'vite.config.ts'),
    logLevel: 'warn',
    build: { outDir },
    mode: 'production',
  });
}

async function readCdpStream(cdp, handle) {
  const chunks = [];
  for (;;) {
    const result = await cdp.send('IO.read', { handle, size: 4 * 1024 * 1024 });
    if (result.base64Encoded) {
      chunks.push(Buffer.from(result.data, 'base64'));
    } else {
      chunks.push(Buffer.from(result.data, 'utf8'));
    }
    if (result.eof) break;
  }
  return Buffer.concat(chunks);
}

const TRACE_CATEGORIES = [
  'devtools.timeline',
  'blink.user_timing',
  'disabled-by-default-devtools.timeline.frame',
  'cc',
  'v8',
  'blink',
];

function summarizeCpuProfile(profile) {
  const nodesById = new Map(profile.nodes.map((node) => [node.id, node]));
  const selfMicros = new Map();
  for (let index = 0; index < profile.samples.length; index += 1) {
    const node = nodesById.get(profile.samples[index]);
    if (!node) continue;
    const delta = profile.timeDeltas[index] ?? 0;
    if (delta <= 0) continue;
    const frame = node.callFrame;
    const file = frame.url ? frame.url.replace(/^.*\//, '') : '(native)';
    const key = `${frame.functionName || '(anonymous)'} @ ${file}:${frame.lineNumber + 1}`;
    selfMicros.set(key, (selfMicros.get(key) ?? 0) + delta);
  }
  const totalMicros = [...selfMicros.values()].reduce((sum, value) => sum + value, 0);
  const isNoise = (key) =>
    key.startsWith('(idle)') || key.startsWith('(program)') || key.startsWith('(garbage collector)');
  const scriptMicros = [...selfMicros.entries()]
    .filter(([key]) => !isNoise(key))
    .reduce((sum, [, value]) => sum + value, 0);
  const entries = [...selfMicros.entries()]
    .filter(([key]) => !isNoise(key))
    .map(([key, micros]) => ({
      key,
      selfMs: micros / 1000,
      share: scriptMicros > 0 ? (micros / scriptMicros) * 100 : 0,
    }))
    .sort((a, b) => b.selfMs - a.selfMs);
  return {
    totalMs: totalMicros / 1000,
    scriptMs: scriptMicros / 1000,
    windowMs: profile.endTime - profile.startTime,
    top: entries,
  };
}

function summarizePageRecords({ frames, renders, storeUpdates, componentProfile = [] }) {
  const sorted = [...frames].sort((a, b) => a - b);
  const times = renders.map((record) => record.t);
  const allTimes = [...times, ...storeUpdates];
  if (allTimes.length === 0) {
    return { framesCovered: 0, components: [], rendersPerFrame: 0, storeUpdatesPerFrame: 0, maxRendersPerFrame: 0 };
  }
  const first = Math.min(...allTimes);
  const last = Math.max(...allTimes);
  const frameStarts = sorted.filter((timestamp) => timestamp >= first - 20 && timestamp <= last + 20);
  const framesCovered = Math.max(1, frameStarts.length);
  const perFrame = new Map();
  const frameIndexOf = (timestamp) => {
    let low = 0;
    let high = frameStarts.length - 1;
    let result = 0;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (frameStarts[middle] <= timestamp) {
        result = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return result;
  };
  const counts = new Map();
  const frameCounts = new Map();
  for (const record of renders) {
    counts.set(record.key, (counts.get(record.key) ?? 0) + 1);
    const frameIndex = frameIndexOf(record.t);
    const frameMap = frameCounts.get(record.key) ?? new Map();
    frameMap.set(frameIndex, (frameMap.get(frameIndex) ?? 0) + 1);
    frameCounts.set(record.key, frameMap);
  }
  const framesWithRender = new Map();
  for (const record of renders) {
    const frameIndex = frameIndexOf(record.t);
    framesWithRender.set(frameIndex, (framesWithRender.get(frameIndex) ?? 0) + 1);
  }
  const profilerCounts = new Map();
  for (const record of componentProfile) {
    const entry = profilerCounts.get(record.key) ?? {
      key: record.key, count: 0, totalMs: 0, frames: new Set(),
    };
    entry.count += 1;
    entry.totalMs += record.actualDuration;
    entry.frames.add(frameIndexOf(record.t));
    profilerCounts.set(record.key, entry);
  }
  const commitsPerFrame = new Set(componentProfile.map((record) => Math.round(record.t)))
    .size > 0 ? 0 : 0;
  const commitTimes = new Set(componentProfile.map((record) => Math.round(record.t * 1000)));
  return {
    framesCovered,
    profilerComponents: [...profilerCounts.values()]
      .map((entry) => ({
        key: entry.key,
        count: entry.count,
        perFrame: entry.count / framesCovered,
        totalMs: entry.totalMs,
        perFrameMs: entry.totalMs / framesCovered,
        frameCoverage: entry.frames.size / framesCovered,
      }))
      .sort((a, b) => b.perFrameMs - a.perFrameMs),
    commitSamples: commitTimes.size,
    commitsPerFrame,
    rendersPerFrame: renders.length / framesCovered,
    storeUpdatesPerFrame: storeUpdates.length / framesCovered,
    maxRendersPerFrame: Math.max(0, ...framesWithRender.values()),
    components: [...counts.entries()]
      .map(([key, count]) => {
        const frameMap = frameCounts.get(key);
        return {
          key,
          count,
          perFrame: count / framesCovered,
          frameCoverage: frameMap.size / framesCovered,
          maxPerFrame: Math.max(0, ...frameMap.values()),
        };
      })
      .sort((a, b) => b.count - a.count),
  };
}

async function nextFrame(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
}

async function selectNodes(page, nodeIds) {
  if (nodeIds.length === 0) return;
  const first = nodeIds[0];
  const firstRect = await page.evaluate((id) => window.__bench.getNodeRect(id), first);
  if (!firstRect) throw new Error(`node ${first} is not rendered`);
  await page.mouse.click(firstRect.x + firstRect.width / 2, firstRect.y + 8);
  await nextFrame(page);
  for (const nodeId of nodeIds.slice(1)) {
    const rect = await page.evaluate((id) => window.__bench.getNodeRect(id), nodeId);
    if (!rect) throw new Error(`node ${nodeId} is not rendered`);
    await page.keyboard.down('Shift');
    await page.mouse.click(rect.x + rect.width / 2, rect.y + 8);
    await page.keyboard.up('Shift');
    await nextFrame(page);
  }
}

async function performDrag(page, { dragNodeId, steps, stepPx }) {
  const rectBefore = await page.evaluate((id) => window.__bench.getNodeRect(id), dragNodeId);
  if (!rectBefore) throw new Error('drag node has no on-screen rect');
  const startX = rectBefore.x + rectBefore.width / 2;
  const startY = rectBefore.y + 10;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let step = 1; step <= steps; step += 1) {
    // Register the frame wait BEFORE dispatching the move: one pointermove per
    // display frame (awaiting after the move costs two frames per step).
    const frame = page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
    await page.mouse.move(startX + step * stepPx, startY);
    await frame;
  }
  await page.mouse.up();
}

async function performEdgeAutoPanDrag(page, { dragNodeId, steps }) {
  const rectBefore = await page.evaluate((id) => window.__bench.getNodeRect(id), dragNodeId);
  if (!rectBefore) throw new Error('drag node has no on-screen rect');
  const startX = rectBefore.x + rectBefore.width / 2;
  const startY = rectBefore.y + 10;
  const edgeX = 1585;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  const rampSteps = 8;
  for (let step = 1; step <= rampSteps; step += 1) {
    const frame = page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
    const x = startX + ((edgeX - startX) * step) / rampSteps;
    await page.mouse.move(x, startY);
    await frame;
  }
  for (let step = 1; step <= steps; step += 1) {
    const frame = page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
    // Small 1px oscillation near the viewport edge keeps pointer events active
    // while React Flow's autoPan loop pans the viewport every frame.
    await page.mouse.move(edgeX + (step % 2), startY);
    await frame;
  }
  await page.mouse.up();
}


async function startTrace(cdp) {
  await cdp.send('Tracing.start', {
    traceConfig: {
      includedCategories: TRACE_CATEGORIES,
      recordMode: 'recordAsMuchAsPossible',
    },
    transferMode: 'ReturnAsStream',
  });
}

async function stopTrace(cdp) {
  const tracingComplete = new Promise((resolve) => {
    cdp.once('Tracing.tracingComplete', resolve);
  });
  await cdp.send('Tracing.end');
  const { stream } = await tracingComplete;
  return readCdpStream(cdp, stream);
}

/** One rAF-paced wheel step. `direction` 1 = zoom in, -1 = zoom out. */
async function wheelStep(page, group, direction) {
  // Measured sensitivity: zoom factor per frame = 2^(0.001 * |deltaY|). -40 gives
  // ~1.029/frame (4x in ~48 frames), which matches a trackpad pinch; -60 is one
  // wheel notch per frame.
  const deltaY = (group === 'pinch' ? -40 : -60) * direction;
  const frame = page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
  await page.mouse.wheel(0, deltaY);
  await frame;
}

/**
 * Zoom 0.5 -> 2 -> 0.5 with one wheel event per display frame. Pinch group holds
 * Control (React Flow treats ctrl+wheel as a trackpad pinch).
 */
async function zoomPass(page, { group, min, max, maxFrames = 400 }) {
  await page.evaluate((value) => window.__bench.setZoom(value), min);
  await page.waitForTimeout(120);
  await nextFrame(page);
  if (group === 'pinch') await page.keyboard.down('Control');
  let frames = 0;
  let reachedMax = false;
  let reachedMin = false;
  try {
    for (; frames < maxFrames; frames += 1) {
      if (frames % 2 === 0) {
        const zoom = await page.evaluate(() => window.__bench.getZoom());
        if (zoom >= max - 0.01) {
          reachedMax = true;
          break;
        }
      }
      await wheelStep(page, group, 1);
    }
    for (let back = 0; back < maxFrames; back += 1) {
      if (back % 2 === 0) {
        const zoom = await page.evaluate(() => window.__bench.getZoom());
        if (zoom <= min + 0.01) {
          reachedMin = true;
          break;
        }
      }
      await wheelStep(page, group, -1);
    }
  } finally {
    if (group === 'pinch') await page.keyboard.up('Control');
  }
  return { frames, reachedMax, reachedMin };
}

/** Zoom in only (0.5 -> max) and stop; this is what triggers the original-image
 * request and the 2K decode ~330ms after the gesture ends (Z4). */
async function zoomInPass(page, { group, min, max, maxFrames = 400 }) {
  await page.evaluate((value) => window.__bench.setZoom(value), min);
  await page.waitForTimeout(150);
  await nextFrame(page);
  if (group === 'pinch') await page.keyboard.down('Control');
  let frames = 0;
  let reachedMax = false;
  try {
    for (; frames < maxFrames; frames += 1) {
      if (frames % 2 === 0) {
        const zoom = await page.evaluate(() => window.__bench.getZoom());
        if (zoom >= max - 0.01) {
          reachedMax = true;
          break;
        }
      }
      await wheelStep(page, group, 1);
    }
  } finally {
    if (group === 'pinch') await page.keyboard.up('Control');
  }
  return { frames, reachedMax };
}

/** Pan the canvas by dragging empty pane space, then release. */
async function panPass(page) {
  const box = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const startX = box.w * 0.08;
  const startY = box.h * 0.9;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let step = 1; step <= 20; step += 1) {
    const frame = page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
    await page.mouse.move(startX + step * 18, startY - step * 6);
    await frame;
  }
  await page.mouse.up();
}

function summarizeWebkitPhases(pageSamples, { waitStopMs }) {
  const frames = pageSamples.frames;
  const marks = pageSamples.phaseMarks;
  const windowOf = (name) => marks.filter((mark) => mark.name === name).map((mark) => mark.t)[0] ?? 0;
  const zoomStart = windowOf('bench-zoom-start') || windowOf('zoom-start');
  const zoomEnd = windowOf('bench-zoom-end') || windowOf('zoom-end');
  const settleEnd = windowOf('bench-settle-end') || windowOf('settle-end');
  const inWindow = frames.filter((t) => t >= zoomStart && t <= (zoomEnd || settleEnd));
  const intervals = inWindow.slice(1).map((t, index) => t - inWindow[index]);
  const dragMarks = [windowOf('drag-start'), windowOf('drag-end')].filter(Boolean);
  const dragFrames = dragMarks.length === 2
    ? frames.filter((t) => t >= dragMarks[0] && t <= dragMarks[1])
    : [];
  const dragIntervals = dragFrames.slice(1).map((t, index) => t - dragFrames[index]);
  const longest = pageSamples.longTasks
    .filter((task) => task.t >= (dragMarks[0] ?? zoomStart) && task.t <= (dragMarks[1] ?? settleEnd ?? Infinity))
    .reduce((best, task) => Math.max(best, task.duration), 0);
  return {
    engine: 'webkit',
    zoomFrames: inWindow.length,
    zoomIntervalMs: {
      p50: quantile(intervals, 0.5),
      p95: quantile(intervals, 0.95),
    },
    zoomDroppedFrames: intervals.filter((interval) => interval > 20).length,
    dragFrames: dragFrames.length,
    dragIntervalMs: {
      p50: quantile(dragIntervals, 0.5),
      p95: quantile(dragIntervals, 0.95),
    },
    dragDroppedFrames: dragIntervals.filter((interval) => interval > 20).length,
    longestTaskMs: longest,
    supportsLongTask: pageSamples.supportsLongTask,
    waitStopMs,
  };
}

function summarizeRenderWindow(pageSamples, startMs, endMs) {
  const renders = pageSamples.renders.filter((record) => record.t >= startMs && record.t <= endMs);
  const frames = pageSamples.frames.filter((t) => t >= startMs && t <= endMs);
  const frameCount = Math.max(1, frames.length - 1);
  const counts = new Map();
  for (const record of renders) counts.set(record.key, (counts.get(record.key) ?? 0) + 1);
  const gridStyles = pageSamples.gridStyleMutations.filter((t) => t >= startMs && t <= endMs).length;
  return {
    frameCount,
    gridStyleMutations: gridStyles,
    gridPerFrame: gridStyles / frameCount,
    rendersPerFrame: renders.length / frameCount,
    components: [...counts.entries()]
      .map(([key, count]) => ({ key, count, perFrame: count / frameCount }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
  };
}

function summarizeImageWork(pageSamples, sinceMs) {
  const swaps = pageSamples.imageSwaps.filter((swap) => swap.t >= sinceMs);
  const decodes = pageSamples.decodeMs;
  return {
    swaps: swaps.length,
    swappedFiles: [...new Set(swaps.map((swap) => swap.src))].slice(0, 6),
    decodeCount: decodes.length,
    decodeMs: {
      total: decodes.reduce((sum, value) => sum + value, 0),
      p50: quantile(decodes, 0.5),
      p95: quantile(decodes, 0.95),
      max: decodes.length > 0 ? Math.max(...decodes) : 0,
    },
  };
}

async function createPage(browser, args, url) {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: args.scenario === 'zoom' ? 2 : 1,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 400));
  });
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${String(error).slice(0, 400)}`));
  await page.goto(url, { waitUntil: 'load', timeout: 90_000 });
  await page.waitForFunction(() => window.__bench?.ready === true, null, { timeout: 120_000 });
  await nextFrame(page);
  return { context, page, consoleErrors };
}

async function samplePage(page) {
  return page.evaluate(() => ({
    inputLatency: window.__bench.inputLatency.slice(),
    frames: window.__bench.frames.slice(),
    renders: window.__bench.renders.slice(),
    storeUpdates: window.__bench.storeUpdates.slice(),
    storeChangeMs: window.__bench.storeChangeMs.slice(),
    componentProfile: window.__bench.componentProfile.slice(),
    phaseMarks: window.__bench.phaseMarks.slice(),
    gridStyleMutations: window.__bench.gridStyleMutations.slice(),
    decodeMs: window.__bench.decodeMs.slice(),
    imageSwaps: window.__bench.imageSwaps.slice(),
    longTasks: window.__bench.longTasks.slice(),
    supportsLongTask: window.__bench.supportsLongTask,
  }));
}

async function runOnce({ browser, url, args, index, runDir }) {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 400));
  });
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${String(error).slice(0, 400)}`));

  const result = { run: index + 1, ok: false };
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 90_000 });
    await page.waitForFunction(() => window.__bench?.ready === true, null, { timeout: 120_000 });
    await nextFrame(page);

    const selection = args.drag === 'marquee10'
      ? await page.evaluate(() => {
        const api = window.__bench;
        const ids = api.getOrderedNodeIds ? api.getOrderedNodeIds() : [];
        return ids;
      })
      : [];
    const dragNodeId = await page.evaluate(() => window.__bench.dragNodeId ?? null);

    if (args.drag === 'marquee10') {
      if (selection.length !== 10) throw new Error(`marquee10 needs 10 nodes, got ${selection.length}`);
      await selectNodes(page, selection);
      const selected = await page.evaluate(() => window.__bench.getSelectedNodeIds());
      if (selected.length !== 10) throw new Error(`selected ${selected.length} nodes instead of 10`);
    } else {
      await selectNodes(page, [dragNodeId]);
      const selected = await page.evaluate(() => window.__bench.getSelectedNodeIds());
      if (!selected.includes(dragNodeId)) throw new Error(`drag node ${dragNodeId} not selected`);
    }

    // Let selection-driven work (image quality settle timers) finish before tracing.
    await page.waitForTimeout(700);

    const cdp = await context.newCDPSession(page);
    if (args.throttle > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: args.throttle });
    }

    // One warmup drag per round (throttled): settles JIT and image decode so the
    // measured run is steady state rather than a first-touch measurement.
    await page.evaluate(() => window.__bench.resetSamples());
    await performDrag(page, { dragNodeId, steps: 8, stepPx: 4 });
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__bench.resetSamples());

    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 250 });
    await cdp.send('Profiler.start');

    await cdp.send('Tracing.start', {
      traceConfig: {
        includedCategories: TRACE_CATEGORIES,
        recordMode: 'recordAsMuchAsPossible',
      },
      transferMode: 'ReturnAsStream',
    });

    const positionsBefore = await page.evaluate(() => window.__bench.getPositions());
    const viewportBefore = await page.evaluate(() => window.__bench.getViewport());
    await page.evaluate(() => performance.mark('bench-drag-start'));
    if (args.drag === 'edge-autopan') {
      await performEdgeAutoPanDrag(page, { dragNodeId, steps: args.steps });
    } else {
      await performDrag(page, { dragNodeId, steps: args.steps, stepPx: args.stepPx });
    }
    await page.evaluate(() => performance.mark('bench-drag-end'));
    const pageSamples = await page.evaluate(() => ({
      inputLatency: window.__bench.inputLatency.slice(),
      frames: window.__bench.frames.slice(),
      renders: window.__bench.renders.slice(),
      storeUpdates: window.__bench.storeUpdates.slice(),
      storeChangeMs: window.__bench.storeChangeMs.slice(),
      componentProfile: window.__bench.componentProfile.slice(),
    }));
    const inputLatency = pageSamples.inputLatency;

    const { profile: cpuProfile } = await cdp.send('Profiler.stop');
    await cdp.send('Profiler.disable').catch(() => undefined);

    const tracingComplete = new Promise((resolve) => {
      cdp.once('Tracing.tracingComplete', resolve);
    });
    await cdp.send('Tracing.end');
    const { stream } = await tracingComplete;
    const traceBuffer = await readCdpStream(cdp, stream);

    const positionsAfter = await page.evaluate(() => window.__bench.getPositions());
    const viewportAfter = await page.evaluate(() => window.__bench.getViewport());
    const movedIds = Object.keys(positionsBefore).filter((id) => {
      const before = positionsBefore[id];
      const after = positionsAfter[id];
      return before && after && (before.x !== after.x || before.y !== after.y);
    });
    if (!movedIds.includes(dragNodeId)) {
      throw new Error(`drag did not move ${dragNodeId}`);
    }
    if (args.drag === 'edge-autopan' && Math.abs(viewportAfter.x - viewportBefore.x) < 10) {
      throw new Error(`edge-autopan did not pan viewport (dx=${viewportAfter.x - viewportBefore.x})`);
    }

    const profile = args.profileReact
      ? await page.evaluate(() => ({
        records: window.__bench.profile.slice(),
        marks: {
          start: performance.getEntriesByName('bench-drag-start')[0]?.startTime ?? 0,
          end: performance.getEntriesByName('bench-drag-end')[0]?.startTime ?? 0,
        },
      }))
      : null;

    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);

    const tracePath = path.join(runDir, `trace-run${index + 1}.json.gz`);
    if (args.keepTrace) {
      await writeFile(tracePath, gzipSync(traceBuffer));
    }

    const events = JSON.parse(traceBuffer.toString('utf8'));
    const eventList = Array.isArray(events) ? events : events.traceEvents;
    const analysis = analyzeTrace(eventList, {
      topCount: 15,
    });
    const interactionAnalysis = analyzeInteractionTrace(eventList, {
      windowStartName: 'bench-drag-start',
      windowEndName: 'bench-drag-end',
    });

    result.ok = true;
    result.movedNodeCount = movedIds.length;
    result.viewportDelta = {
      x: viewportAfter.x - viewportBefore.x,
      y: viewportAfter.y - viewportBefore.y,
    };
    result.selectedNodeCount = await page
      .evaluate(() => window.__bench.getSelectedNodeIds().length)
      .catch(() => 0);
    result.analysis = analysis;
    result.interaction = {
      totalMs: interactionAnalysis.totalMs,
      mainMs: interactionAnalysis.mainMs,
      offMainMsPerFrame: interactionAnalysis.offMainMsPerFrame,
      droppedFrames: interactionAnalysis.droppedFrames,
      frameCount: interactionAnalysis.frameCount,
    };
    result.inputLatencyMs = inputLatency;
    result.pageRecords = summarizePageRecords(pageSamples);
    const storeChange = [...pageSamples.storeChangeMs].sort((a, b) => a - b);
    result.storeChangeMs = {
      count: storeChange.length,
      p50: quantile(storeChange, 0.5),
      p95: quantile(storeChange, 0.95),
      mean: storeChange.length > 0
        ? storeChange.reduce((sum, value) => sum + value, 0) / storeChange.length
        : 0,
    };
    result.cpuProfile = summarizeCpuProfile(cpuProfile);
    result.cpuProfile.top = result.cpuProfile.top.slice(0, 40);
    result.traceBytes = traceBuffer.length;
    result.consoleErrors = consoleErrors;
    if (profile) {
      const inWindow = profile.records.filter((record) =>
        record.commitTime >= profile.marks.start && record.commitTime <= profile.marks.end);
      result.profile = {
        commits: inWindow.length,
        commitsPerFrame: analysis.frameCount > 0 ? inWindow.length / analysis.frameCount : 0,
        actualDurationMs: inWindow.map((record) => Math.round(record.actualDuration * 100) / 100),
      };
    }
    return result;
  } finally {
    await context.close().catch(() => undefined);
  }
}


/** Zoom scenario: F1 with grid, DPR 2, 0.5 -> 2 -> 0.5, pinch and wheel groups. */
async function runZoomOnce({ browser, url, args, index, runDir }) {
  const { context, page, consoleErrors } = await createPage(browser, args, url);
  const result = { run: index + 1, ok: false };
  try {
    await page.mouse.move(800, 520);
    await page.waitForTimeout(300);

    // One warmup pass (untraced) so JIT, image cache and the grid are warm.
    await zoomPass(page, { group: 'pinch', min: args.zoomMin, max: args.zoomMax });
    await page.waitForTimeout(1200);

    const groups = args.zoomGroup === 'both' ? ['pinch', 'wheel'] : [args.zoomGroup];
    result.groups = [];
    const hasCdp = args.engine === 'chromium';
    const cdp = hasCdp ? await context.newCDPSession(page) : null;
    if (cdp && args.throttle > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: args.throttle });
    }

    for (const group of groups) {
      await page.evaluate(() => window.__bench.resetSamples());
      await page.evaluate((value) => window.__bench.setZoom(value), args.zoomMin);
      await page.waitForTimeout(400);
      if (cdp) await startTrace(cdp);
      await page.evaluate(() => window.__bench.markPhase('bench-zoom-start'));
      const pass = await zoomPass(page, { group, min: args.zoomMin, max: args.zoomMax });
      await page.evaluate(() => window.__bench.markPhase('bench-zoom-end'));
      await page.waitForTimeout(1000);
      await page.evaluate(() => window.__bench.markPhase('bench-settle-end'));
      const traceBuffer = cdp ? await stopTrace(cdp) : null;
      const pageSamples = await samplePage(page);
      if (!cdp) {
        result.groups.push({
          group,
          frames: pass.frames,
          webkit: summarizeWebkitPhases(pageSamples, { waitStopMs: 1000 }),
          image: summarizeImageWork(
            pageSamples,
            pageSamples.phaseMarks.find((mark) => mark.name === 'bench-zoom-end')?.t ?? 0
          ),
        });
        continue;
      }

      if (args.keepTrace) {
        await writeFile(
          path.join(runDir, `trace-run${index + 1}-${group}.json.gz`),
          gzipSync(traceBuffer)
        );
      }
      const events = JSON.parse(traceBuffer.toString('utf8'));
      const eventList = Array.isArray(events) ? events : events.traceEvents;
      const zoomAnalysis = analyzeInteractionTrace(eventList, {
        windowStartName: 'bench-zoom-start',
        windowEndName: 'bench-zoom-end',
      });
      const settle = findLongestTasks(eventList, {
        windowStartName: 'bench-zoom-end',
        windowEndName: 'bench-settle-end',
        limit: 4,
      });
      const zoomEndMark = pageSamples.phaseMarks.find((mark) => mark.name === 'bench-zoom-end')?.t ?? 0;
      const zoomStartMark = pageSamples.phaseMarks.find((mark) => mark.name === 'bench-zoom-start')?.t ?? 0;
      result.groups.push({
        group,
        frames: pass.frames,
        renderWindow: summarizeRenderWindow(pageSamples, zoomStartMark, zoomEndMark),
        reachedMax: pass.reachedMax,
        reachedMin: pass.reachedMin,
        zoom: zoomAnalysis,
        settle,
        image: summarizeImageWork(pageSamples, zoomEndMark),
        longTasks: pageSamples.longTasks.filter((task) => task.t >= zoomEndMark),
        supportsLongTask: pageSamples.supportsLongTask,
      });
    }
    // Episode 3: zoom in and stop. The canvas then requests the 2048px originals
    // ~330ms later and decodes them; this is the Z4 window.
    await page.evaluate(() => window.__bench.resetSamples());
    await page.evaluate((value) => window.__bench.setZoom(value), args.zoomMin);
    await page.waitForTimeout(400);
    if (cdp) await startTrace(cdp);
    await page.evaluate(() => window.__bench.markPhase('bench-zoom-start'));
    const inPass = await zoomInPass(page, { group: 'pinch', min: args.zoomMin, max: args.zoomMax });
    await page.evaluate(() => window.__bench.markPhase('bench-zoom-end'));
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.__bench.markPhase('bench-settle-end'));
    const inTrace = cdp ? await stopTrace(cdp) : null;
    const inSamples = await samplePage(page);
    if (!cdp) {
      result.groups.push({
        group: 'in-settle',
        frames: inPass.frames,
        webkit: summarizeWebkitPhases(inSamples, { waitStopMs: 1200 }),
        image: summarizeImageWork(
          inSamples,
          inSamples.phaseMarks.find((mark) => mark.name === 'bench-zoom-end')?.t ?? 0
        ),
      });
    } else {
      if (args.keepTrace) {
        await writeFile(
          path.join(runDir, `trace-run${index + 1}-in-settle.json.gz`),
          gzipSync(inTrace)
        );
      }
      const inEvents = JSON.parse(inTrace.toString('utf8'));
      const inList = Array.isArray(inEvents) ? inEvents : inEvents.traceEvents;
      const zoomEndMark = inSamples.phaseMarks.find((mark) => mark.name === 'bench-zoom-end')?.t ?? 0;
      result.groups.push({
        group: 'in-settle',
        frames: inPass.frames,
        reachedMax: inPass.reachedMax,
        zoom: analyzeInteractionTrace(inList, {
          windowStartName: 'bench-zoom-start',
          windowEndName: 'bench-zoom-end',
        }),
        settle: findLongestTasks(inList, {
          windowStartName: 'bench-zoom-end',
          windowEndName: 'bench-settle-end',
          limit: 6,
        }),
        renderWindow: summarizeRenderWindow(inSamples, zoomEndMark, zoomEndMark + 1200),
        image: summarizeImageWork(inSamples, zoomEndMark),
        longTasks: inSamples.longTasks.filter((task) => task.t >= zoomEndMark),
        supportsLongTask: inSamples.supportsLongTask,
      });
    }
    if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);
    result.ok = true;
    result.consoleErrors = consoleErrors;
    return result;
  } finally {
    await context.close().catch(() => undefined);
  }
}

const JITTER_DELAYS = { '0': 0, '200': 200, '500': 500, '1000': 1000 };

/** Intermittent-jank scenario: trigger, wait, then drag and record the worst task. */
async function runJitterOnce({ browser, url, args, index, runDir }) {
  const { context, page, consoleErrors } = await createPage(browser, args, url);
  const result = { run: index + 1, ok: false, case: args.jitterCase };
  const steps = args.steps;
  try {
    const dragNodeId = await page.evaluate(() => window.__bench.dragNodeId ?? null);
    const caseName = args.jitterCase;
    const delayKey = caseName.split('-').pop();
    const delay = JITTER_DELAYS[delayKey] ?? 0;
    const isCold = caseName === 'cold-first';
    const isWarmNth = caseName === 'warm-nth';
    const isBackToBack = caseName === 'back-to-back';
    const isAfterZoom = caseName.startsWith('after-zoom');
    const isAfterPan = caseName.startsWith('after-pan');

    if (!isCold && !isWarmNth) {
      // Warm the drag path once; only the cold-first case measures a cold drag.
      await performDrag(page, { dragNodeId, steps: 20, stepPx: 4 });
      await page.waitForTimeout(400);
    }
    if (isWarmNth) {
      for (let warm = 0; warm < 5; warm += 1) {
        await performDrag(page, { dragNodeId, steps: 20, stepPx: 4 });
        await page.waitForTimeout(250);
      }
    }
    if (isBackToBack) {
      await performDrag(page, { dragNodeId, steps, stepPx: args.stepPx });
      await page.waitForTimeout(30);
    }

    const hasCdp = args.engine === 'chromium';
    const cdp = hasCdp ? await context.newCDPSession(page) : null;
    if (cdp && args.throttle > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: args.throttle });
    }
    await page.evaluate(() => window.__bench.resetSamples());
    await page.evaluate(() => window.__bench.markPhase('measure-start'));
    if (cdp) await startTrace(cdp);
    if (isAfterZoom) {
      // Zoom around the drag target so it stays on screen at 2x.
      const focusRect = await page.evaluate((id) => window.__bench.getNodeRect(id), dragNodeId);
      await page.mouse.move(
        focusRect ? focusRect.x + focusRect.width / 2 : 800,
        focusRect ? focusRect.y + focusRect.height / 2 : 520
      );
      await zoomInPass(page, { group: 'pinch', min: args.zoomMin, max: args.zoomMax });
      await page.evaluate(() => window.__bench.markPhase('trigger-end'));
      if (delay > 0) await page.waitForTimeout(delay);
    } else if (isAfterPan) {
      await panPass(page);
      await page.evaluate(() => window.__bench.markPhase('trigger-end'));
      if (delay > 0) await page.waitForTimeout(delay);
    } else {
      await page.evaluate(() => window.__bench.markPhase('trigger-end'));
    }

    // Drag with the mouse positioned on the node once the delay elapsed.
    const rect = await page.evaluate((id) => window.__bench.getNodeRect(id), dragNodeId);
    if (!rect) throw new Error('drag node not rendered');
    const startX = rect.x + rect.width / 2;
    const startY = rect.y + 10;
    await page.evaluate(() => window.__bench.markPhase('drag-start'));
    await page.evaluate(() => performance.mark('bench-drag-start'));
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    for (let step = 1; step <= steps; step += 1) {
      const frame = page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
      await page.mouse.move(startX + step * args.stepPx, startY);
      await frame;
    }
    await page.mouse.up();
    await page.evaluate(() => performance.mark('bench-drag-end'));
    await page.evaluate(() => window.__bench.markPhase('drag-end'));
    await page.waitForTimeout(150);
    const traceBuffer = cdp ? await stopTrace(cdp) : null;
    const pageSamples = await samplePage(page);
    if (!cdp) {
      result.ok = true;
      result.webkit = summarizeWebkitPhases(pageSamples, { waitStopMs: 0 });
      result.image = summarizeImageWork(
        pageSamples,
        pageSamples.phaseMarks.find((mark) => mark.name === 'drag-start')?.t ?? 0
      );
      result.supportsLongTask = pageSamples.supportsLongTask;
      result.consoleErrors = consoleErrors;
      return result;
    }

    if (args.keepTrace) {
      await writeFile(
        path.join(runDir, `trace-run${index + 1}-${caseName}.json.gz`),
        gzipSync(traceBuffer)
      );
    }
    const events = JSON.parse(traceBuffer.toString('utf8'));
    const eventList = Array.isArray(events) ? events : events.traceEvents;
    const tasks = findLongestTasks(eventList, {
      windowStartName: 'bench-drag-start',
      windowEndName: 'bench-drag-end',
      limit: 5,
    });
    const analysis = analyzeTrace(eventList, { topCount: 8 });
    const dragStartMark = pageSamples.phaseMarks.find((mark) => mark.name === 'drag-start')?.t ?? 0;
    const triggerMark = pageSamples.phaseMarks.find((mark) => mark.name === 'trigger-end')?.t ?? 0;

    result.ok = true;
    result.triggerToDragMs = dragStartMark - triggerMark;
    result.analysis = analysis;
    result.tasks = tasks;
    result.droppedFrames = analysis.droppedFrames;
    result.image = summarizeImageWork(pageSamples, dragStartMark);
    result.preDragImage = summarizeImageWork(
      { imageSwaps: pageSamples.imageSwaps, decodeMs: [] },
      triggerMark
    );
    result.longTasksDuringDrag = pageSamples.longTasks.filter(
      (task) => task.t >= dragStartMark
    );
    result.supportsLongTask = pageSamples.supportsLongTask;
    result.consoleErrors = consoleErrors;
    return result;
  } finally {
    await context.close().catch(() => undefined);
  }
}

function quantile(values, q) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function formatTable(summary) {
  const lines = [];
  lines.push(`fixture=${summary.config.fixture} throttle=${summary.config.throttle}x ` +
    `floor=${summary.config.floor} drag=${summary.config.drag} runs=${summary.runs.length}`);
  lines.push('run | drag p50 | p95 | first | input p50 | interval p50 | dropped | frames(input/all) | script/style/layout/paint');
  for (const run of summary.runs) {
    const analysis = run.analysis;
    if (!analysis) {
      lines.push(`${run.run} | failed: ${run.error}`);
      continue;
    }
    const categories = analysis.categoryMsPerFrame;
    lines.push(
      `${run.run} | ${analysis.inputFrameMs.p50.toFixed(2)} | ${analysis.inputFrameMs.p95.toFixed(2)} | ` +
      `${analysis.firstFrameMs.toFixed(2)} | ${quantile(run.inputLatencyMs ?? [], 0.5).toFixed(1)} | ` +
      `${analysis.frameIntervalMs.p50.toFixed(2)} | ${analysis.droppedFrames} | ` +
      `${analysis.inputFrameMs.count}/${analysis.frameCount} | ` +
      `${categories.script.toFixed(2)}/${categories.style.toFixed(2)}/` +
      `${categories.layout.toFixed(2)}/${categories.paint.toFixed(2)}`
    );
  }
  const medians = summary.medians;
  lines.push(`median | ${medians.frameMsP50.toFixed(2)} | ${medians.frameMsP95.toFixed(2)} | ` +
    `${medians.firstFrameMs.toFixed(2)} | ${medians.inputLatencyP50.toFixed(1)} | ` +
    `${medians.frameIntervalP50.toFixed(2)} | ${medians.droppedFrames} | ${medians.frameCount}`);
  return lines.join('\n');
}


function collectZoomGroups(runs) {
  const groups = new Map();
  for (const run of runs) {
    if (!run.ok || !run.groups) continue;
    for (const group of run.groups) {
      const list = groups.get(group.group) ?? [];
      list.push(group);
      groups.set(group.group, list);
    }
  }
  return groups;
}

function summarizeZoomGroups(groups) {
  const out = {};
  for (const [name, list] of groups) {
    const native = list.filter((entry) => entry.zoom);
    const wk = list.filter((entry) => entry.webkit);
    if (native.length > 0) {
      out[name] = {
        engine: 'chromium',
        episodes: native.length,
        frames: native.map((entry) => entry.frames),
        totalP50: median(native.map((entry) => entry.zoom.totalMs.p50)),
        totalP95: median(native.map((entry) => entry.zoom.totalMs.p95)),
        totalMax: median(native.map((entry) => entry.zoom.totalMs.max)),
        mainP50: median(native.map((entry) => entry.zoom.mainMs.p50)),
        mainP95: median(native.map((entry) => entry.zoom.mainMs.p95)),
        offMainRaster: median(native.map((entry) => entry.zoom.offMainMsPerFrame.raster)),
        offMainComposite: median(native.map((entry) => entry.zoom.offMainMsPerFrame.compositor)),
        droppedFrames: median(native.map((entry) => entry.zoom.droppedFrames)),
        frameCount: median(native.map((entry) => entry.zoom.frameCount)),
        intervalP50: median(native.map((entry) => entry.zoom.frameIntervalMs.p50)),
        intervalP95: median(native.map((entry) => entry.zoom.frameIntervalMs.p95)),
        settleLongestMs: median(native.map((entry) => entry.settle.longestTaskMs)),
        settleTasks: native[0].settle.tasks,
        swaps: median(native.map((entry) => entry.image.swaps)),
        decodeCount: median(native.map((entry) => entry.image.decodeCount)),
        decodeTotalMs: median(native.map((entry) => entry.image.decodeMs.total)),
        decodeMaxMs: median(native.map((entry) => entry.image.decodeMs.max)),
        decodeP95: median(native.map((entry) => entry.image.decodeMs.p95)),
        longTaskMax: native[0].supportsLongTask
          ? median(native.map((entry) => (entry.longTasks ?? []).reduce((max, task) => Math.max(max, task.duration), 0)))
          : null,
        spreadP50: native.length > 1
          ? (Math.max(...native.map((entry) => entry.zoom.totalMs.p50))
            - Math.min(...native.map((entry) => entry.zoom.totalMs.p50)))
          / median(native.map((entry) => entry.zoom.totalMs.p50))
          : 0,
        categoryMsPerFrame: native[0].zoom.categoryMsPerFrame,
        gridPerFrame: median(native.map((entry) => entry.renderWindow?.gridPerFrame ?? 0)),
        rendersPerFrame: median(native.map((entry) => entry.renderWindow?.rendersPerFrame ?? 0)),
        zoomComponents: native[0].renderWindow?.components ?? [],
        runP50: native.map((entry) => Math.round(entry.zoom.totalMs.p50 * 100) / 100),
      };
    } else if (wk.length > 0) {
      out[name] = {
        engine: 'webkit',
        episodes: wk.length,
        totalP50: median(wk.map((entry) => entry.webkit.zoomIntervalMs.p50)),
        totalP95: median(wk.map((entry) => entry.webkit.zoomIntervalMs.p95)),
        droppedFrames: median(wk.map((entry) => entry.webkit.zoomDroppedFrames)),
        frameCount: median(wk.map((entry) => entry.webkit.zoomFrames)),
        settleLongestMs: median(wk.map((entry) => entry.webkit.longestTaskMs)),
        swaps: median(wk.map((entry) => entry.image.swaps)),
        decodeCount: median(wk.map((entry) => entry.image.decodeCount)),
        decodeTotalMs: median(wk.map((entry) => entry.image.decodeMs.total)),
        decodeMaxMs: median(wk.map((entry) => entry.image.decodeMs.max)),
        supportsLongTask: wk[0].webkit.supportsLongTask,
        runP50: wk.map((entry) => Math.round(entry.webkit.zoomIntervalMs.p50 * 100) / 100),
      };
    }
  }
  return out;
}

function printZoomTable(summary) {
  console.log(`scenario=zoom fixture=${summary.config.fixture} engine=${summary.config.engine} ` +
    `probe=${summary.config.probe || 'none'} grid=${summary.config.grid}`);
  console.log('group | frame total p50 | p95 | max | main-only p50 | off-main raster | dropped | frames | settle longest | swaps | decode total/max');
  for (const [name, entry] of Object.entries(summary.groups)) {
    console.log(`${name} | ${entry.totalP50.toFixed(2)} | ${entry.totalP95.toFixed(2)} | ` +
      `${(entry.totalMax ?? 0).toFixed(2)} | ${(entry.mainP50 ?? 0).toFixed(2)} | ` +
      `${(entry.offMainRaster ?? 0).toFixed(2)} | ${entry.droppedFrames} | ${entry.frameCount} | ` +
      `${entry.settleLongestMs.toFixed(1)} | ${entry.swaps} | ${entry.decodeTotalMs.toFixed(0)}/${entry.decodeMaxMs.toFixed(0)}`);
  }
  for (const [name, entry] of Object.entries(summary.groups)) {
    if (entry.settleTasks?.length) {
      const worst = entry.settleTasks[0];
      console.log(`\n${name} settle window worst task ${worst.ms.toFixed(1)}ms (${worst.name} +${worst.startMs.toFixed(0)}ms): ` +
        worst.children.map((child) => `${child.name}=${child.ms.toFixed(2)}`).join(' '));
    }
  }
}

function summarizeJitterRuns(runs) {
  const ok = runs.filter((run) => run.ok);
  return {
    case: runs[0]?.case ?? '',
    runs: ok.length,
    longestTaskMs: median(ok.map((run) => run.tasks?.longestTaskMs ?? run.webkit?.longestTaskMs ?? 0)),
    longestTaskMsRuns: ok.map((run) => Math.round((run.tasks?.longestTaskMs ?? run.webkit?.longestTaskMs ?? 0) * 10) / 10),
    worstRun: Math.max(...ok.map((run) => run.tasks?.longestTaskMs ?? run.webkit?.longestTaskMs ?? 0)),
    droppedFrames: ok.map((run) => run.droppedFrames ?? run.webkit?.dragDroppedFrames ?? 0),
    dragIntervalP50: median(ok.map((run) => run.analysis?.frameIntervalMs.p50 ?? run.webkit?.dragIntervalMs.p50 ?? 0)),
    dragIntervalP95: median(ok.map((run) => run.analysis?.frameIntervalMs.p95 ?? run.webkit?.dragIntervalMs.p95 ?? 0)),
    swapsDuringDrag: median(ok.map((run) => run.image?.swaps ?? 0)),
    decodesDuringDrag: median(ok.map((run) => run.image?.decodeCount ?? 0)),
    decodeTotalMs: median(ok.map((run) => run.image?.decodeMs.total ?? 0)),
    triggerToDragMs: median(ok.map((run) => run.triggerToDragMs ?? 0)),
    longTaskMax: ok[0]?.supportsLongTask
      ? median(ok.map((run) => (run.longTasksDuringDrag ?? []).reduce((max, task) => Math.max(max, task.duration), 0)))
      : null,
    worstTasks: ok[0]?.tasks?.tasks ?? [],
    gcMs: median(ok.map((run) => run.tasks?.gcMs ?? 0)),
    decodeSpanMs: median(ok.map((run) => run.tasks?.decodeMs ?? 0)),
  };
}

function printJitterTable(summary) {
  const s = summary;
  console.log(`scenario=jitter case=${s.config.jitterCase} fixture=${s.config.fixture} engine=${s.config.engine}`);
  console.log(`longest drag task p50 ${s.medians.longestTaskMs.toFixed(1)}ms ` +
    `(runs ${s.medians.longestTaskMsRuns.join(' / ')}), frame p50 ${s.medians.dragIntervalP50.toFixed(2)} / ` +
    `p95 ${s.medians.dragIntervalP95.toFixed(2)}, dropped ${s.medians.droppedFrames.join('/')}, ` +
    `swaps during drag ${s.medians.swapsDuringDrag}, decodes ${s.medians.decodesDuringDrag} ` +
    `(${s.medians.decodeTotalMs.toFixed(0)}ms), longtask ${s.medians.longTaskMax ?? 'n/a'}`);
  for (const task of s.medians.worstTasks.slice(0, 4)) {
    console.log(`  ${task.ms.toFixed(1)}ms @+${task.startMs.toFixed(0)}ms ${task.name}: ` +
      task.children.map((child) => `${child.name}=${child.ms.toFixed(2)}`).join(' '));
    if (task.functions.length > 0) {
      console.log(`    functions: ${task.functions.map((fn) => `${fn.name}=${fn.ms.toFixed(2)}ms`).join(' ')}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const assetDir = path.join(reportsDir, 'assets');
  await ensureAssets(assetDir, 9, 2048);

  const buildDir = path.join(reportsDir, 'build');
  if (args.rebuild) {
    process.env.BENCH_OUT_DIR = buildDir;
    process.env.BENCH_PROFILE_REACT = args.profileReact ? '1' : '0';
    process.env.BENCH_PROBES = args.probe;
    await buildBench(buildDir);
  }

  const port = await getFreePort();
  const server = await startStaticServer(buildDir, assetDir, port);
  const chromiumPath = args.engine === 'chromium' ? resolveChromium() : 'webkit';
  const launchArgs = [
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--force-device-scale-factor=1',
  ];
  // Headless by default: a measurement must not depend on window focus or
  // occlusion. --headed runs against the GPU compositor instead of SwiftShader.
  const displayMode = args.headless ? 'headless' : 'headed';
  // Headless defaults to SwiftShader; --use-angle=vulkan picks up the real GPU.
  const GPU_FLAG_SETS = {
    auto: ['--use-angle=vulkan'],
    vulkan: ['--use-angle=vulkan'],
    gl: ['--use-angle=gl'],
    off: ['--disable-gpu'],
  };
  const gpuArgs = args.gpu === 'off'
    ? GPU_FLAG_SETS.off
    : [
      ...(GPU_FLAG_SETS[args.gpu] ?? GPU_FLAG_SETS.auto),
      '--enable-gpu-rasterization',
      '--ignore-gpu-blocklist',
      '--enable-zero-copy',
    ];
  let browser;
  let gpuRenderer = null;
  if (args.engine === 'webkit') {
    try {
      browser = await webkit.launch({ headless: true });
    } catch (error) {
      const missing = /lib[a-z0-9.+-]+\.so[.0-9]*/.exec(String(error.message));
      throw new Error(
        'webkit is unavailable on this host: '
        + (missing ? `missing ${missing[0]}; ` : '')
        + 'install the Playwright host dependencies (libevent-2.1-7t64, libavif16, libmanette-0.2-0 '
        + 'on Debian/Ubuntu) and retry. Chromium results are unaffected.'
      );
    }
  } else {
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: args.headless,
      args: [...launchArgs, ...gpuArgs],
    });
    const probePage = await browser.newPage();
    gpuRenderer = await probePage.evaluate(() => {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl');
      if (!gl) return 'no-webgl';
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'no-debug-renderer-info';
    }).catch((error) => `probe-failed: ${error.message}`);
    await probePage.close();
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const label = [
    args.scenario === 'drag' ? args.fixture : `${args.scenario}-${args.fixture}`,
    args.scenario === 'jitter' ? args.jitterCase : '',
    args.scenario === 'zoom' && args.zoomGroup !== 'both' ? `zoom-${args.zoomGroup}` : '',
    `t${args.throttle}`,
    args.floor ? 'floor' : 'real',
    args.scenario === 'drag' ? args.drag : '',
    args.routing,
    args.css ? `css-${args.css}` : '',
    args.probe ? `probe-${args.probe.replace(/,/g, '+')}` : '',
    args.profileReact ? 'profiling' : '',
    args.engine === 'webkit' ? 'webkit' : '',
  ].filter(Boolean).join('-');
  const runDir = path.join(args.out, `${label}-${stamp}`);
  await mkdir(runDir, { recursive: true });

  const url = `http://127.0.0.1:${port}/?fixture=${args.fixture}` +
    `&routing=${encodeURIComponent(args.routing)}` +
    `&floor=${args.floor ? 1 : 0}` +
    (args.css ? `&css=${encodeURIComponent(args.css)}` : '') +
    (args.probe ? `&probe=${encodeURIComponent(args.probe)}` : '') +
    (args.scenario === 'zoom' || args.grid ? '&grid=1' : '') +
    (args.profileReact ? '&profiler=1' : '');

  const runs = [];
  try {
    const scenarioRunner = args.scenario === 'zoom'
      ? runZoomOnce
      : args.scenario === 'jitter'
        ? runJitterOnce
        : runOnce;

    // Warm the HTTP/browser image cache once so run 1 is not the only cold load.
    if (args.scenario === 'drag') {
      await runOnce({ browser, url, args: { ...args, steps: 8 }, index: 99, runDir })
        .catch((error) => { console.warn('warmup failed:', error.message); });
    }

    for (let index = 0; index < args.runs; index += 1) {
      try {
        const result = await scenarioRunner({ browser, url, args, index, runDir });
        runs.push(result);
        process.stderr.write(`run ${index + 1}/${args.runs} done\n`);
      } catch (error) {
        runs.push({ run: index + 1, ok: false, error: String(error?.message ?? error), analysis: null });
        process.stderr.write(`run ${index + 1}/${args.runs} failed: ${error?.message ?? error}\n`);
      }
    }
  } finally {
    await browser.close().catch(() => undefined);
    await new Promise((resolve) => server.close(resolve));
  }

  const successfulRuns = runs.filter((run) => run.ok);
  if (successfulRuns.length === 0) {
    throw new Error('all runs failed');
  }
  if (args.scenario === 'zoom') {
    const groups = summarizeZoomGroups(collectZoomGroups(runs));
    const summary = {
      config: {
        fixture: args.fixture,
        scenario: 'zoom',
        throttle: args.throttle,
        zoomMin: args.zoomMin,
        zoomMax: args.zoomMax,
        probe: args.probe,
        css: args.css,
        grid: true,
        engine: args.engine,
        gpu: args.gpu,
        gpuRenderer,
        display: displayMode,
        deviceScaleFactor: 2,
      },
      runs,
      groups,
      createdAt: new Date().toISOString(),
    };
    await writeFile(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    printZoomTable(summary);
    console.log(`\noutput: ${path.relative(repoRoot, runDir)}/summary.json`);
    return;
  }

  if (args.scenario === 'jitter') {
    const summary = {
      config: {
        fixture: args.fixture,
        scenario: 'jitter',
        jitterCase: args.jitterCase,
        throttle: args.throttle,
        steps: args.steps,
        probe: args.probe,
        css: args.css,
        engine: args.engine,
        gpu: args.gpu,
        gpuRenderer,
        display: displayMode,
      },
      runs,
      medians: summarizeJitterRuns(runs),
      createdAt: new Date().toISOString(),
    };
    await writeFile(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    printJitterTable(summary);
    console.log(`\noutput: ${path.relative(repoRoot, runDir)}/summary.json`);
    return;
  }

  const successful = successfulRuns.filter((run) => run.analysis);
  if (successful.length === 0) {
    throw new Error('all runs failed');
  }
  const summary = {
    config: {
      fixture: args.fixture,
      throttle: args.throttle,
      floor: args.floor,
      drag: args.drag,
      routing: args.routing,
      css: args.css,
      steps: args.steps,
      stepPx: args.stepPx,
      chromium: path.basename(chromiumPath),
      display: displayMode,
      engine: args.engine,
      probe: args.probe,
    },
    runs,
    medians: {
      frameMsP50: median(successful.map((run) => run.analysis.inputFrameMs.p50)),
      frameMsP95: median(successful.map((run) => run.analysis.inputFrameMs.p95)),
      interactionTotalP50: median(successful.map((run) => run.interaction?.totalMs.p50 ?? 0)),
      interactionTotalP95: median(successful.map((run) => run.interaction?.totalMs.p95 ?? 0)),
      interactionMainP50: median(successful.map((run) => run.interaction?.mainMs.p50 ?? 0)),
      interactionMainP95: median(successful.map((run) => run.interaction?.mainMs.p95 ?? 0)),
      allFrameMsP50: median(successful.map((run) => run.analysis.steadyFrameMs.p50)),
      inputFrameCount: median(successful.map((run) => run.analysis.inputFrameMs.count)),
      firstFrameMs: median(successful.map((run) => run.analysis.firstFrameMs)),
      inputLatencyP50: median(successful.map((run) => quantile(run.inputLatencyMs ?? [], 0.5))),
      inputLatencyP95: median(successful.map((run) => quantile(run.inputLatencyMs ?? [], 0.95))),
      offMainRasterMs: median(successful.map((run) => run.analysis.offMainMsPerFrame.raster)),
      offMainCompositorMs: median(successful.map((run) => run.analysis.offMainMsPerFrame.compositor)),
      frameIntervalP50: median(successful.map((run) => run.analysis.frameIntervalMs.p50)),
      droppedFrames: median(successful.map((run) => run.analysis.droppedFrames)),
      frameCount: median(successful.map((run) => run.analysis.frameCount)),
      categoryMsPerFrame: Object.fromEntries(
        ['script', 'style', 'layout', 'paint', 'composite', 'input', 'other'].map((key) => [
          key,
          median(successful.map((run) => run.analysis.categoryMsPerFrame[key])),
        ])
      ),
    },
    spread: {
      frameMsP50: successful.length > 1
        ? (Math.max(...successful.map((run) => run.analysis.inputFrameMs.p50))
          - Math.min(...successful.map((run) => run.analysis.inputFrameMs.p50)))
        / median(successful.map((run) => run.analysis.inputFrameMs.p50))
        : 0,
    },
    createdAt: new Date().toISOString(),
  };

  await writeFile(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
  if (args.keepTrace) {
    await writeFile(path.join(runDir, 'runs.json'), JSON.stringify(runs, null, 2));
  }
  await rm(path.join(runDir, 'warmup.json'), { force: true });

  console.log(formatTable(summary));
  console.log(`\noutput: ${path.relative(repoRoot, runDir)}/summary.json`);
  if (summary.spread.frameMsP50 > 0.15) {
    console.log(`warning: p50 spread across runs is ${(summary.spread.frameMsP50 * 100).toFixed(1)}% (> 15%)`);
  }
  const firstRun = successful[0];
  const frameCount = firstRun.analysis.frameCount || 1;
  console.log('\nCPU profile (run 1, self ms, share of sampled JS):');
  for (const entry of firstRun.cpuProfile.top.slice(0, 15)) {
    console.log(`  ${entry.selfMs.toFixed(1).padStart(8)} ms ${entry.share.toFixed(1).padStart(5)}%  ${entry.key}`);
  }
  if ((firstRun.pageRecords.profilerComponents ?? []).length > 0) {
    console.log('\ncomponent render time (profiling React build, run 1):');
    for (const entry of firstRun.pageRecords.profilerComponents.slice(0, 12)) {
      console.log(`  ${entry.perFrameMs.toFixed(2).padStart(6)} ms/frame ${entry.perFrame.toFixed(2).padStart(5)}/frame ` +
        `(${(entry.frameCoverage * 100).toFixed(0)}% of frames)  ${entry.key}`);
    }
  }
  console.log('\ncomponent renders (run 1, count / per frame):');
  for (const entry of firstRun.pageRecords.components.slice(0, 12)) {
    console.log(`  ${String(entry.count).padStart(6)} ${entry.perFrame.toFixed(2).padStart(5)}/frame ` +
      `(${(entry.frameCoverage * 100).toFixed(0)}% of frames)  ${entry.key}`);
  }
  console.log(`\nstore updates/frame ${firstRun.pageRecords.storeUpdatesPerFrame.toFixed(2)}, ` +
    `renders/frame ${firstRun.pageRecords.rendersPerFrame.toFixed(1)}, ` +
    `max renders in one frame ${firstRun.pageRecords.maxRendersPerFrame}`);
  console.log(`store onNodesChange ${firstRun.storeChangeMs.mean.toFixed(2)} ms/update ` +
    `(p50 ${firstRun.storeChangeMs.p50.toFixed(2)}, p95 ${firstRun.storeChangeMs.p95.toFixed(2)}, n=${firstRun.storeChangeMs.count})`);
  console.log(`off-main raster ${firstRun.analysis.offMainMsPerFrame.raster.toFixed(2)} ms/frame, ` +
    `compositor ${firstRun.analysis.offMainMsPerFrame.compositor.toFixed(2)} ms/frame`);
  console.log(`main+raster total p50 ${summary.medians.interactionTotalP50.toFixed(2)} ms, ` +
    `p95 ${summary.medians.interactionTotalP95.toFixed(2)} ms ` +
    `(main p50 ${summary.medians.interactionMainP50.toFixed(2)} / p95 ${summary.medians.interactionMainP95.toFixed(2)})`);
  void frameCount;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
