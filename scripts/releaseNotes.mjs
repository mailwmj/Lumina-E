export function releaseNotesProblems(notes) {
  const problems = [];
  let heading = 0;
  let hasItems = false;
  function finishGroup() {
    if (heading && !hasItems) problems.push(`line ${heading}: empty group`);
  }
  notes.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    if (/^## (新增|优化|修复)\s*$/.test(line)) {
      finishGroup();
      heading = index + 1;
      hasItems = false;
      return;
    }
    if (heading && /^-\s+\S/.test(line)) {
      hasItems = true;
      return;
    }
    problems.push(`line ${index + 1}: expected ## 新增 / ## 优化 / ## 修复 or a list item under a group`);
  });
  finishGroup();
  if (!heading && !problems.length) problems.push('missing release notes');
  return problems;
}
