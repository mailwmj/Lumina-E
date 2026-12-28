import type { InvokeArgs, InvokeOptions } from '@tauri-apps/api/core';
import { sessionCatalog } from './commands/sessionCatalog';
import { projects } from './commands/projects';
import { assets } from './commands/assets';
import { generation } from './commands/generation';
import { images } from './commands/images';
import { files } from './commands/files';
import { desktop } from './commands/desktop';

export type Handler = (args?: InvokeArgs, options?: InvokeOptions) => unknown;
export const commands = {
  ...sessionCatalog,
  ...projects,
  ...assets,
  ...generation,
  ...images,
  ...files,
  ...desktop,
} satisfies Record<string, Handler | 'pending' | 'desktopOnly'>;

export function supportsCommand(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(commands, name) && typeof commands[name as keyof typeof commands] === 'function';
}
