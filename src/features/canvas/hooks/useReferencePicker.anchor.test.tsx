// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PICKER_FALLBACK_ANCHOR, resolveTextareaPickerAnchor } from './useReferencePicker';

let host: HTMLDivElement;
let container: HTMLDivElement;
let textarea: HTMLTextAreaElement;

function stubRect(element: Element, rect: { left: number; top: number; width: number; height: number }) {
  element.getBoundingClientRect = () => ({
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => rect,
  }) as DOMRect;
}

beforeEach(() => {
  host = document.createElement('div');
  container = document.createElement('div');
  textarea = document.createElement('textarea');
  container.appendChild(textarea);
  host.appendChild(container);
  document.body.appendChild(host);
  stubRect(container, { left: 100, top: 50, width: 300, height: 120 });
  stubRect(textarea, { left: 140, top: 60, width: 280, height: 100 });
});

afterEach(() => {
  host.remove();
});

describe('resolveTextareaPickerAnchor', () => {
  it('falls back to a fixed corner when the node container is not mounted', () => {
    expect(resolveTextareaPickerAnchor(null, textarea, 0, 1, 20)).toEqual(PICKER_FALLBACK_ANCHOR);
  });

  it('converts the textarea offset into canvas units for a zoomed canvas', () => {
    // (140 - 100) / 2 = 20; (60 - 50) / 2 + 10 gap = 15
    expect(resolveTextareaPickerAnchor(container, textarea, 0, 2, 10)).toEqual({ left: 20, top: 15 });
  });

  it.each([0, -1, NaN, Infinity])('uses unscaled coordinates for invalid zoom %s', (zoom) => {
    expect(resolveTextareaPickerAnchor(container, textarea, 0, zoom, 20)).toEqual({ left: 40, top: 30 });
  });

  it('keeps the bottom gap configurable per editor', () => {
    expect(resolveTextareaPickerAnchor(container, textarea, 0, 2, 20)).toEqual({ left: 20, top: 25 });
    expect(resolveTextareaPickerAnchor(container, textarea, 0, 1, 0)).toEqual({ left: 40, top: 10 });
  });

  it('clamps negative offsets to the container origin', () => {
    stubRect(textarea, { left: 10, top: 5, width: 280, height: 100 });
    expect(resolveTextareaPickerAnchor(container, textarea, 0, 1, 20)).toEqual({ left: 0, top: 0 });
  });
});
