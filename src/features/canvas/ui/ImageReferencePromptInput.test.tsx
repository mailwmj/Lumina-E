// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { ImageReferencePromptInput } from './ImageReferencePromptInput';

const images = ['e1', 'e2', 'e3'].map((edgeId) => ({ edgeId, imageUrl: null, previewImageUrl: null }));
let container: HTMLDivElement; let root: Root; let latestValue = '';

type PromptItem = typeof images[number];

function Harness({ initial, items = images }: { initial: string; items?: PromptItem[] }) {
  const [value, setValue] = useState(initial);
  latestValue = value;
  return (
    <ImageReferencePromptInput
      value={value} imageInputs={items} placeholder="" ariaLabel="prompt"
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

// Types `data` at the caret and reports it through one input event, the way a
// browser does for a keystroke that produced no beforeinput.
function insertText(
  data: string,
  inputType = 'insertText',
  options: { isComposing?: boolean; eventData?: string | null } = {}
) {
  return act(async () => {
    const range = window.getSelection()!.getRangeAt(0);
    range.deleteContents();
    const text = document.createTextNode(data);
    range.insertNode(text);
    range.setStart(text, text.length);
    range.collapse(true);
    const event = new InputEvent('input', {
      inputType,
      data: options.eventData === undefined ? data : options.eventData,
      isComposing: options.isComposing ?? false,
      bubbles: true,
    });
    // Happy DOM normalizes `data: null` to an empty string; real IMEs report null.
    if (options.eventData === null) {
      Object.defineProperty(event, 'data', { value: null });
    }
    editor().dispatchEvent(event);
  });
}

function input(data: string, inputType = 'insertText', isComposing = false) {
  return insertText(data, inputType, { isComposing });
}

// Some engines fire the same input twice (composing + committed) without
// touching the DOM in between.
function repeatInput(inputType = 'insertCompositionText', data: string | null = null) {
  return act(async () => {
    editor().dispatchEvent(new InputEvent('input', { inputType, data, bubbles: true }));
  });
}

async function typeAt() {
  if (await key('@')) await input('@');
  await flush();
}

function placeCaret(node: Node, offset: number) {
  const range = document.createRange();
  range.setStart(node, offset); range.collapse(true);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
}

function composition(type: 'compositionstart' | 'compositionend', data: string | null) {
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

// --- L11 independent tests -------------------------------------------------

const chip = () => editor().querySelector<HTMLElement>('[data-image-reference-edge-id]')!;

it('opens the picker when the input event carries no data (IME without beforeinput)', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await insertText('@', 'insertText', { eventData: null });
  await flush();
  expect(latestValue).toBe('@');
  expect(options()).toHaveLength(3);

  await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e1}}');
});

it('opens when a typing input reports empty data but inserts @', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await insertText('@', 'insertText', { eventData: '' });
  expect(options()).toHaveLength(3);
});

it('does not open for pasted text ending in @', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await input('see@', 'insertFromPaste');
  expect(latestValue).toBe('see@');
  expect(options()).toHaveLength(0);
});

it.each([null, ''])('opens when compositionend reports %j but commits @', async (data) => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await composition('compositionstart', '');
  await key('Process', { isComposing: true });
  await input('@', 'insertCompositionText', true);
  expect(options()).toHaveLength(0);
  await composition('compositionend', data);
  await flush();
  expect(latestValue).toBe('@');
  expect(options()).toHaveLength(3);

  await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e1}}');
});

it('does not reopen for an unchanged @ after composition is cancelled', async () => {
  await act(async () => root.render(<Harness initial="see@" />));
  editor().focus(); placeCaretAtEnd();
  await composition('compositionstart', '');
  await composition('compositionend', '');
  expect(latestValue).toBe('see@');
  expect(options()).toHaveLength(0);
});

it('opens the picker for an insertText commit that reuses an already composing trigger', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await composition('compositionstart', '');
  await input('@', 'insertCompositionText', true);
  await composition('compositionend', '@');
  await flush();
  expect(options()).toHaveLength(3);
  // A second, DOM-neutral input event must not stack another trigger.
  await repeatInput();
  await flush();
  expect(latestValue).toBe('@');
  expect(options()).toHaveLength(3);

  await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e1}}');
});

it.each(['@', '＠'])('keeps exactly one %s after Escape closes an IME commit', async (trigger) => {
  await act(async () => root.render(<Harness initial="see" />));
  editor().focus(); placeCaretAtEnd();
  await composeAt(trigger);
  expect(options()).toHaveLength(3);
  await key('Escape'); await flush();
  expect(options()).toHaveLength(0);
  expect(latestValue).toBe(`see${trigger}`);
  expect(editor().textContent).toBe(`see${trigger}`);
});

it('leaves a plain @ in a prompt that has no reference images', async () => {
  await act(async () => root.render(<Harness initial="" items={[]} />));
  editor().focus(); placeCaretAtEnd();
  await typeAt();
  expect(latestValue).toBe('@');
  expect(options()).toHaveLength(0);
  expect(editor().textContent).toBe('@');
});

