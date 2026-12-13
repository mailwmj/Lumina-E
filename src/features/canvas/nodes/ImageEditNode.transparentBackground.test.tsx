// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ImageJobInput } from '@/commands/ai';
import type { PublicModel } from '@/commands/managed';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { canvasNodeFactory } from '../application/canvasServices';
import { runImageGenerationNodes } from '../application/imageGenerationRun';
import { CANVAS_NODE_TYPES, type ImageEditNodeData } from '../domain/canvasNodes';
import { ImageEditNode } from './ImageEditNode';

const plainModel: PublicModel = {
  public_model_id: 'studio-rgb', capability: 'image', display_name: '普通模型', sort_order: 2,
};
const alphaModel: PublicModel = {
  public_model_id: 'studio-alpha', capability: 'image', display_name: '透明模型', sort_order: 1,
  options: { aspect_ratios: ['16:9'], resolutions: ['2K'], supports_transparent_background: true },
};
const switchSelector = 'button[role="switch"][aria-label="透明背景"]';
const submitted: ImageJobInput[] = [];
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let sourceId: string;
let onSubmit: (() => void) | undefined;

function Harness() {
  const node = useCanvasStore((state) => state.nodes.find((item) => item.id === sourceId)!);
  const props = {
    id: node.id,
    type: node.type,
    data: node.data,
    width: 520,
    height: 320,
    selected: false,
  } as ComponentProps<typeof ImageEditNode>;
  return <ImageEditNode {...props} />;
}

async function clickButton(text: string, scope: ParentNode = container) {
  const button = [...scope.querySelectorAll('button')].find((item) => item.textContent?.includes(text));
  expect(button).toBeDefined();
  await act(() => button!.click());
}

async function clickGenerate() {
  const called = new Promise<void>((resolve) => { onSubmit = resolve; });
  await act(async () => {
    await clickButton(i18n.t('canvas.generate'));
    await called;
  });
}

const currentData = () => useCanvasStore.getState().nodes[0].data as ImageEditNodeData;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('isTauri', true);
  mockIPC((cmd, args) => {
    if (cmd === 'submit_generate_image_job') {
      submitted.push((args as { input: ImageJobInput }).input);
      onSubmit?.();
      onSubmit = undefined;
      return `job-${submitted.length}`;
    }
    return null;
  });
  submitted.length = 0;
  onSubmit = undefined;
  await i18n.changeLanguage('zh');
  useManagedCatalogStore.getState().setModels([alphaModel, plainModel]);
  useProjectStore.setState({ currentProjectId: 'test-project' });
  const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
    model: alphaModel.public_model_id,
    prompt: 'Two flowers',
  });
  sourceId = source.id;
  useCanvasStore.getState().setCanvasData([source], []);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(() => root.render(<ReactFlowProvider><Harness /></ReactFlowProvider>));
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  useCanvasStore.getState().setCanvasData([], []);
  useManagedCatalogStore.getState().clear();
  useProjectStore.setState({ currentProjectId: null, currentProject: null });
  useSettingsStore.setState({ lastImageModelSelection: null });
  clearMocks();
  vi.unstubAllGlobals();
});

it('sends the node switch, resets it in the model change and keeps it out of new node defaults', async () => {
  const remembered = useSettingsStore.getState().lastImageGenerationOptions;
  await clickButton('2K');
  const toggle = document.querySelector<HTMLButtonElement>(switchSelector)!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(toggle.closest('div')?.nextElementSibling).toBeNull();
  await act(() => toggle.click());
  expect(currentData().transparentBackground).toBe(true);
  expect(useSettingsStore.getState().lastImageGenerationOptions).toBe(remembered);
  const params = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('2K'))!;
  expect([...params.querySelectorAll('span')].map((span) => span.textContent)).toEqual(['16:9', '· 2K', '· 透明']);
  expect(canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }).data.transparentBackground).toBe(false);

  await clickGenerate();
  expect(submitted[0]).toMatchObject({ public_model_id: 'studio-alpha', transparent_background: true });
  expect(submitted[0]).not.toHaveProperty('extra_params');

  await clickButton(alphaModel.display_name);
  await clickButton(plainModel.display_name, document);
  expect(currentData()).toMatchObject({ model: 'studio-rgb', transparentBackground: false });
  await clickButton('2K');
  expect(document.querySelector(switchSelector)).toBeNull();
  await clickGenerate();
  expect(submitted[1]).toMatchObject({ public_model_id: 'studio-rgb', transparent_background: false });

  await clickButton(plainModel.display_name);
  await clickButton(alphaModel.display_name, document);
  await clickButton('2K');
  expect(document.querySelector(switchSelector)?.getAttribute('aria-checked')).toBe('false');
  expect(container.textContent).not.toContain('· 透明');
});

it('uses the current catalog capability without rewriting the saved switch', async () => {
  await clickButton('2K');
  await act(() => document.querySelector<HTMLButtonElement>(switchSelector)!.click());
  await act(() => useManagedCatalogStore.getState().setModels([
    { ...alphaModel, options: { aspect_ratios: ['16:9'], resolutions: ['2K'] } }, plainModel,
  ]));
  expect(document.querySelector(switchSelector)).toBeNull();
  expect(container.textContent).not.toContain('· 透明');
  expect(currentData().transparentBackground).toBe(true);
  await clickGenerate();
  expect(submitted[0].transparent_background).toBe(false);

  await act(() => useManagedCatalogStore.getState().setModels([alphaModel, plainModel]));
  expect(document.querySelector(switchSelector)?.getAttribute('aria-checked')).toBe('true');
  // Batch execution is the runner used by the Agent tools for existing nodes.
  await act(async () => { await runImageGenerationNodes([sourceId]); });
  expect(submitted[1].transparent_background).toBe(true);
});
