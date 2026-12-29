// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicModel } from '@/commands/managed';
import type { PublicRelayJob } from '@/commands/relay';
import i18n from '@/i18n';
import {
  CANVAS_NODE_TYPES,
  type CanvasNode,
  type Model3dResultNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { MODEL3D_SPLIT_NODE_WIDTH } from '@/features/canvas/application/model3dSplitRun';
import { Model3DSplitNode } from './Model3DSplitNode';
import { Model3DResultNode } from './Model3DResultNode';
import { useCanvasStore } from '@/stores/canvasStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useProjectStore, type Project } from '@/stores/projectStore';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  updateInternals: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  Handle: () => null,
  useUpdateNodeInternals: () => mocks.updateInternals,
}));

vi.mock('../ui/CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('../ui/NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));

const SPLIT_MODEL: PublicModel = {
  public_model_id: 'studio-3d-split',
  display_name: 'Studio Split',
  capability: 'model3d_split',
  sort_order: 1,
};

function connectStore(sourceId: string, targetId: string): void {
  useCanvasStore.getState().onConnect({ source: sourceId, target: targetId, sourceHandle: 'source', targetHandle: 'target' });
}

function makeNode(type: CanvasNode['type'], id: string, data = {}, position = { x: 0, y: 0 }): CanvasNode {
  return { ...canvasNodeFactory.createNode(type, position, data), id };
}

function makeProject(id: string): Project {
  return {
    id, name: id, createdAt: 1, updatedAt: 1, nodeCount: 0, thumbnailUrl: null,
    nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, history: { past: [], future: [] },
  };
}

