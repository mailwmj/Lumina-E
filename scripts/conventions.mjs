// Source scans behind scripts/conventions.test.mjs. Baselines in conventions-baseline.json
// only ratchet down: shrink them when legacy code is cleaned up, never grow them.
import fs from 'node:fs';
import path from 'node:path';

export const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', '.git', 'binaries', 'gen']);

export function walk(dir, predicate, out = []) {
  for (const entry of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, predicate, out);
    else if (predicate(rel)) out.push(rel);
  }
  return out;
}

export const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
export const isTest = (rel) => /\.test\.|__tests__\//.test(rel);

export function stripComments(source) {
  return source
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** Lines of non-comment code containing CJK characters (hardcoded UI copy). */
export function cjkLineCount(source) {
  return stripComments(source).split('\n').filter((line) => /[㐀-鿿]/.test(line)).length;
}

export function lineCount(source) {
  return source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
}

export function sourceFiles() {
  return [
    ...walk('src', (f) => /\.(ts|tsx)$/.test(f)),
    ...walk('canvas-agent/src', (f) => /\.ts$/.test(f)),
    ...walk('src-tauri/src', (f) => /\.rs$/.test(f)),
  ].filter((f) => !isTest(f));
}

export function measure() {
  const oversized = {};
  for (const file of sourceFiles()) {
    const lines = lineCount(read(file));
    if (lines > 1000) oversized[file] = lines;
  }
  const hardcodedCjk = {};
  for (const file of walk('src', (f) => /\.tsx$/.test(f) && !isTest(f))) {
    const count = cjkLineCount(read(file));
    if (count > 0) hardcodedCjk[file] = count;
  }
  return { oversized, hardcodedCjk };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  console.log(JSON.stringify(measure(), null, 2));
}
