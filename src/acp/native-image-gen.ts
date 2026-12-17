import type { SessionUpdate } from '@agentclientprotocol/sdk';

/**
 * Tracks agy's native image generation (`generate_image`, powered by Nano Banana)
 * so the adapter can let it run instead of aborting on a native tool.
 *
 * Unlike `search_web` (which uses a dedicated `kind: "search"`), `generate_image`
 * arrives with `kind: "other"` and `name: "generate_image"`, so it is matched
 * strictly by name on the initial `tool_call` and by `toolCallId` on updates.
 */
export class NativeImageGenTracker {
  private readonly ids = new Set<string>();

  /** True when the update belongs to a native generate_image call and should be ignored. */
  accepts(update: SessionUpdate): boolean {
    if (
      update.sessionUpdate === 'tool_call' &&
      (update as { name?: unknown }).name === 'generate_image'
    ) {
      this.ids.add(update.toolCallId);
      return true;
    }
    return update.sessionUpdate === 'tool_call_update' && this.ids.has(update.toolCallId);
  }
}
