// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import type { CanvasImageDisplayTiers } from '@/features/canvas/domain/canvasNodes';

interface MockDecodeJob {
  source: string;
  cancel: ReturnType<typeof vi.fn>;
  resolve: () => void;
  reject: (error: Error) => void;
}

const { decodeJobs, enqueueMock } = vi.hoisted(() => {
  const jobs: MockDecodeJob[] = [];
  const enqueue = vi.fn((source: string) => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const cancel = vi.fn();
    jobs.push({ source, cancel, resolve, reject });
    return { promise, cancel };
  });
  return { decodeJobs: jobs, enqueueMock: enqueue };
});

vi.mock('@/features/canvas/application/canvasImageDecodeQueue', () => ({
  createCanvasImageDecodeQueue: () => ({ enqueue: enqueueMock }),
}));

import { useCanvasNodeImageSource } from './useCanvasNodeImageSource';

interface HarnessProps {
  nodeId: string;
  imageUrl: string | null;
  previewImageUrl?: string | null;
  referenceImageUrl?: string | null;
  displayTiers?: CanvasImageDisplayTiers | null;
  onValue: (value: string | null) => void;
}

function Harness({ onValue, ...input }: HarnessProps) {
  onValue(useCanvasNodeImageSource(input));
  return null;
}

const TIERS: CanvasImageDisplayTiers = {
  source: 'https://example.invalid/orig.jpg',
  tiers: [
    { edge: 512, url: 'https://example.invalid/512.jpg', width: 512, height: 512 },
    { edge: 1024, url: 'https://example.invalid/1024.jpg', width: 1024, height: 1024 },
    { edge: 2048, url: 'https://example.invalid/orig.jpg', width: 2048, height: 2048 },
  ],
};

