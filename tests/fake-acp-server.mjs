import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { genMetadataRecord, writeConversation } from './gen-metadata-fixture.mjs';
const bridges = new Map(),
  replies = new Map(),
  resumed = new Set();
let prompts = 0;
const configCalls = [];
const variant = process.argv[2] ?? 'normal';
// Optional conversation store, written like the official server's per-call usage.
const conversations = process.argv[3];
const recordCall = (sid, usage) => {
  if (conversations) writeConversation(conversations, sid, [genMetadataRecord(usage)]);
};
let sessions = 0,
  authCalls = 0,
  active = new Map(),
  cancelled = new Set();
const send = (x) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...x }) + '\n');
const update = (sessionId, update) =>
  send({ method: 'session/update', params: { sessionId, update } });
const configOptions = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'fake-model',
    options: [
      { value: 'fake-model', name: 'Fake Model' },
      { value: 'other-model', name: 'Other Model' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value })),
  },
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'yolo', name: 'YOLO' },
    ],
  },
];
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  if (!m.method) {
    replies.get(m.id)?.(m.result);
    replies.delete(m.id);
    return;
  }
  const { id, method, params: p } = m;
  const ok = (result) => send({ id, result });
  if (method === 'initialize') {
    if (variant === 'init-hang') return;
    return ok({
      protocolVersion: variant === 'v2' ? 2 : 1,
      agentCapabilities: {
        auth: { logout: {} },
        // ACP image prompts are opt-in; the official server opts in.
        ...(variant === 'no-image' ? {} : { promptCapabilities: { image: true } }),
        ...(variant.startsWith('bridge') ? { mcpCapabilities: { http: true } } : {}),
        ...(variant === 'bridge-chat-resume' ? { sessionCapabilities: { resume: {} } } : {}),
      },
      authMethods: [{ id: 'oauth-personal', name: 'Google' }],
      agentInfo: { name: 'fake-acp', version: 'test' },
    });
  }
  if (method === 'authenticate') {
    authCalls++;
    return ok({});
  }
  if (method === 'logout') return ok({});
  if (method === 'session/new') {
    if (variant === 'auth' && !authCalls)
      return send({ id, error: { code: -32000, message: 'Authentication required' } });
    const sid = 's' + ++sessions;
    bridges.set(sid, p.mcpServers);
    return ok({ sessionId: sid, configOptions });
  }
  if (method === 'session/resume') {
    if (variant !== 'bridge-chat-resume')
      return send({ id, error: { code: -32601, message: 'Method not found' } });
    if (String(p.sessionId).startsWith('missing-'))
      return send({ id, error: { code: -32603, message: 'Failed to read session' } });
    bridges.set(p.sessionId, p.mcpServers);
    resumed.add(p.sessionId);
    return ok({ sessionId: p.sessionId, configOptions });
  }
  if (method === 'session/set_config_option') {
    configCalls.push({ configId: p.configId, value: p.value });
    return ok({ configOptions });
  }
  if (method === 'session/cancel') {
    cancelled.add(p.sessionId);
    if (variant !== 'ignore-cancel') {
      const rid = active.get(p.sessionId);
      if (rid) send({ id: rid, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (method === 'session/prompt') {
    prompts++;
    if (variant === 'error')
      return send({ id, error: { code: -32602, message: 'secret test credential must not leak' } });
    if (variant === 'disconnect') return process.exit(7);
    active.set(p.sessionId, id);
    if (variant === 'hang') return;
    if (variant === 'ignore-cancel' && !p.prompt[0].text.includes('RECOVER')) {
      update(p.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'waiting' },
      });
      return;
    }
    const sid = p.sessionId;
    // Echo every native image block so tests can prove the bytes reached the server.
    const imageText = p.prompt
      .filter((block) => block.type === 'image')
      .map((block) => ' IMG=' + block.mimeType + ':' + block.data)
      .join('');
    if (variant === 'image-echo') {
      update(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'SEEN' + imageText },
      });
      ok({ stopReason: 'end_turn' });
      return;
    }
    // Echo every config option the client changed so tests can prove what reached the server.
    if (variant === 'config-echo') {
      update(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'CFG=' + JSON.stringify(configCalls) },
      });
      ok({ stopReason: 'end_turn' });
      return;
    }
    // A native tool asks permission before any tool_call update: the client denies it
    // and the model carries on, reporting how the denial reached the server.
    if (variant === 'bridge-native-permission') {
      const rid = 'permission-native';
      const permission = new Promise((resolve) => replies.set(rid, resolve));
      send({
        id: rid,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: {
            toolCallId: 'native-cmd',
            title: 'Run command',
            kind: 'execute',
            status: 'pending',
          },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
        },
      });
      const outcome = (await permission).outcome.outcome;
      update(sid, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'native-cmd',
        status: 'failed',
      });
      update(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'DENIED=' + outcome },
      });
      ok({ stopReason: 'end_turn' });
      return;
    }
    // agy's native web search: a kind "search" tool_call that runs without a permission prompt.
    if (variant === 'bridge-native-search') {
      const call = { toolCallId: 'search-1', title: '"node lts" on Web', kind: 'search' };
      update(sid, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
      update(sid, { sessionUpdate: 'tool_call_update', ...call, status: 'completed' });
      update(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'FOUND' },
      });
      ok({ stopReason: 'end_turn' });
      return;
    }
    // agy's native Nano Banana image generation: kind "other" with name "generate_image".
    if (variant === 'bridge-native-image-gen') {
      update(sid, {
        sessionUpdate: 'tool_call',
        toolCallId: 'img-1',
        name: 'generate_image',
        kind: 'other',
        title: 'Run generate_image',
        args: { Prompt: 'a black cat on a sidewalk' },
        rawInput: { Prompt: 'a black cat on a sidewalk' },
        status: 'in_progress',
      });
      update(sid, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'img-1',
        status: 'completed',
      });
      update(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'GENERATED' },
      });
      ok({ stopReason: 'end_turn' });
      return;
    }
    if (variant === 'bridge-native-other-tool') {
      update(sid, {
        sessionUpdate: 'tool_call',
        toolCallId: 'other-1',
        name: 'invoke_subagent',
        kind: 'other',
        title: 'Run invoke_subagent',
        status: 'in_progress',
      });
      return;
    }
    if (variant === 'bridge-native') {
      update(sid, {
        sessionUpdate: 'tool_call',
        toolCallId: 'native',
        title: 'Run native command',
        kind: 'execute',
        status: 'pending',
      });
      return;
    }
    if (
      (variant === 'bridge-chat' || variant === 'bridge-chat-resume') &&
      bridges.get(sid)?.length &&
      (!p.prompt[0].text.includes('CALL_TOOL') || p.prompt[0].text.includes('"role":"tool"'))
    ) {
      // Echo which ACP session answered and exactly what it was sent.
      const prefix =
        variant === 'bridge-chat-resume'
          ? 'SID=' +
            sid +
            ' RESUMED=' +
            (resumed.has(sid) ? '1' : '0') +
            ' BRIDGE=' +
            (bridges.get(sid)?.[0]?.url ?? '')
          : 'SID=' + sid;
      update(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: prefix + '\n' + p.prompt[0].text + imageText },
      });
      ok({ stopReason: 'end_turn' });
      return;
    }
    if (variant.startsWith('bridge') && bridges.get(sid)?.length) {
      const descriptor = bridges.get(sid)[0];
      const mcp = new Client({ name: 'fake-acp', version: '1' });
      await mcp.connect(
        new StreamableHTTPClientTransport(new URL(descriptor.url), {
          requestInit: {
            headers: Object.fromEntries(descriptor.headers.map((h) => [h.name, h.value])),
          },
        }),
      );
      const tools = (await mcp.listTools()).tools;
      const call = async (path) => {
        const acpId = 'native-' + path;
        const toolCall = {
          toolCallId: acpId,
          title: 'dsh-bridge_' + tools[0].name,
          status: 'pending',
          kind: 'other',
          _meta: { mcp: { server: 'dsh-bridge', tool: tools[0].name }, is_mcp_tool_call: true },
        };
        recordCall(sid, { input: 900, output: 30, reasoning: 20 });
        update(sid, { sessionUpdate: 'tool_call', ...toolCall });
        const rid = 'permission-' + path;
        const permission = new Promise((resolve) => replies.set(rid, resolve));
        send({
          id: rid,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall,
            options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
          },
        });
        if ((await permission).outcome.outcome !== 'selected')
          throw Error('Bridge permission denied');
        const result = await mcp.callTool({ name: tools[0].name, arguments: { path } });
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: acpId, status: 'completed' });
        return JSON.stringify(result);
      };
      try {
        let result;
        if (variant === 'bridge-parallel')
          result = (await Promise.all([call('first'), call('second')])).join('|');
        else if (variant === 'bridge-sequential')
          result = (await call('first')) + '|' + (await call('second'));
        else result = await call('x');
        recordCall(sid, { input: 60, output: 12, cacheRead: 930 });
        update(sid, { sessionUpdate: 'usage_update', used: 40, size: 200000 });
        update(sid, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'SID=' + sid + ' PROMPTS=' + prompts + ' RESULT=' + result,
          },
        });
        ok({ stopReason: 'end_turn' });
      } finally {
        await mcp.close();
      }
      return;
    }
    update('unrelated', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'WRONG' },
    });
    if (variant === 'tools') {
      update(sid, {
        sessionUpdate: 'tool_call',
        toolCallId: 'native-tool',
        title: 'Read file',
        kind: 'read',
        status: 'pending',
      });
      return;
    }
    if (variant === 'permission') {
      send({
        id: 'permission-1',
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: {
            toolCallId: 'native-tool',
            title: 'Run command',
            kind: 'execute',
            status: 'pending',
          },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      });
      return;
    }
    update(sid, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Thinking' },
    });
    // Split within a multibyte character and in the middle of the JSON frame.
    const bytes = Buffer.from(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Olá ' } },
        },
      }) + '\n',
    );
    const split = bytes.indexOf(Buffer.from('á')) + 1;
    process.stdout.write(bytes.subarray(0, split));
    await new Promise((r) => setTimeout(r, 15));
    process.stdout.write(bytes.subarray(split));
    await new Promise((r) => setTimeout(r, 80));
    if (cancelled.has(sid)) return ok({ stopReason: 'cancelled' });
    const prompt = p.prompt[0].text;
    update(sid, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: variant === 'echo' ? prompt : 'world' },
    });
    recordCall(sid, { input: 20, output: 5, cacheRead: 80 });
    update(sid, { sessionUpdate: 'usage_update', used: 25, size: 200000 });
    ok({ stopReason: variant === 'refusal' ? 'refusal' : 'end_turn' });
  }
});
process.stdin.on('end', () => process.exit(0));
