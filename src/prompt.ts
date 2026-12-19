import { acpError } from './acp/errors.js';
import type { AcpGenerateOptions as GenerateOptions } from './request.js';
import type { Config } from './config.js';
import type { ContentBlock as AcpContentBlock } from '@agentclientprotocol/sdk';
import { imagesInPrompt, preparedImage, type PreparedImages } from './images.js';
export function validateOptions(options: GenerateOptions, config: Config): void {
  // Host reasoning metadata and compaction/bootstrap callers pass reasoningEffort
  // and maxTokens. reasoningEffort is applied through the server's thought_level option
  // (AcpClient.selectModel), never in the prompt; ACP does not expose output token caps,
  // so maxTokens is intentionally not forwarded.
  // DSH's auto-review auxiliary request passes temperature: 0 with purpose 'auto-review';
  // omit it for that purpose so auto-review can run on ACP models.
  if (options.temperature !== undefined && options.purpose !== 'auto-review')
    throw acpError(
      'ACP does not expose temperature. Remove that request option; select an exact model ID for its reasoning tier.',
      'UNSUPPORTED_OPTION',
    );
  if (options.stop?.length)
    throw acpError('ACP does not expose stop sequences.', 'UNSUPPORTED_OPTION');
  if (
    config.toolPolicy === 'reject' &&
    (options.tools?.length || options.toolHistory?.tools.length)
  )
    throw acpError(
      'toolPolicy: reject refuses tool schemas. Use the default bridge policy to execute DSH tools.',
      'UNSUPPORTED_OPTION',
    );
}

export function validateMessages(messages: GenerateOptions['messages']): void {
  for (const m of messages) {
    for (const b of m.content) {
      // Images are delivered natively; files reach adapters only as DSH handle text.
      if (b.type === 'file')
        throw acpError(
          'Files must be projected to text by DSH before calling the adapter.',
          'UNSUPPORTED_OPTION',
        );
    }
  }
}

/** The ACP prompt: the text plus every prepared image still referenced by it. */
function toBlocks(prompt: string, prepared?: PreparedImages): AcpContentBlock[] {
  return [
    { type: 'text', text: prompt },
    ...imagesInPrompt(prompt, prepared).flatMap((image): AcpContentBlock[] => [
      { type: 'text', text: image.marker },
      { type: 'image', data: image.data, mimeType: image.mimeType },
    ]),
  ];
}

export function buildPromptBlocks(
  options: GenerateOptions,
  config: Config,
  prepared?: PreparedImages,
): AcpContentBlock[] {
  return toBlocks(buildPrompt(options, config, prepared), prepared);
}

export function buildContinuationPromptBlocks(
  options: GenerateOptions,
  added: GenerateOptions['messages'],
  config: Config,
  prepared?: PreparedImages,
): AcpContentBlock[] | undefined {
  const prompt = buildContinuationPrompt(options, added, config, prepared);
  return prompt === undefined ? undefined : toBlocks(prompt, prepared);
}

export function buildPrompt(
  options: GenerateOptions,
  config: Config,
  prepared?: PreparedImages,
): string {
  validateOptions(options, config);
  const messages = renderMessages(options.messages, prepared);
  const header = [
    'DeepSeek Harness owns this conversation. Produce only the next assistant response using the supplied conversation.',
    ...(config.toolPolicy === 'bridge' && options.tools?.length
      ? [
          'Use only tools supplied by the dsh-bridge MCP server. These are the real DeepSeek Harness tools, including file and terminal tools. Call them using their MCP names and schemas.',
          'Never use built-in Antigravity tools, slash commands, skills, file access, terminals, or network tools outside dsh-bridge. Do not use a native tool to find MCP tools; the MCP catalog is already supplied.',
          'Each MCP call is executed by DSH with its current permissions. A denied or failed tool result is authoritative; do not bypass it or repeat the action through another tool.',
        ]
      : [
          'This is a text-only backend. Do not invoke native tools, slash commands, skills, file access, terminals, network tools, or MCP.',
          'DSH tools are unavailable on this request. If an action needs tools, explain that limitation in your answer.',
        ]),
    'The JSON below is the DSH-controlled history, with roles, message sources and historical tool results. Long sessions are condensed to fit the input limit: old tool outputs may be shortened and the oldest middle messages omitted. Do not repeat the transcript.',
  ];
  const footer = latestHumanRequest(options.messages, prepared);
  const render = (history: Rendered[]) =>
    [
      ...header,
      // The MCP tool catalog is not repeated here: the server already receives
      // every dsh-bridge tool with its schema over MCP.
      JSON.stringify({ system: options.system ?? null, messages: history }),
      ...footer,
    ].join('\n\n');
  return fitToBudget(messages, options.messages, render, config.promptBudgetBytes);
}

