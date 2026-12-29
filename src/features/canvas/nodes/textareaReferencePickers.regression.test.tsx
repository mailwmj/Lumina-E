// @vitest-environment happy-dom
import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider, useReactFlowStoreApi } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { canvasNodeFactory } from '../application/canvasServices';
import {
  CANVAS_NODE_TYPES, type CanvasNodeData, type CanvasNodeType,
  type SD2VideoGenNodeData, type StoryboardGenNodeData,
} from '../domain/canvasNodes';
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

type Field = 'video prompt' | 'storyboard frame' | 'storyboard global prompt';

const IMAGE_FIELDS: Field[] = ['video prompt', 'storyboard frame', 'storyboard global prompt'];

function uploadNode(type: CanvasNodeType, data: Partial<CanvasNodeData>) {
  return canvasNodeFactory.createNode(type, { x: 0, y: 0 }, data);
}

interface MountOptions {
  field: Field;
  images?: number;
  videos?: number;
  audios?: number;
  frameCount?: number;
  zoom?: number;
}

function ViewportZoom({ zoom }: { zoom: number }) {
  const store = useReactFlowStoreApi().viewportStore;
  useLayoutEffect(() => store.setState({ transform: [0, 0, zoom] }), [store, zoom]);
  return null;
}

async function mount(options: MountOptions) {
  const { field, images = 2, videos = 0, audios = 0, frameCount = 1, zoom = 1 } = options;
  const isVideo = field === 'video prompt';
  const node = isVideo
    ? canvasNodeFactory.createNode(CANVAS_NODE_TYPES.sd2VideoGen, { x: 0, y: 0 }, { prompt: '', generationMode: 'multimodal' })
    : canvasNodeFactory.createNode(CANVAS_NODE_TYPES.storyboardGen, { x: 0, y: 0 }, {
      gridRows: 1,
      gridCols: Math.max(1, frameCount),
      globalPrompt: '',
      frames: Array.from({ length: frameCount }, (_, index) => ({
        id: `f${index + 1}`, description: '', referenceIndex: null,
      })),
    });
  const imageNodes = Array.from({ length: images }, (_, index) => uploadNode(
    CANVAS_NODE_TYPES.upload,
    { imageUrl: `data:image/svg+xml,%3Csvg%20id%3D%22${index}%22/%3E` }
  ));
  const videoNodes = Array.from({ length: videos }, (_, index) => uploadNode(
    CANVAS_NODE_TYPES.videoUpload,
    { videoUrl: `https://example.test/video-${index}.mp4` }
  ));
  const audioNodes = Array.from({ length: audios }, (_, index) => uploadNode(
    CANVAS_NODE_TYPES.audioUpload,
    { sourceFileName: `audio-${index}.mp3` }
  ));
  const sources: { node: { id: string }; handle?: string }[] = [
    ...imageNodes.map((item) => ({ node: item, handle: isVideo ? 'target-images' : undefined })),
    ...videoNodes.map((item) => ({ node: item, handle: 'target-videos' })),
    ...audioNodes.map((item) => ({ node: item, handle: 'target-audios' })),
  ];
  const edges = sources.map((source, index) => ({
    id: `edge-${index}`, source: source.node.id, target: node.id,
    ...(source.handle ? { targetHandle: source.handle } : {}),
  }));
  useCanvasStore.getState().setCanvasData([...imageNodes, ...videoNodes, ...audioNodes, node], edges);

  function Harness() {
    const current = useCanvasStore((state) => state.nodes.find((item) => item.id === node.id)!);
    return (
      <ReactFlowProvider>
        <ViewportZoom zoom={zoom} />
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
  const textareas = Array.from(container.querySelectorAll('textarea')) as HTMLTextAreaElement[];
  const editor = field === 'storyboard global prompt' ? textareas[0]
    : field === 'storyboard frame' ? textareas[1] : textareas[0];
  editor.focus();
  return { editor, textareas };
}

async function key(editor: HTMLTextAreaElement, keyName: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: keyName, ...init, cancelable: true, bubbles: true });
  await act(async () => { editor.dispatchEvent(event); });
  return !event.defaultPrevented;
}

interface InsertOptions {
  data?: string | null;
  inputType?: string;
  isComposing?: boolean;
}

