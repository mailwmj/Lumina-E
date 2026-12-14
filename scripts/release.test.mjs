import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';

function releaseSandbox() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-release-test-'));
  onTestFinished(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const work = path.join(sandbox, 'work');
  const origin = path.join(sandbox, 'origin.git');
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trim();
  const release = (...args) => spawnSync(process.execPath, ['scripts/release.mjs', ...args], {
    cwd: work, encoding: 'utf8', env: { ...process.env, npm_config_ignore_scripts: 'true' },
  });
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(work, 'scripts'));
  fs.mkdirSync(path.join(work, 'src-tauri'));
  for (const name of ['release.mjs', 'releaseNotes.mjs', 'releaseVersion.mjs', 'sync-version.mjs']) {
    fs.copyFileSync(new URL(name, import.meta.url), path.join(work, 'scripts', name));
  }
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'lumina', version: '0.2.56', private: true }));
  fs.writeFileSync(path.join(work, 'package-lock.json'), JSON.stringify({ name: 'lumina', version: '0.2.56', lockfileVersion: 3, packages: { '': { name: 'lumina', version: '0.2.56' } } }));
  fs.writeFileSync(path.join(work, 'src-tauri/Cargo.toml'), '[package]\nname = "lumina"\nversion = "0.2.56"\n');
  fs.writeFileSync(path.join(work, 'src-tauri/Cargo.lock'), '[[package]]\nname = "lumina"\nversion = "0.2.56"\n');
  fs.writeFileSync(path.join(work, 'src-tauri/tauri.conf.json'), '{"version":"0.2.56"}\n');
  git('init', '-b', 'main');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'release@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  fs.mkdirSync(path.join(work, 'docs/releases'), { recursive: true });
  fs.writeFileSync(path.join(work, 'docs/releases/v0.2.56.md'), '## 优化\n- 调整图片尺寸。\n');
  fs.writeFileSync(path.join(work, 'docs/releases/v0.2.57.md'), '## 修复\n- 保留图片透明度。\n');
  git('add', '.');
  git('commit', '-m', 'initial');
  git('init', '--bare', origin);
  git('remote', 'add', 'origin', origin);
  git('tag', 'v0.2.55');
  git('tag', 'v0.2.56');
  git('push', 'origin', 'main', 'v0.2.55', 'v0.2.56');
  git('tag', '-d', 'v0.2.55');
  git('tag', '-d', 'v0.2.56');
  return { work, origin, git, release };
}

// Each case spawns git/node several times; the 5s default times out under parallel load.
describe('release preflight and atomic publication', { timeout: 30_000 }, () => {
  it.each(['0.2.55', '0.2.56', '0.2.40'])('rejects unavailable version %s before changing files or refs', version => {
    const { git, release } = releaseSandbox();
    const before = git('rev-parse', 'HEAD');
    const refs = git('ls-remote', 'origin');
    const result = release(version);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/already exists|must be newer/);
    expect(git('status', '--porcelain')).toBe('');
    expect(git('rev-parse', 'HEAD')).toBe(before);
    expect(git('ls-remote', 'origin')).toBe(refs);
    expect(git('tag', '-l')).toBe('');
  });

  it.each([
    ['0.2.58', []],
    ['patch', ['--notes-file', 'docs/releases/v0.2.56.md']],
    ['patch', ['--generate-notes']],
  ])('requires matching committed notes before version writes (%s %j)', (version, args) => {
    const { git, release } = releaseSandbox();
    const before = git('rev-parse', 'HEAD');
    const result = release(version, ...args);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/docs\/releases\/v0\.2\.5[78]\.md/);
    expect(git('rev-parse', 'HEAD')).toBe(before);
    expect(git('status', '--porcelain')).toBe('');
    expect(git('tag', '-l')).toBe('');
  });

  it('rejects malformed committed release notes', () => {
    const { work, git, release } = releaseSandbox();
    fs.writeFileSync(path.join(work, 'docs/releases/v0.2.57.md'), '## 优化\nfree text');
    git('commit', '-am', 'invalid group');
    const result = release('patch');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('line 2');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('bumps from the remote baseline and pushes a matching annotated tag and branch', () => {
    const { work, git, release } = releaseSandbox();
    const result = release('patch', '--notes-file', 'docs/releases/v0.2.57.md');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(work, 'package.json'))).version).toBe('0.2.57');
    const head = git('rev-parse', 'HEAD');
    expect(git('ls-remote', 'origin', 'refs/heads/main')).toContain(head);
    expect(git('ls-remote', 'origin', 'refs/tags/v0.2.57^{}')).toContain(head);
    expect(git('cat-file', '-t', 'v0.2.57')).toBe('tag');
    expect(git('tag', '-l', '--format=%(contents)', 'v0.2.57')).toBe(git('show', 'HEAD:docs/releases/v0.2.57.md'));
  });

  it('does not push the release branch when the server rejects the tag', () => {
    const { origin, git, release } = releaseSandbox();
    const before = git('rev-parse', 'HEAD');
    // A tag can become unavailable after preflight; reject it at receive time.
    const hook = path.join(origin, 'hooks/update');
    fs.writeFileSync(hook, '#!/bin/sh\ncase "$1" in refs/tags/*) exit 1;; esac\n');
    fs.chmodSync(hook, 0o755);
    const result = release('patch');
    expect(result.status).not.toBe(0);
    expect(git('ls-remote', 'origin', 'refs/heads/main')).toContain(before);
    expect(git('ls-remote', 'origin', 'refs/tags/v0.2.57')).toBe('');
  });
});
