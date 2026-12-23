import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeBridge, OpenCodeBridgeRpcServer } from '../../packages/opencode-bridge/src/index.js';
import { PolicyEngine } from '../../packages/policy/src/index.js';
import type { ChallengeId, LeaseId, SessionId, TaskId } from '../../packages/contracts/src/index.js';
import { COMPACTION_RETENTION_RULES, createCtfAgentController } from '../../apps/opencode-plugin/src/index.js';
import { backgroundResult, createPluginHarness, decodeArgs, denied, mockControl, schemaKeys, settle, type PluginHarness } from './helpers/v2-plugin-test-harness.js';
import { buildControlService } from './helpers/control-service-harness.js';

const sessionId = 'session-1' as SessionId;
const lease = 'lease-1' as LeaseId;
const scope = 'http://127.0.0.1:9999';

function bridgeWithWorkspaceTool() {
  const policy = new PolicyEngine();
  const bridge = new OpenCodeBridge(policy);
  bridge.expose('workspace.read', async context => ({ session: context.sessionID, args: context.args }));
  return bridge;
}

describe('OpenCode bridge', () => {
  it('exposes only allowlisted tools and rejects unbound sessions', async () => {
    const bridge = bridgeWithWorkspaceTool();
    expect(bridge.allowlistedTools()).toEqual(['workspace.read']);
    await expect(bridge.execute({ sessionID: 'unbound' as SessionId, tool: 'workspace.read', args: {} })).rejects.toThrow(/denied/);
  });

  it('uses ToolContext identity and ignores model self-reported identity', async () => {
    const bridge = bridgeWithWorkspaceTool();
    const policy = bridge['policy'];
    policy.register({ sessionId, challengeId: 'c' as ChallengeId, task: 't' as TaskId, lease, capabilities: new Set(['workspace.read']), scope, expiresAt: new Date(Date.now() + 60000).toISOString() });
    const result = await bridge.executeBound({ sessionID: sessionId, tool: 'workspace.read', args: { path: 'x', selfReportedSessionId: 'other' } }, lease, scope);
    expect(result).toMatchObject({ session: 'session-1' });
  });

  it('requires a separate host binding for another session rather than granting child authority', async () => {
    const bridge = bridgeWithWorkspaceTool();
    const policy = bridge['policy'];
    policy.register({ sessionId, challengeId: 'c' as ChallengeId, task: 't' as TaskId, lease, capabilities: new Set(['workspace.read']), scope, expiresAt: new Date(Date.now() + 60000).toISOString() });
    await expect(bridge.executeBound({ sessionID: 'unbound-child' as SessionId, tool: 'workspace.read', args: {} }, lease, scope)).rejects.toThrow(/unbound/);
  });

  it('rejects injected tools and returns design-safe failure for unavailable hooks', async () => {
    const bridge = bridgeWithWorkspaceTool();
    await expect(bridge.executeBound({ sessionID: sessionId, tool: 'channel.send', args: {} }, lease, scope)).rejects.toThrow();
  });
});

