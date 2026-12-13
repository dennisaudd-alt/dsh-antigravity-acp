import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { EventMapper } from '../src/acp/events.js';
import { readLastCallUsage } from '../src/acp/usage-store.js';
// @ts-expect-error -- plain .mjs fixture shared with the fake ACP server.
import { genMetadataRecord, writeConversation } from './gen-metadata-fixture.mjs';

const dirs: string[] = [];
const store = () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-usage-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe('per-call usage from the official server conversation store', () => {
  it('reads uncached input, cache hits, output and reasoning of the latest model call', () => {
    const dir = store();
    writeConversation(dir, 'd83d0795-b605-401f-9bfe-6b61f3aa57e8', [
      genMetadataRecord({ input: 64988, output: 1530, reasoning: 1446 }),
      genMetadataRecord({ input: 3732, output: 302, cacheRead: 62934, reasoning: 161 }),
    ]);
    expect(readLastCallUsage(dir, 'd83d0795-b605-401f-9bfe-6b61f3aa57e8')).toEqual({
      inputTokens: 3732,
      outputTokens: 302,
      cacheReadTokens: 62934,
      reasoningTokens: 161,
    });
  });

  it('reports zero cache hits for a cold call instead of omitting them', () => {
    const dir = store();
    writeConversation(dir, 'cold', [genMetadataRecord({ input: 22541, output: 7 })]);
    expect(readLastCallUsage(dir, 'cold')).toEqual({
      inputTokens: 22541,
      outputTokens: 7,
      cacheReadTokens: 0,
    });
  });

  it('returns nothing when the conversation store is missing, empty or unreadable', () => {
    const dir = store();
    expect(readLastCallUsage(dir, 'missing')).toBeUndefined();
    writeConversation(dir, 'empty', []);
    expect(readLastCallUsage(dir, 'empty')).toBeUndefined();
    writeFileSync(join(dir, 'garbage.db'), 'not a database');
    expect(readLastCallUsage(dir, 'garbage')).toBeUndefined();
  });

  it('returns nothing for a record without usage instead of inventing zeros', () => {
    const dir = store();
    writeConversation(dir, 'no-usage', [Buffer.from([0x18, 0x05])]);
    expect(readLastCallUsage(dir, 'no-usage')).toBeUndefined();
  });

  it('never resolves a session id outside the conversation store', () => {
    const dir = store();
    writeConversation(dir, 'outside', [genMetadataRecord({ input: 1, output: 1 })]);
    // The store would resolve inside `dir` if traversal were followed.
    expect(readLastCallUsage(join(dir, 'conversations'), '../outside')).toBeUndefined();
    expect(readLastCallUsage(dir, '/etc/passwd')).toBeUndefined();
  });
});

describe('usage chunk emitted before finish', () => {
  const occupancy = {
    sessionUpdate: 'usage_update',
    used: 22548,
    size: 1048576,
  } as unknown as SessionUpdate;

  it('prefers the per-call usage, which carries the cache hits, over occupancy', () => {
    const mapper = new EventMapper();
    mapper.update(occupancy);
    const call = { inputTokens: 3732, outputTokens: 302, cacheReadTokens: 62934 };
    expect(mapper.usage(call)).toEqual([{ type: 'usage', usage: call }]);
  });

  it('falls back to occupancy when the per-call usage is unavailable', () => {
    const mapper = new EventMapper();
    mapper.update(occupancy);
    expect(mapper.usage(undefined)).toEqual([
      { type: 'usage', usage: { inputTokens: 22548, outputTokens: 0 } },
    ]);
  });
});

describe('read-only access to WAL stores (Windows -shm regression)', () => {
  const expectUsage = {
    inputTokens: 4096,
    outputTokens: 128,
    cacheReadTokens: 30000,
    reasoningTokens: 40,
  };
  /** A store whose writer stays open in WAL mode, as agy does while a turn runs. */
  const writeWalStore = (dir: string): { sessionId: string; keepAlive: InstanceType<typeof DatabaseSync> } => {
    const sessionId = 'wal-store';
    // Both records carry the same usage: whether a reader sees the main DB
    // file (immutable reads ignore the WAL) or the WAL, the usage matches.
    const record = genMetadataRecord({ input: 4096, output: 128, cacheRead: 30000, reasoning: 40 });
    writeConversation(dir, sessionId, [record]);
    const keepAlive = new DatabaseSync(join(dir, `${sessionId}.db`));
    keepAlive.exec("PRAGMA journal_mode = 'wal'");
    keepAlive
      .prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
      .run(1, record, record.length);
    return { sessionId, keepAlive };
  };

  it.runIf(process.platform !== 'win32')(
    'reads a WAL store whose -shm sidecar cannot be created, instead of returning nothing',
    () => {
      const dir = store();
      const { sessionId, keepAlive } = writeWalStore(dir);
      const shm = join(dir, `${sessionId}.db-shm`);
      if (existsSync(shm)) unlinkSync(shm); // reproduce the Windows state: -shm missing
      chmodSync(dir, 0o500); // read-only directory: a read-only connection cannot create it
      try {
        // Before the immutable fallback this failed with SQLITE_CANTOPEN and
        // readLastCallUsage returned undefined.
        expect(readLastCallUsage(dir, sessionId)).toEqual(expectUsage);
      } finally {
        chmodSync(dir, 0o700);
        keepAlive.close();
      }
    },
  );

  it('reads a WAL store whose sidecars are already checkpointed away', () => {
    const dir = store();
    const { sessionId, keepAlive } = writeWalStore(dir);
    keepAlive.close(); // clean close checkpoints and removes -wal/-shm
    expect(readLastCallUsage(dir, sessionId)).toEqual(expectUsage);
  });
});