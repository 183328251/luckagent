/**
 * Skill usage stats from Claude/Codex transcripts and recorded Antigravity tool calls.
 *
 * In Claude Code, both forms appear as assistant `tool_use` blocks
 * in their `.jsonl` transcripts under ~/.claude/projects/<sanitized cwd>/:
 *   - the `Skill` tool (`{name: "Skill", input: {skill}}`);
 *   - directly — `cat .claude/skills/<name>/SKILL.md`, running
 *     `.claude/skills/<name>/scripts/*.py`, Read-ing its references. In
 *     practice this is the MAJORITY of project-skill use, so counting only
 *     Skill tool calls badly undercounts.
 *
 * One "use" = one user turn (prompt) that touched the skill, however many
 * tool calls it took — a single request running a skill's script 20 times
 * counts once. Turns are identified by the `promptId` stamped on user lines
 * (assistant lines inherit the most recent one in the same file).
 *
 * Scanning is incremental (byte offsets per append-only file). Uses are
 * cached by turn+skill, which
 * de-dupes history copied into forked sessions and keeps stats after Claude
 * Code's transcript cleanup (cleanupPeriodDays) deletes old files.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { skillsInToolUse } from '../utils/skill-usage.js';
export { skillsInToolUse } from '../utils/skill-usage.js';

export interface SkillUse {
  skill: string;
  /** Live events know their bot directly. Transcript-only events use cwd. */
  botName?: string;
  cwd: string;
  sessionId: string;
  /** epoch ms of the first touch in the turn */
  ts: number;
  /** Turn invoked the skill through the Skill tool (vs. only direct reads/runs). */
  viaTool: boolean;
}

export interface FileState {
  size: number;
  mtimeMs: number;
  /** Byte offset just past the last complete line already scanned. */
  offset: number;
  /** promptId of the last user line before `offset` — the turn in progress. */
  promptId: string | null;
  turnCwd?: string;
  /** First record timestamp / cwd — bound per-bot coverage. Kept after the file is deleted. */
  firstTs: number | null;
  cwd: string | null;
}

/** Incremental scan state over all transcripts plus the uses found so far, keyed by turn. */
export interface TranscriptCache<U> {
  version: number;
  files: Record<string, FileState>;
  uses: Record<string, U>;
}

export type UsageCache = TranscriptCache<SkillUse> & { version: 2 };

/**
 * What a scan looks for: `markers` is a cheap byte-level prefilter (a chunk
 * containing none of them is skipped unparsed); `collect` folds one
 * non-user line into `uses` under the turn `promptId`.
 */
export interface LineCollector<U> {
  markers: Buffer[];
  collect?(line: string, promptId: string | null, uses: Record<string, U>): void;
  /** Native transcripts carry turn IDs and working directories in their own records. */
  native?: (line: string, state: NativeScanState, uses: Record<string, U>) => void;
}

interface NativeScanState {
  promptId: string | null;
  turnCwd?: string;
  cwd: string | null;
  sessionId: string;
}

export interface SkillUsageStat {
  /** Turns that used the skill. */
  total: number;
  last7d: number;
  last30d: number;
  sessions: number;
  /** Of `total`, turns that used it only directly (never via the Skill tool). */
  direct: number;
  lastUsedAt: string | null;
}

export interface SkillUsageSnapshot {
  scanning: boolean;
  lastScanAt: string | null;
  /** bot → earliest transcript record seen for it ("never used" means since then). */
  coverage: Record<string, string>;
  /** bot → skill → stat */
  usage: Record<string, Record<string, SkillUsageStat>>;
}

const SKILL_MARKERS = ['"name":"Skill"', '.claude/skills/'];
const PROMPT_ID = Buffer.from('"promptId":"');
const DAY_MS = 24 * 60 * 60 * 1000;

export function emptyCache(): UsageCache {
  return { version: 2, files: {}, uses: {} };
}

/** Record skill uses found on one assistant line into `uses`. Exported for tests. */
export function collectLine(line: string, promptId: string | null, uses: Record<string, SkillUse>): void {
  if (!SKILL_MARKERS.some((m) => line.includes(m))) return;
  let rec: any;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  const content = rec?.message?.content;
  if (rec?.type !== 'assistant' || !Array.isArray(content)) return;
  const ts = Date.parse(rec.timestamp);
  if (!Number.isFinite(ts) || typeof rec.cwd !== 'string') return;
  const sessionId = String(rec.sessionId || '');
  for (const block of content) {
    for (const { skill, viaTool } of skillsInToolUse(block)) {
      // No promptId (very old transcripts) → each tool call stands alone.
      const turn = promptId ?? `call:${block.id}`;
      const key = `${turn}|${skill}`;
      const prev = uses[key];
      if (prev) {
        prev.ts = Math.min(prev.ts, ts);
        prev.viaTool ||= viaTool;
      } else {
        uses[key] = { skill, cwd: rec.cwd, sessionId, ts, viaTool };
      }
    }
  }
}

