# Canvas drag bench

Reproducible drag benchmark for the canvas (`src/features/canvas/Canvas.tsx`).
It mounts the real `Canvas` in a plain browser (Tauri IPC stubbed through Vite
aliases), preloads a fixture into the real stores, drives a real mouse drag with
`playwright-core`, and records a Chromium trace per run. Nothing here is part of
the app build; output goes to `.reports/bench/` (gitignored).

```bash
npm run bench:canvas-drag -- --fixture F1                 # baseline, 3 runs
npm run bench:canvas-drag -- --fixture F1 --throttle 4    # 4x CPU throttle
npm run bench:canvas-drag -- --fixture F2 --drag marquee10
npm run bench:canvas-drag -- --fixture F1 --floor         # React Flow floor
npm run bench:canvas-drag -- --fixture F1 --routing smartOrthogonal
npm run bench:canvas-drag -- --fixture F1 --css no-anim   # A/B probe
```

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--fixture F1\|F2` | `F1` | Fixture from `docs/plans/2026-12-07-canvas-drag-perf.md` |
| `--throttle N` | `1` | `Emulation.setCPUThrottlingRate` |
| `--floor` | off | Mount the minimal controlled `<ReactFlow>` (`floor/flow.tsx`) instead of `Canvas` |
| `--runs N` | `3` | Measured drags (a warmup drag runs first, inside the same page) |
| `--steps N` / `--step-px N` | `120` / `4` | rAF-paced pointermove steps |
| `--drag single\|marquee10` | `single` | Single node drag or 10-node multi-select drag (F2) |
| `--routing spline\|orthogonal\|smartOrthogonal` | `spline` | Edge routing mode set through `settingsStore` |
| `--css name[,name]` | – | Bench-only CSS probes: `no-anim`, `no-anim-all`, `no-blur`, `will-change` |
| `--headless` / `--headed` | headless | Headless keeps runs independent of window focus; `--headed` uses the GPU compositor (fast raster) |
| `--scenario drag\|zoom\|jitter` | `drag` | Drag benchmark, zoom benchmark, or intermittent-jank prober |
| `--zoom-group pinch\|wheel\|both` | `both` | Zoom scenario: ctrl+wheel pinch, plain wheel, or both per run |
| `--zoom-min` / `--zoom-max` | `0.5` / `2` | Zoom range (one wheel event per display frame, DPR 2) |
| `--jitter-case <case>` | `after-zoom-0` | `cold-first`, `warm-nth`, `back-to-back`, `after-zoom-{0,200,500,1000}`, `after-pan-{0,200,1000}` |
| `--probe a,b` | – | Build-time source probes: `no-grid`, `no-visible-only`, `no-image-swap`, `originals` |
| `--engine chromium\|webkit` | `chromium` | WebKit needs the Playwright host libraries (see below) |
| `--gpu auto\|vulkan\|gl\|off` | `auto` | `auto` uses `--use-angle=vulkan`; `off` forces SwiftShader (software raster) |
| `--floor` + `--keep-trace` | off | Keep raw `trace-runN.json.gz` and per-run JSON |
| `--out DIR` | `.reports/bench` | Output directory |
| `--no-build` | off | Reuse the previous bench build |

## What is measured

Per run, from the Chromium trace (main thread only, innermost-span
attribution, categories: script / style / layout / paint / composite / input /
other), bucketed by display frame (`BeginFrame`):

- `drag p50/p95` – main-thread cost of **input frames** (frames that dispatched a
  pointer event). Frames between two dispatches only animate, so including them
  dilutes percentiles.
- `first` – the drag-start frame.
- `dropped` – frames whose interval exceeded 20 ms.
- `raster` / `compositor` – off-main-thread raster and compositor/viz time.
- React: the harness replaces `Canvas.tsx`'s `./nodes`, `./edges` and overlay
  imports with wrappers that count renders per component and per frame.
  Production React disables `<Profiler>`'s `onRender`, so counts are taken at the
  component boundary instead. Store updates are counted via
  `useCanvasStore.subscribe`.
- Input latency: page-side `pointermove` timestamp → next `requestAnimationFrame`.
- CPU profile: CDP sampling profile for per-function self time.

## Scenarios

- **drag** – the L7a benchmark: rAF-paced `page.mouse` drag, per-frame main-thread cost.
- **zoom** – F1 with the grid background, DPR 2, zoom 0.5→2→0.5 by wheel (pinch and wheel
  groups), then a third "in-settle" episode that zooms in and stops, which is what makes the
  canvas request and decode the 2048px originals. Frames are aggregated as
  main-thread + off-main raster/compositor, because zooming is dominated by re-rasterising.
- **jitter** – triggers (zoom, pan, a previous drag) followed by a drag after a configurable
  delay; reports the longest task inside the drag window with its child spans/functions,
  dropped frames and image swaps/decodes.

## WebKit

`--engine webkit` uses `playwright-core`'s WebKit. On this host the browser downloads but
cannot start; Playwright reports the missing host libraries. Install them with the distro
package manager (the bench never installs system packages itself):

- `libevent-2.1-7t64` (`libevent-2.1.so.7`)
- `libavif16`
- `libmanette-0.2-0`

Without CDP the WebKit path reports frame-interval p50/p95 (from a page-side rAF clock),
dropped frames and `PerformanceObserver('longtask')` entries instead of trace categories.

## Notes

- Fixture images are generated at runtime (2048×2048 originals plus 512px
  previews) into `.reports/bench/assets/`.
- The page, stores and fixtures are seeded from `main.tsx`; no `src/` file is
  modified. `--floor` never mounts `Canvas.tsx`, which is what makes it a lower
  bound for React Flow itself.
- Server port is a random free port; output directory is fixed.
