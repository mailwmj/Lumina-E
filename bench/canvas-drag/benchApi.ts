// Shared bench/public bridge between the bench page and the Playwright runner.
// Bench-only module; never imported by src/.
import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import { resolveCanvasImageLowestDisplayUrl } from '@/features/canvas/application/canvasImageRenderPolicy';
import type { CanvasImageDisplayTiers } from '@/features/canvas/domain/canvasNodes';
import type { BenchFixture, BenchFixtureId } from './fixtures';
import {
  profilerRecords,
  renderRecords,
  resetRenderRecords,
  type ProfilerRecord,
  type RenderRecord,
} from './instrument/records';

export interface ProfileRecord {
  id: string;
  phase: 'mount' | 'update' | 'nested-update';
  actualDuration: number;
  baseDuration: number;
  commitTime: number;
}

export interface BenchNodeSample {
  id: string;
  position: { x: number; y: number };
  selected?: boolean;
}

export interface BenchApi {
  ready: boolean;
  fixture: BenchFixtureId;
  floor: boolean;
  routing: string;
  dragNodeId: string;
  expectedNodeCount: number;
  expectedEdgeCount: number;
  getNodeCount: () => number;
  getEdgeCount: () => number;
  getSelectedNodeIds: () => string[];
  getNodeRect: (nodeId: string) => { x: number; y: number; width: number; height: number } | null;
  getPositions: () => Record<string, { x: number; y: number }>;
  getOrderedNodeIds: () => string[];
  inputLatency: number[];
  /** requestAnimationFrame timestamps, used to bucket records into frames. */
  frames: number[];
  /** Per node/edge component render records (bench-only wrapper around the real components). */
  renders: RenderRecord[];
  /** performance.now of every canvas store snapshot update. */
  storeUpdates: number[];
  /** Wall time of each useCanvasStore.onNodesChange call (ms). */
  storeChangeMs: number[];
  profile: ProfileRecord[];
  /** Per-component subtrees measured with React's profiling build (--profile-react). */
  componentProfile: ProfilerRecord[];
  /** Image decode durations (ms) recorded by patching HTMLImageElement.decode. */
  decodeMs: number[];
  /** <img> src attribute changes with the file name that was loaded. */
  imageSwaps: { t: number; src: string }[];
  /** Style-attribute mutations of the grid background (one per canvas-grid render). */
  gridStyleMutations: number[];
  /** Long tasks reported by PerformanceObserver('longtask'), when supported. */
  longTasks: { t: number; duration: number }[];
  supportsLongTask: boolean;
  /** Page-clock marks for scenarios measured without CDP (WebKit). */
  phaseMarks: { name: string; t: number }[];
  markPhase: (name: string) => void;
  /** Live canvas settings as seen by the bench entry (debugging aid). */
  getSettings: () => Record<string, unknown>;
  /** Switch light/dark theme for visual diff verification. */
  setTheme?: (theme: 'dark' | 'light') => void;
  /** Viewport control (implemented by the bench control component). */
  setZoom: (zoom: number, center?: { x: number; y: number }) => void;
  getZoom: () => number;
  getViewport: () => { x: number; y: number; zoom: number };
  setViewport: (viewport: { x: number; y: number; zoom: number }) => void;
  panBy: (dx: number, dy: number) => void;
  /**
   * P9 sampler: within one rAF tick, read the inline transforms of the node
   * viewport (React-rendered) and the grid layer (store-subscriber written), so
   * a frame where one moved and the other did not is visible as-is.
   */
  panFrames: PanFrameSample[];
  startPanFrames: () => void;
  stopPanFrames: () => void;
  /** Inline `style` writes on `.react-flow__node-toolbar` (it positions itself per frame). */
  toolbarStyleMutations: number[];
  /** Timestamps of `.canvas-viewport-moving` class switches (the will-change layer flip). */
  viewportMovingToggles: number[];
  /** `<img src>` removed / restored by the viewport intersection observer. */
  imageSrcRemovals: number[];
  imageSrcRestores: number[];
  /**
   * `<img>` elements added/removed from the DOM. CanvasNodeImage keys the image by
   * src and drops `src` when it leaves the 320px overscan, which unmounts the
   * element, so these are the "image was released / re-decoded" events.
   */
  imageElementAdds: number[];
  imageElementRemoves: number[];
  getImageQuality: () => {
    isInteractionActive: boolean;
    displayUrlByNodeId: Record<string, string>;
  };
  getImageLowestUrls: () => Record<string, string>;
  /** Canvas onMoveStart / onMoveEnd calls (bench-only wrappers in Canvas.tsx). */
  moveStartTimes: number[];
  moveEndTimes: number[];
  recordMoveStart: () => void;
  recordMoveEnd: () => void;
  resetSamples: () => void;
  errors: string[];
}