const SKILL_COLLECTOR: LineCollector<SkillUse> = { markers: SKILL_MARKERS.map((m) => Buffer.from(m)), collect: collectLine };

function lastPromptIdIn(buf: Buffer): string | null {
  const i = buf.lastIndexOf(PROMPT_ID);
  if (i === -1) return null;
  const start = i + PROMPT_ID.length;
  const end = buf.indexOf(0x22, start); // closing quote
  return end === -1 ? null : buf.subarray(start, end).toString('utf8');
}

function readFileHead(file: string): { firstTs: number | null; cwd: string | null } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, n).toString('utf8');
    const ts = Date.parse(head.match(/"timestamp":"([^"]+)"/)?.[1] ?? '');
    const cwd = head.match(/"cwd":"((?:[^"\\]|\\.)*)"/)?.[1];
    return { firstTs: Number.isFinite(ts) ? ts : null, cwd: cwd ? JSON.parse(`"${cwd}"`) : null };
  } catch {
    return { firstTs: null, cwd: null };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Scan complete lines from `start`, tracking the current turn's promptId.
 * Returns the offset past the last newline and the promptId in effect there.
 */
async function scanFileFrom<U>(
  file: string,
  start: number,
  state: NativeScanState,
  uses: Record<string, U>,
  collector: LineCollector<U>,
): Promise<{ offset: number; promptId: string | null; turnCwd?: string }> {
  if (collector.native) return scanNativeFile(file, start, state, uses, collector.markers, collector.native);
  let offset = start;
  let pending: Buffer[] = [];
  const stream = fs.createReadStream(file, { start, highWaterMark: 1024 * 1024 });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    const nl = chunk.lastIndexOf(0x0a);
    if (nl === -1) {
      pending.push(chunk);
      continue;
    }
    const complete = pending.length ? Buffer.concat([...pending, chunk.subarray(0, nl + 1)]) : chunk.subarray(0, nl + 1);
    pending = nl + 1 < chunk.length ? [chunk.subarray(nl + 1)] : [];
    offset += complete.length;
    // Cheap byte-level prefilter: most chunks touch nothing of interest — just carry the turn forward.
    if (!collector.markers.some((m) => complete.indexOf(m) !== -1)) {
      state.promptId = lastPromptIdIn(complete) ?? state.promptId;
      continue;
    }
    for (const line of complete.toString('utf8').split('\n')) {
      if (line.includes('"type":"user"')) {
        const m = line.match(/"promptId":"([^"]+)"/);
        if (m) state.promptId = m[1];
      } else collector.collect?.(line, state.promptId, uses);
    }
  }
  return { offset, promptId: state.promptId, turnCwd: state.turnCwd };
}

/** Native rollouts can contain base64 image records far larger than a tool call. */
async function scanNativeFile<U>(
  file: string,
  start: number,
  state: NativeScanState,
  uses: Record<string, U>,
  markers: Buffer[],
  collect: NonNullable<LineCollector<U>['native']>,
): Promise<{ offset: number; promptId: string | null; turnCwd?: string }> {
  const maxRecordBytes = 1024 * 1024;
  let offset = start;
  let pendingBytes = 0;
  let pending: Buffer[] = [];
  const stream = fs.createReadStream(file, { start, highWaterMark: 1024 * 1024 });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    for (let from = 0; from < chunk.length;) {
      const newline = chunk.indexOf(0x0a, from);
      const end = newline === -1 ? chunk.length : newline;
      pendingBytes += end - from;
      if (pendingBytes <= maxRecordBytes) pending.push(chunk.subarray(from, end));
      else pending = [];
      if (newline === -1) break;
      if (pending.length) {
        const record = pending.length === 1 ? pending[0] : Buffer.concat(pending);
        if (markers.some(marker => record.includes(marker))) collect(record.toString('utf8'), state, uses);
      }
      offset += pendingBytes + 1;
      pendingBytes = 0;
      pending = [];
      from = newline + 1;
    }
  }
  return { offset, promptId: state.promptId, turnCwd: state.turnCwd };
}