describe('OpenCode public adapter', () => {
  afterEach(() => vi.restoreAllMocks());
  it('uses authenticated loopback RPC while retaining OpenCode session identity', async () => {
    const bridge = bridgeWithWorkspaceTool();
    const policy = bridge['policy'];
    policy.register({ sessionId, challengeId: 'c' as ChallengeId, task: 't' as TaskId, lease,
      capabilities: new Set(['workspace.read']), scope, expiresAt: new Date(Date.now() + 60000).toISOString() });
    let requestHandler: ((request: never, response: never) => void) | undefined;
    const fakeServer = {
      once: () => fakeServer,
      off: () => fakeServer,
      listen: (_port: number, _host: string, callback: () => void) => { callback(); return fakeServer; },
      address: () => ({ port: 43210, address: '127.0.0.1', family: 'IPv4' }),
      close: (callback: (error?: Error) => void) => { callback(); return fakeServer; }
    };
    const rpc = new OpenCodeBridgeRpcServer(bridge, id => {
      if (id !== sessionId) throw new Error('unbound session');
      return { lease, scope };
    }, 'bridge-test-token-that-is-long-enough-123', ((handler: unknown) => {
      requestHandler = handler as typeof requestHandler;
      return fakeServer as never;
    }) as never);
    const server = await rpc.start();
    try {
      const invoke = async (auth: string, body: Record<string, unknown>) => {
        let status = 0;
        let output = '';
        const request = {
          method: 'POST', url: '/tool', headers: { authorization: auth },
          async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); }
        };
        const response = {
          writeHead(code: number) { status = code; return response; },
          end(value?: string) { output = value ?? ''; return response; }
        };
        requestHandler!(request as never, response as never);
        await new Promise(resolve => setTimeout(resolve, 0));
        return { status, output };
      };
      expect(server.url).toBe('http://127.0.0.1:43210/tool');
      expect((await invoke('', { sessionID: sessionId, tool: 'workspace.read', args: {} })).status).toBe(401);
      expect((await invoke('Bearer bridge-test-token-that-is-long-enough-123', {
        sessionID: 'session-unbound', tool: 'workspace.read', args: {}
      })).status).toBe(403);
      const allowed = await invoke('Bearer bridge-test-token-that-is-long-enough-123', {
        sessionID: sessionId, tool: 'workspace.read', args: { path: 'x', selfReportedSessionId: 'forged' }
      });
      expect(allowed.status).toBe(200);
      expect(JSON.parse(allowed.output)).toEqual({ result: {
        session: 'session-1', args: { path: 'x', selfReportedSessionId: 'forged' }
      } });
    } finally {
      await server.close();
    }
  });

  it('forwards the OpenCode ToolContext session ID over RPC without adding identity arguments', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ result: { accepted: true } }), { status: 200 }));
    const controller = createCtfAgentController({ controlUrl: 'http://127.0.0.1:43210/control',
      controlToken: 'bridge-test-token-that-is-long-enough-123', tools: ['workspace.read'] });
    const args = { path: 'x' };
    await controller.onToolBefore({ sessionID: 'session-1', messageID: 'message-1', tool: 'ctf_workspace_read', id: 'call-from-hook', input: args });
    await controller.tools.find(t => t.id === 'ctf_workspace_read')!.execute(args, { sessionID: 'session-1', messageID: 'message-1', id: 'call-from-hook', signal: new AbortController().signal });
    expect(fetchMock).toHaveBeenCalledWith(new URL('http://127.0.0.1:43210/control'), expect.objectContaining({
      headers: expect.objectContaining({ authorization: 'Bearer bridge-test-token-that-is-long-enough-123' }),
      body: JSON.stringify({ sessionID: 'session-1', operation: 'tool.execute', input: { tool: 'workspace.read', args: { path: 'x' }, callID: 'call-from-hook', messageID: 'message-1' } })
    }));
  });

  it('exposes every recon trace selector the host store accepts', async () => {
    expect(schemaKeys('recon.read')).toEqual(['after_id', 'cursor', 'end_sequence', 'ids', 'kind', 'limit', 'start_sequence', 'step_id']);
  });

  it('writes only the host-approved subagent description into native args (prompt stays as written, never a background flag)', async () => {
    const h = createPluginHarness();
    for (const tool of ['subagent', 'task']) {
      const control = mockControl(() => ({ taskBackground: false, taskDescription: 'trusted ref', prompt: 'old instruction' }));
      try {
        const args = { sessionID: 'child', prompt: 'current instruction', description: 'current task', agent: 'domain-solver' };
        await h.toolBefore({ sessionID: 'root', tool, callID: 'resume', input: args });
        expect(args).toEqual({ sessionID: 'child', prompt: 'current instruction', description: 'trusted ref', agent: 'domain-solver' });
        expect(control.calls).toEqual([{ sessionID: 'root', operation: 'tool.before', input: { tool, callID: 'resume', args: { ...args, description: 'current task' } } }]);
      } finally { control.restore(); }
    }
  });

  it('advertises exact workspace virtual-root semantics in managed tool descriptions', async () => {
    const h = createPluginHarness({ tools: ['workspace.list', 'workspace.read', 'workspace.search', 'workspace.write'] });
    expect(h.description('workspace.list')).toContain('Omit path to list exactly materials/, work/, published/');
    expect(h.description('workspace.read')).toContain('materials/statement.md');
    expect(h.description('workspace.read')).toContain('not materials/<challenge-id>/...');
    expect(h.description('workspace.write')).toContain('only under work/');
    expect(h.description('workspace.search')).toContain('Omit path to search all roots');
  });

  it('advertises the job cwd and $CTF_MATERIALS/$CTF_PUBLISHED contract in job.run', async () => {
    const description = createPluginHarness({ tools: ['job.run'] }).description('job.run');
    expect(description).toContain('Job cwd is work/');
    expect(description).toContain('$CTF_MATERIALS');
    expect(description).toContain('$CTF_PUBLISHED');
    expect(description).toContain('$CTF_WORK');
    expect(description).toContain('read-only');
  });

  it('advertises bounded progress reads and structured Critic notes', async () => {
    const h = createPluginHarness({ tools: ['progress.read', 'progress.note'] });
    expect(h.description('progress.read')).toContain('sanitized');
    expect(h.description('progress.note')).toContain('Recovery Critic');
    expect(h.description('progress.note')).toContain('Coordinator');
  });

  it('accepts harness_contract in the registered progress note schema', async () => {
    const h = createPluginHarness({ tools: ['progress.note'] });
    const args = {
      stage: 'recovery', route: 'stop_and_report', summary: 'Synthetic job reached its network boundary',
      capabilityGap: { kind: 'harness_contract', detail: 'Synthetic job has no network access' }
    };
    expect(decodeArgs('progress.note', args)).toEqual(args);
    expect(h.description('progress.note')).toContain('harness_contract');
  });

  it('rejects a plugin configuration that is not an authenticated loopback control service', async () => {
    expect(() => createCtfAgentController({ controlUrl: 'http://127.0.0.1:1/control', controlToken: 'a'.repeat(31), tools: [] })).toThrow(/invalid/);
    expect(() => createCtfAgentController({ controlUrl: 'http://example.com/control', controlToken: 'a'.repeat(32), tools: [] })).toThrow(/invalid/);
  });

});

