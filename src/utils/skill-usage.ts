const SKILL_PATH_RE = /\.claude\/skills\/([A-Za-z0-9][\w.-]*)/g;

/** Skills a single tool_use block touches. Exported for tests. */
export function skillsInToolUse(block: any): Array<{ skill: string; viaTool: boolean }> {
  if (block?.type !== 'tool_use') return [];
  const out = new Map<string, boolean>();
  if (block.name === 'Skill' && typeof block.input?.skill === 'string' && block.input.skill) {
    out.set(block.input.skill, true);
  }
  const text = JSON.stringify(block.input ?? '');
  for (const m of text.matchAll(SKILL_PATH_RE)) {
    if (!out.has(m[1])) out.set(m[1], false);
  }
  return [...out].map(([skill, viaTool]) => ({ skill, viaTool }));
}
