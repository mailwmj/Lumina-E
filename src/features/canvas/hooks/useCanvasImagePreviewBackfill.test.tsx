// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CANVAS_NODE_TYPES, type CanvasNode } from '../domain/canvasNodes';
import { selectWorkflowNodes } from '../application/canvasNodeSelectors';
import { useCanvasImageQualityStore } from '../application/canvasImageQualityStore';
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

function imageNode(id: string, data: Record<string, unknown> = {}): CanvasNode {
  return {
    id,
    type: CANVAS_NODE_TYPES.upload,
    position: { x: 0, y: 0 },
    data: {
      imageUrl: `${id}.png`,
      previewImageUrl: null,
      referenceImageUrl: null,
      ...data,
    },
  } as CanvasNode;
}

function Harness() {
  const workflowNodes = useCanvasStore(selectWorkflowNodes);
  const updateNodeDataWithoutHistory = useCanvasStore((state) => state.updateNodeDataWithoutHistory);
  useCanvasImagePreviewBackfill({
    projectId: 'project',
    workflowNodes,
    updateNodeDataWithoutHistory,
  });
  return null;
}

describe('useCanvasImagePreviewBackfill', () => {
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    createNodeImagePreview.mockReset();
    createNodeImageDisplayTiers.mockReset();
    useCanvasImageQualityStore.getState().setInteractionActive(false);
    useCanvasStore.setState({ nodes: [imageNode('a'), imageNode('b')] });
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    useCanvasImageQualityStore.getState().setInteractionActive(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps backfilling slow previews after applying an earlier result', async () => {
    createNodeImagePreview.mockImplementation((imageUrl: string) => new Promise((resolve) => {
      // Large images take longer than the idle delay to decode.
      setTimeout(() => resolve({
        previewImageUrl: `${imageUrl}.preview`,
        referenceImageUrl: `${imageUrl}.reference`,
      }), 2_000);
    }));

    act(() => root.render(<Harness />));
    for (let step = 0; step < 10; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }

    const data = useCanvasStore.getState().nodes.map((node) => node.data.previewImageUrl);
    expect(data).toEqual(['a.png.preview', 'b.png.preview']);
    expect(createNodeImagePreview).toHaveBeenCalledTimes(2);
  });

  it('cancels the pending backfill timer on interaction start and reschedules after interaction ends', async () => {
    createNodeImagePreview.mockImplementation(async (imageUrl: string) => ({
      previewImageUrl: `${imageUrl}.preview`,
      referenceImageUrl: `${imageUrl}.reference`,
    }));

    act(() => root.render(<Harness />));

    // Before the 700ms idle delay elapses, interaction starts and must clear the pending timer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    act(() => {
      useCanvasImageQualityStore.getState().setInteractionActive(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(createNodeImagePreview).not.toHaveBeenCalled();

    // Ending interaction reschedules a fresh 700ms idle timer.
    act(() => {
      useCanvasImageQualityStore.getState().setInteractionActive(false);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(createNodeImagePreview).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const data = useCanvasStore.getState().nodes.map((node) => node.data.previewImageUrl);
    expect(data).toEqual(['a.png.preview', 'b.png.preview']);
    expect(createNodeImagePreview).toHaveBeenCalledTimes(2);
  });

  it('finishes preview jobs before display tier jobs and stores the tiers', async () => {
    createNodeImagePreview.mockImplementation(async (imageUrl: string) => ({
      previewImageUrl: `${imageUrl}.preview`,
      referenceImageUrl: `${imageUrl}.reference`,
    }));
    createNodeImageDisplayTiers.mockImplementation(async ({ imageUrl }: { imageUrl: string }) => ({
      source: imageUrl,
      tiers: [{ edge: 1024, url: `${imageUrl}.tier`, width: 1024, height: 1024 }],
    }));
    useCanvasStore.setState({
      nodes: [
        imageNode('needs-preview'),
        imageNode('ready', {
          previewImageUrl: 'ready.png.preview',
          referenceImageUrl: 'ready.png.reference',
        }),
      ],
    });

    act(() => root.render(<Harness />));
    for (let step = 0; step < 5; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }

    expect(createNodeImagePreview).toHaveBeenCalledTimes(1);
    expect(createNodeImagePreview.mock.invocationCallOrder[0])
      .toBeLessThan(createNodeImageDisplayTiers.mock.invocationCallOrder[0]);
    const tierSources = useCanvasStore.getState().nodes.map(
      (node) => (node.data as { displayTiers?: { source: string } | null }).displayTiers?.source
    );
    expect(tierSources).toEqual([
      'needs-preview.png',
      'ready.png',
    ]);
  });

  it('retries a transient tier failure after idle without delaying the next healthy job', async () => {
    const tierData = (imageUrl: string) => ({
      source: imageUrl,
      tiers: [{ edge: 1024, url: `${imageUrl}.tier`, width: 1024, height: 1024 }],
    });
    createNodeImageDisplayTiers.mockRejectedValueOnce(new Error('decode failed'))
      .mockImplementation(async ({ imageUrl }) => tierData(imageUrl));
    useCanvasStore.setState({
      nodes: ['first', 'next'].map((id) => imageNode(id, {
        previewImageUrl: `${id}.preview`, referenceImageUrl: `${id}.reference`,
      })),
    });
    act(() => root.render(<Harness />));
    await act(async () => vi.advanceTimersByTimeAsync(700));
    expect(useCanvasStore.getState().nodes.map((node) => node.data.displayTiers))
      .toEqual([undefined, tierData('next.png')]);

    act(() => useCanvasImageQualityStore.getState().setInteractionActive(true));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(2);
    act(() => useCanvasImageQualityStore.getState().setInteractionActive(false));
    await act(async () => vi.advanceTimersByTimeAsync(700));
    expect(useCanvasStore.getState().nodes[0].data.displayTiers).toEqual(tierData('first.png'));
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(3);
  });

  it('stops after three tier attempts with backoff, and a new source gets its own attempts', async () => {
    createNodeImageDisplayTiers.mockRejectedValue(new Error('decode failed'));
    useCanvasStore.setState({
      nodes: [
        imageNode('ready', {
          previewImageUrl: 'ready.png.preview',
          referenceImageUrl: 'ready.png.reference',
        }),
      ],
    });

    act(() => root.render(<Harness />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(1);
    expect(
      (useCanvasStore.getState().nodes[0].data as { displayTiers?: unknown }).displayTiers
    ).toBeUndefined();

    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1399));
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(3);

    act(() => useCanvasImageQualityStore.getState().setInteractionActive(true));
    act(() => useCanvasImageQualityStore.getState().setInteractionActive(false));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(3);

    // Replacing the source changes the job key, so tiers are attempted again.
    createNodeImageDisplayTiers.mockResolvedValue({
      source: 'ready-replaced.png',
      tiers: [{ edge: 1024, url: 'ready-replaced.png.tier', width: 1024, height: 1024 }],
    });
    act(() => {
      useCanvasStore.getState().updateNodeDataWithoutHistory('ready', {
        imageUrl: 'ready-replaced.png',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(createNodeImageDisplayTiers).toHaveBeenCalledTimes(4);
    expect(useCanvasStore.getState().nodes[0].data.displayTiers).toMatchObject({ source: 'ready-replaced.png' });
  });
});
