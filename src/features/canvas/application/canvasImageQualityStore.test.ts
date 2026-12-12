import { beforeEach, describe, expect, it } from 'vitest';

import { useCanvasImageQualityStore } from './canvasImageQualityStore';

describe('canvas image quality store', () => {
  beforeEach(() => {
    useCanvasImageQualityStore.setState({
      isInteractionActive: false,
      displayUrlByNodeId: {},
    });
  });

  it('updates interaction state and preserves reference when unchanged', () => {
    const initial = useCanvasImageQualityStore.getState();
    initial.setInteractionActive(false);
    expect(useCanvasImageQualityStore.getState()).toBe(initial);

    initial.setInteractionActive(true);
    expect(useCanvasImageQualityStore.getState().isInteractionActive).toBe(true);
  });

  it('returns the existing state when displayUrlByNodeId contents are unchanged', () => {
    useCanvasImageQualityStore.getState().setDisplayUrls({
      a: 'file:///tier-a-1024.jpg',
      b: 'file:///tier-b-2048.jpg',
    });
    const afterFirst = useCanvasImageQualityStore.getState();

    // Equivalent map with different key order must keep the same state reference.
    afterFirst.setDisplayUrls({
      b: 'file:///tier-b-2048.jpg',
      a: 'file:///tier-a-1024.jpg',
    });
    expect(useCanvasImageQualityStore.getState()).toBe(afterFirst);

    // Changing any value produces a new state object.
    afterFirst.setDisplayUrls({
      a: 'file:///tier-a-2048.jpg',
      b: 'file:///tier-b-2048.jpg',
    });
    expect(useCanvasImageQualityStore.getState()).not.toBe(afterFirst);
    expect(useCanvasImageQualityStore.getState().displayUrlByNodeId).toEqual({
      a: 'file:///tier-a-2048.jpg',
      b: 'file:///tier-b-2048.jpg',
    });
  });
});
