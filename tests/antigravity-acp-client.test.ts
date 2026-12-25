import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
import { AntigravityAcpClient } from '../src/engines/antigravity/acp-client.js';
const logger = { warn: vi.fn() } as any;
function fixture(projectMemory = false) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: undefined,
  });
  const writes: any[] = [];
  child.stdin.on('data', (chunk) => writes.push(JSON.parse(chunk.toString())));
  mocks.spawn.mockReturnValue(child);
  const client = new AntigravityAcpClient(logger, { skipPermissions: projectMemory }, undefined, projectMemory);
  return { child, client, writes };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
describe('Antigravity ACP JSON-RPC transport', () => {
  it('negotiates genuine client identity and keeps prompt requests open while users answer', async () => {
    vi.useFakeTimers();
    const { client, child, writes } = fixture();
    const start = client.start();
    expect(writes[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientInfo: { name: 'luckagent' },
        clientCapabilities: { elicitation: { form: {} } },
      },
    });
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: writes[0].id,
        result: { protocolVersion: 1, agentInfo: { version: '1.5.10' }, agentCapabilities: { loadSession: true } },
      }) + '\n',
    );
    await start;
    const pending = client.call('session/prompt', { sessionId: 's', prompt: [] });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(120000);
    const last = writes.at(-1);
    expect(last.method).toBe('session/prompt');
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: last.id, result: { stopReason: 'end_turn' } }) + '\n');
    await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
    expect(client.version).toBe('1.5.10');
    await client.close();
  });
  it('uses a temporary ACP permission profile and a scoped bridge token for project memory', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-memory-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('API_SECRET', 'owner-secret');
    vi.stubEnv('LUCKAGENT_API_SECRET', undefined);
    const state = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(state, { recursive: true });
    const original = JSON.stringify({ permissions: { deny: ['command(example)'] } });
    fs.writeFileSync(path.join(state, 'settings.json'), original);
    const { client, child, writes } = fixture(true);
    try {
      const start = client.start();
      child.stdout.write(JSON.stringify({ id: writes[0].id, result: { protocolVersion: 1 } }) + '\n');
      await start;
      const [, args, { env }] = mocks.spawn.mock.lastCall!;
      expect(args).toContain('--sandbox');
      expect(args).not.toContain('--dangerously-skip-permissions');
      expect(env.API_SECRET).not.toBe('owner-secret');
      expect(env.LUCKAGENT_API_SECRET).toBe(env.API_SECRET);
      const overlay = path.join(state, args[args.indexOf('--cli_dir_name') + 1]);
      const settings = JSON.parse(fs.readFileSync(path.join(overlay, 'settings.json'), 'utf8'));
      expect(settings.permissions.allow).toEqual([
        'mcp(luckagent_project_memory/read_note)', 'mcp(luckagent_project_memory/save_note)',
      ]);
      expect(settings.permissions.deny).toEqual(expect.arrayContaining([
        'command(example)', 'unsandboxed(*)', `read_file(${path.join(home, '.claude', 'projects')})`,
      ]));
      expect(fs.readFileSync(path.join(state, 'settings.json'), 'utf8')).toBe(original);
      child.emit('close', 0);
      expect(fs.existsSync(overlay)).toBe(false);
    } finally {
      await client.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('handles fragmented UTF-8 requests, emits disconnections and rejects pending work', async () => {
    const { child, client, writes } = fixture();
    const start = client.start();
    child.stdout.write(JSON.stringify({ id: writes[0].id, result: { protocolVersion: 1 } }) + '\n');
    await start;
    const request = vi.fn();
    client.on('request', request);
    const bytes = Buffer.from(
      JSON.stringify({ jsonrpc: '2.0', method: 'elicitation/create', id: 'q', params: { message: '你好' } }) + '\n',
    );
    const split = bytes.indexOf(Buffer.from('你好')) + 1;
    child.stdout.write(bytes.subarray(0, split));
    child.stdout.write(bytes.subarray(split));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ params: { message: '你好' } }));
    const pending = client.call('session/prompt');
    await vi.waitFor(() => expect(writes.at(-1)?.method).toBe('session/prompt'));
    child.emit('close', 1);
    await expect(pending).rejects.toThrow('exited');
    await client.close();
  });
});
