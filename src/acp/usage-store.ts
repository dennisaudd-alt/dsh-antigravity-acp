import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TokenUsage } from '@deepseek-ai/dsh-llm';

/**
 * Where the official server keeps one SQLite store per ACP session
 * (`<sessionId>.db`), relative to the home of the user running it.
 */
export function defaultConversationsDir(home: string = homedir()): string {
  return join(home, '.gemini', 'antigravity-acp', 'conversations');
}

/**
 * Every default store location. `agy acp` (command: agy) keeps its sessions in the
 * CLI app-data folder instead of the standalone server's one.
 */
export function defaultConversationsDirs(home: string = homedir()): string[] {
  return [defaultConversationsDir(home), join(home, '.gemini', 'antigravity-cli', 'conversations')];
}

/**
 * Per-call usage of a session. A configured folder is the only one read; otherwise
 * each default folder is probed and the one that holds the session wins.
 */
export function lastCallUsage(
  configuredDir: string,
  sessionId: string | undefined,
  home: string = homedir(),
): TokenUsage | undefined {
  if (!sessionId) return undefined;
  if (configuredDir) return readLastCallUsage(configuredDir, sessionId);
  for (const dir of defaultConversationsDirs(home)) {
    const usage = readLastCallUsage(dir, sessionId);
    if (usage) return usage;
  }
  return undefined;
}

// Real ids are UUIDs; anything with separators or dots is never a store name.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// SQLite primary result code for SQLITE_CANTOPEN; extended codes (e.g.
// SQLITE_CANTOPEN_ISDIR = 526) keep 14 in their low 8 bits.
const SQLITE_CANTOPEN = 14;

function isCantOpenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (typeof errcode === 'number') return (errcode & 0xff) === SQLITE_CANTOPEN;
  const message = (error as { message?: unknown }).message;
  return (
    typeof message === 'string' && /SQLITE_CANTOPEN|unable to open database file/i.test(message)
  );
}

/**
 * Open a session store in read-only mode without disturbing the writer.
 *
 * On Windows (and read-only directories on POSIX), a store with an active
 * write-ahead log cannot create its `-shm` sidecar in read-only mode: opening
 * succeeds but the first query fails with SQLITE_CANTOPEN ("unable to open
 * database file"). Probe the schema once and, only on SQLITE_CANTOPEN, reopen
 * through an immutable URI. Because `immutable=1` ignores uncheckpointed
 * `-wal` pages, it is strictly a last resort when plain read-only access
 * fails.
 */
function openReadOnly(file: string): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch (openError) {
    try {
      db?.close();
    } catch {
      // Already closed or never opened.
    }
    if (!isCantOpenError(openError)) throw openError;
    const uri = `${pathToFileURL(file).href}?mode=ro&immutable=1`;
    return new DatabaseSync(uri, { readOnly: true });
  }
}

/**
 * Usage of the latest model call of an ACP session, read from the official
 * server's conversation store.
 *
 * ACP only streams `usage_update` (context occupancy) and agy-acp-server 1.3.0
 * sends no `PromptResponse.usage`, so cache hits never reach the wire. The
 * server does persist each model call in `gen_metadata`: a protobuf record
 * whose field 1.4 holds 2 uncached input, 3 output, 5 cache read and
 * 9 reasoning tokens. Input and cache read are disjoint, as DSH expects.
 *
 * Returns undefined on any doubt (missing store, no record, unknown shape) so
 * the caller can fall back to occupancy instead of reporting invented numbers.
 */
export function readLastCallUsage(dir: string, sessionId: string): TokenUsage | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const file = join(dir, `${sessionId}.db`);
  if (!existsSync(file)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = openReadOnly(file);
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get() as
      | { data?: unknown }
      | undefined;
    if (!(row?.data instanceof Uint8Array)) return undefined;
    const call = field(row.data, 1);
    const usage = call && field(call, 4);
    if (!usage) return undefined;
    const counts = varints(usage);
    const input = counts.get(2);
    const output = counts.get(3);
    if (input === undefined || output === undefined) return undefined;
    const result: TokenUsage = {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: counts.get(5) ?? 0,
    };
    const reasoning = counts.get(9);
    if (reasoning !== undefined) result.reasoningTokens = reasoning;
    return result;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed or never opened.
    }
  }
}

interface Field {
  number: number;
  wire: number;
  value?: number;
  bytes?: Uint8Array;
}

function readVarint(buf: Uint8Array, start: number): [number, number] {
  let value = 0;
  let scale = 1;
  let pos = start;
  for (;;) {
    if (pos >= buf.length || scale > 2 ** 56) throw new Error('truncated varint');
    const byte = buf[pos++]!;
    value += (byte & 0x7f) * scale;
    if (!(byte & 0x80)) return [value, pos];
    scale *= 128;
  }
}

function* fields(buf: Uint8Array): Generator<Field> {
  let pos = 0;
  while (pos < buf.length) {
    const [key, afterKey] = readVarint(buf, pos);
    const number = Math.floor(key / 8);
    const wire = key % 8;
    pos = afterKey;
    if (wire === 0) {
      const [value, next] = readVarint(buf, pos);
      pos = next;
      yield { number, wire, value };
    } else if (wire === 2) {
      const [length, next] = readVarint(buf, pos);
      if (next + length > buf.length) throw new Error('truncated field');
      yield { number, wire, bytes: buf.subarray(next, next + length) };
      pos = next + length;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new Error('unsupported wire type');
    }
    if (pos > buf.length) throw new Error('truncated field');
  }
}

function field(buf: Uint8Array, number: number): Uint8Array | undefined {
  for (const f of fields(buf)) if (f.number === number && f.bytes) return f.bytes;
  return undefined;
}

function varints(buf: Uint8Array): Map<number, number> {
  const out = new Map<number, number>();
  for (const f of fields(buf))
    if (f.value !== undefined && Number.isSafeInteger(f.value)) out.set(f.number, f.value);
  return out;
}
