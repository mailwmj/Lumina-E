export function formatReleaseNotes(notes: string): string[] {
  return notes.split(/\r?\n/)
    .map((line) => line.replace(/^(#{1,6}|[-*]) /, (_, marker: string) => marker.startsWith('#') ? '' : '• '))
    .filter((line) => line.trim() !== '');
}
