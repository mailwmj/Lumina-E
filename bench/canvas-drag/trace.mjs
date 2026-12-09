// Trace analysis for the canvas drag bench.
// Parses a Chromium trace (CDP Tracing) and attributes main-thread time to
// frames, categories (script/style/layout/paint/composite/other) and JS
// functions (React component render functions show up as FunctionCall events).
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const CATEGORY_BY_NAME = new Map(Object.entries({
  FunctionCall: 'script',
  EvaluateScript: 'script',
  CompileScript: 'script',
  'v8.compile': 'script',
  V8ScriptCompilation: 'script',
  'V8.ScriptCompile': 'script',
  UpdateLayoutTree: 'style',
  RecalculateStyles: 'style',
  'Document::recalcStyle': 'style',
  'Document::updateStyle': 'style',
  'Blink.Style.UpdateTime': 'style',
  Layout: 'layout',
  'Layout::Layout': 'layout',
  ComputeIntersections: 'layout',
  Paint: 'paint',
  PrePaint: 'paint',
  Layerize: 'paint',
  UpdateLayer: 'paint',
  PaintImage: 'paint',
  Commit: 'composite',
  CompositeLayers: 'composite',
  UpdateLayerTree: 'composite',
  ActivateLayerTree: 'composite',
  'PaintArtifactCompositor::Update': 'composite',
  'Blink.CompositingCommit.UpdateTime': 'composite',
  'LocalFrameView::pushPaintArtifactToCompositor': 'composite',
  'LayerTreeHost::WaitForCommitCompletion': 'composite',
  EventDispatch: 'input',
  'EventHandler::handleMouseMoveEvent': 'input',
  'EventHandler::handleMouseDownEvent': 'input',
  'EventHandler::handleMouseUpEvent': 'input',
  'EventHandler::handlePointerMoveEvent': 'input',
  'HitTest': 'input',
  'LayoutView::HitTest': 'input',
  'InputLatency::mousedown': 'input',
  'InputLatency::mousemove': 'input',
  'InputLatency::pointermove': 'input',
  TimerFire: 'other',
  FireAnimationFrame: 'other',
  FireIdleCallback: 'other',
  RunTask: 'other',
  RunMicrotasks: 'other',
  'ThreadControllerImpl::RunTask': 'other',
  MajorGC: 'other',
  MinorGC: 'other',
  'BlinkGC.AtomicPhase': 'other',
  DecodeImage: 'paint',
  ImageDecodeTask: 'paint',
  RasterTask: 'paint',
  GPUTask: 'paint',
}));

const FRAME_MARKER_NAMES = ['BeginMainFrame', 'Commit', 'BeginFrame', 'DrawFrame', 'AnimationFrame'];

// Non-main-thread work: raster (image decode, tile raster) and compositor/viz.
const OFF_MAIN_GROUPS = {
  raster: new Set([
    'RasterTask', 'ImageDecodeTask', 'DecodeImage', 'GPUTask',
    'RasterizerTaskImpl::RunOnWorkerThread', 'SkiaImageFilter', 'ImageDecode',
  ]),
  compositor: new Set([
    'Commit', 'CompositeLayers', 'UpdateLayerTree', 'ActivateLayerTree',
    'BeginFrame', 'DrawFrame', 'PipelineReporter', 'Graphics.Pipeline',
  ]),
};

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function quantile(values, q) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/** Turn B/E pair events into complete spans; keeps X spans as-is. */
export function buildSpans(events) {
  const spans = [];
  const stacks = new Map();
  for (const event of events) {
    if (!event || typeof event.ts !== 'number') continue;
    const key = `${event.pid}:${event.tid}`;
    if (event.ph === 'X' && typeof event.dur === 'number') {
      spans.push({
        name: event.name,
        cat: event.cat,
        ts: event.ts,
        dur: event.dur,
        pid: event.pid,
        tid: event.tid,
        args: event.args,
      });
      continue;
    }
    if (event.ph === 'I' || event.ph === 'R' || event.ph === 'n') {
      spans.push({
        name: event.name,
        cat: event.cat,
        ts: event.ts,
        dur: 0,
        pid: event.pid,
        tid: event.tid,
        args: event.args,
      });
      continue;
    }
    if (event.ph === 'B') {
      const stack = stacks.get(key) ?? [];
      stack.push(event);
      stacks.set(key, stack);
      continue;
    }
    if (event.ph === 'E') {
      const stack = stacks.get(key);
      if (!stack || stack.length === 0) continue;
      const begin = stack.pop();
      const dur = event.ts - begin.ts;
      if (dur < 0) continue;
      spans.push({
        name: begin.name,
        cat: begin.cat,
        ts: begin.ts,
        dur,
        pid: begin.pid,
        tid: begin.tid,
        args: begin.args,
      });
    }
  }
  return spans;
}