function insert(editor: HTMLTextAreaElement, text: string, options: InsertOptions = {}) {
  const { data = text, inputType = 'insertText', isComposing = false } = options;
  return act(async () => {
    const start = editor.selectionStart;
    const next = editor.value.slice(0, start) + text + editor.value.slice(editor.selectionEnd);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, next);
    editor.setSelectionRange(start + text.length, start + text.length);
    editor.dispatchEvent(new InputEvent('input', { data, inputType, isComposing, bubbles: true }));
  });
}

function composition(editor: HTMLTextAreaElement, type: 'compositionstart' | 'compositionend', data: string | null) {
  const event = new CompositionEvent(type, { bubbles: true });
  Object.defineProperty(event, 'data', { value: data });
  return act(async () => { editor.dispatchEvent(event); });
}

async function typeAt(editor: HTMLTextAreaElement, trigger = '@') {
  await key(editor, trigger);
  await insert(editor, trigger);
}

const pickerItems = () => Array.from(container.querySelectorAll('button'))
  .filter((button) => /^(图|视频|音频)\d+$/.test(button.textContent?.trim() ?? ''));
const flushCaret = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
const pointerDownOn = (target: Element) => act(async () => {
  target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
});

describe.each(IMAGE_FIELDS)('%s picker regression', (field) => {
  it('leaves @ as plain text and keeps Enter working when nothing is connected', async () => {
    const { editor } = await mount({ field, images: 0, videos: 0, audios: 0 });
    await typeAt(editor);
    expect(pickerItems()).toHaveLength(0);
    expect(editor.value).toBe('@');
    expect(await key(editor, 'Enter')).toBe(true);
    expect(editor.value).toBe('@');
  });

  it('does not open for an IME @ keydown that commits no character yet', async () => {
    const { editor } = await mount({ field });
    await insert(editor, 'a');
    expect(await key(editor, '@', { keyCode: 229 })).toBe(true);
    expect(pickerItems()).toHaveLength(0);
    expect(editor.value).toBe('a');
  });

  it('wraps the highlighted option with ArrowUp and ArrowDown', async () => {
    const { editor } = await mount({ field });

    await typeAt(editor);
    await key(editor, 'ArrowUp');
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图2');

    await typeAt(editor);
    await key(editor, 'ArrowDown');
    expect(await key(editor, 'Enter')).toBe(false);
    await flushCaret();
    expect(editor.value.trim()).toBe('@图2 @图2');

    await typeAt(editor);
    await key(editor, 'ArrowDown');
    await key(editor, 'ArrowDown');
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图2 @图2 @图1');
  });

  it('applies every ArrowDown even when React batches the arrows and Enter', async () => {
    const { editor } = await mount({ field });
    await typeAt(editor);
    await act(async () => {
      for (const key of ['ArrowDown', 'ArrowDown']) {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      }
    });
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图1');

    await typeAt(editor);
    await act(async () => {
      for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter']) {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      }
    });
    await flushCaret();
    expect(editor.value.trim()).toBe('@图1 @图2');
  });

  it('filters a numeric query and replaces the trigger and query without touching the suffix', async () => {
    const { editor } = await mount({ field });
    await insert(editor, 'ab');
    editor.setSelectionRange(1, 1);
    await typeAt(editor, '＠');
    expect(editor.value).toBe('a＠b');
    expect(editor.selectionStart).toBe(2);
    expect(pickerItems()).toHaveLength(2);
    await insert(editor, '2');
    expect(editor.value).toBe('a＠2b');
    expect(pickerItems().map((button) => button.textContent?.trim())).toEqual(['图2']);

    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value).toBe('a @图2 b');
    expect(editor.selectionStart).toBe('a @图2 '.length);
  });

  it('restores the full list when Backspace clears the query and preserves a later query on Escape', async () => {
    const { editor } = await mount({ field });
    await typeAt(editor);
    await insert(editor, '2');
    expect(pickerItems()).toHaveLength(1);
    expect(await key(editor, 'Backspace')).toBe(true);
    editor.setSelectionRange(1, 2);
    await insert(editor, '', { data: null, inputType: 'deleteContentBackward' });
    expect(pickerItems()).toHaveLength(2);

    await insert(editor, '1');
    expect(pickerItems()).toHaveLength(1);
    await key(editor, 'Escape');
    expect(pickerItems()).toHaveLength(0);
    expect(editor.value).toBe('@1');
  });

  it('replaces the trigger where it was typed and leaves the caret after the reference', async () => {
    const { editor } = await mount({ field });
    await insert(editor, 'ab');
    editor.setSelectionRange(1, 1);
    await typeAt(editor);
    expect(editor.value).toBe('a@b');
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value).toBe('a @图1 b');
    expect(editor.selectionStart).toBe('a @图1 '.length);
    expect(editor.selectionEnd).toBe('a @图1 '.length);
    expect(document.activeElement).toBe(editor);
  });

  it('inserts the clicked option and closes the list', async () => {
    const { editor } = await mount({ field });
    await typeAt(editor);
    await act(async () => pickerItems()[1].click());
    await flushCaret();
    expect(editor.value.trim()).toBe('@图2');
    expect(pickerItems()).toHaveLength(0);
  });

  it('closes on an outside pointer press and stays open for a press inside the node', async () => {
    const { editor } = await mount({ field });
    await typeAt(editor);
    await pointerDownOn(editor);
    expect(pickerItems()).toHaveLength(2);
    await pointerDownOn(document.body);
    expect(pickerItems()).toHaveLength(0);
    expect(editor.value).toBe('@');
  });

  it('keeps exactly one @ after Escape and lets the next Enter insert a newline', async () => {
    const { editor } = await mount({ field });
    await typeAt(editor);
    expect(await key(editor, 'Escape')).toBe(false);
    expect(await key(editor, 'Escape')).toBe(true);
    expect(pickerItems()).toHaveLength(0);
    expect(editor.value).toBe('@');
    expect(await key(editor, 'Enter')).toBe(true);
  });

  it('treats a null input data commit as a typed @', async () => {
    const { editor } = await mount({ field });
    await insert(editor, '@', { data: null });
    expect(editor.value).toBe('@');
    expect(pickerItems()).toHaveLength(2);
  });

  it('opens after a compositionend that carries no data but changed the value', async () => {
    const { editor } = await mount({ field });
    await composition(editor, 'compositionstart', '');
    await key(editor, 'Process', { isComposing: true });
    await insert(editor, '@', { inputType: 'insertCompositionText', isComposing: true });
    expect(pickerItems()).toHaveLength(0);
    await composition(editor, 'compositionend', null);
    expect(pickerItems()).toHaveLength(2);
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图1');
  });

  it.each(['insertFromPaste', 'insertFromDrop', 'insertReplacementText'])(
    'ignores a %s commit that ends with @',
    async (inputType) => {
      const { editor } = await mount({ field });
      await insert(editor, 'see@', { inputType });
      expect(pickerItems()).toHaveLength(0);
      expect(editor.value).toBe('see@');
    }
  );
});

