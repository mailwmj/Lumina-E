// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { clearMocks, mockConvertFileSrc, mockIPC } from '@tauri-apps/api/mocks';
import { expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { CANVAS_NODE_TYPES } from '../domain/canvasNodes';
import { ImageNode } from '../nodes/ImageNode';
import { ImageViewerModal } from '../ui/ImageViewerModal';
import { canvasNodeFactory } from './canvasServices';
import { pollExportImageGenerationJob } from './imageGenerationPoll';

const original = (jobId: string) => `/generated/${jobId}.png`;

function DisplayHarness() {
  const nodes = useCanvasStore((state) => state.nodes);
  const viewer = useCanvasStore((state) => state.imageViewer);
  return (
    <ReactFlowProvider>
      {nodes.map((node) => (
        <ImageNode key={node.id} {...({ id: node.id, type: node.type, data: node.data } as ComponentProps<typeof ImageNode>)} />
      ))}
      <ImageViewerModal
        open={viewer.isOpen}
        imageUrl={viewer.currentImageUrl || ''}
        imageList={viewer.imageList}
        currentIndex={viewer.currentIndex}
        nodeId={viewer.currentNodeId}
        onClose={useCanvasStore.getState().closeImageViewer}
        onNavigate={useCanvasStore.getState().navigateImageViewer}
      />
    </ReactFlowProvider>
  );
}

it('completes generated results with the Rust alpha flag and renders the checkerboard only under alpha media', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('isTauri', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  await i18n.changeLanguage('zh');
  mockConvertFileSrc('macos');
  mockIPC((cmd, args) => {
    if (cmd === 'get_generate_image_job') {
      const { jobId } = args as { jobId: string };
      return { job_id: jobId, status: 'succeeded', local_path: original(jobId), recovery: null, error: null };
    }
    if (cmd === 'create_image_preview') {
      const { source } = args as { source: string };
      const sourceHasAlpha = source === original('alpha');
      return {
        previewImagePath: sourceHasAlpha ? '/generated/preview-alpha.png' : '/generated/preview-opaque.jpg',
        referenceImagePath: source,
        aspectRatio: '1:2',
        sourceHasAlpha,
      };
    }
    throw new Error(`Unexpected IPC command: ${cmd}`);
  });
  const nodes = ['alpha', 'opaque'].map((jobId, index) => canvasNodeFactory.createNode(
    CANVAS_NODE_TYPES.exportImage, { x: index * 250, y: 0 }, {
      generationJobId: jobId, isGenerating: true, generationBatchId: 'batch', generationBatchIndex: index,
    },
  ));
  useCanvasStore.getState().setCanvasData(nodes, []);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    for (const node of nodes) {
      await pollExportImageGenerationJob({ nodeId: node.id, projectId: 'test-project', t: i18n.t.bind(i18n), isMounted: () => true });
    }
    expect(useCanvasStore.getState().nodes.map((node) => node.data.generatedImageHasAlpha)).toEqual([true, false]);
    await act(() => root.render(<DisplayHarness />));
    const [alphaPreview, opaquePreview] = container.querySelectorAll('img');
    expect(alphaPreview.src).toContain('preview-alpha.png');
    expect(opaquePreview.src).toContain('preview-opaque.jpg');
    expect(alphaPreview.parentElement?.classList.contains('checkerboard-surface')).toBe(true);
    expect(opaquePreview.parentElement?.classList.contains('checkerboard-surface')).toBe(false);
    await act(() => alphaPreview.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    const viewerImage = () => container.querySelector<HTMLImageElement>(`img[alt="${i18n.t('viewer.imageAlt')}"]`)!;
    const loadViewerImage = async () => {
      const image = viewerImage();
      Object.defineProperties(image, {
        naturalWidth: { value: 400, configurable: true },
        naturalHeight: { value: 800, configurable: true },
      });
      await act(() => image.dispatchEvent(new Event('load')));
      return image.parentElement as HTMLDivElement;
    };
    expect(viewerImage().src).toBe(convertFileSrc(original('alpha')));
    const alphaMedia = await loadViewerImage();
    expect(alphaMedia.classList.contains('checkerboard-surface')).toBe(true);
    expect(alphaMedia.style.width).toBe('47.5vh');
    expect(alphaMedia.style.maxWidth).toBe('95vw');
    expect(viewerImage().style.height).toBe('auto');
    expect(alphaMedia.parentElement?.classList.contains('checkerboard-surface')).toBe(false);
    const alphaMediaClass = alphaMedia.className;
    await act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })));
    expect(viewerImage().src).toBe(convertFileSrc(original('opaque')));
    const opaqueMedia = await loadViewerImage();
    expect(opaqueMedia.classList.contains('checkerboard-surface')).toBe(false);
    expect(viewerImage().style.height).toBe('95vh');
    expect({
      alphaPreview: alphaPreview.parentElement?.className,
      opaquePreview: opaquePreview.parentElement?.className,
      alphaMedia: alphaMediaClass,
      opaqueMedia: opaqueMedia.className.trim(),
    }).toMatchInlineSnapshot(`
      {
        "alphaMedia": "relative transition-opacity duration-300 checkerboard-surface",
        "alphaPreview": "relative h-full w-full overflow-hidden rounded-[var(--node-radius)] checkerboard-surface",
        "opaqueMedia": "relative transition-opacity duration-300",
        "opaquePreview": "relative h-full w-full overflow-hidden rounded-[var(--node-radius)] bg-bg-dark",
      }
    `);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useCanvasStore.getState().closeImageViewer();
    useCanvasStore.getState().setCanvasData([], []);
    clearMocks();
    vi.unstubAllGlobals();
  }
});
