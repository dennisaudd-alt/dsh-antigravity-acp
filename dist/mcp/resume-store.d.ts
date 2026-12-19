export interface StoredSession {
    acpSessionId: string;
    cwd: string;
    signatureHash: string;
    historyHashes: string[];
    replyHash: string;
    updatedAt: number;
}
export declare function hashEntry(value: string): string;
export declare function hashHistory(entries: readonly string[]): string[];
/**
 * Default location for the hash-only DSH -> ACP session resume map.
 * Matches installer.ts cache conventions.
 */
export declare function defaultSessionStorePath(home?: string): string;
/**
 * Persistent hash-only map of DSH session IDs to resumable ACP sessions.
 * No prompt text, tool outputs, or credentials are stored here.
 */
export declare class SessionResumeStore {
    private notify?;
    private readonly path;
    private warned;
    constructor(configuredPath?: string, notify?: ((message: string) => void) | undefined);
    private warnOnce;
    private load;
    private save;
    get(dshSessionId: string): StoredSession | undefined;
    set(dshSessionId: string, entry: StoredSession): void;
    delete(dshSessionId: string): void;
}
