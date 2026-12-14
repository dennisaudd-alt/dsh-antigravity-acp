import type { TokenUsage } from '@deepseek-ai/dsh-llm';
/**
 * Where the official server keeps one SQLite store per ACP session
 * (`<sessionId>.db`), relative to the home of the user running it.
 */
export declare function defaultConversationsDir(home?: string): string;
/**
 * Every default store location. `agy acp` (command: agy) keeps its sessions in the
 * CLI app-data folder instead of the standalone server's one.
 */
export declare function defaultConversationsDirs(home?: string): string[];
/**
 * Per-call usage of a session. A configured folder is the only one read; otherwise
 * each default folder is probed and the one that holds the session wins.
 */
export declare function lastCallUsage(configuredDir: string, sessionId: string | undefined, home?: string): TokenUsage | undefined;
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
export declare function readLastCallUsage(dir: string, sessionId: string): TokenUsage | undefined;