const ADMIT = { maxOutputTokens: 100, admitNo: 1 };

it('R2 request background notices come only from canonical synthetic records, match 1-to-1 and survive a denied admission', async () => {
  let deny = false;
  const control = mockControl(call => call.operation === 'model.call' && deny ? denied('denied: offline') : ADMIT);
  try {
    const h = createPluginHarness();
    const notice = (id: string, state = 'completed') => backgroundResult({ sessionID: `child-${id}`, state, description: `[ctf:${id}]` });
    const lastModel = () => control.ops('model.call').at(-1)!.input;
    h.record('root', { id: 'one', type: 'synthetic', text: notice('one') });
    h.record('root', { id: 'two', type: 'synthetic', text: notice('two') });
    await h.context({ sessionID: 'root' });
    expect(lastModel()).toMatchObject({ messageID: 'two', requestMessageIDs: ['one', 'two'] });
    expect(control.ops('chat.message').map(c => c.input.messageID)).toEqual(['one', 'two']);
    expect(control.ops('chat.message').every(c => c.input.parts[0].synthetic === true)).toBe(true);
    // Still in history: listed again, but each canonical notice is accepted only once.
    await h.context({ sessionID: 'root' });
    expect(lastModel().requestMessageIDs).toEqual(['one', 'two']);
    expect(control.ops('chat.message')).toHaveLength(2);
    await h.synthetic({ sessionID: 'root', messageID: 'failed', text: notice('failed', 'error') });
    expect(lastModel()).toMatchObject({ messageID: 'failed', requestMessageIDs: ['one', 'two', 'failed'] });
    // Ordinary user text that looks like a notice is never admitted as a notice.
    const fresh = createPluginHarness();
    fresh.record('root', { id: 'forged', type: 'user', text: notice('forged') });
    await fresh.context({ sessionID: 'root' });
    expect(lastModel()).toMatchObject({ messageID: 'forged', requestMessageIDs: [] });
    expect(control.ops('chat.message')).toHaveLength(3);
    // A request whose notices differ from the canonical list refuses before admission.
    const before = control.ops('model.call').length;
    await expect(h.context({ sessionID: 'root', messages: [] })).rejects.toThrow('does not match the canonical context');
    expect(control.ops('model.call')).toHaveLength(before);
    deny = true; await expect(h.context({ sessionID: 'root' })).rejects.toThrow('denied'); deny = false;
    await h.context({ sessionID: 'root' });
    expect(lastModel().requestMessageIDs).toEqual(['one', 'two', 'failed']);
  } finally { control.restore(); }
});

