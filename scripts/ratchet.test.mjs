import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { read, repoRoot } from './conventions.mjs';

function eslintExceptions(text) {
  const source = ts.createSourceFile('eslint.config.js', text, ts.ScriptTarget.Latest);
  const exceptions = {};
  for (const statement of source.statements.filter(ts.isVariableStatement)) {
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || !/^(LEGACY_|LANGUAGE_SWITCHERS$)/.test(name.text)) continue;
      if (!initializer || !ts.isArrayLiteralExpression(initializer) || !initializer.elements.every(ts.isStringLiteral)) {
        throw new Error(`${name.text} must be a literal list of paths`);
      }
      exceptions[name.text] = Object.fromEntries(initializer.elements.map(item => [item.text, 1]));
    }
  }
  return exceptions;
}

function limits(load) {
  const { maxLines, hardcodedCjkLines } = JSON.parse(load('scripts/conventions-baseline.json'));
  return { maxLines, hardcodedCjkLines, ...eslintExceptions(load('eslint.config.js')) };
}

function increases(previous, next) {
  return Object.entries(next).flatMap(([rule, files]) => Object.entries(files).flatMap(([file, limit]) => {
    const ceiling = previous[rule]?.[file];
    if (Number.isSafeInteger(limit) && limit >= 0 && limit <= ceiling) return [];
    return [`${rule} ${file}: ${ceiling ?? 'no exception'} → ${limit}`];
  }));
}

it('rejects new exceptions, transfers between rules and increases against the integration base', () => {
  const base = process.env.CONVENTIONS_BASE?.replace(/^0+$/, '') || 'HEAD';
  const previous = limits(file => execFileSync('git', ['show', `${base}:${file}`], { cwd: repoRoot, encoding: 'utf8' }));
  expect(increases(previous, limits(read))).toEqual([]);
});

it('compares each path independently even when total debt decreases', () => {
  const old = { maxLines: { a: 1200, b: 1200 }, LEGACY_X: { c: 1 } };
  expect(increases(old, { maxLines: { a: 1001 } })).toEqual([]);
  expect(increases(old, { maxLines: { a: 1201, d: 1001 }, LEGACY_Y: { c: 1 } })).toHaveLength(3);
});
