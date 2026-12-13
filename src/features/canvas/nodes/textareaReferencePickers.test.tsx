// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { canvasNodeFactory } from '../application/canvasServices';
import { CANVAS_NODE_TYPES, type SD2VideoGenNodeData, type StoryboardGenNodeData } from '../domain/canvasNodes';
import { SD2VideoGenNode } from './SD2VideoGenNode';
import { StoryboardGenNode } from './StoryboardGenNode';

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
  useCanvasStore.getState().setCanvasData([], []);
  vi.unstubAllGlobals();
});

const fields = ['video prompt', 'storyboard frame', 'storyboard global prompt'] as const;

async function mountEditor(field: typeof fields[number]) {
  const isVideo = field === 'video prompt';
  const node = isVideo
    ? canvasNodeFactory.createNode(CANVAS_NODE_TYPES.sd2VideoGen, { x: 0, y: 0 }, { prompt: '' })
    : canvasNodeFactory.createNode(CANVAS_NODE_TYPES.storyboardGen, { x: 0, y: 0 }, {
      gridRows: 1, gridCols: 1, globalPrompt: '',
      frames: [{ id: 'f1', description: '', referenceIndex: null }],
    });
  const uploads = [1, 2].map((index) => canvasNodeFactory.createNode(
    CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, { imageUrl: `data:image/svg+xml,%3Csvg%20id%3D%22${index}%22/%3E` },
  ));
  useCanvasStore.getState().setCanvasData([...uploads, node], uploads.map((upload, index) => ({
    id: `ref-${index}`, source: upload.id, target: node.id, ...(isVideo ? { targetHandle: 'target-images' } : {}),
  })));

  function Harness() {
    const current = useCanvasStore((state) => state.nodes.find((item) => item.id === node.id)!);
    return (
      <ReactFlowProvider>
        {isVideo
          ? <SD2VideoGenNode
            id={node.id} type={CANVAS_NODE_TYPES.sd2VideoGen} data={current.data as SD2VideoGenNodeData}
            selected={false} dragging={false} draggable selectable deletable isConnectable
            zIndex={0} positionAbsoluteX={0} positionAbsoluteY={0}
          />
          : <StoryboardGenNode id={node.id} data={current.data as StoryboardGenNodeData} />}
      </ReactFlowProvider>
    );
  }
  await act(async () => root.render(<Harness />));
  const editor = container.querySelectorAll('textarea')[field === 'storyboard frame' ? 1 : 0];
  editor.focus();
  return editor;
}

async function key(editor: HTMLTextAreaElement, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, ...init, cancelable: true, bubbles: true });
  await act(async () => { editor.dispatchEvent(event); });
  return !event.defaultPrevented;
}

function input(editor: HTMLTextAreaElement, data: string, inputType = 'insertText', isComposing = false) {
  return act(async () => {
    // Native edits update the value without using React's tracked setter.
    const start = editor.selectionStart;
    const next = editor.value.slice(0, start) + data + editor.value.slice(editor.selectionEnd);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, next);
    editor.setSelectionRange(start + data.length, start + data.length);
    editor.dispatchEvent(new InputEvent('input', { data, inputType, isComposing, bubbles: true }));
  });
}

function composition(editor: HTMLTextAreaElement, type: 'compositionstart' | 'compositionend', data: string) {
  const event = new CompositionEvent(type, { bubbles: true });
  Object.defineProperty(event, 'data', { value: data });
  return act(async () => { editor.dispatchEvent(event); });
}

async function typeAt(editor: HTMLTextAreaElement, trigger = '@') {
  if (await key(editor, trigger)) await input(editor, trigger);
}

const pickerItems = () => Array.from(container.querySelectorAll('button'))
  .filter((button) => /^图[12]$/.test(button.textContent?.trim() ?? ''));
const flushCaret = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });

describe.each(fields)('%s reference picker', (field) => {
  it.each(['@', '＠'])('replaces a directly typed %s with one reference', async (trigger) => {
    const editor = await mountEditor(field);
    await typeAt(editor, trigger);
    expect(pickerItems()).toHaveLength(2);
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图1');
    expect(pickerItems()).toHaveLength(0);
  });

  it.each(['@', '＠'])('opens only after the IME commits %s', async (trigger) => {
    const editor = await mountEditor(field);
    expect(await key(editor, '@', { keyCode: 229 })).toBe(true);
    await composition(editor, 'compositionstart', '');
    await key(editor, 'Process', { isComposing: true });
    await input(editor, trigger, 'insertCompositionText', true);
    expect(pickerItems()).toHaveLength(0);
    await composition(editor, 'compositionend', trigger);
    expect(editor.value).toBe(trigger);
    expect(pickerItems()).toHaveLength(2);
    await act(async () => pickerItems()[0].click());
    await flushCaret();
    expect(editor.value.trim()).toBe('@图1');
  });

  it('also opens when the IME inserts the character after compositionend', async () => {
    const editor = await mountEditor(field);
    await composition(editor, 'compositionstart', '');
    await composition(editor, 'compositionend', '@');
    expect(pickerItems()).toHaveLength(0);
    await input(editor, '@', 'insertFromComposition');
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图1');
  });

  it('dismisses with Escape without removing the typed character', async () => {
    const editor = await mountEditor(field);
    await typeAt(editor);
    expect(pickerItems()).toHaveLength(2);
    await key(editor, 'Escape');
    expect(pickerItems()).toHaveLength(0);
    expect(editor.value).toBe('@');
  });

  it('replaces both consecutive triggers without leaving either behind', async () => {
    const editor = await mountEditor(field);
    await typeAt(editor);
    await key(editor, 'Enter');
    await flushCaret();
    await typeAt(editor);
    await key(editor, 'ArrowDown');
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图1 @图2');

    if (field !== 'storyboard global prompt') {
      expect(await key(editor, 'Backspace')).toBe(false);
      await flushCaret();
      expect(editor.value.trim()).toBe('@图1');
    }
  });

  it('does not open from a paste ending in @', async () => {
    const editor = await mountEditor(field);
    await input(editor, 'see@', 'insertFromPaste');
    expect(pickerItems()).toHaveLength(0);
    expect(editor.value).toBe('see@');
  });
});