/**
 * Prompt for a resting ACP session that already holds the earlier history:
 * only the DSH messages added since the agent's last reply. Returns undefined
 * when they do not fit the input budget, so the caller rebuilds instead.
 */
export function buildContinuationPrompt(
  options: GenerateOptions,
  added: GenerateOptions['messages'],
  config: Config,
  prepared?: PreparedImages,
): string | undefined {
  validateOptions(options, config);
  const tools = config.toolPolicy === 'bridge' && !!options.tools?.length;
  const footer = latestHumanRequest(added, prepared);
  const prompt = [
    'DeepSeek Harness continues this conversation. The JSON below holds only the DSH messages added since your last reply, with roles and message sources; everything before them is already in this conversation.',
    tools
      ? 'The same rules apply: use only tools supplied by the dsh-bridge MCP server, never built-in Antigravity tools.'
      : 'The same rules apply: this is a text-only backend without tools.',
    JSON.stringify({ messages: renderMessages(added, prepared) }),
    ...(footer.length
      ? footer
      : [
          'No new human request arrived: these are context updates from DSH (such as subagent results or reminders). Respond to them as the conversation requires.',
        ]),
  ].join('\n\n');
  return byteLength(prompt) <= config.promptBudgetBytes ? prompt : undefined;
}

function renderMessages(
  messages: GenerateOptions['messages'],
  prepared?: PreparedImages,
): Rendered[] {
  return messages.map((m) => ({
    role: m.role,
    ...(sourceKind(m) ? { source: sourceKind(m) } : {}),
    ...('toolCallId' in m ? { toolCallId: m.toolCallId, isError: m.isError ?? false } : {}),
    content: m.content.map((b) => {
      if (b.type === 'file')
        throw acpError(
          'Files must be projected to text by DSH before calling the adapter.',
          'UNSUPPORTED_OPTION',
        );
      if (b.type === 'image') {
        // The bytes travel as a native ACP image block; the transcript keeps its handle text.
        const image = preparedImage(prepared, b as never);
        if (!image)
          throw acpError('This image was not prepared for the request.', 'UNSUPPORTED_CONTENT');
        return { type: 'text', text: image.marker } as Block;
      }
      return b as Block; // Preserve historical text, reasoning, tool calls/results and developer updates.
    }),
  }));
}

type PromptMessage = GenerateOptions['messages'][number];
type Block = { type: string; text?: string; arguments?: string; [key: string]: unknown };
type Rendered = {
  role: string;
  source?: string;
  toolCallId?: string;
  isError?: boolean;
  content: Block[];
};

const OLD_TOOL_OUTPUT_BYTES = 4000;
const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');

function shortenText(value: string, maxBytes: number): string {
  if (byteLength(value) <= maxBytes) return value;
  let cut = value.slice(0, maxBytes);
  while (cut.length && byteLength(cut) > maxBytes) cut = cut.slice(0, -64);
  return `${cut}\n…[truncated ${byteLength(value) - byteLength(cut)} bytes to fit the Antigravity input limit]`;
}

// Shortens long tool outputs and long tool-call arguments in one message.
function shortenMessage(message: Rendered, maxBytes: number): Rendered {
  const isToolOutput = message.role === 'tool';
  return {
    ...message,
    content: message.content.map((block) => ({
      ...block,
      ...(isToolOutput && typeof block.text === 'string'
        ? { text: shortenText(block.text, maxBytes) }
        : {}),
      ...(typeof block.arguments === 'string'
        ? { arguments: shortenText(block.arguments, maxBytes) }
        : {}),
    })),
  };
}

// Last resort for oversized preamble messages: shortens every text block too.
function shortenAll(message: Rendered, maxBytes: number): Rendered {
  const shortened = shortenMessage(message, maxBytes);
  return {
    ...shortened,
    content: shortened.content.map((block) =>
      typeof block.text === 'string'
        ? { ...block, text: shortenText(block.text, maxBytes) }
        : block,
    ),
  };
}

