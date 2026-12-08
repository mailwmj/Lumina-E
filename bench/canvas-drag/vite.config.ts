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
      if (importer.split('?')[0] !== path.join(repoRoot, 'src/features/canvas/Canvas.tsx')) {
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
      return null;
    },
    transform(code, id) {
      if (!probes.has('no-visible-only')) return null;
      if (id.split('?')[0] !== path.join(repoRoot, 'src/features/canvas/Canvas.tsx')) return null;
      const next = code.replace(/\n(\s*)onlyRenderVisibleElements\n/, '\n$1onlyRenderVisibleElements={false}\n');
      return next === code ? null : { code: next, map: null };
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
