import type { InvokeArgs, InvokeOptions } from '@tauri-apps/api/core';
import { commands, type Handler } from './commands';

export const isTauri = () => true;
export const convertFileSrc = (path: string) => path;

export async function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  if (!Object.prototype.hasOwnProperty.call(commands, command)) throw new Error('Unknown command: ' + command);
  const handler: Handler | string = commands[command as keyof typeof commands];
  if (typeof handler !== 'function') throw new Error(command + ': ' + handler);
  return await handler(args, options) as T;
}

export class Channel {
  constructor() { throw new Error('Channel: desktopOnly'); }
}
