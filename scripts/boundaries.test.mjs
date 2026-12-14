import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { read, repoRoot, sourceFiles, stripComments, walk } from './conventions.mjs';

const config = JSON.parse(read('src-tauri/tauri.conf.json'));

it('limits WebView network access to IPC, local assets and the canvas bridge', () => {
  const { csp } = config.app.security;
  const directives = csp.split(';').map(item => item.trim().split(/\s+/));
  const connect = directives.filter(([directive]) => directive === 'connect-src');
  expect(connect).toHaveLength(1);
  expect(connect[0].slice(1).sort()).toEqual([
    "'self'", 'ipc:', 'http://ipc.localhost', 'asset:', 'http://asset.localhost', 'blob:', 'data:', 'http://127.0.0.1:17372',
  ].sort());
  for (const file of walk('src-tauri/capabilities', f => f.endsWith('.json'))) {
    const permissions = JSON.parse(read(file)).permissions;
    expect(permissions.map(p => typeof p === 'string' ? p : p.identifier)
      .filter(name => /^(http|updater):/.test(name))).toEqual([]);
  }
  expect(config.bundle.createUpdaterArtifacts).toBe(true);
  expect(config.plugins.updater.endpoints).toEqual(['https://luminae.wmj.lol/updates/latest.json']);
  expect(config.plugins.updater.pubkey).toMatch(/^[a-zA-Z0-9+/=]+$/);
});

it('keeps managed route fields on the Rust side of the IPC boundary', () => {
  const privateField = /\b(?:api_key|base_url|upstream_model_id|extra_headers|request_profile|upstreamModelId|extraHeaders|requestProfile)\b/;
  const leaks = sourceFiles().filter(file => !file.endsWith('.rs') && privateField.test(stripComments(read(file))));
  expect(leaks).toEqual([]);
  expect(JSON.parse(read('scripts/white-label-allowlist.json')).entries).toEqual([]);
});

it('detects random sentinel keys and upstream addresses in both native and WebView encodings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-artifacts-'));
  try {
    for (const encoding of ['utf8', 'utf16le']) {
      for (const term of [`test-key-SENTINEL-${randomUUID()}`, 'UPSTREAM.INVALID']) {
        const file = path.join(dir, 'asset.bin');
        fs.writeFileSync(file, term, encoding);
        const result = spawnSync(process.execPath, ['scripts/check-white-label.mjs', dir], { cwd: repoRoot, encoding: 'utf8' });
        expect(result.status).toBe(1);
        expect(result.stdout + result.stderr).toContain('asset.bin');
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps automated fixtures away from desktop data and live bridge listeners', () => {
  const rust = walk('src-tauri', f => f.endsWith('.rs')).filter(file => {
    const source = stripComments(read(file));
    const start = /\/tests?\/|\/tests\.rs$/.test(file) ? 0 : source.search(/#\[cfg\(test\)\]\s*mod\s+\w+\s*\{/);
    if (start < 0) return false;
    const testCode = source.slice(start);
    return /\.(?:app_data_dir|app_local_data_dir|app_log_dir)\s*\(|JobRuntimeEnv::from_app\s*\(/.test(testCode);
  });
  const bridge = ['scripts', 'canvas-agent/src', 'src'].flatMap(dir => walk(dir, f => /\.(?:node-)?test\.(?:mjs|tsx?)$/.test(f)))
    .filter(file => {
      const source = stripComments(read(file));
      return /\bstartHttpServer\s*\(|['"]serve['"]/.test(source)
        && (!source.includes('127.0.0.1:0') || /\b(?:17372|DEFAULT_PORT)\b/.test(source));
    });
  expect([...rust, ...bridge]).toEqual([]);
});

it('keeps canvas registration and shared control styles in their owning modules', async () => {
  const controls = await import('../src/features/canvas/ui/nodeControlStyles');
  const toolbar = await import('../src/features/canvas/ui/nodeToolbarConfig');
  const sharedClasses = Object.entries({ ...controls, ...toolbar })
    .filter(([key, value]) => key.endsWith('_CLASS') && typeof value === 'string' && value.split(' ').length >= 3);
  const violations = [];
  for (const file of sourceFiles().filter(path => path.startsWith('src/features/canvas'))) {
    const source = stripComments(read(file));
    if (!file.endsWith('/domain/nodeRegistry.ts') &&
        /\b(?:visibleInMenu\s*:\s*(?:false|true)|connectMenu\s*:\s*\{|(?:writableFields|readableFields)\s*:\s*\[)/.test(source)) {
      violations.push(`${file}: declare permissions and menus in nodeRegistry.ts`);
    }
    if (!file.endsWith('.tsx')) continue;
    for (const [key, classes] of sharedClasses) {
      if (source.includes(classes)) violations.push(`${file}: reuse ${key}`);
    }
  }
  expect(violations).toEqual([]);
});