function listJsonl(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      // <project>/<session>.jsonl and <project>/<session>/subagents/*.jsonl
      if (e.isDirectory() && depth < 3 && e.name !== 'memory') walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

/** Incrementally fold new transcript content into `cache` (mutated). Exported for tests. */
export function scanTranscripts(root: string, cache: UsageCache): Promise<UsageCache> {
  return scanTranscriptsWith(root, cache, SKILL_COLLECTOR);
}

/** `scanTranscripts` for any collector — shared by skill usage and memory recall. */
export async function scanTranscriptsWith<U, C extends TranscriptCache<U>>(
  root: string,
  cache: C,
  collector: LineCollector<U>,
): Promise<C> {
  for (const file of listJsonl(root)) {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    const prev = cache.files[file];
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) continue;
    // Transcripts are append-only; a shrunk file was rewritten → rescan whole.
    const resume = prev && st.size >= prev.offset;
    const head = resume && prev.cwd ? { firstTs: prev.firstTs, cwd: prev.cwd } : readFileHead(file);
    const state: NativeScanState = {
      promptId: resume ? prev.promptId : null,
      turnCwd: resume ? prev.turnCwd : undefined,
      cwd: head.cwd,
      sessionId: path.basename(file, '.jsonl').match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i)?.[1] ?? file,
    };
    try {
      const cursor = await scanFileFrom(file, resume ? prev.offset : 0, state, cache.uses, collector);
      cache.files[file] = { size: st.size, mtimeMs: st.mtimeMs, ...cursor, ...head };
    } catch {
      /* unreadable right now — retry next scan */
    }
  }
  // Entries of deleted files stay: tiny, and they keep each bot's coverage start.
  return cache;
}

/** Bot owning a cwd: longest workdir that equals or contains it. Exported for tests. */
export function botForCwd(cwd: string, bots: Array<{ name: string; workdir: string }>): string | null {
  let best: { name: string; len: number } | null = null;
  for (const b of bots) {
    const wd = b.workdir.replace(/\/+$/, '');
    if (cwd === wd || cwd.startsWith(`${wd}/`)) {
      if (!best || wd.length > best.len) best = { name: b.name, len: wd.length };
    }
  }
  return best?.name ?? null;
}

/** Aggregate cached uses into per-bot, per-skill stats. Exported for tests. */
export function aggregateUsage(
  uses: Iterable<SkillUse>,
  bots: Array<{ name: string; workdir: string }>,
  now = Date.now(),
): Record<string, Record<string, SkillUsageStat>> {
  const acc = new Map<string, { stat: SkillUsageStat; sessions: Set<string>; last: number }>();
  for (const u of uses) {
    const bot = botForSkillUse(u, bots);
    if (!bot) continue;
    const key = `${bot}\u0000${u.skill}`;
    let a = acc.get(key);
    if (!a) {
      a = { stat: { total: 0, last7d: 0, last30d: 0, sessions: 0, direct: 0, lastUsedAt: null }, sessions: new Set(), last: 0 };
      acc.set(key, a);
    }
    a.stat.total++;
    if (now - u.ts <= 7 * DAY_MS) a.stat.last7d++;
    if (now - u.ts <= 30 * DAY_MS) a.stat.last30d++;
    if (!u.viaTool) a.stat.direct++;
    if (u.sessionId) a.sessions.add(u.sessionId);
    if (u.ts > a.last) a.last = u.ts;
  }
  const out: Record<string, Record<string, SkillUsageStat>> = {};
  for (const [key, a] of acc) {
    const [bot, skill] = key.split('\u0000');
    (out[bot] ||= {})[skill] = { ...a.stat, sessions: a.sessions.size, lastUsedAt: a.last ? new Date(a.last).toISOString() : null };
  }
  return out;
}

/** Earliest transcript record per bot. Exported for tests. */
export function coverageByBot(
  files: Iterable<FileState>,
  bots: Array<{ name: string; workdir: string }>,
): Record<string, string> {
  const min = new Map<string, number>();
  for (const f of files) {
    if (f.firstTs === null || !f.cwd) continue;
    const bot = botForCwd(f.cwd, bots);
    if (bot && (!min.has(bot) || f.firstTs < min.get(bot)!)) min.set(bot, f.firstTs);
  }
  return Object.fromEntries([...min].map(([b, ts]) => [b, new Date(ts).toISOString()]));
}

/**
 * Process-wide incremental scan: serves the last result instantly and
 * refreshes in the background (first full scan of a few GB of transcripts
 * takes a few seconds). The cache is persisted to `cachePath`; one with a
 * different `version` is discarded and rebuilt.
 */
