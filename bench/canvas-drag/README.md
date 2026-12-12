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
npm run bench:canvas-drag -- --scenario pan --fixture F1 --gpu off   # drag blank space to pan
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
| `--scenario drag\|zoom\|jitter\|pan` | `drag` | Drag benchmark, zoom benchmark, intermittent-jank prober, or blank-space pan (`docs/plans/2026-12-08-canvas-pan-perf.md`) |
| `--pan-select none\|<node-id>` | `result-1` | PAN: node selected before the pan (its floating toolbar follows the viewport); `none` for no toolbar |
| `--pan-start blank\|edge` | `blank` | PAN: start on empty pane (React Flow pan) or on a connection path (Canvas edge-pan) |
| `--pan-dir right-up\|left-down` | `right-up` | PAN: out-leg diagonal. `--pan-originals` defaults to `left-down` so result nodes enter the overscan and leave it again |
| `--pan-zoom N` | fixture | PAN: set the starting zoom before measuring (e.g. F2 at `0.8`) |
| `--pan-originals` | off | PAN variant: settle at zoom 1.7 first (visible image nodes exceed the 1024px fallback preview tier), then pan from there |
| `--pan-settle-ms N` | `1500` | PAN: how long the trace keeps recording after release |
| `--zoom-group pinch\|wheel\|both` | `both` | Zoom scenario: ctrl+wheel pinch, plain wheel, or both per run |
| `--zoom-min` / `--zoom-max` | `0.5` / `2` | Zoom range (one wheel event per display frame, DPR 2) |
| `--jitter-case <case>` | `after-zoom-0` | `cold-first`, `warm-nth`, `back-to-back`, `after-zoom-{0,200,500,1000}`, `after-pan-{0,200,1000}` |
| `--probe a,b` | – | Source/CSS probes, see below. `--probe` and `--css` share the CSS namespace |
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

## PAN scenario

