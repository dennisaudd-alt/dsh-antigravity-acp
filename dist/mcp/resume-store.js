import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
const MAX_ENTRIES = 200;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
export function hashEntry(value) {
    return createHash('sha256').update(value).digest('hex');
}
export function hashHistory(entries) {
    return entries.map(hashEntry);
}
/**
 * Default location for the hash-only DSH -> ACP session resume map.
 * Matches installer.ts cache conventions.
 */
export function defaultSessionStorePath(home = homedir()) {
    return process.env.DSH_HOME
        ? join(process.env.DSH_HOME, 'cache', 'antigravity-acp', 'sessions.json')
        : join(home, '.cache', 'dsh-antigravity-acp', 'sessions.json');
}
function isStoredSession(value) {
    if (!value || typeof value !== 'object')
        return false;
    const entry = value;
    return (typeof entry.acpSessionId === 'string' &&
        SESSION_ID.test(entry.acpSessionId) &&
        typeof entry.cwd === 'string' &&
        typeof entry.signatureHash === 'string' &&
        SHA256_HEX.test(entry.signatureHash) &&
        typeof entry.replyHash === 'string' &&
        SHA256_HEX.test(entry.replyHash) &&
        typeof entry.updatedAt === 'number' &&
        Number.isFinite(entry.updatedAt) &&
        Array.isArray(entry.historyHashes) &&
        entry.historyHashes.every((h) => typeof h === 'string' && SHA256_HEX.test(h)));
}
/**
 * Persistent hash-only map of DSH session IDs to resumable ACP sessions.
 * No prompt text, tool outputs, or credentials are stored here.
 */
export class SessionResumeStore {
    notify;
    path;
    warned = false;
    constructor(configuredPath, notify) {
        this.notify = notify;
        this.path = configuredPath || defaultSessionStorePath();
    }
    warnOnce(message) {
        if (this.warned)
            return;
        this.warned = true;
        this.notify?.(message);
    }
    load() {
        let raw;
        try {
            raw = readFileSync(this.path, 'utf8');
        }
        catch (error) {
            if (error?.code === 'ENOENT')
                return {};
            this.warnOnce('Could not read ACP session resume store; falling back to full rebuilds.');
            return {};
        }
        try {
            const parsed = JSON.parse(raw);
            if (parsed?.version !== 1 || !parsed.sessions || typeof parsed.sessions !== 'object') {
                return {};
            }
            const out = {};
            for (const [key, value] of Object.entries(parsed.sessions)) {
                if (isStoredSession(value))
                    out[key] = value;
            }
            return out;
        }
        catch {
            return {};
        }
    }
    save(sessions) {
        const entries = Object.entries(sessions);
        if (entries.length > MAX_ENTRIES) {
            entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
            entries.length = MAX_ENTRIES;
        }
        const payload = {
            version: 1,
            sessions: Object.fromEntries(entries),
        };
        const tmp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
        try {
            mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
            writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
            renameSync(tmp, this.path);
        }
        catch {
            try {
                rmSync(tmp, { force: true });
            }
            catch {
                // Best-effort temp cleanup.
            }
            this.warnOnce('Could not write ACP session resume store; continuing without durable resume.');
        }
    }
    get(dshSessionId) {
        return this.load()[dshSessionId];
    }
    set(dshSessionId, entry) {
        if (!isStoredSession(entry))
            return;
        const sessions = this.load();
        sessions[dshSessionId] = entry;
        this.save(sessions);
    }
    delete(dshSessionId) {
        const sessions = this.load();
        if (!(dshSessionId in sessions))
            return;
        delete sessions[dshSessionId];
        this.save(sessions);
    }
}
