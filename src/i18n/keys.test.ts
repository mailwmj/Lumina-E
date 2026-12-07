import { describe, expect, it } from 'vitest';
import zh from './locales/zh.json';
import en from './locales/en.json';

const sources = import.meta.glob('../**/*.{ts,tsx}', { eager: true, query: '?raw', import: 'default' });
const lookup = (locale: unknown, key: string) => key.split('.').reduce(
  (value: any, part) => value?.[part], locale,
);

describe('translation keys', () => {
  it.each([['zh', zh], ['en', en]])('defines every literal translation key in %s', (_, locale) => {
    const missing = new Set<string>();
    for (const [name, source] of Object.entries(sources)) {
      if (/\.test\./.test(name)) continue;
      for (const match of String(source).matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) {
        const key = match[1];
        if (lookup(locale, key) === undefined && lookup(locale, `${key}_other`) === undefined) missing.add(key);
      }
    }
    expect([...missing]).toEqual([]);
  });

  it('defines the same keys in zh and en (plural suffixes normalized)', () => {
    const flatten = (value: unknown, prefix = ''): string[] => (
      value && typeof value === 'object'
        ? Object.entries(value).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k))
        : [prefix.replace(/_(zero|one|two|few|many|other)$/, '')]
    );
    const zhKeys = new Set(flatten(zh));
    const enKeys = new Set(flatten(en));
    expect([...zhKeys].filter((key) => !enKeys.has(key)).map((key) => `missing in en: ${key}`)).toEqual([]);
    expect([...enKeys].filter((key) => !zhKeys.has(key)).map((key) => `missing in zh: ${key}`)).toEqual([]);
    expect([...zhKeys].filter((key) => !/^[\w.-]+$/.test(key)).map((key) => `non-ASCII key: ${key}`)).toEqual([]);
  });

  it('keeps en.json free of Chinese text (only quoted prompt fragments are allowed)', () => {
    const quotedPromptFragments = new Set([
      'titleBar.switchToChinese',
      'settings.storyboardGenKeepStyleConsistentDesc',
      'settings.storyboardGenDisableTextInImageDesc',
      'settings.ignoreAtTagWhenCopyingAndGeneratingDesc',
      'settings.storyboardGenAutoInferEmptyFrameDesc',
    ]);
    const entries = (value: unknown, prefix = ''): [string, unknown][] => (
      value && typeof value === 'object'
        ? Object.entries(value).flatMap(([k, v]) => entries(v, prefix ? `${prefix}.${k}` : k))
        : [[prefix, value]]
    );
    const offenders = entries(en)
      .filter(([key, value]) => /[\u3400-\u9fff]/.test(String(value)) && !quotedPromptFragments.has(key))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });

  it('never passes a fallback literal to t()', () => {
    const offenders = Object.entries(sources)
      .filter(([name]) => !/\.test\./.test(name))
      .flatMap(([name, source]) => [...String(source).matchAll(/\bt\(\s*['"][^'"]+['"]\s*,\s*['"`]/g)]
        .map((match) => `${name}: ${match[0]}`));
    expect(offenders).toEqual([]);
  });
});