describe('useCanvasNodeImageSource', () => {
  let root: Root;
  let latest: string | null = null;

  const renderHook = (props: Omit<HarnessProps, 'onValue'>) => {
    act(() => {
      root.render(<Harness {...props} onValue={(value) => { latest = value; }} />);
    });
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    decodeJobs.length = 0;
    enqueueMock.mockClear();
    latest = null;
    useCanvasImageQualityStore.setState({ isInteractionActive: false, displayUrlByNodeId: {} });
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    useCanvasImageQualityStore.setState({ isInteractionActive: false, displayUrlByNodeId: {} });
    vi.unstubAllGlobals();
  });

  it('uses the lowest tier when unallocated, predecodes before upgrading and downgrading', async () => {
    renderHook({
      nodeId: 'n1',
      imageUrl: 'https://example.invalid/orig.jpg',
      previewImageUrl: 'https://example.invalid/1024.jpg',
      displayTiers: TIERS,
    });

    expect(latest).toBe('https://example.invalid/512.jpg');
    expect(enqueueMock).not.toHaveBeenCalled();

    // Upgrade to 2048: stays on 512 until predecode resolves.
    act(() => {
      useCanvasImageQualityStore.getState().setDisplayUrls({ n1: 'https://example.invalid/orig.jpg' });
    });
    expect(latest).toBe('https://example.invalid/512.jpg');
    expect(decodeJobs).toHaveLength(1);
    expect(decodeJobs[0].source).toBe('https://example.invalid/orig.jpg');

    await act(async () => {
      decodeJobs[0].resolve();
      await Promise.resolve();
    });
    expect(latest).toBe('https://example.invalid/orig.jpg');

    // Downgrade to 512 (removing allocation): same rule, stays on 2048 until 512 predecodes.
    act(() => {
      useCanvasImageQualityStore.getState().setDisplayUrls({});
    });
    expect(latest).toBe('https://example.invalid/orig.jpg');
    expect(decodeJobs).toHaveLength(2);
    expect(decodeJobs[1].source).toBe('https://example.invalid/512.jpg');

    await act(async () => {
      decodeJobs[1].resolve();
      await Promise.resolve();
    });
    expect(latest).toBe('https://example.invalid/512.jpg');
  });

  it('cancels an in-flight predecode when the target changes and ignores stale completion', async () => {
    renderHook({
      nodeId: 'n1',
      imageUrl: 'https://example.invalid/orig.jpg',
      displayTiers: TIERS,
    });

    act(() => {
      useCanvasImageQualityStore.getState().setDisplayUrls({ n1: 'https://example.invalid/1024.jpg' });
    });
    expect(decodeJobs).toHaveLength(1);

    // Target switches to 2048 before 1024 finishes decoding.
    act(() => {
      useCanvasImageQualityStore.getState().setDisplayUrls({ n1: 'https://example.invalid/orig.jpg' });
    });
    expect(decodeJobs[0].cancel).toHaveBeenCalledTimes(1);
    expect(decodeJobs).toHaveLength(2);
    expect(decodeJobs[1].source).toBe('https://example.invalid/orig.jpg');

    // Stale 1024 job resolving must not overwrite displaySource.
    await act(async () => {
      decodeJobs[0].resolve();
      await Promise.resolve();
    });
    expect(latest).toBe('https://example.invalid/512.jpg');

    await act(async () => {
      decodeJobs[1].resolve();
      await Promise.resolve();
    });
    expect(latest).toBe('https://example.invalid/orig.jpg');
  });

  it('keeps the current source when predecoding the target fails', async () => {
    renderHook({
      nodeId: 'n1',
      imageUrl: 'https://example.invalid/orig.jpg',
      previewImageUrl: 'https://example.invalid/preview.jpg',
    });
    expect(latest).toBe('https://example.invalid/preview.jpg');

    act(() => {
      useCanvasImageQualityStore.getState().setDisplayUrls({ n1: 'https://example.invalid/orig.jpg' });
    });
    await act(async () => {
      decodeJobs[0].reject(new Error('decode failed'));
      await Promise.resolve();
    });

    expect(latest).toBe('https://example.invalid/preview.jpg');
  });

  it('replaces the displayed image when imageUrl changes in place and the stored tiers go stale', async () => {
    // Remove-background writes imageUrl/preview/reference to the cutout while the
    // node still carries the displayTiers of the old source.
    renderHook({
      nodeId: 'n1',
      imageUrl: 'https://example.invalid/orig.jpg',
      previewImageUrl: 'https://example.invalid/orig.jpg',
      referenceImageUrl: 'https://example.invalid/orig.jpg',
      displayTiers: TIERS,
    });
    act(() => {
      useCanvasImageQualityStore.getState().setDisplayUrls({ n1: 'https://example.invalid/orig.jpg' });
    });
    await act(async () => {
      decodeJobs[0].resolve();
      await Promise.resolve();
    });
    expect(latest).toBe('https://example.invalid/orig.jpg');

    const cutout = 'https://example.invalid/cutout.png';
    renderHook({
      nodeId: 'n1',
      imageUrl: cutout,
      previewImageUrl: cutout,
      referenceImageUrl: cutout,
      displayTiers: TIERS,
    });

    // The stale ladder is ignored (source !== imageUrl) and the old image stays
    // only until the cutout finishes decoding.
    expect(latest).toBe('https://example.invalid/orig.jpg');
    expect(decodeJobs).toHaveLength(2);
    expect(decodeJobs[1].source).toBe(cutout);

    await act(async () => {
      decodeJobs[1].resolve();
      await Promise.resolve();
    });
    expect(latest).toBe(cutout);
  });

  it('cancels the in-flight predecode when the node unmounts', () => {
    renderHook({
      nodeId: 'n1',
      imageUrl: 'https://example.invalid/orig.jpg',
      displayTiers: TIERS,
    });

    act(() => {
      useCanvasImageQualityStore.getState().setDisplayUrls({ n1: 'https://example.invalid/orig.jpg' });
    });
    expect(decodeJobs).toHaveLength(1);

    act(() => root.unmount());
    expect(decodeJobs[0].cancel).toHaveBeenCalledTimes(1);
    // afterEach unmounts again; give it a fresh root so it does not throw.
    root = createRoot(document.createElement('div'));
  });
});
