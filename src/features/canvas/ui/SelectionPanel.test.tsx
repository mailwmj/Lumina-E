// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SelectionPanel } from './SelectionPanel';

vi.mock('@/platform/runtime', async (original) => ({
  ...await original<typeof import('@/platform/runtime')>(),
  isDesktop: () => false,
}));

it('keeps the web selection toolbar between the previous composer and the video preview', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const viewport = document.createElement('div');
  viewport.getBoundingClientRect = () => new DOMRect(0, 40, 1440, 860);
  const card = (className: string, bounds: DOMRect) => {
    const node = document.createElement('div');
    node.className = 'react-flow__node';
    const surface = document.createElement('div');
    surface.className = className;
    surface.getBoundingClientRect = () => bounds;
    node.append(surface);
    viewport.append(node);
  };
  const video = new DOMRect(920, 90, 320, 240);
  const composer = new DOMRect(460, 90, 320, 215);
  card('media-result', video);
  card('generation-composer', composer);
  const anchor = document.createElement('div');
  const position = new DOMRect(586, 278, 106, 48);
  anchor.getBoundingClientRect = () => position;
  viewport.append(anchor);
  const root = createRoot(anchor);
  try {
    await act(async () => root.render(<SelectionPanel>Copy</SelectionPanel>));
    const panel = anchor.querySelector<HTMLElement>('.selection-panel')!;
    const left = position.left + parseFloat(panel.style.translate);
    expect(left).toBeGreaterThan(composer.right);
    expect(left + position.width).toBeLessThan(video.left);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
