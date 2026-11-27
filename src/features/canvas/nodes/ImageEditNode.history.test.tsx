// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES, type ImageEditNodeData } from '@/features/canvas/domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { ImageEditNode } from './ImageEditNode';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

function Harness() {
  const node = useCanvasStore((state) => state.nodes.find((item) => item.id === 'edit'));
  if (!node) {
    return null;
  }
  const props = {
    id: node.id,
    type: node.type,
    data: node.data,
    width: 520,
    height: 320,
    selected: false,
  } as unknown as ComponentProps<typeof ImageEditNode>;
  return <ImageEditNode {...props} />;
}

describe('ImageEditNode model normalization', () => {
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // Managed catalog provides a model different from the default empty node model
    // so the node normalizes its data on mount.
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'studio-image-v1',
      display_name: '影棚模型',
      capability: 'image',
      sort_order: 1,
      supports_edit: true,
      options: {
        aspect_ratios: ['1:1', '16:9'],
        resolutions: ['1K', '2K'],
        default_aspect_ratio: '1:1',
        default_resolution: '2K',
      },
    }]);
    const node = {
      ...canvasNodeFactory.createNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 }),
      id: 'edit',
    };
    useCanvasStore.setState({ nodes: [], edges: [], history: { past: [], future: [] } });
    useCanvasStore.getState().addNode(node.type, node.position, node.data);
    const created = useCanvasStore.getState().nodes[0];
    useCanvasStore.setState({ nodes: [{ ...created, id: 'edit' }] });
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    useManagedCatalogStore.getState().clear();
    vi.unstubAllGlobals();
  });

  it('does not turn model normalization into undo steps that trap undo', () => {
    act(() => root.render(<ReactFlowProvider><Harness /></ReactFlowProvider>));
    const normalizedModel = (useCanvasStore.getState().nodes[0].data as ImageEditNodeData).model;
    expect(useCanvasStore.getState().history.past).toHaveLength(1);

    act(() => useCanvasStore.getState().undo());

    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    expect(useCanvasStore.getState().history.future).toHaveLength(1);
    act(() => useCanvasStore.getState().redo());
    expect((useCanvasStore.getState().nodes[0].data as ImageEditNodeData).model).toBe(normalizedModel);
  });
});
