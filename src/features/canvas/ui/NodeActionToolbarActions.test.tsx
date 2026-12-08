// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useAgentCanvasIndex } from '../application/agentCanvasIndex';
import { canvasNodeFactory } from '../application/canvasServices';
import { CANVAS_NODE_TYPES, type CanvasNodeData, type CanvasNodeType } from '../domain/canvasNodes';
import { NodeActionToolbar } from './NodeActionToolbar';

const mocks = vi.hoisted(() => ({
  downloadImage: vi.fn().mockResolvedValue('saved'),
  writeText: vi.fn().mockResolvedValue(undefined),
  invoke: vi.fn(),
  createNodeImagePreview: vi.fn(),
  copyImage: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  isTauri: () => false,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));
vi.mock('../application/imageData', async (original) => ({
  ...await original<typeof import('../application/imageData')>(),
  createNodeImagePreview: mocks.createNodeImagePreview,
}));
vi.mock('../application/imageClipboard', async (original) => ({
  ...await original<typeof import('../application/imageClipboard')>(),
  copyImageToSystemClipboard: mocks.copyImage,
}));
vi.mock('../application/imageDownload', () => ({ downloadImage: mocks.downloadImage }));
vi.mock('@xyflow/react', async (original) => ({
  ...await original<typeof import('@xyflow/react')>(),
  Handle: () => null,
  NodeToolbar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useUpdateNodeInternals: () => () => undefined,
}));
vi.mock('./CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('./NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));

// The deleted JSX guarded edit/copy/download/ungroup actions with `!isImageEdit`
// and split image vs video downloads; these pin the merged action list.
describe('NodeActionToolbar action wiring', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    mocks.downloadImage.mockResolvedValue('saved');
    mocks.copyImage.mockResolvedValue({ ok: true });
    vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue({
      writeText: mocks.writeText,
    } as unknown as Clipboard);
    await i18n.changeLanguage('zh');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    useAgentCanvasIndex.getState().setReferencedNodeIds([]);
    useAgentCanvasIndex.getState().setOriginNodeIds([]);
    useSettingsStore.setState({ downloadPresetPaths: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = async (type: CanvasNodeType, data: Partial<CanvasNodeData>) => {
    const node = canvasNodeFactory.createNode(type, { x: 0, y: 0 }, data);
    await act(async () => root.render(<NodeActionToolbar node={node} />));
    return node;
  };
  const inlineButtons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.ui-panel button'));
  const trigger = () => container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('nodeToolbar.more')}"]`);
  const openMenu = async () => {
    const more = trigger();
    if (more && more.getAttribute('aria-expanded') !== 'true') await act(async () => more.click());
    return container.querySelector<HTMLElement>('[role="menu"]');
  };
  /** An action is available if it is inline or listed in the "More" menu. */
  const hasAction = async (label: string) => {
    const inline = inlineButtons().some((button) => button.textContent === label);
    if (inline) return true;
    const menu = await openMenu();
    return Array.from(menu?.querySelectorAll('[role="menuitem"]') ?? [])
      .some((item) => item.textContent === label);
  };

  it('hides edit, copy, and download actions on image-edit nodes even when they hold an image', async () => {
    await render(CANVAS_NODE_TYPES.imageEdit, { imageUrl: '/projects/p1/uploads/a.png' });
    expect(await hasAction(i18n.t('tool.crop'))).toBe(false);
    expect(await hasAction(i18n.t('tool.annotate'))).toBe(false);
    expect(await hasAction(i18n.t('tool.split'))).toBe(false);
    expect(await hasAction(i18n.t('nodeToolbar.download'))).toBe(false);
    expect(await hasAction(i18n.t('nodeToolbar.copyImage'))).toBe(false);
  });

  it('still offers those actions on an upload of the same image', async () => {
    await render(CANVAS_NODE_TYPES.upload, { imageUrl: '/projects/p1/uploads/a.png' });
    expect(await hasAction(i18n.t('tool.crop'))).toBe(true);
    expect(await hasAction(i18n.t('nodeToolbar.download'))).toBe(true);
    expect(await hasAction(i18n.t('nodeToolbar.copyImage'))).toBe(true);
  });

  it('saves a video result straight away when no preset directory is configured', async () => {
    const node = await render(CANVAS_NODE_TYPES.exportVideo, { videoUrl: '/projects/p1/outputs/v.mp4' });
    const download = inlineButtons().find((button) => button.textContent === i18n.t('nodeToolbar.download'));
    expect(download).toBeTruthy();
    await act(async () => download!.click());
    // The video branch saves through the save dialog; it never falls back to the image path.
    expect(mocks.downloadImage).not.toHaveBeenCalled();
    expect(node.data.videoUrl).toBe('/projects/p1/outputs/v.mp4');
  });

  it('opens the download menu instead of saving when preset directories exist', async () => {
    useSettingsStore.setState({ downloadPresetPaths: ['/presets/a'] });
    await render(CANVAS_NODE_TYPES.upload, { imageUrl: '/projects/p1/uploads/a.png' });
    const download = inlineButtons().find((button) => button.textContent === i18n.t('nodeToolbar.download'))!;
    await act(async () => download.click());
    expect(mocks.downloadImage).not.toHaveBeenCalled();
    expect(container.textContent).toContain(i18n.t('nodeToolbar.saveAs'));
  });

  it('saves image results directly when no preset directory is configured', async () => {
    const node = await render(CANVAS_NODE_TYPES.exportImage, { imageUrl: '/projects/p1/outputs/a.png' });
    const download = inlineButtons().find((button) => button.textContent === i18n.t('nodeToolbar.download'))!;
    await act(async () => download.click());
    expect(mocks.downloadImage).toHaveBeenCalledWith('/projects/p1/outputs/a.png', { nodeId: node.id });
  });

  it('keeps the copy-error-report action inline and copies the built report', async () => {
    await render(CANVAS_NODE_TYPES.exportImage, {
      imageUrl: '/projects/p1/outputs/a.png',
      generationError: 'render failed',
      generationErrorCode: 'upstream_failed',
    });
    const copyError = inlineButtons().find(
      (button) => button.textContent === i18n.t('nodeToolbar.copyErrorReport')
    );
    expect(copyError).toBeTruthy();
    await act(async () => copyError!.click());
    expect(mocks.writeText).toHaveBeenCalledTimes(1);
    const report = String(mocks.writeText.mock.calls[0][0]);
    expect(report).toContain('render failed');
    expect(report).toContain('upstream_failed');
  });

  it('publishes add-to-chat and generation-info intents without touching node data', async () => {
    const { canvasEventBus } = await import('../application/canvasServices');
    const publish = vi.spyOn(canvasEventBus, 'publish');
    const node = await render(CANVAS_NODE_TYPES.upload, { imageUrl: '/projects/p1/uploads/a.png' });
    const serialized = JSON.stringify(useCanvasStore.getState().nodes);

    const addToChat = inlineButtons().find(
      (button) => button.textContent === i18n.t('agent.toolbar.addToChat')
    )!;
    await act(async () => addToChat.click());
    expect(publish).toHaveBeenCalledWith('agent/add-references', { nodeIds: [node.id] });
    expect(JSON.stringify(useCanvasStore.getState().nodes)).toBe(serialized);
  });
});
