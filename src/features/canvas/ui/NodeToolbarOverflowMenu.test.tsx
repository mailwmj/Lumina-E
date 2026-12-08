// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { useAgentCanvasIndex } from '../application/agentCanvasIndex';
import { canvasEventBus, canvasNodeFactory } from '../application/canvasServices';
import { CANVAS_NODE_TYPES, type ImageGenerationRecord } from '../domain/canvasNodes';
import { NodeActionToolbar } from './NodeActionToolbar';
import { NodeToolbarOverflowMenu, type NodeToolbarAction } from './NodeToolbarOverflowMenu';
import type { NodeToolbarActionId } from './nodeToolbarConfig';

const mocks = vi.hoisted(() => ({
  copyImage: vi.fn().mockResolvedValue({ ok: true }),
  invoke: vi.fn(),
  createNodeImagePreview: vi.fn(),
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
vi.mock('@xyflow/react', async (original) => ({
  ...await original<typeof import('@xyflow/react')>(),
  Handle: () => null,
  NodeToolbar: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="rf-toolbar" className={className}>{children}</div>
  ),
  useUpdateNodeInternals: () => () => undefined,
}));
vi.mock('./CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('./NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));

const action = (
  id: NodeToolbarActionId,
  label: string,
  extra: Partial<NodeToolbarAction> = {}
): NodeToolbarAction => ({
  id,
  label,
  icon: null,
  onSelect: vi.fn(),
  ...extra,
});

const disabledItem = action('copyErrorReport', '复制错误报告', { disabled: true });
const plainItem = action('continueFromImage', '继续生成');
const cropItem = action('crop', '裁剪');
const copyItem = action('copyImage', '复制图片', { keepMenuOpen: true });
const dangerItem = action('ungroup', '取消分组', { danger: true });

// Every section boundary becomes one divider line.
const sections = [[disabledItem, plainItem], [cropItem], [copyItem], [dangerItem]];

describe('NodeToolbarOverflowMenu', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    mocks.copyImage.mockResolvedValue({ ok: true });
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const renderMenu = async (menuSections: NodeToolbarAction[][] = sections) => {
    await act(async () => root.render(<NodeToolbarOverflowMenu sections={menuSections} triggerClassName="h-8" />));
  };
  const trigger = () => container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('nodeToolbar.more')}"]`)!;
  const menu = () => container.querySelector<HTMLElement>('[role="menu"]');
  const items = () => Array.from(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  const labels = () => items().map((item) => item.textContent);
  const open = async () => {
    await act(async () => trigger().click());
    return menu()!;
  };
  const press = async (key: string) => {
    await act(async () => {
      menu()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
  };

  it('opens a menu with one item per action and a divider between sections', async () => {
    await renderMenu();
    expect(menu()).toBeNull();
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');

    await open();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(labels()).toEqual(['复制错误报告', '继续生成', '裁剪', '复制图片', '取消分组']);
    expect(menu()!.querySelectorAll('[role="separator"]')).toHaveLength(sections.length - 1);
  });

  it('focuses the first enabled item and cycles focus with the arrow keys', async () => {
    await renderMenu();
    await open();

    // The disabled leading item is skipped.
    expect(document.activeElement).toBe(items()[1]);

    await press('ArrowDown');
    expect(document.activeElement).toBe(items()[2]);
    await press('ArrowDown');
    await press('ArrowDown');
    expect(document.activeElement).toBe(items()[4]);
    // Wraps forward to the first enabled item.
    await press('ArrowDown');
    expect(document.activeElement).toBe(items()[1]);
    // Wraps backward over the disabled item.
    await press('ArrowUp');
    expect(document.activeElement).toBe(items()[4]);
  });

  it('closes on Escape and hands focus back to the trigger', async () => {
    await renderMenu();
    await open();
    expect(menu()).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('closes on an outside pointerdown but stays open for a click inside the menu', async () => {
    await renderMenu();
    await open();

    await act(async () => {
      items()[2].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    expect(menu()).not.toBeNull();

    await act(async () => {
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    expect(menu()).toBeNull();
  });

  it('runs a plain action and closes the menu afterwards', async () => {
    await renderMenu();
    await open();

    await act(async () => items()[2].click());
    expect(cropItem.onSelect).toHaveBeenCalledTimes(1);
    expect(menu()).toBeNull();
    // Keyboard users keep their place: focus returns to the trigger, as on Escape.
    expect(document.activeElement).toBe(trigger());
  });

  it('opens from the trigger with ArrowDown and focuses the first enabled item', async () => {
    await renderMenu();
    await act(async () => {
      trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(items()[1]);
  });

  it('keeps the menu open after a copy action so its feedback stays visible', async () => {
    await renderMenu();
    await open();

    await act(async () => items()[3].click());
    expect(copyItem.onSelect).toHaveBeenCalledTimes(1);
    expect(menu()).not.toBeNull();
  });

  it('never fires a disabled item', async () => {
    await renderMenu();
    await open();

    await act(async () => items()[0].click());
    expect(disabledItem.onSelect).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });
});

const record: ImageGenerationRecord = {
  prompt: 'a prompt',
  displayPrompt: 'a prompt',
  modelId: 'model-1',
  modelName: 'Model',
  providerName: 'Provider',
  size: '4K',
  requestAspectRatio: 'auto',
  resolvedAspectRatio: '1:1',
  outputCount: 1,
  referenceImageCount: 0,
  extraParams: {},
  createdAt: 1,
};

describe('image result toolbar distribution', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    mocks.copyImage.mockResolvedValue({ ok: true });
    await i18n.changeLanguage('zh');
    useManagedCatalogStore.getState().setModels([
      { public_model_id: 'matting-1', display_name: 'Matting', capability: 'image_matting', sort_order: 1, options: {} },
    ]);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const renderImageResult = async () => {
    const node = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, {
      imageUrl: '/projects/p1/outputs/result.png',
      generationRecord: record,
    });
    await act(async () => root.render(<NodeActionToolbar node={node} />));
    return node;
  };
  const panelButtons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.ui-panel button'));
  const menu = () => container.querySelector<HTMLElement>('[role="menu"]');
  const menuItems = () => Array.from(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  const menuLabels = () => menuItems().map((item) => item.textContent);

  it('keeps three actions inline and moves the rest into a sectioned "More" menu', async () => {
    await renderImageResult();

    expect(container.querySelector('[data-testid="rf-toolbar"]')?.className).toContain('node-toolbar-enter');
    expect(panelButtons().map((button) => button.textContent)).toEqual([
      i18n.t('nodeToolbar.continueFromImageShort'),
      i18n.t('agent.toolbar.addToChat'),
      i18n.t('nodeToolbar.download'),
      '',
    ]);
    const trigger = panelButtons()[3];
    expect(trigger.getAttribute('aria-label')).toBe(i18n.t('nodeToolbar.more'));

    await act(async () => trigger.click());
    expect(menuLabels()).toEqual([
      i18n.t('tool.crop'),
      i18n.t('tool.annotate'),
      i18n.t('tool.split'),
      i18n.t('nodeToolbar.removeBackground'),
      i18n.t('nodeToolbar.copyImage'),
      i18n.t('generationRecord.title'),
    ]);
    // 编辑 | 复制 | 信息
    expect(menu()!.querySelectorAll('[role="separator"]')).toHaveLength(2);
  });

  it('keeps the menu open after copying the image and closes it after opening generation info', async () => {
    const publish = vi.spyOn(canvasEventBus, 'publish');
    const node = await renderImageResult();
    await act(async () => panelButtons()[3].click());

    const copyItem = menuItems().find((item) => item.textContent === i18n.t('nodeToolbar.copyImage'))!;
    await act(async () => copyItem.click());
    expect(mocks.copyImage).toHaveBeenCalledWith('/projects/p1/outputs/result.png');
    expect(menu()).not.toBeNull();
    expect(menuItems().some((item) => item.textContent === i18n.t('nodeToolbar.copied'))).toBe(true);

    const infoItem = menuItems().find((item) => item.textContent === i18n.t('generationRecord.title'))!;
    await act(async () => infoItem.click());
    expect(publish).toHaveBeenCalledWith('generation-record/open', { nodeId: node.id });
    expect(menu()).toBeNull();
  });
});
