import z from '@deepseek-ai/schemastery';
export interface Config {
  provider: string;
  command: string;
  autoInstall: boolean;
  installTimeoutMs: number;
  args: string[];
  auth: 'oauth-personal';
  defaultModel: string;
  models: string[];
  contextWindow: number;
  contextWindows: Record<string, number>;
  promptBudgetBytes: number;
  conversationsDir: string;
  toolPolicy: 'bridge' | 'text-only' | 'reject';
  nativeSearch: boolean;
  nativeImageGen: boolean;
  toolTimeoutMs: number;
  maxActiveToolSessions: number;
  idleProcessTimeoutMs: number;
  timeoutMs: number;
  requestTimeoutMs: number;
  authTimeoutMs: number;
  cancelGraceMs: number;
  disposeGraceMs: number;
  maxSessionsPerProcess: number;
  maxIdleConversations: number;
  conversationIdleMs: number;
  durableResume: boolean;
  sessionStorePath: string;
}
export const Config: z<Config> = z.object({
  provider: z.string().default('antigravity-acp'),
  command: z.string().default(''),
  autoInstall: z.boolean().default(true),
  installTimeoutMs: z.natural().default(180000),
  args: z.array(z.string()).default([]),
  auth: z.const('oauth-personal').default('oauth-personal'),
  defaultModel: z.string().default(''),
  models: z.array(z.string()).default([]),
  // Fallback window for models outside the known Gemini/Claude/GPT-OSS families.
  contextWindow: z.natural().default(200000),
  // Exact per-model overrides, e.g. { "gemini-3.8-flash-high": 1048576 }.
  contextWindows: z.dict(z.natural()).default({}),
  // The official server keeps only the first 192,000 bytes of a prompt.
  promptBudgetBytes: z.natural().default(180000),
  // Official server's per-session SQLite stores, read for per-call cache hits.
  // Empty means ~/.gemini/antigravity-acp/conversations of the current user.
  conversationsDir: z.string().default(''),
  toolPolicy: z.union(['bridge', 'text-only', 'reject'] as const).default('bridge'),
  // Let agy's native Google web search run (an ACP tool_call of kind "search").
  // It is read-only, never reaches DSH as a tool call and is only available when the
  // agent declares search_web; every other native tool still aborts the turn.
  nativeSearch: z.boolean().default(true),
  // Let agy's native Nano Banana image generation run (tool_call with name "generate_image").
  // Only available when the agent declares generate_image; other kind "other" tools still abort.
  nativeImageGen: z.boolean().default(true),
  toolTimeoutMs: z.natural().default(900000),
  maxActiveToolSessions: z.natural().default(16),
  idleProcessTimeoutMs: z.natural().default(300000),
  timeoutMs: z.natural().default(600000),
  requestTimeoutMs: z.natural().default(120000),
  authTimeoutMs: z.natural().default(600000),
  cancelGraceMs: z.natural().default(5000),
  disposeGraceMs: z.natural().default(10000),
  maxSessionsPerProcess: z.natural().default(100),
  // ACP sessions kept after a DSH turn ends, so the next turn sends only new
  // messages (cache hits, no condensed resend). Each keeps a server process
  // (~500 MB) alive; 0 disables reuse.
  maxIdleConversations: z.natural().default(2),
  conversationIdleMs: z.natural().default(900000),
  // Persist a hash-only DSH -> ACP session map so idle evictions and DSH
  // restarts resume the same ACP session via session/resume instead of
  // condensing the history into a fresh session.
  durableResume: z.boolean().default(true),
  // Empty means $DSH_HOME/cache/antigravity-acp/sessions.json (or ~/.cache/...).
  sessionStorePath: z.string().default(''),
});
export function resolveConfig(input: Partial<Config> = {}): Config {
  const config = Config(input as Config);
  if (!config.provider.trim()) throw new Error('provider must not be empty');
  for (const key of [
    'installTimeoutMs',
    'timeoutMs',
    'requestTimeoutMs',
    'authTimeoutMs',
    'cancelGraceMs',
    'disposeGraceMs',
    'maxSessionsPerProcess',
    'toolTimeoutMs',
    'maxActiveToolSessions',
    'idleProcessTimeoutMs',
    'contextWindow',
    'promptBudgetBytes',
    'conversationIdleMs',
  ] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0 || config[key] > 2147483647)
      throw new Error(`${key} must be a positive integer <= 2147483647`);
  }
  return config;
}
