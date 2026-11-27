// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicModel } from '@/commands/managed';
import i18n from '@/i18n';
import { ImageEditNode } from '@/features/canvas/nodes/ImageEditNode';
import { useManagedCatalogStore } from './managedCatalogStore';
import { useManagedSessionStore } from './managedSessionStore';

const managedModels: PublicModel[] = [
  {
    public_model_id: 'managed-late-first',
    display_name: '白标模型 Alpha',
    capability: 'image',
    sort_order: 1,
    options: {
      aspect_ratios: ['1:1'],
      resolutions: ['1K'],
      default_aspect_ratio: '1:1',
      default_resolution: '1K',
    },
  },
  {
    public_model_id: 'managed-late-text',
    display_name: '白标文本',
    capability: 'text',
    sort_order: 2,
  },
];

describe('mounted canvas node reacts to late managed catalog load', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await i18n.changeLanguage('zh');
    useManagedSessionStore.getState().reset();
    useManagedCatalogStore.getState().clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useManagedSessionStore.getState().reset();
    useManagedCatalogStore.getState().clear();
    vi.unstubAllGlobals();
  });

  it('updates mounted ImageEditNode dropdown when managed catalog arrives after mount', async () => {
    const props = {
      id: 'managed-reactivity-node',
      data: { model: 'managed-late-first', prompt: '' },
      width: 480,
      height: 420,
      selected: true,
    } as React.ComponentProps<typeof ImageEditNode>;

    await act(async () => {
      root.render(
        <ReactFlowProvider>
          <ImageEditNode {...props} />
        </ReactFlowProvider>
      );
    });

    const buttonTexts = () =>
      Array.from(container.querySelectorAll('button')).map((button) => button.textContent);
    expect(buttonTexts()).not.toContain('白标模型 Alpha');

    await act(async () => {
      useManagedCatalogStore.getState().setModels(managedModels);
    });

    expect(buttonTexts()).toContain('白标模型 Alpha');
  });
});
