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

const CHOICES_OPTIONS = {
  generate_types: ['textured', 'geometry'] as ('textured' | 'geometry')[],
  face_count: { min: 50000, max: 2000000, default: 500000, choices: [50000, 500000, 1000000, 1500000, 2000000] },
  tex_resolutions: ['2k', '4k'],
  tex_formats: ['png'],
  model_formats: ['glb'],
};

const HIDDEN_PARAMS_OPTIONS = {
  ...CHOICES_OPTIONS,
  extra_params: ['pbr', 'seamless'] as const,
};

const BASE_PARAMS = {
  generateType: 'textured' as const, faceCount: null, faceStrict: false, pbr: false,
  texResolution: '4k', texFormat: 'png', seamless: false, keepLighting: false,
  aoStrength: 0, modelFormat: 'glb',
};

describe('Model3DParamsGrid catalog face count tiers', () => {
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

  async function renderGrid(
    onChange: (patch: Record<string, unknown>) => void,
    overrides: { params?: Record<string, unknown>; options?: Record<string, unknown>; isMultiview?: boolean; collapsed?: boolean } = {}
  ) {
    await act(async () => {
      root.render(
        <Model3DParamsGrid
          params={{ ...BASE_PARAMS, ...overrides.params } as never}
          options={(overrides.options ?? CHOICES_OPTIONS) as never}
          isMultiview={overrides.isMultiview ?? false}
          collapsed={overrides.collapsed ?? false}
          onToggleCollapse={() => undefined}
          onChange={onChange as never}
        />
      );
    });
  }

  it('renders the catalog tiers as a radio group instead of a slider and number input', async () => {
    const onChange = vi.fn();
    await renderGrid(onChange);

    const group = container.querySelector(`[role="radiogroup"][aria-label="${i18n.t('model3d.params.faceCount')}"]`);
    expect(group).toBeTruthy();
    const buttons = Array.from(group!.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(buttons.map((button) => button.textContent)).toEqual(['50K', '500K', '1M', '1.5M', '2M']);
    // An unset face count follows the catalog default.
    expect(buttons.filter((button) => button.getAttribute('aria-checked') === 'true').map((button) => button.textContent)).toEqual(['500K']);

    expect(container.querySelector('input[type="range"]')).toBeNull();
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.faceCountInput')}"]`)).toBeNull();

    await act(async () => { buttons[3].click(); });
    expect(onChange).toHaveBeenCalledWith({ faceCount: 1500000 });
  });

  it('shows the selected tier in the collapsed summary', async () => {
    await renderGrid(vi.fn(), { params: { faceCount: 1500000 }, collapsed: true });

    const summary = container.querySelector('[data-params-summary]')!;
    expect(summary.textContent).toContain('1.5M');
  });

  it('hides parameters the catalog does not expose and keeps the listed ones', async () => {
    await renderGrid(vi.fn(), {
      options: HIDDEN_PARAMS_OPTIONS,
      params: { faceStrict: true, keepLighting: true, aoStrength: 0.5, pbr: true, seamless: true },
      isMultiview: true,
    });

    const switchLabels = Array.from(container.querySelectorAll('[role="switch"]')).map((el) => el.getAttribute('aria-label'));
    expect(switchLabels).not.toContain(i18n.t('model3d.params.faceStrict'));
    expect(switchLabels).not.toContain(i18n.t('model3d.params.keepLighting'));
    expect(switchLabels).toContain(i18n.t('model3d.params.pbr'));
    expect(switchLabels).toContain(i18n.t('model3d.params.seamless'));
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.aoStrength')}"]`)).toBeNull();
  });

  it('renders all five controls when the catalog omits extra_params', async () => {
    await renderGrid(vi.fn(), { isMultiview: true });

    const switchLabels = Array.from(container.querySelectorAll('[role="switch"]')).map((el) => el.getAttribute('aria-label'));
    expect(switchLabels).toEqual([
      i18n.t('model3d.params.faceStrict'),
      i18n.t('model3d.params.pbr'),
      i18n.t('model3d.params.seamless'),
      i18n.t('model3d.params.keepLighting'),
    ]);
    expect(container.querySelector(`[aria-label="${i18n.t('model3d.params.aoStrength')}"]`)).toBeTruthy();
  });
});
