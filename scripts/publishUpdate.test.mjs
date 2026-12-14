import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publishUpdate } from './publishUpdate.mjs';

const tag = 'v0.2.100';
const windows = 'Lumina_0.2.100_x64-setup.exe';
const macos = 'Lumina_0.2.100_universal.app.tar.gz';
const windowsUrl = 'https://luminae.wmj.lol/updates/v0.2.100/Lumina_0.2.100_x64-setup.exe';
const macosUrl = 'https://luminae.wmj.lol/updates/v0.2.100/Lumina_0.2.100_universal.app.tar.gz';
const files = [windows, `${windows}.sig`, macos, `${macos}.sig`];

function manifestFixture() {
  return {
    version: '0.2.100',
    notes: '## 优化\n- 更新说明。',
    pub_date: '2026-12-13T08:00:00.000Z',
    platforms: {
      'windows-x86_64': { url: windowsUrl, signature: 'windows-signature==' },
      'darwin-aarch64': { url: macosUrl, signature: 'macos-signature==' },
      'darwin-x86_64': { url: macosUrl, signature: 'macos-signature==' },
    },
  };
}

function stage([cmd, args]) {
  return cmd === 'ssh' ? args[1].split(' ', 1)[0] : cmd;
}

describe('publishUpdate', () => {
  let downloadDir;
  let manifest;
  let calls;

  beforeEach(() => {
    downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-publish-test-'));
    manifest = manifestFixture();
    calls = [];
  });

  afterEach(() => fs.rmSync(downloadDir, { recursive: true, force: true }));

  function publish(options = {}) {
    const {
      dirs = ['v0.2.99', 'v0.2.101', 'scratch', 'v0.2.98-rc.1', 'v0.2.100', 'v0.2.102'],
      head = { [windowsUrl]: '200 9', [macosUrl]: '200 13' },
      failStage,
      missing,
    } = options;
    function run(cmd, args) {
      const call = [cmd, args];
      calls.push(call);
      if (stage(call) === failStage) throw new Error(`${failStage} failed`);
      if (cmd === 'gh') {
        const dest = args[args.indexOf('--dir') + 1];
        const assets = {
          'latest.json': JSON.stringify(manifest),
          [windows]: 'exe bytes',
          [`${windows}.sig`]: 'windows-signature==',
          [macos]: 'archive bytes',
          [`${macos}.sig`]: 'macos-signature==',
        };
        for (const [file, contents] of Object.entries(assets)) {
          if (file !== missing) fs.writeFileSync(path.join(dest, file), contents);
        }
      } else if (cmd === 'curl') {
        expect(args).toContain('--head');
        return head[args.at(-1)];
      } else if (stage(call) === 'find') {
        return `${dirs.join('\0')}\0`;
      } else if (!['rsync', 'mv', 'rm'].includes(stage(call))) {
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      }
      return '';
    }
    publishUpdate({ tag, remote: 'updates-host', downloadDir, run });
  }

  it('verifies both public packages before switching the manifest and prunes only old version directories', () => {
    publish();
    expect(calls.map(stage)).toEqual(['gh', 'rsync', 'curl', 'curl', 'find', 'rsync', 'mv', 'rm']);
    const [download, copy, headWindows, headMacos, , upload, move, remove] = calls.map(([, args]) => args);
    expect(download).toEqual([
      'release', 'download', 'v0.2.100', '--dir', downloadDir,
      ...['latest.json', ...files].flatMap((file) => ['--pattern', file]),
    ]);
    expect(copy.slice(copy.indexOf('--') + 1)).toEqual([
      ...files.map((file) => path.join(downloadDir, file)), 'updates-host:/srv/lumina-updates/v0.2.100/',
    ]);
    expect([headWindows.at(-1), headMacos.at(-1)]).toEqual([windowsUrl, macosUrl]);
    expect(upload.slice(-2)).toEqual([
      path.join(downloadDir, 'latest.json'), 'updates-host:/srv/lumina-updates/latest.json.tmp',
    ]);
    expect(move).toEqual([
      'updates-host', 'mv -f -- /srv/lumina-updates/latest.json.tmp /srv/lumina-updates/latest.json',
    ]);
    expect(remove).toEqual(['updates-host', 'rm -rf -- /srv/lumina-updates/v0.2.99']);
  });

  it.each(['302 13', '200 12', '200 ', '200 13, 12'])('does not switch the manifest after a macOS HEAD of %j', (response) => {
    expect(() => publish({ head: { [windowsUrl]: '200 9', [macosUrl]: response } })).toThrow(/HEAD/);
    expect(calls.map(stage)).toEqual(['gh', 'rsync', 'curl', 'curl']);
  });

  it('does not switch the manifest after a curl failure', () => {
    expect(() => publish({ failStage: 'curl' })).toThrow('curl failed');
    expect(calls.map(stage)).toEqual(['gh', 'rsync', 'curl']);
  });

  it.each([
    ['version', (data) => { data.version = '0.2.101'; }, /version/],
    ['URL prefix', (data) => { data.platforms['windows-x86_64'].url = 'https://upstream.invalid/package.exe'; },
      new Error(`Manifest URL mismatch for windows-x86_64; expected ${windowsUrl}`)],
    ['URL suffix', (data) => { data.platforms['darwin-aarch64'].url += '?wrong=1'; }, /URL/],
    ['signature', (data) => { data.platforms['darwin-x86_64'].signature = 'different'; }, /signature/],
    ['platform', (data) => { delete data.platforms['darwin-x86_64']; }, /platform/],
  ])('rejects a manifest with an invalid %s before rsync', (_case, change, error) => {
    change(manifest);
    expect(() => publish()).toThrow(error);
    expect(calls.map(stage)).toEqual(['gh']);
  });

  it.each([windows, `${macos}.sig`])('rejects a missing %s before rsync', (missing) => {
    expect(() => publish({ missing })).toThrow(/ENOENT/);
    expect(calls.map(stage)).toEqual(['gh']);
  });

  it('does not switch to a tag that retention would immediately remove', () => {
    const dirs = ['v0.2.103', 'v0.2.101', 'v0.2.100', 'v0.2.102'];
    expect(() => publish({ dirs })).toThrow(/retention/);
    expect(calls.map(stage)).toEqual(['gh', 'rsync', 'curl', 'curl', 'find']);
  });

  it('does not prune releases if switching the manifest fails', () => {
    expect(() => publish({ failStage: 'mv' })).toThrow('mv failed');
    expect(calls.map(stage)).toEqual(['gh', 'rsync', 'curl', 'curl', 'find', 'rsync', 'mv']);
  });

  it.each([
    ['v0.2.0100', 'updates-host', /vX\.Y\.Z/],
    [tag, 'host:/wrong/path', /LUMINA_UPDATE_REMOTE/],
  ])('rejects unsafe CLI parameters (%s, %s)', (tag, remote, error) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('publishUpdate.mjs', import.meta.url)), tag], {
      encoding: 'utf8',
      env: { PATH: downloadDir, TMPDIR: downloadDir, TEMP: downloadDir, LUMINA_UPDATE_REMOTE: remote },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(error);
  });
});
