// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { useAgentCanvasIndex } from '../application/agentCanvasIndex';
import { canvasEventBus, canvasNodeFactory } from '../application/canvasServices';
import { useSettingsStore } from '@/stores/settingsStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useImageMattingStore } from '../application/imageMattingRun';
import { CANVAS_NODE_TYPES, type CanvasNodeData, type CanvasNodeType, type ExportImageNodeData, type UploadImageNodeData } from '../domain/canvasNodes';
import { UploadNode } from '../nodes/UploadNode';
import { ImageNode } from '../nodes/ImageNode';
import { NodeActionToolbar } from './NodeActionToolbar';
const copy = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true }));
const matting = vi.hoisted(() => ({
  invoke: vi.fn(),
  createNodeImagePreview: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: matting.invoke,
  isTauri: () => false,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));
vi.mock('../application/imageData', async (original) => ({
  ...await original<typeof import('../application/imageData')>(),
  createNodeImagePreview: matting.createNodeImagePreview,
}));
vi.mock('../application/imageClipboard', async (original) => ({
  ...await original<typeof import('../application/imageClipboard')>(), copyImageToSystemClipboard: copy,
}));
vi.mock('@xyflow/react', async (original) => ({
  ...await original<typeof import('@xyflow/react')>(),
  Handle: () => null,
  NodeToolbar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useUpdateNodeInternals: () => () => undefined,
}));
vi.mock('./CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('./NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));

