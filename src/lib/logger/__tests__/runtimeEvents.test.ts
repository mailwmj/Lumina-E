// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { useCanvasStore } from '@/stores/canvasStore';
import { resetConfig, saveConfig } from '../config';
import { listenForRuntimeEvents, type RuntimeEvent } from '../runtimeEvents';

afterEach(() => {
  resetConfig();
  useCanvasStore.getState().closeImageViewer();
});

it('records viewer actions without source data, honors persistence changes and releases listeners', () => {
  const events: RuntimeEvent[] = [];
  const runtime = listenForRuntimeEvents(window, async event => { events.push(event); });
  const open = () => useCanvasStore.getState().openImageViewer('/private/photo.jpg', [], 'private-id');
  saveConfig({ persist: false });
  open();
  runtime.react(new TypeError('secret'));
  expect(events).toEqual([]);
  saveConfig({ persist: true });
  open();
  open();
  window.dispatchEvent(new CustomEvent('lumina:runtime-action', { detail: 'private text' }));
  runtime.dispose();
  window.dispatchEvent(new CustomEvent('lumina:runtime-action', { detail: 'project-open' }));
  expect(events).toEqual([{ kind: 'action', action: 'image-preview' }]);
});

it('keeps only packaged bundle coordinates, dropping stack text and untrusted paths', () => {
  const events: RuntimeEvent[] = [];
  const runtime = listenForRuntimeEvents(window, async event => { events.push(event); });
  try {
    const react = new RangeError('secret');
    react.stack = 'RangeError: secret\n    at render (http://tauri.localhost/assets/index-abc_19.js:5:44)';
    runtime.react(react);
    const fault = new ErrorEvent('error', {
      error: new TypeError('private'),
      message: 'user input',
      filename: 'tauri://localhost/assets/canvas-9.js', lineno: 4, colno: 10, cancelable: true,
    });
    window.dispatchEvent(fault);
    expect(fault.defaultPrevented).toBe(false);
    for (const filename of [
      'https://example.org/assets/secret.js', 'file:///private/secret.js',
      'http://tauri.localhost/assets/index.js?token=private', 'tauri://localhost/assets/../secret.js',
      'tauri://localhost/assets/' + 'X'.repeat(97) + '.js',
    ]) {
      window.dispatchEvent(new ErrorEvent('error', {
        error: new URIError('secret'), filename, lineno: 22, colno: 33,
      }));
    }
    expect(events).toEqual([
      { kind: 'react', category: 'range', bundle: 'index-abc_19.js', line: 5, column: 44 },
      { kind: 'error', category: 'type', bundle: 'canvas-9.js', line: 4, column: 10 },
      { kind: 'error', category: 'uri', bundle: '', line: 0, column: 0 },
    ]);
  } finally {
    runtime.dispose();
  }
});

it('limits a burst of distinct faults independently of action logging', () => {
  const events: RuntimeEvent[] = [];
  const runtime = listenForRuntimeEvents(window, async event => { events.push(event); });
  try {
    for (let n = 1; n <= 100; n++) {
      const error = new ReferenceError('secret');
      error.stack = `render@tauri://localhost/assets/app.js:${n}:2`;
      runtime.react(error);
    }
    expect(events).toHaveLength(16);
    useCanvasStore.getState().openImageViewer('photo.jpg');
    expect(events[events.length - 1]).toEqual({ kind: 'action', action: 'image-preview' });
  } finally {
    runtime.dispose();
  }
});

it('cannot reenter reporting through a stack getter', () => {
  const events: RuntimeEvent[] = [];
  const runtime = listenForRuntimeEvents(window, async event => { events.push(event); });
  try {
    const error = new Error('secret');
    Object.defineProperty(error, 'stack', {
      get() {
        window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('private') }));
        throw new Error('private');
      },
    });
    runtime.react(error);
    expect(events).toEqual([{ kind: 'react', category: 'other', bundle: '', line: 0, column: 0 }]);
  } finally {
    runtime.dispose();
  }
});
