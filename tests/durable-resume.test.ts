import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local';
import { createAssistantMessage, createMessage, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { fileURLToPath } from 'node:url';
import { AntigravityAcpAdapter } from '../src/adapter.js';
import { resolveConfig } from '../src/config.js';
import type { AcpGenerateOptions as GenerateOptions } from '../src/request.js';

const live: AntigravityAcpAdapter[] = [];
const contexts: Context[] = [];
let tempDir = '';
let storePath = '';

const SessionId = (id: string) => id as GenerateOptions['sessionId'];

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-agy-durable-'));
  storePath = join(tempDir, 'sessions.json');
});

afterEach(async () => {
  await Promise.all(live.splice(0).map((a) => a.dispose()));
  await Promise.all(contexts.splice(0).map((c) => c.fiber.dispose()));
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

const readTool = {
  name: 'read_file',
  description: 'Read',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
};

function fixture(extra: Record<string, unknown> = {}) {
  const ctx = new Context();
  contexts.push(ctx);
  const adapter = new AntigravityAcpAdapter(
    resolveConfig({
      command: process.execPath,
      args: [
        fileURLToPath(new URL('./fake-acp-server.mjs', import.meta.url)),
        'bridge-chat-resume',
      ],
      requestTimeoutMs: 3000,
      timeoutMs: 3000,
      disposeGraceMs: 100,
      maxIdleConversations: 2,
      sessionStorePath: storePath,
      ...extra,
    }),
    new LocalSubprocessRuntime(ctx),
  );
  live.push(adapter);
  return adapter;
}

const human = (text: string) =>
  createMessage({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const sys = (text: string) =>
  createMessage({
    role: 'system',
    source: { kind: 'system-prompt' } as never,
    content: [{ type: 'text', text }],
  });

function start(text: string, sessionId = 'dsh-session'): GenerateOptions {
  return {
    provider: 'antigravity-acp',
    model: 'fake-model',
    sessionId: SessionId(sessionId),
    messages: [human(text)],
    tools: [readTool],
  };
}

async function collect(a: AntigravityAcpAdapter, o: GenerateOptions) {
  const chunks: StreamChunk[] = [];
  for await (const c of a.stream(o)) chunks.push(c);
  return chunks;
}

const text = (chunks: StreamChunk[]) =>
  chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => c.text)
    .join('');
const sid = (chunks: StreamChunk[]) => /SID=(\S+)/.exec(text(chunks))?.[1];
const resumed = (chunks: StreamChunk[]) => /RESUMED=(\d)/.exec(text(chunks))?.[1];
const bridgeUrl = (chunks: StreamChunk[]) => /BRIDGE=(\S+)/.exec(text(chunks))?.[1];

function next(
  o: GenerateOptions,
  chunks: StreamChunk[],
  ...added: GenerateOptions['messages']
): GenerateOptions {
  const blocks = chunks.flatMap((c) => (c.type === 'block-end' ? [c.block] : []));
  return {
    ...o,
    messages: [
      ...o.messages,
      createAssistantMessage({ source: { provider: o.provider, model: o.model }, content: blocks }),
      ...added,
    ],
  };
}

async function restart(adapter: AntigravityAcpAdapter) {
  const i = live.indexOf(adapter);
  if (i >= 0) live.splice(i, 1);
  await adapter.dispose();
}

describe('durable ACP session resume', () => {
  it('resumes the same ACP session across adapter restarts with a new MCP bridge and delta prompt', async () => {
    const firstAdapter = fixture();
    const first = start('SECRET_FIRST_QUESTION');
    const one = await collect(firstAdapter, first);
    expect(resumed(one)).toBe('0');
    const firstSid = sid(one);
    const firstBridge = bridgeUrl(one);
    expect(firstSid).toBeTruthy();

    await restart(firstAdapter);

    const raw = readFileSync(storePath, 'utf8');
    expect(raw).not.toContain('SECRET_FIRST_QUESTION');
    expect(statSync(storePath).mode & 0o777).toBe(0o600);

    const secondAdapter = fixture();
    const two = await collect(secondAdapter, next(first, one, human('SECOND_QUESTION')));
    expect(sid(two)).toBe(firstSid);
    expect(resumed(two)).toBe('1');
    expect(bridgeUrl(two)).not.toBe(firstBridge);
    expect(text(two)).not.toContain('SECRET_FIRST_QUESTION');
    expect(text(two)).toContain('SECOND_QUESTION');
  });

  it('keeps resuming when DSH appends a system message after restart', async () => {
    const firstAdapter = fixture();
    const first = start('INITIAL_PROMPT');
    const one = await collect(firstAdapter, first);
    const firstSid = sid(one);
    await restart(firstAdapter);

    const secondAdapter = fixture();
    const two = await collect(
      secondAdapter,
      next(first, one, sys('UPDATED_MCP_DOCS'), human('FOLLOW_UP')),
    );
    expect(sid(two)).toBe(firstSid);
    expect(resumed(two)).toBe('1');
    expect(text(two)).not.toContain('INITIAL_PROMPT');
    expect(text(two)).toContain('UPDATED_MCP_DOCS');
    expect(text(two)).toContain('FOLLOW_UP');
  });

  it('persists and resumes even when maxIdleConversations is 0', async () => {
    const firstAdapter = fixture({ maxIdleConversations: 0 });
    const first = start('NO_IDLE_FIRST');
    const one = await collect(firstAdapter, first);
    const firstSid = sid(one);
    await restart(firstAdapter);

    const secondAdapter = fixture({ maxIdleConversations: 0 });
    const two = await collect(secondAdapter, next(first, one, human('NO_IDLE_SECOND')));
    expect(sid(two)).toBe(firstSid);
    expect(resumed(two)).toBe('1');
    expect(text(two)).not.toContain('NO_IDLE_FIRST');
  });

  it('falls back to a fresh session when history, model, or recorded reply diverges', async () => {
    const firstAdapter = fixture();
    const first = start('FIRST_QUESTION');
    const one = await collect(firstAdapter, first);
    await restart(firstAdapter);

    const editedAdapter = fixture();
    const edited = next({ ...first, messages: [human('EDITED_FIRST')] }, one, human('SECOND'));
    const two = await collect(editedAdapter, edited);
    expect(resumed(two)).toBe('0');
    expect(text(two)).toContain('EDITED_FIRST');
    await restart(editedAdapter);

    const modelAdapter = fixture();
    const modelChanged = { ...next(edited, two, human('THIRD')), model: 'other-model' };
    const three = await collect(modelAdapter, modelChanged);
    expect(resumed(three)).toBe('0');
    expect(text(three)).toContain('EDITED_FIRST');
    await restart(modelAdapter);

    const forgedAdapter = fixture();
    const forged: StreamChunk[] = [
      { type: 'block-end', index: 0, block: { type: 'text', text: 'FORGED_REPLY' } },
    ];
    const four = await collect(forgedAdapter, next(modelChanged, forged, human('FOURTH')));
    expect(resumed(four)).toBe('0');
    expect(text(four)).toContain('THIRD');
  });

  it('falls back to session/new when session/resume returns an error', async () => {
    const firstAdapter = fixture();
    const first = start('FIRST_QUESTION');
    const one = await collect(firstAdapter, first);
    await restart(firstAdapter);

    const saved = JSON.parse(readFileSync(storePath, 'utf8'));
    saved.sessions['dsh-session'].acpSessionId = 'missing-session';
    writeFileSync(storePath, JSON.stringify(saved), { mode: 0o600 });

    const secondAdapter = fixture();
    const two = await collect(secondAdapter, next(first, one, human('SECOND_QUESTION')));
    expect(resumed(two)).toBe('0');
    expect(sid(two)).not.toBe('missing-session');
    expect(text(two)).toContain('FIRST_QUESTION');
    expect(text(two)).toContain('SECOND_QUESTION');
  });

  it('does not persist or resume when durableResume is disabled', async () => {
    const firstAdapter = fixture({ durableResume: false });
    const first = start('FIRST_QUESTION');
    const one = await collect(firstAdapter, first);
    await restart(firstAdapter);

    expect(() => readFileSync(storePath, 'utf8')).toThrow();

    const secondAdapter = fixture({ durableResume: false });
    const two = await collect(secondAdapter, next(first, one, human('SECOND_QUESTION')));
    expect(resumed(two)).toBe('0');
    expect(text(two)).toContain('FIRST_QUESTION');
  });
});
