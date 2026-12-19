import { NativeSearchTracker } from '../acp/native-search.js';
import { NativeImageGenTracker } from '../acp/native-image-gen.js';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { LlmError, } from '@deepseek-ai/dsh-llm';
import { AcpClient } from '../acp/client.js';
import { EventMapper, finishReason } from '../acp/events.js';
import { lastCallUsage } from '../acp/usage-store.js';
import { aborted, acpError, classify } from '../acp/errors.js';
import { modelInputModalities } from '../models.js';
import { assertServerAcceptsImages, preparePromptImages, preparedImage, } from '../images.js';
import { buildContinuationPromptBlocks, buildPromptBlocks, isHuman, messageText, sourceKind, validateMessages, validateOptions, } from '../prompt.js';
import { DshMcpBridge } from './bridge.js';
import { SessionResumeStore, hashEntry, hashHistory } from './resume-store.js';
function history(messages) {
    return messages.map((m) => JSON.stringify({
        role: m.role,
        content: m.content,
        ...(m.role === 'tool' ? { toolCallId: m.toolCallId, isError: m.isError ?? false } : {}),
    }));
}
/** A DSH tool-result block as MCP content; images travel natively beside their handle text. */
function toolContent(c, prepared) {
    const image = preparedImage(prepared, c);
    if (image)
        return [
            { type: 'text', text: image.marker },
            { type: 'image', data: image.data, mimeType: image.mimeType },
        ];
    return [
        {
            type: 'text',
            text: c.type === 'text' || c.type === 'reasoning' ? c.text : JSON.stringify(c),
        },
    ];
}
function signature(o) {
    return JSON.stringify({
        provider: o.provider,
        model: o.model,
        system: o.system ?? null,
        tools: o.tools ?? [],
    });
}
const unavailable = () => ({
    isError: true,
    content: [
        { type: 'text', text: 'The DSH tool round trip was cancelled. No result is available.' },
    ],
});
/** Active turns own separate ACP processes, avoiding subagent deadlocks.
 * A completed turn's ACP session can rest so the next turn of the same DSH
 * session continues it with only the new messages (see docs/conversation-reuse.md);
 * otherwise its process returns to the ready pool and the next turn rebuilds.
 */