describe('Model3DSplitNode', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    await i18n.changeLanguage('zh');
    useManagedCatalogStore.getState().setModels([SPLIT_MODEL]);
    useCanvasStore.getState().setCanvasData([], []);
    useProjectStore.setState({ currentProjectId: 'p1', currentProject: makeProject('p1') });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.body.innerHTML = '';
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    useProjectStore.setState({ currentProjectId: null, currentProject: null });
    vi.unstubAllGlobals();
  });

  async function renderSplit(source: Partial<Model3dResultNodeData> | null) {
    const sourceNode = source
      ? makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-1', { resultKind: 'model', relayJobId: 'relay-1', completedAt: 1, ...source })
      : null;
    const split = makeNode(CANVAS_NODE_TYPES.model3dSplit, 'split-1', { model: SPLIT_MODEL.public_model_id }, { x: 700, y: 0 });
    useCanvasStore.getState().setCanvasData(sourceNode ? [sourceNode, split] : [split], []);
    if (sourceNode) {
      useCanvasStore.getState().onConnect({ source: sourceNode.id, target: split.id, sourceHandle: 'source', targetHandle: 'target' });
    }
    function Harness() {
      const node = useCanvasStore((state) => state.nodes.find((item) => item.id === 'split-1')!);
      return <Model3DSplitNode {...({ id: 'split-1', data: node.data, selected: true } as Parameters<typeof Model3DSplitNode>[0])} />;
    }
    await act(async () => root.render(<Harness />));
  }

  function splitButton(): HTMLButtonElement {
    return Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes(i18n.t('model3d.split.action')))!;
  }

  it('is a single-row shell without preview media, 280-360px wide, and keeps English labels unbroken', async () => {
    await renderSplit({ relayJobId: 'relay-1' });
    expect(container.querySelector('img')).toBeNull();
    const shell = container.firstElementChild as HTMLElement;
    expect(shell.style.width).toBe(`${MODEL3D_SPLIT_NODE_WIDTH}px`);
    expect(MODEL3D_SPLIT_NODE_WIDTH).toBeGreaterThanOrEqual(280);
    expect(MODEL3D_SPLIT_NODE_WIDTH).toBeLessThanOrEqual(360);

    const title = Array.from(container.querySelectorAll('span'))
      .find((span) => span.textContent === i18n.t('model3d.split.title'))!;
    expect(title.className).toContain('whitespace-nowrap');
    expect(title.className).not.toContain('truncate');

    await act(async () => { await i18n.changeLanguage('en'); });
    expect(container.textContent).toContain(i18n.t('model3d.split.title'));
    expect(container.textContent).not.toMatch(/model3d\./);
    await act(async () => { await i18n.changeLanguage('zh'); });
  });

  it.each([
    ['model3d.split.blocked.noSource', null],
    ['model3d.split.blocked.sourceGenerating', { isGenerating: true }],
    ['model3d.split.blocked.sourceFailed', { generationError: 'failed', generationErrorCode: 'upstream_failed' }],
    ['model3d.split.blocked.sourceParts', { resultKind: 'parts', parts: [{ index: 0, path: '/part-1.glb' }] }],
    ['model3d.split.blocked.sourceJobMissing', { relayJobId: null }],
  ])('disables the action with the %s tooltip', async (key, source) => {
    vi.useFakeTimers();
    try {
      await renderSplit(source as Partial<Model3dResultNodeData> | null);
      const button = splitButton();
      expect(button.disabled).toBe(true);
      expect(button.getAttribute('aria-disabled')).toBe('true');

      const trigger = button.closest('span')!;
      await act(async () => {
        trigger.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
        vi.advanceTimersByTime(200);
      });
      const tooltip = document.body.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toBe(i18n.t(key));
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits when the source is ready and only then creates the placeholder result', async () => {
    mocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-split-ui', task: 'model3d_split', status: 'running', error: null, recovery: null, result: null,
    } satisfies PublicRelayJob);
    await renderSplit({ relayJobId: 'relay-1' });
    expect(splitButton().disabled).toBe(false);

    await act(async () => { splitButton().click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(mocks.invoke).toHaveBeenCalledWith('submit_model3d_split_job', {
      req: expect.objectContaining({ source_job_id: 'relay-1', project_id: 'p1' }),
    });
    const results = useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.model3dResult);
    expect(results).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows a synchronous source_expired inline error and leaves no placeholder', async () => {
    mocks.invoke.mockRejectedValueOnce({ code: 'source_expired', retryable: false });
    await renderSplit({ relayJobId: 'relay-1' });

    await act(async () => { splitButton().click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(i18n.t('model3d.split.error.sourceExpired'));
    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.model3dResult)).toHaveLength(1);
    expect(splitButton().disabled).toBe(false);
  });

  it('renders split results with a part chip and without a retry action when the async source expired', async () => {
    const result = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-parts', {
      resultKind: 'parts',
      parts: [{ index: 0, path: '/projects/p1/outputs/models/part-1.glb' }, { index: 1, path: '/projects/p1/outputs/models/part-2.glb' }],
      previewImageUrl: '/projects/p1/outputs/images/parts.png',
      completedAt: 1,
    });
    useCanvasStore.getState().setCanvasData([result], []);
    await act(async () => {
      root.render(<Model3DResultNode {...({ id: 'res-parts', data: result.data, selected: true } as Parameters<typeof Model3DResultNode>[0])} />);
    });
    expect(container.textContent).toContain(i18n.t('model3d.result.partCount', { count: 2 }));

    const failed = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-parts-failed', {
      resultKind: 'parts',
      parts: null,
      generationError: i18n.t('managed.error.source_expired'),
      generationErrorCode: 'source_expired',
      generationErrorRetryable: false,
    });
    useCanvasStore.getState().setCanvasData([failed], []);
    await act(async () => {
      root.render(<Model3DResultNode {...({ id: 'res-parts-failed', data: failed.data, selected: true } as Parameters<typeof Model3DResultNode>[0])} />);
    });
    expect(container.textContent).toContain(i18n.t('managed.error.source_expired'));
    const retryButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes(i18n.t('node.imageNode.retry')));
    expect(retryButton).toBeUndefined();
  });

  it('retries a failed split result with the original split source job', async () => {
    const source = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-1', {
      resultKind: 'model', relayJobId: 'relay-source-1', completedAt: 1,
    });
    const split = makeNode(CANVAS_NODE_TYPES.model3dSplit, 'split-1', { model: SPLIT_MODEL.public_model_id }, { x: 700, y: 0 });
    const result = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-parts', {
      resultKind: 'parts',
      parts: null,
      generationError: i18n.t('managed.error.upstream_unavailable'),
      generationErrorCode: 'upstream_unavailable',
      generationErrorRetryable: true,
    });
    useCanvasStore.getState().setCanvasData([source, split, result], []);
    connectStore(source.id, split.id);
    connectStore(split.id, result.id);

    mocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-split-retried', task: 'model3d_split', status: 'running', error: null, recovery: null, result: null,
    } satisfies PublicRelayJob);
    await act(async () => {
      root.render(<Model3DResultNode {...({ id: 'res-parts', data: result.data, selected: true } as Parameters<typeof Model3DResultNode>[0])} />);
    });

    const retryButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes(i18n.t('node.imageNode.retry')))!;
    expect(retryButton).toBeTruthy();
    expect(retryButton.disabled).toBe(false);

    await act(async () => { retryButton.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(mocks.invoke).toHaveBeenCalledWith('submit_model3d_split_job', {
      req: expect.objectContaining({ source_job_id: 'relay-source-1', project_id: 'p1' }),
    });
    const retried = useCanvasStore.getState().nodes.find((node) => node.id === 'res-parts')!.data as Model3dResultNodeData;
    expect(retried).toMatchObject({
      isGenerating: true,
      relayJobId: 'relay-split-retried',
      generationError: null,
      resultKind: 'parts',
    });
  });

  it('disables the retry action when the retried split source expired synchronously', async () => {
    const source = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-1', {
      resultKind: 'model', relayJobId: 'relay-source-1', completedAt: 1,
    });
    const split = makeNode(CANVAS_NODE_TYPES.model3dSplit, 'split-1', { model: SPLIT_MODEL.public_model_id }, { x: 700, y: 0 });
    const result = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-parts', {
      resultKind: 'parts',
      parts: null,
      generationError: i18n.t('managed.error.upstream_unavailable'),
      generationErrorCode: 'upstream_unavailable',
      generationErrorRetryable: true,
    });
    useCanvasStore.getState().setCanvasData([source, split, result], []);
    connectStore(source.id, split.id);
    connectStore(split.id, result.id);

    function PartsHarness() {
      const node = useCanvasStore((state) => state.nodes.find((item) => item.id === 'res-parts')!);
      return <Model3DResultNode {...({ id: 'res-parts', data: node.data, selected: true } as Parameters<typeof Model3DResultNode>[0])} />;
    }
    mocks.invoke.mockRejectedValueOnce({ code: 'source_expired', retryable: false });
    await act(async () => { root.render(<PartsHarness />); });
    const retryButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes(i18n.t('node.imageNode.retry')))!;
    expect(retryButton).toBeTruthy();

    await act(async () => { retryButton.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const data = useCanvasStore.getState().nodes.find((node) => node.id === 'res-parts')!.data as Model3dResultNodeData;
    expect(data).toMatchObject({
      isGenerating: false,
      relayJobId: null,
      generationErrorCode: 'source_expired',
      generationErrorRetryable: false,
      generationError: i18n.t('model3d.split.error.sourceExpired'),
    });
    const retryAfter = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes(i18n.t('node.imageNode.retry')));
    expect(retryAfter).toBeUndefined();
  });
});
