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
import {
  analyzeInteractionTrace,
  analyzeTrace,
  findLongestTasks,
  findWindowFunctions,
} from './trace.mjs';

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
    panSelect: 'result-1',
    panStart: 'blank',
    panDir: null,
    panZoom: null,
    panOriginals: false,
    panSettleMs: 1500,
    out: reportsDir,
  };
  let stepPxGiven = false;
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
      case '--step-px': args.stepPx = Number(next()); stepPxGiven = true; break;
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
      case '--pan-select': args.panSelect = next(); break;
      case '--pan-start': args.panStart = next(); break;
      case '--pan-dir': args.panDir = next(); break;
      case '--pan-zoom': args.panZoom = Number(next()); break;
      case '--pan-originals': args.panOriginals = true; break;
      case '--pan-settle-ms': args.panSettleMs = Number(next()); break;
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
  if (!['drag', 'zoom', 'jitter', 'pan'].includes(args.scenario)) {
    throw new Error(`--scenario must be drag, zoom, jitter or pan (got ${args.scenario})`);
  }
  if (args.panSelect !== 'none' && !/^[a-zA-Z0-9_-]+$/.test(args.panSelect)) {
    throw new Error(`--pan-select must be none or a node id (got ${args.panSelect})`);
  }
  if (!['blank', 'edge'].includes(args.panStart)) {
    throw new Error(`--pan-start must be blank or edge (got ${args.panStart})`);
  }
  if (args.panDir !== null && !['right-up', 'left-down'].includes(args.panDir)) {
    throw new Error(`--pan-dir must be right-up or left-down (got ${args.panDir})`);
  }
  // pan-originals settles at zoom 1.7, where the result nodes sit off the
  // right edge; panning left first brings them into the 320px overscan so the
  // out-and-back leg exercises an <img> release and restore.
  if (args.scenario === 'pan' && args.panDir === null) {
    args.panDir = args.panOriginals ? 'left-down' : 'right-up';
  }
  if (args.floor && args.panStart === 'edge') {
    throw new Error('--pan-start edge needs Canvas.tsx; it is not available with --floor');
  }
  // The PAN scenario is specified as 8px per frame; drag keeps the historical 4px.
  if (args.scenario === 'pan' && !stepPxGiven) args.stepPx = 8;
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
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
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


