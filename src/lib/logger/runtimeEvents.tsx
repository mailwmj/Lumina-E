import { isDesktop } from '@/platform/runtime';
import { Component, type ReactNode } from 'react';
import { loadConfig } from './config';

const actions = [
  'project-open', 'safe-open', 'project-close', 'canvas-ready', 'image-import', 'image-preview',
  'image-generate', 'video-generate', 'model-open', 'export', 'agent',
] as const;
type Action = typeof actions[number];
const ACTION_EVENT = 'lumina:runtime-action';

type Category = 'type' | 'range' | 'reference' | 'syntax' | 'uri' | 'abort' | 'network' | 'quota' | 'other';
type Fault = {
  kind: 'error' | 'rejection' | 'react';
  category: Category;
  bundle: string;
  line: number;
  column: number;
};
export type RuntimeEvent = Fault | { kind: 'action'; action: Action };

export function recordRuntimeAction(action: Action): void {
  if (isDesktop() && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(ACTION_EVENT, { detail: action }));
  }
}

function category(error: unknown): Category {
  if (error instanceof TypeError) return 'type';
  if (error instanceof RangeError) return 'range';
  if (error instanceof ReferenceError) return 'reference';
  if (error instanceof SyntaxError) return 'syntax';
  if (error instanceof URIError) return 'uri';
  if (error instanceof DOMException) {
    if (error.name === 'AbortError') return 'abort';
    if (error.name === 'NetworkError') return 'network';
    if (error.name === 'QuotaExceededError') return 'quota';
  }
  return 'other';
}

function coordinate(value: number): number {
  return Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff ? value : 0;
}

// Only accept a packaged Tauri script. Never pass stack text or a URL to IPC.
const bundledScript = /^(?:https?:\/\/tauri\.localhost|tauri:\/\/localhost)\/assets\/([A-Za-z0-9_-]{1,96}\.js)$/;
function locationOf(error: unknown, event: ErrorEvent | null) {
  if (event) {
    const bundle = bundledScript.exec(event.filename)?.[1];
    if (bundle) return { bundle, line: coordinate(event.lineno), column: coordinate(event.colno) };
  }
  const stack = error instanceof Error ? error.stack : null;
  if (typeof stack === 'string') {
    for (const frame of stack.slice(0, 8192).split('\n', 16)) {
      const match = /^(?:\s*at (?:[^()]*\()?|[^@]*@)([^\s()@]+):(\d{1,10}):(\d{1,10})\)?$/.exec(frame);
      if (!match) continue;
      const bundle = bundledScript.exec(match[1])?.[1];
      if (bundle) return { bundle, line: coordinate(Number(match[2])), column: coordinate(Number(match[3])) };
    }
  }
  return { bundle: '', line: 0, column: 0 };
}

export function listenForRuntimeEvents(target: Window, send: (event: RuntimeEvent) => Promise<void>) {
  let reporting = false;
  let started = performance.now();
  let faults = 0;
  let operations = 0;
  const recent = new Map<string, number>();

  async function deliver(event: RuntimeEvent) {
    try {
      await send(event);
    } catch {
      // A missing or closed IPC channel must never raise another unhandled rejection.
    }
  }

  function report(kind: RuntimeEvent['kind'], build: () => RuntimeEvent): void {
    if (reporting || loadConfig()?.persist !== true) return;
    const now = performance.now();
    if (now - started >= 60_000) {
      started = now;
      faults = operations = 0;
      recent.clear();
    }
    const action = kind === 'action';
    if (action ? operations >= 48 : faults >= 16) return;
    reporting = true;
    try {
      const event = build();
      const key = JSON.stringify(event);
      const last = recent.get(key);
      if (last !== undefined && now - last < (action ? 500 : 2_000)) return;
      recent.set(key, now);
      if (action) operations++;
      else faults++;
      void deliver(event);
    } finally {
      reporting = false;
    }
  }

  function fault(kind: Fault['kind'], error: unknown, event: ErrorEvent | null) {
    report(kind, () => {
      try {
        return { kind, category: category(error), ...locationOf(error, event) };
      } catch {
        // A rejection may contain an arbitrary proxy or a throwing stack getter.
        return { kind, category: 'other', bundle: '', line: 0, column: 0 };
      }
    });
  }

  function action(event: Event) {
    if (!(event instanceof CustomEvent)) return;
    const value = actions.find(item => item === event.detail);
    if (value) report('action', () => ({ kind: 'action', action: value }));
  }
  const onError = (event: ErrorEvent) => fault('error', event.error, event);
  const onRejection = (event: PromiseRejectionEvent) => fault('rejection', event.reason, null);
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  target.addEventListener(ACTION_EVENT, action);
  return {
    react: (error: unknown) => fault('react', error, null),
    dispose() {
      target.removeEventListener('error', onError);
      target.removeEventListener('unhandledrejection', onRejection);
      target.removeEventListener(ACTION_EVENT, action);
    },
  };
}

// React 18 has no createRoot onUncaughtError. Rethrow for the root's default handling.
export class RuntimeErrorBoundary extends Component<{ children: ReactNode; onFailure: (error: unknown) => void }> {
  componentDidCatch(error: Error) {
    this.props.onFailure(error);
    throw error;
  }

  render() {
    return this.props.children;
  }
}
