// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { TextModelSelector } from './TextModelSelector';

describe('TextModelSelector', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useManagedCatalogStore.getState().setModels([]);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useManagedCatalogStore.getState().setModels([]);
    vi.unstubAllGlobals();
  });

  it('displays default reasoning effort when stored effort is unsupported by the resolved catalog model', () => {
    useManagedCatalogStore.getState().setModels([
      {
        public_model_id: 'model-low',
        display_name: 'Model Low',
        capability: 'text',
        sort_order: 1,
        reasoning_efforts: ['low'],
      },
    ]);

    act(() => {
      root.render(
        <TextModelSelector
          textModelId="model-low"
          onChange={() => undefined}
          reasoningEffort="high"
          onReasoningEffortChange={() => undefined}
        />
      );
    });

    const selects = Array.from(container.querySelectorAll('select'));
    expect(selects).toHaveLength(2);
    expect(selects[0].value).toBe('model-low');
    expect(selects[1].value).toBe('');
    expect(Array.from(selects[1].options).map((o) => o.value)).toEqual(['', 'low']);
  });
});