async function startTrace(cdp, categories = TRACE_CATEGORIES) {
  await cdp.send('Tracing.start', {
    traceConfig: {
      includedCategories: categories,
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

/**
 * CPU-throttled runs produce a trace several times larger; the V8 sampling
 * category is most of it and JS function attribution is not needed there (the
 * pan verdict is main + off-main time), so it is dropped above 2x throttle.
 */
function panTraceCategories(throttle) {
  return throttle > 2 ? TRACE_CATEGORIES.filter((name) => name !== 'v8') : TRACE_CATEGORIES;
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
  const storeUpdates = pageSamples.storeUpdates.filter((t) => t >= startMs && t <= endMs).length;
  return {
    frameCount,
    gridStyleMutations: gridStyles,
    gridPerFrame: gridStyles / frameCount,
    storeUpdatesPerFrame: storeUpdates / frameCount,
    rendersPerFrame: renders.length / frameCount,
    components: [...counts.entries()]
      .map(([key, count]) => ({ key, count, perFrame: count / frameCount }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
  };
}

function summarizeImageWork(pageSamples, sinceMs, untilMs = Infinity) {
  const swaps = pageSamples.imageSwaps.filter((swap) => swap.t >= sinceMs && swap.t <= untilMs);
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

// ---------------------------------------------------------------------------
// Scenario PAN: drag empty pane space (the user's "拖空白平移").
// ---------------------------------------------------------------------------
const PAN_MARK_START = 'bench-pan-start';
const PAN_MARK_END = 'bench-pan-end';
const PAN_MARK_SETTLE = 'bench-pan-settle-end';
// The out leg must cross more than one 1600px-wide screen, so the verdict is
// about panning, not about a small nudge.
const PAN_MIN_OUT_PX = 900;

/** Blank pane point that leaves room for the whole out leg of the pan. */
async function findBlankPanStart(page, { steps, dx, dy }) {
  const point = await page.evaluate(({ steps: count, dx: stepX, dy: stepY }) => {
    const needX = count * stepX;
    const needY = count * stepY;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const isBlank = (x, y) => {
      const element = document.elementFromPoint(x, y);
      if (!element || !element.closest('.react-flow__pane')) return false;
      return !element.closest('.react-flow__node')
        && !element.closest('.react-flow__edge')
        && !element.closest('.react-flow__panel')
        && !element.closest('.react-flow__node-toolbar');
    };
    const fits = (x, y) => x + needX <= width - 8 && x + needX >= 8
      && y + needY <= height - 8 && y + needY >= 8;
    const blanks = [];
    for (let y = 32; y <= height - 32; y += 16) {
      for (let x = 32; x <= width - 32; x += 16) {
        if (isBlank(x, y)) blanks.push({ x, y, fits: fits(x, y) });
      }
    }
    const chosen = blanks.find((candidate) => candidate.fits) ?? blanks[0] ?? null;
    return chosen ? { x: chosen.x, y: chosen.y, blankPoints: blanks.length } : null;
  }, { steps, dx, dy });
  if (!point) throw new Error('no blank pane point to start the pan from');
  return point;
}

/**
 * Left-press on blank pane, one pointermove per display frame along (dx, dy) for
 * `steps`, then the same path back, then release. `onTurn` runs at the far end
 * (used by the layer pass to snapshot composited layers mid-pan).
 */
async function performPan(page, { start, steps, dx, dy, onTurn }) {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= steps; step += 1) {
    const frame = page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
    await page.mouse.move(start.x + step * dx, start.y + step * dy);
    await frame;
  }
  const turnViewport = onTurn ? await onTurn() : null;
  for (let step = steps - 1; step >= 0; step -= 1) {
    const frame = page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(0))));
    await page.mouse.move(start.x + step * dx, start.y + step * dy);
    await frame;
  }
  await page.mouse.up();
  return { turnViewport };
}

/**
 * P9: compare the two per-frame update paths from samples taken inside one rAF
 * tick (benchApi.startPanFrames). The grid layer normalises its translation into
 * [0, pattern), so a frame delta is compared modulo the pattern size.
 */
function summarizePanFrames(samples, { start: startMs, end: endMs }) {
  const windowSamples = samples.filter((sample) => (
    sample.t >= startMs && sample.t <= endMs && Number.isFinite(sample.viewportX)
  ));
  const pattern = windowSamples.find((sample) => sample.gridPattern > 0)?.gridPattern ?? 0;
  const wrapError = (delta) => {
    if (pattern <= 0) return Math.abs(delta);
    const wrapped = ((delta % pattern) + pattern) % pattern;
    return Math.min(wrapped, pattern - wrapped);
  };
  let viewportMoves = 0;
  let gridMoves = 0;
  let staleGridFrames = 0;
  let mismatchFrames = 0;
  let maxMismatchPx = 0;
  let scaleChanges = 0;
  for (let index = 1; index < windowSamples.length; index += 1) {
    const prev = windowSamples[index - 1];
    const next = windowSamples[index];
    const dvx = next.viewportX - prev.viewportX;
    const dvy = next.viewportY - prev.viewportY;
    if (next.viewportScale !== prev.viewportScale) scaleChanges += 1;
    const viewportMoved = Math.abs(dvx) > 0.01 || Math.abs(dvy) > 0.01;
    if (viewportMoved) viewportMoves += 1;
    if (pattern <= 0 || !Number.isFinite(next.gridX) || !Number.isFinite(prev.gridX)) continue;
    const dgx = next.gridX - prev.gridX;
    const dgy = next.gridY - prev.gridY;
    const gridMoved = Math.abs(dgx) > 0.01 || Math.abs(dgy) > 0.01;
    if (gridMoved) gridMoves += 1;
    if (viewportMoved && !gridMoved) staleGridFrames += 1;
    if (!viewportMoved) continue;
    const mismatch = Math.max(wrapError(dgx - dvx), wrapError(dgy - dvy));
    if (mismatch > 1) mismatchFrames += 1;
    maxMismatchPx = Math.max(maxMismatchPx, mismatch);
  }
  return {
    sampledFrames: windowSamples.length,
    gridPresent: pattern > 0,
    gridPattern: pattern,
    viewportMoves,
    gridMoves,
    staleGridFrames,
    mismatchFrames,
    maxMismatchPx,
    scaleChanges,
  };
}

/** CDP LayerTree probe: composited layers, paint counts and layer memory. */
async function createLayerProbe(cdp) {
  await cdp.send('DOM.enable');
  await cdp.send('DOM.getDocument', { depth: 0 });
  let latest = [];
  cdp.on('LayerTree.layerTreeDidChange', (event) => {
    if (event.layers) latest = event.layers;
  });
  await cdp.send('LayerTree.enable');
  const snapshot = async () => {
    const layers = [];
    for (const layer of latest) {
      let owner = '(none)';
      if (layer.backendNodeId) {
        try {
          const { node } = await cdp.send('DOM.describeNode', { backendNodeId: layer.backendNodeId });
          const attributes = node.attributes ?? [];
          const attribute = (name) => {
            const index = attributes.indexOf(name);
            return index >= 0 ? attributes[index + 1] : null;
          };
          const classes = attribute('class');
          owner = `<${node.localName || node.nodeName}`
            + (attribute('id') ? `#${attribute('id')}` : '')
            + (classes ? `.${classes.split(/\s+/).slice(0, 3).join('.')}` : '')
            + (attribute('data-id') ? `[data-id=${attribute('data-id')}]` : '')
            + '>';
        } catch {
          owner = `backendNodeId=${layer.backendNodeId}`;
        }
      }
      layers.push({
        id: String(layer.layerId),
        owner,
        width: Math.round(layer.width),
        height: Math.round(layer.height),
        paintCount: layer.paintCount,
        drawsContent: layer.drawsContent,
      });
    }
    return layers;
  };
  return {
    snapshot,
    close: async () => cdp.send('LayerTree.disable').catch(() => undefined),
  };
}

function summarizeLayers(before, during, after, dpr) {
  const memoryOf = (layer) => (layer.width * dpr * layer.height * dpr * 4) / (1024 * 1024);
  const find = (list, id) => list.find((layer) => layer.id === id);
  const hasViewportLayer = (list) => list.some((layer) => /react-flow__viewport/.test(layer.owner));
  const deltas = during
    .map((layer) => {
      const start = find(before, layer.id);
      const end = find(after, layer.id);
      return {
        id: layer.id,
        owner: layer.owner,
        size: `${layer.width}x${layer.height}`,
        paintDeltaDuringPan: layer.paintCount - (start?.paintCount ?? 0),
        paintDeltaAfterRelease: (end?.paintCount ?? layer.paintCount) - (start?.paintCount ?? 0),
        appearedDuringPan: !start,
        memoryMB: layer.drawsContent ? memoryOf(layer) : 0,
      };
    })
    .sort((a, b) => b.paintDeltaDuringPan - a.paintDeltaDuringPan);
  const grid = deltas.find((layer) => /canvas-grid-background/.test(layer.owner)) ?? null;
  return {
    dpr,
    layersBefore: before.length,
    layersDuring: during.length,
    layersAfter: after.length,
    drawsContentBefore: before.filter((layer) => layer.drawsContent).length,
    persistentLayerMemoryMB: before
      .filter((layer) => layer.drawsContent)
      .reduce((sum, layer) => sum + memoryOf(layer), 0),
    viewportLayer: {
      before: hasViewportLayer(before),
      during: hasViewportLayer(during),
      after: hasViewportLayer(after),
    },
    gridLayer: grid,
    topPaintDeltas: deltas.slice(0, 8),
  };
}

/**
 * Layer pass: a short untraced pan with LayerTree snapshots before / mid-pan /
 * after release. It runs outside the measured window so CDP snapshot calls do
 * not become a long frame inside the trace.
 */
async function measurePanLayers(page, probe, { start, steps, dx, dy, viewport, dpr }) {
  const before = await probe.snapshot();
  const { turnViewport } = await performPan(page, {
    start,
    steps,
    dx,
    dy,
    onTurn: () => probe.snapshot(),
  });
  const during = turnViewport ?? before;
  await page.waitForTimeout(250);
  const after = await probe.snapshot();
  await page.evaluate((target) => window.__bench.setViewport(target), viewport);
  await page.waitForTimeout(300);
  return summarizeLayers(before, during, after, dpr);
}

/** How many visible image nodes are assigned a tier higher than their lowest tier. */
async function sampleImageState(page) {
  return page.evaluate(() => {
    const images = Array.from(document.querySelectorAll('.react-flow__node img'));
    const withSrc = images.filter((image) => image.getAttribute('src') !== null);
    const quality = window.__bench.getImageQuality();
    const lowestUrls = window.__bench.getImageLowestUrls();
    const assignedEntries = Object.entries(quality.displayUrlByNodeId);
    const highTierNodeIds = assignedEntries
      .filter(([id, url]) => Boolean(lowestUrls[id]) && url !== lowestUrls[id])
      .map(([id]) => id);
    const nodes = Array.from(document.querySelectorAll('.react-flow__node')).map((node) => {
      const nodeImages = Array.from(node.querySelectorAll('img'));
      return {
        id: node.getAttribute('data-id'),
        imgs: nodeImages.length,
        withSrc: nodeImages.filter((image) => image.getAttribute('src') !== null).length,
        visibleSrc: nodeImages.map((image) => (image.getAttribute('src') ?? '').replace(/^.*\//, '')),
      };
    });
    return {
      nodes,
      images: images.length,
      withSrc: withSrc.length,
      assignedTiers: assignedEntries.length,
      highTierNodes: highTierNodeIds.length,
      highTierNodeIds,
    };
  });
}

function panWindows(pageSamples) {
  const mark = (name) => pageSamples.phaseMarks.find((entry) => entry.name === name)?.t ?? 0;
  return {
    start: mark(PAN_MARK_START),
    end: mark(PAN_MARK_END),
    settle: mark(PAN_MARK_SETTLE),
  };
}

/** Edge-pan start point: the middle of a connection path (Canvas.tsx:1158-1218). */
async function findEdgePanStart(page) {
  const point = await page.evaluate(() => {
    const paths = Array.from(document.querySelectorAll('.react-flow__edge-path'));
    for (const path of paths) {
      const matrix = path.getScreenCTM();
      if (!matrix) continue;
      const length = path.getTotalLength();
      for (const ratio of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        const local = path.getPointAtLength(length * ratio);
        const screen = new DOMPoint(local.x, local.y).matrixTransform(matrix);
        const element = document.elementFromPoint(screen.x, screen.y);
        if (element && element.closest('.react-flow__edge-path, .react-flow__edge-interaction')) {
          return { x: screen.x, y: screen.y, ratio };
        }
      }
    }
    return null;
  });
  if (!point) throw new Error('no edge path point to start the pan from');
  return point;
}

function countBetween(times, startMs, endMs) {
  return times.filter((t) => t >= startMs && t <= endMs).length;
}

/**
 * Longest-task attribution for the window after release. Grid settle work shows
 * up as a `setTimeout` callback (settleAt/applySettledGridStyle), which is why
 * every descendant function of a task is listed, not just direct children.
 */
function summarizeSettleAttribution(settle, pageSamples, windows) {
  const gridFunctions = [];
  for (const task of settle?.tasks ?? []) {
    for (const fn of task.functions ?? []) {
      if (/grid|settle/i.test(fn.name) || /grid|settle/i.test(fn.url ?? '')) {
        gridFunctions.push({ task: task.name, taskMs: task.ms, name: fn.name, ms: fn.ms });
      }
    }
  }
  return {
    longestTaskMs: settle?.longestTaskMs ?? 0,
    tasks: settle?.tasks ?? [],
    gridFunctions,
    gridFunctionMs: gridFunctions.reduce((sum, entry) => sum + entry.ms, 0),
    gridWritesAfterRelease: countBetween(pageSamples.gridStyleMutations, windows.end, windows.settle),
  };
}

/**
 * One measured pan: reset samples, mark the mousedown frame, pan out and back,
 * release, keep recording for `settleMs`, then read everything back.
 */
async function measurePanPass(page, {
  cdp,
  args,
  dx,
  dy,
  startKind,
  settleMs,
  marks,
  keepTracePath,
}) {
  await page.evaluate(() => window.__bench.resetSamples());
  const start = startKind === 'edge'
    ? await findEdgePanStart(page)
    : await findBlankPanStart(page, { steps: args.steps, dx, dy });
  const viewportBefore = await page.evaluate(() => window.__bench.getViewport());
  // Image nodes mounted before the pan: at the far end of the leg, the ones that
  // left the viewport are gone (virtualization) or have no <img src> (overscan).
  const imageNodeIdsAtStart = await page.evaluate(() => (
    Array.from(document.querySelectorAll('.react-flow__node'))
      .filter((node) => node.querySelector('img'))
      .map((node) => node.getAttribute('data-id'))
  ));
  if (cdp) await startTrace(cdp, panTraceCategories(args.throttle));
  await page.evaluate(() => window.__bench.startPanFrames());
  await page.evaluate((name) => window.__bench.markPhase(name), marks.start);
  const pan = await performPan(page, {
    start,
    steps: args.steps,
    dx,
    dy,
    // At the far end of the out leg: how far the content actually travelled, and
    // how many image nodes are completely outside the 320px overscan there.
    onTurn: async () => ({
      viewport: await page.evaluate(() => window.__bench.getViewport()),
      turnMark: await page.evaluate(() => {
        window.__bench.markPhase('bench-pan-turn');
        return true;
      }),
      released: await page.evaluate((ids) => {
        const gone = [];
        for (const id of ids) {
          const node = document.querySelector(`.react-flow__node[data-id="${id}"]`);
          const image = node?.querySelector('img');
          if (!node || !image || image.getAttribute('src') === null) gone.push(id);
        }
        const margin = 320;
        const width = window.innerWidth;
        const height = window.innerHeight;
        const outside = [];
        for (const node of document.querySelectorAll('.react-flow__node')) {
          if (!node.querySelector('img')) continue;
          const rect = node.getBoundingClientRect();
          if (rect.right < -margin || rect.left > width + margin
            || rect.bottom < -margin || rect.top > height + margin) {
            outside.push(node.getAttribute('data-id'));
          }
        }
        return {
          gone,
          outside,
          mounted: document.querySelectorAll('.react-flow__node').length,
        };
      }, imageNodeIdsAtStart),
    }),
  });
  await page.evaluate((name) => window.__bench.markPhase(name), marks.end);
  await page.waitForTimeout(settleMs);
  await page.evaluate((name) => window.__bench.markPhase(name), marks.settle);
  await page.evaluate(() => window.__bench.stopPanFrames());
  const traceBuffer = cdp ? await stopTrace(cdp) : null;
  const pageSamples = await samplePage(page);
  const viewportEnd = await page.evaluate(() => window.__bench.getViewport());
  const windows = {
    start: pageSamples.phaseMarks.find((entry) => entry.name === marks.start)?.t ?? 0,
    end: pageSamples.phaseMarks.find((entry) => entry.name === marks.end)?.t ?? 0,
    settle: pageSamples.phaseMarks.find((entry) => entry.name === marks.settle)?.t ?? 0,
  };
  if (windows.start === 0 || windows.end === 0 || windows.settle === 0) {
    throw new Error(`missing pan phase marks (${marks.start}/${marks.end}/${marks.settle})`);
  }

  const result = {
    start,
    viewportBefore,
    viewportEnd,
    turnViewport: pan.turnViewport?.viewport ?? null,
    releasedAtTurn: pan.turnViewport?.released ?? null,
    windows,
    pageSamples,
    align: summarizePanFrames(pageSamples.panFrames ?? [], windows),
    renderWindow: summarizeRenderWindow(pageSamples, windows.start, windows.end),
    imageDuringPan: summarizeImageWork(pageSamples, windows.start, windows.end),
    imageDuringSettle: summarizeImageWork(pageSamples, windows.end, windows.settle),
    srcRemovalsDuringPan: countBetween(pageSamples.imageSrcRemovals, windows.start, windows.end),
    srcRestoresDuringPan: countBetween(pageSamples.imageSrcRestores, windows.start, windows.end),
    imgAddsDuringPan: countBetween(pageSamples.imageElementAdds, windows.start, windows.end),
    imgRemovesDuringPan: countBetween(pageSamples.imageElementRemoves, windows.start, windows.end),
    toolbarWrites: countBetween(pageSamples.toolbarStyleMutations, windows.start, windows.end),
    viewportMovingToggles: pageSamples.viewportMovingToggles,
    moveStarts: pageSamples.moveStartTimes,
    moveEnds: pageSamples.moveEndTimes,
  };
  if (keepTracePath) await writeFile(keepTracePath, gzipSync(traceBuffer));

  if (!cdp) {
    const panFrames = pageSamples.frames.filter((t) => t >= windows.start && t <= windows.end);
    const intervals = panFrames.slice(1).map((t, index) => t - panFrames[index]);
    const settleLongTasks = pageSamples.longTasks
      .filter((task) => task.t >= windows.end && task.t <= windows.settle);
    result.webkit = {
      panFrames: panFrames.length,
      intervalP50: quantile(intervals, 0.5),
      intervalP95: quantile(intervals, 0.95),
      intervals,
      droppedFrames: intervals.filter((interval) => interval > 20).length,
      over8ms3Share: intervals.length > 0
        ? intervals.filter((interval) => interval > 8.3).length / intervals.length
        : 0,
      longestTaskMs: settleLongTasks.reduce((max, task) => Math.max(max, task.duration), 0),
      longTaskCount: settleLongTasks.length,
      supportsLongTask: pageSamples.supportsLongTask,
    };
    // Out leg vs return leg: the same pointer path in both directions, so any
    // difference is direction/turn-around work rather than distance.
    const turn = pageSamples.phaseMarks.find((mark) => mark.name === 'bench-pan-turn')?.t ?? 0;
    const segment = (from, to) => {
      const segmentFrames = pageSamples.frames.filter((t) => t >= from && t <= to);
      const segmentIntervals = segmentFrames.slice(1).map((t, i) => t - segmentFrames[i]);
      return {
        frames: segmentFrames.length,
        intervalP50: quantile(segmentIntervals, 0.5),
        intervalP95: quantile(segmentIntervals, 0.95),
        over8ms3Share: segmentIntervals.length > 0
          ? segmentIntervals.filter((interval) => interval > 8.3).length / segmentIntervals.length
          : 0,
        droppedFrames: segmentIntervals.filter((interval) => interval > 20).length,
      };
    };
    result.webkit.outLeg = segment(windows.start, turn || windows.end);
    result.webkit.backLeg = turn > 0 ? segment(turn, windows.end) : null;
    result.settle = {
      longestTaskMs: result.webkit.longestTaskMs,
      tasks: [],
      gridFunctions: [],
      gridFunctionMs: 0,
      gridWritesAfterRelease: countBetween(pageSamples.gridStyleMutations, windows.end, windows.settle),
    };
    return result;
  }

  const events = JSON.parse(traceBuffer.toString('utf8'));
  const eventList = Array.isArray(events) ? events : events.traceEvents;
  result.analysis = analyzeInteractionTrace(eventList, {
    windowStartName: marks.start,
    windowEndName: marks.end,
  });
  result.traceAnalysis = analyzeTrace(eventList, {
    windowStartName: marks.start,
    windowEndName: marks.end,
    topCount: 8,
  });
  const longest = findLongestTasks(eventList, {
    windowStartName: marks.end,
    windowEndName: marks.settle,
    limit: 5,
  });
  const settleFunctions = findWindowFunctions(eventList, {
    windowStartName: marks.end,
    windowEndName: marks.settle,
    pattern: /grid|settle/i,
  });
  result.settle = summarizeSettleAttribution(longest, pageSamples, windows);
  // The grid settle is a tiny setTimeout callback, usually far below the longest
  // task, so it is attributed by span rather than by task.
  result.settle.gridFunctions = settleFunctions;
  result.settle.gridFunctionMs = settleFunctions.reduce((sum, entry) => sum + entry.ms, 0);
  result.longTasksAfterPan = pageSamples.longTasks.filter(
    (task) => task.t >= windows.end && task.t <= windows.settle
  );
  result.supportsLongTask = pageSamples.supportsLongTask;
  return result;
}

function metricsOfPanRun({ pass, layerProbe, zIndex }) {
  const analysis = pass.analysis;
  const traceAnalysis = pass.traceAnalysis;
  const frameCount = analysis?.frameCount ?? pass.webkit?.panFrames ?? 0;
  const toolbarWrites = pass.toolbarWrites ?? 0;
  return {
    zIndex,
    frameP50: analysis?.inputFrameTotalMs.p50 ?? pass.webkit?.intervalP50 ?? null,
    frameP95: analysis?.inputFrameTotalMs.p95 ?? pass.webkit?.intervalP95 ?? null,
    mainP50: analysis?.inputFrameMainMs.p50 ?? null,
    mainP95: analysis?.inputFrameMainMs.p95 ?? null,
    rasterP50: analysis?.inputFrameRasterMs.p50 ?? null,
    rasterP95: analysis?.inputFrameRasterMs.p95 ?? null,
    compositorP50: analysis?.inputFrameCompositorMs.p50 ?? null,
    compositorP95: analysis?.inputFrameCompositorMs.p95 ?? null,
    allFrameP50: analysis?.totalMs.p50 ?? null,
    allFrameP95: analysis?.totalMs.p95 ?? null,
    inputFrameCount: analysis?.inputFrameTotalMs.count ?? null,
    firstFrameMs: analysis?.firstFrame.total ?? null,
    firstFrameMainMs: analysis?.firstFrame.main ?? null,
    inputP50: traceAnalysis?.inputFrameMs.p50 ?? null,
    inputP95: traceAnalysis?.inputFrameMs.p95 ?? null,
    droppedFrames: analysis?.droppedFrames ?? pass.webkit?.droppedFrames ?? null,
    over8ms3Share: analysis?.over8ms3Share ?? pass.webkit?.over8ms3Share ?? null,
    frameCount,
    intervalP50: analysis?.frameIntervalMs.p50 ?? pass.webkit?.intervalP50 ?? null,
    intervalP95: analysis?.frameIntervalMs.p95 ?? pass.webkit?.intervalP95 ?? null,
    outLegP50: pass.webkit?.outLeg?.intervalP50 ?? null,
    outLegP95: pass.webkit?.outLeg?.intervalP95 ?? null,
    backLegP50: pass.webkit?.backLeg?.intervalP50 ?? null,
    backLegP95: pass.webkit?.backLeg?.intervalP95 ?? null,
    rendersPerFrame: pass.renderWindow?.rendersPerFrame ?? null,
    gridPerFrame: pass.renderWindow?.gridPerFrame ?? null,
    storeUpdatesPerFrame: pass.renderWindow?.storeUpdatesPerFrame ?? null,
    toolbarWritesPerFrame: frameCount > 0 ? toolbarWrites / frameCount : null,
    willChangeToggles: countBetween(pass.viewportMovingToggles, pass.windows.start, pass.windows.settle),
    movingClassFrames: pass.align ? countWillChangeToggles(pass) : null,
    moveStarts: countBetween(pass.moveStarts, pass.windows.start, pass.windows.end),
    moveEnds: countBetween(pass.moveEnds, pass.windows.start, pass.windows.settle),
    srcRemovals: pass.srcRemovalsDuringPan ?? null,
    srcRestores: pass.srcRestoresDuringPan ?? null,
    imgAdds: pass.imgAddsDuringPan ?? null,
    imgRemoves: pass.imgRemovesDuringPan ?? null,
    releasedNodesAtTurn: pass.releasedAtTurn?.gone.length ?? null,
    outsideOverscanAtTurn: pass.releasedAtTurn?.outside.length ?? null,
    swapsDuringPan: pass.imageDuringPan?.swaps ?? null,
    decodesDuringPan: pass.imageDuringPan?.decodeCount ?? null,
    swapsDuringSettle: pass.imageDuringSettle?.swaps ?? null,
    decodeTotalMs: pass.imageDuringPan?.decodeMs.total ?? null,
    settleLongestMs: pass.settle?.longestTaskMs ?? null,
    settleGridFunctionMs: pass.settle?.gridFunctionMs ?? null,
    settleGridWrites: pass.settle?.gridWritesAfterRelease ?? null,
    gridPaintDelta: layerProbe?.gridLayer?.paintDeltaDuringPan ?? null,
    gridPaintDeltaAfterRelease: layerProbe?.gridLayer?.paintDeltaAfterRelease ?? null,
    staleGridFrames: pass.align?.staleGridFrames ?? null,
    mismatchFrames: pass.align?.mismatchFrames ?? null,
    maxMismatchPx: pass.align?.maxMismatchPx ?? null,
  };
}

function countWillChangeToggles(pass) {
  const samples = (pass.pageSamples.panFrames ?? []).filter(
    (sample) => sample.t >= pass.windows.start && sample.t <= pass.windows.end
  );
  let toggles = 0;
  for (let index = 1; index < samples.length; index += 1) {
    if (samples[index].viewportMoving !== samples[index - 1].viewportMoving) toggles += 1;
  }
  return toggles;
}

const PAN_MARK_COLD = {
  start: 'bench-pan-cold-start',
  end: 'bench-pan-cold-end',
  settle: 'bench-pan-cold-settle-end',
};

/** Scenario PAN: F1/F2/F3 on DPR 2, grid on, one pointermove per frame, out and back. */
async function runPanOnce({ browser, url, args, index, runDir }) {
  const { context, page, consoleErrors } = await createPage(browser, args, url);
  const result = { run: index + 1, ok: false, scenario: 'pan' };
  const dpr = 2;
  const direction = args.panDir === 'left-down' ? -1 : 1;
  const dx = direction * args.stepPx;
  // 8px across and 5px down per frame: the diagonal stays inside 1600x1000.
  const dy = -direction * Math.max(1, Math.round(args.stepPx * 0.6));
  const floor = args.floor;
  const startKind = floor ? 'blank' : args.panStart;
  try {
    if (!floor) {
      const panMode = await page.evaluate(() => document.querySelector('.canvas-mode-pan') !== null);
      if (!panMode) throw new Error('canvas is not in pan interaction mode');
      if (args.panSelect !== 'none') {
        const selectedId = args.panSelect;
        await selectNodes(page, [selectedId]);
        const selected = await page.evaluate(() => window.__bench.getSelectedNodeIds());
        if (!selected.includes(selectedId)) throw new Error(`${selectedId} did not stay selected`);
        const toolbarProbed = args.probe.split(',').includes('no-toolbar');
        const toolbarOwner = await page.evaluate(() => (
          document.querySelector('.react-flow__node-toolbar')?.getAttribute('data-id') ?? null
        ));
        if (toolbarOwner === null && !toolbarProbed) {
          throw new Error('selected node toolbar is not in the DOM');
        }
        if (toolbarOwner !== null && !toolbarOwner.split(/\s+/).includes(selectedId)) {
          throw new Error(`node toolbar belongs to "${toolbarOwner}", not ${selectedId}`);
        }
        if (toolbarOwner !== null) result.toolbarNodeIds = toolbarOwner.trim().split(/\s+/);
      }
    }
    // Selection-driven work (image quality settle timers) must be done before tracing.
    await page.waitForTimeout(700);
    result.toolbarDomCount = await page.evaluate(
      () => document.querySelectorAll('.react-flow__node-toolbar').length
    );
    if (args.probe.split(',').includes('no-toolbar') && result.toolbarDomCount > 0) {
      const html = await page.evaluate(
        () => document.querySelector('.react-flow__node-toolbar')?.outerHTML.slice(0, 300) ?? ''
      );
      throw new Error(`no-toolbar probe left ${result.toolbarDomCount} node toolbars in the DOM: ${html}`);
    }
    if (args.panSelect !== 'none' && !floor && !args.probe.split(',').includes('no-toolbar')
      && result.toolbarDomCount < 1) {
      throw new Error('expected a floating node toolbar for the selected node');
    }

    const cdp = args.engine === 'chromium' ? await context.newCDPSession(page) : null;
    if (cdp && args.throttle > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: args.throttle });
    }

    if (args.panZoom !== null) {
      await page.evaluate((zoom) => {
        const viewport = window.__bench.getViewport();
        window.__bench.setViewport({ ...viewport, zoom });
      }, args.panZoom);
      await page.waitForTimeout(400);
    }
    if (args.panOriginals && !floor) {
      // Variant: settle at zoom 1.7 first (340-380px nodes reach 1156-1292 device px
      // at DPR 2, >10% above the 1024px fallback preview threshold), then pan from there.
      await page.evaluate(() => window.__bench.setZoom(1.7));
      await page.waitForTimeout(900);
      result.panOriginalsApplied = true;
    }
    result.imageStateAtPanStart = await sampleImageState(page);
    if (args.panOriginals && !floor && result.imageStateAtPanStart.highTierNodes < 1) {
      throw new Error('pan-originals: no visible image node was assigned above its lowest tier before the pan');
    }
    result.baseViewport = await page.evaluate(() => window.__bench.getViewport());

    // Cold start: the first pan after page load (before any warmup).
    // The cold pass only needs the first (mousedown) frame, so it pans a short
    // leg: a full-length cold trace at 4x throttle is large enough that the
    // tracing stream is lost before it can be read back.
    const coldSteps = Math.min(args.steps, 8);
    const cold = await measurePanPass(page, {
      cdp,
      args: { ...args, steps: coldSteps },
      dx,
      dy,
      startKind,
      settleMs: args.panSettleMs,
      marks: PAN_MARK_COLD,
    });
    assertPanGeometry(cold, { minOutX: 40, minOutY: 20, label: 'cold' });
    result.cold = {
      metrics: metricsOfPanRun({ pass: cold, layerProbe: null, zIndex: 'cold' }),
      pan: { start: cold.start, outDelta: deltaOf(cold), returnDelta: deltaReturn(cold) },
      settle: cold.settle.tasks?.slice(0, 3) ?? [],
    };

    // One untraced warmup pan (same shape, shorter).
    await page.evaluate(() => window.__bench.resetSamples());
    const warmStart = await findBlankPanStart(page, { steps: 20, dx, dy });
    await performPan(page, { start: warmStart, steps: 20, dx, dy });
    await page.waitForTimeout(500);

    let layerProbe = null;
    if (cdp) {
      const probe = await createLayerProbe(cdp);
      layerProbe = await measurePanLayers(page, probe, {
        start: await findBlankPanStart(page, { steps: 24, dx, dy }),
        steps: 24,
        dx,
        dy,
        viewport: await page.evaluate(() => window.__bench.getViewport()),
        dpr,
      });
      await probe.close();
      result.layerProbe = layerProbe;
    }

    const hot = await measurePanPass(page, {
      cdp,
      args,
      dx,
      dy,
      startKind,
      settleMs: args.panSettleMs,
      marks: { start: PAN_MARK_START, end: PAN_MARK_END, settle: PAN_MARK_SETTLE },
      keepTracePath: args.keepTrace && cdp
        ? path.join(runDir, `trace-run${index + 1}-pan.json.gz`)
        : null,
    });
    assertPanGeometry(hot, { minOutX: PAN_MIN_OUT_PX, minOutY: 300, label: 'hot' });
    if (!floor) {
      const released = hot.releasedAtTurn?.gone ?? [];
      const srcCycle = hot.srcRemovalsDuringPan >= 1 && hot.srcRestoresDuringPan >= 1;
      if (released.length < 1 && !srcCycle) {
        throw new Error('pan released no image node: nothing left the 320px overscan '
          + `(gone=${released.length}, src -${hot.srcRemovalsDuringPan}/+${hot.srcRestoresDuringPan}, `
          + `mountedAtTurn=${hot.releasedAtTurn?.mounted ?? 'n/a'}, `
          + `zoom=${result.baseViewport.zoom}, dir=${args.panDir})`);
      }
    }
    if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);

    result.pan = {
      start: hot.start,
      stepPx: { x: dx, y: dy },
      stepsPerLeg: args.steps,
      outDelta: deltaOf(hot),
      returnDelta: deltaReturn(hot),
      startKind,
    };
    result.panWindow = {
      ...hot.windows,
      samples: hot.pageSamples.panFrames?.length ?? 0,
    };
    result.panAlignment = hot.align;
    result.renderWindow = hot.renderWindow;
    result.image = {
      duringPan: hot.imageDuringPan,
      duringSettle: hot.imageDuringSettle,
    };
    result.metrics = metricsOfPanRun({ pass: hot, layerProbe, zIndex: 'hot' });
    // Per-frame detail for the report (kept out of `metrics`, which is medianed).
    result.detail = {
      categoryMsPerFrame: hot.analysis?.categoryMsPerFrame ?? null,
      offMainFrameMs: hot.analysis?.offMainFrameMs ?? null,
      inputFrameTotalMs: hot.analysis?.inputFrameTotalMs ?? null,
      totalPerFrame: hot.analysis?.totalPerFrame.map((value) => Math.round(value * 100) / 100) ?? [],
      settleTasks: (hot.settle.tasks ?? []).slice(0, 4),
      settleGridFunctions: (hot.settle.gridFunctions ?? []).slice(0, 5),
      settleGridFunctionMs: hot.settle.gridFunctionMs ?? 0,
      topFunctions: hot.traceAnalysis?.topFunctions ?? [],
      toolbarWrites: hot.toolbarWrites,
      moveStarts: hot.moveStarts.length,
      moveEnds: hot.moveEnds.length,
    };
    result.webkit = hot.webkit ?? null;
    result.supportsLongTask = hot.supportsLongTask ?? false;
    result.consoleErrors = consoleErrors;
    result.ok = true;
    return result;
  } finally {
    await context.close().catch(() => undefined);
  }
}

function deltaOf(pass) {
  return {
    x: (pass.turnViewport?.x ?? 0) - pass.viewportBefore.x,
    y: (pass.turnViewport?.y ?? 0) - pass.viewportBefore.y,
  };
}

function deltaReturn(pass) {
  return { x: pass.viewportEnd.x - pass.viewportBefore.x, y: pass.viewportEnd.y - pass.viewportBefore.y };
}

function assertPanGeometry(pass, { minOutX, minOutY, label }) {
  const out = deltaOf(pass);
  const back = deltaReturn(pass);
  if (Math.abs(out.x) < minOutX) {
    throw new Error(`pan ${label} out leg moved ${out.x.toFixed(1)}px, expected |dx| >= ${minOutX}px`);
  }
  if (Math.abs(out.y) < minOutY) {
    throw new Error(`pan ${label} out leg moved ${out.y.toFixed(1)}px vertically, expected |dy| >= ${minOutY}px`);
  }
  if (Math.abs(back.x) > 2 || Math.abs(back.y) > 2) {
    throw new Error(
      `pan ${label} did not return to the start: ${back.x.toFixed(2)}/${back.y.toFixed(2)}px`
    );
  }
}

async function createPage(browser, args, url) {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: args.scenario === 'zoom' || args.scenario === 'pan' ? 2 : 1,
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
    panFrames: window.__bench.panFrames.slice(),
    toolbarStyleMutations: window.__bench.toolbarStyleMutations.slice(),
    viewportMovingToggles: window.__bench.viewportMovingToggles.slice(),
    imageSrcRemovals: window.__bench.imageSrcRemovals.slice(),
    imageSrcRestores: window.__bench.imageSrcRestores.slice(),
    imageElementAdds: window.__bench.imageElementAdds.slice(),
    imageElementRemoves: window.__bench.imageElementRemoves.slice(),
    imageQuality: window.__bench.getImageQuality(),
    moveStartTimes: window.__bench.moveStartTimes.slice(),
    moveEndTimes: window.__bench.moveEndTimes.slice(),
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

    const cdp = args.engine === 'chromium' ? await context.newCDPSession(page) : null;
    if (cdp && args.throttle > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: args.throttle });
    }

    // One warmup drag per round (throttled): settles JIT and image decode so the
    // measured run is steady state rather than a first-touch measurement.
    await page.evaluate(() => window.__bench.resetSamples());
    await performDrag(page, { dragNodeId, steps: 8, stepPx: 4 });
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__bench.resetSamples());

    if (cdp) {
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
    }

    const positionsBefore = await page.evaluate(() => window.__bench.getPositions());
    const viewportBefore = await page.evaluate(() => window.__bench.getViewport());
    await page.evaluate(() => {
      window.__bench.markPhase('drag-start');
      performance.mark('bench-drag-start');
    });
    if (args.drag === 'edge-autopan') {
      await performEdgeAutoPanDrag(page, { dragNodeId, steps: args.steps });
    } else {
      await performDrag(page, { dragNodeId, steps: args.steps, stepPx: args.stepPx });
    }
    await page.evaluate(() => {
      window.__bench.markPhase('drag-end');
      performance.mark('bench-drag-end');
    });
    const pageSamples = await page.evaluate(() => ({
      inputLatency: window.__bench.inputLatency.slice(),
      frames: window.__bench.frames.slice(),
      renders: window.__bench.renders.slice(),
      storeUpdates: window.__bench.storeUpdates.slice(),
      storeChangeMs: window.__bench.storeChangeMs.slice(),
      componentProfile: window.__bench.componentProfile.slice(),
      phaseMarks: window.__bench.phaseMarks.slice(),
      longTasks: window.__bench.longTasks.slice(),
      supportsLongTask: window.__bench.supportsLongTask,
    }));
    const inputLatency = pageSamples.inputLatency;

    let cpuProfile = null;
    let traceBuffer = null;
    if (cdp) {
      ({ profile: cpuProfile } = await cdp.send('Profiler.stop'));
      await cdp.send('Profiler.disable').catch(() => undefined);

      const tracingComplete = new Promise((resolve) => {
        cdp.once('Tracing.tracingComplete', resolve);
      });
      await cdp.send('Tracing.end');
      const { stream } = await tracingComplete;
      traceBuffer = await readCdpStream(cdp, stream);
    }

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

    if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);

    if (!cdp) {
      const wk = summarizeWebkitPhases(pageSamples, { waitStopMs: 0 });
      const zeroCats = { script: 0, style: 0, layout: 0, paint: 0, composite: 0, input: 0, other: 0 };
      result.ok = true;
      result.movedNodeCount = movedIds.length;
      result.viewportDelta = {
        x: viewportAfter.x - viewportBefore.x,
        y: viewportAfter.y - viewportBefore.y,
      };
      result.selectedNodeCount = await page
        .evaluate(() => window.__bench.getSelectedNodeIds().length)
        .catch(() => 0);
      result.webkit = wk;
      result.analysis = {
        inputFrameMs: { p50: wk.dragIntervalMs.p50, p95: wk.dragIntervalMs.p95, count: wk.dragFrames },
        steadyFrameMs: { p50: wk.dragIntervalMs.p50, p95: wk.dragIntervalMs.p95 },
        firstFrameMs: 0,
        frameIntervalMs: { p50: wk.dragIntervalMs.p50, p95: wk.dragIntervalMs.p95 },
        droppedFrames: wk.dragDroppedFrames,
        frameCount: wk.dragFrames,
        offMainMsPerFrame: { raster: 0, compositor: 0 },
        categoryMsPerFrame: zeroCats,
      };
      result.interaction = {
        totalMs: { p50: wk.dragIntervalMs.p50, p95: wk.dragIntervalMs.p95 },
        mainMs: { p50: wk.dragIntervalMs.p50, p95: wk.dragIntervalMs.p95 },
        offMainMsPerFrame: { raster: 0, compositor: 0 },
        droppedFrames: wk.dragDroppedFrames,
        frameCount: wk.dragFrames,
      };
      result.inputLatencyMs = inputLatency;
      result.pageRecords = summarizePageRecords(pageSamples);
      const storeChange = [...pageSamples.storeChangeMs].sort((a, b) => a - b);
      result.storeChangeMs = {
        count: storeChange.length,
        mean: storeChange.length ? storeChange.reduce((s, v) => s + v, 0) / storeChange.length : 0,
        p50: quantile(storeChange, 0.5),
        p95: quantile(storeChange, 0.95),
      };
      result.cpuProfile = { top: [] };
      result.consoleErrors = consoleErrors;
      return result;
    }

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

