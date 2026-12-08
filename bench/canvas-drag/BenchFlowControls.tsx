// Bench-only viewport controls for the zoom scenario. It is rendered inside the
// same ReactFlowProvider as Canvas and only fills in window.__bench helpers.
import { useEffect } from 'react';
import { useReactFlow } from '@xyflow/react';

export function BenchFlowControls() {
  const flow = useReactFlow();

  useEffect(() => {
    const api = window.__bench;
    if (!api) return;
    api.getZoom = () => flow.getViewport().zoom;
    api.getViewport = () => flow.getViewport();
    api.setViewport = (viewport: { x: number; y: number; zoom: number }) => {
      void flow.setViewport(viewport, { duration: 0 });
    };
    api.setZoom = (zoom: number, center?: { x: number; y: number }) => {
      const viewport = flow.getViewport();
      const point = center ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 };
      void flow.setViewport({ ...viewport, zoom }, { duration: 0 });
      void point;
    };
    api.panBy = (dx: number, dy: number) => {
      const viewport = flow.getViewport();
      void flow.setViewport({ ...viewport, x: viewport.x + dx, y: viewport.y + dy }, { duration: 0 });
    };
  }, [flow]);

  return null;
}