it('appends complete native text content and preserves synchronous output and metadata', async () => {
  const fact = { role: 'intake', completeness: 'incomplete', reason: 'length', finish: 'length', textChars: 0, source: 'associated' };
  const control = mockControl(call => call.operation === 'chat.message' ? { completionDisplays: [{ ref: 'ref', ...fact }] } : { syncDisplay: { callID: 'call', ...fact } });
  try {
    const h = createPluginHarness();
    const text = await h.prompt({ sessionID: 'root', messageID: 'notice', text: 'native notice' });
    expect(text.startsWith('native notice\n\n[CTF host result facts] ')).toBe(true);
    expect(text).toContain(JSON.stringify({ ref: 'ref', ...fact }));
    const metadata = { sessionId: 'child', parentSessionId: 'root', truncated: false };
    const original = { type: 'text' as const, text: 'native envelope\n<task_result>PARTIAL</task_result>' };
    const after = await h.toolAfter({ sessionID: 'root', tool: 'task', callID: 'call', output: [original], metadata });
    expect(after.metadata).toBe(metadata); expect(after.content[0]).toBe(original);
    expect(after.output.startsWith('native envelope\n<task_result>PARTIAL</task_result>\n')).toBe(true);
    expect(after.output).toContain('[CTF host synchronous result facts]');
    expect(control.ops('tool.after')[0]!.input).toEqual({ tool: 'task', callID: 'call', metadata: { sessionID: 'child', parentSessionId: 'root', truncated: false }, output: original.text });
  } finally { control.restore(); }
});

it('forwards complete native tool errors and outputs while excluding managed result bodies', async () => {
  const control = mockControl();
  const h = createPluginHarness();
  let n = 0;
  const call = async (tool: string, terminal: 'session.tool.success' | 'session.tool.failed' | 'session.tool.called', data: Record<string, unknown> = {}) => {
    const id = `call-${n++}`;
    await h.event('session.tool.input.started', { sessionID: 'root', assistantMessageID: 'message', id, name: tool });
    if (terminal !== 'session.tool.called') await h.event('session.tool.called', { sessionID: 'root', assistantMessageID: 'message', id });
    await h.event(terminal, { sessionID: 'root', assistantMessageID: 'message', id, ...data });
    await settle();
    return id;
  };
  const processed = () => control.ops('process.event').at(-1)!.input.part;
  try {
    const output = 'completed-' + 'o'.repeat(13_000), error = 'failed-' + 'e'.repeat(13_000);
    await call('workspace.read', 'session.tool.success', { content: [{ type: 'text', text: output }] });
    expect(processed().state).toEqual({ status: 'completed', output });
    await call('workspace.read', 'session.tool.failed', { error: { message: error } });
    expect(processed().state).toEqual({ status: 'error', error });
    await call('ctf_workspace_read', 'session.tool.success', { content: [{ type: 'text', text: output }] });
    expect(processed().state).not.toHaveProperty('output');
    await call('bash', 'session.tool.called', { input: { command: 'echo synthetic' }, metadata: { secret: 'x' } });
    expect(processed().state).toEqual({ status: 'running', input: { command: 'echo synthetic' } });
    await call('bash', 'session.tool.called');
    expect(processed().state).not.toHaveProperty('input');
    const id = await call('subagent', 'session.tool.failed', { error: { message: error } });
    const tail = control.calls.filter(c => c.operation === 'process.event' || c.operation === 'task.event').slice(-2);
    expect(tail.map(c => c.operation)).toEqual(['process.event', 'task.event']);
    expect(tail[0]!.input.part).toMatchObject({ tool: 'subagent', callID: id, state: { status: 'error', error } });
    expect(tail[1]!.input).toEqual({ callID: id, state: 'error', error });
    // A terminal event without a known tool name is never guessed or forwarded.
    const before = control.ops('process.event').length;
    await h.event('session.tool.success', { sessionID: 'root', assistantMessageID: 'message', id: 'unknown', content: [{ type: 'text', text: output }] });
    await settle();
    expect(control.ops('process.event')).toHaveLength(before);
  } finally { control.restore(); h.dispose(); }
});