export interface PanFrameSample {
  t: number;
  /** Inline transform strings as the frame composited them. */
  viewport: string;
  grid: string;
  /** Parsed translation/scale (CSS px); NaN when the element is missing. */
  viewportX: number;
  viewportY: number;
  viewportScale: number;
  gridX: number;
  gridY: number;
  gridScale: number;
  /** `--canvas-grid-size` (CSS px) read once when the sampler started; 0 = no grid. */
  gridPattern: number;
  /** `.canvas-viewport-moving` present: the CSS will-change layer switch is on. */
  viewportMoving: boolean;
}

const NUMBER = '(-?[0-9.]+)';

/** Parse `translate(x,y) scale(s)`, `translate3d(x,y,z) scale(s)` or `matrix(...)`. */
export function parseTransform(value: string): { x: number; y: number; scale: number } | null {
  if (!value) return null;
  const matrix = value.match(new RegExp(`^matrix\\(${NUMBER}, *${NUMBER}, *${NUMBER}, *${NUMBER}, *${NUMBER}, *${NUMBER}\\)$`));
  if (matrix) {
    return { x: Number(matrix[5]), y: Number(matrix[6]), scale: Number(matrix[1]) };
  }
  const translate = value.match(new RegExp(`^translate(?:3d)?\\(${NUMBER}px, *${NUMBER}px(?:, *${NUMBER}px)?\\)`));
  if (!translate) return null;
  const scaleMatch = value.match(new RegExp(`scale\\(${NUMBER}\\)`));
  return {
    x: Number(translate[1]),
    y: Number(translate[2]),
    scale: scaleMatch ? Number(scaleMatch[1]) : 1,
  };
}

export interface InstallBenchApiArgs {
  fixture: BenchFixture;
  floor: boolean;
  routing: string;
  getNodes: () => BenchNodeSample[];
  getEdges: () => unknown[];
}

export const benchErrors: string[] = [];

window.addEventListener('error', (event) => {
  benchErrors.push(`error: ${event.message}`);
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason as { message?: string } | undefined;
  benchErrors.push(`rejection: ${String(reason?.message ?? event.reason)}`);
});

