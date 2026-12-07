/** Release notes: only `## <group>` headings and list items; no `# vX.Y.Z` title. Returns problems found. */
export function releaseNotesProblems(notes) {
  const problems = [];
  notes.split('\n').forEach((line, index) => {
    const heading = /^(#+)\s/.exec(line);
    if (heading && heading[1] !== '##') problems.push(`line ${index + 1}: only "## " headings are allowed`);
  });
  if (!/^##\s/m.test(notes)) problems.push('missing a "## " group heading (e.g. ## 新增 / ## 优化 / ## 修复)');
  return problems;
}