export const isHuman = (m: PromptMessage) =>
  m.role === 'user' && (sourceKind(m) ?? 'user') === 'user';

const isPreamble = (m: PromptMessage) => m.role === 'system' || (m.role === 'user' && !isHuman(m));

// The official Antigravity server keeps only the first 192,000 bytes of a
// prompt and silently drops the rest, which hid the newest messages (and the
// human's latest request) from the model. Keep the session preamble (leading
// system prompt, compact-checkpoint, AGENTS.md, skill catalog) and everything
// from the latest human request onward; condense the middle, newest first.
function fitToBudget(
  messages: Rendered[],
  originals: GenerateOptions['messages'],
  render: (history: Rendered[]) => string,
  budget: number,
): string {
  let prompt = render(messages);
  if (byteLength(prompt) <= budget) return prompt;

  const latestHumanOffset = [...originals].reverse().findIndex(isHuman);
  const hasHuman = latestHumanOffset >= 0;
  const latestHuman = hasHuman ? originals.length - 1 - latestHumanOffset : -1;
  const tailStart = hasHuman ? latestHuman : Math.max(0, messages.length - 1);

  // Only leading system / non-human context messages belong to the preamble.
  // After DSH compaction, old assistant/tool messages can appear before the
  // first surviving human message and must be treated as droppable history.
  let preambleEnd = 0;
  while (preambleEnd < tailStart && isPreamble(originals[preambleEnd]!)) preambleEnd++;

  const preamble = messages.slice(0, preambleEnd);
  let middle = messages.slice(preambleEnd, tailStart);
  const tail = messages.slice(tailStart);

  // 1. Shorten old tool outputs and arguments.
  middle = middle.map((m) => shortenMessage(m, OLD_TOOL_OUTPUT_BYTES));
  const omissionNote = (count: number, scope = 'earlier messages'): Rendered => ({
    role: 'user',
    source: 'dsh-antigravity-acp',
    content: [
      {
        type: 'text',
        text: `[${count} ${scope} omitted to fit the Antigravity input limit]`,
      },
    ],
  });
  const assemble = (head: Rendered[], kept: Rendered[], end: Rendered[], omitted: number) => [
    ...head,
    ...(omitted ? [omissionNote(omitted)] : []),
    ...kept,
    ...end,
  ];

  // 2. Drop the oldest middle messages until the prompt fits.
  const sizes = middle.map((m) => byteLength(JSON.stringify(m)) + 1);
  let omitted = 0;
  let excess = byteLength(render(assemble(preamble, middle, tail, 0))) - budget;
  if (excess > 0) {
    const noteBytes = byteLength(JSON.stringify(omissionNote(middle.length))) + 1;
    excess += noteBytes;
    while (omitted < middle.length && excess > 0) excess -= sizes[omitted++]!;
  }
  let kept = middle.slice(omitted);
  prompt = render(assemble(preamble, kept, tail, omitted));
  while (byteLength(prompt) > budget && kept.length) {
    kept = kept.slice(1);
    omitted++;
    prompt = render(assemble(preamble, kept, tail, omitted));
  }
  if (byteLength(prompt) <= budget) return prompt;

  // 3. Still too large (middle is empty): condense the current turn and, only
  // when needed, shorten the preamble.
  let head = preamble;
  const turnHead = tail.slice(0, 1);
  let turnRest = tail.slice(1);
  let omittedTurn = 0;
  const assembleTurn = () =>
    assemble(
      head,
      kept,
      [
        ...turnHead,
        ...(omittedTurn ? [omissionNote(omittedTurn, 'earlier messages in this turn')] : []),
        ...turnRest,
      ],
      omitted,
    );

  // 3a. Shorten current-turn tool outputs/arguments down to OLD_TOOL_OUTPUT_BYTES
  // before touching the preamble or dropping current-turn messages.
  for (
    let limit = 16000;
    byteLength(prompt) > budget && limit >= OLD_TOOL_OUTPUT_BYTES && turnRest.length;
    limit = Math.floor(limit / 2)
  ) {
    turnRest = tail.slice(1).map((m) => shortenMessage(m, limit));
    prompt = render(assembleTurn());
  }

  // 3b. If the preamble itself is large (> budget / 3), shorten it before
  // dropping current-turn steps so a large catalog does not evict the turn.
  const preambleCap = Math.floor(budget / 3);
  for (
    let limit = 16000;
    byteLength(prompt) > budget && byteLength(JSON.stringify(head)) > preambleCap && limit >= 500;
    limit = Math.floor(limit / 2)
  ) {
    head = preamble.map((m) => shortenAll(m, limit));
    prompt = render(assembleTurn());
  }

  // 3c. If a long current turn still exceeds the budget, drop its oldest
  // intermediate steps while keeping the latest human request and newest steps.
  if (byteLength(prompt) > budget && turnRest.length > 1) {
    const turnSizes = turnRest.map((m) => byteLength(JSON.stringify(m)) + 1);
    let turnExcess = byteLength(prompt) - budget;
    turnExcess +=
      byteLength(JSON.stringify(omissionNote(turnRest.length, 'earlier messages in this turn'))) +
      1;
    while (omittedTurn < turnRest.length - 1 && turnExcess > 0) {
      turnExcess -= turnSizes[omittedTurn++]!;
    }
    turnRest = turnRest.slice(omittedTurn);
    prompt = render(assembleTurn());
    while (byteLength(prompt) > budget && turnRest.length > 1) {
      turnRest = turnRest.slice(1);
      omittedTurn++;
      prompt = render(assembleTurn());
    }
  }

  // 3d. Last resort: shorten remaining current-turn messages and preamble
  // progressively down to 500 bytes.
  const remainingTurnBase = turnRest;
  for (
    let limit = 16000;
    byteLength(prompt) > budget && limit >= 500;
    limit = Math.floor(limit / 2)
  ) {
    if (limit < OLD_TOOL_OUTPUT_BYTES) {
      turnRest = remainingTurnBase.map((m) => shortenAll(m, limit));
    }
    head = preamble.map((m) => shortenAll(m, limit));
    prompt = render(assembleTurn());
  }

  // 4. Never send an oversized prompt: the server would drop its end silently.
  const size = byteLength(prompt);
  if (size > budget)
    throw acpError(
      `This request is ${Math.ceil(size / 1000)} KB even after condensing the history, above the ${Math.floor(budget / 1000)} KB Antigravity input budget (the server ignores everything past 192 KB). Shorten the latest message or attach the content as a file the model can read with tools.`,
      'ACP_PROMPT_TOO_LARGE',
    );
  return prompt;
}

