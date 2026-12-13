import { describe, expect, it } from 'vitest';

import { formatReleaseNotes } from './formatReleaseNotes';

describe('formatReleaseNotes', () => {
  it.each<[string, string, string[]]>([
    ['heading markers', '# First\n## Added\n###### Last', ['First', 'Added', 'Last']],
    ['dash list marker', '- Fixed', ['• Fixed']],
    ['asterisk list marker', '* Improved', ['• Improved']],
    ['empty and whitespace-only lines', '\r\nFirst\r\n \t\r\nSecond\r\n', ['First', 'Second']],
    ['ordinary text', 'Keep #hash, - dash and * asterisk', ['Keep #hash, - dash and * asterisk']],
  ])('handles %s', (_, notes, lines) => {
    expect(formatReleaseNotes(notes)).toEqual(lines);
  });
});
