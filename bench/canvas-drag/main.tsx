// Bench entry. Mounts the real `Canvas` (src/features/canvas/Canvas.tsx) inside
// ReactFlowProvider with fixture state preloaded, so a Playwright trace measures
// production drag behaviour. `?floor=1` mounts the minimal controlled ReactFlow
// in ./floor/flow.tsx instead. Bench-only: nothing here is part of the app build.
import { Profiler, useCallback, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';

import '../../src/index.css';
import '../../src/i18n';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import 'react-image-crop/dist/ReactCrop.css';

import i18n from '../../src/i18n';
import { Canvas } from '@/features/canvas/Canvas';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore, type CanvasEdgeRoutingMode } from '@/stores/settingsStore';
import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import { useThemeStore } from '@/stores/themeStore';
import { installBenchApi, type ProfileRecord } from './benchApi';
import { buildFixture, type BenchFixtureId } from './fixtures';
import { FloorFlow } from './floor/flow';
import { BenchFlowControls } from './BenchFlowControls';

const PROJECT_ID = 'bench-canvas';

const params = new URLSearchParams(window.location.search);
const fixtureId = (params.get('fixture') ?? 'F1') as BenchFixtureId;
const routingMode = (params.get('routing') ?? 'spline') as CanvasEdgeRoutingMode;
const floorEnabled = params.get('floor') === '1';
const profilerEnabled = params.get('profiler') === '1';
const cssOverrides = (params.get('css') ?? '').split(',').filter(Boolean);
const probes = new Set((params.get('probe') ?? '').split(',').filter(Boolean));
// snapToGrid is what makes Canvas render CanvasGridBackground (the user's screenshot).
const gridEnabled = params.get('grid') === '1';

const CSS_RULES: Record<string, string> = {
  // H4 probe: stop the infinite dash animation on highlighted edges.
  'no-anim': '.canvas-processing-edge__flow, .canvas-selected-edge__flow { animation: none !important; }',
  'no-anim-all': '* { animation: none !important; transition: none !important; }',
  // H8 probe: remove backdrop blur from every surface.
  'no-blur': '* { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }',
  // H8 probe: force a compositor layer hint on nodes.
  'will-change': '.react-flow__node { will-change: transform; }',
  // Z2 probe: bitmap-scale the whole viewport while zooming.
  'viewport-will-change': '.react-flow__viewport { will-change: transform; }',
  // P1 probes: the pan-time `will-change` rule in src/index.css:432, removed or
  // made permanent. Both are `!important` so they win over the app stylesheet.
  'no-viewport-will-change':
    '.canvas-interacting.canvas-viewport-moving .react-flow__viewport { will-change: auto !important; }',
  'viewport-will-change-always': '.react-flow__viewport { will-change: transform !important; }',
  // Attribution probes (they change appearance on purpose, never a fix): keep the
  // layout, drop the pixels. `no-images` hides node <img>s, `no-edges` the edge layer.
  'no-images': '.react-flow__node img { visibility: hidden !important; }',
  'no-edges': '.react-flow__edges { display: none !important; }',
  // Attribution probe: keep the selected node's 1px ring, drop its 18px glow.
  'no-selected-shadow': '.react-flow__node.selected { --node-selected-shadow: 0 0 0 1px rgb(var(--accent-rgb) / 0.4) !important; }',
};

function applyCssOverrides(): void {
  // `--probe` shares the probe namespace with the build-time probes; the ones
  // that are pure CSS rules are applied here as well so one flag list drives all.
  const names = [...cssOverrides, ...probes].filter((name) => CSS_RULES[name]);
  const rules = names.map((name) => CSS_RULES[name]);
  if (rules.length === 0) return;
  const style = document.createElement('style');
  style.textContent = rules.join('\n');
  document.head.appendChild(style);
}

const fixture = buildFixture(fixtureId, { without3d: probes.has('no-3d') });

/**
 * Z4 probe: never request the 2048px originals, so zoom start/end cannot swap
 * image sources or decode during a following drag.
 */
/**
 * Probe `originals`: pretend every image node is focused, so the canvas shows the
 * 2048px originals instead of the 512px previews (a real project that is zoomed
 * in keeps originals on screen).
 */
function forceOriginalImages(): void {
  const store = useCanvasImageQualityStore;
  store.setState({
    setRequestedOriginalNodes: () => {
      const ids = useCanvasStore
        .getState()
        .nodes.filter((node) => typeof node.data?.imageUrl === 'string')
        .map((node) => node.id);
      store.setState({ requestedOriginalNodeIds: ids });
    },
  });
}

function disableOriginalImageRequests(): void {
  useCanvasImageQualityStore.setState({
    setRequestedOriginalNodes: () => undefined,
    retainVisibleOriginalNodes: () => undefined,
    clearRetainedOriginalNodes: () => undefined,
    retainOriginalNode: () => undefined,
    setFocusedNodeId: () => undefined,
    setOriginalImageMode: () => undefined,
  });
}

