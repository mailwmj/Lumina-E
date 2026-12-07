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
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { ensureAssets } from './assets.mjs';
import { analyzeTrace } from './trace.mjs';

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
      case '--out': args.out = path.resolve(repoRoot, next()); break;
      case '--headed': args.headless = false; break;
      case '--headless': args.headless = true; break;
      case '--keep-trace': args.keepTrace = true; break;
      case '--profile-react': args.profileReact = true; break;
      case '--no-build': args.rebuild = false; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (args.drag !== 'single' && args.drag !== 'marquee10') {
    throw new Error(`--drag must be single or marquee10 (got ${args.drag})`);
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
    await page.evaluate(() => performance.mark('bench-drag-start'));
    await performDrag(page, { dragNodeId, steps: args.steps, stepPx: args.stepPx });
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
    const movedIds = Object.keys(positionsBefore).filter((id) => {
      const before = positionsBefore[id];
      const after = positionsAfter[id];
      return before && after && (before.x !== after.x || before.y !== after.y);
    });
    if (!movedIds.includes(dragNodeId)) {
      throw new Error(`drag did not move ${dragNodeId}`);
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
    const analysis = analyzeTrace(Array.isArray(events) ? events : events.traceEvents, {
      topCount: 15,
    });

    result.ok = true;
    result.movedNodeCount = movedIds.length;
    result.selectedNodeCount = await page
      .evaluate(() => window.__bench.getSelectedNodeIds().length)
      .catch(() => 0);
    result.analysis = analysis;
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const assetDir = path.join(reportsDir, 'assets');
  await ensureAssets(assetDir, 9, 2048);

  const buildDir = path.join(reportsDir, 'build');
  if (args.rebuild) {
    process.env.BENCH_OUT_DIR = buildDir;
    process.env.BENCH_PROFILE_REACT = args.profileReact ? '1' : '0';
    await buildBench(buildDir);
  }

  const port = await getFreePort();
  const server = await startStaticServer(buildDir, assetDir, port);
  const chromiumPath = resolveChromium();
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
  const browser = await chromium.launch({
    executablePath: chromiumPath,
    headless: args.headless,
    args: launchArgs,
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const label = [
    args.fixture,
    `t${args.throttle}`,
    args.floor ? 'floor' : 'real',
    args.drag,
    args.routing,
    args.css ? `css-${args.css}` : '',
    args.profileReact ? 'profiling' : '',
  ].filter(Boolean).join('-');
  const runDir = path.join(args.out, `${label}-${stamp}`);
  await mkdir(runDir, { recursive: true });

  const url = `http://127.0.0.1:${port}/?fixture=${args.fixture}` +
    `&routing=${encodeURIComponent(args.routing)}` +
    `&floor=${args.floor ? 1 : 0}` +
    (args.css ? `&css=${encodeURIComponent(args.css)}` : '') +
    (args.profileReact ? '&profiler=1' : '');

  const runs = [];
  try {
    // Warm the HTTP/browser image cache once so run 1 is not the only cold load.
    await runOnce({ browser, url, args: { ...args, steps: 8 }, index: 99, runDir })
      .catch((error) => { console.warn('warmup failed:', error.message); });

    for (let index = 0; index < args.runs; index += 1) {
      try {
        const result = await runOnce({ browser, url, args, index, runDir });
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

  const successful = runs.filter((run) => run.ok && run.analysis);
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
    },
    runs,
    medians: {
      frameMsP50: median(successful.map((run) => run.analysis.inputFrameMs.p50)),
      frameMsP95: median(successful.map((run) => run.analysis.inputFrameMs.p95)),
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
  void frameCount;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