describe('scroll mirror sync', () => {
  it('copies the textarea scroll offset to the highlight layer after a selection', async () => {
    const { editor } = await mount({ field: 'video prompt' });
    const highlight = editor.previousElementSibling as HTMLDivElement;
    await insert(editor, 'first line\nsecond line');
    editor.scrollTop = 14;
    await typeAt(editor);
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('first line\nsecond line @图1');
    expect(highlight.scrollTop).toBe(14);
  });
});

describe('video prompt references', () => {
  it('uses the @图/@视频/@音频 markers for the connected media types', async () => {
    const { editor } = await mount({ field: 'video prompt', images: 1, videos: 1, audios: 1 });
    await typeAt(editor);
    expect(pickerItems().map((button) => button.textContent?.trim())).toEqual(['图1', '视频1', '音频1']);

    await key(editor, 'ArrowDown');
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@视频1');

    await typeAt(editor);
    await key(editor, 'ArrowDown');
    await key(editor, 'ArrowDown');
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@视频1 @音频1');
  });

  it('filters by the displayed number within each media type and inserts the clicked match', async () => {
    const { editor } = await mount({ field: 'video prompt', images: 2, videos: 2, audios: 2 });
    await typeAt(editor);
    await insert(editor, '2');
    expect(pickerItems().map((button) => button.textContent?.trim())).toEqual(['图2', '视频2', '音频2']);
    await act(async () => pickerItems()[1].click());
    await flushCaret();
    expect(editor.value.trim()).toBe('@视频2');
  });

  it('anchors in node-local units using the current React Flow zoom', async () => {
    const { editor } = await mount({ field: 'video prompt', zoom: 2 });
    const promptContainer = editor.parentElement!.parentElement!;
    promptContainer.getBoundingClientRect = () => new DOMRect(100, 50, 400, 160);
    editor.getBoundingClientRect = () => new DOMRect(140, 60, 320, 140);
    await typeAt(editor);
    const panel = pickerItems()[0].parentElement!.parentElement!;
    expect(panel.style.left).toBe('20px');
    // happy-dom has no glyph metrics. The 10px offset and 4px gap both scale by 1/2.
    expect(panel.style.top).toBe('7px');
  });

  it('leaves a 4px gap below the trigger inside the prompt container', async () => {
    const { editor } = await mount({ field: 'video prompt' });
    await typeAt(editor);
    const panel = Array.from(container.querySelectorAll<HTMLDivElement>('div'))
      .find((element) => element.style.top !== '' && element.style.left !== '' && element.querySelector('button'));
    expect(panel).toBeTruthy();
    expect(panel!.style.top).toBe('4px');
    expect(panel!.style.left).toBe('0px');
  });
});

