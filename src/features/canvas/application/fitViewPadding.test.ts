import { getViewportForBounds } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { fitViewPadding } from './fitViewPadding';

describe('canvas framing', () => {
  // The same project in a 1534 × 942 canvas before React Flow 13.
  it.each([
    [0.18, 0.6735751295336787],
    [0.2, 0.6632124352331606],
    [0.24, 0.6414507772020726],
  ])('keeps the zoom for %s extra space around the bounds', (ratio, zoom) => {
    const bounds = { x: 50, y: 100, width: 1930, height: 800 };
    expect(getViewportForBounds(bounds, 1534, 942, 0.1, 5, fitViewPadding(ratio)).zoom).toBe(zoom);
  });
});
