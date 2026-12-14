// @vitest-environment happy-dom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgentThread, updateAgentThreadModels } from '@/features/agent/application/agentThreadActions';
import { getAgentDraft, useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { AgentComposer } from './AgentComposer';
import { MessageRefChips, MessageRefText } from './AgentRefChips';
import { draftRefFromNode } from './agentDraftRefs';

const images = ['海边', '海岛', '森林', '草原', '天空', '雪山', '湖泊'].map((name, i) =>
  canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, {
    displayName: name,
    imageUrl: `https://example.test/image-${i}.png`,
    previewImageUrl: `https://example.test/preview-${i}.jpg`,
  }),
);
const refs = images.map((image) => draftRefFromNode(image)!);

describe('AgentComposer', () => {
  let container: HTMLDivElement;
  let root: Root;
  let thread: ReturnType<typeof createAgentThread>;
  const textAreaRef = createRef<HTMLTextAreaElement>();
  const store = useAgentUiStore.getState();
  const draft = () => getAgentDraft(useAgentUiStore.getState(), thread.id);
  const input = () => container.querySelector('textarea')!;
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const click = (label: string) => act(async () => button(label).click());
  const type = (field: HTMLTextAreaElement | HTMLInputElement, text: string, at: number) => act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, text);
    field.setSelectionRange(at, at);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const key = (key: string, isComposing: boolean) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }));
  });
  const mount = (reviewing: boolean) => act(async () => root.render(
    <AgentComposer
      thread={thread} busy={false} awaitingAnswer={false} waitingForImages={false}
      textAreaRef={textAreaRef} reviewing={reviewing} sendDisabled
      onSend={() => { throw new Error('Sending is disabled'); }}
      onStop={() => { throw new Error('No running task'); }}
      onModelChange={(choice) => void updateAgentThreadModels(thread.id, choice)}
    />,
  ));

  beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await i18n.changeLanguage('zh');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    thread = createAgentThread('composer');
    useCanvasStore.getState().setCanvasData(images, []);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    useCanvasStore.getState().closeImageViewer();
    store.removeThread(thread.id);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  });

  it('deduplicates one batch before applying the six-image limit', () => {
    store.addDraftRefs(thread.id, [refs[0], ...refs]);
    expect(draft().refs).toEqual(refs.slice(0, 6));
  });

  it('keeps remaining mentions attached to the right image after removal', () => {
    store.addDraftRefs(thread.id, refs.slice(0, 3));
    store.setDraftText(thread.id, '【图片1】与【图片2】 [Image 3] 【图片2】 图片1');
    store.removeDraftRef(thread.id, refs[0].id);
    expect(draft().text).toBe('与【图片1】 [Image 2] 【图片1】 图片1');
  });

  it.each(['@', '＠'])('filters at %s, respects IME, inserts at the caret, and leaves sending disabled', async (trigger) => {
    await mount(false);
    await type(input(), `把${trigger}放大`, 2);
    const search = container.querySelector<HTMLInputElement>('[role="combobox"]')!;
    expect(document.activeElement).toBe(search);
    await type(search, '海', 1);
    expect(container.querySelectorAll('[role="listbox"]:not([aria-hidden]) [role="option"]')).toHaveLength(2);
    await key('Enter', true);
    expect(draft().refs).toHaveLength(0);
    await key('ArrowDown', false);
    await key('Enter', false);
    expect(draft().refs).toEqual([refs[1]]);
    expect(input().value).toBe('把【图片1】放大');
    expect(input().selectionStart).toBe(6);
    expect(document.activeElement).toBe(textAreaRef.current);
    expect(button('发送').disabled).toBe(true);
    await key('Enter', false);
    expect(draft().text).toBe('把【图片1】放大');
  });

  it('inserts at the selection, reorders, replaces, and previews original files in draft order', async () => {
    store.addDraftRefs(thread.id, refs.slice(0, 2));
    await mount(true);
    expect(input().placeholder).toBe('说说你想调整的地方…');
    expect(button('提交修改意见').disabled).toBe(true);
    await type(input(), '仿照某图', 4);
    input().setSelectionRange(2, 4);
    await click('插入图片1的编号');
    expect(draft().text).toBe('仿照【图片1】');
    await click('右移图片1');
    expect(draft().text).toBe('仿照【图片2】');
    expect(draft().refs).toEqual([refs[1], refs[0]]);
    await click('替换图片2');
    await key('Enter', false);
    expect(draft().text).toBe('仿照【图片2】');
    expect(draft().refs).toEqual([refs[1], refs[2]]);
    await click('预览图片2');
    expect(useCanvasStore.getState().imageViewer).toMatchObject({
      currentIndex: 1, currentNodeId: refs[2].id,
      imageList: ['https://example.test/image-1.png', 'https://example.test/image-2.png'],
    });
    await click('移除图片1');
    expect(draft()).toEqual({ text: '仿照【图片1】', refs: [refs[2]] });
  });

  it('explains the limit and keeps replacing and inserting available in a full draft', async () => {
    store.addDraftRefs(thread.id, refs);
    await i18n.changeLanguage('en');
    await mount(false);
    expect(button('Upload images').disabled).toBe(true);
    expect(button('Pick from canvas').disabled).toBe(true);
    expect(container.textContent).toContain('Limit of 6 images reached');
    await click('Insert image 6 into the prompt');
    await click('Replace image 6');
    await key('Enter', false);
    expect(draft().text).toBe('[Image 6]');
    expect(draft().refs[5]).toEqual(refs[6]);
    await click('Remove image 6');
    expect(input().value).toBe('');
    expect(button('Upload images').disabled).toBe(false);
  });

  it('cancels an empty search without changing the draft or taking focus from the editor', async () => {
    await mount(false);
    await type(input(), '请调整', 1);
    await click('从画布选择');
    const search = container.querySelector<HTMLInputElement>('[role="combobox"]')!;
    await type(search, '沙漠', 2);
    await key('Enter', false);
    expect(container.textContent).toContain('没有匹配的图片');
    await key('Escape', false);
    expect(draft()).toEqual({ text: '请调整', refs: [] });
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe(1);
  });

  it('keeps the existing image when a replacement file is empty and accepts a subsequent paste', async () => {
    store.addDraftRefs(thread.id, [refs[0]]);
    await mount(false);
    await click('替换图片1');
    await act(async () => {
      [...container.querySelectorAll('button')].find((button) => button.textContent === '上传替换图片')!.click();
      const file = container.querySelector<HTMLInputElement>('input[type=file]')!;
      const transfer = new DataTransfer();
      transfer.items.add(new File([], 'empty.png', { type: 'image/png' }));
      file.files = transfer.files;
      file.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('图片读取失败');
    expect(draft().refs).toEqual([refs[0]]);
    await act(async () => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'test.svg', { type: 'image/svg+xml' }));
      input().dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }));
      await expect.poll(() => draft().refs).toHaveLength(2);
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(draft().refs[1]).toMatchObject({ name: 'test.svg', source: expect.stringMatching(/^data:image\/svg\+xml;base64,/) });
  });

  it('links sent references to the original images and leaves deleted references readable', async () => {
    const sent = refs.slice(0, 2).map((ref) => ({ nodeId: ref.id }));
    await act(async () => root.render(<>
      <MessageRefChips refs={sent} />
      <MessageRefText text="使用【图片2】" refs={sent} />
    </>));
    const link = () => [...container.querySelectorAll('button')].find((button) => button.textContent === '【图片2】');
    await act(async () => link()!.click());
    expect(useCanvasStore.getState().imageViewer.currentNodeId).toBe(refs[1].id);
    await act(async () => useCanvasStore.getState().setCanvasData([images[0]], []));
    expect(link()).toBeUndefined();
    expect(container.textContent).toContain('使用【图片2】');
  });
});
