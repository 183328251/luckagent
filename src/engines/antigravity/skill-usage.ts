import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../../utils/logger.js';
import { skillsInToolUse } from '../../utils/skill-usage.js';

export const ANTIGRAVITY_SKILL_USAGE_DIR = 'antigravity-skill-usage';

/** Retain only skill names and turn metadata, never prompts or tool inputs. */
export class AntigravitySkillTurn {
  private readonly skills = new Map<string, boolean>();

  touch(name: string | undefined, input: unknown): void {
    for (const { skill, viaTool } of skillsInToolUse({ type: 'tool_use', name, input })) {
      this.skills.set(skill, viaTool || !!this.skills.get(skill));
    }
  }

  persist(storeDir: string, botName: string, cwd: string, sessionId: string | undefined, logger: Logger): void {
    if (!this.skills.size) return;
    const timestamp = new Date().toISOString();
    const root = path.join(storeDir, ANTIGRAVITY_SKILL_USAGE_DIR);
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      appendFileSync(path.join(root, `${timestamp.slice(0, 10)}.jsonl`), JSON.stringify({
        type: 'antigravity-skill-use', timestamp, turnId: randomUUID(),
        botName, cwd, sessionId: sessionId ?? '',
        skills: [...this.skills].map(([skill, viaTool]) => ({ skill, viaTool })),
      }) + '\n', { mode: 0o600 });
    } catch (err) {
      logger.warn({ err }, 'Cannot record Antigravity skill usage');
    }
  }
}