function pickMainThread(spans) {
  const counts = new Map();
  for (const span of spans) {
    if (span.name !== 'FunctionCall') continue;
    const key = `${span.pid}:${span.tid}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best = null;
  for (const [key, count] of counts) {
    if (!best || count > best.count) {
      const [pid, tid] = key.split(':').map(Number);
      best = { key, count, pid, tid };
    }
  }
  return best;
}

function pickFrameMarkers(spans, windowStart, windowEnd) {
  const groups = new Map();
  for (const span of spans) {
    if (!FRAME_MARKER_NAMES.includes(span.name)) continue;
    const key = `${span.pid}:${span.tid}:${span.name}`;
    const group = groups.get(key) ?? [];
    group.push(span.ts);
    groups.set(key, group);
  }
  const candidates = [];
  for (const [key, timestamps] of groups) {
    timestamps.sort((a, b) => a - b);
    const inside = timestamps.filter((ts) => ts >= windowStart && ts <= windowEnd);
    if (inside.length < 8) continue;
    const deltas = inside.slice(1).map((ts, index) => (ts - inside[index]) / 1000);
    const mid = median(deltas);
    if (mid < 3 || mid > 70) continue;
    candidates.push({ key, name: key.split(':')[2], timestamps: inside, medianDelta: mid });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.timestamps.length - a.timestamps.length);
  return candidates[0];
}

function buildFrameBuckets(frameTimestamps, windowStart, windowEnd) {
  // Frames overlapping the measurement window; the last one is the closing boundary.
  const starts = frameTimestamps.filter((ts) => ts >= windowStart && ts <= windowEnd);
  if (starts.length < 2) return [];
  const frames = [];
  for (let index = 0; index < starts.length - 1; index += 1) {
    frames.push({
      index,
      start: starts[index],
      end: starts[index + 1],
      intervalMs: (starts[index + 1] - starts[index]) / 1000,
    });
  }
  return frames;
}

function frameIndexFor(frames, ts) {
  let low = 0;
  let high = frames.length - 1;
  let result = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (frames[middle].start <= ts) {
      result = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return result;
}

function functionKey(span) {
  const data = span.args?.data ?? {};
  if (span.name === 'FunctionCall') {
    const name = data.functionName || '(anonymous)';
    const url = data.url ? String(data.url).replace(/^.*\//, '') : '';
    const line = typeof data.lineNumber === 'number' ? data.lineNumber + 1 : '';
    return `${name}${url ? ` @ ${url}:${line}` : ''}`;
  }
  if (span.name === 'EvaluateScript') {
    const url = data.url || span.args?.data?.url || '';
    return `EvaluateScript ${String(url).replace(/^.*\//, '')}`;
  }
  return span.name;
}

export function analyzeTrace(rawEvents, options = {}) {
  const windowStartName = options.windowStartName ?? 'bench-drag-start';
  const windowEndName = options.windowEndName ?? 'bench-drag-end';

  const spans = buildSpans(rawEvents);
  const main = pickMainThread(spans);
  if (!main) throw new Error('trace has no renderer main thread (no FunctionCall events)');

  const marks = spans.filter((span) => span.name === windowStartName || span.name === windowEndName);
  const start = marks.filter((span) => span.name === windowStartName).sort((a, b) => a.ts - b.ts)[0];
  const end = marks.filter((span) => span.name === windowEndName).sort((a, b) => b.ts - a.ts)[0];
  if (!start || !end) throw new Error('trace is missing bench drag marks');
  const windowStart = start.ts;
  const windowEnd = end.ts + (end.dur ?? 0);
  const windowMs = (windowEnd - windowStart) / 1000;

  const marker = pickFrameMarkers(spans, windowStart, windowEnd);
  const frames = marker ? buildFrameBuckets(marker.timestamps, windowStart, windowEnd) : [];
  const inputEventNames = new Set(['pointermove', 'mousemove', 'pointerrawupdate', 'pointerdown', 'mousedown']);
  const frameCategories = frames.map(() => ({
    script: 0, style: 0, layout: 0, paint: 0, composite: 0, input: 0, other: 0,
  }));

  const mainSpans = spans
    .filter((span) => span.pid === main.pid && span.tid === main.tid && span.dur > 0)
    .map((span) => {
      const clippedStart = Math.max(span.ts, windowStart);
      const clippedEnd = Math.min(span.ts + span.dur, windowEnd);
      if (clippedEnd <= clippedStart) return null;
      return {
        ...span,
        ts: clippedStart,
        dur: clippedEnd - clippedStart,
        category: CATEGORY_BY_NAME.get(span.name) ?? 'other',
      };
    })
    .filter(Boolean);

  // Sweep: the innermost active span owns each slice of main-thread time, which
  // keeps nested work (layout inside a task) from being double counted.
  const events = [];
  for (const span of mainSpans) {
    events.push({ t: span.ts, kind: 'start', span });
    events.push({ t: span.ts + span.dur, kind: 'end', span });
  }
  events.sort((a, b) => a.t - b.t || (a.kind === 'end' ? -1 : 1));

  const categoryMs = {
    script: 0, style: 0, layout: 0, paint: 0, composite: 0, input: 0, other: 0,
  };
  const inputFrames = new Set();
  const spanSelf = new Map();
  const nameSelf = new Map();
  const functionSelf = new Map();
  const functionInclusive = new Map();
  const functionFrames = new Map();
  const active = [];

  // Inclusive time per JS function, clipped to the window.
  for (const span of mainSpans) {
    if (span.name !== 'FunctionCall' && span.name !== 'EvaluateScript') continue;
    const key = functionKey(span);
    const ms = span.dur / 1000;
    functionInclusive.set(key, (functionInclusive.get(key) ?? 0) + ms);
  }

  // A frame counts as a drag (input) frame when it dispatched a pointer event;
  // frames between two dispatches only animate, and would dilute the percentiles.
  for (const span of mainSpans) {
    if (span.name !== 'EventDispatch') continue;
    const type = span.args?.data?.type;
    if (!inputEventNames.has(type)) continue;
    const frameIndex = frames.length > 0 ? frameIndexFor(frames, span.ts) : -1;
    if (frameIndex >= 0) inputFrames.add(frameIndex);
  }

  let cursor = events.length > 0 ? events[0].t : 0;
  for (const event of events) {
    if (event.t > cursor && active.length > 0) {
      const top = active[active.length - 1];
      const dtMs = (event.t - cursor) / 1000;
      categoryMs[top.category] += dtMs;
      spanSelf.set(top, (spanSelf.get(top) ?? 0) + dtMs);
      if (top.category === 'other') {
        nameSelf.set(top.name, (nameSelf.get(top.name) ?? 0) + dtMs);
      }
      const frameIndex = frames.length > 0 ? frameIndexFor(frames, cursor) : -1;
      if (frameIndex >= 0 && frameIndex < frameCategories.length) {
        frameCategories[frameIndex][top.category] += dtMs;
      }
    }
    cursor = Math.max(cursor, event.t);
    if (event.kind === 'start') {
      active.push(event.span);
    } else {
      const index = active.lastIndexOf(event.span);
      if (index >= 0) active.splice(index, 1);
    }
  }

  for (const [span, selfMs] of spanSelf) {
    if (span.name !== 'FunctionCall' && span.name !== 'EvaluateScript') continue;
    const key = functionKey(span);
    functionSelf.set(key, (functionSelf.get(key) ?? 0) + selfMs);
  }

  // Count how many frames each function appeared in (render frequency signal).
  if (frames.length > 0) {
    const seen = new Map();
    for (const span of mainSpans) {
      if (span.name !== 'FunctionCall') continue;
      const key = functionKey(span);
      const frameIndex = frameIndexFor(frames, span.ts);
      const set = seen.get(key) ?? new Set();
      if (frameIndex >= 0) set.add(frameIndex);
      seen.set(key, set);
    }
    for (const [key, set] of seen) functionFrames.set(key, set.size);
  }

  const frameMsList = frameCategories.map((category) =>
    category.script + category.style + category.layout + category.paint);
  const steadyFrameMsList = frameMsList.slice(1);
  const inputFrameMsList = [...inputFrames].map((index) => frameMsList[index]).filter((value) => value !== undefined);
  const frameTotalList = frameCategories.map((category) =>
    category.script + category.style + category.layout + category.paint
    + category.composite + category.input + category.other);
  const intervalList = frames.map((frame) => frame.intervalMs);

  const frameCount = frames.length || 1;
  const droppedFrames = intervalList.filter((interval) => interval > 20).length;
  const steadyDroppedFrames = intervalList.slice(1).filter((interval) => interval > 20).length;
  const slowFrames = frameMsList.filter((ms) => ms > 16.7).length;

  // Off-main-thread raster/compositor cost, clipped to the drag window.
  const offMainMs = { raster: 0, compositor: 0 };
  for (const span of spans) {
    if (span.pid === main.pid && span.tid === main.tid) continue;
    const start = Math.max(span.ts, windowStart);
    const end = Math.min(span.ts + span.dur, windowEnd);
    if (end <= start) continue;
    if (OFF_MAIN_GROUPS.raster.has(span.name)) offMainMs.raster += (end - start) / 1000;
    else if (OFF_MAIN_GROUPS.compositor.has(span.name)) offMainMs.compositor += (end - start) / 1000;
  }

  const callCounts = new Map();
  for (const span of mainSpans) {
    if (span.name !== 'FunctionCall') continue;
    const key = functionKey(span);
    callCounts.set(key, (callCounts.get(key) ?? 0) + 1);
  }

  const topFunctions = [...functionInclusive.entries()]
    .map(([key, inclusiveMs]) => ({
      key,
      perFrameInclusiveMs: inclusiveMs / frameCount,
      perFrameSelfMs: (functionSelf.get(key) ?? 0) / frameCount,
      totalMs: inclusiveMs,
      framesPresent: functionFrames.get(key) ?? 0,
      frameCoverage: (functionFrames.get(key) ?? 0) / frameCount,
      calls: callCounts.get(key) ?? 0,
      callsPerFrame: (callCounts.get(key) ?? 0) / frameCount,
    }))
    .sort((a, b) => b.perFrameInclusiveMs - a.perFrameInclusiveMs)
    .slice(0, options.topCount ?? 15);

  const totalCategoryMs = Object.values(categoryMs).reduce((sum, value) => sum + value, 0);
  const categoryShare = Object.fromEntries(
    Object.entries(categoryMs).map(([key, value]) => [
      key,
      totalCategoryMs > 0 ? (value / totalCategoryMs) * 100 : 0,
    ])
  );

  return {
    windowMs,
    frameCount: frames.length,
    frameMarker: marker ? { key: marker.key, name: marker.name, medianDeltaMs: marker.medianDelta } : null,
    frameMs: {
      p50: quantile(frameMsList, 0.5),
      p95: quantile(frameMsList, 0.95),
      median: median(frameMsList),
      mean: frameMsList.length > 0
        ? frameMsList.reduce((sum, value) => sum + value, 0) / frameMsList.length
        : 0,
    },
    firstFrameMs: frameMsList[0] ?? 0,
    inputFrameMs: {
      count: inputFrameMsList.length,
      p50: quantile(inputFrameMsList, 0.5),
      p95: quantile(inputFrameMsList, 0.95),
      mean: inputFrameMsList.length > 0
        ? inputFrameMsList.reduce((sum, value) => sum + value, 0) / inputFrameMsList.length
        : 0,
    },
    steadyFrameMs: {
      count: steadyFrameMsList.length,
      p50: quantile(steadyFrameMsList, 0.5),
      p95: quantile(steadyFrameMsList, 0.95),
      mean: steadyFrameMsList.length > 0
        ? steadyFrameMsList.reduce((sum, value) => sum + value, 0) / steadyFrameMsList.length
        : 0,
    },
    frameTotalMs: {
      p50: quantile(frameTotalList, 0.5),
      p95: quantile(frameTotalList, 0.95),
    },
    frameIntervalMs: {
      p50: quantile(intervalList, 0.5),
      p95: quantile(intervalList, 0.95),
    },
    droppedFrames,
    steadyDroppedFrames,
    slowFrames,
    offMainMsPerFrame: {
      raster: offMainMs.raster / frameCount,
      compositor: offMainMs.compositor / frameCount,
    },
    perFrameMs: frameMsList,
    categoryMsPerFrame: Object.fromEntries(
      Object.entries(categoryMs).map(([key, value]) => [key, value / frameCount])
    ),
    categoryShare,
    otherBreakdown: [...nameSelf.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([name, ms]) => ({ name, perFrameMs: ms / frameCount })),
    topFunctions,
    dragMs: windowMs,
  };
}

export async function loadTrace(filePath) {
  const buffer = await readFile(filePath);
  const text = filePath.endsWith('.gz') ? gunzipSync(buffer).toString('utf8') : buffer.toString('utf8');
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : parsed.traceEvents ?? parsed;
}

/**
 * Zoom/interaction-window analysis: the per-frame total counts the main thread
 * *and* off-main raster/compositor work, because zooming is dominated by
 * re-rasterising content rather than by script.
 */
export function analyzeInteractionTrace(rawEvents, options = {}) {
  const windowStartName = options.windowStartName ?? 'bench-zoom-start';
  const windowEndName = options.windowEndName ?? 'bench-zoom-end';

  const spans = buildSpans(rawEvents);
  const main = pickMainThread(spans);
  if (!main) throw new Error('trace has no renderer main thread (no FunctionCall events)');

  const starts = spans.filter((span) => span.name === windowStartName).sort((a, b) => a.ts - b.ts);
  const ends = spans.filter((span) => span.name === windowEndName).sort((a, b) => b.ts - a.ts);
  if (starts.length === 0 || ends.length === 0) throw new Error('trace is missing interaction marks');
  const windowStart = starts[0].ts;
  const windowEnd = ends[0].ts + (ends[0].dur ?? 0);
  const windowMs = (windowEnd - windowStart) / 1000;

  const marker = pickFrameMarkers(spans, windowStart, windowEnd);
  const frames = marker ? buildFrameBuckets(marker.timestamps, windowStart, windowEnd) : [];
  const frameCount = Math.max(1, frames.length);

  const mainSpans = spans
    .filter((span) => span.pid === main.pid && span.tid === main.tid && span.dur > 0)
    .map((span) => {
      const start = Math.max(span.ts, windowStart);
      const end = Math.min(span.ts + span.dur, windowEnd);
      if (end <= start) return null;
      return {
        ...span,
        ts: start,
        dur: end - start,
        category: CATEGORY_BY_NAME.get(span.name) ?? 'other',
      };
    })
    .filter(Boolean);

  // Innermost attribution again, but keep every category as part of the total.
  const events = [];
  for (const span of mainSpans) {
    events.push({ t: span.ts, kind: 'start', span });
    events.push({ t: span.ts + span.dur, kind: 'end', span });
  }
  events.sort((a, b) => a.t - b.t || (a.kind === 'end' ? -1 : 1));

  const categoryMs = {
    script: 0, style: 0, layout: 0, paint: 0, composite: 0, input: 0, other: 0,
  };
  const frameMainMs = new Array(frames.length).fill(0);
  const active = [];
  let cursor = events.length > 0 ? events[0].t : 0;
  for (const event of events) {
    if (event.t > cursor && active.length > 0) {
      const top = active[active.length - 1];
      const dtMs = (event.t - cursor) / 1000;
      categoryMs[top.category] += dtMs;
      const frameIndex = frames.length > 0 ? frameIndexFor(frames, cursor) : -1;
      if (frameIndex >= 0 && frameIndex < frameMainMs.length) frameMainMs[frameIndex] += dtMs;
    }
    cursor = Math.max(cursor, event.t);
    if (event.kind === 'start') active.push(event.span);
    else {
      const index = active.lastIndexOf(event.span);
      if (index >= 0) active.splice(index, 1);
    }
  }

  // Off-main raster/compositor per frame.
  const frameOffMs = new Array(frames.length).fill(0);
  const frameRasterMs = new Array(frames.length).fill(0);
  const frameCompositorMs = new Array(frames.length).fill(0);
  const offMainMs = { raster: 0, compositor: 0 };
  for (const span of spans) {
    if (span.pid === main.pid && span.tid === main.tid) continue;
    const start = Math.max(span.ts, windowStart);
    const end = Math.min(span.ts + span.dur, windowEnd);
    if (end <= start) continue;
    const group = OFF_MAIN_GROUPS.raster.has(span.name)
      ? 'raster'
      : OFF_MAIN_GROUPS.compositor.has(span.name)
        ? 'compositor'
        : null;
    if (!group) continue;
    const ms = (end - start) / 1000;
    offMainMs[group] += ms;
    const frameIndex = frames.length > 0 ? frameIndexFor(frames, start) : -1;
    if (frameIndex >= 0 && frameIndex < frameOffMs.length) {
      frameOffMs[frameIndex] += ms;
      if (group === 'raster') frameRasterMs[frameIndex] += ms;
      else frameCompositorMs[frameIndex] += ms;
    }
  }
  const framePercentiles = (list) => ({
    count: list.length,
    p50: quantile(list, 0.5),
    p95: quantile(list, 0.95),
    mean: list.length > 0 ? list.reduce((sum, value) => sum + value, 0) / list.length : 0,
  });

  // Input frames: frames that dispatched a pointer event. The pan verdict uses
  // these (frames between two dispatches only animate), while the dropped-frame
  // count stays over every frame of the window.
  const inputEventNames = new Set(['pointermove', 'mousemove', 'pointerrawupdate', 'pointerdown', 'mousedown']);
  const inputFrames = new Set();
  for (const span of mainSpans) {
    if (span.name !== 'EventDispatch') continue;
    if (!inputEventNames.has(span.args?.data?.type)) continue;
    const frameIndex = frames.length > 0 ? frameIndexFor(frames, span.ts) : -1;
    if (frameIndex >= 0) inputFrames.add(frameIndex);
  }
  const inputIndexes = [...inputFrames].filter((index) => index < frameMainMs.length).sort((a, b) => a - b);
  const pick = (list) => inputIndexes.map((index) => list[index]);
  const inputTotal = pick(frameMainMs).map((main, index) => main + pick(frameOffMs)[index]);
  const inputTotalMs = framePercentiles(inputTotal);
  const inputMainMs = framePercentiles(pick(frameMainMs));
  const inputRasterMs = framePercentiles(pick(frameRasterMs));
  const inputCompositorMs = framePercentiles(pick(frameCompositorMs));

  const totalPerFrame = frameMainMs.map((mainMs, index) => mainMs + frameOffMs[index]);
  const intervalList = frames.map((frame) => frame.intervalMs);

  return {
    windowMs,
    frameCount: frames.length,
    frameMarker: marker ? { key: marker.key, name: marker.name, medianDeltaMs: marker.medianDelta } : null,
    totalMs: {
      p50: quantile(totalPerFrame, 0.5),
      p95: quantile(totalPerFrame, 0.95),
      mean: totalPerFrame.length > 0
        ? totalPerFrame.reduce((sum, value) => sum + value, 0) / totalPerFrame.length
        : 0,
      max: totalPerFrame.length > 0 ? Math.max(...totalPerFrame) : 0,
    },
    mainMs: {
      p50: quantile(frameMainMs, 0.5),
      p95: quantile(frameMainMs, 0.95),
    },
    offMainMsPerFrame: {
      raster: offMainMs.raster / frameCount,
      compositor: offMainMs.compositor / frameCount,
    },
    offMainFrameMs: {
      raster: framePercentiles(frameRasterMs),
      compositor: framePercentiles(frameCompositorMs),
    },
    firstFrame: {
      main: frameMainMs[0] ?? 0,
      total: totalPerFrame[0] ?? 0,
    },
    // 120Hz budget: share of frames that would miss an 8.3ms frame.
    over8ms3Share: totalPerFrame.length > 0
      ? totalPerFrame.filter((value) => value > 8.3).length / totalPerFrame.length
      : 0,
    inputFrameTotalMs: inputTotalMs,
    inputFrameMainMs: inputMainMs,
    inputFrameRasterMs: inputRasterMs,
    inputFrameCompositorMs: inputCompositorMs,
    categoryMsPerFrame: Object.fromEntries(
      Object.entries(categoryMs).map(([key, value]) => [key, value / frameCount])
    ),
    frameIntervalMs: {
      p50: quantile(intervalList, 0.5),
      p95: quantile(intervalList, 0.95),
    },
    droppedFrames: intervalList.filter((interval) => interval > 20).length,
    totalPerFrame,
  };
}

/**
 * Longest main-thread tasks inside a window, with the spans/functions that
 * account for most of their time. Used for the intermittent-jank scenario.
 */
export function findLongestTasks(rawEvents, options = {}) {
  const windowStartName = options.windowStartName ?? 'bench-drag-start';
  const windowEndName = options.windowEndName ?? 'bench-drag-end';
  const limit = options.limit ?? 5;

  const spans = buildSpans(rawEvents);
  const main = pickMainThread(spans);
  if (!main) throw new Error('trace has no renderer main thread');
  const starts = spans.filter((span) => span.name === windowStartName).sort((a, b) => a.ts - b.ts);
  const ends = spans.filter((span) => span.name === windowEndName).sort((a, b) => b.ts - a.ts);
  if (starts.length === 0 || ends.length === 0) throw new Error('trace is missing window marks');
  const windowStart = starts[0].ts;
  const windowEnd = ends[0].ts;

  const mainSpans = spans
    .filter((span) => span.pid === main.pid && span.tid === main.tid && span.dur > 0)
    .map((span) => ({
      ...span,
      end: span.ts + span.dur,
      category: CATEGORY_BY_NAME.get(span.name) ?? 'other',
    }))
    .filter((span) => span.end > windowStart && span.ts < windowEnd)
    .sort((a, b) => a.ts - b.ts || b.end - a.end);

  // Top-level tasks: spans whose parent is not a main-thread span.
  const roots = [];
  const stack = [];
  for (const span of mainSpans) {
    while (stack.length > 0 && stack[stack.length - 1].end <= span.ts) stack.pop();
    if (stack.length === 0) {
      roots.push(span);
    } else {
      const parent = stack[stack.length - 1];
      (parent.children ??= []).push(span);
    }
    stack.push(span);
  }

  const describe = (root) => {
    const children = [...(root.children ?? [])]
      .sort((a, b) => b.dur - a.dur)
      .slice(0, 6)
      .map((child) => ({ name: child.name, category: child.category, ms: child.dur / 1000 }));
    // Every descendant JS span, not just direct children: the grid settle runs
    // from a setTimeout callback, so the interesting function is nested.
    const functions = [];
    const collect = (spans) => {
      for (const child of spans) {
        if (child.name === 'FunctionCall' || child.name === 'EvaluateScript') {
          const data = child.args?.data ?? {};
          functions.push({
            name: data.functionName || '(anonymous)',
            url: data.url ? String(data.url).replace(/^.*\//, '') : '',
            line: typeof data.lineNumber === 'number' ? data.lineNumber + 1 : 0,
            ms: child.dur / 1000,
          });
        }
        if (child.children) collect(child.children);
      }
    };
    collect(root.children ?? []);
    functions.sort((a, b) => b.ms - a.ms);
    return {
      name: root.name,
      category: root.category,
      startMs: (root.ts - windowStart) / 1000,
      ms: Math.min(root.dur, windowEnd - root.ts) / 1000,
      children,
      functions: functions.slice(0, 8),
    };
  };

  const tasks = roots
    .filter((root) => root.ts < windowEnd && root.ts + root.dur > windowStart)
    .map(describe)
    .sort((a, b) => b.ms - a.ms);

  // GC / decode anywhere in the window (attribution hints for jank).
  const gc = spans
    .filter((span) => /GC|MinorGC|MajorGC/.test(span.name) && span.ts < windowEnd && span.ts + span.dur > windowStart)
    .reduce((sum, span) => sum + Math.min(span.dur, windowEnd - windowStart) / 1000, 0);
  const decode = spans
    .filter((span) => /DecodeImage|ImageDecodeTask|SoftwareImageDecode|DrawImage/.test(span.name)
      && span.ts < windowEnd && span.ts + span.dur > windowStart)
    .reduce((sum, span) => sum + Math.min(span.dur, windowEnd - windowStart) / 1000, 0);

  return {
    windowMs: (windowEnd - windowStart) / 1000,
    longestTaskMs: tasks[0]?.ms ?? 0,
    tasks: tasks.slice(0, limit),
    gcMs: gc,
    decodeMs: decode,
  };
}

/**
 * JS spans in a window whose function name matches `pattern` (a RegExp). Used to
 * attribute the grid settle repaint, whose callback is far below the longest
 * task in the window.
 */
export function findWindowFunctions(rawEvents, options) {
  const pattern = options.pattern;
  const spans = buildSpans(rawEvents);
  const starts = spans.filter((span) => span.name === options.windowStartName).sort((a, b) => a.ts - b.ts);
  const ends = spans.filter((span) => span.name === options.windowEndName).sort((a, b) => b.ts - a.ts);
  if (starts.length === 0 || ends.length === 0) return [];
  const windowStart = starts[0].ts;
  const windowEnd = ends[0].ts;
  return spans
    .filter((span) => span.name === 'FunctionCall' || span.name === 'EvaluateScript')
    .filter((span) => span.ts >= windowStart && span.ts <= windowEnd)
    .map((span) => {
      const data = span.args?.data ?? {};
      return {
        name: data.functionName || '(anonymous)',
        url: data.url ? String(data.url).replace(/^.*\//, '') : '',
        ms: span.dur / 1000,
        startMs: (span.ts - windowStart) / 1000,
      };
    })
    .filter((entry) => pattern.test(entry.name) || pattern.test(entry.url))
    .sort((a, b) => b.ms - a.ms);
}
