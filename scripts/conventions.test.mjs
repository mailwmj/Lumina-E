import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cjkLineCount, isTest, lineCount, read, repoRoot, sourceFiles, walk } from './conventions.mjs';
import { releaseNotesProblems } from './releaseNotes.mjs';

const baseline = JSON.parse(read('scripts/conventions-baseline.json'));

describe('repository conventions', () => {
  it('keeps source files at or below 1000 lines (legacy files may only shrink)', () => {
    const violations = sourceFiles().flatMap((file) => {
      const lines = lineCount(read(file));
      const limit = Math.max(1000, baseline.maxLines[file] ?? 0);
      return lines > limit ? [`${file}: ${lines} lines (limit ${limit}) — split the file`] : [];
    });
    expect(violations).toEqual([]);
  });

  it('keeps UI copy in i18n: no new hardcoded CJK text in .tsx (use t() with zh.json + en.json)', () => {
    const violations = walk('src', (f) => f.endsWith('.tsx') && !isTest(f)).flatMap((file) => {
      const count = cjkLineCount(read(file));
      const allowed = baseline.hardcodedCjkLines[file] ?? 0;
      return count > allowed ? [`${file}: ${count} CJK lines (allowed ${allowed})`] : [];
    });
    expect(violations).toEqual([]);
  });

  it('registers the window close guard only in src/App.tsx', () => {
    const registrars = walk('src', (f) => /\.(ts|tsx)$/.test(f) && !isTest(f))
      .filter((file) => /\bonCloseRequested\s*\(/.test(read(file)));
    expect(registrars).toEqual(['src/App.tsx']);
  });

  it('keeps @tauri-apps npm packages on the same major.minor as their Rust crates', () => {
    const pkg = JSON.parse(read('package.json'));
    const lock = read('src-tauri/Cargo.lock');
    const crateVersion = (name) => new RegExp(`name = "${name}"\\nversion = "([^"]+)"`).exec(lock)?.[1];
    const minor = (version) => version?.replace(/^[~^]/, '').split('.').slice(0, 2).join('.');
    const pairs = {
      '@tauri-apps/api': 'tauri',
      '@tauri-apps/plugin-dialog': 'tauri-plugin-dialog',
      '@tauri-apps/plugin-opener': 'tauri-plugin-opener',
    };
    const mismatches = Object.entries(pairs)
      .filter(([npm, crate]) => minor(pkg.dependencies[npm]) !== minor(crateVersion(crate)))
      .map(([npm, crate]) => `${npm}@${pkg.dependencies[npm]} vs ${crate}@${crateVersion(crate)}`);
    expect(mismatches).toEqual([]);
  });

  it('formats every docs/releases note as "## group" headings plus list items', () => {
    const dir = path.join(repoRoot, 'docs/releases');
    const problems = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).flatMap((file) =>
      releaseNotesProblems(fs.readFileSync(path.join(dir, file), 'utf8')).map((p) => `${file} ${p}`));
    expect(problems).toEqual([]);
  });

  it('rejects malformed release notes', () => {
    expect(releaseNotesProblems('# v1.0.0\n\n## 新增\n- a')).toHaveLength(1);
    for (const invalid of ['- a', '', '## 新增', '## 其他\n- a', '## 修复\ntext', '## 优化\n-  ', '## 新增\n## 修复\n- item']) {
      expect(releaseNotesProblems(invalid)).not.toEqual([]);
    }
    expect(releaseNotesProblems('## 修复\n- a\n### detail')).toHaveLength(1);
    expect(releaseNotesProblems('## 新增\n- a\n\n## 修复\n- b')).toEqual([]);
  });
});
