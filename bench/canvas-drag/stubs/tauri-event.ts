// Bench-only stub for @tauri-apps/api/event.
type UnlistenFn = () => void;
type Handler<T> = (event: { event: string; payload: T; id: number }) => void;

export async function listen<T>(_event: string, _handler: Handler<T>): Promise<UnlistenFn> {
  return () => undefined;
}

export async function once<T>(_event: string, _handler: Handler<T>): Promise<UnlistenFn> {
  return () => undefined;
}

export async function emit(_event: string, _payload?: unknown): Promise<void> {
  return undefined;
}

export async function emitTo(_target: string, _event: string, _payload?: unknown): Promise<void> {
  return undefined;
}

export default { listen, once, emit, emitTo };