it('inserts nothing on an IME punctuation keydown that commits no character', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  // Composition keys fall through: no preventDefault, no synthesized trigger.
  expect(await key('@', { keyCode: 229 })).toBe(true);
  expect(await key('Process', { isComposing: true })).toBe(true);
  await flush();
  expect(latestValue).toBe('');
  expect(options()).toHaveLength(0);
});

it('filters by digits typed after an IME-committed trigger', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await composeAt('＠');
  await input('2'); await flush();
  expect(Array.from(options()).map((option) => option.textContent)).toEqual(['2']);
  await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e2}}');
});

it('keeps the caret after the inserted reference so the next trigger and text stay ordered', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus(); placeCaretAtEnd();
  await typeAt();
  await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e1}}');
  expect(options()).toHaveLength(0);

  await input('X'); await flush();
  expect(latestValue).toBe('{{image-ref:e1}}X');
  expect(options()).toHaveLength(0);

  await typeAt();
  expect(options()).toHaveLength(3);
  await key('ArrowRight'); await key('Enter'); await flush();
  expect(latestValue).toBe('{{image-ref:e1}}X{{image-ref:e2}}');
  expect(latestValue).not.toMatch(/[@＠]/);
});

it('replaces a trigger typed between an existing reference and following text', async () => {
  await act(async () => root.render(<Harness initial={'a{{image-ref:e1}}b'} />));
  editor().focus();
  placeCaret(chip().nextSibling!, 1);
  await typeAt();
  expect(options()).toHaveLength(3);
  await key('ArrowRight'); await key('Enter'); await flush();
  expect(latestValue).toBe('a{{image-ref:e1}}{{image-ref:e2}}b');
});

it('replaces a trigger typed in front of an existing reference', async () => {
  await act(async () => root.render(<Harness initial={'a{{image-ref:e1}}b'} />));
  editor().focus();
  placeCaret(chip().previousSibling!, 0);
  await typeAt();
  expect(options()).toHaveLength(3);
  await key('ArrowRight'); await key('Enter'); await flush();
  expect(latestValue).toBe('a{{image-ref:e2}}{{image-ref:e1}}b');
});

it('maps a caret inside the reference chip to the end of its marker', async () => {
  await act(async () => root.render(<Harness initial={'a{{image-ref:e1}}b'} />));
  editor().focus();
  placeCaret(chip(), 0);
  expect(await key('Backspace')).toBe(false);
  await flush();
  expect(latestValue).toBe('ab');
});

it('deletes a reference selected across the chip on Backspace', async () => {
  await act(async () => root.render(<Harness initial={'ab{{image-ref:e1}}cd'} />));
  editor().focus();
  const before = editor().childNodes[0];
  const after = editor().childNodes[editor().childNodes.length - 1];
  const range = document.createRange();
  range.setStart(before, 1);
  range.setEnd(after, 1);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);

  expect(await key('Backspace')).toBe(false);
  await flush();
  expect(latestValue).toBe('ad');
});

it('ignores a zero-width caret anchor inside plain text when placing the trigger', async () => {
  await act(async () => root.render(<Harness initial="" />));
  editor().focus();
  const text = document.createTextNode('a\u200Bb');
  editor().replaceChildren(text);
  placeCaret(text, 2);
  await typeAt();
  expect(options()).toHaveLength(3);
  await key('Enter'); await flush();
  expect(latestValue).toBe('a{{image-ref:e1}}b');
});

it('places the trigger on the second line of a browser-created block', async () => {
  await act(async () => root.render(<Harness initial={'first\n'} />));
  editor().focus();
  const line = document.createElement('div');
  const text = document.createTextNode('second');
  line.append(text);
  editor().append(line);
  placeCaret(text, 3);
  await typeAt();
  expect(options()).toHaveLength(3);
  await key('Enter'); await flush();
  expect(latestValue).toBe('first\nsec{{image-ref:e1}}ond\n');
});

it('places the trigger for a caret anchored on the editor element itself', async () => {
  await act(async () => root.render(<Harness initial={'a{{image-ref:e1}}b'} />));
  editor().focus();
  // WebKit reports boundary carets as (root, childIndex) rather than a text node.
  placeCaret(editor(), 1);
  await typeAt();
  expect(options()).toHaveLength(3);
  await key('ArrowRight'); await key('Enter'); await flush();
  expect(latestValue).toBe('a{{image-ref:e2}}{{image-ref:e1}}b');
});

it('places the trigger on an empty browser-created line', async () => {
  await act(async () => root.render(<Harness initial={'first\n'} />));
  editor().focus();
  const line = document.createElement('div');
  line.append(document.createElement('br'));
  editor().append(line);
  placeCaret(line, 0);
  await typeAt();
  expect(options()).toHaveLength(3);
  await key('Enter'); await flush();
  expect(latestValue).toBe('first\n{{image-ref:e1}}\n');
});

it('places the trigger inside text that follows an existing reference', async () => {
  await act(async () => root.render(<Harness initial={'see {{image-ref:e1}} here'} />));
  editor().focus();
  placeCaret(editor().childNodes[editor().childNodes.length - 1], 2);
  await typeAt();
  expect(options()).toHaveLength(3);
  await key('ArrowRight'); await key('Enter'); await flush();
  expect(latestValue).toBe('see {{image-ref:e1}} h{{image-ref:e2}}ere');
});