function medianOf(values) {
  const finite = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  return finite.length === 0 ? null : median(finite);
}

const PAN_MEDIAN_KEYS = [
  'frameP50', 'frameP95', 'mainP50', 'mainP95', 'rasterP50', 'rasterP95',
  'compositorP50', 'compositorP95', 'allFrameP50', 'allFrameP95', 'inputFrameCount',
  'firstFrameMs', 'firstFrameMainMs', 'inputP50', 'inputP95', 'droppedFrames',
  'over8ms3Share', 'frameCount', 'intervalP50', 'intervalP95', 'settleLongestMs',
  'settleGridFunctionMs', 'settleGridWrites', 'rendersPerFrame', 'gridPerFrame',
  'storeUpdatesPerFrame', 'toolbarWritesPerFrame', 'willChangeToggles', 'movingClassFrames',
  'moveStarts',
  'moveEnds', 'srcRemovals', 'srcRestores', 'imgAdds', 'imgRemoves', 'releasedNodesAtTurn',
  'outLegP50', 'outLegP95', 'backLegP50', 'backLegP95',
  'outsideOverscanAtTurn',
  'gridPaintDelta', 'gridPaintDeltaAfterRelease',
  'staleGridFrames', 'mismatchFrames', 'maxMismatchPx',
];
const PAN_COLD_KEYS = ['frameP50', 'firstFrameMs', 'firstFrameMainMs', 'settleLongestMs', 'over8ms3Share'];

