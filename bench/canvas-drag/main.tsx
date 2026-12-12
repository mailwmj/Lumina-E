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
  // L8b grid probes (bench-only): isolate opacity, opaque compositing, gradient count, size, will-change, and bitmap/SVG tile.
  'grid-no-opacity': '.canvas-grid-background__layer { opacity: 1 !important; }',
  'grid-opaque-bg': '.canvas-grid-background__layer { opacity: 1 !important; background-color: var(--canvas-bg) !important; }',
  'grid-single-gradient': `.canvas-grid-background__layer {
    background-image: radial-gradient(circle, var(--canvas-grid-dot) 0, var(--canvas-grid-dot) var(--canvas-grid-dot-size), transparent calc(var(--canvas-grid-dot-size) + 0.25px)) !important;
    background-size: var(--canvas-grid-size) var(--canvas-grid-size) !important;
    background-position: var(--canvas-grid-x) var(--canvas-grid-y) !important;
  }`,
  'grid-size-100': `.canvas-grid-background__layer {
    width: calc(100% + var(--canvas-grid-size, 72px)) !important;
    height: calc(100% + var(--canvas-grid-size, 72px)) !important;
  }`,
  'grid-no-will-change': '.canvas-grid-background__layer { will-change: auto !important; }',
  'grid-solid-only': '.canvas-grid-background__layer { background-image: none !important; background-color: var(--canvas-bg) !important; opacity: 1 !important; }',
  'grid-no-bg-img': '.canvas-grid-background__layer { background-image: none !important; }',
  // L8b selection probes (bench-only): isolate why --pan-select none drops WebKit p95 from ~135ms to ~36ms.
  'sel-no-z': '.react-flow__node.selected { z-index: 0 !important; } .react-flow__edges svg { z-index: 0 !important; }',
  'sel-no-node-z': '.react-flow__node.selected { z-index: 0 !important; }',
  'sel-no-edge-z': '.react-flow__edges svg { z-index: 0 !important; }',
  'sel-no-edge-flow': '.canvas-selected-edge__flow { display: none !important; }',
  'sel-no-metadata': '.react-flow__node.selected > div > .pointer-events-none.absolute { display: none !important; }',
  'sel-no-style': '.react-flow__node.selected > div { box-shadow: none !important; border-color: var(--ui-border-strong) !important; }',
  'sel-no-toolbar-css': '.react-flow__node-toolbar { display: none !important; }',
  'anim-none-both': '.canvas-processing-edge__flow, .canvas-selected-edge__flow, .node-toolbar-enter { animation: none !important; }',
  'anim-none-interacting': '.canvas-interacting .canvas-processing-edge__flow, .canvas-interacting .canvas-selected-edge__flow, .canvas-interacting .node-toolbar-enter { animation: none !important; }',
  'toolbar-no-anim-no-edge-flow': '.node-toolbar-enter { animation: none !important; } .canvas-selected-edge__flow { display: none !important; }',
  'only-anim-none': '* { animation: none !important; }',
  'only-trans-none': '* { transition: none !important; }',
  'interacting-anim-trans-none': '.canvas-interacting * { animation: none !important; transition: none !important; }',
  'interacting-anim-only': '.canvas-interacting * { animation: none !important; }',
  'interacting-trans-only': '.canvas-interacting * { transition: none !important; }',
  'trans-none-nodes': '.canvas-interacting .react-flow__nodes, .canvas-interacting .react-flow__nodes * { transition: none !important; }',
  'trans-none-toolbar': '.canvas-interacting .react-flow__node-toolbar, .canvas-interacting .react-flow__node-toolbar * { transition: none !important; }',
  'trans-none-handles': '.canvas-interacting .react-flow__handle { transition: none !important; }',
  // L8b edge probes (bench-only)
  'edge-no-dash': '.react-flow__edge-path, .canvas-selected-edge__flow { stroke-dasharray: none !important; }',
  'edge-no-interaction': '.react-flow__edge-interaction { display: none !important; }',
  'edge-no-linecap': '.react-flow__edge-path, .canvas-selected-edge__flow { stroke-linecap: butt !important; }',
  'surface-transparent': '.canvas-surface { background-color: transparent !important; }',
  'toolbar-wc': '.canvas-interacting .react-flow__node-toolbar { will-change: transform !important; }',
  'toolbar-wc-always': '.react-flow__node-toolbar { will-change: transform !important; }',
  'pan-no-pe': '.canvas-interacting.canvas-viewport-moving .react-flow__nodes, .canvas-interacting.canvas-viewport-moving .react-flow__nodes *, .canvas-interacting.canvas-viewport-moving .react-flow__edges, .canvas-interacting.canvas-viewport-moving .react-flow__edges *, .canvas-interacting.canvas-viewport-moving .react-flow__node-toolbar { pointer-events: none !important; }',
  'no-chrome': '.react-flow ~ * { display: none !important; }',
  'renderer-z-auto': '.react-flow__renderer { z-index: auto !important; }',
};

