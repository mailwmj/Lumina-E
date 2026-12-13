// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { emit } from '@tauri-apps/api/event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { SettingsOverview } from '@/features/settings/SettingsOverview';
import { useCanvasStore } from '@/stores/canvasStore';
import i18n from '@/i18n';
import { AppUpdateNotice } from './AppUpdateNotice';
import { useAppUpdate } from './useAppUpdate';
import type { UpdateInfo } from './appUpdateIpc';

const release: UpdateInfo = { version: '1.0.0', notes: '## 新增\n- <em>Release notes</em>\n\n* Next item' };
const period = 6 * 60 * 60 * 1000;

function UpdateUi() {
  const update = useAppUpdate({ activeNodes: () => useCanvasStore.getState().nodes, flush: async () => true });
  return <><SettingsOverview onNavigate={() => {}} appUpdate={update} /><AppUpdateNotice update={update} /></>;
}

describe('desktop app updates', () => {
  let container: HTMLDivElement;
  let root: Root;
  const check = vi.fn<() => Promise<UpdateInfo | null>>();
  const download = vi.fn<() => Promise<void>>();
  const install = vi.fn<() => Promise<void>>();
  const heading = () => container.querySelector('h2 [role="status"]')?.textContent;
  const dialog = () => container.querySelector('[role="dialog"]');
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const render = async () => {
    await act(async () => root.render(<UpdateUi />));
    await act(async () => vi.dynamicImportSettled());
  };
  const click = (label: string, scope: ParentNode = container) => act(async () => {
    const button = [...scope.querySelectorAll('button')].find((item) => item.textContent === label);
    expect(button, label).toBeDefined();
    button!.click();
  });

  beforeEach(async () => {
    await i18n.changeLanguage('zh');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubEnv('DEV', false);
    vi.useFakeTimers();
    check.mockReset().mockResolvedValue(release);
    download.mockReset().mockResolvedValue(undefined);
    install.mockReset().mockResolvedValue(undefined);
    mockIPC((command) => {
      switch (command) {
        case 'plugin:app|version': return '0.2.72';
        case 'check_app_update': return check();
        case 'download_app_update': return download();
        case 'install_app_update_and_restart': return install();
        default: throw new Error(`Unexpected IPC: ${command}`);
      }
    }, { shouldMockEvents: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.setState({ nodes: [] });
    clearMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('checks after 30 seconds and every six hours; later suppresses only that release', async () => {
    await render();
    await tick(29_999);
    expect(check).not.toHaveBeenCalled();
    await tick(1);
    expect(heading()).toBe('发现新版本 1.0.0');
    const details = container.querySelector('details')!;
    expect(details.open).toBe(false);
    await act(async () => { details.open = true; });
    expect([...details.querySelectorAll('p')].map((line) => line.textContent)).toEqual([
      '新增', '• <em>Release notes</em>', '• Next item',
    ]);
    expect(details.querySelector('em')).toBeNull();
    expect(download).not.toHaveBeenCalled();

    await click('稍后');
    await tick(period);
    expect(check).toHaveBeenCalledTimes(2);
    expect(heading()).toBeUndefined();
    await click('检查更新');
    expect(heading()).toBeUndefined();
    expect(container.textContent).toContain('发现新版本 1.0.0');
    check.mockResolvedValue({ version: '1.0.1', notes: null });
    await tick(period);
    expect(heading()).toBe('发现新版本 1.0.1');
  });

  it('does not start downloading an old offer while a new check is pending', async () => {
    await render();
    await click('检查更新');
    let publish!: (info: UpdateInfo) => void;
    check.mockReturnValueOnce(new Promise((resolve) => { publish = resolve; }));
    await tick(30_000);
    await click('下载');
    expect(download).not.toHaveBeenCalled();
    await act(async () => publish({ version: '1.0.1', notes: null }));
    expect(heading()).toBe('发现新版本 1.0.1');
    await click('下载');
    expect(heading()).toBe('已下载 1.0.1');
  });

  it('keeps automatic failures silent but shows manual check failures', async () => {
    check.mockRejectedValue('update_network');
    await render();
    await tick(30_000);
    expect(heading()).toBeUndefined();
    expect(container.textContent).not.toContain(i18n.t('appUpdate.error.update_network'));
    await click('检查更新');
    expect(container.textContent).toContain(i18n.t('appUpdate.error.update_network'));
  });

  it('does not check automatically in DEV and reports an up-to-date manual check', async () => {
    vi.stubEnv('DEV', true);
    check.mockResolvedValue(null);
    await render();
    await tick(30_000 + period);
    expect(check).not.toHaveBeenCalled();
    expect(container.textContent).toContain('当前版本 0.2.72');
    await click('检查更新');
    expect(check).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('已是最新');
  });

  it('downloads only on consent and displays indeterminate then measured progress', async () => {
    let finish!: () => void;
    download.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await render();
    await click('检查更新');
    expect(download).not.toHaveBeenCalled();
    await click('下载');
    expect(download).toHaveBeenCalledTimes(1);
    expect(container.querySelector('progress')?.hasAttribute('value')).toBe(false);
    await act(async () => await emit('app-update-progress', { downloaded: 12, total: null }));
    expect(container.querySelector('progress')?.hasAttribute('value')).toBe(false);
    await act(async () => await emit('app-update-progress', { downloaded: 57, total: 200 }));
    expect(container.querySelector('progress')?.getAttribute('value')).toBe('57');
    expect(container.querySelector('progress')?.getAttribute('max')).toBe('200');
    expect(heading()).toBe('正在下载');
    await act(async () => finish());
    expect(heading()).toBe('已下载 1.0.0');
  });

  it('shows the download error and retries only when asked; a deferred install can be reopened', async () => {
    download.mockRejectedValueOnce('update_signature');
    await render();
    await click('检查更新');
    await click('下载');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('更新包签名校验失败。');
    await click('重试');
    expect(download).toHaveBeenCalledTimes(2);
    await click('稍后');
    await tick(30_000);
    expect(heading()).toBeUndefined();
    expect(install).not.toHaveBeenCalled();
    await click('检查更新');
    expect(heading()).toBe('已下载 1.0.0');
    await click('重启更新');
    expect(dialog()).toBeNull();
    expect(download).toHaveBeenCalledTimes(2);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('asks before interrupting an active generation, and cancellation does not install', async () => {
    useCanvasStore.setState({ nodes: [{
      id: 'generating', type: CANVAS_NODE_TYPES.textGeneration, position: { x: 0, y: 0 },
      data: { inputText: '', generatedText: null, isGenerating: true },
    }] });
    await render();
    await click('检查更新');
    await click('下载');
    await click('重启更新');
    expect(dialog()?.textContent).toContain('生成任务正在运行');
    expect(install).not.toHaveBeenCalled();
    await click('取消', dialog()!);
    await tick(200);
    expect(install).not.toHaveBeenCalled();
    await click('重启更新');
    await click('重启更新', dialog()!);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('only invokes install once when the confirmation button is clicked twice', async () => {
    useCanvasStore.setState({ nodes: [{
      id: 'generating', type: CANVAS_NODE_TYPES.textGeneration, position: { x: 0, y: 0 },
      data: { inputText: '', generatedText: null, isGenerating: true },
    }] });
    await render();
    await click('检查更新');
    await click('下载');
    await click('重启更新');

    const confirm = [...dialog()!.querySelectorAll('button')].find((item) => item.textContent === '重启更新');
    expect(confirm).toBeDefined();
    await act(async () => {
      confirm!.click();
      confirm!.click();
    });
    expect(install).toHaveBeenCalledTimes(1);
  });
});
