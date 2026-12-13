// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CANVAS_NODE_TYPES, type CanvasNode } from '@/features/canvas/domain/canvasNodes';
import { selectWorkflowNodes } from '@/features/canvas/application/canvasNodeSelectors';
import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';
import { useCanvasImagePreviewBackfill } from './useCanvasImagePreviewBackfill';

const { createNodeImageDisplayTiers, createNodeImagePreview } = vi.hoisted(() => ({
  createNodeImageDisplayTiers: vi.fn(),
  createNodeImagePreview: vi.fn(),
}));
vi.mock('@/features/canvas/application/imageData', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/canvas/application/imageData')>()),
  createNodeImageDisplayTiers,
  createNodeImagePreview,
}));

const projectIdRef = { current: 'project-1' as string | null };

function readyNode(id: string): CanvasNode {
  return {
    id,
    type: CANVAS_NODE_TYPES.upload,
    position: { x: 0, y: 0 },
    data: {
      imageUrl: `${id}.png`,
      previewImageUrl: `${id}.preview`,
      referenceImageUrl: `${id}.reference`,
    },
  } as CanvasNode;
}

function Harness({ projectId = projectIdRef.current }: { projectId?: string | null }) {
  const workflowNodes = useCanvasStore(selectWorkflowNodes);
  const updateNodeDataWithoutHistory = useCanvasStore((state) => state.updateNodeDataWithoutHistory);
  useCanvasImagePreviewBackfill({
    projectId,
    workflowNodes,
    updateNodeDataWithoutHistory,
  });
  return null;
}

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

describe('display tier retry policy', () => {
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    createNodeImageDisplayTiers.mockReset();
    createNodeImagePreview.mockReset();
    projectIdRef.current = 'project-1';
    useCanvasImageQualityStore.getState().setInteractionActive(false);
    useCanvasStore.setState({ nodes: [readyNode('node')] });
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    useCanvasImageQualityStore.getState().setInteractionActive(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('backs off 700 ms then 1400 ms and gives up after three attempts', async () => {
    createNodeImageDisplayTiers.mockRejectedValue(new Error('decode failed'));
    act(() => root.render(<Harness />));

    await advance(700);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(1);

    await advance(699);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(2);

    await advance(1_399);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(3);

    await advance(60_000);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(3);
  });

  it('pauses the retry while the canvas is being interacted with', async () => {
    createNodeImageDisplayTiers.mockRejectedValue(new Error('decode failed'));
    act(() => root.render(<Harness />));
    await advance(700);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(1);

    act(() => useCanvasImageQualityStore.getState().setInteractionActive(true));
    await advance(60_000);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(1);

    act(() => useCanvasImageQualityStore.getState().setInteractionActive(false));
    await advance(700);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(2);
  });

  it('lets a healthy tier job run while another is backing off', async () => {
    createNodeImageDisplayTiers
      .mockRejectedValueOnce(new Error('decode failed'))
      .mockImplementation(async ({ imageUrl }: { imageUrl: string }) => ({
        source: imageUrl,
        tiers: [{ edge: 1024, url: `${imageUrl}.tier`, width: 1024, height: 1024 }],
      }));
    useCanvasStore.setState({ nodes: [readyNode('first'), readyNode('second')] });
    act(() => root.render(<Harness />));

    await advance(700);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(2);
    expect(
      useCanvasStore.getState().nodes.map(
        (node) => (node.data as { displayTiers?: { source: string } | null }).displayTiers?.source
      )
    ).toEqual([undefined, 'second.png']);

    await advance(700);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(3);
    expect(
      (useCanvasStore.getState().nodes[0].data as { displayTiers?: { source: string } }).displayTiers?.source
    ).toBe('first.png');
  });

  it('clears the attempt budget when the project changes', async () => {
    createNodeImageDisplayTiers.mockRejectedValue(new Error('decode failed'));
    act(() => root.render(<Harness />));
    await advance(700 + 700 + 1_400 + 1_400);
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(3);

    act(() => root.render(<Harness projectId="project-2" />));
    await advance(700);
    // Fresh project, fresh three attempts for the same node and source.
    expect(createNodeImageDisplayTiers.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it('logs only the node id, job kind and error when all attempts fail', async () => {
    const warn = vi.spyOn(logger, 'warn');
    createNodeImageDisplayTiers.mockRejectedValue(new Error('Failed to decode image: x.png'));
    act(() => root.render(<Harness />));
    await advance(700 + 700 + 1_400 + 1_400 + 1_000);

    expect(warn).toHaveBeenCalledTimes(1);
    const [message, fields] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe('[canvas-image-preview] unable to backfill image data');
    expect(Object.keys(fields).sort()).toEqual(['error', 'kind', 'nodeId']);
    expect(fields.kind).toBe('displayTiers');
    expect(fields.nodeId).toBe('node');
    expect(fields.error).toBeInstanceOf(Error);
  });
});
