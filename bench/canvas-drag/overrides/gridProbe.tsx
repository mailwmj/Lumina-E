// Bench-only A/B probe component for testing grid rendering architectures on WebKit.
// Activated via `--probe grid-arch,grid-arch-<variant>,...`. Never bundled in src/.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReactFlowStoreApi } from '@xyflow/react';

function normalizeOffset(offset: number, size: number): number {
  return ((offset % size) + size) % size;
}

function getGridArchMode(): string {
  const params = new URLSearchParams(window.location.search);
  const probes = (params.get('probe') ?? '').split(',').filter(Boolean);
  return probes.find((p) => p.startsWith('grid-arch-')) ?? 'grid-arch-no-opacity-100';
}

function makeBitmapTile(
  cssSize: number,
  dpr: number,
  dot: string,
  line: string,
  opaqueBg: string | null = null
): HTMLCanvasElement {
  const px = Math.max(2, Math.round(cssSize * dpr));
  const canvas = document.createElement('canvas');
  canvas.width = px;
  canvas.height = px;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    if (opaqueBg) {
      ctx.fillStyle = opaqueBg;
      ctx.fillRect(0, 0, px, px);
    }
    ctx.scale(px / cssSize, px / cssSize);
    ctx.globalAlpha = 0.92;
    ctx.strokeStyle = line;
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(cssSize, cssSize);
    ctx.moveTo(cssSize, 0);
    ctx.lineTo(0, cssSize);
    ctx.stroke();
    ctx.fillStyle = dot;
    ctx.beginPath();
    ctx.arc(cssSize / 2, cssSize / 2, 1.15, 0, Math.PI * 2);
    ctx.fill();
  }
  return canvas;
}

function readGridColors() {
  const cs = getComputedStyle(document.documentElement);
  return {
    bg: cs.getPropertyValue('--canvas-bg').trim() || '#030303',
    dot: cs.getPropertyValue('--canvas-grid-dot').trim() || 'rgba(255, 255, 255, 0.2)',
    line: cs.getPropertyValue('--canvas-grid-line').trim() || 'rgba(255, 255, 255, 0.043)',
  };
}

