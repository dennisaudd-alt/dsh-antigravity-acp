# dsh-antigravity-acp

Independent DeepSeek Harness (DSH) plugin that uses Google's official
Antigravity ACP server as a model provider with **DSH-owned tools**.

> [!WARNING]
> **Google may suspend or ban your account.** If you use your Google AI
> subscription (including Pro or Ultra) to access Antigravity through an
> unauthorized third-party tool, Google may suspend or terminate your Antigravity
> or Gemini CLI access. For material or repeated violations, Google's general
> terms also allow it to delete your Google Account.
>
> Google's public documentation does not specifically confirm that this DSH
> integration is authorized for subscription use. Check the terms before
> installing or signing in. [Antigravity Terms of Service](https://antigravity.google/terms) ·
> [Google Terms of Service](https://policies.google.com/terms?hl=en)

The plugin downloads the official server, discovers models, selects Antigravity
for fresh chats and connects DSH's tools automatically. No manual binary
installation, configuration file or MCP setup is required. If sign-in is needed,
the server opens Google's browser login on your first message.

Version **0.3** adds a private MCP bridge. Antigravity requests a tool; DSH applies
its normal permissions, runs the tool and returns the real result. Files,
commands and installed extension tools use this same DSH execution path.

[Português](docs/README.pt-BR.md) · [Architecture](docs/architecture.md) ·
[Real verification](docs/agy-acp-probe.md) · [Research](docs/research.md)

## Install

Requires Node.js **>=22.19**. Supports DSH **0.2.0-rc.2**, **0.2.1-alpha.1**,
**0.2.1-rc.2**, **0.2.1-rc.3**, **0.2.1-rc.5**, **0.2.2-rc.1** and **0.2.2-rc.2**.
Version **0.3.6** adds DSH 0.2.2-rc.2. The package uses the host's matching services; no version exemption
is needed.
The thinking tier is selected by the exact model ID (for example, a `-low`
suffix). The host's separate reasoning-effort selector is accepted for
compatibility and does not override that model selection.
Tested with Google's
server **1.3.0** on Windows x64; fake-server CI covers Windows, Linux and macOS.
Automatic downloads support all three operating systems on x64 and arm64.

In DSH's plugin manager, install using this fork's repository URL (forked from
`dannndouglas/dsh-antigravity-acp`):

https://github.com/majordave/dsh-antigravity-acp

For a terminal installation:

```sh
dsh plugin --profile web add git+https://github.com/majordave/dsh-antigravity-acp.git
```

Open the profile and send a message. After installing or updating in DSH Desktop,
fully quit DSH and reopen it: an open host can retain the previous plugin module
even when the installed package already shows the new version. To update when
there is no update button, remove the plugin and install the same repository URL
again, then fully quit and reopen DSH. No configuration changes are needed.
The package bundle mounts the provider and default model. Explicit saved
profile/session selections retain DSH's normal precedence. You can choose any
announced model in the ordinary model picker.

The built dist is committed so Git installation needs no compiler. The package
uses the host's llm and subprocess services without editing DSH core or a global
installation. Development checkout:

```sh
npm ci
npm run check
npm pack
dsh plugin --profile web add /absolute/path/to/dsh-antigravity-acp-0.3.6.tgz
```

## How tools work

```text
DSH primary provider → ACP v1 / stdio → official agy_acp_server → Google
                               ↑
                private loopback MCP bridge
                               ↓
                DSH permissions and tool execution
```

Tool schemas are exported automatically to the bridge. A validated MCP request
becomes an ordinary DSH tool-call block, using its original name and arguments.
The MCP request stays pending while the DSH agent loop executes it. A subsequent
DSH generation returns the matching tool result and resumes the **same** ACP
prompt. Parallel calls, sequential tool rounds, failures and permission denials
are supported. A denied action stays denied; no bypass is attempted by the plugin.

ACP's native tool notifications are never re-executed in DSH. Bridge calls are
identified by the official server's MCP metadata. Only permission to reach this
bridge is allowed, once per request; actual tool execution still belongs to DSH.
Native Antigravity tools outside the bridge cause cancellation and an explicit
error. YOLO mode, client filesystem and client terminal capabilities stay off.
The official executable is an agent, so these protocol guardrails **are not an
OS sandbox** and cannot undo a native action performed before its notification.

DSH remains the history authority. Independent turns start from full DSH context.
Version 0.3.3 also lets requests without tools borrow a ready server process.
The first such request can claim the still-empty model-discovery session once,
avoiding redundant process startup and session creation. Later independent turns
receive fresh ACP sessions; tool turns always receive their own MCP bridge.
At most two completed processes stay ready for five minutes, then shut down.
Cancellation, errors and early stream termination discard the affected process.
This is automatic; no extra setup is required. Two real Flash Low samples per
version measured 18–21 seconds to first text in 0.3.2 versus 8.7–9.2 seconds in
the 0.3.3 candidate for the first request without tools after discovery. These
small samples are not a latency guarantee. Cold startup, fresh sessions, model
selection and Google's generation time can still take longer.
See the [timing record](docs/performance.md).

A tool turn that ends normally keeps its ACP session resting, so the next turn of
the same DSH session sends only the new messages: the agent keeps the full
history (no condensed resend) and the first call reads from Google's cache. It
continues only when the earlier history, model, system prompt and tools are
unchanged and the new messages are user input or context; otherwise the turn is
rebuilt from DSH history. Context-only user messages that DSH adds after a tool
result (skill catalog, Mem0 recall) reach the model inside that result. At most
`maxIdleConversations` sessions rest, for `conversationIdleMs`; each keeps a
server process (about 500 MB) alive. See [conversation reuse](docs/conversation-reuse.md).
Context/model/catalog changes discard stale exchanges. Tool turns use separate managed processes,
allowing concurrent chats and provider calls from subagent tools. Cancellation
remains active while DSH is running a tool or awaiting approval.

## Automatic server and login

The complete, unmodified server archive is fetched directly from dl.google.com,
using pinned 1.3.0 URLs from the [official ACP Registry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json).
All sibling runtime files are preserved. The cache is under
`$DSH_HOME/cache/antigravity-acp`, or `~/.cache/dsh-antigravity-acp` outside DSH.
Complete caches are reused; incomplete/corrupt downloads retry automatically.
Downloads require ordinary HTTPS verification, reject redirects and validate ZIP
paths/types/sizes. The Registry supplies no checksum; no vendor signature is
invented. Google binaries are not bundled or redistributed. No postinstall script.

OAuth uses only the official server's advertised oauth-personal method. The
plugin never reads, copies or stores account credentials. Model discovery does
not open a login browser in the background. Model/backend networking belongs to
the official executable; the plugin uses no private Google model endpoints.

## Optional settings

Defaults need no changes. An advanced profile patch targets the existing row:

```yaml
- id: llm-antigravity-acp
  config:
    toolPolicy: bridge
    timeoutMs: 600000
    toolTimeoutMs: 900000
```

| Option                | Default         | Meaning                                                                            |
| --------------------- | --------------- | ---------------------------------------------------------------------------------- |
| provider              | antigravity-acp | DSH provider route                                                                 |
| command               | empty           | Existing server discovery, then automatic download                                 |
| autoInstall           | true            | Provision Google's server when missing                                             |
| installTimeoutMs      | 180000          | Download/extraction deadline                                                       |
| args                  | []              | Extra argv; never interpreted as shell text                                        |
| auth                  | oauth-personal  | Official authentication method                                                     |
| defaultModel          | empty           | Exact announced ID; empty uses server default                                      |
| models                | []              | Additional IDs (selected via `session/set_model` when not in `configOptions`)      |
| toolPolicy            | bridge          | Automatic DSH MCP bridge; text-only omits tools; reject refuses tool schemas       |
| nativeSearch          | true            | Let agy's native Google web search run (see below); other native tools still abort |
| nativeImageGen        | true            | Let agy's native `generate_image` (Nano Banana) run when declared by the agent     |
| timeoutMs             | 600000          | Active model segment deadline, paused during tool execution                        |
| toolTimeoutMs         | 900000          | Deadline waiting for DSH tool results/approval                                     |
| maxActiveToolSessions | 16              | Bounded concurrent unfinished tool turns                                           |
| idleProcessTimeoutMs  | 300000          | Keep up to two completed server processes ready between turns                      |
| requestTimeoutMs      | 30000           | Protocol setup/config deadline                                                     |
| authTimeoutMs         | 600000          | Official browser authorization deadline                                            |
| cancelGraceMs         | 1500            | Bound for sending ACP cancel                                                       |
| disposeGraceMs        | 3000            | Managed process EOF grace                                                          |
| maxSessionsPerProcess | 100             | Recycle retained processes between ACP sessions                                    |
| maxIdleConversations  | 2               | Completed tool-turn sessions kept for the next turn; 0 disables reuse              |
| conversationIdleMs    | 900000          | How long a completed session waits for its next DSH turn                           |
| conversationsDir      | empty           | Server conversation stores read for usage; empty probes the default locations      |

Discovery order: command, AGY_ACP_BIN, PATH, known user directories, automatic
installation. Explicit overrides are authoritative; broken paths fail clearly.
Linux uses the Registry's uid launch flag. There is no account-selection UI.

Optional diagnostics: `dsh-antigravity-acp status`, `doctor`, `probe`, `login`,
`logout`. Status/doctor never initiate interactive login. Logout affects the
server's shared account state and is never run automatically. The standalone CLI
needs DSH's optional subprocess-local peer; plugin activation uses ctx.subprocess.

## Fork improvements (`majordave/dsh-antigravity-acp`)

In addition to upstream `0.3.6`, this fork adds:

- **`agy` CLI >= 1.5 and Claude models (Sonnet / Opus 5.5):**
  - Models listed in `config.models` that are not present in `configOptions` (such as effort-suffixed IDs like `claude-sonnet-5-5-low`) are selected via `session/set_model` instead of failing with `ACP_INVALID_MODEL`.
  - `DshMcpBridge.owns()` recognizes `agy` >= 1.5's `call_mcp_tool` payloads (`rawInput`/`args` with `ServerName: "dsh-bridge"` or `"dsh-bridge_<hex>"` for multi-session processes, and a registered `ToolName`) alongside `_meta.mcp`.
- **Context windows, usage & conversation reuse:**
  - Declares per-family context windows (`contextWindow` / `contextWindows`) so DSH can plan compaction and model switches.
  - Context windows follow what the server reports in `usage_update.size` (measured with agy 1.5.29): Gemini 1,048,576 and Claude 1,000,000 tokens.
  - DSH's reasoning-effort picker is forwarded to the server's `thought_level` option (low/medium/high/xhigh) for models whose ID has no tier suffix.
  - Reports per-call `cacheReadTokens` from the server's conversation store and falls back to ACP context occupancy.
  - Keeps completed tool-turn ACP conversations resting across DSH turns (`maxIdleConversations`, `conversationIdleMs`) and skips full prompt rebuilds on tool resume.
- **Prompt budgeting & DSH compatibility:**
  - Keeps prompts within Antigravity's 192 KB input limit, excerpts oversized messages, bounds post-compaction preambles, and restates the latest human request so appended context does not hijack the reply.
  - Ignores `maxTokens` from DSH compaction/bootstrap callers, omits synthetic `tool-call-delta` chunks so DSH `tok/s` stays accurate, and accepts DSH `0.2.2-rc.2`.

### Using `agy` CLI >= 1.5 for Claude Sonnet / Opus

The pinned `1.3.0` server archive does not advertise Claude models and rejects them with `-32602`. To use Claude through your installed `agy` CLI (`>= 1.5`) while keeping all tool execution inside `dsh-bridge`:

1. Create a tool-less Antigravity agent at `~/.gemini/config/agents/dsh-bridge.md` (do **not** set `excludeDefaultComponents: true`, as `agy` needs the default `<mcp_servers>` prompt block to expose `dsh-bridge` tool names):

```markdown
---
name: dsh-bridge
description: Agent with no native tools; only MCP tools supplied by the client are used.
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
---

You are a coding assistant. Use only `call_mcp_tool` on the `dsh-bridge` (or `dsh-bridge_*`) MCP server shown under `<mcp_servers>` to invoke DeepSeek Harness tools. Never call `list_resources`, `read_resource`, or `manage_task`. The tool parameter schemas are already provided in the conversation's system prompt.
```

2. Point `llm-antigravity-acp` in your profile's `cordis.patch.yml` at `agy` with `--agent dsh-bridge`. `agy` 1.5.29 already announces `claude-sonnet-5-5` and `claude-opus-5-5`, and the effort comes from DSH's picker, so no `models` list is needed. Only older `agy` builds that do not announce Claude need the effort-suffixed IDs declared (listing them next to announced ones duplicates every Claude model in the picker):

```yaml
- id: llm-antigravity-acp
  config:
    command: agy
    args:
      - acp
      - --stdio
      - --agent
      - dsh-bridge
    models:
      - claude-sonnet-5-5-low
      - claude-sonnet-5-5-medium
      - claude-sonnet-5-5-high
      - claude-opus-5-5-low
      - claude-opus-5-5-medium
      - claude-opus-5-5-high
```

### Google web search with `agy`

With the tool-less agent above the model can only call DSH tools. To also let it use Antigravity's native Google web search, add `search_web` to the agent's tools (keep the rest of the file as it is):

```markdown
tools: [search_web]
```

and add this to the prompt body: `For any web search or lookup of current information, call the native search_web tool directly. Do not use DSH's web_search for that.` Without an explicit preference, models often pick DSH's own `web_search` (a separate API with its own credentials and balance) over the native tool The plugin accepts that tool because `nativeSearch` is on by default: agy announces it as an ACP `tool_call` of kind `search`, it runs read-only without a permission prompt, and it never reaches DSH as a tool call, so DSH's approvals do not apply to it and only the model's final answer is recorded in DSH history. Queries go to Google through your Antigravity account. Every other native tool (including `read_url_content`) still aborts the turn with `ACP_NATIVE_TOOLS_UNSUPPORTED`; set `nativeSearch: false` to refuse the search tool too. Native tools that also announce kind `search` (for example a code search) would be accepted as well, so do not add them to this agent.

### Image generation (Nano Banana) with `agy`

To also allow Antigravity's native `generate_image` tool (powered by Nano Banana), include it in the agent's `tools` list:

```markdown
tools: [search_web, generate_image]
```

Because `nativeImageGen` is on by default, the plugin accepts ACP `tool_call` updates whose `name` is strictly `generate_image` (other `kind: "other"` native tools such as `invoke_subagent` still abort with `ACP_NATIVE_TOOLS_UNSUPPORTED`). `agy` saves generated images under `~/.gemini/antigravity-cli/brain/<session-id>/` without a permission prompt; the model can then copy or present the file in the DSH workspace with DSH tools. Set `nativeImageGen: false` to refuse `generate_image` as well.

## Remaining protocol limits

- Text and reasoning stream. Image input is supported when the official server
  advertises `promptCapabilities.image` (GPT-OSS models stay text-only): DSH
  attachments are read from the attachment service with the pi-ai request budgets
  (2048x2048 px, 1 MiB per image, 50 images / 20 MiB per request, oldest
  occurrences offloaded through `IMAGE_OFFLOAD_REQUIRED`) and sent as native ACP
  `image` blocks in `session/prompt`. When a tool result (such as `read_image`)
  or post-tool context introduces active images during a parked tool loop, the
  adapter rebuilds through `session/prompt` so Antigravity delivers pixels
  inline instead of offloading MCP tool-result resources to disk. Each image keeps its DSH handle text in
  the transcript; images whose message is condensed out of the prompt are not
  sent. Audio is not implemented, and non-image, non-text tool-result blocks are
  sent as JSON metadata.
- System instructions are serialized into ACP's user prompt. The official
  agent's own system instructions remain; ACP is not a raw model API.
- temperature and stop fail with UNSUPPORTED_OPTION. reasoningEffort and
  maxTokens (sent by DSH reasoning metadata and compaction) are accepted and
  ignored; choose an announced model variant for its reasoning tier.
- Usage and cache hits: ACP streams only usage_update (context occupancy) and the
  official server sends no per-turn usage, so cache hits never reach the wire.
  Right before finish the plugin reads the latest model call of the session from
  the server's own store (`conversationsDir`; empty probes
  `~/.gemini/antigravity-acp/conversations/<sessionId>.db` and, for `command: agy`,
  `~/.gemini/antigravity-cli/conversations/<sessionId>.db`, table
  `gen_metadata`) and reports uncached input, `cacheReadTokens`, output and
  reasoning, which feeds DSH's `/cost` cache hit rate. It reports the latest
  call only, so a turn where the agent made several calls undercounts totals.
  If the store is missing or unreadable, occupancy is reported as prompt-side
  usage (inputTokens, outputTokens 0) instead; output tokens are never invented.
  Text-only requests open a fresh ACP session each time, so they are always
  cold (0% hits); tool turns read from cache across tool rounds and, through
  conversation reuse, across DSH turns.
- No durable ACP resume. Restart/provider change reconstructs from saved DSH
  history. Partially streamed requests are never automatically replayed.
- Limits: 256 active tool definitions, 128 KiB per definition, 1 MiB MCP bodies,
  64 concurrent pending calls per turn. Unsupported schemas fail explicitly.

## Troubleshooting

| Code                           | Action                                                                     |
| ------------------------------ | -------------------------------------------------------------------------- |
| ACP_INSTALL_FAILED             | Check connectivity/free disk space and retry                               |
| ACP_AUTH_REQUIRED              | Complete the official browser authorization on first message               |
| ACP_INVALID_MODEL              | Choose an exact ID announced by doctor/model picker                        |
| ACP_MCP_UNSUPPORTED            | Use the supported official server with HTTP MCP capability                 |
| ACP_NATIVE_TOOLS_UNSUPPORTED   | Retry using only the DSH bridge tools; native agent activity was cancelled |
| ACP_TOOL_RESULTS_MISSING       | Retry from saved DSH history; a tool result was missing/duplicated         |
| ACP_TOOL_TIMEOUT               | Finish approval/execution within the deadline, or increase toolTimeoutMs   |
| ACP_TOOL_CATALOG_INVALID       | Correct the reported tool's JSON schema/name                               |
| ACP_SESSION_LIMIT              | Finish/cancel an existing turn or raise maxActiveToolSessions              |
| ACP_TIMEOUT / ACP_DISCONNECTED | Retry to reconnect; check server connectivity                              |
| ACP_TEARDOWN_FAILED            | Restart the profile; managed cleanup could not be verified                 |
| UNSUPPORTED_OPTION             | Remove unsupported sampling settings or project binary input               |

Remote errors and stderr are drained without logging account/auth data. Local
MCP bearer tokens are ephemeral, never logged and unrelated to OAuth credentials.

## Verification

```sh
npm run check
npm run format:check
npm audit --omit=dev
npm pack --dry-run
node scripts/smoke-real.mjs
node scripts/smoke-tools-real.mjs
```

Real smokes are opt-in and consume account quota; they never run in CI. Fake
servers cover transport, installer, streaming, lifecycle and tool continuations.
The [verification record](docs/agy-acp-probe.md) distinguishes real installed DSH
checks from protocol tests. MIT; [third-party notices](THIRD_PARTY_NOTICES.md).
Independent community plugin, not affiliated with Google or DeepSeek.
