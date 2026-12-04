// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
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
import { canShowNodeActionToolbar } from '@/features/canvas/ui/nodeToolbarVisibility';
import { NodeActionToolbar } from '@/features/canvas/ui/NodeActionToolbar';
import { NodeSelectionMenu } from '@/features/canvas/NodeSelectionMenu';
import { Model3DResultNode } from './Model3DResultNode';
import { Model3DSplitNode } from './Model3DSplitNode';
import { useCanvasStore } from '@/stores/canvasStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';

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
  NodeToolbar: ({ children }: { children: ReactNode }) => <div data-testid="rf-node-toolbar">{children}</div>,
  useUpdateNodeInternals: () => mocks.updateInternals,
}));

vi.mock('../ui/CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('../ui/NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));

const MODEL_3D: PublicModel = {
  public_model_id: 'studio-3d-v1',
  display_name: 'Studio 3D',
  capability: 'model3d',
  sort_order: 1,
  options: {
    inputs: ['text', 'image', 'multiview'],
    generate_types: ['textured', 'geometry'],
    face_count: { min: 1000, max: 2000000, default: 500000 },
    styles: ['cartoon'],
    tex_resolutions: ['2k', '4k'],
    tex_formats: ['png', 'jpeg'],
    model_formats: ['glb', 'fbx'],
    max_outputs: 3,
  },
};

function makeNode(type: CanvasNode['type'], id: string, data = {}): CanvasNode {
  return {
    ...canvasNodeFactory.createNode(type, { x: 0, y: 0 }, data),
    id,
  };
}

