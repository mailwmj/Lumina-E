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
    resetSamples: () => {
      inputLatency.length = 0;
      storeUpdates.length = 0;
      storeChangeMs.length = 0;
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
