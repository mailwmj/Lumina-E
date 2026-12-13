import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildUpdateManifest } from './updateManifest.mjs';

const input = {
  version: '0.2.100',
  notes: '## 修复\n\n- 更新说明。',
  pubDate: '2026-12-13T08:00:00.000Z',
  baseUrl: 'https://luminae.wmj.lol/updates',
  windows: { file: 'Lumina_0.2.100_x64-setup.exe', signature: 'windows-signature==' },
  macos: { file: 'Lumina_0.2.100_universal.app.tar.gz', signature: 'macos-signature==' },
};

const windows = {
  url: 'https://luminae.wmj.lol/updates/v0.2.100/Lumina_0.2.100_x64-setup.exe',
  signature: 'windows-signature==',
};
const macos = {
  url: 'https://luminae.wmj.lol/updates/v0.2.100/Lumina_0.2.100_universal.app.tar.gz',
  signature: 'macos-signature==',
};

describe('buildUpdateManifest', () => {
  it('describes the NSIS installer and the universal macOS archive on all three targets', () => {
    expect(buildUpdateManifest(input)).toEqual({
      version: '0.2.100',
      notes: '## 修复\n\n- 更新说明。',
      pub_date: '2026-12-13T08:00:00.000Z',
      platforms: { 'windows-x86_64': windows, 'darwin-x86_64': macos, 'darwin-aarch64': macos },
    });
  });

  it.each(['windows', 'macos'])('rejects a missing %s signature', (platform) => {
    expect(() => buildUpdateManifest({ ...input, [platform]: { file: input[platform].file } })).toThrow(/signature/);
  });
});

describe('update manifest CLI', () => {
  const relativeNotes = 'docs/releases/v0.2.100.md';
  const windowsSig = 'artifacts/windows/Lumina_0.2.100_x64-setup.exe.sig';
  const macosSig = 'artifacts/macos-updater/Lumina_0.2.100_universal.app.tar.gz.sig';
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(fileURLToPath(new URL('../.g2a-manifest-test-', import.meta.url)));
    for (const relative of ['scripts', 'docs/releases', 'artifacts/windows', 'artifacts/macos-updater']) {
      fs.mkdirSync(path.join(root, relative), { recursive: true });
    }
    fs.copyFileSync(new URL('updateManifest.mjs', import.meta.url), path.join(root, 'scripts/updateManifest.mjs'));
    fs.writeFileSync(path.join(root, windowsSig), 'windows-signature==');
    fs.writeFileSync(path.join(root, macosSig), 'macos-signature==');
    fs.writeFileSync(path.join(root, relativeNotes), '## 修复\n\n- 更新说明。\n');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const generate = (root) => spawnSync(process.execPath, [
    'scripts/updateManifest.mjs', 'v0.2.100', 'artifacts/windows', 'artifacts/macos-updater', 'artifacts/latest.json',
  ], { cwd: root, encoding: 'utf8' });

  it('writes the versioned notes, signatures and a UTC publish date into latest.json', () => {
    const result = generate(root);
    expect(result.status, result.stderr).toBe(0);
    const data = JSON.parse(fs.readFileSync(path.join(root, 'artifacts/latest.json'), 'utf8'));
    expect(data).toEqual({
      version: '0.2.100',
      notes: '## 修复\n\n- 更新说明。',
      pub_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      platforms: { 'windows-x86_64': windows, 'darwin-x86_64': macos, 'darwin-aarch64': macos },
    });
  });

  it.each([windowsSig, macosSig, relativeNotes])('fails without %s and does not write a manifest', (file) => {
    fs.unlinkSync(path.join(root, file));
    const result = generate(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(path.basename(file));
    expect(fs.existsSync(path.join(root, 'artifacts/latest.json'))).toBe(false);
  });
});