export function sourceKind(message: PromptMessage): string | undefined {
  const source = (message as { source?: { kind?: unknown } }).source;
  return typeof source?.kind === 'string' ? source.kind : undefined;
}

export function messageText(message: PromptMessage, prepared?: PreparedImages): string {
  return message.content
    .map((block) => {
      const image = preparedImage(prepared, block as never);
      if (image) return image.marker;
      return 'text' in block && typeof block.text === 'string' ? block.text : '';
    })
    .join('\n')
    .trim();
}

// DSH appends user-role context (Mem0 recall, time context, reminders) after the
// human's message, so "the final user message" is often not the request. Restate
// the latest request after the transcript: a human message (source kind "user")
// or a source-less request input (one-shot prompts such as titles or subagent
// tasks). User-role messages from other producers are context, not requests.
function latestHumanRequest(
  messages: GenerateOptions['messages'],
  prepared?: PreparedImages,
): string[] {
  const human = [...messages]
    .reverse()
    .find((m) => m.role === 'user' && (sourceKind(m) ?? 'user') === 'user');
  const text = human && messageText(human, prepared);
  if (!text) return [];
  // A long pasted message is already in the transcript; restating it in full
  // would double its size against the input limit, so only an excerpt repeats.
  const excerpt = byteLength(text) > RESTATE_FULL_BYTES;
  return [
    'Respond to the latest request from the human user, quoted below. Later user-role messages with other sources (such as mem0-recall or time-context) are background context, not requests. Earlier requests in the transcript were already answered; do not answer them again unless this message asks for it.',
    excerpt
      ? `Latest human request (excerpt; the full text is the last message with source "user" in the transcript):\n<<<\n${shortenText(text, RESTATE_EXCERPT_BYTES)}\n>>>`
      : `Latest human request:\n<<<\n${text}\n>>>`,
  ];
}

const RESTATE_FULL_BYTES = 8000;
const RESTATE_EXCERPT_BYTES = 4000;
