// @vitest-environment happy-dom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppUpdate } from '@/features/app-update/useAppUpdate';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import i18n from '@/i18n';
import { useSettingsStore } from '@/stores/settingsStore';

import { SettingsDialog } from './SettingsDialog';

const initialSettings = useSettingsStore.getState();

describe('SettingsDialog', () => {
  let container: HTMLDivElement;
  let root: Root;

  const buttons = () => Array.from(container.querySelectorAll('button'));
  const buttonWithText = (text: string) => buttons().find((button) => button.textContent?.includes(text));
  const headings = () => Array.from(container.querySelectorAll('h2')).map((heading) => heading.textContent);
  const click = async (element: Element | undefined | null) => {
    expect(element).toBeTruthy();
    await act(async () => element?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  };

  beforeEach(async () => {
    await i18n.changeLanguage('zh');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useSettingsStore.setState(initialSettings, true);
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'studio-text-1',
      display_name: 'Studio Text 1',
      capability: 'text',
      sort_order: 1,
      supports_vision: true,
      supports_tools: true,
    }]);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useManagedCatalogStore.getState().clear();
    vi.unstubAllGlobals();
  });

  it('keeps keyboard focus inside settings and returns it to the opener on Escape', async () => {
    function SettingsEntry() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open settings</button>
          <SettingsDialog isOpen={open} onClose={() => setOpen(false)} />
        </>
      );
    }

    await act(async () => root.render(<SettingsEntry />));
    const entry = container.querySelector('button')!;
    entry.focus();
    await click(entry);
    const dialog = container.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.contains(document.activeElement)).toBe(true);
    expect(dialog!.querySelector('nav [aria-current="page"]')?.textContent).toBe('概览');
    await click(buttonWithText('生成偏好'));
    expect(dialog!.querySelector('nav [aria-current="page"]')?.textContent).toBe('生成偏好');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(dialog!.closest('[inert]')).not.toBeNull();
    expect(document.activeElement).toBe(entry);
  });

  it('opens on the overview without model services tab and routes polish cards to generation', async () => {
    await act(async () => {
      root.render(<SettingsDialog isOpen onClose={() => undefined} />);
    });

    expect(headings()).toContain('概览');
    expect(buttonWithText('模型服务')).toBeUndefined();
    expect(container.textContent).not.toContain('图片生成');
    expect(container.textContent).not.toContain('视频生成');
    expect(container.textContent).toContain('文本节点润色');
    expect(container.textContent).toContain('Studio Text 1');

    await click(buttonWithText('文本节点润色'));

    expect(headings()).toContain('生成偏好');
    expect(container.textContent).toContain('Studio Text 1');
  });

  it('keeps manual version checks in About and only labels preference pages as auto-saved', async () => {
    function DesktopSettings() {
      const update = useAppUpdate({ activeNodes: () => [], flush: async () => true });
      return <SettingsDialog isOpen onClose={() => undefined} appUpdate={update} />;
    }
    await act(async () => root.render(<DesktopSettings />));
    expect(buttonWithText('检查更新')).toBeUndefined();
    await click(buttonWithText('关于'));
    expect(headings()).toContain('关于');
    expect(buttonWithText('检查更新')).toBeDefined();
    expect(container.textContent).not.toContain('更改会自动保存');
    await click(buttonWithText('账号'));
    expect(container.textContent).not.toContain('更改会自动保存');
    expect(buttonWithText('检查更新')).toBeUndefined();
    await click(buttonWithText('画布与外观'));
    expect(container.textContent).toContain('更改会自动保存');
    await click(buttonWithText('问题反馈'));
    expect(container.querySelector('textarea')).toBeTruthy();
    expect(container.textContent).not.toContain('更改会自动保存');
  });

  it('masks a revealed password when moving to the next field even if the toggle does not receive focus', async () => {
    await act(async () => {
      root.render(<SettingsDialog isOpen initialCategory="account" onClose={() => undefined} />);
    });
    const fields = container.querySelectorAll<HTMLInputElement>('form input');
    const toggle = container.querySelector<HTMLButtonElement>('form button[type="button"]')!;

    // A pointer click in WebKit can leave the button unfocused.
    await act(async () => {
      (document.activeElement as HTMLElement).blur();
      toggle.click();
    });
    expect(fields[0].getAttribute('type')).toBe('text');
    await act(async () => fields[1].focus());
    expect(fields[0].getAttribute('type')).toBe('password');
  });

  it('applies a change immediately, with no save button to forget', async () => {
    await act(async () => {
      root.render(<SettingsDialog isOpen onClose={() => undefined} initialCategory="generation" />);
    });
    const before = useSettingsStore.getState().storyboardGenKeepStyleConsistent;

    expect(buttons().some((button) => button.textContent === '保存')).toBe(false);

    await click(container.querySelector('[role="checkbox"][aria-label="分镜图风格与参考图保持一致"]'));

    expect(useSettingsStore.getState().storyboardGenKeepStyleConsistent).toBe(!before);
  });

  it('echoes the effective default managed text model and filters reasoning efforts when polish publicModelId is null', async () => {
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'studio-polish-default',
      display_name: 'Studio Polish Default',
      capability: 'text',
      sort_order: 1,
      supports_vision: true,
      supports_tools: true,
      reasoning_efforts: ['low', 'high'],
    }]);

    await act(async () => {
      root.render(<SettingsDialog isOpen onClose={() => undefined} initialCategory="generation" />);
    });

    const selects = Array.from(container.querySelectorAll('select'));
    // First two selects are Image Polish model & reasoning effort
    expect(selects[0]?.value).toBe('studio-polish-default');
    const effortValues = Array.from(selects[1]?.querySelectorAll('option') ?? []).map((o) => o.value);
    expect(effortValues).toEqual(['', 'low', 'high']);
  });
});
