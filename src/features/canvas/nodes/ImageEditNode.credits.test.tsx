// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { expect, it } from 'vitest';
import i18n from '@/i18n';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { CANVAS_NODE_TYPES, isImageEditNode } from '../domain/canvasNodes';
import { ImageEditNode } from './ImageEditNode';

it('updates the generation button for quantity, exact and fallback pricing, references and zero prices', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const canvas = useCanvasStore.getState;
  try {
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'priced', display_name: 'Priced', capability: 'image', sort_order: 1,
      supports_edit: true, max_reference_images: 2,
      options: { resolutions: ['1K', '2K'], aspect_ratios: ['1:1'],
        image_prices: { generate: { '*': 1500, '2K': 2123 }, edit: { '2K': 0 } } },
    }]);
    const id = canvas().addNode(CANVAS_NODE_TYPES.imageEdit, { x: 0, y: 0 },
      { model: 'priced', size: '1K', outputCount: 1, prompt: 'Sky' });
    function Node() {
      const node = useCanvasStore(state => state.nodes.find(n => n.id === id)!);
      if (!isImageEditNode(node)) throw new Error('Expected image node');
      return <ImageEditNode id={id} type={node.type} data={node.data} width={520} height={320}
        selected={false} dragging={false} draggable selectable deletable isConnectable
        zIndex={0} positionAbsoluteX={0} positionAbsoluteY={0} />;
    }
    await act(async () => root.render(<ReactFlowProvider><Node /></ReactFlowProvider>));
    const button = () => container.querySelector<HTMLButtonElement>('button[aria-label^="生成"]')!;
    expect(button().textContent).toBe('1.5');
    await act(async () => canvas().updateNodeData(id, { outputCount: 4 }));
    expect(button().textContent).toBe('6');
    await act(async () => canvas().updateNodeData(id, { size: '2K' }));
    expect(button().title).toBe('生成 · 预计消耗 8.492 积分');
    await act(async () => {
      const ref = canvas().addNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, { imageUrl: '/photo.png' });
      canvas().addEdge(ref, id);
    });
    expect(button().textContent).toBe('0');
    await act(async () => canvas().updateNodeData(id, { size: '1K' }));
    expect(button().textContent).toBe('生成');
    expect(button().disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    canvas().setCanvasData([], []);
    useManagedCatalogStore.getState().clear();
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});