describe('Model3DResultNode and toolbar integration', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    await i18n.changeLanguage('zh');
    useManagedCatalogStore.getState().setModels([MODEL_3D]);
    useCanvasStore.getState().setCanvasData([], []);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    vi.unstubAllGlobals();
  });

  async function renderResult(nodeId: string, selected = true) {
    function Harness() {
      const node = useCanvasStore((s) => s.nodes.find((n) => n.id === nodeId)!);
      return (
        <Model3DResultNode
          {...({ id: nodeId, data: node.data as Model3dResultNodeData, selected } as Parameters<typeof Model3DResultNode>[0])}
        />
      );
    }
    await act(async () => root.render(<Harness />));
  }

  it('shows progress overlay while generating and hides NodeActionToolbar', async () => {
    const res = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-gen', {
      isGenerating: true,
      relayJobId: 'relay-1',
      generationStartedAt: Date.now() - 10_000,
    });
    useCanvasStore.getState().setCanvasData([res], []);

    expect(canShowNodeActionToolbar(res)).toBe(false);

    await renderResult(res.id);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.textContent).toContain('%');
    // Must not embed Demo's inline toolbar
    expect(container.querySelector('[data-node-toolbar]')).toBeNull();
  });

  it('renders static ready state without progress for a ready split result lacking previewImageUrl', async () => {
    const splitRes = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-split', {
      resultKind: 'parts',
      isGenerating: false,
      previewImageUrl: null,
      modelUrl: null,
      parts: [
        { index: 0, path: '/projects/p1/outputs/models/part-0.glb' },
        { index: 1, path: '/projects/p1/outputs/models/part-1.glb' },
      ],
      relayJobId: 'relay-split-1',
      completedAt: Date.now(),
    });
    useCanvasStore.getState().setCanvasData([splitRes], []);

    expect(canShowNodeActionToolbar(splitRes)).toBe(true);

    await renderResult(splitRes.id);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.textContent).not.toContain('%');
    expect(container.textContent).toContain('2');
    expect(container.textContent).not.toMatch(/model3d\./);
  });

  it('shows retry button only for retryable error codes and clicking retry invokes submit_model3d_job', async () => {
    const gen = makeNode(CANVAS_NODE_TYPES.model3dGen, 'gen-1', {
      model: 'studio-3d-v1',
      prompt: 'ceramic robot',
    });
    const retryableRes = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-retryable', {
      resultKind: 'model',
      isGenerating: false,
      generationError: i18n.t('managed.error.upstream_timeout'),
      generationErrorCode: 'upstream_timeout',
      generationErrorRetryable: true,
    });
    const nonRetryableRes = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-fatal', {
      resultKind: 'model',
      isGenerating: false,
      generationError: i18n.t('managed.error.quota_exceeded'),
      generationErrorCode: 'quota_exceeded',
      generationErrorRetryable: false,
    });
    useCanvasStore.getState().setCanvasData([gen, retryableRes, nonRetryableRes], [
      { id: 'e-1', source: gen.id, target: retryableRes.id, sourceHandle: 'source', targetHandle: 'target', data: { valueType: 'model3d', inputOrder: 0 } },
      { id: 'e-2', source: gen.id, target: nonRetryableRes.id, sourceHandle: 'source', targetHandle: 'target', data: { valueType: 'model3d', inputOrder: 1 } },
    ]);

    // Non-retryable -> no retry button
    await renderResult(nonRetryableRes.id);
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes(i18n.t('node.imageNode.retry')))).toBe(false);

    // Retryable -> shows retry button & clicking invokes submit_model3d_job
    await renderResult(retryableRes.id);
    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(i18n.t('node.imageNode.retry')))!;
    expect(retryBtn).toBeTruthy();

    mocks.invoke.mockResolvedValueOnce({
      job_id: 'relay-retried',
      task: 'model3d_generate',
      status: 'running',
      error: null,
      recovery: null,
      result: null,
    } satisfies PublicRelayJob);

    await act(async () => { retryBtn.click(); });
    expect(mocks.invoke).toHaveBeenCalledWith('submit_model3d_job', expect.objectContaining({
      req: expect.objectContaining({ public_model_id: 'studio-3d-v1' }),
    }));
  });

  it('routes model3dResult toolbar through NodeActionToolbar without add-to-chat and renders cleanly in zh/en', async () => {
    const failedRes = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-err', {
      resultKind: 'model',
      isGenerating: false,
      generationError: 'Failed',
      generationErrorCode: 'upstream_timeout',
      generationErrorRetryable: true,
    });
    await act(async () => root.render(<NodeActionToolbar node={failedRes} />));
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.some((b) => b.textContent?.includes(i18n.t('nodeToolbar.copyErrorReport')))).toBe(true);
    expect(buttons.some((b) => b.textContent?.includes(i18n.t('agent.toolbar.addToChat')))).toBe(false);

    const readyRes = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-ok', {
      resultKind: 'model',
      isGenerating: false,
      previewImageUrl: '/projects/p1/outputs/images/p.png',
      modelUrl: '/projects/p1/outputs/models/m.glb',
      requestedModelFormat: 'glb',
      faceCount: 500000,
    });
    useCanvasStore.getState().setCanvasData([readyRes], []);
    await renderResult(readyRes.id);
    expect(container.querySelector('img')).not.toBeNull();
    await act(async () => { await i18n.changeLanguage('en'); });
    expect(container.textContent).not.toMatch(/model3d\./);
  });

  it('renders Model3DSplitNode shell, enforces single model3d input limit, and exposes 3D nodes in NodeSelectionMenu', async () => {
    useManagedCatalogStore.getState().setModels([
      MODEL_3D,
      { public_model_id: 'studio-3d-split', display_name: 'Studio Split', capability: 'model3d_split', sort_order: 2 },
    ]);
    const res1 = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-1', { modelUrl: '/m1.glb' });
    const res2 = makeNode(CANVAS_NODE_TYPES.model3dResult, 'res-2', { modelUrl: '/m2.glb' });
    const split = makeNode(CANVAS_NODE_TYPES.model3dSplit, 'split-1', { model: 'studio-3d-split' });
    useCanvasStore.getState().setCanvasData([res1, res2, split], []);

    expect(useCanvasStore.getState().addEdge(res1.id, split.id)).not.toBeNull();
    expect(useCanvasStore.getState().addEdge(res2.id, split.id)).toBeNull();

    await act(async () => {
      root.render(
        <Model3DSplitNode
          {...({ id: split.id, data: split.data, selected: true } as Parameters<typeof Model3DSplitNode>[0])}
        />
      );
    });
    expect(container.textContent).toContain(i18n.t('model3d.split.title'));
    expect(container.textContent).not.toMatch(/model3d\./);

    await act(async () => {
      root.render(
        <NodeSelectionMenu position={{ x: 0, y: 0 }} onSelect={() => undefined} onClose={() => undefined} />
      );
    });
    expect(container.textContent).toContain(i18n.t('model3d.menu.model3dGen'));
    expect(container.textContent).toContain(i18n.t('model3d.menu.model3dSplit'));
  });
});