/** Wraps the store's node-change action so the harness can time H6 directly. */
function instrumentStoreChanges(): void {
  const original = useCanvasStore.getState().onNodesChange;
  useCanvasStore.setState({
    onNodesChange: (changes) => {
      const startedAt = performance.now();
      original(changes);
      const elapsed = performance.now() - startedAt;
      const api = window.__bench;
      if (api) api.storeChangeMs.push(Math.round(elapsed * 1000) / 1000);
    },
  });
}

function seedStores(): void {
  useSettingsStore.setState({
    canvasEdgeRoutingMode: routingMode,
    snapToGridEnabled: gridEnabled,
    useUploadFilenameAsNodeTitle: false,
  });
  useThemeStore.getState().setTheme('dark');

  const now = Date.now();
  useProjectStore.setState({
    isHydrated: true,
    isOpeningProject: false,
    persistError: null,
    currentProjectId: PROJECT_ID,
    currentProject: {
      id: PROJECT_ID,
      name: 'Bench canvas',
      createdAt: now,
      updatedAt: now,
      nodeCount: fixture.nodes.length,
      thumbnailUrl: null,
      nodes: fixture.nodes,
      edges: fixture.edges,
      viewport: fixture.viewport,
      history: { past: [], future: [] },
    },
  });
}

function CanvasBench() {
  const mountedAt = useRef(performance.now());
  const settledRef = useRef(false);
  const profileRef = useRef<ProfileRecord[]>([]);

  useEffect(() => {
    const api = installBenchApi({
      fixture,
      floor: false,
      routing: routingMode,
      getNodes: () => useCanvasStore.getState().nodes,
      getEdges: () => useCanvasStore.getState().edges,
    });
    profileRef.current = api.profile;
    api.getSettings = () => {
      const settings = useSettingsStore.getState();
      return {
        snapToGridEnabled: settings.snapToGridEnabled,
        snapGridSize: settings.snapGridSize,
        canvasEdgeRoutingMode: settings.canvasEdgeRoutingMode,
      };
    };
    // Snapshot updates are what drive canvas re-renders; count them per frame.
    let previousNodes = useCanvasStore.getState().nodes;
    const unsubscribe = useCanvasStore.subscribe((state) => {
      if (state.nodes !== previousNodes) {
        previousNodes = state.nodes;
        api.storeUpdates.push(performance.now());
      }
    });
    let cancelled = false;
    const check = () => {
      if (cancelled) return;
      const { nodes } = useCanvasStore.getState();
      const images = Array.from(document.querySelectorAll('img'));
      const imagesReady = images.every((image) => image.complete);
      const nodesReady = nodes.length === fixture.nodes.length;
      // 900ms covers the image-quality settle timer so mount work stays out of the trace.
      const settled = performance.now() - mountedAt.current > 900;
      if (nodesReady && imagesReady && settled && !settledRef.current) {
        settledRef.current = true;
        api.ready = true;
        return;
      }
      window.setTimeout(check, 60);
    };
    window.setTimeout(check, 120);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const handleProfile = useCallback(
    (id: string, phase: ProfileRecord['phase'], actualDuration: number, baseDuration: number, commitTime: number) => {
      profileRef.current.push({ id, phase, actualDuration, baseDuration, commitTime });
    },
    []
  );

  const canvas = (
    <ReactFlowProvider>
      <div style={{ width: '100vw', height: '100vh', position: 'relative' }}>
        <Canvas />
        <BenchFlowControls />
      </div>
    </ReactFlowProvider>
  );

  if (!profilerEnabled) return canvas;
  return (
    <Profiler
      id="canvas-root"
      onRender={(id, phase, actualDuration, baseDuration, _startTime, commitTime) => {
        handleProfile(id, phase, actualDuration, baseDuration, commitTime);
      }}
    >
      {canvas}
    </Profiler>
  );
}

async function start(): Promise<void> {
  applyCssOverrides();
  if (floorEnabled) {
    const container = document.getElementById('root');
    if (!container) throw new Error('missing #root');
    createRoot(container).render(<FloorFlow fixture={fixture} routing={routingMode} />);
    return;
  }

  if (!i18n.isInitialized) {
    await new Promise<void>((resolve) => {
      i18n.on('initialized', () => resolve());
    });
  }
  await i18n.changeLanguage('zh');
  seedStores();
  if (probes.has('no-image-swap')) disableOriginalImageRequests();
  if (probes.has('originals')) forceOriginalImages();
  instrumentStoreChanges();
  const container = document.getElementById('root');
  if (!container) throw new Error('missing #root');
  createRoot(container).render(<CanvasBench />);
}

void start();