function applyDynamicGridProbes(): void {
  const isBitmap = probes.has('grid-bitmap-tile') || probes.has('grid-bitmap-tile-opaque');
  const isSvg = probes.has('grid-svg-tile');
  if (!isBitmap && !isSvg) return;

  const rootStyle = getComputedStyle(document.documentElement);
  const bg = rootStyle.getPropertyValue('--canvas-bg').trim() || '#030303';
  const dot = rootStyle.getPropertyValue('--canvas-grid-dot').trim() || 'rgba(255, 255, 255, 0.2)';
  const line = rootStyle.getPropertyValue('--canvas-grid-line').trim() || 'rgba(255, 255, 255, 0.043)';
  const opaque = probes.has('grid-bitmap-tile-opaque');

  let url = '';
  if (isBitmap) {
    const dpr = window.devicePixelRatio || 2;
    const cssSize = 44.64;
    const px = Math.max(2, Math.round(cssSize * dpr));
    const canvas = document.createElement('canvas');
    canvas.width = px;
    canvas.height = px;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      if (opaque) {
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, px, px);
      }
      ctx.save();
      ctx.scale(px / cssSize, px / cssSize);
      ctx.globalAlpha = 0.92;
      // Two 45deg/-45deg diagonal lines matching CSS linear-gradient 0.45px half-width
      ctx.strokeStyle = line;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(cssSize, cssSize);
      ctx.moveTo(cssSize, 0);
      ctx.lineTo(0, cssSize);
      ctx.stroke();
      // Center dot matching radial-gradient 1.05px radius
      ctx.fillStyle = dot;
      ctx.beginPath();
      ctx.arc(cssSize / 2, cssSize / 2, 1.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      url = canvas.toDataURL('image/png');
    }
  } else if (isSvg) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="44.64" height="44.64" viewBox="0 0 44.64 44.64">`
      + `<g opacity="0.92">`
      + `<line x1="0" y1="0" x2="44.64" y2="44.64" stroke="${line}" stroke-width="0.9"/>`
      + `<line x1="44.64" y1="0" x2="0" y2="44.64" stroke="${line}" stroke-width="0.9"/>`
      + `<circle cx="22.32" cy="22.32" r="1.15" fill="${dot}"/>`
      + `</g></svg>`;
    url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  if (!url) return;
  const style = document.createElement('style');
  style.textContent = `.canvas-grid-background__layer {
    opacity: 1 !important;
    ${opaque ? `background-color: ${bg} !important;` : ''}
    background-image: url("${url}") !important;
    background-size: var(--canvas-grid-size) var(--canvas-grid-size) !important;
    background-position: var(--canvas-grid-x) var(--canvas-grid-y) !important;
  }`;
  document.head.appendChild(style);
}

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
    setDisplayUrls: () => {
      const displayUrlByNodeId: Record<string, string> = {};
      for (const node of useCanvasStore.getState().nodes) {
        const data = node.data as { imageUrl?: unknown; referenceImageUrl?: unknown };
        const url = typeof data?.referenceImageUrl === 'string' && data.referenceImageUrl
          ? data.referenceImageUrl
          : typeof data?.imageUrl === 'string' && data.imageUrl
            ? data.imageUrl
            : null;
        if (url) displayUrlByNodeId[node.id] = url;
      }
      store.setState({ displayUrlByNodeId });
    },
  });
}

function disableOriginalImageRequests(): void {
  useCanvasImageQualityStore.setState({
    setDisplayUrls: () => undefined,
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
    api.setTheme = (theme) => {
      useThemeStore.getState().setTheme(theme);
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
  if (probes.has('sel-blur')) {
    document.addEventListener('focusin', (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.classList?.contains('react-flow__node')) {
        window.setTimeout(() => target.blur(), 0);
      }
    });
  }
  applyDynamicGridProbes();
  if (probes.has('no-image-swap')) disableOriginalImageRequests();
  if (probes.has('originals')) forceOriginalImages();
  instrumentStoreChanges();
  const container = document.getElementById('root');
  if (!container) throw new Error('missing #root');
  createRoot(container).render(<CanvasBench />);
}

void start();