describe('NodeActionToolbar', () => {
  let container: HTMLDivElement; let root: Root;
  beforeEach(async () => {
    useAgentCanvasIndex.getState().setReferencedNodeIds([]);
    useAgentCanvasIndex.getState().setOriginNodeIds([]);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); await i18n.changeLanguage('zh');
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    useImageMattingStore.setState({ nodes: {}, runningModel3dIds: {} });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const render = async (type: CanvasNodeType, data: Partial<CanvasNodeData>) => {
    const node = canvasNodeFactory.createNode(type, { x: 0, y: 0 }, data);
    await act(async () => root.render(<NodeActionToolbar node={node} />));
    return Array.from(container.querySelectorAll('button')).find((button) => button.textContent === i18n.t('nodeToolbar.continueFromImageShort'));
  };
  it.each([CANVAS_NODE_TYPES.exportImage, CANVAS_NODE_TYPES.upload])('shows the action on an available image: %s', async (type) => {
    expect(await render(type, { imageUrl: '/image.png' })).toBeTruthy();
  });
  it.each([
    { imageUrl: null }, { imageUrl: '/image.png', isGenerating: true }, { imageUrl: '/image.png', generationError: 'failed' },
  ])('hides the action on an unavailable result: %j', async (data) => {
    expect(await render(CANVAS_NODE_TYPES.exportImage, data)).toBeUndefined();
  });
  // Lower-priority actions live in the "More" menu; open it when the action is not inline.
  const findButton = (key: string) => {
    const find = () => Array.from(container.querySelectorAll('button')).find((button) => button.textContent === i18n.t(key));
    const more = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('nodeToolbar.more')}"]`);
    if (!find() && more && more.getAttribute('aria-expanded') !== 'true') act(() => more.click());
    return find();
  };
  it('offers image copy on uploads and passes the original image source to the application service', async () => {
    await render(CANVAS_NODE_TYPES.upload, { imageUrl: '/original.png', previewImageUrl: '/preview.jpg' });
    const button = findButton('nodeToolbar.copyImage')!;
    expect(button).toBeTruthy();
    await act(async () => button.click());
    expect(copy).toHaveBeenCalledWith('/original.png');
  });



  it.each(['zh', 'en'])('publishes the image reference intent in %s', async (language) => {
    await i18n.changeLanguage(language);
    const publish = vi.spyOn(canvasEventBus, 'publish');
    const node = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, { imageUrl: '/image.png' });
    await act(async () => root.render(<NodeActionToolbar node={node} />));
    const button = findButton('agent.toolbar.addToChat');
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    expect(publish).toHaveBeenCalledWith('agent/add-references', { nodeIds: [node.id] });
    expect(useAgentCanvasIndex.getState().referencedNodeIds.size).toBe(0);
  });

  it.each([
    { imageUrl: null },
    { imageUrl: '/image.png', isGenerating: true },
  ])('hides add to chat for unavailable images: %j', async (data) => {
    await render(CANVAS_NODE_TYPES.exportImage, data);
    expect(findButton('agent.toolbar.addToChat')).toBeUndefined();
    expect(findButton('agent.toolbar.addedToChat')).toBeUndefined();
  });

  it('reacts to the reference index and disables an already referenced node', async () => {
    const publish = vi.spyOn(canvasEventBus, 'publish');
    const node = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, { previewImageUrl: '/preview.jpg' });
    await act(async () => root.render(<NodeActionToolbar node={node} />));
    expect(findButton('agent.toolbar.addToChat')?.disabled).toBe(false);
    await act(async () => useAgentCanvasIndex.getState().setReferencedNodeIds([node.id]));
    const button = findButton('agent.toolbar.addedToChat');
    expect(button?.disabled).toBe(true);
    expect(findButton('agent.toolbar.addToChat')).toBeUndefined();
    await act(async () => button!.click());
    expect(publish).not.toHaveBeenCalled();
    await act(async () => useAgentCanvasIndex.getState().setReferencedNodeIds([]));
    expect(findButton('agent.toolbar.addToChat')?.disabled).toBe(false);
  });

  it('shows view conversation only for the indexed origin and publishes its node ID', async () => {
    const publish = vi.spyOn(canvasEventBus, 'publish');
    const node = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 });
    useAgentCanvasIndex.getState().setOriginNodeIds(['another-node']);
    await act(async () => root.render(<NodeActionToolbar node={node} />));
    expect(findButton('agent.toolbar.openConversation')).toBeUndefined();
    await act(async () => useAgentCanvasIndex.getState().setOriginNodeIds([node.id]));
    const button = findButton('agent.toolbar.openConversation');
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    expect(publish).toHaveBeenCalledWith('agent/open-origin', { nodeId: node.id });
    await act(async () => useAgentCanvasIndex.getState().setOriginNodeIds([]));
    expect(findButton('agent.toolbar.openConversation')).toBeUndefined();
  });

  const renderToolbar = async (type: CanvasNodeType, data: Partial<CanvasNodeData>) => {
    const node = canvasNodeFactory.createNode(type, { x: 0, y: 0 }, data);
    await act(async () => root.render(<NodeActionToolbar node={node} />));
    return node;
  };

  it('offers view and download for a ready 3D result and publishes the viewer intent', async () => {
    const publish = vi.spyOn(canvasEventBus, 'publish');
    await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
      modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
      requestedModelFormat: 'glb',
      completedAt: 1,
    });
    const viewButton = findButton('model3d.toolbar.view');
    expect(viewButton).toBeTruthy();
    await act(async () => viewButton!.click());
    expect(publish).toHaveBeenCalledWith('model3d-viewer/open', { nodeId: expect.any(String) });
    expect(findButton('nodeToolbar.download')).toBeTruthy();
  });

  it('creates a connected split node from the 3D result toolbar and hides the entry while generating', async () => {
    const node = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.model3dResult, { x: 120, y: 40 }, {
      modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
      relayJobId: 'relay-source-1',
      completedAt: 1,
    });
    useCanvasStore.getState().setCanvasData([node], []);
    await act(async () => root.render(<NodeActionToolbar node={node} />));
    const splitButton = findButton('model3d.toolbar.split');
    expect(splitButton).toBeTruthy();
    await act(async () => splitButton!.click());

    const splitNode = useCanvasStore.getState().nodes.find((item) => item.type === CANVAS_NODE_TYPES.model3dSplit)!;
    expect(splitNode).toBeTruthy();
    expect(splitNode.position.x).toBeGreaterThan(node.position.x);
    expect(useCanvasStore.getState().edges.find((edge) => edge.target === splitNode.id)?.source).toBe(node.id);

    useCanvasStore.getState().setCanvasData([], []);
    await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
      modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
      isGenerating: true,
      relayJobId: 'relay-source-2',
    });
    expect(findButton('model3d.toolbar.split')).toBeUndefined();
  });

  it('hides 3D view and download while generating or failed', async () => {
    await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
      modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
      isGenerating: true,
      relayJobId: 'relay-1',
    });
    expect(findButton('model3d.toolbar.view')).toBeUndefined();

    await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
      modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
      generationError: 'failed',
      generationErrorCode: 'upstream_failed',
      generationErrorRetryable: false,
    });
    expect(findButton('model3d.toolbar.view')).toBeUndefined();
  });

  const useMattingCatalog = () => {
    useManagedCatalogStore.getState().setModels([
      { public_model_id: 'matting-1', display_name: 'Matting', capability: 'image_matting', sort_order: 1, options: {} },
    ]);
  };

  it.each([CANVAS_NODE_TYPES.exportImage, CANVAS_NODE_TYPES.upload])('offers background removal on an available image: %s', async (type) => {
    useMattingCatalog();
    await renderToolbar(type, { imageUrl: '/projects/p1/uploads/a.png' });
    expect(findButton('nodeToolbar.removeBackground')).toBeTruthy();

    await renderToolbar(type, { imageUrl: '/projects/p1/uploads/a.png', isGenerating: true });
    expect(findButton('nodeToolbar.removeBackground')).toBeUndefined();

    await renderToolbar(type, { imageUrl: '/projects/p1/uploads/a.png', generationError: 'failed' });
    expect(findButton('nodeToolbar.removeBackground')).toBeUndefined();
  });

  it.each([CANVAS_NODE_TYPES.exportImage, CANVAS_NODE_TYPES.upload])('hides background removal when no image_matting model is configured: %s', async (type) => {
    useManagedCatalogStore.getState().setModels([
      { public_model_id: 'studio-3d', display_name: 'Studio 3D', capability: 'model3d', sort_order: 1, options: {} },
    ]);
    await renderToolbar(type, { imageUrl: '/projects/p1/uploads/a.png' });
    expect(findButton('nodeToolbar.removeBackground')).toBeUndefined();
  });

  it('submits background removal, disables repeat clicks while busy, and replaces the image in place without new nodes or edges', async () => {
    useMattingCatalog();
    matting.createNodeImagePreview.mockResolvedValue({
      previewImageUrl: '/projects/p1/images/preview.png',
      referenceImageUrl: '/projects/p1/images/reference.png',
      aspectRatio: '1:1',
    });
    let releasePoll: (() => void) | null = null;
    const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
    matting.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') {
        return { job_id: 'relay-m1', task: 'image_matting', status: 'running', error: null, recovery: null, result: null };
      }
      if (command === 'get_relay_job') {
        await pollGate;
        return {
          job_id: 'relay-m1', task: 'image_matting', status: 'succeeded', error: null, recovery: null,
          result: { files: [{ role: 'image', format: 'png', index: null, path: '/projects/p1/outputs/images/m1.png' }] },
        };
      }
      throw new Error(`unexpected invoke ${command}`);
    });
    const node = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([node], []);
    const keysBefore = Object.keys(node.data).sort();

    function Harness() {
      const current = useCanvasStore((state) => state.nodes.find((item) => item.id === node.id)!);
      return (
        <>
          <NodeActionToolbar node={current} />
          <UploadNode {...({ id: current.id, data: current.data as UploadImageNodeData, selected: true } as Parameters<typeof UploadNode>[0])} />
        </>
      );
    }
    await act(async () => root.render(<Harness />));

    const button = findButton('nodeToolbar.removeBackground')!;
    await act(async () => { button.click(); await Promise.resolve(); });

    // Busy state: button disabled, source node shows running status, repeat click does not re-submit.
    const runningBtn = findButton('nodeToolbar.removeBackgroundRunning')!;
    expect(runningBtn).toBeTruthy();
    expect(runningBtn.disabled).toBe(true);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(i18n.t('nodeToolbar.removeBackgroundRunning'));
    await act(async () => { runningBtn.click(); await Promise.resolve(); });
    expect(matting.invoke.mock.calls.filter(([cmd]) => cmd === 'submit_image_matting_job')).toHaveLength(1);

    // Remounting the toolbar while still in flight keeps the button disabled.
    await act(async () => root.render(<div />));
    await act(async () => root.render(<Harness />));
    expect(findButton('nodeToolbar.removeBackgroundRunning')?.disabled).toBe(true);

    await act(async () => { releasePoll!(); await Promise.resolve(); await Promise.resolve(); });

    expect(matting.invoke).toHaveBeenCalledWith('submit_image_matting_job', {
      req: expect.objectContaining({ public_model_id: 'matting-1', project_id: expect.any(String), image_path: '/projects/p1/uploads/a.png' }),
    });
    expect(useCanvasStore.getState().nodes).toHaveLength(1);
    expect(useCanvasStore.getState().edges).toHaveLength(0);
    const updated = useCanvasStore.getState().nodes[0];
    expect(updated.id).toBe(node.id);
    expect(updated.data.imageUrl).toBe('/projects/p1/outputs/images/m1.png');
    expect(updated.data.previewImageUrl).toBe('/projects/p1/outputs/images/m1.png');
    expect(updated.data.referenceImageUrl).toBe('/projects/p1/outputs/images/m1.png');
    expect(matting.createNodeImagePreview).not.toHaveBeenCalled();
    expect(Object.keys(updated.data).sort()).toEqual(keysBefore);
  });

  it('shows async background-removal failure on the source node even after the toolbar unmounts, dismisses on close, and adds no persistent fields', async () => {
    useMattingCatalog();
    let releasePoll: (() => void) | null = null;
    const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
    matting.invoke.mockImplementation(async (command: string) => {
      if (command === 'submit_image_matting_job') {
        return { job_id: 'relay-fail', task: 'image_matting', status: 'running', error: null, recovery: null, result: null };
      }
      if (command === 'get_relay_job') {
        await pollGate;
        return {
          job_id: 'relay-fail', task: 'image_matting', status: 'failed',
          error: { code: 'quota_exceeded', retryable: false },
          recovery: null, result: null,
        };
      }
      throw new Error(`unexpected invoke ${command}`);
    });
    const node = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, {
      imageUrl: '/projects/p1/uploads/a.png',
      aspectRatio: '1:1',
    });
    useCanvasStore.getState().setCanvasData([node], []);
    const serializedBefore = JSON.stringify(useCanvasStore.getState().nodes);

    function Harness({ showToolbar }: { showToolbar: boolean }) {
      const current = useCanvasStore((state) => state.nodes.find((item) => item.id === node.id)!);
      return (
        <>
          {showToolbar && <NodeActionToolbar node={current} />}
          <ImageNode {...({ id: current.id, type: current.type, data: current.data as ExportImageNodeData, selected: showToolbar } as Parameters<typeof ImageNode>[0])} />
        </>
      );
    }
    await act(async () => root.render(<Harness showToolbar />));

    { const target = findButton('nodeToolbar.removeBackground')!; await act(async () => { target.click(); await Promise.resolve(); }); }

    // Unmount toolbar (simulating deselection) before the async job fails.
    await act(async () => root.render(<Harness showToolbar={false} />));
    await act(async () => { releasePoll!(); await Promise.resolve(); await Promise.resolve(); });

    expect(container.querySelector('[role="alert"]')?.textContent)
      .toBe(i18n.t('nodeToolbar.removeBackgroundQuotaExceeded'));
    expect(JSON.stringify(useCanvasStore.getState().nodes)).toBe(serializedBefore);

    // Clicking close dismisses the in-memory error.
    const closeBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('common.close')}"]`)!;
    expect(closeBtn).toBeTruthy();
    await act(async () => { closeBtn.click(); });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('opens the format menu only when several formats or preset directories exist', async () => {
    await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
      modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
      requestedModelFormat: 'glb',
      completedAt: 1,
    });
    await act(async () => findButton('nodeToolbar.download')!.click());
    expect(document.body.querySelector('[role="menu"]')).toBeNull();

    await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
      modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
      requestedModelFormat: 'fbx',
      extraFiles: [{ format: 'fbx', path: '/projects/p1/outputs/models/model-a7f2c1.fbx' }],
      completedAt: 1,
    });
    await act(async () => findButton('nodeToolbar.download')!.click());
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(Array.from(menu!.querySelectorAll('[role="radio"]')).map((button) => button.textContent)).toEqual(['GLB', 'FBX']);
    // Portaled to the body and clamped inside the viewport.
    const anchor = menu!.parentElement!;
    const left = Number.parseFloat(anchor.style.left);
    const top = Number.parseFloat(anchor.style.top);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left).toBeLessThanOrEqual(window.innerWidth - 300);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top).toBeLessThanOrEqual(window.innerHeight - 220);
  });

  it('keeps the 3D download menu inside the viewport when the toolbar sits near the right edge', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 });
    try {
      await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
        modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
        requestedModelFormat: 'fbx',
        extraFiles: [{ format: 'fbx', path: '/projects/p1/outputs/models/model-a7f2c1.fbx' }],
        completedAt: 1,
      });
      await act(async () => {
        findButton('nodeToolbar.download')!.dispatchEvent(new MouseEvent('click', {
          bubbles: true, clientX: 980, clientY: 60,
        }));
      });
      const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
      expect(menu).not.toBeNull();
      const anchor = menu.parentElement!;
      expect(Number.parseFloat(anchor.style.left)).toBeLessThanOrEqual(1000 - 300);
      expect(Number.parseFloat(anchor.style.top)).toBeLessThanOrEqual(700 - 220);
      expect(container.contains(menu)).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
    }
  });

  it('saves the parts zip straight away when no preset directory is configured', async () => {
    await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
      resultKind: 'parts',
      requestedModelFormat: 'glb',
      parts: [
        { index: 0, path: '/projects/p1/outputs/models/part-1.glb' },
        { index: 1, path: '/projects/p1/outputs/models/part-2.glb' },
      ],
      completedAt: 1,
    });
    await act(async () => findButton('nodeToolbar.download')!.click());
    // Single artifact without presets -> direct save-as, no format menu.
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('shows the parts zip entry inside the menu when a preset directory exists', async () => {
    useSettingsStore.setState({ downloadPresetPaths: ['/presets/models'] });
    try {
      await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
        resultKind: 'parts',
        requestedModelFormat: 'glb',
        parts: [
          { index: 0, path: '/projects/p1/outputs/models/part-1.glb' },
          { index: 1, path: '/projects/p1/outputs/models/part-2.glb' },
        ],
        completedAt: 1,
      });
      await act(async () => findButton('nodeToolbar.download')!.click());
      const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
      expect(menu.textContent).toContain(i18n.t('model3d.download.allParts'));
      expect(menu.textContent).toContain('-parts.zip');
    } finally {
      useSettingsStore.setState({ downloadPresetPaths: [] });
    }
  });

  it('caps the 3D download menu to the viewport and dismisses on outside click or Escape with focus restored', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 });
    useSettingsStore.setState({
      downloadPresetPaths: Array.from({ length: 8 }, (_, index) => `/presets/models-${index + 1}`),
    });
    try {
      await renderToolbar(CANVAS_NODE_TYPES.model3dResult, {
        modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
        requestedModelFormat: 'fbx',
        extraFiles: [{ format: 'fbx', path: '/projects/p1/outputs/models/model-a7f2c1.fbx' }],
        completedAt: 1,
      });
      const downloadButton = findButton('nodeToolbar.download')!;
      const openMenu = async () => {
        await act(async () => {
          downloadButton.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 980, clientY: 660 }));
        });
        return document.body.querySelector<HTMLElement>('[role="menu"]')!;
      };

      const menu = await openMenu();
      expect(menu).not.toBeNull();
      const panel = menu.parentElement!;
      const top = Number.parseFloat(panel.style.top);
      const maxHeight = Number.parseFloat(panel.style.maxHeight);
      expect(maxHeight).toBeLessThanOrEqual(700 - top - 8);
      expect(panel.className).toContain('overflow-y-auto');
      expect(menu.className).toContain('overflow-y-auto');

      // Outside pointerdown closes and returns focus to the trigger.
      await act(async () => {
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      });
      expect(document.body.querySelector('[role="menu"]')).toBeNull();
      expect(document.activeElement).toBe(downloadButton);

      // Escape closes too and restores focus.
      await openMenu();
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.body.querySelector('[role="menu"]')).toBeNull();
      expect(document.activeElement).toBe(downloadButton);
    } finally {
      useSettingsStore.setState({ downloadPresetPaths: [] });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
    }
  });
});
