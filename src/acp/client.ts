import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { aborted, acpError, classify } from './errors.js';
import {
  methods,
  type ClientConnection,
  type InitializeResponse,
  type NewSessionResponse,
  type SessionNotification,
  type PromptResponse,
  type McpServer,
  type ContentBlock,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess';
import type { Config } from '../config.js';
import { connectTransport } from './transport.js';
import { disposeProcess, resolveCommand, serverArgs } from './process.js';

import { modelOption, selectValues, thoughtLevelFor } from '../models.js';

/** One process per adapter, serialized by the adapter. No credentials or history are persisted here. */
export class AcpClient {
  private connection?: ClientConnection;
  private child?: SubprocessHandle;
  private cwd?: string;
  private stopping?: Promise<void>;
  private sessionCount = 0;
  private unusedSession?: NewSessionResponse;
  private disposed = false;
  initializeResult?: InitializeResponse;
  processStarts = 0;
  authentications = 0;
  onUpdate?: (event: SessionNotification) => void;
  onPermission?: (request: RequestPermissionRequest) => void | RequestPermissionResponse;
  constructor(
    readonly config: Config,
    readonly runtime: SubprocessRuntime,
    private notify: (message: string) => void = () => {},
  ) {}
  get connected(): boolean {
    return !!this.connection && !this.connection.signal.aborted;
  }
  get sessionCwd(): string | undefined {
    return this.cwd;
  }
  get canResumeSession(): boolean {
    return !!this.initializeResult?.agentCapabilities?.sessionCapabilities?.resume;
  }

  private async bounded<T>(
    operation: Promise<T>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const interruption = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            acpError(
              'Official ACP operation timed out. The process will be reset; retry to reconnect.',
              'ACP_TIMEOUT',
            ),
          ),
        timeoutMs,
      );
      onAbort = () => reject(aborted());
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    try {
      return await Promise.race([operation, interruption]);
    } catch (error) {
      throw classify(error);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.disposed) throw acpError('ACP client has been disposed.', 'ACP_DISPOSED');
    if (signal?.aborted) throw aborted();
    if (this.stopping) await this.stopping;
    if (this.connected) return;
    if (this.child) await this.reset();
    try {
      const command = await resolveCommand(this.config, this.runtime, signal, this.notify);
      const cwd = this.cwd ?? (await mkdtemp(join(tmpdir(), 'dsh-antigravity-acp-')));
      if (this.disposed || signal?.aborted) {
        if (!this.cwd) await rm(cwd, { recursive: true, force: true });
        throw aborted();
      }
      this.cwd = cwd;
      this.child = this.runtime.spawn({
        argv: [command, ...serverArgs(this.config, command)],
        cwd: this.cwd,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: this.config.disposeGraceMs,
        env: { PYTHONUNBUFFERED: '1' },
      });
      this.processStarts++;
      const child = this.child;
      if (!child.stdin || !child.stdout)
        throw acpError('ACP subprocess did not expose stdio pipes.', 'ACP_DISCONNECTED');
      // Drain without logging or retaining server diagnostics (may contain account/auth data).
      child.stderr?.resume();
      const connection = connectTransport(
        child.stdout,
        child.stdin,
        (event) => this.onUpdate?.(event),
        (request) => this.onPermission?.(request),
      );
      this.connection = connection;
      void child.done.then(
        () => connection.close(),
        () => connection.close(),
      );
      const init = await this.bounded(
        connection.agent.request(methods.agent.initialize, {
          protocolVersion: 1,
          clientInfo: { name: 'dsh-antigravity-acp', version: '0.3.6' },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        }),
        this.config.requestTimeoutMs,
        signal,
      );
      if (init.protocolVersion !== 1)
        throw acpError('The official server did not negotiate ACP v1.', 'ACP_VERSION_MISMATCH');
      this.initializeResult = init;
    } catch (error) {
      await this.reset();
      throw signal?.aborted ? aborted() : classify(error);
    }
  }

  async login(signal?: AbortSignal): Promise<void> {
    await this.start(signal);
    const method = this.initializeResult?.authMethods?.find((m) => m.id === this.config.auth);
    if (!method || ('type' in method && method.type === 'terminal'))
      throw acpError(
        'This server does not advertise protocol-driven oauth-personal authentication.',
        'ACP_AUTH_UNSUPPORTED',
      );
    this.notify(
      'Authorize your Google account in the browser opened by the official Antigravity server. DSH will continue automatically.',
    );
    await this.bounded(
      this.connection!.agent.request(methods.agent.authenticate, { methodId: method.id }),
      this.config.authTimeoutMs,
      signal,
    );
    this.authentications++;
  }

  async newSession(
    signal?: AbortSignal,
    authenticate = true,
    mcpServers: McpServer[] = [],
  ): Promise<NewSessionResponse> {
    this.unusedSession = undefined;
    // ACP has no universal session disposal; periodically recycle between turns.
    if (this.sessionCount >= this.config.maxSessionsPerProcess) await this.reset();
    await this.start(signal);
    const create = () =>
      this.bounded(
        this.connection!.agent.request(methods.agent.session.new, {
          cwd: this.cwd!,
          mcpServers,
        }),
        this.config.requestTimeoutMs,
        signal,
      );
    let session: NewSessionResponse;
    try {
      session = await create();
    } catch (error) {
      if (!authenticate || !(error instanceof LlmError) || error.code !== 'ACP_AUTH_REQUIRED')
        throw error;
      await this.login(signal);
      session = await create();
    }
    this.sessionCount++;
    if (!mcpServers.length) this.unusedSession = session;
    return session;
  }

  async resumeSession(
    sessionId: string,
    cwd: string | undefined,
    signal?: AbortSignal,
    authenticate = true,
    mcpServers: McpServer[] = [],
  ): Promise<NewSessionResponse> {
    this.unusedSession = undefined;
    if (this.sessionCount >= this.config.maxSessionsPerProcess) await this.reset();
    await this.start(signal);
    if (!this.canResumeSession)
      throw acpError(
        'Official ACP server does not advertise session/resume support.',
        'ACP_RESUME_UNSUPPORTED',
      );
    const targetCwd = cwd && existsSync(cwd) ? cwd : this.cwd!;
    const resume = () =>
      this.bounded(
        this.connection!.agent.request(methods.agent.session.resume, {
          sessionId,
          cwd: targetCwd,
          mcpServers,
        }),
        this.config.requestTimeoutMs,
        signal,
      );
    let response;
    try {
      response = await resume();
    } catch (error) {
      if (!authenticate || !(error instanceof LlmError) || error.code !== 'ACP_AUTH_REQUIRED')
        throw error;
      await this.login(signal);
      response = await resume();
    }
    this.sessionCount++;
    return { ...response, sessionId };
  }

  /** Claim a still-empty discovery session once. Sessions with MCP or prior prompts are excluded. */
  takeUnusedSession(): NewSessionResponse | undefined {
    const session = this.connected ? this.unusedSession : undefined;
    this.unusedSession = undefined;
    return session;
  }

  async selectModel(
    session: NewSessionResponse,
    model: string,
    signal?: AbortSignal,
    effort?: string,
  ): Promise<void> {
    await this.chooseModel(session, model, signal);
    // DSH's effort picker drives the server's thought_level unless the model ID pins a tier.
    const level = thoughtLevelFor(
      model === 'server-default' ? this.config.defaultModel || model : model,
      effort,
      session,
    );
    const current = session.configOptions?.find((c) => c.id === level?.configId);
    if (!level || current?.currentValue === level.value) return;
    await this.bounded(
      this.connection!.agent.request(methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: level.configId,
        value: level.value,
      }),
      this.config.requestTimeoutMs,
      signal,
    );
  }

  private async chooseModel(
    session: NewSessionResponse,
    model: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const option = modelOption(session);
    const wanted =
      model === 'server-default' ? this.config.defaultModel : model || this.config.defaultModel;
    if (!wanted) return;
    const announced = !!option && selectValues(option).some((c) => c.value === wanted);
    if (!announced) {
      // The server accepts some IDs it no longer announces (e.g. Claude); allow only explicit config.models.
      if (!this.config.models.includes(wanted))
        throw acpError(
          'Selected model is not announced in the official ACP model selector. Run doctor and use an exact server model ID.',
          'ACP_INVALID_MODEL',
        );
      await this.bounded(
        this.connection!.agent.request('session/set_model', {
          sessionId: session.sessionId,
          modelId: wanted,
        }),
        this.config.requestTimeoutMs,
        signal,
      );
      return;
    }
    if (!option) return;
    if (option.currentValue === wanted) return;
    await this.bounded(
      this.connection!.agent.request(methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: option.id,
        value: wanted,
      }),
      this.config.requestTimeoutMs,
      signal,
    );
  }

  prompt(
    sessionId: string,
    prompt: string | ContentBlock[],
    signal?: AbortSignal,
    timeoutMs = this.config.timeoutMs,
  ): Promise<PromptResponse> {
    if (this.unusedSession?.sessionId === sessionId) this.unusedSession = undefined;
    return this.bounded(
      this.connection!.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt,
      }),
      timeoutMs,
      signal,
    );
  }

  async logout(signal?: AbortSignal): Promise<void> {
    await this.start(signal);
    if (!this.initializeResult?.agentCapabilities?.auth?.logout)
      throw acpError('The official server does not advertise logout.', 'ACP_METHOD_UNSUPPORTED');
    await this.bounded(
      this.connection!.agent.request('logout', {}),
      this.config.requestTimeoutMs,
      signal,
    );
    await this.reset();
  }

  async cancelAndReset(sessionId?: string): Promise<void> {
    if (this.stopping) return this.stopping;
    if (sessionId && this.connected) {
      // ACP cancel is a notification, not a JSON-RPC request.
      try {
        await this.bounded(
          this.connection!.agent.notify(methods.agent.session.cancel, { sessionId }),
          this.config.cancelGraceMs,
        );
      } catch {
        /* reset owns cleanup */
      }
    }
    await this.reset();
  }

  async reset(): Promise<void> {
    if (this.stopping) return this.stopping;
    const child = this.child,
      connection = this.connection;
    this.child = undefined;
    this.connection = undefined;
    this.initializeResult = undefined;
    this.unusedSession = undefined;
    this.sessionCount = 0;
    this.stopping = (async () => {
      connection?.close();
      if (child) await disposeProcess(child, this.config.disposeGraceMs);
    })();
    try {
      await this.stopping;
    } catch {
      throw acpError(
        'Official ACP subprocess cleanup failed. Restart this DSH profile before retrying.',
        'ACP_TEARDOWN_FAILED',
      );
    } finally {
      this.stopping = undefined;
    }
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.reset();
    if (this.cwd) {
      await rm(this.cwd, { recursive: true, force: true });
      this.cwd = undefined;
    }
  }
}
