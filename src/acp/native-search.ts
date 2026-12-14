import type { SessionUpdate } from '@agentclientprotocol/sdk';

/**
 * Tracks agy's native web search (`search_web`, announced as a tool_call of kind
 * "search") so the adapter can let it run instead of aborting on a native tool.
 * Its later updates are matched by tool call id, since they may omit the kind.
 */
export class NativeSearchTracker {
  private readonly ids = new Set<string>();

  /** True when the update belongs to a native web search and should be ignored. */
  accepts(update: SessionUpdate): boolean {
    if (update.sessionUpdate === 'tool_call' && update.kind === 'search') {
      this.ids.add(update.toolCallId);
      return true;
    }
    return update.sessionUpdate === 'tool_call_update' && this.ids.has(update.toolCallId);
  }
}
