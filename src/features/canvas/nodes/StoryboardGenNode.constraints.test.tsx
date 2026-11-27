// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicModel } from '@/commands/managed';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { canvasNodeFactory } from '../application/canvasServices';
import { CANVAS_NODE_TYPES, type StoryboardGenNodeData } from '../domain/canvasNodes';
import { StoryboardGenNode } from './StoryboardGenNode';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
}));
vi.mock('../ui/CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('../ui/NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));

const multiModel: PublicModel = {
  public_model_id: 'studio-sb-multi',
  display_name: '分镜多比例',
  capability: 'image',
  sort_order: 1,
  supports_edit: true,
  max_reference_images: 2,
  options: {
    aspect_ratios: ['1:1', '16:9'],
    resolutions: ['1K', '2K', '4K'],
    default_aspect_ratio: '16:9',
    default_resolution: '2K',
  },
};

const noEditSquareModel: PublicModel = {
  public_model_id: 'studio-sb-no-edit',
  display_name: '分镜不可编辑',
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

describe('StoryboardGenNode model constraints and per-model options', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    await i18n.changeLanguage('zh');
    useManagedCatalogStore.getState().setModels([multiModel, noEditSquareModel]);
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

  async function renderStoryboard(
    overrides: Partial<StoryboardGenNodeData>,
    referenceCount = 0
  ) {
    const node = canvasNodeFactory.createNode(
      CANVAS_NODE_TYPES.storyboardGen,
      { x: 0, y: 0 },
      {
        gridRows: 1,
        gridCols: 2,
        frames: [
          { id: 'f1', description: 'Opening shot', referenceIndex: null },
          { id: 'f2', description: 'Close up', referenceIndex: null },
        ],
        ...overrides,
      }
    );
    const uploads = Array.from({ length: referenceCount }, (_, idx) =>
      canvasNodeFactory.createNode(
        CANVAS_NODE_TYPES.upload,
        { x: -300, y: idx * 120 },
        { imageUrl: `/tmp/sb-ref-${idx + 1}.png`, previewImageUrl: `/tmp/sb-ref-${idx + 1}.png` }
      )
    );
    const edges = uploads.map((upload, idx) => ({
      id: `sb-edge-${idx + 1}`,
      source: upload.id,
      target: node.id,
    }));
    useCanvasStore.getState().setCanvasData([...uploads, node], edges);

    function Harness() {
      const current = useCanvasStore((state) => state.nodes.find((n) => n.id === node.id)!);
      return (
        <ReactFlowProvider>
          <StoryboardGenNode id={node.id} data={current.data as StoryboardGenNodeData} />
        </ReactFlowProvider>
      );
    }

    await act(async () => root.render(<Harness />));
    return node;
  }

  function findGenerateButton() {
    return Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes(i18n.t('canvas.generate'))
    )!;
  }

  it('disables generate and shows hint when supports_edit=false', async () => {
    await renderStoryboard({ model: 'studio-sb-no-edit', requestAspectRatio: '1:1', size: '1K' }, 0);

    expect(findGenerateButton().disabled).toBe(true);
    expect(container.textContent).toContain(i18n.t('node.storyboardGen.editUnsupported'));
  });

  it('disables generate when incoming images plus grid guide exceed max_reference_images', async () => {
    await renderStoryboard({ model: 'studio-sb-multi', requestAspectRatio: '16:9', size: '2K' }, 2);

    expect(findGenerateButton().disabled).toBe(true);
    expect(container.textContent).toContain(
      i18n.t('node.storyboardGen.maxReferenceImagesExceeded', { max: 2 })
    );
  });

  it('falls back ratio and resolution to model defaults on switch and exposes only model options', async () => {
    const node = await renderStoryboard({
      model: 'studio-sb-multi',
      requestAspectRatio: '16:9',
      size: '4K',
    });

    const modelTrigger = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('分镜多比例')
    )!;
    await act(async () => modelTrigger.click());

    const option = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('分镜不可编辑')
    ) as HTMLButtonElement;
    await act(async () => option.click());

    const updated = useCanvasStore
      .getState()
      .nodes.find((n) => n.id === node.id)?.data as StoryboardGenNodeData;
    expect(updated.requestAspectRatio).toBe('1:1');
    expect(updated.size).toBe('1K');

    const paramsTrigger = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('1:1') && btn.textContent?.includes('1K')
    )!;
    await act(async () => paramsTrigger.click());

    const aspectGroup = document.body.querySelector(
      `[role="radiogroup"][aria-label="${i18n.t('modelParams.aspectRatio')}"]`
    )!;
    expect(
      Array.from(aspectGroup.querySelectorAll('[role="radio"]')).map((el) => el.textContent?.trim())
    ).toEqual(['1:1']);
  });
});
