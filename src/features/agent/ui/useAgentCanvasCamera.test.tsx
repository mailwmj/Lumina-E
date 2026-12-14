// @vitest-environment happy-dom
import { ReactFlow, ReactFlowProvider, useReactFlow, useStoreApi } from '@xyflow/react';
import * as PropertySymbol from 'happy-dom/lib/PropertySymbol.js';
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import { useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import { useAgentCanvasCamera } from './useAgentCanvasCamera';

const finished: CanvasAgentUIMessage = {
  id: 'new-images',
  role: 'assistant',
  parts: [{
    type: 'tool-generate_image',
    toolCallId: 'generation',
    state: 'output-available',
    input: { prompt: 'sunset' },
    output: {
      status: 'completed', grantedCount: 2, sourceNodeIds: ['source'],
      results: [{ nodeId: 'one', status: 'ready' }, { nodeId: 'two', status: 'ready' }],
      budget: { limit: 2, used: 2 },
    },
  }],
};

describe('agent canvas camera', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let camera: ReturnType<typeof useAgentCanvasCamera>;
  let flow: ReturnType<typeof useReactFlow>;
  let interrupt: (() => void) | undefined;

  function Controls({ busy, messages }: { busy: boolean; messages: CanvasAgentUIMessage[] }) {
    camera = useAgentCanvasCamera('thread', busy, messages);
    flow = useReactFlow();
    const store = useStoreApi();
    useEffect(() => {
      store.setState({ width: 800, height: 600 });
      // happy-dom has no layout engine. Set the same extent on the pan surface for d3-zoom.
      Object.assign(host.querySelector('.react-flow__renderer')!, { [PropertySymbol.clientWidth]: 800, [PropertySymbol.clientHeight]: 600 });
    }, [store]);
    return null;
  }

  function render(busy: boolean, messages: CanvasAgentUIMessage[]) {
    act(() => root.render(
      <ReactFlowProvider>
        <ReactFlow minZoom={0.1} onMove={() => interrupt?.()} />
        <Controls busy={busy} messages={messages} />
      </ReactFlowProvider>
    ));
  }

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useAgentUiStore.setState({ panelOpen: true, activeThreadId: 'thread' });
    useCanvasStore.getState().setCanvasData([
      { ...canvasNodeFactory.createNode(CANVAS_NODE_TYPES.group, { x: 2000, y: 800 }), id: 'parent', width: 700, height: 400 },
      ...['one', 'two'].map((id, index) => ({
        ...canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 100 + index * 300, y: 50 }, { imageUrl: 'file:///sunset.png' }),
        id, parentId: 'parent', width: 200, height: 200,
      })),
    ], []);
  });

  afterEach(() => {
    act(() => root.unmount());
    interrupt = undefined;
    host.remove();
    useCanvasStore.getState().setCanvasData([], []);
    useAgentUiStore.setState({ panelOpen: true, activeThreadId: null });
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  });

  async function settle() {
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 800)); });
  }

  it('centers a nested result in absolute canvas coordinates and selects only it', async () => {
    render(false, [finished]);
    act(() => camera.locate('one'));
    await settle();
    const { x, y, zoom } = flow.getViewport();
    expect(x + 2200 * zoom).toBeCloseTo(400);
    expect(y + 950 * zoom).toBeCloseTo(300);
    expect(useCanvasStore.getState().nodes.filter((node) => node.selected).map((node) => node.id)).toEqual(['one']);
  });

  it('frames just the newly completed images, without changing selection', async () => {
    render(false, []);
    render(true, []);
    render(false, [finished]);
    await settle();
    const { x, y, zoom } = flow.getViewport();
    expect(x + 2350 * zoom).toBeCloseTo(400);
    expect(y + 950 * zoom).toBeCloseTo(300);
    expect(useCanvasStore.getState().nodes.some((node) => node.selected)).toBe(false);
  });

  it('leaves historical results alone and ignores deleted group members on explicit reveal', async () => {
    render(false, [finished]);
    await settle();
    expect(flow.getViewport()).toEqual({ x: 0, y: 0, zoom: 1 });
    act(() => camera.revealGroup(['one', 'deleted', 'two']));
    await settle();
    const { x, zoom } = flow.getViewport();
    expect(x + 2350 * zoom).toBeCloseTo(400);
  });

  it('groups concurrent progress updates and does not pull back on completion', async () => {
    const progress = (id: string): CanvasAgentUIMessage => ({
      id,
      role: 'assistant',
      parts: [{
        type: 'tool-generate_image', state: 'output-available', toolCallId: id, preliminary: true,
        input: { prompt: 'sunset' },
        output: {
          status: 'completed', grantedCount: 1, sourceNodeIds: [`source-${id}`],
          results: [{ nodeId: id, status: 'generating' }], budget: { limit: 2, used: 2 },
        },
      }],
    });
    render(false, []);
    render(true, [progress('one')]);
    render(true, [progress('one'), progress('two')]);
    await settle();
    const { x, zoom } = flow.getViewport();
    expect(x + 2350 * zoom).toBeCloseTo(400);
    await act(async () => { await flow.setViewport({ x: 80, y: 120, zoom: 0.75 }); });
    render(false, [finished]);
    await settle();
    expect(flow.getViewport()).toEqual({ x: 80, y: 120, zoom: 0.75 });
  });

  it('stops an ongoing automatic transition if the user starts editing a node', async () => {
    render(false, []);
    let before = flow.getViewport();
    interrupt = () => {
      if (flow.getViewport().x === 0) return;
      interrupt = undefined;
      before = flow.getViewport();
      host.querySelector('.react-flow')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    };
    render(true, [finished]);
    await settle();
    expect(before.x).toBeLessThan(0);
    expect(before.x).toBeGreaterThan(-1950);
    expect(flow.getViewport()).toEqual(before);
  });

  it.each(['edit', 'pan', 'switch', 'close'])('yields to a user action before reveal (%s)', async (action) => {
    render(false, []);
    render(true, []);
    if (action === 'edit') host.querySelector('.react-flow')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    if (action === 'pan') await act(async () => { await flow.setViewport({ x: 100, y: 200, zoom: 0.8 }); });
    if (action === 'pan') expect(flow.getViewport()).toEqual({ x: 100, y: 200, zoom: 0.8 });
    render(false, [finished]);
    if (action === 'switch') useAgentUiStore.getState().setActiveThreadId('other');
    if (action === 'close') useAgentUiStore.getState().setPanelOpen(false);
    const before = flow.getViewport();
    await settle();
    expect(flow.getViewport()).toEqual(before);
  });
});
