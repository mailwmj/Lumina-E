// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { CANVAS_NODE_TYPES as nodes } from '@/features/canvas/domain/canvasNodes';
import { getConnectMenuNodeTypes, getMenuNodeDefinitions } from '@/features/canvas/domain/nodeRegistry';
import { usePromptTemplateStore } from '@/stores/promptTemplateStore';

vi.mock('@/platform/runtime', () => ({
  isDesktop: () => false,
  preferenceKey: (key: string) => 'studio:' + key,
  supportsCommand: (name: string) => name === 'managed_restore',
}));

it('removes desktop nodes from the main menu and both connection directions', () => {
  const main = getMenuNodeDefinitions().map(node => node.type);
  expect(main).toContain(nodes.textAnnotation);
  expect(main).toContain(nodes.imageEdit);
  for (const menu of [main, getConnectMenuNodeTypes('source'), getConnectMenuNodeTypes('target')]) {
    for (const hidden of [nodes.textGeneration, nodes.model3dGen, nodes.model3dSplit]) {
      expect(menu).not.toContain(hidden);
    }
  }
});

it('does not read or write personal data before binding a session', () => {
  expect(usePromptTemplateStore.persist.hasHydrated()).toBe(false);
  expect(localStorage.getItem('prompt-template-storage')).toBeNull();
});
