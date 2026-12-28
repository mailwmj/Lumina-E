// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SelectionPanel } from './SelectionPanel';

vi.mock('@/platform/runtime', async (original) => ({
  ...await original<typeof import('@/platform/runtime')>(),
  isDesktop: () => false,
}));

let viewport: HTMLDivElement;
let anchor: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  viewport = document.createElement('div');
  viewport.getBoundingClientRect = () => new DOMRect(0, 40, 1440, 860);
  anchor = document.createElement('div');
  viewport.append(anchor);
  root = createRoot(anchor);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

function card(className: string, bounds: DOMRect, selected = false) {
  const node = document.createElement('div');
  node.className = selected ? 'react-flow__node selected' : 'react-flow__node';
  const surface = document.createElement('div');
  surface.className = className;
  node.getBoundingClientRect = () => bounds;
  surface.getBoundingClientRect = () => bounds;
  node.append(surface);
  viewport.append(node);
}

async function renderPanel(position: DOMRect) {
  anchor.getBoundingClientRect = () => position;
  await act(async () => root.render(<SelectionPanel>Copy</SelectionPanel>));
  const panel = anchor.querySelector<HTMLElement>('.selection-panel')!;
  return position.left + parseFloat(panel.style.translate);
}

it('keeps the web selection toolbar between the previous composer and the video preview', async () => {
  const video = new DOMRect(920, 90, 320, 240);
  const composer = new DOMRect(460, 90, 320, 215);
  card('media-result', video);
  card('generation-composer', composer);
  card('storyboard-result', new DOMRect(419, 342, 440, 320), true);
  const position = new DOMRect(586, 278, 106, 48);
  const left = await renderPanel(position);
  expect(left).toBeGreaterThan(composer.right);
  expect(left + position.width).toBeLessThan(video.left);
});

it.each([1, 2])('stays centered on a dense row with %i results selected', async count => {
  for (let i = 0; i < 10; i++) {
    const x = 290 + i * 86;
    card('media-result', new DOMRect(x, 200, 80, 80));
    card('media-result', new DOMRect(x, 286, 80, 80), i >= 4 && i < 4 + count);
  }
  const center = 290 + 4 * 86 + 40 + (count - 1) * 43;
  const width = count === 1 ? 276 : 144;
  const position = new DOMRect(center - width / 2, 222, width, 48);
  expect(await renderPanel(position)).toBe(position.left);
});