describe('storyboard pickers', () => {
  it('filters multi-digit references by prefix without renumbering matches', async () => {
    const { editor } = await mount({ field: 'storyboard global prompt', images: 12 });
    await typeAt(editor);
    await insert(editor, '1');
    expect(pickerItems().map((button) => button.textContent?.trim())).toEqual(['图1', '图10', '图11', '图12']);
    await insert(editor, '2');
    expect(pickerItems().map((button) => button.textContent?.trim())).toEqual(['图12']);
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图12');
  });

  it.each([
    { text: '9', inputType: 'insertText' },
    { text: 'x', inputType: 'insertText' },
    { text: '2', inputType: 'insertFromPaste' },
  ])('closes without consuming $text from $inputType', async ({ text, inputType }) => {
    const { editor } = await mount({ field: 'storyboard frame' });
    await typeAt(editor);
    await insert(editor, text, { inputType });
    expect(pickerItems()).toHaveLength(0);
    expect(editor.value).toBe(`@${text}`);
    expect(await key(editor, 'Enter')).toBe(true);
  });

  it('uses the same 4px gap for a frame as for a video prompt', async () => {
    const { editor } = await mount({ field: 'storyboard frame' });
    await typeAt(editor);
    const panel = Array.from(container.querySelectorAll<HTMLDivElement>('div'))
      .find((element) => element.style.top !== '' && element.style.left !== '' && element.querySelector('button'));
    expect(panel).toBeTruthy();
    expect(panel!.style.top).toBe('4px');
  });

  it('keeps the picker of one frame description independent from another frame', async () => {
    const { textareas } = await mount({ field: 'storyboard frame', frameCount: 2, images: 2 });
    const [globalPrompt, firstFrame, secondFrame] = textareas;
    expect(globalPrompt).toBeTruthy();
    expect(secondFrame).toBeTruthy();

    secondFrame.focus();
    await typeAt(secondFrame);
    expect(pickerItems()).toHaveLength(2);
    await key(secondFrame, 'Enter');
    await flushCaret();
    expect(secondFrame.value.trim()).toBe('@图1');
    expect(firstFrame.value).toBe('');

    firstFrame.focus();
    await typeAt(firstFrame);
    await key(firstFrame, 'ArrowDown');
    await key(firstFrame, 'Enter');
    await flushCaret();
    expect(firstFrame.value.trim()).toBe('@图2');
    expect(secondFrame.value.trim()).toBe('@图1');
    expect(globalPrompt.value).toBe('');
  });
});

describe('reference deletion', () => {
  it.each(['video prompt', 'storyboard frame'] as Field[])('deletes a whole reference on forward Delete in the %s', async (field) => {
    const { editor } = await mount({ field });
    await typeAt(editor);
    await key(editor, 'Enter');
    await flushCaret();
    expect(editor.value.trim()).toBe('@图1');
    editor.setSelectionRange(0, 0);
    expect(await key(editor, 'Delete')).toBe(false);
    await flushCaret();
    expect(editor.value.trim()).toBe('');
  });
});
