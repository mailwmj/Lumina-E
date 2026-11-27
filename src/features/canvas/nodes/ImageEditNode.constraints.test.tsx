// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicModel } from '@/commands/managed';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { canvasNodeFactory } from '../application/canvasServices';
import { CANVAS_NODE_TYPES, type ImageEditNodeData } from '../domain/canvasNodes';
import { ImageEditNode } from './ImageEditNode';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
}));

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  Handle: () => null,
  useReactFlow: () => ({}),
  useUpdateNodeInternals: () => vi.fn(),
}));
vi.mock('../ui/CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('../ui/NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));
vi.mock('../ui/ImageReferencePromptInput', () => ({ ImageReferencePromptInput: () => null }));

const multiRatioEditModel: PublicModel = {
  public_model_id: 'studio-multi',
  display_name: '影棚多比例',
  capability: 'image',
  sort_order: 1,
  supports_edit: true,
  max_reference_images: 1,
  options: {
    aspect_ratios: ['1:1', '16:9'],
    resolutions: ['1K', '2K', '4K'],
    default_aspect_ratio: '16:9',
    default_resolution: '2K',
  },
};

const squareOnlyNoEditModel: PublicModel = {
  public_model_id: 'studio-square-no-edit',
  display_name: '影棚仅文生正方',
  capability: 'image',
  sort_order: 2,
  supports_edit: false,
  options: {
    aspect_ratios: ['1:1'],
    resolutions: ['1K'],
    default_aspect_ratio: '1:1',
    default_resolution: '1K',
  },
};

describe('ImageEditNode model constraints and per-model options', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    await i18n.changeLanguage('zh');
    useManagedCatalogStore.getState().setModels([multiRatioEditModel, squareOnlyNoEditModel]);
    useProjectStore.setState({
      currentProjectId: 'proj-1',
      currentProject: {
        id: 'proj-1',
        name: 'P1',
        nodes: [],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
        history: { past: [], future: [] },
        nodeCount: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    });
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

  async function renderNode(
    nodeOverrides: Partial<ImageEditNodeData>,
    referenceCount = 0
  ) {
    const source = canvasNodeFactory.createNode(
      CANVAS_NODE_TYPES.imageEdit,
      { x: 0, y: 0 },
      {
        prompt: 'A quiet studio portrait',
        outputCount: 1,
        ...nodeOverrides,
      }
    );
    const uploads = Array.from({ length: referenceCount }, (_, idx) =>
      canvasNodeFactory.createNode(
        CANVAS_NODE_TYPES.upload,
        { x: -300, y: idx * 120 },
        { imageUrl: `/tmp/ref-${idx + 1}.png`, previewImageUrl: `/tmp/ref-${idx + 1}.png` }
      )
    );
    const edges = uploads.map((upload, idx) => ({
      id: `edge-ref-${idx + 1}`,
      source: upload.id,
      target: source.id,
    }));
    useCanvasStore.getState().setCanvasData([...uploads, source], edges);

    function Harness() {
      const node = useCanvasStore((state) => state.nodes.find((item) => item.id === source.id)!);
      return (
        <ImageEditNode
          {...({ id: source.id, data: node.data as ImageEditNodeData } as Parameters<typeof ImageEditNode>[0])}
        />
      );
    }

    await act(async () => root.render(<Harness />));
    return { source, uploads, edges };
  }

  function findGenerateButton() {
    return Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes(i18n.t('canvas.generate'))
    )!;
  }

  it('disables generate and shows hint when supports_edit=false has a connected reference image', async () => {
    await renderNode({ model: 'studio-square-no-edit', requestAspectRatio: '1:1', size: '1K' }, 1);

    const generateButton = findGenerateButton();
    expect(generateButton.disabled).toBe(true);
    expect(container.textContent).toContain(i18n.t('node.imageEdit.editUnsupported'));

    await act(async () => generateButton.click());
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it('disables generate and shows hint when connected references exceed max_reference_images', async () => {
    await renderNode({ model: 'studio-multi', requestAspectRatio: '16:9', size: '2K' }, 2);

    const generateButton = findGenerateButton();
    expect(generateButton.disabled).toBe(true);
    expect(container.textContent).toContain(
      i18n.t('node.imageEdit.maxReferenceImagesExceeded', { max: 1 })
    );
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it('offers only 1:1 and 1K for a 1:1-only model and falls back when switching from a 16:9/4K model', async () => {
    const { source } = await renderNode({
      model: 'studio-multi',
      requestAspectRatio: '16:9',
      size: '4K',
    });

    // Open model dropdown and switch to studio-square-no-edit
    const modelTrigger = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('影棚多比例')
    )!;
    expect(modelTrigger).toBeTruthy();
    await act(async () => modelTrigger.click());

    const targetOption = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('影棚仅文生正方')
    ) as HTMLButtonElement;
    expect(targetOption).toBeTruthy();
    await act(async () => targetOption.click());

    const updatedData = useCanvasStore
      .getState()
      .nodes.find((n) => n.id === source.id)?.data as ImageEditNodeData;
    expect(updatedData.model).toBe('studio-square-no-edit');
    expect(updatedData.requestAspectRatio).toBe('1:1');
    expect(updatedData.size).toBe('1K');

    // Open params popover and inspect offered aspect ratio and resolution radios
    const paramsTrigger = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('1:1') && btn.textContent?.includes('1K')
    )!;
    expect(paramsTrigger).toBeTruthy();
    await act(async () => paramsTrigger.click());

    const aspectGroup = document.body.querySelector(
      `[role="radiogroup"][aria-label="${i18n.t('modelParams.aspectRatio')}"]`
    )!;
    const aspectLabels = Array.from(aspectGroup.querySelectorAll('[role="radio"]')).map((el) =>
      el.textContent?.trim()
    );
    expect(aspectLabels).toEqual(['1:1']);

    const qualityGroup = document.body.querySelector(
      `[role="radiogroup"][aria-label="${i18n.t('modelParams.quality')}"]`
    )!;
    const qualityLabels = Array.from(qualityGroup.querySelectorAll('[role="radio"]')).map((el) =>
      el.textContent?.trim()
    );
    expect(qualityLabels).toEqual(['1K']);
  });
});