export class ToolSessions {
    config;
    runtime;
    notify;
    imageHost;
    bindings = new Map();
    closing = new Set();
    idleClients = new Map();
    borrowedClients = new Set();
    counts = new WeakMap();
    disposed = false;
    restOrder = 0;
    resumeStore;
    processStarts = 0;
    authentications = 0;
    generations = 0;
    constructor(config, runtime, notify, imageHost) {
        this.config = config;
        this.runtime = runtime;
        this.notify = notify;
        this.imageHost = imageHost;
        this.resumeStore = new SessionResumeStore(config.sessionStorePath || undefined, notify);
    }
    get active() {
        return this.bindings.size;
    }
    get idle() {
        return this.idleClients.size;
    }
    get connected() {
        return [
            ...this.idleClients.keys(),
            ...this.borrowedClients,
            ...[...this.bindings.values()].map((b) => b.client),
        ].some((client) => client.connected);
    }
    account(client) {
        const previous = this.counts.get(client) ?? { starts: 0, auth: 0 };
        this.processStarts += client.processStarts - previous.starts;
        this.authentications += client.authentications - previous.auth;
        this.counts.set(client, { starts: client.processStarts, auth: client.authentications });
    }
    track(cleanup) {
        this.closing.add(cleanup);
        void cleanup.then(() => this.closing.delete(cleanup), () => this.closing.delete(cleanup));
        return cleanup;
    }
    borrowReadyClient() {
        for (const [client, timer] of this.idleClients) {
            this.idleClients.delete(client);
            clearTimeout(timer);
            if (client.connected) {
                this.borrowedClients.add(client);
                return client;
            }
            void this.track(client.dispose()).catch(() => { });
        }
        return undefined;
    }
    takeClient() {
        const client = this.borrowReadyClient() ?? new AcpClient(this.config, this.runtime, this.notify);
        this.borrowedClients.delete(client); // An active Binding takes ownership synchronously.
        return client;
    }
    async keepClient(client) {
        client.onUpdate = undefined;
        client.onPermission = undefined;
        if (this.disposed || !client.connected || this.idleClients.size >= 2) {
            await client.dispose();
            return;
        }
        const timer = setTimeout(() => {
            this.idleClients.delete(client);
            void this.track(client.dispose()).catch(() => { });
        }, this.config.idleProcessTimeoutMs);
        timer.unref();
        this.idleClients.set(client, timer);
    }
    async acceptReadyClient(client) {
        try {
            await this.track(this.keepClient(client));
        }
        finally {
            this.borrowedClients.delete(client);
            this.account(client);
        }
    }
    async discardReadyClient(client) {
        try {
            await this.track(client.dispose());
        }
        finally {
            this.borrowedClients.delete(client);
            this.account(client);
        }
    }
    find(o) {
        if (o.purpose)
            return undefined;
        if (o.sessionId)
            return this.bindings.get(o.sessionId);
        const ids = new Set(o.messages.flatMap((m) => (m.role === 'tool' ? [m.toolCallId] : [])));
        return [...this.bindings.values()].find((b) => [...b.pending.values()].some((p) => p.exposed && ids.has(p.call.id)));
    }
    /** True only for a turn parked on DSH tool calls; a resting conversation never reroutes. */
    has(o) {
        const b = this.find(o);
        return !!b && !b.resting;
    }
    deadline(b, ms, code) {
        clearTimeout(b.timer);
        b.timer = setTimeout(() => {
            this.fail(b, acpError(code === 'ACP_TOOL_TIMEOUT'
                ? 'DSH did not return the tool result before the bridge deadline. Retry from the saved DSH conversation.'
                : 'Official ACP generation timed out.', code));
            void this.close(b).catch(() => { });
        }, ms);
        b.timer.unref();
    }
    fail(b, error) {
        b.error ??= error;
        b.done = true;
        b.writer?.wake?.();
    }
    watch(b, signal) {
        if (!signal)
            return;
        const onAbort = () => {
            this.fail(b, aborted());
            void this.close(b).catch(() => { });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        b.listeners.push(() => signal.removeEventListener('abort', onAbort));
        if (signal.aborted)
            onAbort();
    }
    queueTool(b, call) {
        if (b.done || b.controller.signal.aborted)
            return Promise.resolve(unavailable());
        if (b.pending.size >= 64)
            return Promise.resolve({
                isError: true,
                content: [{ type: 'text', text: 'Too many concurrent DSH tool calls.' }],
            });
        clearTimeout(b.timer);
        this.deadline(b, this.config.toolTimeoutMs, 'ACP_TOOL_TIMEOUT');
        const result = new Promise((resolve) => b.pending.set(call.id, { call, resolve, exposed: false }));
        const w = b.writer;
        if (w && !w.batch)
            w.batch = setTimeout(() => {
                w.batch = undefined;
                w.toolReady = true;
                w.wake?.();
            }, 10);
        return result;
    }
    oldestResting() {
        let oldest;
        for (const b of this.bindings.values())
            if (b.resting && (!oldest || b.resting.order < oldest.resting.order))
                oldest = b;
        return oldest;
    }
    async create(o, resumeTarget) {
        // Resting conversations yield their slots before an active turn is refused.
        for (let oldest = this.oldestResting(); oldest && this.bindings.size >= this.config.maxActiveToolSessions; oldest = this.oldestResting())
            await this.close(oldest, true);
        if (this.bindings.size >= this.config.maxActiveToolSessions)
            throw acpError('Too many active ACP tool sessions. Finish or cancel an existing turn.', 'ACP_SESSION_LIMIT');
        const key = o.sessionId && !o.purpose ? o.sessionId : randomUUID();
        const client = this.takeClient();
        if (this.disposed || o.signal?.aborted) {
            await client.dispose();
            throw aborted();
        }
        const b = {
            key,
            client,
            bridge: undefined,
            controller: new AbortController(),
            history: history(o.messages),
            signature: signature(o),
            pending: new Map(),
            trustedAcpIds: new Set(),
            done: false,
            stop: '',
            listeners: [],
        };
        b.bridge = new DshMcpBridge(o.tools ?? [], (call) => this.queueTool(b, call));
        this.bindings.set(key, b);
        this.watch(b, o.signal);
        try {
            await client.start(b.controller.signal);
            if (!client.initializeResult?.agentCapabilities?.mcpCapabilities?.http)
                throw acpError('Official ACP server does not advertise HTTP MCP support.', 'ACP_MCP_UNSUPPORTED');
            const descriptor = await b.bridge.start();
            let session;
            let resumed = false;
            let usedCwd = '';
            if (resumeTarget) {
                if (client.canResumeSession) {
                    try {
                        session = await client.resumeSession(resumeTarget.acpSessionId, resumeTarget.cwd, b.controller.signal, true, [descriptor]);
                        resumed = true;
                        usedCwd =
                            resumeTarget.cwd && existsSync(resumeTarget.cwd)
                                ? resumeTarget.cwd
                                : (client.sessionCwd ?? '');
                    }
                    catch (error) {
                        if (b.controller.signal.aborted || o.signal?.aborted)
                            throw aborted();
                        if (error instanceof LlmError && error.code === 'ACP_AUTH_REQUIRED')
                            throw error;
                        if (o.sessionId)
                            this.resumeStore.delete(o.sessionId);
                    }
                }
                else if (o.sessionId) {
                    this.resumeStore.delete(o.sessionId);
                }
            }
            if (!session) {
                session = await client.newSession(b.controller.signal, true, [descriptor]);
                usedCwd = client.sessionCwd ?? '';
            }
            b.sessionId = session.sessionId;
            b.cwd = usedCwd;
            await client.selectModel(session, o.model, b.controller.signal, o.reasoningEffort);
            const search = new NativeSearchTracker();
            const imageGen = new NativeImageGenTracker();
            client.onUpdate = (event) => {
                if (event.sessionId !== b.sessionId || b.done)
                    return;
                const u = event.update;
                if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
                    if (this.config.nativeSearch && search.accepts(u))
                        return;
                    if (this.config.nativeImageGen && imageGen.accepts(u))
                        return;
                    if (b.bridge.owns(u))
                        b.trustedAcpIds.add(u.toolCallId);
                    else if (!b.trustedAcpIds.has(u.toolCallId))
                        this.fail(b, acpError('Antigravity attempted a native tool outside the DSH MCP bridge. The request was cancelled.', 'ACP_NATIVE_TOOLS_UNSUPPORTED'));
                    return; // Agent-owned ACP updates are never fabricated into DSH tool calls.
                }
                const w = b.writer;
                if (w) {
                    w.queue.push(...w.mapper.update(u));
                    w.wake?.();
                }
            };
            client.onPermission = (request) => {
                if (request.sessionId === b.sessionId && b.bridge.owns(request.toolCall)) {
                    const allow = request.options.find((option) => option.kind === 'allow_once');
                    if (allow)
                        return { outcome: { outcome: 'selected', optionId: allow.optionId } };
                }
                // A permission request has not run anything: deny it and let the turn go on.
                // The tool's later updates are ignored; a native tool_call that arrives
                // without a denied request still aborts the turn (fail-closed).
                if (request.sessionId === b.sessionId)
                    b.trustedAcpIds.add(request.toolCall.toolCallId);
                return { outcome: { outcome: 'cancelled' } };
            };
            return { binding: b, resumed };
        }
        catch (error) {
            await this.close(b);
            throw error;
        }
    }
    matches(b, o) {
        const current = history(o.messages);
        return (signature(o) === b.signature &&
            current.length >= b.history.length &&
            b.history.every((m, i) => m === current[i]) &&
            // Context-only user messages (skill catalog, Mem0 recall, time) ride along
            // with the tool results; only a human message starts a new turn.
            !o.messages.slice(b.history.length).some(isHuman));
    }
    /**
     * The DSH messages added since a resting conversation's last reply, when the
     * new request extends exactly what that ACP session already holds.
     */
    continuation(b, o) {
        if (!b.resting || signature(o) !== b.signature || !b.client.connected)
            return undefined;
        const current = history(o.messages);
        if (current.length < b.history.length + 2)
            return undefined;
        if (!b.history.every((m, i) => m === current[i]))
            return undefined;
        const [reply, ...added] = o.messages.slice(b.history.length);
        if (reply?.role !== 'assistant' || reply.content.some((c) => c.type === 'tool-call'))
            return undefined;
        const text = reply.content
            .map((c) => (c.type === 'text' ? c.text : ''))
            .join('')
            .trim();
        if (text !== b.resting.reply)
            return undefined;
        // DSH appends system/message updates (e.g. MCP tool docs) across restarts.
        if (added.some((m) => m.role !== 'user' && m.role !== 'system'))
            return undefined;
        return added;
    }
    persistedContinuation(o) {
        if (!this.config.durableResume || o.purpose || !o.sessionId)
            return undefined;
        const stored = this.resumeStore.get(o.sessionId);
        if (!stored)
            return undefined;
        const current = history(o.messages);
        const validPrefix = stored.signatureHash === hashEntry(signature(o)) &&
            current.length >= stored.historyHashes.length + 2 &&
            stored.historyHashes.every((h, i) => h === hashEntry(current[i]));
        if (!validPrefix) {
            this.resumeStore.delete(o.sessionId);
            return undefined;
        }
        const [reply, ...added] = o.messages.slice(stored.historyHashes.length);
        if (reply?.role !== 'assistant' || reply.content.some((c) => c.type === 'tool-call')) {
            this.resumeStore.delete(o.sessionId);
            return undefined;
        }
        const text = reply.content
            .map((c) => (c.type === 'text' ? c.text : ''))
            .join('')
            .trim();
        if (hashEntry(text) !== stored.replyHash) {
            this.resumeStore.delete(o.sessionId);
            return undefined;
        }
        if (added.some((m) => m.role !== 'user' && m.role !== 'system')) {
            this.resumeStore.delete(o.sessionId);
            return undefined;
        }
        return {
            target: { acpSessionId: stored.acpSessionId, cwd: stored.cwd },
            added,
        };
    }
    canPersist(b, o) {
        return (this.config.durableResume &&
            !this.disposed &&
            !o.purpose &&
            !!o.sessionId &&
            b.key === o.sessionId &&
            this.bindings.get(b.key) === b &&
            !b.pending.size &&
            !!b.sessionId &&
            b.client.connected &&
            b.client.canResumeSession);
    }
    persist(b, reply) {
        this.resumeStore.set(b.key, {
            acpSessionId: b.sessionId,
            cwd: b.cwd ?? b.client.sessionCwd ?? '',
            signatureHash: hashEntry(b.signature),
            historyHashes: hashHistory(b.history),
            replyHash: hashEntry(reply.trim()),
            updatedAt: Date.now(),
        });
    }
    /** Reopen a resting conversation for the next DSH turn. */
    wake(b, o) {
        clearTimeout(b.timer);
        b.resting = undefined;
        b.done = false;
        b.stop = '';
        b.error = undefined;
        b.history = history(o.messages);
        this.watch(b, o.signal);
    }
    /** Keep a completed turn's ACP session for the next turn of the same DSH session. */
    rest(b, reply) {
        clearTimeout(b.timer);
        // The finished request's abort signal must not tear down the resting session.
        b.listeners.splice(0).forEach((remove) => remove());
        b.resting = { reply: reply.trim(), order: this.restOrder++ };
        b.timer = setTimeout(() => void this.close(b, true).catch(() => { }), this.config.conversationIdleMs);
        b.timer.unref();
        let resting = [...this.bindings.values()].filter((x) => x.resting).length;
        for (let oldest = this.oldestResting(); oldest && resting > this.config.maxIdleConversations; oldest = this.oldestResting()) {
            void this.close(oldest, true).catch(() => { });
            resting--;
        }
    }
    canRest(b, o) {
        return (this.config.maxIdleConversations > 0 &&
            !this.disposed &&
            !o.purpose &&
            !!o.sessionId &&
            b.key === o.sessionId &&
            this.bindings.get(b.key) === b &&
            !b.pending.size &&
            b.client.connected);
    }
    resume(b, o, prepared) {
        // Prepared from exactly the messages added since the parked call (offloads projected).
        const tail = prepared.messages;
        const exposed = [...b.pending.values()].filter((p) => p.exposed);
        const results = exposed.map((p) => {
            const matching = tail.filter((m) => m.role === 'tool' && m.toolCallId === p.call.id);
            const hasCall = tail.some((m) => m.role === 'assistant' &&
                m.content.some((c) => c.type === 'tool-call' &&
                    c.id === p.call.id &&
                    c.name === p.call.name &&
                    c.arguments === p.call.arguments));
            if (matching.length !== 1 || !hasCall)
                throw acpError('A pending DSH tool call requires exactly one matching assistant call and tool result.', 'ACP_TOOL_RESULTS_MISSING');
            const message = matching[0];
            if (message.role !== 'tool')
                throw new Error('Unreachable');
            return {
                pending: p,
                result: {
                    isError: message.isError ?? false,
                    content: message.content.flatMap((c) => toolContent(c, prepared)),
                },
            };
        });
        if (!exposed.length)
            throw acpError('The ACP session has no exposed calls to resume.', 'ACP_SESSION_BUSY');
        // ACP has no channel for user messages mid-prompt: context DSH added after
        // the call reaches the model inside the last tool result instead.
        const context = tail.filter((m) => m.role === 'user' && !isHuman(m));
        const last = results.at(-1)?.result;
        if (last)
            for (const m of context) {
                last.content.push({
                    type: 'text',
                    text: `[DSH context added after this tool result (source: ${sourceKind(m) ?? 'unknown'})]\n${messageText(m, prepared)}`,
                });
                for (const c of m.content) {
                    const image = preparedImage(prepared, c);
                    if (image)
                        last.content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
                }
            }
        b.history = history(o.messages);
        for (const { pending, result } of results) {
            b.pending.delete(pending.call.id);
            pending.resolve(result);
        }
        if (!b.pending.size)
            this.deadline(b, this.config.timeoutMs, 'ACP_TIMEOUT');
    }
    async *stream(o) {
        if (this.disposed)
            throw acpError('ACP adapter disposed.', 'ACP_DISPOSED');
        if (o.signal?.aborted)
            throw aborted();
        let b = this.find(o), fresh = !b, parked = false, completed = false;
        if (b && (!b.sessionId || b.writer))
            throw acpError('This DSH session already has an active generation.', 'ACP_SESSION_BUSY');
        let prompt;
        let resumeTarget;
        let continuedPrompt;
        let prepared = {
            messages: o.messages,
            images: new Map(),
            hasActiveImages: false,
        };
        const acceptsImages = modelInputModalities(o.model).includes('image');
        const readImages = (messages) => preparePromptImages(messages, this.imageHost, o.model, acceptsImages, o.signal);
        const fullPrompt = async () => {
            prepared = await readImages(o.messages);
            return buildPromptBlocks({ ...o, messages: prepared.messages }, this.config, prepared);
        };
        try {
            validateOptions(o, this.config);
            if (b?.resting) {
                const added = this.continuation(b, o);
                let continued;
                if (added) {
                    prepared = await readImages(added);
                    continued = buildContinuationPromptBlocks(o, prepared.messages, this.config, prepared);
                }
                if (continued) {
                    this.wake(b, o);
                    prompt = continued;
                }
                else {
                    prompt = await fullPrompt();
                    await this.close(b, true); // Diverged, expired or too large: rebuild from DSH history.
                    b = undefined;
                }
                fresh = true;
            }
            else if (b && !this.matches(b, o)) {
                prompt = await fullPrompt();
                await this.close(b);
                b = undefined;
                fresh = true;
            }
            else if (!b) {
                const persisted = this.persistedContinuation(o);
                if (persisted) {
                    prepared = await readImages(persisted.added);
                    continuedPrompt = buildContinuationPromptBlocks(o, prepared.messages, this.config, prepared);
                    if (continuedPrompt) {
                        resumeTarget = persisted.target;
                    }
                    else {
                        if (o.sessionId)
                            this.resumeStore.delete(o.sessionId);
                        prompt = await fullPrompt();
                    }
                }
                else {
                    prompt = await fullPrompt();
                }
            }
            else {
                // Active parked tool loop matching b: resume() delivers only the new
                // tool results over MCP without rebuilding or resending the prompt.
                const tail = o.messages.slice(b.history.length);
                validateMessages(tail);
                prepared = await readImages(tail);
                if (prepared.hasActiveImages) {
                    // Antigravity CLI offloads MCP tool-result images to disk instead of
                    // passing pixels to the model; rebuild through ACP session/prompt so
                    // the new image blocks travel inline.
                    assertServerAcceptsImages(b.client.initializeResult, prepared);
                    prompt = await fullPrompt();
                    await this.close(b);
                    b = undefined;
                    fresh = true;
                }
            }
        }
        catch (error) {
            if (b)
                await this.close(b, !!b.resting);
            throw error;
        }
        if (!b) {
            const created = await this.create(o, resumeTarget);
            b = created.binding;
            if (created.resumed && continuedPrompt) {
                prompt = continuedPrompt;
            }
            else if (!prompt) {
                try {
                    prompt = await fullPrompt();
                }
                catch (error) {
                    await this.close(b);
                    throw error;
                }
            }
        }
        try {
            assertServerAcceptsImages(b.client.initializeResult, prepared);
        }
        catch (error) {
            await this.close(b);
            throw error;
        }
        const w = {
            mapper: new EventMapper(),
            queue: [],
            toolReady: [...b.pending.values()].some((p) => !p.exposed),
        };
        b.writer = w;
        try {
            if (fresh) {
                this.generations++;
                this.deadline(b, this.config.timeoutMs, 'ACP_TIMEOUT');
                // Per-segment generation and tool deadlines above own the budget while MCP is parked.
                void b.client.prompt(b.sessionId, prompt, b.controller.signal, 2147483647).then((result) => {
                    b.stop = result.stopReason;
                    b.done = true;
                    b.writer?.wake?.();
                }, (error) => this.fail(b, error));
            }
            else {
                this.watch(b, o.signal);
                this.resume(b, o, prepared);
            }
            while (true) {
                while (w.queue.length) {
                    if (o.signal?.aborted)
                        throw aborted();
                    yield w.queue.shift();
                }
                if (b.error)
                    throw b.error;
                if (w.toolReady) {
                    yield* w.mapper.end();
                    let index = w.mapper.blockCount;
                    for (const pending of b.pending.values()) {
                        if (pending.exposed)
                            continue;
                        pending.exposed = true;
                        const call = pending.call;
                        // MCP tool calls arrive complete after Antigravity finishes generating them.
                        // Omitting a synthetic tool-call-delta avoids stamping a ~1 ms decode window
                        // right before finish (which inflates DSH tok/s); DSH takes block-end as authoritative.
                        yield { type: 'block-start', index, blockType: 'tool-call' };
                        yield { type: 'block-end', index, block: call };
                        index++;
                    }
                    parked = true;
                    this.deadline(b, this.config.toolTimeoutMs, 'ACP_TOOL_TIMEOUT');
                    yield* w.mapper.usage(lastCallUsage(this.config.conversationsDir, b.sessionId));
                    yield { type: 'finish', reason: { kind: 'tool-calls' } };
                    return;
                }
                if (b.done)
                    break;
                await new Promise((resolve) => {
                    w.wake = resolve;
                });
            }
            if (!w.mapper.hasText && b.stop === 'end_turn')
                throw acpError('Official ACP server ended without assistant text.', 'EMPTY_RESPONSE');
            yield* w.mapper.end();
            yield* w.mapper.usage(lastCallUsage(this.config.conversationsDir, b.sessionId));
            completed = b.stop === 'end_turn';
            yield { type: 'finish', reason: finishReason(b.stop) };
        }
        catch (error) {
            throw o.signal?.aborted ? aborted() : classify(error);
        }
        finally {
            clearTimeout(w.batch);
            if (b.writer === w)
                b.writer = undefined;
            const clean = completed && !o.signal?.aborted && !b.error;
            if (!parked) {
                if (clean && this.canPersist(b, o))
                    this.persist(b, w.mapper.text);
                if (clean && this.canRest(b, o))
                    this.rest(b, w.mapper.text);
                else
                    await this.close(b, clean);
            }
        }
    }
    async close(b, reusable = false) {
        if (b.cleanup)
            return b.cleanup;
        if (this.bindings.get(b.key) === b)
            this.bindings.delete(b.key);
        clearTimeout(b.timer);
        clearTimeout(b.writer?.batch);
        b.listeners.splice(0).forEach((remove) => remove());
        b.controller.abort();
        b.writer?.wake?.();
        const cleanup = (async () => {
            try {
                if (!reusable)
                    await b.client.cancelAndReset(b.sessionId);
            }
            finally {
                for (const pending of b.pending.values())
                    pending.resolve(unavailable());
                b.pending.clear();
                let bridgeClosed = false;
                try {
                    await b.bridge.close();
                    bridgeClosed = true;
                }
                finally {
                    try {
                        if (reusable && bridgeClosed)
                            await this.keepClient(b.client);
                        else
                            await b.client.dispose();
                    }
                    finally {
                        this.account(b.client);
                    }
                }
            }
        })();
        b.cleanup = cleanup;
        return this.track(cleanup);
    }
    async dispose() {
        this.disposed = true;
        for (const timer of this.idleClients.values())
            clearTimeout(timer);
        const idle = [...new Set([...this.idleClients.keys(), ...this.borrowedClients])].map((client) => {
            return client.dispose();
        });
        this.idleClients.clear();
        this.borrowedClients.clear();
        await Promise.all([
            ...idle,
            ...this.closing,
            ...[...this.bindings.values()].map((b) => this.close(b)),
        ]);
    }
}
