// Shared bench/public bridge between the bench page and the Playwright runner.
// Bench-only module; never imported by src/.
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
  /** Viewport control (implemented by the bench control component). */
  setZoom: (zoom: number, center?: { x: number; y: number }) => void;
  getZoom: () => number;
  getViewport: () => { x: number; y: number; zoom: number };
  setViewport: (viewport: { x: number; y: number; zoom: number }) => void;
  panBy: (dx: number, dy: number) => void;
  resetSamples: () => void;
  errors: string[];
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
    resetSamples: () => {
      inputLatency.length = 0;
      storeUpdates.length = 0;
      storeChangeMs.length = 0;
      decodeMs.length = 0;
      imageSwaps.length = 0;
      gridStyleMutations.length = 0;
      longTasks.length = 0;
      phaseMarks.length = 0;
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
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.attributeName === 'style') {
        // The grid element rewrites its CSS variables on every viewport change.
        if ((record.target as HTMLElement).classList?.contains('canvas-grid-background')) {
          gridStyleMutations.push(performance.now());
        }
        continue;
      }
      if (record.attributeName !== 'src') continue;
      const target = record.target as HTMLImageElement;
      const src = String(target.getAttribute('src') ?? '');
      if (imageSwaps.length < 20_000) {
        imageSwaps.push({ t: performance.now(), src: src.replace(/^.*\//, '') });
      }
    }
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['src', 'style'],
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
