// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, expect, it, vi } from 'vitest';
import '@/i18n';
import { logger } from '@/lib/logger';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { resolveExportOptions } from '../application/storyboardPresentation';
import { canvasNodeFactory } from '../application/canvasServices';
import { CANVAS_NODE_TYPES } from '../domain/canvasNodes';
import { StoryboardNode } from './StoryboardNode';

const mocks = vi.hoisted(() => ({
  desktop: true, merge: vi.fn(), persist: vi.fn(), embed: vi.fn(),
}));
vi.mock('@/platform/runtime', async importOriginal => ({
  ...await importOriginal<typeof import('@/platform/runtime')>(), isDesktop: () => mocks.desktop,
}));
vi.mock('@/commands/image', async importOriginal => ({
  ...await importOriginal<typeof import('@/commands/image')>(),
  mergeStoryboardImages: mocks.merge, embedStoryboardImageMetadata: mocks.embed,
}));
vi.mock('../application/imageData', async importOriginal => ({
  ...await importOriginal<typeof import('../application/imageData')>(),
  loadImageElement: async () => ({ naturalHeight: 100 }), persistImageLocally: mocks.persist,
}));
vi.mock('../application/storyboardPresentation', async importOriginal => ({
  ...await importOriginal<typeof import('../application/storyboardPresentation')>(),
  applyStoryboardTextOverlay: async () => 'overlay-data',
}));
vi.mock('../ui/CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('../ui/NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));
vi.mock('../ui/VirtualStoryboardGrid', () => ({ VirtualStoryboardGrid: () => null }));

afterEach(() => {
  useCanvasStore.getState().setCanvasData([], []);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each(['desktop', 'web'])('handles failed storyboard metadata on %s', async platform => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.desktop = platform === 'desktop';
  vi.spyOn(useProjectStore.getState(), 'getCurrentProject').mockReturnValue(
    { id: 'project' } as ReturnType<typeof useProjectStore.getState>['currentProject']
  );
  const warn = vi.spyOn(logger, 'warn');
  const error = new Error('embedding failed');
  mocks.merge.mockResolvedValue({ imagePath: 'merged', canvasWidth: 100, canvasHeight: 100, textOverlayApplied: false });
  mocks.persist.mockResolvedValue('with-overlay.png');
  mocks.embed.mockRejectedValue(error);
  const node = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.storyboardSplit, { x: 0, y: 0 }, {
    gridRows: 1, gridCols: 1,
    frames: [{ id: 'frame', order: 0, imageUrl: 'source.png', note: 'note' }],
    exportOptions: { ...resolveExportOptions(undefined), showFrameNote: true },
  });
  useCanvasStore.getState().setCanvasData([node], []);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    const props = { id: node.id, data: node.data } as ComponentProps<typeof StoryboardNode>;
    await act(async () => root.render(<ReactFlowProvider><StoryboardNode {...props} /></ReactFlowProvider>));
    const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('合并分镜'))!;
    await act(async () => button.click());
    const results = useCanvasStore.getState().nodes.filter(n => n.type === CANVAS_NODE_TYPES.exportImage);
    if (mocks.desktop) {
      expect(results.map(n => n.data.imageUrl)).toEqual(['with-overlay.png']);
      expect(warn).toHaveBeenCalledWith('[StoryboardMetadata] embed failed on storyboard export', error);
      expect(container.querySelector('[role=alert]')).toBeNull();
    } else {
      expect(container.querySelector('[role=alert]')?.textContent).toBe(error.message);
      expect(results).toHaveLength(0);
    }
    expect(mocks.merge.mock.calls[0][0].projectId).toBe('project');
    expect(mocks.persist.mock.calls[0][1]).toBe(mocks.desktop ? undefined : 'project');
    expect(mocks.embed.mock.calls[0][2]).toBe(mocks.desktop ? undefined : 'project');
  } finally {
    await act(async () => root.unmount());
  }
});
