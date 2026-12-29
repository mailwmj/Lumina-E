// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { canvasNodeFactory } from '../application/canvasServices';
import { CANVAS_NODE_TYPES, type ImageEditNodeData, type ExportImageNodeData } from '../domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { ImageEditNode } from './ImageEditNode';
import { ImageGenerationFailureActions } from '../ui/ImageGenerationFailureActions';

const mocks = vi.hoisted(() => ({
  showErrorDialog: vi.fn(), submit: vi.fn(), updateInternals: vi.fn(),
}));
vi.mock('@xyflow/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  Handle: () => null,
  useReactFlow: () => ({}),
  useUpdateNodeInternals: () => mocks.updateInternals,
}));
vi.mock('../ui/CanvasHandle', () => ({ CanvasHandle: () => null }));
vi.mock('../ui/NodeResizeHandle', () => ({ NodeResizeHandle: () => null }));
vi.mock('../ui/ModelParamsControls', () => ({ ModelParamsControls: () => null }));
vi.mock('../ui/ImageReferencePromptInput', () => ({ ImageReferencePromptInput: () => null }));
vi.mock('../application/errorDialog', async (importOriginal) => ({
  ...await importOriginal<typeof import('../application/errorDialog')>(),
  showErrorDialog: mocks.showErrorDialog,
}));
vi.mock('../application/canvasServices', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../application/canvasServices')>();
  return { ...actual, canvasAiGateway: { ...actual.canvasAiGateway,
    submitGenerateImageJobs: mocks.submit,
  } };
});

