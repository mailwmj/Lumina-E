// Separate Vite config for the canvas drag bench. It is never used by the app
// build (`vite.config.ts` stays untouched), and its output lands outside src/.
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(benchDir, '../..');
const stub = (name: string) => path.join(benchDir, 'stubs', name);
// Attribution runs (`--profile-react`) swap in React's profiling build so
// <Profiler onRender> actually fires; it is slower, so it never feeds the
// headline numbers.
const profilingReact = process.env.BENCH_PROFILE_REACT === '1';
// Source-level A/B probes for the zoom attribution (bench build only).
const probes = new Set((process.env.BENCH_PROBES ?? '').split(',').filter(Boolean));
// Probe `no-toolbar` replaces SelectedNodeOverlay's three toolbar imports with
// components that render nothing (aliasing `@xyflow/react` per importer does not
// work: Rollup resolves a bare specifier only once for the whole graph).
const SELECTED_NODE_OVERLAY = path.join(repoRoot, 'src/features/canvas/ui/SelectedNodeOverlay.tsx');
const NO_TOOLBAR_SOURCES = new Set(['./NodeActionToolbar', './MultiSelectionActionToolbar', './GenerationRecordPopover']);

/**
 * Replace Canvas.tsx's './nodes' and './edges' imports with bench-only wrappers
 * that count renders. Every other file keeps importing the real modules.
 */
function instrumentPlugin(): Plugin {
  return {
    name: 'bench-instrument',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer) return null;
      const importerFile = importer.split('?')[0];
      // Probe `no-toolbar` works on SelectedNodeOverlay's own imports, so it runs
      // before the Canvas.tsx-only guard below.
      if (probes.has('no-toolbar') && importerFile === SELECTED_NODE_OVERLAY
        && NO_TOOLBAR_SOURCES.has(source)) {
        return path.join(benchDir, 'overrides/noToolbar.tsx');
      }
      if (importerFile !== path.join(repoRoot, 'src/features/canvas/Canvas.tsx')) {
        return null;
      }
      if (source === './nodes') return path.join(benchDir, 'instrument/nodes.tsx');
      if (source === './edges') return path.join(benchDir, 'instrument/edges.tsx');
      // Chrome around the flow: overlays/toolbars/bridge that Canvas passes props to.
      const overlays = path.join(benchDir, 'instrument/overlays');
      if (source === './ui/SelectedNodeOverlay') return path.join(overlays, 'selectedNodeOverlay.tsx');
      if (source === './ui/MultiSelectionConnector') return path.join(overlays, 'multiSelectionConnector.tsx');
      if (source === './CanvasToolbar') return path.join(overlays, 'canvasToolbar.tsx');
      if (source === '@/features/canvas-agent/hooks/CanvasExternalAgentBridge') {
        return path.join(overlays, 'agentBridge.tsx');
      }
      if (probes.has('no-grid') && source === './ui/CanvasGridBackground') {
        return path.join(benchDir, 'overrides/noGridBackground.tsx');
      }
      if (probes.has('grid-arch') && source === './ui/CanvasGridBackground') {
        return path.join(benchDir, 'overrides/gridProbe.tsx');
      }
      return null;
    },
    transform(code, id) {
      const file = id.split('?')[0];
      if (file === path.join(repoRoot, 'src/features/canvas/Canvas.tsx')) {
        let next = code;
        // Bench instrumentation (always on): count onMoveStart/onMoveEnd so the
        // edge-drag pan (which calls setViewport directly) can be told apart
        // from React Flow's own pan.
        next = next
          .replace(
            'onMoveStart={handleMoveStart}',
            'onMoveStart={() => { window.__bench?.recordMoveStart(); handleMoveStart(); }}'
          )
          .replace(
            'onMoveEnd={handleMoveEnd}',
            'onMoveEnd={(event, viewport) => { window.__bench?.recordMoveEnd(); handleMoveEnd(event, viewport); }}'
          );
        if (probes.has('no-visible-only')) {
          next = next.replace(/\n(\s*)onlyRenderVisibleElements\n/, '\n$1onlyRenderVisibleElements={false}\n');
        }
        if (probes.has('no-elevate-nodes') || probes.has('no-elevate-both')) {
          next = next.replace('elementsSelectable', 'elementsSelectable\n        elevateNodesOnSelect={false}');
        }
        if (probes.has('no-elevate-edges') || probes.has('no-elevate-both')) {
          next = next.replace('elementsSelectable', 'elementsSelectable\n        elevateEdgesOnSelect={false}');
        }
        // P3 probe: pure panning must not drop the requested 2K originals (the
        // Canvas drops them in handleMoveStart).
        if (probes.has('keep-originals-on-pan')) {
          next = next.replace(
            /(setInteractionKind\('moving', true\);\n\s*)setRequestedCanvasImageOriginals\(\[\]\);/,
            '$1'
          );
        }
        return next === code ? null : { code: next, map: null };
      }
      // P6/P5 probe: a pure pan (scale unchanged) needs no grid settle repaint.
      if (probes.has('grid-no-settle-on-pan')
        && file === path.join(repoRoot, 'src/features/canvas/ui/CanvasGridBackground.tsx')) {
        const next = code.replace(
          /(const \[sx, sy, sz\] = store\.getState\(\)\.transform;\n)(\s*)(settleAt\(target, sx, sy, sz\);)/
          ,
          '$1$2if (sz === anchor.zoom) return;\n$2$3'
        );
        return next === code ? null : { code: next, map: null };
      }
      // L8b edge attribution probe: replace cubic bezier with straight segment to measure bezier length/curve cost.
      if (probes.has('edge-straight')
        && file === path.join(repoRoot, 'src/features/canvas/edges/DisconnectableEdge.tsx')) {
        const next = code
          .replace('getBezierPath,', 'getBezierPath, getStraightPath,')
          .replace('getBezierPath({', 'getStraightPath({');
        return next === code ? null : { code: next, map: null };
      }
      return null;
    },
  };
}

export default defineConfig({
  root: benchDir,
  base: './',
  plugins: [react(), instrumentPlugin()],
  resolve: {
    alias: [
      ...(profilingReact
        ? [
          { find: /^react-dom\/client$/, replacement: 'react-dom/profiling' },
          { find: /^react-dom$/, replacement: 'react-dom/profiling' },
        ]
        : []),
      { find: '@tauri-apps/api/core', replacement: stub('tauri-core.ts') },
      { find: '@tauri-apps/api/path', replacement: stub('tauri-path.ts') },
      { find: '@tauri-apps/api/window', replacement: stub('tauri-window.ts') },
      { find: '@tauri-apps/api/event', replacement: stub('tauri-event.ts') },
      { find: '@tauri-apps/plugin-dialog', replacement: stub('plugin-dialog.ts') },
      { find: '@tauri-apps/plugin-opener', replacement: stub('plugin-opener.ts') },
      { find: '@', replacement: path.join(repoRoot, 'src') },
    ],
  },
  css: {
    postcss: repoRoot,
  },
  define: {
    __BENCH_PROFILE__: JSON.stringify(profilingReact),
  },
  build: {
    outDir: process.env.BENCH_OUT_DIR
      ? path.resolve(repoRoot, process.env.BENCH_OUT_DIR)
      : path.join(repoRoot, '.reports/bench/build'),
    emptyOutDir: true,
    // Keep function names so trace attribution can name React components.
    minify: false,
    sourcemap: false,
    target: 'chrome120',
    rollupOptions: {
      input: path.join(benchDir, 'index.html'),
    },
  },
  server: {
    port: Number(process.env.BENCH_PORT ?? 0),
    strictPort: true,
  },
});
