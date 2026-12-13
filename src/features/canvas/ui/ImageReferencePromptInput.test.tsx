// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { ImageReferencePromptInput } from './ImageReferencePromptInput';

const images = ['e1', 'e2', 'e3'].map((edgeId) => ({ edgeId, imageUrl: null, previewImageUrl: null }));
let container: HTMLDivElement; let root: Root; let latestValue = '';

function Harness({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  latestValue = value;
  return (
    <ImageReferencePromptInput
      value={value} imageInputs={images} placeholder="" ariaLabel="prompt"
      onValueChange={(next) => setValue(next)}
    />
  );
}

const editor = () => container.querySelector<HTMLDivElement>('[role="textbox"]')!;
const options = () => document.body.querySelectorAll('[role="option"]');
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
async function key(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { editor().dispatchEvent(event); });
  return !event.defaultPrevented;
}

function input(data: string, inputType = 'insertText', isComposing = false) {
  return act(async () => {
    const range = window.getSelection()!.getRangeAt(0);
    range.deleteContents();
    const text = document.createTextNode(data);
    range.insertNode(text);
    range.setStart(text, text.length);
    range.collapse(true);
    editor().dispatchEvent(new InputEvent('input', { inputType, data, isComposing, bubbles: true }));
  });
}

async function typeAt() {
  if (await key('@')) await input('@');
  await flush();
}

function composition(type: 'compositionstart' | 'compositionend', data: string) {
  const event = new CompositionEvent(type, { bubbles: true });
  // Happy DOM does not copy CompositionEventInit.data onto the event.
  Object.defineProperty(event, 'data', { value: data });
  return act(async () => { editor().dispatchEvent(event); });
}

async function composeAt(data: string) {
  await composition('compositionstart', '');
  await key('Process', { isComposing: true });
  await input(data, 'insertCompositionText', true);
  expect(options()).toHaveLength(0);
  await composition('compositionend', data);
  await flush();
}
function placeCaretAtEnd() {
  const range = document.createRange();
  range.selectNodeContents(editor()); range.collapse(false);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); await i18n.changeLanguage('zh');
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals();
});

it('keeps a typed @ as text when the picker is dismissed', async () => {
  await act(async () => root.render(<Harness initial="see" />));
  editor().focus(); placeCaretAtEnd();
  await typeAt();
  expect(latestValue).toBe('see@');
  expect(options()).toHaveLength(3);

  await key('Escape'); await flush();
  expect(options()).toHaveLength(0);
  expect(latestValue).toBe('see@');
});

it.each(['@', '＠'])('filters by the number typed after %s and replaces both on Enter', async (trigger) => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await input(trigger); await flush();

  await input('2');
  await flush();
  expect(Array.from(options()).map((option) => option.textContent)).toEqual(['2']);

  await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e2}}');
  expect(options()).toHaveLength(0);
});

it.each([
  ['direct keyboard input', typeAt],
  ['an IME commit', () => composeAt('@')],
  ['a fullwidth IME commit', () => composeAt('＠')],
  ['a native input after compositionend', async () => {
    await composition('compositionstart', '');
    await composition('compositionend', '@');
    await input('@');
    await flush();
  }],
  ['an IME punctuation keydown followed by a native commit', async () => {
    await key('@', { keyCode: 229 });
    await flush();
    await composeAt('@');
  }],
])('replaces the single typed trigger with one reference after %s', async (_name, typeTrigger) => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await typeTrigger();
  expect(latestValue).toMatch(/^[@＠]$/);
  expect(options()).toHaveLength(3);

  await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e1}}');
  expect(editor().textContent?.match(/图片 \d+|[@＠]/g)).toEqual(['图片 1']);
  expect(options()).toHaveLength(0);
});

it('replaces a trigger at the caret within a browser-created line without consuming surrounding text', async () => {
  await act(async () => root.render(<Harness initial={'first\n'} />));
  editor().focus();
  const line = document.createElement('div');
  const text = document.createTextNode('see here');
  line.append(text);
  editor().append(line);
  window.getSelection()!.collapse(text, 3);
  await typeAt();
  expect(options()).toHaveLength(3);

  await key('Enter'); await flush();
  expect(latestValue).toBe('first\nsee{{image-ref:e1}} here\n');
});

it('inserts consecutive references at the caret and deletes the last one with one Backspace', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await typeAt();
  await key('Enter'); await flush();
  await typeAt();
  await key('ArrowRight'); await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e1}}{{image-ref:e2}}');
  expect(editor().textContent?.match(/图片 \d+|[@＠]/g)).toEqual(['图片 1', '图片 2']);

  expect(await key('Backspace')).toBe(false);
  await flush();
  expect(latestValue).toBe('{{image-ref:e1}}');
});
