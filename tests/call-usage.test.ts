import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { EventMapper } from '../src/acp/events.js';
import { lastCallUsage, readLastCallUsage } from '../src/acp/usage-store.js';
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

describe('read-only access to WAL stores (SQLITE_CANTOPEN fallback)', () => {
  const expectUsage = {
    inputTokens: 4096,
    outputTokens: 128,
    cacheReadTokens: 30000,
    reasoningTokens: 40,
  };

  /**
   * Create a WAL store and snapshot its `.db` + `-wal` files (without `-shm`)
   * into a separate directory with no live in-process writer holding the
   * copied store open, so SQLite cannot reuse in-process `-shm` state.
   */
  const snapshotWalWithoutShm = (targetDir: string, sessionId = 'wal-store'): string => {
    const srcDir = store();
    const record = genMetadataRecord({
      input: 4096,
      output: 128,
      cacheRead: 30000,
      reasoning: 40,
    });
    writeConversation(srcDir, sessionId, [record]);
    const srcFile = join(srcDir, `${sessionId}.db`);
    const writer = new DatabaseSync(srcFile);
    try {
      writer.exec("PRAGMA journal_mode = 'wal'");
      writer
        .prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
        .run(1, record, record.length);
      // Checkpoint so the committed page is in the main .db file (readable
      // under immutable=1), then write one more row so -wal is non-empty and
      // SQLite requires a -shm sidecar on plain read-only open.
      writer.exec('PRAGMA wal_checkpoint(PASSIVE)');
      writer
        .prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
        .run(2, record, record.length);
      copyFileSync(srcFile, join(targetDir, `${sessionId}.db`));
      copyFileSync(`${srcFile}-wal`, join(targetDir, `${sessionId}.db-wal`));
    } finally {
      writer.close();
    }
    return sessionId;
  };

  const probePlainReadOnly = (file: string): void => {
    const plain = new DatabaseSync(file, { readOnly: true });
    try {
      plain.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    } finally {
      plain.close();
    }
  };

  it.runIf(process.platform === 'win32')(
    'falls back to immutable URI when -shm cannot be created on plain read-only open',
    () => {
      const dir = store();
      const sessionId = snapshotWalWithoutShm(dir);
      const file = join(dir, `${sessionId}.db`);
      // On Windows, a directory at the sidecar path blocks -shm creation and
      // raises SQLITE_CANTOPEN_ISDIR (errcode & 0xff === 14). POSIX is covered
      // by the read-only directory test below because SQLite on Linux still
      // opens the store read-only when -shm is a directory.
      mkdirSync(`${file}-shm`);
      expect(() => probePlainReadOnly(file)).toThrow(/unable to open database file/i);
      expect(readLastCallUsage(dir, sessionId)).toEqual(expectUsage);
    },
  );

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'falls back to immutable URI in a read-only POSIX directory with missing -shm',
    () => {
      const dir = store();
      const sessionId = snapshotWalWithoutShm(dir);
      const file = join(dir, `${sessionId}.db`);
      chmodSync(dir, 0o500);
      try {
        expect(() => probePlainReadOnly(file)).toThrow(/unable to open database file/i);
        expect(readLastCallUsage(dir, sessionId)).toEqual(expectUsage);
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  it('reads a WAL store whose sidecars are already checkpointed away', () => {
    const dir = store();
    const sessionId = 'wal-checkpointed';
    const record = genMetadataRecord({
      input: 4096,
      output: 128,
      cacheRead: 30000,
      reasoning: 40,
    });
    writeConversation(dir, sessionId, [record]);
    const writer = new DatabaseSync(join(dir, `${sessionId}.db`));
    writer.exec("PRAGMA journal_mode = 'wal'");
    writer
      .prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
      .run(1, record, record.length);
    writer.close(); // clean close checkpoints and removes -wal/-shm
    expect(readLastCallUsage(dir, sessionId)).toEqual(expectUsage);
  });
});

describe('default conversation store location', () => {
  const usage = { input: 4096, output: 128, cacheRead: 30000, reasoning: 40 };
  const expected = {
    inputTokens: 4096,
    outputTokens: 128,
    cacheReadTokens: 30000,
    reasoningTokens: 40,
  };
  const homeWith = (folder: string, sessionId: string) => {
    const home = store();
    const dir = join(home, '.gemini', folder, 'conversations');
    mkdirSync(dir, { recursive: true });
    writeConversation(dir, sessionId, [genMetadataRecord(usage)]);
    return home;
  };

  it('reads the official ACP server folder by default', () => {
    expect(lastCallUsage('', 'acp-session', homeWith('antigravity-acp', 'acp-session'))).toEqual(
      expected,
    );
  });

  it('reads the agy CLI folder when the session lives there (command: agy)', () => {
    expect(lastCallUsage('', 'cli-session', homeWith('antigravity-cli', 'cli-session'))).toEqual(
      expected,
    );
  });

  it('prefers the folder that holds the session when both folders exist', () => {
    const home = homeWith('antigravity-acp', 'other-session');
    const cli = join(home, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(cli, { recursive: true });
    writeConversation(cli, 'mine', [genMetadataRecord(usage)]);
    expect(lastCallUsage('', 'mine', home)).toEqual(expected);
  });

  it('returns nothing when neither default folder holds the session', () => {
    expect(lastCallUsage('', 'absent', homeWith('antigravity-acp', 'other'))).toBeUndefined();
  });

  it('uses only the configured folder when conversationsDir is set', () => {
    const configured = store();
    const home = homeWith('antigravity-cli', 'cli-session');
    expect(lastCallUsage(configured, 'cli-session', home)).toBeUndefined();
  });
});