export class TranscriptScanStore<U> {
  private cache: TranscriptCache<U> | null = null;
  private refreshing: Promise<void> | null = null;
  private lastScanAt: number | null = null;

  constructor(
    private readonly cachePath: string,
    private readonly projectsRoot: string,
    private readonly version: number,
    private readonly collector: LineCollector<U>,
    private readonly minIntervalMs = 60_000,
  ) {}

  load(): TranscriptCache<U> {
    if (this.cache) return this.cache;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cachePath, 'utf-8'));
      // Older cache versions counted differently — rebuild from scratch.
      this.cache = parsed?.version === this.version && parsed.files && parsed.uses ? parsed : null;
    } catch {
      /* no cache yet */
    }
    this.cache ||= { version: this.version, files: {}, uses: {} };
    return this.cache;
  }

  private persist(cache: TranscriptCache<U>): void {
    try {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
      const tmp = `${this.cachePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cache));
      fs.renameSync(tmp, this.cachePath);
    } catch {
      /* stats still served from memory */
    }
  }

  refresh(): Promise<void> {
    if (!this.refreshing) {
      const cache = this.load();
      this.refreshing = scanTranscriptsWith(this.projectsRoot, cache, this.collector)
        .then((c) => {
          this.persist(c);
          this.lastScanAt = Date.now();
        })
        .finally(() => {
          this.refreshing = null;
        });
    }
    return this.refreshing;
  }

  /** Current cache, kicking off a background refresh when the last scan is stale. */
  current(): { cache: TranscriptCache<U>; scanning: boolean; lastScanAt: string | null } {
    const cache = this.load();
    if (!this.refreshing && (this.lastScanAt === null || Date.now() - this.lastScanAt > this.minIntervalMs)) {
      void this.refresh().catch(() => {});
    }
    return {
      cache,
      scanning: this.refreshing !== null,
      lastScanAt: this.lastScanAt ? new Date(this.lastScanAt).toISOString() : null,
    };
  }
}

function botForSkillUse(use: SkillUse, bots: Array<{ name: string; workdir: string }>): string | null {
  return use.botName ? bots.find(b => b.name === use.botName)?.name ?? null : botForCwd(use.cwd, bots);
}

/** Turn and tool-call normalization shared by native transcript statistics. */
export function codexToolCollector<U>(
  collect: (call: { name: string; input: unknown; cwd: string; ts: number; turn: string; sessionId: string }, uses: Record<string, U>) => void,
): LineCollector<U> {
  return {
    markers: ['"turn_context"', '"task_started"', '"task_complete"', '"user_message"', '"custom_tool_call"', '"function_call"'].map(m => Buffer.from(m)),
    native(line, state, uses) {
      // Inspect the record envelope before parsing. Tool results and prompts can carry large attachments.
      const kind = line.slice(0, 128).match(/"type"\s*:\s*"(turn_context|event_msg|response_item)"/)?.[1];
      if (!kind) return;
      if (kind === 'event_msg' && !/"type"\s*:\s*"(task_started|task_complete|user_message)"/.test(line.slice(0, 256))) return;
      if (kind === 'response_item' && !/"type"\s*:\s*"(custom_tool_call|function_call)"/.test(line.slice(0, 256))) return;
      let row;
      try { row = JSON.parse(line); } catch { return; }
      const payload = row.payload;
      if (!payload) return;
      if (kind === 'turn_context' || (kind === 'event_msg' && payload.type === 'task_started')) {
        if (typeof payload.turn_id === 'string' && payload.turn_id !== state.promptId) {
          state.promptId = payload.turn_id;
          state.turnCwd = undefined;
        }
        if (typeof payload.cwd === 'string') state.turnCwd = payload.cwd;
        return;
      }
      if (kind === 'event_msg') {
        if (payload.type === 'task_complete') {
          state.promptId = null;
          state.turnCwd = undefined;
        } else if (payload.type === 'user_message' && !state.promptId) {
          state.promptId = `${state.sessionId}:${row.timestamp ?? ''}`;
        }
        return;
      }
      if (typeof payload.name !== 'string' || (payload.type !== 'custom_tool_call' && payload.type !== 'function_call')) return;
      const cwd = state.turnCwd || state.cwd;
      const ts = Date.parse(row.timestamp);
      const turn = state.promptId || payload.call_id;
      if (!cwd || !turn || !Number.isFinite(ts)) return;
      const input = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;
      let parameters = input;
      if (typeof input === 'string') {
        try { parameters = JSON.parse(input); } catch { /* raw shell input */ }
      }
      collect({ name: payload.name, input: parameters, cwd, ts, turn, sessionId: `codex:${state.sessionId}` }, uses);
    },
  };
}

const CODEX_COLLECTOR = codexToolCollector<SkillUse>(({ name, input, cwd, ts, turn, sessionId }, uses) => {
  for (const { skill, viaTool } of skillsInToolUse({ type: 'tool_use', name, input })) {
    // A copied history can repeat a turn ID. Prefer the first occurrence and keep explicit invocations.
    const key = `codex:${turn}|${skill}`;
    const prev = uses[key];
    uses[key] = {
      skill, cwd: prev && prev.ts <= ts ? prev.cwd : cwd, sessionId: prev && prev.ts <= ts ? prev.sessionId : sessionId,
      ts: Math.min(ts, prev?.ts ?? ts), viaTool: viaTool || !!prev?.viaTool,
    };
  }
});

const ANTIGRAVITY_COLLECTOR: LineCollector<SkillUse> = {
  markers: [Buffer.from('"antigravity-skill-use"')],
  native(line, _state, uses) {
    if (!line.includes('"antigravity-skill-use"')) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (row.type !== 'antigravity-skill-use' || typeof row.turnId !== 'string' || typeof row.botName !== 'string' ||
        typeof row.cwd !== 'string' || typeof row.sessionId !== 'string' || !Array.isArray(row.skills)) return;
    const ts = Date.parse(row.timestamp);
    if (!Number.isFinite(ts)) return;
    for (const entry of row.skills) {
      if (typeof entry?.skill !== 'string' || typeof entry.viaTool !== 'boolean') continue;
      uses[`antigravity:${row.turnId}|${entry.skill}`] = {
        skill: entry.skill, viaTool: entry.viaTool, botName: row.botName, cwd: row.cwd,
        sessionId: `antigravity:${row.sessionId || row.turnId}`, ts,
      };
    }
  },
};

export class SkillUsageTracker {
  private readonly stores: TranscriptScanStore<SkillUse>[];

  constructor(cachePath: string, projectsRoot: string, minIntervalMs = 60_000, native?: {
    codexRoot: string;
    antigravityRoot: string;
  }) {
    this.stores = [new TranscriptScanStore(cachePath, projectsRoot, 2, SKILL_COLLECTOR, minIntervalMs)];
    if (native) {
      const dir = path.dirname(cachePath);
      this.stores.push(
        new TranscriptScanStore(path.join(dir, 'skill-usage-codex-cache.json'), native.codexRoot, 1, CODEX_COLLECTOR, minIntervalMs),
        new TranscriptScanStore(path.join(dir, 'skill-usage-antigravity-cache.json'), native.antigravityRoot, 1, ANTIGRAVITY_COLLECTOR, minIntervalMs),
      );
    }
  }

  async refresh(): Promise<void> {
    await Promise.all(this.stores.map(store => store.refresh()));
  }

  /** Individual uses since `since`, attributed to bots (for windowed views like the dashboard). */
  usesSince(bots: Array<{ name: string; workdir: string }>, since: number): Array<{ bot: string; skill: string; ts: number }> {
    const out: Array<{ bot: string; skill: string; ts: number }> = [];
    for (const store of this.stores) {
      for (const u of Object.values(store.load().uses)) {
        if (u.ts < since) continue;
        const bot = botForSkillUse(u, bots);
        if (bot) out.push({ bot, skill: u.skill, ts: u.ts });
      }
    }
    return out;
  }

  snapshot(bots: Array<{ name: string; workdir: string }>): SkillUsageSnapshot {
    const states = this.stores.map(store => store.current());
    const uses = states.flatMap(({ cache }) => Object.values(cache.uses));
    // Live records carry exact bot identities, even when bots share a directory.
    const coverage = coverageByBot(states.slice(0, 2).flatMap(({ cache }) => Object.values(cache.files)), bots);
    for (const use of uses) {
      const bot = botForSkillUse(use, bots);
      if (!bot) continue;
      const timestamp = new Date(use.ts).toISOString();
      if (!coverage[bot] || timestamp < coverage[bot]) coverage[bot] = timestamp;
    }
    return {
      scanning: states.some(state => state.scanning),
      lastScanAt: states.flatMap(state => state.lastScanAt ? [state.lastScanAt] : []).sort().at(-1) ?? null,
      coverage,
      usage: aggregateUsage(uses, bots),
    };
  }
}