it('admission without a user or prepared snapshot still reaches authenticated control', async () => {
  const control = mockControl(() => ADMIT);
  try {
    const h = createPluginHarness();
    await h.context({ sessionID: 'root' });
    expect(control.calls[0]).toMatchObject({ operation: 'model.call', input: { requestMessageIDs: [], contextDeliveries: [] } });
    expect(control.calls[0]!.input).not.toHaveProperty('messageID');
  } finally { control.restore(); }
});

it.each(['completed', 'promotion', 'running', 'missing'] as const)('native %s task reply reaches real host classification without rewriting envelope or identity', async mode => {
  const { mkdtemp, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { ControlService } = await import('../../apps/launcher/src/control-service.js');
  const dir = await mkdtemp(join(tmpdir(), 'c-native-contract-'));
  const c = buildControlService({ client: { session: { get: async () => ({ data: { parentID: 'root', agent: 'intake' } }), messages: async ({ sessionID }: any) => ({ data: sessionID === 'root' ? [{ info: { id: 'parent', role: 'assistant' }, parts: [{ type: 'tool', tool: 'task', callID: 'call', state: { metadata: { sessionId: 'child' } } }] }] : [
    { info: { id: 'source', sessionID: 'child', role: 'user' } },
    { info: { id: 'step', sessionID: 'child', role: 'assistant', parentID: 'source', finish: 'tool-calls', time: { created: 1, completed: 9 } }, parts: [{ type: 'tool', tool: 'read', callID: 'read', state: { status: 'completed', input: {}, output: 'public', time: { start: 2, end: 8 } } }] },
    { info: { id: 'terminal', sessionID: 'child', role: 'assistant', parentID: 'source', finish: 'stop', time: { created: 10, completed: 11 } }, parts: [{ type: 'text', text: 'report' }] },
  ] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } } as never, budget: { maxModelCalls: 10, maxObservableTokens: 1000 }, expiresAt: Date.now() + 60000, workdir: dir, skillRoot: dir, challenges: [] });
  c.bindRoot('root');
  const control = mockControl(async call => c.handle(call.sessionID, call.operation, call.input));
  try {
    const h = createPluginHarness();
    await h.toolBefore({ sessionID: 'root', tool: 'task', callID: 'call', input: { subagent_type: 'intake', background: false } });
    await c.handle('child', 'chat.message', { agent: 'intake', messageID: 'source' });
    const metadata = { parentSessionId: 'root', sessionId: 'child', ...(mode === 'promotion' ? { background: true, jobId: 'child' } : {}) };
    const envelope = mode === 'missing' ? 'unrecognized native reply' : `<task id="child" state="${mode === 'completed' ? 'completed' : 'running'}">\n<task_result>native payload</task_result>\n</task>`;
    const after = await h.toolAfter({ sessionID: 'root', tool: 'task', callID: 'call', output: envelope, metadata });
    expect(after.metadata).toBe(metadata); expect(after.output.startsWith(envelope + '\n')).toBe(true);
    expect(after.output).toContain(`"completeness":"${mode === 'completed' ? 'complete' : 'unknown'}"`);
    const facts = c.audit.filter(a => a.op === 'sync.result').map(a => (a.detail as any).facts);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ userMessageID: 'source', assistantMessageID: mode === 'completed' ? 'terminal' : null, completeness: mode === 'completed' ? 'complete' : 'unknown' });
  } finally { control.restore(); await c.stopAll('cleanup'); await rm(dir, { recursive: true, force: true }); }
});

describe('Recon append-only context wiring (design §4)', () => {
  // Scripted control service: per-session projection versions, optional failure, delivery log.
  function harness() {
    const versions = new Map<string, number>([['A', 1], ['B', 1]]), failing = new Set<string>(), supplements = new Set<string>();
    const control = mockControl(b => {
      if (b.operation === 'context.prepare') {
        if (failing.has(b.sessionID)) return denied('denied: context projection unavailable');
        const version = `${b.sessionID}-v${versions.get(b.sessionID)}`;
        if (b.input.visibleVersion === version && supplements.has(b.sessionID)) return { version, supplement: true, text: `[CTF investigation context]\n${JSON.stringify({ session: b.sessionID, version, mode: 'delta', skill_references: { files: [] } })}` };
        if (b.input.visibleVersion === version) return { version, unchanged: true };
        return { version, text: `[CTF investigation context]\n${JSON.stringify({ session: b.sessionID, version, mode: b.input.visibleVersion ? 'delta' : 'full' })}` };
      }
      if (b.operation === 'model.call') return failing.has('model:' + b.sessionID) ? denied('denied: context projection unavailable') : ADMIT;
      return {};
    });
    return { calls: control.calls, versions, failing, supplements, control };
  }
  const plugin = () => createPluginHarness({ tools: ['recon.note', 'recon.read'] });
  const message = (h: PluginHarness, sessionID: string, id: string) => h.prompt({ sessionID, agent: 'recon', messageID: id, text: 'dispatch' });
  const after = (h: PluginHarness, sessionID: string, callID: string) => h.toolAfter({ sessionID, tool: 'ctf_workspace_read', callID, output: 'native result', metadata: { m: 1 } });
  const params = (h: PluginHarness, sessionID: string, id: string) => h.context({ sessionID, agent: 'recon', messageID: id });
  const contextBlocks = (text: string) => text.split('\n\n').filter(block => block.startsWith('[CTF investigation context]'));

  it('the context hook never adds, removes or rewrites ordinary messages and does not prepare context', async () => {
    const { calls, control } = harness();
    try {
      const h = plugin();
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'task' }, { type: 'text', text: '[CTF investigation context]\n{"version":"old"}' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'c1' }] }, { role: 'user', content: [{ type: 'text', text: 'next' }] }];
      const items = [...messages], before = structuredClone(messages);
      const ev = await h.context({ sessionID: 'A', agent: 'recon', messages });
      expect(ev.messages).toBe(messages); expect(messages).toEqual(before); messages.forEach((m, i) => expect(m).toBe(items[i]));
      expect(calls.filter(c => c.operation === 'context.prepare')).toHaveLength(0);
    } finally { control.restore(); }
  });

  it('appends on prompt and tool execute.after only, deduplicating by sessionID + version', async () => {
    const { calls, versions, control } = harness();
    try {
      const h = plugin();
      const first = await message(h, 'A', 'u1');
      expect(first.startsWith('dispatch\n\n')).toBe(true);
      expect(contextBlocks(first)).toHaveLength(1);
      const same = await after(h, 'A', 'c1'); expect(same.output).toBe('native result'); expect(same.metadata).toEqual({ m: 1 });
      versions.set('A', 2);
      const changed = await after(h, 'A', 'c2');
      expect(changed.output.startsWith('native result\n[CTF investigation context]\n')).toBe(true); expect(changed.output).toContain('A-v2');
      expect(calls.filter(c => c.operation === 'context.prepare').map(c => [c.input.placement, c.input.visibleVersion, c.input.callID, c.input.messageID])).toEqual([['chat.message', undefined, undefined, 'u1'], ['tool.execute.after', 'A-v1', 'c1', undefined], ['tool.execute.after', 'A-v1', 'c2', undefined]]);
      const resumed = await message(h, 'A', 'u2'); expect(contextBlocks(resumed)).toHaveLength(0); expect(resumed).toBe('dispatch');
    } finally { control.restore(); }
  });

  it('appends a same-version supplement block (one-shot skill_references) but still drops plain same-version text', async () => {
    const { supplements, control } = harness();
    try {
      const h = plugin();
      await message(h, 'A', 'u1');
      const plain = await after(h, 'A', 'c1'); expect(plain.output).toBe('native result');
      supplements.add('A');
      const supplement = await after(h, 'A', 'c2');
      expect(supplement.output.startsWith('native result\n[CTF investigation context]\n')).toBe(true); expect(supplement.output).toContain('skill_references'); expect(supplement.output).toContain('A-v1');
    } finally { control.restore(); }
  });

  it('isolates visible versions per session', async () => {
    const { calls, control } = harness();
    try {
      const h = plugin();
      const [a, b] = await Promise.all([message(h, 'A', 'ua'), message(h, 'B', 'ub')]);
      expect(contextBlocks(a)[0]).toContain('"session":"A"'); expect(contextBlocks(b)[0]).toContain('"session":"B"');
      await after(h, 'B', 'cb');
      expect(calls.filter(c => c.operation === 'context.prepare' && c.sessionID === 'B').at(-1)!.input.visibleVersion).toBe('B-v1');
      await Promise.all([params(h, 'A', 'ua'), params(h, 'B', 'ub')]);
      const deliveries = Object.fromEntries(calls.filter(c => c.operation === 'model.call').map(c => [c.sessionID, c.input.contextDeliveries]));
      expect(deliveries).toEqual({ A: [{ version: 'A-v1', placement: 'chat.message', messageID: 'ua' }], B: [{ version: 'B-v1', placement: 'chat.message', messageID: 'ub' }] });
    } finally { control.restore(); }
  });

  it('re-presents full state after compaction and resumes after a cancelled request', async () => {
    const { calls, versions, failing, control } = harness();
    try {
      const h = plugin();
      await message(h, 'A', 'u1'); await params(h, 'A', 'u1');
      const compacting = await h.compaction({ sessionID: 'A', agent: 'recon' });
      // V20 §4.2: the host projection first, then the fixed retention rules (design change: one more system block than before).
      expect(compacting.system).toHaveLength(2); expect(compacting.system[0]!.text).toContain('"mode":"full"'); expect(compacting.system[1]!.text).toBe(COMPACTION_RETENTION_RULES);
      const prepared = calls.filter(c => c.operation === 'context.prepare').at(-1)!;
      expect(prepared).toMatchObject({ operation: 'context.prepare', input: { placement: 'compacting' } }); expect(prepared.input.visibleVersion).toBeUndefined();
      await h.event('session.compaction.ended', { sessionID: 'A' });
      const post = await message(h, 'A', 'u2'); expect(contextBlocks(post)).toHaveLength(1); expect(contextBlocks(post)[0]).toContain('"mode":"full"');
      // A cancelled/denied request keeps the appended delivery pending until a request actually goes out.
      failing.add('model:A'); await expect(params(h, 'A', 'u2')).rejects.toThrow('denied'); failing.delete('model:A');
      versions.set('A', 2); const resumed = await message(h, 'A', 'u3'); expect(contextBlocks(resumed)).toHaveLength(1);
      await params(h, 'A', 'u3');
      expect(calls.filter(c => c.operation === 'model.call').at(-1)!.input.contextDeliveries).toEqual([{ version: 'A-v1', placement: 'chat.message', messageID: 'u2' }, { version: 'A-v2', placement: 'chat.message', messageID: 'u3' }]);
      await params(h, 'A', 'u3'); expect(calls.filter(c => c.operation === 'model.call').at(-1)!.input.contextDeliveries).toEqual([]);
    } finally { control.restore(); }
  });

  it('fails closed: projection failure throws from the hook and is never silently skipped', async () => {
    const { failing, control } = harness();
    try {
      const h = plugin(); failing.add('A');
      await expect(message(h, 'A', 'u1')).rejects.toThrow('context projection');
      await expect(after(h, 'A', 'c1')).rejects.toThrow('context projection');
      await expect(h.compaction({ sessionID: 'A', agent: 'recon' })).rejects.toThrow('context projection');
    } finally { control.restore(); }
  });
});

it('renders decision facts as one numbers-only line after the completeness facts, without duplicating them in the JSON', async () => {
  const fact = { role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
  const decisionFacts = { remainingMs: 760000, turnMs: 785000, dispatches: { 'domain-solver': 4, 'recovery-critic': 1 }, packaged: false };
  const control = mockControl(call => call.operation === 'chat.message' ? { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] } : { syncDisplay: { callID: 'call', ...fact, decisionFacts } });
  try {
    const h = createPluginHarness();
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×4, recovery-critic×1, packaged=no';
    const text = (await h.prompt({ sessionID: 'root', messageID: 'notice', text: '' })).split('\n\n').at(-1)!;
    expect(text).toContain(JSON.stringify({ ref: 'ref', ...fact })); expect(text.endsWith('\n' + line)).toBe(true); expect(text).not.toContain('remainingMs');
    const after = await h.toolAfter({ sessionID: 'root', tool: 'task', callID: 'call', output: 'native', metadata: {} });
    expect(after.output).toContain(JSON.stringify({ callID: 'call', ...fact })); expect(after.output.endsWith('\n' + line)).toBe(true);
  } finally { control.restore(); }
});
