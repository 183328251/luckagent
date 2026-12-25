import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAppConfig, type BotConfigBase } from '../src/config.js';
import { MemoryRecallTracker } from '../src/api/memory-recall.js';
import { bridgeAgentToken, isBridgeAgentRoute } from '../src/utils/bridge-agent-auth.js';
import {
  CODEX_MEMORY_RECALL_DIR, CODEX_MEMORY_SERVER, ProjectMemory, codexMemoryOptions, projectMemoryPrompt, recordProjectMemoryRecall,
} from '../src/engines/codex/project-memory.js';

const roots: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-project-memory-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const note = {
  file: 'test-rule.md', type: 'feedback', title: 'Test rule', description: 'Remember this rule',
  body: 'Use the confirmed rule.',
};

describe('Codex project memory', () => {
  it('applies one global setting across bot engines, ahead of legacy individual settings', () => {
    const root = fixture();
    const file = path.join(root, 'bots.json');
    const entry = (name: string, config: object) => ({
      name, feishuAppId: `app-${name}`, feishuAppSecret: 'test',
      defaultWorkingDirectory: path.join(root, name), ...config,
    });
    const config = {
      defaultModelConnection: 'codex',
      feishuBots: [
        entry('inherits', { modelConnection: 'inherit' }),
        entry('legacy-disabled', { engine: 'codex', codex: { projectMemory: false } }),
        entry('claude', { engine: 'codex', modelConnection: 'local' }),
        entry('explicit', { engine: 'codex', codex: { projectMemory: true } }),
      ],
    };
    vi.stubEnv('BOTS_CONFIG', file);
    vi.stubEnv('API_SECRET', 'test-secret');
    const enabled = () => loadAppConfig().feishuBots.filter(bot => bot.codexMemory?.enabled).map(bot => bot.name);
    fs.writeFileSync(file, JSON.stringify(config));
    expect(enabled()).toEqual(['explicit']);
    expect(loadAppConfig().feishuBots.some(bot => bot.antigravityMemory)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ ...config, codexProjectMemory: true }));
    expect(enabled()).toEqual(['inherits', 'legacy-disabled', 'claude', 'explicit']);
    expect(loadAppConfig().feishuBots.every(bot => bot.antigravityMemory)).toBe(true);
    fs.writeFileSync(file, JSON.stringify({ ...config, codexProjectMemory: false }));
    expect(enabled()).toEqual([]);
  });

  it('only pre-approves the two tools on the enabled bot’s private memory server', () => {
    const home = fixture();
    const config = { name: 'a', claude: { defaultWorkingDirectory: home }, codexMemory: { enabled: true, isolated: true } } as BotConfigBase;
    const prefix = `mcp_servers.${CODEX_MEMORY_SERVER}`;
    const options = codexMemoryOptions(config);
    expect(options.filter(arg => arg.includes('approval_mode'))).toEqual([
      `${prefix}.tools.read_note.approval_mode="approve"`,
      `${prefix}.tools.save_note.approval_mode="approve"`,
    ]);
    expect(options.find(arg => arg.startsWith(`${prefix}=`))).toContain('"enabled_tools" = ["read_note","save_note"]');
    expect(codexMemoryOptions({ ...config, codexMemory: { enabled: false, isolated: true } }).some(arg => arg.includes(prefix))).toBe(false);
  });

  it('shares a bot’s prior Claude notes and keeps new notes scoped to its own workspace', () => {
    const home = fixture();
    const aDir = path.join(home, 'a');
    const bDir = path.join(home, 'b');
    const a = new ProjectMemory(aDir, home);
    const b = new ProjectMemory(bDir, home);
    fs.mkdirSync(a.directory, { recursive: true });
    fs.writeFileSync(path.join(a.directory, 'old.md'), 'Existing Claude note');
    fs.writeFileSync(path.join(a.directory, 'MEMORY.md'), '# Existing\n- [Old](old.md) — previously confirmed\n');

    expect(a.read('old.md').content).toBe('Existing Claude note');
    const saved = a.save(note);
    expect(new ProjectMemory(aDir, home).read(note.file).revision).toBe(saved.revision);
    expect(a.index()).toContain('[Old](old.md)');
    expect(a.index()).toContain('[Test rule](test-rule.md)');
    expect(() => b.read(note.file)).toThrow('not found');
    expect(() => b.read(path.join(a.directory, note.file))).toThrow('not found');
    expect(() => b.save({ ...note, file: '../a/test-rule.md' })).toThrow('valid note');
    expect(() => a.save({ ...note, body: 'Updated' })).toThrow('Read the current note');
    expect(a.save({ ...note, description: 'Updated pointer', body: 'Updated', revision: saved.revision }).revision).not.toBe(saved.revision);
    expect(a.index()).toContain('Updated pointer');
    expect(a.index().match(/test-rule\.md/g)).toHaveLength(1);
  });

  it('rejects redirected notes and memory directories, and bounds the injected index', () => {
    const home = fixture();
    const cwd = path.join(home, 'a');
    const memory = new ProjectMemory(cwd, home);
    memory.save(note);
    const other = path.join(home, 'other.md');
    fs.writeFileSync(other, 'Other bot');
    fs.symlinkSync(other, path.join(memory.directory, 'redirect.md'));
    expect(() => memory.read('redirect.md')).toThrow();
    expect(() => memory.save({ ...note, file: 'redirect.md' })).toThrow();

    fs.writeFileSync(path.join(memory.directory, 'MEMORY.md'), Array(230).fill('x').join('\n'));
    expect(memory.index().split('\n')).toHaveLength(200);
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const config = { name: 'a', claude: { defaultWorkingDirectory: cwd }, codexMemory: { enabled: true, isolated: true } } as BotConfigBase;
    expect(projectMemoryPrompt(config, cwd)).toContain('project-memory-index');
    expect(projectMemoryPrompt(config, path.join(home, 'b'))).toBe('');
    fs.renameSync(memory.directory, memory.directory + '-moved');
    fs.symlinkSync(memory.directory + '-moved', memory.directory);
    expect(() => memory.index()).toThrow('redirected');
  });

  it('deduplicates repeated reads and does not count an auto-loaded index', async () => {
    const home = fixture();
    const wd = path.join(home, 'a');
    const codexRoot = path.join(home, 'codex-sessions');
    const state = path.join(home, 'runtime');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('SESSION_STORE_DIR', state);
    const memory = new ProjectMemory(wd, home);
    memory.save(note);
    const now = new Date();
    recordProjectMemoryRecall(wd, 's1', 'turn-one', note.file, now);
    recordProjectMemoryRecall(wd, 's1', 'turn-one', note.file, now);
    recordProjectMemoryRecall(wd, 's1', 'turn-two', 'MEMORY.md', now);
    fs.mkdirSync(codexRoot);
    const native = (type: string, payload: object) => JSON.stringify({ type, payload, timestamp: now.toISOString() }) + '\n';
    fs.writeFileSync(path.join(codexRoot, 'old.jsonl'),
      native('session_meta', { cwd: wd }) +
      native('turn_context', { turn_id: 'turn-one', cwd: wd }) +
      native('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ command: `cat '${path.join(memory.directory, note.file)}'` }) }),
    );
    const tracker = new MemoryRecallTracker(path.join(state, 'recall.json'), path.join(home, 'claude'), 60_000, {
      codexRoot, brokerRoot: path.join(state, CODEX_MEMORY_RECALL_DIR),
    });
    await tracker.refresh();
    const snapshot = tracker.snapshot([{ name: 'a', workdir: wd }], [{ bot: 'a', memDir: memory.directory }]);
    expect(snapshot.recall.a).toEqual({ [note.file]: expect.objectContaining({ total: 1, sessions: 1 }) });
  });
});

describe('bridge agent credentials', () => {
  it('keeps task, team and scheduling routes available while protecting memory and admin data', () => {
    expect(bridgeAgentToken('owner')).not.toBe('owner');
    expect(isBridgeAgentRoute('POST', '/api/talk')).toBe(true);
    expect(isBridgeAgentRoute('GET', '/api/agent-teams/a/agents')).toBe(true);
    expect(isBridgeAgentRoute('PATCH', '/api/schedule/42')).toBe(true);
    expect(isBridgeAgentRoute('GET', '/admin/api/memory/file?bot=a')).toBe(false);
    expect(isBridgeAgentRoute('GET', '/api/sessions')).toBe(false);
    expect(isBridgeAgentRoute('PUT', '/api/bots/a')).toBe(false);
  });
});
