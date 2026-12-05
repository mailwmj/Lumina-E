// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { Model3DParamsGrid } from './Model3DParamsGrid';

const OPTIONS = {
  generate_types: ['textured', 'geometry'] as ('textured' | 'geometry')[],
  face_count: { min: 1000, max: 2000000, default: 500000 },
  tex_resolutions: ['2k', '4k'],
  tex_formats: ['png', 'jpeg'],
  model_formats: ['glb'],
};

describe('Model3DParamsGrid face count input', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await i18n.changeLanguage('zh');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function renderGrid(onChange: (patch: Record<string, unknown>) => void) {
    await act(async () => {
      root.render(
        <Model3DParamsGrid
          params={{ generateType: 'textured', faceCount: null, faceStrict: false, pbr: false, texResolution: '4k', texFormat: 'png', seamless: false, keepLighting: false, aoStrength: 0, modelFormat: 'glb' }}
          options={OPTIONS}
          isMultiview={false}
          collapsed={false}
          onToggleCollapse={() => undefined}
          onChange={onChange as never}
        />
      );
    });
  }

  it('does not write when the field is focused and blurred without editing', async () => {
    const onChange = vi.fn();
    await renderGrid(onChange);
    const input = container.querySelector<HTMLInputElement>(`[aria-label="${i18n.t('model3d.params.faceCountInput')}"]`)!;
    expect(input.value).toBe('500000');

    await act(async () => { input.focus(); });
    await act(async () => { input.blur(); });

    expect(onChange).not.toHaveBeenCalled();
  });

  it('writes the edited value on blur', async () => {
    const onChange = vi.fn();
    await renderGrid(onChange);
    const input = container.querySelector<HTMLInputElement>(`[aria-label="${i18n.t('model3d.params.faceCountInput')}"]`)!;

    await act(async () => { input.focus(); });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '32000');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input.blur(); });

    expect(onChange).toHaveBeenCalledWith({ faceCount: 32000 });
  });

  it('commits Enter and blur against the last committed value', async () => {
    const onChange = vi.fn();
    await renderGrid(onChange);
    const input = container.querySelector<HTMLInputElement>(`[aria-label="${i18n.t('model3d.params.faceCountInput')}"]`)!;
    const setValue = (value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await act(async () => { input.focus(); });
    await act(async () => { setValue('32000'); });
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(onChange).toHaveBeenLastCalledWith({ faceCount: 32000 });

    await act(async () => { setValue('64000'); });
    await act(async () => { input.blur(); });
    expect(onChange).toHaveBeenLastCalledWith({ faceCount: 64000 });
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