function summarizePanRuns(runs) {
  const ok = runs.filter((run) => run.ok && run.metrics);
  const pick = (key, list = ok) => medianOf(list.map((run) => run.metrics[key]));
  const pickCold = (key) => medianOf(
    ok.filter((run) => run.cold).map((run) => run.cold.metrics[key])
  );
  const spread = (key) => {
    const values = ok
      .map((run) => run.metrics[key])
      .filter((value) => typeof value === 'number' && Number.isFinite(value));
    if (values.length < 2) return 0;
    const middle = median(values);
    return middle === 0 ? 0 : (Math.max(...values) - Math.min(...values)) / middle;
  };
  const medians = { runs: ok.length };
  for (const key of PAN_MEDIAN_KEYS) medians[key] = pick(key);
  for (const key of PAN_COLD_KEYS) medians[`cold_${key}`] = pickCold(key);
  medians.spreadP50 = spread('frameP50');
  medians.frameP50Runs = ok.map((run) => round2(run.metrics.frameP50));
  medians.frameP95Runs = ok.map((run) => round2(run.metrics.frameP95));
  medians.firstFrameMsRuns = ok.map((run) => round2(run.metrics.firstFrameMs));
  medians.coldFirstFrameMsRuns = ok.map((run) => round2(run.cold?.metrics.firstFrameMs));
  medians.settleLongestMsRuns = ok.map((run) => round2(run.metrics.settleLongestMs));
  medians.coldSettleLongestMsRuns = ok.map((run) => round2(run.cold?.metrics.settleLongestMs));
  medians.raw = ok.map((run) => ({ run: run.run, hot: run.metrics, cold: run.cold?.metrics ?? null }));
  return medians;
}