export const CanvasGridBackground = memo(({ gap }: { gap: number }) => {
  const store = useReactFlowStoreApi().viewportStore;
  const mode = getGridArchMode();
  const layerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const patternRef = useRef<SVGPatternElement | null>(null);
  const anchorRef = useRef<{ zoom: number; size: number; x: number; y: number } | null>(null);

  // In-viewport portal mode: render a single tiled div inside .react-flow__viewport
  // so WebKit composites only ONE moving layer instead of two overlapping full-screen layers.
  const isInPane = mode === 'grid-arch-in-pane';
  const [paneEl, setPaneEl] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!isInPane) return;
    const find = () => document.querySelector<HTMLElement>('.react-flow__pane');
    const el = find();
    if (el) {
      setPaneEl(el);
      return;
    }
    const id = requestAnimationFrame(() => setPaneEl(find()));
    return () => cancelAnimationFrame(id);
  }, [isInPane]);

  const isInViewport = mode === 'grid-arch-in-viewport'
    || mode === 'grid-arch-in-viewport-bitmap'
    || mode === 'grid-arch-in-viewport-opaque'
    || mode === 'grid-arch-in-viewport-grad-opaque';
  const [viewportEl, setViewportEl] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!isInViewport) return;
    const find = () => document.querySelector<HTMLElement>('.react-flow__viewport');
    const el = find();
    if (el) {
      setViewportEl(el);
      return;
    }
    const id = requestAnimationFrame(() => setViewportEl(find()));
    return () => cancelAnimationFrame(id);
  }, [isInViewport]);

  useLayoutEffect(() => {
    const [x, y, zoom] = store.getState().transform;
    const size = gap * zoom;
    const ox = normalizeOffset(x, size);
    const oy = normalizeOffset(y, size);
    anchorRef.current = { zoom, size, x: ox, y: oy };

    if (mode === 'grid-arch-canvas-2d') {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 2;
      const w = canvas.clientWidth || 1600;
      const h = canvas.clientHeight || 1000;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const { dot, line } = readGridColors();
      const tile = makeBitmapTile(size, dpr, dot, line);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const pat = ctx.createPattern(tile, 'repeat');
        (canvas as unknown as { __pat?: CanvasPattern | null }).__pat = pat;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (pat) {
          ctx.fillStyle = pat;
          ctx.translate(ox * dpr, oy * dpr);
          ctx.fillRect(-ox * dpr, -oy * dpr, canvas.width + size * dpr, canvas.height + size * dpr);
        }
      }
      return;
    }

    if (mode === 'grid-arch-svg-pattern') {
      const pat = patternRef.current;
      if (pat) {
        pat.setAttribute('width', String(size));
        pat.setAttribute('height', String(size));
        pat.setAttribute('patternTransform', `translate(${ox} ${oy})`);
      }
      return;
    }

    const layer = layerRef.current;
    if (!layer) return;

    if (isInViewport) {
      layer.style.setProperty('--canvas-grid-size', `${gap}px`);
      layer.style.setProperty('--canvas-grid-x', '0px');
      layer.style.setProperty('--canvas-grid-y', '0px');
      layer.style.opacity = '1';
      layer.style.willChange = 'auto';
      layer.style.left = '-2592px';
      layer.style.top = '-1440px';
      layer.style.width = '7200px';
      layer.style.height = '4320px';
      layer.style.zIndex = '-1';
      layer.style.pointerEvents = 'none';
      if (mode === 'grid-arch-in-viewport-grad-opaque') {
        const { bg } = readGridColors();
        layer.style.left = '-1728px';
        layer.style.top = '-720px';
        layer.style.width = '4608px';
        layer.style.height = '3312px';
        layer.style.backgroundColor = bg;
        layer.style.setProperty('--canvas-grid-dot-size', `${1.05 / zoom}px`);
        layer.style.setProperty('--canvas-grid-line-size', `${0.45 / zoom}px`);
        return;
      }
      if (mode === 'grid-arch-in-viewport-bitmap' || mode === 'grid-arch-in-viewport-opaque') {
        const dpr = window.devicePixelRatio || 2;
        const { bg, dot, line } = readGridColors();
        const isOpaque = mode === 'grid-arch-in-viewport-opaque';
        if (isOpaque) {
          // Compact world cover: viewport (2580x1613) + 1600px pan margin
          layer.style.left = '-1728px';
          layer.style.top = '-720px';
          layer.style.width = '4608px';
          layer.style.height = '3312px';
          layer.style.backgroundColor = bg;
        }
        const tile = makeBitmapTile(size, dpr, dot, line, isOpaque ? bg : null);
        layer.style.backgroundImage = `url("${tile.toDataURL('image/png')}")`;
        layer.style.backgroundSize = `${gap}px ${gap}px`;
        layer.style.backgroundPosition = '0px 0px';
      }
      return;
    }

    if (mode === 'grid-arch-in-pane') {
      layer.style.setProperty('--canvas-grid-size', `${size}px`);
      layer.style.setProperty('--canvas-grid-x', `${ox}px`);
      layer.style.setProperty('--canvas-grid-y', `${oy}px`);
      layer.style.opacity = '1';
      layer.style.transform = 'translate3d(0px, 0px, 0px)';
      return;
    }

    if (mode === 'grid-arch-halfres-scale2') {
      const halfSize = size / 2;
      layer.style.setProperty('--canvas-grid-size', `${halfSize}px`);
      layer.style.setProperty('--canvas-grid-x', `${ox / 2}px`);
      layer.style.setProperty('--canvas-grid-y', `${oy / 2}px`);
      layer.style.setProperty('--canvas-grid-dot-size', `${1.05 / 2}px`);
      layer.style.setProperty('--canvas-grid-line-size', `${0.45 / 2}px`);
      layer.style.opacity = '1';
      layer.style.width = `calc(50% + ${halfSize}px)`;
      layer.style.height = `calc(50% + ${halfSize}px)`;
      layer.style.transform = 'translate3d(0px, 0px, 0px) scale(2)';
      return;
    }

    layer.style.setProperty('--canvas-grid-size', `${size}px`);
    layer.style.setProperty('--canvas-grid-x', `${ox}px`);
    layer.style.setProperty('--canvas-grid-y', `${oy}px`);
    layer.style.opacity = '1';

    if (
      mode === 'grid-arch-no-opacity-100'
      || mode === 'grid-arch-no-contain'
      || mode === 'grid-arch-separate-bitmap'
      || mode === 'grid-arch-separate-opaque-bitmap'
      || mode === 'grid-arch-separate-opaque-grad'
    ) {
      layer.style.width = `calc(100% + ${size}px)`;
      layer.style.height = `calc(100% + ${size}px)`;
      layer.style.transform = 'translate3d(0px, 0px, 0px)';
      if (mode === 'grid-arch-separate-bitmap' || mode === 'grid-arch-separate-opaque-bitmap') {
        const dpr = window.devicePixelRatio || 2;
        const { bg, dot, line } = readGridColors();
        const isOpaque = mode === 'grid-arch-separate-opaque-bitmap';
        if (isOpaque) layer.style.backgroundColor = bg;
        const tile = makeBitmapTile(size, dpr, dot, line, isOpaque ? bg : null);
        layer.style.backgroundImage = `url("${tile.toDataURL('image/png')}")`;
        layer.style.backgroundSize = `${size}px ${size}px`;
        layer.style.backgroundPosition = `${ox}px ${oy}px`;
      } else if (mode === 'grid-arch-separate-opaque-grad') {
        const { bg } = readGridColors();
        layer.style.backgroundColor = bg;
      }
    } else if (mode === 'grid-arch-2d-no-wc') {
      layer.style.width = `calc(100% + ${size}px)`;
      layer.style.height = `calc(100% + ${size}px)`;
      layer.style.willChange = 'auto';
      layer.style.transform = 'translate(0px, 0px)';
    } else if (mode === 'grid-arch-bgpos-grad' || mode === 'grid-arch-bgpos-bitmap') {
      layer.style.width = '100%';
      layer.style.height = '100%';
      layer.style.willChange = 'auto';
      layer.style.transform = 'none';
      if (mode === 'grid-arch-bgpos-bitmap') {
        const dpr = window.devicePixelRatio || 2;
        const { dot, line } = readGridColors();
        const tile = makeBitmapTile(size, dpr, dot, line);
        layer.style.backgroundImage = `url("${tile.toDataURL('image/png')}")`;
        layer.style.backgroundSize = `${size}px ${size}px`;
        layer.style.backgroundPosition = `${ox}px ${oy}px`;
      }
    }
  }, [gap, isInPane, isInViewport, mode, paneEl, store, viewportEl]);

  useEffect(() => {
    if (isInViewport) {
      // Moves with .react-flow__viewport — zero per-frame grid mutations during pan!
      return undefined;
    }

    let last = store.getState().transform;
    const unsubscribe = store.subscribe((state) => {
      const next = state.transform;
      if (next === last || (next[0] === last[0] && next[1] === last[1] && next[2] === last[2])) {
        return;
      }
      last = next;
      const [x, y, zoom] = next;
      const size = gap * zoom;
      const ox = normalizeOffset(x, size);
      const oy = normalizeOffset(y, size);

      if (mode === 'grid-arch-canvas-2d') {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = window.devicePixelRatio || 2;
        const ctx = canvas.getContext('2d');
        const pat = (canvas as unknown as { __pat?: CanvasPattern | null }).__pat;
        if (ctx && pat) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = pat;
          ctx.translate(ox * dpr, oy * dpr);
          ctx.fillRect(-ox * dpr, -oy * dpr, canvas.width + size * dpr, canvas.height + size * dpr);
        }
        return;
      }

      if (mode === 'grid-arch-svg-pattern') {
        const pat = patternRef.current;
        if (pat) {
          pat.setAttribute('patternTransform', `translate(${ox} ${oy})`);
        }
        return;
      }

      const layer = layerRef.current;
      const anchor = anchorRef.current;
      if (!layer || !anchor) return;

      if (mode === 'grid-arch-bgpos-grad') {
        layer.style.setProperty('--canvas-grid-x', `${ox}px`);
        layer.style.setProperty('--canvas-grid-y', `${oy}px`);
      } else if (mode === 'grid-arch-bgpos-bitmap') {
        layer.style.backgroundPosition = `${ox}px ${oy}px`;
      } else {
        if (mode === 'grid-arch-in-pane' && zoom !== anchor.zoom) {
          anchorRef.current = { zoom, size, x: ox, y: oy };
          layer.style.setProperty('--canvas-grid-size', `${size}px`);
          layer.style.setProperty('--canvas-grid-x', `${ox}px`);
          layer.style.setProperty('--canvas-grid-y', `${oy}px`);
          layer.style.transform = 'translate3d(0px, 0px, 0px)';
          return;
        }
        const tx = normalizeOffset(x - anchor.x, size) - size;
        const ty = normalizeOffset(y - anchor.y, size) - size;
        if (mode === 'grid-arch-halfres-scale2') {
          layer.style.transform = `translate3d(${tx}px, ${ty}px, 0px) scale(2)`;
        } else if (mode === 'grid-arch-2d-no-wc') {
          layer.style.transform = `translate(${tx}px, ${ty}px)`;
        } else {
          layer.style.transform = `translate3d(${tx}px, ${ty}px, 0px)`;
        }
      }
    });
    return unsubscribe;
  }, [gap, isInPane, isInViewport, mode, paneEl, store, viewportEl]);

  if (isInPane && paneEl) {
    return createPortal(
      <div className="canvas-grid-background" aria-hidden="true">
        <div ref={layerRef} className="canvas-grid-background__layer" />
      </div>,
      paneEl
    );
  }

  if (isInViewport && viewportEl) {
    return createPortal(
      <div ref={layerRef} className="canvas-grid-background__layer" aria-hidden="true" />,
      viewportEl
    );
  }

  if (mode === 'grid-arch-canvas-2d') {
    return (
      <div className="canvas-grid-background" aria-hidden="true">
        <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
      </div>
    );
  }

  if (mode === 'grid-arch-svg-pattern') {
    const size = gap * 0.62;
    const { dot, line } = readGridColors();
    return (
      <div className="canvas-grid-background" aria-hidden="true">
        <svg width="100%" height="100%" style={{ display: 'block' }}>
          <defs>
            <pattern ref={patternRef} id="bench-grid-pat" width={size} height={size} patternUnits="userSpaceOnUse">
              <g opacity="0.92">
                <line x1="0" y1="0" x2={size} y2={size} stroke={line} strokeWidth="0.9" />
                <line x1={size} y1="0" x2="0" y2={size} stroke={line} strokeWidth="0.9" />
                <circle cx={size / 2} cy={size / 2} r="1.15" fill={dot} />
              </g>
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#bench-grid-pat)" />
        </svg>
      </div>
    );
  }

  return (
    <div
      className="canvas-grid-background"
      aria-hidden="true"
      style={mode === 'grid-arch-no-contain' ? { contain: 'none', overflow: 'visible' } : undefined}
    >
      <div ref={layerRef} className="canvas-grid-background__layer" />
    </div>
  );
});

CanvasGridBackground.displayName = 'CanvasGridBackground';