`--scenario pan` reproduces "手型工具下在空白处按住左键拖动". F1/F3 at the fixture
zoom, 1600×1000 at DPR 2, grid on, interaction mode `pan` (Canvas' default), blank
pane hit-test, one `pointermove` per display frame, 120 steps of (8, -5) px out and the
same path back, then 1.5 s of recording after release. A warmup pan runs first inside
the same page. Every run asserts:

- the out leg moved the viewport ≥ 900 px horizontally and ≥ 300 px vertically, and the
  return leg is within ±2 px of the start (a pan that does not pan is a failed run);
- for `--pan-select <id>` the node is selected and its `.react-flow__node-toolbar` is
  in the DOM (`data-id` must contain the node id);
- at least one image node that was mounted at the start is gone or has no `<img src>`
  at the far end of the leg **or** at least one `<img>` lost and regained its `src`
  (the 320 px overscan release in `useViewportImage.ts`).

Reported per run:

- `input-frame` p50/p95 of **main thread + off-main raster/compositor** for frames that
  dispatched a pointer event, plus the main-thread split (script/style/layout/paint) and
  the off-main raster/compositor percentiles. `dropped` counts every frame with an
  interval > 20 ms, `>8.3ms` is the share of frames over a 120 Hz budget.
- `first` – the mousedown frame. `cold start` – the first pan after page load, measured
  in its own trace before the warmup (hot) pass. The cold pass pans a short leg (8
  steps): only its first frame and the settle window are reported, and a full-length
  cold trace at 4× throttle is large enough that the tracing stream is lost.
- `settle longest` – longest main-thread task in the 1.5 s after release, with child
  spans and all nested JS functions; `grid settle` – time in the grid settle code plus
  the grid style writes that land after release.
- renders / store updates / grid style writes / toolbar style writes per frame,
  `onMoveStart`/`onMoveEnd` calls, `.canvas-viewport-moving` class switches (the
  `will-change` layer flip), image releases.
- P9: a rAF sampler reads the grid layer transform and the `.react-flow__viewport`
  transform in the same tick, then compares per-frame deltas modulo the grid pattern
  (the grid layer normalises its translation, so raw values differ but deltas must not).
- `layers before/during/after`: a separate short untraced pan with CDP `LayerTree`
  snapshots before / mid-pan / after release, giving `paintCount` deltas per layer,
  whether a viewport layer exists in each phase, and the persistent layer memory.

Floor pan: `--floor --scenario pan` mounts the minimal controlled `<ReactFlow>` with the
fixture's node count and only renders visible elements above the app's virtualization
threshold (`CANVAS_VIRTUALIZATION_NODE_THRESHOLD`). The floor has no `Canvas`, so the
`canvas-viewport-moving` class (and with it `will-change`) never appears; adding
`--probe viewport-will-change-always` measures the floor with the same layer hint.

Above 2× throttle the PAN trace drops the `v8` category: a throttled trace is several
times larger and the JS function attribution is not needed for the pan verdict (main +
off-main raster/compositor).

### Probes (`--probe`)

| Probe | Effect |
|---|---|
| `no-viewport-will-change` | overrides `index.css:432` so panning does not add `will-change: transform` to the viewport |
| `viewport-will-change-always` | keeps `will-change: transform` on the viewport permanently |
| `keep-originals-on-pan` | `handleMoveStart` no longer clears `requestedOriginalNodeIds` |
| `no-toolbar` | `@xyflow/react`'s `NodeToolbar` renders nothing in the three toolbar files (attribution only) |
| `no-grid` | `CanvasGridBackground` is replaced with a null component |
| `no-anim` | stops the edge dash animation (same rule as `--css no-anim`) |
| `grid-no-settle-on-pan` | `CanvasGridBackground` skips its post-gesture settle repaint when the scale did not change |
| `no-3d` | fixture variant: drops the 3D generation node and its edges |
| `no-visible-only`, `no-image-swap`, `originals` | pre-existing probes from the drag/zoom benches |

### Reproducing the L8a matrix

```bash
B="npm run bench:canvas-drag -- --scenario pan --runs 3 --gpu off"
$B --fixture F1                                   # baseline (result-1 selected, toolbar visible)
$B --fixture F1 --pan-select none                 # no floating toolbar
$B --fixture F1 --probe no-3d                     # 3D node A/B
$B --fixture F1 --pan-originals --steps 160       # high-tier originals loaded (zoom 1.7)
$B --fixture F1 --pan-start edge                  # edge-drag pan path
$B --fixture F1 --floor                           # React Flow floor
$B --fixture F2 --pan-zoom 0.8 --steps 160 --pan-select n-16          # virtualized long pan
$B --fixture F3                                   # small canvas control
$B --fixture F2 --pan-zoom 0.8 --steps 160 --pan-select n-16 --throttle 4
npm run bench:canvas-drag -- --scenario pan --runs 3 --gpu vulkan --fixture F1   # GPU compositor
npm run bench:canvas-drag -- --scenario pan --runs 3 --engine webkit --fixture F1
# one probe at a time, then all of them together:
$B --fixture F1 --probe no-viewport-will-change
$B --fixture F1 --probe viewport-will-change-always
$B --fixture F1 --probe keep-originals-on-pan
$B --fixture F1 --probe no-toolbar
$B --fixture F1 --probe no-grid
$B --fixture F1 --probe no-anim
$B --fixture F1 --probe grid-no-settle-on-pan
$B --fixture F1 --probe no-toolbar,no-grid,no-anim,keep-originals-on-pan,grid-no-settle-on-pan,no-viewport-will-change
```

## WebKit

`--engine webkit` uses `playwright-core`'s WebKit. On this host the browser downloads but
cannot start; Playwright reports the missing host libraries. The bench never installs
system packages itself, so unpack the `.deb`s into `.reports/` and preload them:

```bash
for d in .reports/wk-debs/*.deb; do dpkg -x "$d" ".reports/wk-libs/$(basename "$d" .deb)"; done
LD_PRELOAD=$(find .reports/wk-libs -name 'libevent-2.1.so.7' -o -name 'libavif.so.16' \
  -o -name 'libmanette-0.2.so.0' -o -name 'libgav1.so.2' -o -name 'libhidapi-hidraw.so.0' \
  | tr '\n' ':' | sed 's/:$//') \
  npm run bench:canvas-drag -- --scenario pan --runs 3 --engine webkit --fixture F1
```

The needed libraries are `libevent-2.1.so.7`, `libavif.so.16`, `libmanette-0.2.so.0`,
`libgav1.so.2` and `libhidapi-hidraw.so.0`.

Without CDP the WebKit path reports frame-interval p50/p95 (from a page-side rAF clock),
dropped frames and `PerformanceObserver('longtask')` entries instead of trace categories.

## Notes

- Fixture images are generated at runtime (2048×2048 originals plus 512px
  previews) into `.reports/bench/assets/`.
- The page, stores and fixtures are seeded from `main.tsx`; no `src/` file is
  modified. `--floor` never mounts `Canvas.tsx`, which is what makes it a lower
  bound for React Flow itself.
- Server port is a random free port; output directory is fixed.