describe('image generation error presentation', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    await i18n.changeLanguage('zh');
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'studio-image-v1',
      display_name: '影棚模型',
      capability: 'image',
      sort_order: 1,
      supports_edit: true,
      max_reference_images: 4,
      options: {
        aspect_ratios: ['1:1', '16:9'],
        resolutions: ['1K', '2K'],
        default_aspect_ratio: '1:1',
        default_resolution: '1K',
      },
    }]);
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

  async function renderSource(prompt: string) {
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt, model: 'studio-image-v1', requestAspectRatio: '1:1', size: '1K', outputCount: 1,
    });
    useCanvasStore.getState().setCanvasData([source], []);
    function Source() {
      const node = useCanvasStore((state) => state.nodes.find((item) => item.id === source.id)!);
      return <ImageEditNode {...({ id: source.id, data: node.data as ImageEditNodeData } as Parameters<typeof ImageEditNode>[0])} />;
    }
    await act(async () => root.render(<Source />));
    return source;
  }

  async function clickGenerate() {
    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === i18n.t('canvas.generate'))!;
    expect(button).toBeTruthy();
    await act(async () => button.click());
  }

  it('distinguishes the initial web catalog load from failure and an empty result', async () => {
    vi.stubEnv('MODE', 'web');
    const catalog = useManagedCatalogStore;
    const button = (label: string) => Array.from(container.querySelectorAll('button'))
      .find(item => item.textContent === label);
    try {
      catalog.getState().clear();
      await renderSource('森林');
      expect(button('加载模型中')?.disabled).toBe(true);
      await act(() => catalog.setState({ loading: true }));
      expect(button('加载模型中')?.disabled).toBe(true);
      expect(button(i18n.t('canvas.generate'))?.disabled).toBe(true);

      await act(() => catalog.setState({ loading: false, error: { code: 'upstream_error', retryable: true } }));
      expect(button('加载模型中')).toBeUndefined();
      expect(button('暂无可用模型')?.disabled).toBe(true);

      await act(() => catalog.getState().replaceLiveCatalog({ mode: 'live', items: [], expiresAt: '2030-01-01T00:00:00Z' }));
      expect(button('暂无可用模型')?.disabled).toBe(true);
      expect(button(i18n.t('canvas.generate'))?.disabled).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports an ungenerated web image reference as waiting without submitting', async () => {
    vi.stubEnv('MODE', 'web');
    try {
      const target = await renderSource('森林');
      await act(async () => {
        const canvas = useCanvasStore.getState();
        const image = canvas.addNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 });
        canvas.addEdge(image, target.id);
      });
      await clickGenerate();
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(container.querySelector('[role=alert]')).toBeNull();
      expect(container.querySelector('[role=status]')?.textContent).toBe(i18n.t('node.videoGen.validation.media_url_required'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('shows an empty-prompt error inline without a dialog and clears it when input changes', async () => {
    const source = await renderSource('');
    await clickGenerate();
    expect(container.textContent).toContain(i18n.t('node.imageEdit.promptRequired'));
    expect(mocks.showErrorDialog).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
    await act(async () => useCanvasStore.getState().updateNodeData(source.id, { prompt: 'Updated prompt' }));
    expect(container.textContent).not.toContain(i18n.t('node.imageEdit.promptRequired'));
  });

  it('keeps submission failures on the result node without a source error or automatic dialog', async () => {
    mocks.submit.mockImplementationOnce(async (_request, _count, settled, beforeSubmit) => {
      beforeSubmit();
      settled({ status: 'rejected', error: new Error('Provider rejected the request') }, 0);
      return [];
    });
    const source = await renderSource('Create an image');
    await clickGenerate();
    await act(async () => {
      await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledOnce());
    });
    const result = useCanvasStore.getState().nodes.find((node) => node.type === CANVAS_NODE_TYPES.exportImage)!;
    expect(result.data).toMatchObject({ isGenerating: false, generationError: 'Provider rejected the request' });
    expect(mocks.showErrorDialog).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Provider rejected the request');
    expect(useCanvasStore.getState().nodes.find((node) => node.id === source.id)?.data.generationError).toBeUndefined();
  });

  it('shows details without a retry button for failed storyboard output', async () => {
    const data = {
      imageUrl: null, aspectRatio: '1:1', resultKind: 'storyboardGenOutput',
      generationError: 'Storyboard failure', generationDebugContext: { sourceType: 'storyboardGen' },
    } as ExportImageNodeData;
    await act(async () => root.render(<ImageGenerationFailureActions id="storyboard-result" data={data} />));
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.some((button) => button.textContent === i18n.t('node.imageNode.retry'))).toBe(false);
    expect(buttons.some((button) => button.textContent === i18n.t('node.imageNode.errorDetails'))).toBe(true);
  });

  it('opens stored error details and a copyable report only after the user requests them', async () => {
    const data = {
      imageUrl: null, aspectRatio: '1:1',
      generationError: 'Provider failure', generationErrorDetails: 'Detailed provider response',
      generationDebugContext: { sourceType: 'imageEdit', requestModel: 'model-current' },
    } as ExportImageNodeData;
    await act(async () => root.render(<ImageGenerationFailureActions id="disconnected" data={data} />));
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.find((item) => item.textContent?.includes(i18n.t('node.imageNode.retry')))?.disabled).toBe(true);
    expect(mocks.showErrorDialog).not.toHaveBeenCalled();
    await act(async () => buttons.find((item) => item.textContent === i18n.t('node.imageNode.errorDetails'))!.click());
    expect(mocks.showErrorDialog).toHaveBeenCalledWith(
      'Provider failure', i18n.t('common.error'), 'Detailed provider response',
      expect.stringContaining('model-current')
    );
  });

  it('interpolates max reference count when retrying a failed result whose source exceeds max_reference_images', async () => {
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'studio-max-1',
      display_name: '影棚单图模型',
      capability: 'image',
      sort_order: 1,
      supports_edit: true,
      max_reference_images: 1,
      options: {
        aspect_ratios: ['1:1'],
        resolutions: ['1K'],
        default_aspect_ratio: '1:1',
        default_resolution: '1K',
      },
    }]);
    const ref1 = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: -300, y: 0 }, { imageUrl: '/tmp/r1.png' });
    const ref2 = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.upload, { x: -300, y: 120 }, { imageUrl: '/tmp/r2.png' });
    const source = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }, {
      prompt: 'Edit portrait', model: 'studio-max-1', requestAspectRatio: '1:1', size: '1K', outputCount: 1,
    });
    const failed = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 400, y: 0 }, {
      imageUrl: null, aspectRatio: '1:1', resultKind: 'generic',
      isGenerating: false, generationError: 'Previous failure', generationErrorRetryable: true,
      generationDebugContext: { sourceType: 'imageEdit' },
    });
    useCanvasStore.getState().setCanvasData([ref1, ref2, source, failed], [
      { id: 'e-ref-1', source: ref1.id, target: source.id },
      { id: 'e-ref-2', source: ref2.id, target: source.id },
      { id: 'e-out', source: source.id, target: failed.id },
    ]);

    await act(async () => root.render(
      <ImageGenerationFailureActions id={failed.id} data={failed.data as ExportImageNodeData} />
    ));
    const retryBtn = Array.from(container.querySelectorAll('button'))
      .find((item) => item.textContent?.includes(i18n.t('node.imageNode.retry')))!;
    await act(async () => retryBtn.click());

    expect(container.textContent).toContain(i18n.t('node.imageEdit.maxReferenceImagesExceeded', { max: 1 }));
    expect(container.textContent).not.toContain('{{max}}');
  });
});
