// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The overlay only decides *whether* a toolbar renders; the toolbars themselves are
// covered by their own suites, so stand them in with markers.
const renderCounts = vi.hoisted(() => ({ generationPopover: 0 }));

vi.mock('./GenerationRecordPopover', () => ({
  GenerationRecordPopover: () => {
    renderCounts.generationPopover += 1;
    return null;
  },
}));
vi.mock('./NodeActionToolbar', () => ({
  NodeActionToolbar: ({ node }: { node: { id: string } }) => (
    <div data-testid="single-toolbar" data-node-id={node.id} />
  ),
}));
vi.mock('./MultiSelectionActionToolbar', () => ({
  MultiSelectionActionToolbar: ({ selectedNodes }: { selectedNodes: { id: string }[] }) => (
    <div data-testid="multi-toolbar" data-count={selectedNodes.length} />
  ),
}));

import { useCanvasStore } from '@/stores/canvasStore';
import { canvasNodeFactory } from '../application/canvasServices';
import { CANVAS_NODE_TYPES, type CanvasNode } from '../domain/canvasNodes';
import { SelectedNodeOverlay } from './SelectedNodeOverlay';

function imageNode(id: string, selected = true): CanvasNode {
  return {
    ...canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, { imageUrl: '/image.png' }),
    id,
    selected,
  };
}

describe('SelectedNodeOverlay drag suppression', () => {
  let container: HTMLDivElement;
  let root: Root;
  let dragOffset = 0;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    renderCounts.generationPopover = 0;
    dragOffset = 0;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const singleToolbar = () => container.querySelector('[data-testid="single-toolbar"]');
  const multiToolbar = () => container.querySelector('[data-testid="multi-toolbar"]');
  const storeNode = (id: string) => useCanvasStore.getState().nodes.find((node) => node.id === id)!;

  // React Flow reports drag progress as position changes carrying `dragging: true`.
  const drag = (nodeId: string) => {
    dragOffset += 10;
    act(() => {
      useCanvasStore.getState().onNodesChange([
        { id: nodeId, type: 'position', position: { x: dragOffset, y: 0 }, dragging: true },
      ]);
    });
  };
  const drop = (nodeId: string) => {
    act(() => {
      useCanvasStore.getState().onNodesChange([
        { id: nodeId, type: 'position', position: { x: dragOffset, y: 0 }, dragging: false },
      ]);
    });
  };

  it('hides the single selection toolbar while its node drags and restores it on drop', async () => {
    const node = imageNode('single');
    useCanvasStore.getState().setCanvasData([node], []);
    useCanvasStore.getState().setSelectedNode(node.id);
    await act(async () => root.render(<SelectedNodeOverlay />));
    expect(singleToolbar()).not.toBeNull();
    expect(multiToolbar()).toBeNull();

    drag(node.id);
    expect(storeNode(node.id).dragging).toBe(true);
    expect(singleToolbar()).toBeNull();
    expect(multiToolbar()).toBeNull();

    // Still hidden mid-drag.
    drag(node.id);
    expect(singleToolbar()).toBeNull();

    drop(node.id);
    expect(storeNode(node.id).dragging).toBe(false);
    expect(singleToolbar()).not.toBeNull();
    expect(singleToolbar()?.getAttribute('data-node-id')).toBe(node.id);
  });

  it('hides the multi selection toolbar while any selected node drags', async () => {
    const first = imageNode('multi-a');
    const second = imageNode('multi-b');
    useCanvasStore.getState().setCanvasData([first, second], []);
    await act(async () => root.render(<SelectedNodeOverlay />));
    expect(multiToolbar()?.getAttribute('data-count')).toBe('2');

    drag(second.id);
    expect(singleToolbar()).toBeNull();
    expect(multiToolbar()).toBeNull();

    drop(second.id);
    expect(multiToolbar()?.getAttribute('data-count')).toBe('2');
  });

  it('hides the toolbar when an unselected node is dragged', async () => {
    const selected = imageNode('selected');
    const other = imageNode('other', false);
    useCanvasStore.getState().setCanvasData([selected, other], []);
    useCanvasStore.getState().setSelectedNode(selected.id);
    await act(async () => root.render(<SelectedNodeOverlay />));
    expect(singleToolbar()).not.toBeNull();

    drag(other.id);
    expect(storeNode(other.id).dragging).toBe(true);
    expect(singleToolbar()).toBeNull();

    drop(other.id);
    expect(singleToolbar()).not.toBeNull();
  });

  it('does not re-render the overlay on every drag frame', async () => {
    const node = imageNode('frames');
    useCanvasStore.getState().setCanvasData([node], []);
    useCanvasStore.getState().setSelectedNode(node.id);
    await act(async () => root.render(<SelectedNodeOverlay />));
    const settled = renderCounts.generationPopover;

    drag(node.id);
    const afterDragStart = renderCounts.generationPopover;
    expect(afterDragStart).toBe(settled + 1);

    for (let frame = 0; frame < 8; frame += 1) drag(node.id);
    expect(renderCounts.generationPopover).toBe(afterDragStart);

    drop(node.id);
    expect(renderCounts.generationPopover).toBe(afterDragStart + 1);
    expect(singleToolbar()).not.toBeNull();
  });
});
