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

## Notes

- Fixture images are generated at runtime (2048×2048 originals plus 512px
  previews) into `.reports/bench/assets/`.
- The page, stores and fixtures are seeded from `main.tsx`; no `src/` file is
  modified. `--floor` never mounts `Canvas.tsx`, which is what makes it a lower
  bound for React Flow itself.
- Server port is a random free port; output directory is fixed.
