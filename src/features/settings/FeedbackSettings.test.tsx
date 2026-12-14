// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import { FeedbackSettings, FeedbackReceipt } from './FeedbackSettings';
import { readScreenshots } from './application/feedback';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  await i18n.changeLanguage('zh');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render() {
  await act(async () => root.render(<FeedbackSettings onDone={() => root.unmount()} />));
  const textarea = container.querySelector('textarea')!;
  const send = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === '提交反馈并上传日志')!;
  const edit = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  return { edit, send, textarea };
}

it('needs a description and a single deliberate click, with no extra review panel', async () => {
  const { edit, send } = await render();
  expect(container.querySelector('details, [role=checkbox], pre')).toBeNull();
  expect(container.textContent).not.toContain('Sentry');
  expect(send.disabled).toBe(true);
  await edit('   ');
  expect(send.disabled).toBe(true);
  await edit('Crash on opening the project');
  expect(send.disabled).toBe(false);
  expect(container.querySelector('[role=alert]')).toBeNull();
  expect(container.textContent).not.toContain('复制脱敏日志');
});

it('allows a local ZIP without a description and keeps the draft when saving fails', async () => {
  const { edit, send, textarea } = await render();
  const download = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === '下载日志包');
  expect(download).toBeDefined();
  expect(download!.disabled).toBe(false);
  expect(send.disabled).toBe(true);
  await edit('offline draft');
  await act(async () => download!.click());
  expect(container.querySelector('[role=alert]')?.textContent).toContain('无法保存日志包');
  expect(textarea.value).toBe('offline draft');
  expect(download!.disabled).toBe(false);
  expect(send.disabled).toBe(false);
  expect(container.textContent).not.toContain('未收到提交确认');
});

it('pastes a screenshot inside the description without replacing text or forwarding it to the canvas', async () => {
  const { edit, textarea } = await render();
  await edit('The window disappeared');
  textarea.focus();
  textarea.setSelectionRange(4, 10);
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', 'image.png');
  const png = await import('../../../src-tauri/icons/32x32.png?inline');
  const bytes = Uint8Array.from(atob(png.default.split(',')[1]), (ch) => ch.charCodeAt(0));
  clipboardData.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
  const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
  let forwarded = false;
  const observe = () => { forwarded = true; };
  document.addEventListener('paste', observe);
  try {
    await act(async () => { textarea.dispatchEvent(paste); });
    await vi.waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(1));
  } finally {
    document.removeEventListener('paste', observe);
  }
  expect(paste.defaultPrevented).toBe(true);
  expect(forwarded).toBe(false);
  expect(textarea.value).toBe('The window disappeared');
  expect(document.activeElement).toBe(textarea);
  expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([4, 10]);
  const field = textarea.closest('[role=group]');
  expect(field?.querySelector('img')?.getAttribute('src')).toBe(png.default);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="移除截图 1"]')!.click());
  expect(container.querySelector('img')).toBeNull();
  expect(textarea.value).toBe('The window disappeared');
});

it('leaves plain-text paste to the description field', async () => {
  const { textarea } = await render();
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', 'copied text');
  const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
  await act(async () => { textarea.dispatchEvent(paste); });
  expect(paste.defaultPrevented).toBe(false);
  expect(container.querySelector('img')).toBeNull();
});

it('keeps the draft and offers manual copying only when delivery is unavailable', async () => {
  const { edit, send, textarea } = await render();
  await edit('offline');
  await act(async () => send.click());
  expect(container.querySelector('[role=alert]')?.textContent).toContain('未收到提交确认');
  expect(textarea.value).toBe('offline');
  expect(send.disabled).toBe(false);
  expect(container.textContent).toContain('复制脱敏日志');
});

it('shows a selectable reference and closes with Done', async () => {
  let closed = false;
  await act(async () => root.render(<FeedbackReceipt receipt="test-reference" onDone={() => { closed = true; }} />));
  expect(container.querySelector('code')?.textContent).toBe('test-reference');
  expect(container.querySelector('[role=status]')?.textContent).toBe('反馈已提交');
  const done = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === '完成')!;
  await act(async () => done.click());
  expect(closed).toBe(true);
});

it('rejects excessive counts, unsupported formats and oversized files before reading', async () => {
  const png = new File(['image'], 'sample.png', { type: 'image/png' });
  await expect(readScreenshots([png, png], 1)).rejects.toMatchObject({ name: 'DataError' });
  await expect(readScreenshots([new File(['text'], 'a.txt', { type: 'text/plain' })], 3)).rejects.toMatchObject({ name: 'DataError' });
  const large = new File([new Uint8Array(8 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' });
  await expect(readScreenshots([large], 3)).rejects.toMatchObject({ name: 'DataError' });
});
