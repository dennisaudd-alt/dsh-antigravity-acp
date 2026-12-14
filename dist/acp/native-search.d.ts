import type { SessionUpdate } from '@agentclientprotocol/sdk';
/**
 * Tracks agy's native web search (`search_web`, announced as a tool_call of kind
 * "search") so the adapter can let it run instead of aborting on a native tool.
 * Its later updates are matched by tool call id, since they may omit the kind.
 */
export declare class NativeSearchTracker {
    private readonly ids;
    /** True when the update belongs to a native web search and should be ignored. */
    accepts(update: SessionUpdate): boolean;
}