export function installBenchApi({ fixture, floor, routing, getNodes, getEdges }: InstallBenchApiArgs): BenchApi {
  const inputLatency: number[] = [];
  const frames: number[] = [];
  const storeUpdates: number[] = [];
  const storeChangeMs: number[] = [];
  const decodeMs: number[] = [];
  const imageSwaps: { t: number; src: string }[] = [];
  const gridStyleMutations: number[] = [];
  const longTasks: { t: number; duration: number }[] = [];
  const phaseMarks: { name: string; t: number }[] = [];
  let supportsLongTask = false;
  const profile: ProfileRecord[] = [];
  const panFrames: PanFrameSample[] = [];
  const toolbarStyleMutations: number[] = [];
  const viewportMovingToggles: number[] = [];
  const imageSrcRemovals: number[] = [];
  const imageSrcRestores: number[] = [];
  const imageElementAdds: number[] = [];
  const imageElementRemoves: number[] = [];
  const moveStartTimes: number[] = [];
  const moveEndTimes: number[] = [];
  const imageRemoved = new WeakMap<Element, boolean>();
  let panFrameHandle = 0;
  let panGridPattern = 0;

  const readPanFrame = () => {
    const viewportEl = document.querySelector<HTMLElement>('.react-flow__viewport');
    const gridEl = document.querySelector<HTMLElement>('.canvas-grid-background__layer');
    const viewport = viewportEl?.style.transform ?? '';
    const grid = gridEl?.style.transform ?? '';
    const parsedViewport = parseTransform(viewport);
    const parsedGrid = parseTransform(grid);
    panFrames.push({
      t: performance.now(),
      viewport,
      grid,
      viewportX: parsedViewport?.x ?? NaN,
      viewportY: parsedViewport?.y ?? NaN,
      viewportScale: parsedViewport?.scale ?? NaN,
      gridX: parsedGrid?.x ?? NaN,
      gridY: parsedGrid?.y ?? NaN,
      gridScale: parsedGrid?.scale ?? NaN,
      gridPattern: panGridPattern,
      viewportMoving: document.querySelector('.canvas-viewport-moving') !== null,
    });
    if (panFrames.length > 20_000) panFrames.splice(0, 10_000);
    panFrameHandle = requestAnimationFrame(readPanFrame);
  };
  const api: BenchApi = {
    ready: false,
    fixture: fixture.id,
    floor,
    routing,
    dragNodeId: fixture.dragNodeId,
    expectedNodeCount: fixture.nodes.length,
    expectedEdgeCount: fixture.edges.length,
    getNodeCount: () => getNodes().length,
    getEdgeCount: () => getEdges().length,
    getSelectedNodeIds: () => getNodes().filter((node) => node.selected).map((node) => node.id),
    getNodeRect: (nodeId: string) => {
      const element = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeId}"]`);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    },
    getPositions: () => Object.fromEntries(
      getNodes().map((node) => [node.id, { ...node.position }])
    ),
    getOrderedNodeIds: () => (
      fixture.marqueeNodeIds.length > 0 ? fixture.marqueeNodeIds : [fixture.dragNodeId]
    ),
    inputLatency,
    frames,
    renders: renderRecords,
    storeUpdates,
    storeChangeMs,
    profile,
    componentProfile: profilerRecords,
    decodeMs,
    imageSwaps,
    gridStyleMutations,
    longTasks,
    supportsLongTask,
    phaseMarks,
    markPhase: (name: string) => {
      phaseMarks.push({ name, t: performance.now() });
      performance.mark(name);
    },
    getSettings: () => ({}),
    setZoom: () => undefined,
    getZoom: () => 1,
    getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    setViewport: () => undefined,
    panBy: () => undefined,
    panFrames,
    toolbarStyleMutations,
    viewportMovingToggles,
    imageSrcRemovals,
    imageSrcRestores,
    imageElementAdds,
    imageElementRemoves,
    getImageQuality: () => {
      const quality = useCanvasImageQualityStore.getState();
      return {
        isInteractionActive: quality.isInteractionActive,
        displayUrlByNodeId: { ...quality.displayUrlByNodeId },
      };
    },
    getImageLowestUrls: () => {
      const result: Record<string, string> = {};
      const liveNodes = getNodes() as Array<BenchNodeSample & { data?: Record<string, unknown> }>;
      const sourceNodes = liveNodes.some((node) => node.data) ? liveNodes : fixture.nodes;
      for (const node of sourceNodes) {
        const data = node.data as {
          imageUrl?: string | null;
          previewImageUrl?: string | null;
          referenceImageUrl?: string | null;
          displayTiers?: CanvasImageDisplayTiers | null;
        } | undefined;
        if (!data) continue;
        const lowest = resolveCanvasImageLowestDisplayUrl(data);
        if (lowest) result[node.id] = lowest;
      }
      return result;
    },
    moveStartTimes,
    moveEndTimes,
    recordMoveStart: () => {
      moveStartTimes.push(performance.now());
    },
    recordMoveEnd: () => {
      moveEndTimes.push(performance.now());
    },
    startPanFrames: () => {
      if (panFrameHandle !== 0) return;
      panFrames.length = 0;
      const gridEl = document.querySelector<HTMLElement>('.canvas-grid-background__layer');
      panGridPattern = gridEl
        ? Number.parseFloat(getComputedStyle(gridEl).getPropertyValue('--canvas-grid-size')) || 0
        : 0;
      panFrameHandle = requestAnimationFrame(readPanFrame);
    },
    stopPanFrames: () => {
      if (panFrameHandle !== 0) cancelAnimationFrame(panFrameHandle);
      panFrameHandle = 0;
    },
    resetSamples: () => {
      inputLatency.length = 0;
      storeUpdates.length = 0;
      storeChangeMs.length = 0;
      decodeMs.length = 0;
      imageSwaps.length = 0;
      gridStyleMutations.length = 0;
      longTasks.length = 0;
      phaseMarks.length = 0;
      panFrames.length = 0;
      toolbarStyleMutations.length = 0;
      viewportMovingToggles.length = 0;
      imageSrcRemovals.length = 0;
      imageSrcRestores.length = 0;
      imageElementAdds.length = 0;
      imageElementRemoves.length = 0;
      moveStartTimes.length = 0;
      moveEndTimes.length = 0;
      performance.clearMarks();
      profile.length = 0;
      resetRenderRecords();
    },
    errors: benchErrors,
  };

  // Pointer -> next animation frame start, i.e. how late the canvas saw the move.
  window.addEventListener('pointermove', (event) => {
    const eventTime = event.timeStamp;
    requestAnimationFrame((frameTime) => {
      inputLatency.push(Math.round((frameTime - eventTime) * 100) / 100);
    });
  }, { passive: true });

  // Image decode timing: the canvas switches between 512px previews and 2048px
  // originals around interactions, and the decode is what stalls frames.
  const originalDecode = HTMLImageElement.prototype.decode;
  HTMLImageElement.prototype.decode = function patchedDecode(this: HTMLImageElement) {
    const startedAt = performance.now();
    const result = originalDecode.call(this);
    void result.finally(() => {
      if (decodeMs.length < 20_000) decodeMs.push(performance.now() - startedAt);
    });
    return result;
  };

  // Source swaps show up as `src` attribute mutations on the node <img>.
  const MOVING_CLASS = 'canvas-viewport-moving';
  const hasMovingClass = (value: string | null) => Boolean(value && value.split(/\s+/).includes(MOVING_CLASS));

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.attributeName === 'class') {
        const target = record.target as Element;
        if (!target.classList?.contains('canvas-interacting')
          && !target.classList?.contains(MOVING_CLASS)) continue;
        if (hasMovingClass(record.oldValue) !== target.classList.contains(MOVING_CLASS)) {
          viewportMovingToggles.push(performance.now());
        }
        continue;
      }
      if (record.attributeName === 'style') {
        const target = record.target as HTMLElement;
        // The grid element rewrites its CSS variables on every viewport change.
        if (target.classList?.contains('canvas-grid-background')
          || target.classList?.contains('canvas-grid-background__layer')) {
          gridStyleMutations.push(performance.now());
        }
        // NodeToolbar positions itself with a transform write per frame (P4).
        if (target.classList?.contains('react-flow__node-toolbar')) {
          toolbarStyleMutations.push(performance.now());
        }
        continue;
      }
      if (record.type === 'childList') {
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          const element = node as HTMLElement;
          if (element.tagName === 'IMG') imageElementAdds.push(performance.now());
          else if (element.querySelector?.('img')) imageElementAdds.push(performance.now());
        }
        for (const node of record.removedNodes) {
          if (node.nodeType !== 1) continue;
          const element = node as HTMLElement;
          if (element.tagName === 'IMG') imageElementRemoves.push(performance.now());
          else if (element.querySelector?.('img')) imageElementRemoves.push(performance.now());
        }
        continue;
      }
      if (record.attributeName !== 'src') continue;
      const target = record.target as HTMLImageElement;
      const src = String(target.getAttribute('src') ?? '');
      if (src === '' || target.getAttribute('src') === null) {
        if (!imageRemoved.get(target)) {
          imageRemoved.set(target, true);
          imageSrcRemovals.push(performance.now());
        }
      } else if (imageRemoved.get(target)) {
        imageRemoved.set(target, false);
        imageSrcRestores.push(performance.now());
      }
      if (imageSwaps.length < 20_000) {
        imageSwaps.push({ t: performance.now(), src: src.replace(/^.*\//, '') });
      }
    }
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ['src', 'style', 'class'],
    childList: true,
    subtree: true,
  });

  if (typeof PerformanceObserver !== 'undefined'
    && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
    supportsLongTask = true;
    const longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTasks.push({ t: entry.startTime, duration: entry.duration });
      }
    });
    try {
      longTaskObserver.observe({ type: 'longtask', buffered: false });
    } catch {
      supportsLongTask = false;
    }
  }

  const tick = (timestamp: number) => {
    frames.push(timestamp);
    if (frames.length > 200_000) frames.splice(0, 100_000);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  window.__bench = api;
  return api;
}

declare global {
  interface Window {
    __bench?: BenchApi;
  }
}
