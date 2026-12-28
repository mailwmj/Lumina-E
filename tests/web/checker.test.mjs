import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const entry = "open_project: 'desktopOnly'";
const call = "invoke('open_project')";

function check(source, entries) {
  const cwd = mkdtempSync('tmp-check-');
  try {
    const web = cwd + '/src/platform/web';
    mkdirSync(web + '/commands', { recursive: true });
    writeFileSync(web + '/commands.ts', "import { projects } from './commands/projects'; export const commands = { ...projects };");
    writeFileSync(web + '/commands/projects.ts', 'export const projects = {' + entries + '};');
    writeFileSync(cwd + '/src/caller.ts', "import { invoke, invoke as call } from '@tauri-apps/api/core';\n" + source);
    return execFileSync(process.execPath, [resolve('scripts/check-web-commands.mjs')], { cwd, encoding: 'utf8', stdio: 'pipe' });
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

it('rejects even one pending command', () => {
  expect(() => check(call, "open_project: 'pending'")).toThrow(/pending.*open_project/);
});
it('rejects a pending literal with a const assertion', () => {
  expect(() => check(call, "open_project: 'pending' as const")).toThrow(/pending.*open_project/);
});
it('accepts complete coverage', () => expect(check(call, entry)).toContain('pending (0)'));
it.each([
  [call, '', /登记.*open_project/],
  [call + ";invoke('x')", entry, /登记.*x/],
  [call + ";call<void>(\n 'renamed'\n)", entry, /登记.*renamed/],
  [call + ';call(cmd)', entry, /字面量/],
  ['', entry, /删除.*open_project/],
])('rejects invalid command coverage for %s', (source, entries, message) => {
  expect(() => check(source, entries)).toThrow(message);
});