function round2(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function formatPanValue(value, digits = 2) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
}

function printPanTable(summary) {
  const config = summary.config;
  console.log(`scenario=pan fixture=${config.fixture} select=${config.panSelect} start=${config.panStart} ` +
    `probe=${config.probe || 'none'} engine=${config.engine} gpu=${config.gpu} ` +
    `dpr=${config.deviceScaleFactor} throttle=${config.throttle}x floor=${config.floor}`);
  console.log('run | input-frame total p50/p95 | main p50/p95 | raster p50/p95 | compositor p50/p95 | ' +
    'first | dropped | >8.3ms | frames | settle longest | grid settle | s/remv');
  for (const run of summary.runs) {
    if (!run.ok || !run.metrics) {
      console.log(`${run.run} | failed: ${run.error}`);
      continue;
    }
    const m = run.metrics;
    console.log(`${run.run} | ${formatPanValue(m.frameP50)}/${formatPanValue(m.frameP95)} | ` +
      `${formatPanValue(m.mainP50)}/${formatPanValue(m.mainP95)} | ` +
      `${formatPanValue(m.rasterP50)}/${formatPanValue(m.rasterP95)} | ` +
      `${formatPanValue(m.compositorP50)}/${formatPanValue(m.compositorP95)} | ` +
      `${formatPanValue(m.firstFrameMs)} | ${formatPanValue(m.droppedFrames, 0)} | ` +
      `${formatPanValue((m.over8ms3Share ?? 0) * 100, 1)}% | ${formatPanValue(m.frameCount, 0)} | ` +
      `${formatPanValue(m.settleLongestMs, 1)} | ${formatPanValue(m.settleGridFunctionMs, 1)} | ` +
      `${formatPanValue(m.releasedNodesAtTurn, 0)}/${formatPanValue(m.outsideOverscanAtTurn, 0)}, ` +
      `src -${formatPanValue(m.srcRemovals, 0)}/+${formatPanValue(m.srcRestores, 0)}`);
  }
  const medians = summary.medians;
  console.log(`median | ${formatPanValue(medians.frameP50)}/${formatPanValue(medians.frameP95)} | ` +
    `${formatPanValue(medians.mainP50)}/${formatPanValue(medians.mainP95)} | ` +
    `${formatPanValue(medians.rasterP50)}/${formatPanValue(medians.rasterP95)} | ` +
    `${formatPanValue(medians.compositorP50)}/${formatPanValue(medians.compositorP95)} | ` +
    `${formatPanValue(medians.firstFrameMs)} | ${formatPanValue(medians.droppedFrames, 0)} | ` +
    `${formatPanValue((medians.over8ms3Share ?? 0) * 100, 1)}% | ${formatPanValue(medians.frameCount, 0)} | ` +
    `${formatPanValue(medians.settleLongestMs, 1)} | ${formatPanValue(medians.settleGridFunctionMs, 1)} | ` +
    `${formatPanValue(medians.releasedNodesAtTurn, 0)}/${formatPanValue(medians.outsideOverscanAtTurn, 0)}, ` +
    `src -${formatPanValue(medians.srcRemovals, 0)}/+${formatPanValue(medians.srcRestores, 0)}`);
  console.log(`runs p50: ${medians.frameP50Runs.join(' / ')}, p95: ${medians.frameP95Runs.join(' / ')}, ` +
    `spread ${(medians.spreadP50 * 100).toFixed(1)}%`);
  console.log(`cold start (first pan after load): first ${formatPanValue(medians.cold_firstFrameMs)}ms ` +
    `(runs ${medians.coldFirstFrameMsRuns.join(' / ')}), settle longest ` +
    `${formatPanValue(medians.cold_settleLongestMs, 1)}ms (runs ${medians.coldSettleLongestMsRuns.join(' / ')})`);

  const first = summary.runs.find((run) => run.ok && run.metrics);
  if (!first) return;
  const categories = first.hot?.categoryMsPerFrame;
  if (categories) {
    console.log(`main-thread per frame (run ${first.run}): ` +
      Object.entries(categories)
        .map(([key, value]) => `${key}=${value.toFixed(2)}`)
        .join(' '));
  }
  if (first.panAlignment) {
    const alignment = first.panAlignment;
    console.log(`P9 grid/viewport: samples=${alignment.sampledFrames} gridPresent=${alignment.gridPresent} ` +
      `viewportMoves=${alignment.viewportMoves} gridMoves=${alignment.gridMoves} ` +
      `staleGridFrames=${alignment.staleGridFrames} mismatchFrames=${alignment.mismatchFrames} ` +
      `maxMismatch=${alignment.maxMismatchPx.toFixed(2)}px pattern=${alignment.gridPattern.toFixed(1)}px`);
  }
  if (first.layerProbe) {
    const layers = first.layerProbe;
    console.log(`layers before/during/after ${layers.layersBefore}/${layers.layersDuring}/${layers.layersAfter}, ` +
      `viewport layer before/during/after ${layers.viewportLayer.before}/${layers.viewportLayer.during}/` +
      `${layers.viewportLayer.after}, persistent layer memory ` +
      `${layers.persistentLayerMemoryMB.toFixed(1)}MB, grid paint delta ` +
      `${layers.gridLayer?.paintDeltaDuringPan ?? 'n/a'}/${layers.gridLayer?.paintDeltaAfterRelease ?? 'n/a'}`);
    for (const layer of layers.topPaintDeltas.slice(0, 5)) {
      console.log(`  layer ${layer.id} ${layer.owner} ${layer.size} paint+${layer.paintDeltaDuringPan} ` +
        `(after release +${layer.paintDeltaAfterRelease})` +
        `${layer.appearedDuringPan ? ' [appeared during pan]' : ''}` +
        `${layer.memoryMB > 0 ? ` ${layer.memoryMB.toFixed(1)}MB` : ''}`);
    }
  }
  console.log(`per frame: renders ${formatPanValue(medians.rendersPerFrame, 1)}, ` +
    `store updates ${formatPanValue(medians.storeUpdatesPerFrame, 2)}, ` +
    `grid writes ${formatPanValue(medians.gridPerFrame, 2)}, ` +
    `toolbar style writes ${formatPanValue(medians.toolbarWritesPerFrame, 2)}, ` +
    `will-change toggles ${formatPanValue(medians.willChangeToggles, 0)} ` +
    `(frames with class ${formatPanValue(medians.movingClassFrames, 0)}), ` +
    `grid writes after release ${formatPanValue(medians.settleGridWrites, 1)}, ` +
    `onMoveStart ${formatPanValue(medians.moveStarts, 0)} / onMoveEnd ${formatPanValue(medians.moveEnds, 0)}`);
  const hot = first.hot;
  if (hot?.settle?.length) {
    for (const task of hot.settle.slice(0, 3)) {
      console.log(`settle task ${task.ms.toFixed(1)}ms @+${task.startMs.toFixed(0)}ms ${task.name}: ` +
        task.children.map((child) => `${child.name}=${child.ms.toFixed(2)}`).join(' '));
      if (task.functions.length > 0) {
        console.log(`  functions: ${task.functions.map((fn) => `${fn.name}=${fn.ms.toFixed(2)}ms`).join(' ')}`);
      }
    }
  }
  if (first.cold?.metrics) {
    console.log(`cold pan: first frame ${formatPanValue(first.cold.metrics.firstFrameMs)}ms, ` +
      `input p50 ${formatPanValue(first.cold.metrics.frameP50)}ms, ` +
      `settle longest ${formatPanValue(first.cold.metrics.settleLongestMs, 1)}ms`);
  }
  if (first.webkit) {
    console.log(`webkit: panFrames=${first.webkit.panFrames} interval p50/p95 ` +
      `${first.webkit.intervalP50.toFixed(2)}/${first.webkit.intervalP95.toFixed(2)} ` +
      `dropped=${first.webkit.droppedFrames} >8.3ms=${(first.webkit.over8ms3Share * 100).toFixed(1)}% ` +
      `longtask=${first.webkit.supportsLongTask ? first.webkit.longestTaskMs.toFixed(1) + 'ms' : 'unsupported'} ` +
      `out/back p50 ${(first.webkit.outLeg?.intervalP50 ?? 0).toFixed(2)}/` +
      `${(first.webkit.backLeg?.intervalP50 ?? 0).toFixed(2)}`);
  }
  if (first.renderWindow) {
    for (const component of first.renderWindow.components.slice(0, 8)) {
      console.log(`  ${component.count} ${component.perFrame.toFixed(2)}/frame ${component.key}`);
    }
  }
  console.log(`at pan start: ${first.imageStateAtPanStart?.withSrc ?? 'n/a'}/${first.imageStateAtPanStart?.images ?? 'n/a'} ` +
    `imgs with src, ${first.imageStateAtPanStart?.highTierNodes ?? 'n/a'}/${first.imageStateAtPanStart?.assignedTiers ?? 'n/a'} ` +
    `high-tier nodes (${first.imageStateAtPanStart?.highTierNodeIds?.join(',') || 'none'}), toolbar ` +
    `${first.toolbarNodeIds?.join(',') ?? 'none'}`);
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
    args.scenario === 'pan' && args.panSelect !== 'result-1' ? `select-${args.panSelect}` : '',
    args.scenario === 'pan' && args.panOriginals ? 'originals' : '',
    args.scenario === 'pan' && args.panStart !== 'blank' ? `start-${args.panStart}` : '',
    args.scenario === 'pan' && args.panZoom !== null ? `zoom-${args.panZoom}` : '',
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
    (args.scenario === 'zoom' || args.grid || (args.scenario === 'pan' && !args.floor) ? '&grid=1' : '') +
    (args.profileReact ? '&profiler=1' : '');

  const runs = [];
  try {
    const scenarioRunner = args.scenario === 'zoom'
      ? runZoomOnce
      : args.scenario === 'jitter'
        ? runJitterOnce
        : args.scenario === 'pan'
          ? runPanOnce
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

  if (args.scenario === 'pan') {
    const summary = {
      config: {
        fixture: args.fixture,
        scenario: 'pan',
        panSelect: args.panSelect,
        panStart: args.panStart,
        panDir: args.panDir,
        panZoom: args.panZoom,
        panOriginals: args.panOriginals,
        panSettleMs: args.panSettleMs,
        floor: args.floor,
        throttle: args.throttle,
        steps: args.steps,
        stepPx: args.stepPx,
        probe: args.probe,
        css: args.css,
        engine: args.engine,
        gpu: args.gpu,
        gpuRenderer,
        display: displayMode,
        deviceScaleFactor: 2,
      },
      runs,
      medians: summarizePanRuns(runs),
      createdAt: new Date().toISOString(),
    };
    await writeFile(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    printPanTable(summary);
    console.log(`\noutput: ${path.relative(repoRoot, runDir)}/summary.json`);
    if (summary.medians.spreadP50 > 0.15) {
      console.log(`warning: p50 spread across runs is ${(summary.medians.spreadP50 * 100).toFixed(1)}% (> 15%)`);
    }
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
