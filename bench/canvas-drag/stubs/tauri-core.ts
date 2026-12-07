// Bench-only stub for @tauri-apps/api/core.
// The bench mounts the real canvas in a plain browser; every IPC call resolves
// with an empty value so no Tauri runtime is required. Never imported by src/.
export class Channel<T = unknown> {
  onmessage: ((message: T) => void) | null = null;

  toJSON(): string {
    return '__CHANNEL__:bench:0';
  }
}

export async function invoke<T>(_cmd: string, _args?: unknown): Promise<T> {
  return undefined as unknown as T;
}

export function isTauri(): boolean {
  return false;
}

export function convertFileSrc(filePath: string): string {
  return filePath;
}

export const transformCallback = (callback: unknown): number => {
  void callback;
  return 0;
};

export default { invoke, isTauri, convertFileSrc, Channel };
