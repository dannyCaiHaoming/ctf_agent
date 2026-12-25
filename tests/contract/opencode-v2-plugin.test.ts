import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema } from 'effect';
import defaultPluginModule, {
  pluginId, pluginModule, strictStruct, type CompactionEvent, type ContextEvent
} from '../../apps/opencode-plugin/src/index.js';
import { completionText, syncText, type DecisionFacts } from '../../apps/opencode-plugin/src/display.js';
import {
  acceptsArgs, backgroundResult, contentText, createPluginHarness, decodeArgs, denied, mockControl, nestedShape, settle,
  type PluginHarness
} from './helpers/v2-plugin-test-harness.js';
import { deferred } from './helpers/async-utils.js';

// OpenCode v2 plugin (V17-P5a): V15 groups 6-10 and the plugin/tracker cases of group 13. Synthetic data only.
const ADMIT = { maxOutputTokens: 100, admitNo: 1 };
const MODEL = { providerID: 'p', id: 'm' };

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// -----------------------------------------------------------------------------------------------------------------
// 6. Tool binding
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 6: composite trusted-call binding', () => {
  it('isolates the same callID across sessions by the composite session/message/call key', async () => {
    const control = mockControl(call => call.operation === 'tool.execute' ? { echo: call.sessionID } : {});
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } });
      await h.toolBefore({ sessionID: 'B', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } });
      expect(h.controller.inspect.pendingCalls.size).toBe(2);
      const a = await h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', messageID: 'm1', callID: 'c1' });
      expect(a.output).toContain('"echo":"A"');
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', messageID: 'm1', callID: 'c1' })).rejects.toThrow('missing trusted call');
      const b = await h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'B', messageID: 'm1', callID: 'c1' });
      expect(b.output).toContain('"echo":"B"');
      // Different messageID is a different composite key.
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm2', input: { path: 'materials/a' } });
      expect(h.controller.inspect.pendingCalls.size).toBe(1);
    } finally { control.restore(); h.dispose(); }
  });

  it('refuses concurrent duplicate registration of one key', async () => {
    const gate = deferred();
    const control = mockControl(async call => { if (call.operation === 'tool.before') await gate.promise; return {}; });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      const first = h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } });
      await settle(1);
      await expect(h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } })).rejects.toThrow('denied: duplicate call');
      gate.resolve();
      await first;
      await expect(h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } })).rejects.toThrow('denied: duplicate call');
    } finally { control.restore(); h.dispose(); }
  });

  it('cleans pending calls on session deletion, execution failure/interruption and an epoch change during approval', async () => {
    const gate = deferred();
    let deferBefore = false;
    const control = mockControl(async call => { if (call.operation === 'tool.before' && deferBefore) await gate.promise; return {}; });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', input: { path: 'materials/a' } });
      await h.event('session.execution.interrupted', { sessionID: 'A', reason: 'user' });
      expect(h.controller.inspect.pendingCalls.has('A\0msg-1\0c1')).toBe(false);
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', callID: 'c1' })).rejects.toThrow('missing trusted call');
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c2', input: { path: 'materials/a' } });
      await h.event('session.execution.failed', { sessionID: 'A', error: { type: 'provider' } });
      expect(h.controller.inspect.pendingCalls.has('A\0msg-1\0c2')).toBe(false);
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c3', input: { path: 'materials/a' } });
      await h.event('session.deleted', { sessionID: 'A' });
      expect(h.controller.inspect.pendingCalls.size).toBe(0);
      deferBefore = true;
      const pending = h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c4', input: { path: 'materials/a' } });
      await settle(1);
      await h.event('session.deleted', { sessionID: 'A' });
      gate.resolve();
      await expect(pending).rejects.toThrow('denied: session stopped');
      expect(h.controller.inspect.pendingCalls.size).toBe(0);
    } finally { control.restore(); h.dispose(); }
  });

  it('consumes a trusted call synchronously once, verifies the decoded argument digest and rejects invalid arguments before RPC', async () => {
    const gate = deferred();
    const control = mockControl(async call => { if (call.operation === 'tool.execute') await gate.promise; return { ok: true }; });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      await expect(h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'bad', input: { path: 123 } })).rejects.toThrow('denied: argument');
      expect(control.calls).toHaveLength(0);
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', input: { path: 'materials/a', cursor: 'x' } });
      const first = h.executeTool('workspace.read', { cursor: 'x', path: 'materials/a' }, { sessionID: 'A', callID: 'c1' });
      const second = h.executeTool('workspace.read', { path: 'materials/a', cursor: 'x' }, { sessionID: 'A', callID: 'c1' });
      await expect(second).rejects.toThrow('missing trusted call');
      gate.resolve();
      await first;
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c2', input: { path: 'materials/a' } });
      await expect(h.executeTool('workspace.read', { path: 'materials/b' }, { sessionID: 'A', callID: 'c2' })).rejects.toThrow('missing trusted call');
      expect(control.ops('tool.execute')).toHaveLength(1);
    } finally { control.restore(); h.dispose(); }
  });

  it('forwards toolCtx.signal and toolCtx.id, validates rpcTimeoutMs and prunes expired calls', async () => {
    let capturedSignal: AbortSignal | undefined;
    const bodies: any[] = [];
    let approvalTimeout: unknown;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const result = body.operation === 'tool.before' ? (approvalTimeout !== undefined ? { rpcTimeoutMs: approvalTimeout } : {}) : { ok: true };
      return new Response(JSON.stringify({ result }), { status: 200 });
    });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      const controller = new AbortController();
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'ctx-call', messageID: 'm1', input: { path: 'materials/a' } });
      await h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', messageID: 'm1', callID: 'ctx-call', signal: controller.signal });
      const execBody = bodies.find(b => b.operation === 'tool.execute');
      expect(execBody).toMatchObject({ sessionID: 'A', input: { tool: 'workspace.read', callID: 'ctx-call', messageID: 'm1', args: { path: 'materials/a' } } });
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);
      controller.abort();
      expect(capturedSignal!.aborted).toBe(true);
      for (const bad of [0, -1, 1.5, 609001, '1000', null]) {
        approvalTimeout = bad;
        const before = bodies.length;
        await expect(h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: `t-${String(bad)}`, input: { path: 'materials/a' } })).rejects.toThrow(/denied: control reply/);
        expect(bodies.length).toBe(before + 1); // tool.before RPC happened, no pending call registered
      }
      approvalTimeout = undefined;
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'old', input: { path: 'materials/a' } });
      expect(h.controller.inspect.pendingCalls.has('A\0msg-1\0old')).toBe(true);
      now += 15 * 60_000 + 1;
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'new', input: { path: 'materials/a' } });
      expect(h.controller.inspect.pendingCalls.has('A\0msg-1\0old')).toBe(false);
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', callID: 'old' })).rejects.toThrow('missing trusted call');
    } finally { spy.mockRestore(); h.dispose(); }
  });

  it('times out a hung tool execution through the approved rpcTimeoutMs', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.operation === 'tool.before') return Promise.resolve(new Response(JSON.stringify({ result: { rpcTimeoutMs: 30 } }), { status: 200 }));
      return new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'slow', input: { path: 'materials/a' } });
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', callID: 'slow' })).rejects.toThrow('denied: control unavailable');
    } finally { spy.mockRestore(); h.dispose(); }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 7. Strict schema
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 7: 33 tool schemas, descriptions and strict fail-closed validation', () => {
  const ALL_TOOLS = [
    'artifact.publish', 'artifact.read', 'callback.close', 'callback.create', 'callback.poll', 'challenge.assign', 'challenge.list',
    'challenge.read', 'challenge.unassign', 'completion.request', 'experience.read', 'experience.search', 'http.batch', 'http.request',
    'job.cancel', 'job.read', 'job.run', 'package.prepare', 'package.publish', 'package.read', 'progress.note', 'progress.read',
    'recon.note', 'recon.read', 'task.stop', 'verification.read', 'verification.report', 'workspace.diff', 'workspace.list',
    'workspace.read', 'workspace.search', 'workspace.view', 'workspace.write'
  ];
  // The 33-tool registry, STRICT_TOOLS, the description table keys, the generic fallback and the 29 description budgets moved to
  // tool-contracts-and-budgets.test.ts (V17-P1).

  it('keeps unknown keys through decoding on every strict top-level and nested object', () => {
    const shapes: Array<[string, Array<string | number>, string[]]> = [
      ['callback.create', [], ['http_response', 'http_routes', 'label', 'protocol', 'responses', 'tcp_framing']],
      ['package.publish', [], ['argv', 'candidate', 'extraction', 'files', 'premises']],
      ['verification.report', [], ['comparison', 'evidence', 'issues', 'judgment', 'mode', 'premises', 'rationale', 'requirements', 'sourceFlow']],
      ['recon.note', ['premises', '[]'], ['refs', 'statement', 'status']],
      ['http.request', ['body_pacing'], ['chunk_bytes', 'interval_ms']],
      ['callback.create', ['tcp_framing'], ['close_after_last', 'delimiter_base64', 'frame_bytes', 'mode', 'send_first_on_connect']],
      ['callback.create', ['http_routes', '[]'], ['body_base64', 'content_type', 'path', 'status']],
      ['callback.create', ['http_response'], ['body_base64', 'content_type', 'status']],
      ['package.publish', ['candidate'], ['end', 'ref', 'start']],
      ['package.publish', ['files', '[]', 0], ['kind', 'path', 'purpose', 'ref']],
      ['package.publish', ['files', '[]', 1], ['kind', 'name', 'path', 'purpose']],
      ['verification.report', ['premises', '[]'], ['statement', 'status']],
      ['verification.report', ['requirements'], ['continuousIntegrity', 'declaredDependenciesOnly']],
      ['verification.report', ['evidence', '[]', 0], ['context', 'end', 'job', 'kind', 'necessary', 'start', 'stream']],
      ['verification.report', ['evidence', '[]', 1], ['context', 'end', 'kind', 'necessary', 'ref', 'start']],
      ['verification.report', ['comparison', 0], ['end', 'evidence', 'start']],
      ['verification.report', ['comparison', 1], ['evidence', 'match']]
    ];
    for (const [tool, path, keys] of shapes) {
      const shape = nestedShape(tool, path);
      expect(shape.keepsUnknown, `${tool} ${path.join('.')}`).toBe(true);
      expect(shape.keys, `${tool} ${path.join('.')}`).toEqual([...keys].sort());
    }
    expect(nestedShape('http.request', ['body_pacing'])).toMatchObject({ required: ['chunk_bytes', 'interval_ms'] });
    expect(nestedShape('recon.note', ['premises', '[]'])).toMatchObject({ required: ['refs', 'statement', 'status'] });
    expect(nestedShape('package.publish', ['candidate'])).toMatchObject({ required: ['ref'] });
    expect(nestedShape('verification.report', ['requirements'])).toMatchObject({ required: ['continuousIntegrity', 'declaredDependenciesOnly'] });
  });

  it('rejects unknown keys at both decode and execute.before with zero RPC/reservation', async () => {
    const validReport = { judgment: 'verified', mode: 'reproduce', rationale: 'r', sourceFlow: 's' };
    const validPackage = { candidate: { ref: 'r' }, extraction: 'x' };
    const cases: Array<[string, unknown]> = [
      ['callback.create', { extra: 1 }],
      ['package.publish', { ...validPackage, extra: 1 }],
      ['package.publish', { candidate: { ref: 'r', extra: 1 }, extraction: 'x' }],
      ['package.publish', { ...validPackage, files: [{ kind: 'artifact', ref: 'r', path: 'p', purpose: 'script', extra: 1 }] }],
      ['verification.report', { ...validReport, extra: 1 }],
      ['verification.report', { ...validReport, premises: [{ statement: 'x', status: 'tested', extra: 1 }] }],
      ['verification.report', { ...validReport, requirements: { continuousIntegrity: true, declaredDependenciesOnly: true, extra: 1 } }],
      ['verification.report', { ...validReport, evidence: [{ kind: 'job', job: 'j', stream: 'stdout', necessary: true, context: 'c', extra: 1 }] }],
      ['verification.report', { ...validReport, comparison: { evidence: 0, start: 0, end: 1, extra: 1 } }],
      ['verification.report', { ...validReport, comparison: { evidence: 0, match: 'exact', extra: 1 } }],
      ['recon.note', { slot: 'facts', premises: [{ statement: 'x', status: 'tested', refs: ['r'], extra: 1 }] }],
      ['http.request', { url: 'http://127.0.0.1/', body_pacing: { chunk_bytes: 1, interval_ms: 100, extra: 1 } }],
      ['callback.create', { tcp_framing: { mode: 'chunk', extra: 1 } }],
      ['callback.create', { http_routes: [{ path: '/x', body_base64: '', extra: 1 }] }],
      ['callback.create', { http_response: { status: 200, extra: 1 } }]
    ];
    const control = mockControl();
    const h = createPluginHarness({ tools: [...ALL_TOOLS] });
    try {
      for (const [tool, bad] of cases) {
        expect(() => decodeArgs(tool, bad), `${tool} decode`).toThrow();
        expect(acceptsArgs(tool, bad), `${tool} accepts`).toBe(false);
        const before = control.calls.length;
        await expect(h.toolBefore({ sessionID: 'A', tool, callID: `bad-${tool}`, input: bad }), `${tool} before`).rejects.toThrow('denied: argument');
        expect(control.calls.length, `${tool} RPC`).toBe(before);
        expect(h.controller.inspect.pendingCalls.size).toBe(0);
      }
      // Valid strict objects still decode.
      expect(acceptsArgs('package.publish', validPackage)).toBe(true);
      expect(acceptsArgs('verification.report', validReport)).toBe(true);
      expect(acceptsArgs('callback.create', {})).toBe(true);
      expect(acceptsArgs('verification.report', { ...validReport, requirements: { continuousIntegrity: true, declaredDependenciesOnly: false },
        evidence: [{ kind: 'artifact', ref: 'r', necessary: true, context: 'c' }], comparison: { evidence: 0, match: 'exact' } })).toBe(true);
      expect(acceptsArgs('package.publish', { candidate: { ref: 'r', start: 0, end: 2 }, extraction: 'x', files: [{ kind: 'material', name: 'm', path: 'p', purpose: 'input' }] })).toBe(true);
    } finally { control.restore(); h.dispose(); }
  });

  it('enforces integer bounds, regexes, unions, diffPath, list limits and bothOrNeither', () => {
    const ok = (tool: string, args: unknown, expected = true) => expect(acceptsArgs(tool, args), `${tool} ${JSON.stringify(args)}`).toBe(expected);
    // recon.read regex/integer/list bounds
    ok('recon.read', { cursor: '1:2' }); ok('recon.read', { cursor: '0:1' }, false); ok('recon.read', { cursor: '1:' }, false);
    ok('recon.read', { start_sequence: 0 }); ok('recon.read', { start_sequence: -1 }, false); ok('recon.read', { end_sequence: 1 }); ok('recon.read', { end_sequence: 0 }, false);
    ok('recon.read', { limit: 1 }); ok('recon.read', { limit: 40 }); ok('recon.read', { limit: 0 }, false); ok('recon.read', { limit: 41 }, false); ok('recon.read', { limit: 1.5 }, false);
    ok('recon.read', { kind: 'tool' }); ok('recon.read', { kind: 'other' }, false); ok('recon.read', { ids: Array(40).fill(1) }); ok('recon.read', { ids: Array(41).fill(1) }, false); ok('recon.read', { ids: [0] }, false);
    // progress.read / progress.note unions and limits
    ok('progress.read', {}); ok('progress.read', { limit: 200 }); ok('progress.read', { limit: 201 }, false);
    ok('progress.note', { stage: 'recovery', route: 'redirect', summary: 's' }); ok('progress.note', { stage: 'nope', route: 'continue', summary: 's' }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 'x'.repeat(800) }); ok('progress.note', { stage: 'solve', route: 'continue', summary: 'x'.repeat(801) }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', reviewed_ids: Array(32).fill(1) }); ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', reviewed_ids: Array(33).fill(1) }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', required_checks: Array(3).fill('c') }); ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', required_checks: Array(4).fill('c') }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', required_checks: ['x'.repeat(161)] }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', capabilityGap: { kind: 'harness_contract', detail: 'd' } });
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', capabilityGap: { kind: 'bad', detail: 'd' } }, false);
    // recon.note lengths and premises max
    ok('recon.note', { text: 'x'.repeat(300) }); ok('recon.note', { text: 'x'.repeat(301) }, false);
    ok('recon.note', { test: 'x'.repeat(200) }); ok('recon.note', { test: 'x'.repeat(201) }, false);
    const premise = { statement: 'x', status: 'tested', refs: ['r'] };
    ok('recon.note', { premises: Array(4).fill(premise) }); ok('recon.note', { premises: Array(5).fill(premise) }, false);
    ok('recon.note', { premises: [{ ...premise, statement: 'x'.repeat(81) }] }, false);
    // V32：missing_primitives 1-4 項、每項 1-80 個 UTF-16 單位；純空白字串與槽位由宿主拒絕。
    for (const good of [['x'], ['a', 'b', 'c', 'd'], ['x'.repeat(80)], ['😀'.repeat(40)], ['   ']]) ok('recon.note', { missing_primitives: good });
    for (const bad of [[], [''], ['x'.repeat(81)], ['😀'.repeat(41)], Array(5).fill('x'), [1], [null], 'x', null, undefined]) ok('recon.note', { missing_primitives: bad }, false);
    // diffPath
    for (const path of ['materials/a', 'work/dir/a', 'published/ref.bin']) { ok('workspace.view', { path }); ok('workspace.diff', { a: path, b: path }); }
    for (const path of ['callbacks/a', 'materials/../a', 'materials/./a', 'materials//a', 'materials/', 'a', '/materials/a', 'materials\\a', 'materials/a\0b']) {
      ok('workspace.view', { path }, false); ok('workspace.diff', { a: path, b: 'work/x' }, false);
    }
    // bothOrNeither
    ok('package.publish', { candidate: { ref: 'r' }, extraction: 'x' });
    ok('package.publish', { candidate: { ref: 'r', start: 0, end: 1 }, extraction: 'x' });
    ok('package.publish', { candidate: { ref: 'r', start: 0 }, extraction: 'x' }, false);
    ok('package.publish', { candidate: { ref: 'r', end: 1 }, extraction: 'x' }, false);
    ok('package.publish', { candidate: { ref: 'r', start: -1, end: 1 }, extraction: 'x' }, false);
    ok('package.publish', { candidate: { ref: 'r', start: 0, end: 1.5 }, extraction: 'x' }, false);
    // callback.create/poll/job/http unions and bounds
    ok('callback.create', { protocol: 'tcp' }); ok('callback.create', { protocol: 'udp' }, false);
    ok('callback.create', { http_routes: [{ path: '/a', body_base64: '' }] }); ok('callback.create', { http_routes: [] }, false); ok('callback.create', { http_routes: Array(9).fill({ path: '/a', body_base64: '' }) }, false);
    ok('callback.create', { http_response: { status: 200, body_base64: '' } }); ok('callback.create', { http_response: { status: 201, body_base64: '' } }, false);
    ok('callback.create', { tcp_framing: { frame_bytes: 1 } }); ok('callback.create', { tcp_framing: { frame_bytes: 0 } }, false); ok('callback.create', { tcp_framing: { frame_bytes: 8193 } }, false);
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    ok('callback.poll', { channel: uuid, cursor: '123', limit: 50, wait_ms: 10000 }); ok('callback.poll', { channel: 'nope' }, false); ok('callback.poll', { channel: uuid, cursor: 'a' }, false);
    ok('callback.poll', { channel: uuid, limit: 51 }, false); ok('callback.poll', { channel: uuid, wait_ms: 10001 }, false);
    ok('job.run', { argv: ['sh', '-c', 'true'] }); ok('job.run', { argv: [] }, false); ok('job.run', { argv: Array(33).fill('a') }, false);
    ok('job.run', { argv: ['a'], timeout_ms: 600000, wait_ms: 30000 }); ok('job.run', { argv: ['a'], timeout_ms: 600001 }, false); ok('job.run', { argv: ['a'], wait_ms: 30001 }, false);
    ok('job.read', { job: uuid, stream: 'stdout' }); ok('job.read', { job: 'bad', stream: 'stdout' }, false); ok('job.read', { job: uuid, stream: 'other' }, false);
    ok('http.request', { url: 'http://127.0.0.1:1/x', method: 'POST', timeout_ms: 60000 }); ok('http.request', { url: 'not a url' }, false); ok('http.request', { url: 'http://127.0.0.1/', method: 'TRACE' }, false);
    ok('http.request', { url: 'http://127.0.0.1/', timeout_ms: 0 }, false); ok('http.request', { url: 'http://127.0.0.1/', timeout_ms: 60001 }, false);
    ok('http.request', { url: 'http://127.0.0.1/', body: 'x'.repeat(65536) }); ok('http.request', { url: 'http://127.0.0.1/', body: 'x'.repeat(65537) }, false);
    ok('http.batch', { requests: [{ url: 'http://127.0.0.1/' }, { url: 'http://127.0.0.1/' }] }); ok('http.batch', { requests: [{ url: 'http://127.0.0.1/' }] }, false);
    ok('http.batch', { requests: Array(9).fill({ url: 'http://127.0.0.1/' }) }, false);
    ok('workspace.write', { path: 'work/a', content: 'x', encoding: 'base64' }); ok('workspace.write', { path: 'work/a', content: 'x', encoding: 'utf16' }, false);
    ok('challenge.assign', { role: 'domain-solver', challenge: 'X' }); ok('challenge.assign', { role: 'coordinator', challenge: 'X' }, false);
    ok('challenge.list', {}); ok('challenge.list', { extra: 1 });
    // strictStruct helper directly
    const strict = strictStruct({ a: Schema.String });
    expect(() => Schema.decodeUnknownSync(strict as any)({ a: 'x', extra: 1 })).toThrow(/Unknown key/);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 8. Synthetic context
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 8: synthetic context acceptance, idempotent replay and compaction', () => {
  const display = { ref: 'r1', role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
  const notice = backgroundResult({ sessionID: 'child', state: 'completed', description: '[ctf:ref-1]' });
  /** Replies shared by the control mocks here: the notice's display, admission, and nothing else. */
  const admitNotice = (call: { operation: string }) =>
    call.operation === 'chat.message' ? { completionDisplays: [display] } : call.operation === 'model.call' ? ADMIT : {};

  it('accepts only canonical type=synthetic records, identifies same-text different ids and ignores ordinary user imitation', async () => {
    let calls = 0;
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') { calls++; return { version: `v${calls}`, text: '[CTX]' }; }
      return admitNotice(call);
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      h.record('root', { id: 'syn-a', type: 'synthetic', text: notice });
      h.record('root', { id: 'syn-b', type: 'synthetic', text: notice });
      const ev = await h.context({ sessionID: 'root', model: MODEL });
      const chats = control.ops('chat.message');
      expect(chats.map(c => c.input.messageID)).toEqual(['syn-a', 'syn-b']);
      expect(chats.every(c => c.input.parts[0].synthetic === true && c.input.parts[0].text === notice)).toBe(true);
      expect(control.ops('model.call').at(-1)!.input.requestMessageIDs).toEqual(['syn-a', 'syn-b']);
      expect(contentText(ev.messages.at(-1)!.content)).toContain('[CTF host result facts]');
      expect(contentText(ev.messages.at(-1)!.content)).toContain('[CTX]');
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toHaveLength(2);
      // Ordinary user text that looks like a notice is never admitted as a synthetic notice.
      const fresh = createPluginHarness({ tools: ['recon.note'] });
      fresh.record('root', { id: 'forged', type: 'user', text: notice });
      await fresh.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(2);
      expect(control.ops('model.call').at(-1)!.input.requestMessageIDs).toEqual([]);
      // A canonical notice with no matching request message refuses before model.call.
      const before = control.ops('model.call').length;
      const mismatch = createPluginHarness({ tools: ['recon.note'] });
      mismatch.record('root', { id: 'syn-x', type: 'synthetic', text: notice });
      await expect(mismatch.context({ sessionID: 'root', model: MODEL, messages: [] })).rejects.toThrow('does not match the canonical context');
      expect(control.ops('model.call')).toHaveLength(before);
    } finally { control.restore(); h.dispose(); }
  });

  it('replays the same synthetic id idempotently after projection failure, after consumption and concurrently', async () => {
    let prepareCalls = 0;
    let failOnce = true;
    const control = mockControl(async call => {
      if (call.operation === 'context.prepare') {
        prepareCalls++;
        if (failOnce) { failOnce = false; return denied('denied: context projection unavailable'); }
        return { version: `v${prepareCalls}`, text: '[CTX]' };
      }
      return admitNotice(call);
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      h.record('root', { id: 'syn1', type: 'synthetic', text: notice });
      await expect(h.context({ sessionID: 'root', model: MODEL })).rejects.toThrow('context projection');
      expect(control.ops('chat.message')).toHaveLength(1);
      expect(h.controller.inspect.pendingContext.has('root')).toBe(false);
      const ev = await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(1);
      expect(control.ops('context.prepare')).toHaveLength(2);
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toHaveLength(1);
      expect(contentText(ev.messages.at(-1)!.content)).toContain('[CTX]');
      // Already consumed: a later context hook with the same id does not redo chat.message or context.prepare.
      const again = await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(1);
      expect(control.ops('context.prepare')).toHaveLength(2);
      expect(control.ops('model.call').at(-1)!.input.requestMessageIDs).toEqual(['syn1']);
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toEqual([]);
      expect(contentText(again.messages.at(-1)!.content)).toContain('[CTF host result facts]');
    } finally { control.restore(); h.dispose(); }

    // Concurrent callers share one in-flight synthetic processing.
    const gate = deferred();
    let chatCalls = 0, prepareCalls2 = 0;
    const control2 = mockControl(async call => {
      if (call.operation === 'chat.message') { chatCalls++; return { completionDisplays: [display] }; }
      if (call.operation === 'context.prepare') { prepareCalls2++; await gate.promise; return { version: 'v1', text: '[CTX]' }; }
      if (call.operation === 'model.call') return ADMIT;
      return {};
    });
    const concurrent = createPluginHarness({ tools: ['recon.note'] });
    try {
      concurrent.record('root', { id: 'syn-c', type: 'synthetic', text: notice });
      const first = concurrent.context({ sessionID: 'root', model: MODEL });
      const second = concurrent.context({ sessionID: 'root', model: MODEL });
      await settle();
      expect(chatCalls).toBe(1);
      expect(prepareCalls2).toBe(1);
      gate.resolve();
      await Promise.all([first, second]);
      expect(chatCalls).toBe(1);
      expect(prepareCalls2).toBe(1);
    } finally { control2.restore(); concurrent.dispose(); }
  });

  it('propagates pendingContext deliveries, retains them on model.call failure and clears them after success', async () => {
    let failModel = true;
    let version = 0;
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') { version++; return { version: `v${version}`, text: `[CTX v${version}]` }; }
      if (call.operation === 'model.call') return failModel ? denied('denied: budget') : ADMIT;
      return {};
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      const text = await h.prompt({ sessionID: 'root', messageID: 'u1', text: 'dispatch' });
      expect(text).toContain('[CTX v1]');
      expect(h.controller.inspect.pendingContext.get('root')).toEqual([{ version: 'v1', placement: 'chat.message', messageID: 'u1' }]);
      await expect(h.context({ sessionID: 'root', model: MODEL })).rejects.toThrow('denied');
      expect(h.controller.inspect.pendingContext.get('root')).toHaveLength(1);
      failModel = false;
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toEqual([{ version: 'v1', placement: 'chat.message', messageID: 'u1' }]);
      expect(h.controller.inspect.pendingContext.has('root')).toBe(false);
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toEqual([]);
      // A projection failure never adds a pending delivery and propagates.
      const failing = mockControl(call => call.operation === 'context.prepare' ? denied('denied: projection failed') : ADMIT);
      const h2 = createPluginHarness({ tools: ['recon.note'] });
      try {
        await expect(h2.prompt({ sessionID: 'root', messageID: 'u2', text: 'x' })).rejects.toThrow('projection failed');
        expect(h2.controller.inspect.pendingContext.has('root')).toBe(false);
      } finally { failing.restore(); h2.dispose(); }
    } finally { control.restore(); h.dispose(); }
  });

  it('clears only visibleContext on compaction while preserving synthetic delivery state', async () => {
    const visibleVersions: Array<string | undefined> = [];
    let version = 0;
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') {
        visibleVersions.push(call.input.visibleVersion);
        version++;
        return { version: `v${version}`, text: `[CTX v${version}]` };
      }
      return admitNotice(call);
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      h.record('root', { id: 'syn1', type: 'synthetic', text: notice });
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(1);
      await h.prompt({ sessionID: 'root', messageID: 'u2', text: 'next', record: false });
      expect(visibleVersions.at(-1)).toBe('v1');
      await h.event('session.compaction.ended', { sessionID: 'root' });
      await h.prompt({ sessionID: 'root', messageID: 'u3', text: 'after', record: false });
      expect(visibleVersions.at(-1)).toBeUndefined();
      // The synthetic state survived compaction: no second chat.message for the same canonical id.
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message').filter(c => c.input.messageID === 'syn1')).toHaveLength(1);
    } finally { control.restore(); h.dispose(); }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 9. Retry (R2-01)
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 9: retry de-duplication and auxiliary constraints', () => {
  it('reports retry parts for decision.retry false and refuses免扣 when identity is empty', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(1);
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: false, error: { type: 'provider', message: 'server error', status: 503 } });
      await settle();
      expect(control.ops('model.event').map(c => c.input)).toContainEqual({ kind: 'retry_part', attempt: 1, statusCode: 503, errorName: 'APIError', hint: 'server_error' });
      expect(h.controller.inspect.pendingRetry.size).toBe(0);
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(2);
      // Empty assistantMessageID (no canonical pending assistant) cannot免扣.
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.size).toBe(0);
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(3);
    } finally { control.restore(); h.dispose(); }
  });

  it('accepts a full event-source or canonical-source retry identity and consumes it with Math.min output cap', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 1 });
      await h.event('session.retry.scheduled', { sessionID: 'root', assistantMessageID: 'a1', attempt: 1, at: 5000, error: { type: 'provider', status: 503, message: 'server error' } }, { seq: 2 });
      await settle();
      expect(h.controller.inspect.activeAdmission.get('root')).toMatchObject({ assistantMessageID: 'a1', scheduledAssistantID: 'a1', scheduledAttempt: 1 });
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true, error: { type: 'provider', status: 503, message: 'server error' } });
      expect(h.controller.inspect.pendingRetry.get('root')).toMatchObject({ admitNo: 1, assistantMessageID: 'a1', attempt: 1 });
      const ev = await h.context({ sessionID: 'root', model: MODEL, maxTokens: 500 });
      expect(control.ops('model.call')).toHaveLength(1);
      expect(ev.options.maxTokens).toBe(100);
      expect(h.controller.inspect.pendingRetry.size).toBe(0);
    } finally { control.restore(); h.dispose(); }
    const control2 = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h2 = createPluginHarness();
    try {
      h2.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h2.context({ sessionID: 'root', model: MODEL });
      h2.record('root', { id: 'a1', type: 'assistant', retry: { attempt: 1 }, time: { created: 50 } });
      await h2.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      expect(h2.controller.inspect.pendingRetry.get('root')).toMatchObject({ assistantMessageID: 'a1', attempt: 1 });
      const ev = await h2.context({ sessionID: 'root', model: MODEL, maxTokens: 50 });
      expect(control2.ops('model.call')).toHaveLength(1);
      expect(ev.options.maxTokens).toBe(50);
    } finally { control2.restore(); h2.dispose(); }
  });

  it('forbids cross-source assistant/attempt mixing and same-trigger different-assistant reuse', async () => {
    // Event assistantMessageID a2 (after step.started) vs scheduled a1, canonical a2 retry attempt 2 -> attempt 1 must not免扣.
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 1 });
      await h.event('session.retry.scheduled', { sessionID: 'root', assistantMessageID: 'a1', attempt: 1, at: 1 }, { seq: 2 });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a2', started: 2 }, { seq: 3 });
      h.record('root', { id: 'a2', type: 'assistant', retry: { attempt: 2 }, time: { created: 60 } });
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.get('root')).toMatchObject({ assistantMessageID: 'a2', attempt: 1 });
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(2);
    } finally { control.restore(); h.dispose(); }
    // Canonical assistant a1 attempt 1, but retry hook attempt 2 -> no canonical source match, no event source.
    const control2 = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h2 = createPluginHarness();
    try {
      h2.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h2.context({ sessionID: 'root', model: MODEL });
      h2.record('root', { id: 'a1', type: 'assistant', retry: { attempt: 1 }, time: { created: 60 } });
      await h2.retry({ sessionID: 'root', model: MODEL, attempt: 2, retry: true });
      expect(h2.controller.inspect.pendingRetry.get('root')).toMatchObject({ assistantMessageID: 'a1', attempt: 2 });
      await h2.context({ sessionID: 'root', model: MODEL });
      expect(control2.ops('model.call')).toHaveLength(2);
    } finally { control2.restore(); h2.dispose(); }
    // Same trigger but a different canonical latest assistant a2.
    const control3 = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h3 = createPluginHarness();
    try {
      h3.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h3.context({ sessionID: 'root', model: MODEL });
      h3.record('root', { id: 'a1', type: 'assistant', retry: { attempt: 1 }, time: { created: 60 } });
      await h3.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      h3.record('root', { id: 'a2', type: 'assistant', retry: { attempt: 1 }, time: { created: 61 } });
      await h3.context({ sessionID: 'root', model: MODEL });
      expect(control3.ops('model.call')).toHaveLength(2);
    } finally { control3.restore(); h3.dispose(); }
  });

  it('isolates retries across sessions and rejects model/agent changes', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('A', { id: 'ua', type: 'user', text: 'go' });
      await h.context({ sessionID: 'A', model: MODEL });
      h.record('A', { id: 'aa', type: 'assistant', retry: { attempt: 1 }, time: { created: 60 } });
      await h.retry({ sessionID: 'A', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(true);
      h.record('B', { id: 'ub', type: 'user', text: 'go' });
      await h.context({ sessionID: 'B', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(2);
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(true);
      // Different model does not match the pending retry.
      await h.context({ sessionID: 'A', model: { providerID: 'p', id: 'm2' } });
      expect(control.ops('model.call')).toHaveLength(3);
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(false);
      // Different provider/agent too: establish a clean valid pending retry for MODEL first, then switch agent.
      await h.context({ sessionID: 'A', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(4);
      h.record('A', { id: 'aa2', type: 'assistant', retry: { attempt: 1 }, time: { created: 61 } });
      await h.retry({ sessionID: 'A', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(true);
      await h.context({ sessionID: 'A', agent: 'domain-solver', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(5);
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(false);
    } finally { control.restore(); h.dispose(); }
  });

  it('rejects missing/invalid admission output caps and applies Math.min on new admissions', async () => {
    let reply: any = ADMIT;
    const control = mockControl(call => call.operation === 'model.call' ? reply : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      const ev1 = await h.context({ sessionID: 'root', model: MODEL, maxTokens: 500 });
      expect(ev1.options.maxTokens).toBe(100);
      const ev2 = await h.context({ sessionID: 'root', model: MODEL, maxTokens: 50 });
      expect(ev2.options.maxTokens).toBe(50);
      const ev3 = await h.context({ sessionID: 'root', model: MODEL });
      expect(ev3.options.maxTokens).toBe(100);
      for (const bad of [
        { admitNo: 1, maxOutputTokens: 0 }, { admitNo: 1, maxOutputTokens: -1 }, { admitNo: 1, maxOutputTokens: 1.5 },
        { admitNo: 1, maxOutputTokens: '100' }, { admitNo: 1 }, { admitNo: 0, maxOutputTokens: 100 },
        { admitNo: '1', maxOutputTokens: 100 }, { maxOutputTokens: 100 }, null
      ]) {
        reply = bad;
        await expect(h.context({ sessionID: 'root', model: MODEL }), JSON.stringify(bad)).rejects.toThrow('denied: control reply');
      }
    } finally { control.restore(); h.dispose(); }
  });

  it('disables title/generate and enforces compaction admission and context-disabled refusal', async () => {
    const h = createPluginHarness({ tools: ['recon.note'] });
    await expect(h.controller.onTitle()).rejects.toThrow('denied: auxiliary title disabled');
    await expect(h.controller.onGenerate()).rejects.toThrow('denied: auxiliary generate disabled');
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') return { version: 'v1', text: '[CTX]' };
      if (call.operation === 'model.call') return ADMIT;
      return {};
    });
    try {
      const ev = await h.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL, maxTokens: 500 });
      expect(ev.system).toContainEqual({ type: 'text', text: '[CTX]' });
      expect(ev.options.maxTokens).toBe(100);
      const calls = control.calls.map(c => ({ op: c.operation, input: c.input }));
      expect(calls).toContainEqual({ op: 'context.prepare', input: { placement: 'compacting' } });
      expect(calls).toContainEqual({ op: 'model.call', input: { agent: 'coordinator', provider: 'p', model: 'm', requestMessageIDs: [], contextDeliveries: [],
        requestKind: 'compaction', requestMaxTokensObserved: true, engineMaxTokens: 500 } });
      control.spy.mockImplementation(async (_url, init) => {
        const call = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ result: call.operation === 'context.prepare' ? { version: 'v1', text: '' } : { maxOutputTokens: 0 } }), { status: 200 });
      });
      await expect(h.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL })).rejects.toThrow('denied: control reply');
    } finally { control.restore(); h.dispose(); }
    const disabled = createPluginHarness({ tools: [] });
    try {
      await expect(disabled.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL })).rejects.toThrow('denied: compaction disabled');
    } finally { disabled.dispose(); }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 10. Events (R2-04)
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 10: event projection, tool lifecycle and late-event isolation', () => {
  const eventCalls = (control: ReturnType<typeof mockControl>, operation: string) => control.ops(operation).map(c => c.input);

  it('updates session agents on created/agent.selected and clears all session state on session.deleted', async () => {
    let contextVersion = 0;
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : call.operation === 'context.prepare' ? { version: `v${++contextVersion}`, text: '[CTX]' } : {});
    const h = createPluginHarness({ tools: ['recon.note', 'workspace.read'] });
    try {
      await h.event('session.created', { sessionID: 'root', agent: 'domain-solver' });
      await h.prompt({ sessionID: 'root', messageID: 'u1', text: 'x', record: false });
      expect(control.ops('chat.message').at(-1)!.input.agent).toBe('domain-solver');
      await h.event('session.agent.selected', { sessionID: 'root', agent: 'verifier' });
      await h.prompt({ sessionID: 'root', messageID: 'u2', text: 'x', record: false });
      expect(control.ops('chat.message').at(-1)!.input.agent).toBe('verifier');
      // Pending tool call, active admission and pending context are all cleared by session.deleted.
      await h.toolBefore({ sessionID: 'root', tool: 'workspace.read', callID: 'c1', input: { path: 'materials/a' } });
      h.record('root', { id: 'u3', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.prompt({ sessionID: 'root', messageID: 'u4', text: 'later', record: false });
      expect(h.controller.inspect.pendingCalls.size).toBe(1);
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
      expect(h.controller.inspect.pendingContext.has('root')).toBe(true);
      await h.event('session.deleted', { sessionID: 'root' });
      expect(h.controller.inspect.pendingCalls.size).toBe(0);
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(h.controller.inspect.pendingContext.size).toBe(0);
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'root', callID: 'c1' })).rejects.toThrow('missing trusted call');
    } finally { control.restore(); h.dispose(); }
  });

  it('maps step.started/stream deltas/tool input events and throttles activity without reading delta text', async () => {
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      // Admit one model call so active admission exists for step.started.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 123, system: 'SECRET' }, { seq: 12 });
      await settle();
      const events = eventCalls(control, 'model.event');
      expect(events).toContainEqual({ kind: 'message', messageID: 'a1', created: 123 });
      expect(events).toContainEqual({ kind: 'status', status: 'busy' });
      expect(h.controller.inspect.activeAdmission.get('root')).toMatchObject({ assistantMessageID: 'a1', hasStepStarted: true, stepTerminalObserved: false, minDurableSeq: 12 });
      // Each part type is reported on its own session so the 200ms throttle cannot merge them.
      const types: Array<[string, Record<string, unknown>, string]> = [
        ['session.step.first-token', { assistantMessageID: 'a1' }, 'first-token'],
        ['session.text.delta', { assistantMessageID: 'a1', delta: 'SECRET' }, 'delta'],
        ['session.reasoning.delta', { assistantMessageID: 'a1', delta: 'SECRET' }, 'reasoning'],
        ['session.tool.input.started', { assistantMessageID: 'a1', id: 'c1', name: 'workspace.read' }, 'tool-call-delta'],
        ['session.tool.input.delta', { assistantMessageID: 'a1', id: 'c1', delta: 'SECRET' }, 'tool-call-delta'],
        ['session.tool.input.ended', { assistantMessageID: 'a1', id: 'c1', text: 'SECRET' }, 'tool-call-delta']
      ];
      for (let i = 0; i < types.length; i++) {
        const [type, data, partType] = types[i]!;
        await h.event(type, { sessionID: `s${i}`, ...data });
        await wait(250);
        expect(eventCalls(control, 'model.event')).toContainEqual({ kind: 'stream_activity', messageID: 'a1', partType });
      }
      expect(JSON.stringify(eventCalls(control, 'model.event'))).not.toContain('SECRET');
      // Repeated deltas on one session are throttled into at most one pending report.
      const before = eventCalls(control, 'model.event').length;
      for (let i = 0; i < 4; i++) await h.event('session.tool.input.delta', { sessionID: 'throttle', assistantMessageID: 'a1', id: 'c1' });
      expect(eventCalls(control, 'model.event').length).toBe(before + 1);
      await wait(250);
      expect(eventCalls(control, 'model.event').length).toBe(before + 2);
    } finally { control.restore(); h.dispose(); }
  });

  it('maps step.ended/step.failed, retry.scheduled and execution terminal events with exact fields and ordering', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 10 });
      await h.event('session.retry.scheduled', { sessionID: 'root', assistantMessageID: 'a1', attempt: 2, at: 5000, error: { type: 'provider', status: 503, message: 'rate limit exceeded' } }, { seq: 11 });
      await settle();
      expect(eventCalls(control, 'model.event')).toContainEqual({ kind: 'status', status: 'retry', messageID: 'a1', attempt: 2, next: 5000, statusCode: 503, hint: 'rate_limit' });
      await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'a1', finish: 'stop', tokens: { input: 1, output: 2, reasoning: 3, extra: 4 } }, { created: 999, seq: 13 });
      await settle();
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(eventCalls(control, 'model.event')).toContainEqual({ kind: 'message', messageID: 'a1', completed: 999, finish: 'stop', tokens: { input: 1, output: 2, reasoning: 3 } });
      // step.failed sends message error facts and session_error.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a2', started: 1 }, { seq: 20 });
      await h.event('session.step.failed', { sessionID: 'root', assistantMessageID: 'a2', error: { type: 'provider', status: 503, message: 'x' }, tokens: { input: 1, output: 2, reasoning: 3 } }, { created: 1000, seq: 21 });
      await settle();
      const events = eventCalls(control, 'model.event');
      expect(events).toContainEqual({ kind: 'message', messageID: 'a2', completed: 1000, errorName: 'APIError', statusCode: 503, tokens: { input: 1, output: 2, reasoning: 3 } });
      expect(events).toContainEqual({ kind: 'session_error', errorName: 'APIError', statusCode: 503 });
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      // execution.failed clears pendingCalls, sends session_error then idle.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a3', started: 1 }, { seq: 30 });
      await h.toolBefore({ sessionID: 'root', tool: 'workspace.read', callID: 'c1', input: { path: 'materials/a' } });
      control.calls.length = 0;
      await h.event('session.execution.failed', { sessionID: 'root', error: { type: 'provider', status: 503 } }, { seq: 31 });
      await settle();
      expect(h.controller.inspect.pendingCalls.size).toBe(0);
      const failedEvents = eventCalls(control, 'model.event');
      expect(failedEvents.slice(0, 2)).toEqual([
        { kind: 'session_error', errorName: 'APIError', statusCode: 503 },
        { kind: 'status', status: 'idle' }
      ]);
      // execution.interrupted sends MessageAbortedError with reason then idle.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a4', started: 1 }, { seq: 40 });
      control.calls.length = 0;
      await h.event('session.execution.interrupted', { sessionID: 'root', reason: 'user_cancelled' }, { seq: 41 });
      await settle();
      expect(eventCalls(control, 'model.event').slice(0, 2)).toEqual([
        { kind: 'session_error', errorName: 'MessageAbortedError', reason: 'user_cancelled' },
        { kind: 'status', status: 'idle' }
      ]);
      // execution.succeeded clears admission and sends idle once.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a5', started: 1 }, { seq: 50 });
      control.calls.length = 0;
      await h.event('session.execution.succeeded', { sessionID: 'root' }, { seq: 51 });
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(eventCalls(control, 'model.event')).toEqual([{ kind: 'status', status: 'idle' }]);
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      // A new execution clears the idle dedupe.
      await h.event('session.execution.started', { sessionID: 'root' });
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(eventCalls(control, 'model.event').filter(e => e.kind === 'status' && e.status === 'idle')).toHaveLength(2);
    } finally { control.restore(); h.dispose(); }
  });

  it('forwards tool.called/success/failed terminal process events and refuses to guess a missing name', async () => {
    const control = mockControl();
    const h = createPluginHarness();
    try {
      const call = async (tool: string | undefined, terminal: 'success' | 'failed', data: Record<string, unknown> = {}) => {
        if (tool !== undefined) await h.event('session.tool.input.started', { sessionID: 'root', assistantMessageID: 'a1', id: 'c1', name: tool });
        await h.event('session.tool.called', { sessionID: 'root', assistantMessageID: 'a1', id: 'c1', input: { path: 'x' } });
        await h.event(`session.tool.${terminal}`, { sessionID: 'root', assistantMessageID: 'a1', id: 'c1', ...data });
        await settle();
      };
      await call('workspace.read', 'success', { content: [{ type: 'text', text: 'output text' }] });
      expect(eventCalls(control, 'process.event').at(-2)!.part.state).toEqual({ status: 'running', input: { path: 'x' } });
      expect(eventCalls(control, 'process.event').at(-1)!.part.state).toEqual({ status: 'completed', input: { path: 'x' }, output: 'output text' });
      await call('ctf_workspace_read', 'success', { content: [{ type: 'text', text: 'managed body' }] });
      expect(eventCalls(control, 'process.event').at(-1)!.part.state).toEqual({ status: 'completed', input: { path: 'x' } });
      await call('subagent', 'failed', { error: { message: 'child failed' } });
      const tail = control.calls.filter(c => c.operation === 'process.event' || c.operation === 'task.event').slice(-2);
      expect(tail.map(c => c.operation)).toEqual(['process.event', 'task.event']);
      expect(tail[0]!.input.part.state).toEqual({ status: 'error', input: { path: 'x' }, error: 'child failed' });
      expect(tail[1]!.input).toEqual({ callID: 'c1', state: 'error', error: 'child failed' });
      const before = control.ops('process.event').length;
      await h.event('session.tool.success', { sessionID: 'root', assistantMessageID: 'a1', id: 'unknown', content: [{ type: 'text', text: 'body' }] });
      await settle();
      expect(control.ops('process.event')).toHaveLength(before);
    } finally { control.restore(); h.dispose(); }
  });

  it('blocks late execution.* events by durable seq after step.started advances minDurableSeq', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 12 });
      await settle();
      control.calls.length = 0;
      for (const type of ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']) {
        await h.event(type, { sessionID: 'root', reason: 'late', error: { type: 'provider', status: 503 } }, { seq: 11 });
      }
      await settle();
      expect(eventCalls(control, 'model.event')).toEqual([]);
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
      // A newer seq is accepted and clears the admission.
      await h.event('session.execution.succeeded', { sessionID: 'root' }, { seq: 13 });
      await settle();
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(eventCalls(control, 'model.event')).toEqual([{ kind: 'status', status: 'idle' }]);
    } finally { control.restore(); h.dispose(); }
  });

  it('never clears or settles a new admission on a seq-less session.idle until the step terminal was observed', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      h.record('root', { id: 'a1', type: 'assistant', retry: { attempt: 1 }, time: { created: 50 } });
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.has('root')).toBe(true);
      control.calls.length = 0;
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
      expect(h.controller.inspect.pendingRetry.has('root')).toBe(true);
      expect(eventCalls(control, 'model.event')).toEqual([]);
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 12 });
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
      expect(eventCalls(control, 'model.event').filter(e => e.kind === 'status' && e.status === 'idle')).toEqual([]);
      await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'a1', finish: 'stop' }, { created: 2, seq: 13 });
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(eventCalls(control, 'model.event').filter(e => e.kind === 'status' && e.status === 'idle')).toHaveLength(1);
      // Late step events for a different assistantMessageID do not clear the current admission.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a2', started: 3 }, { seq: 20 });
      await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'old', finish: 'stop' }, { created: 4, seq: 21 });
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
    } finally { control.restore(); h.dispose(); }
  });

});

// -----------------------------------------------------------------------------------------------------------------
// 13. L2 runtime regressions (plugin and tracker)
// -----------------------------------------------------------------------------------------------------------------

describe('V15 Group 13: L2-uncovered v2.5.1 runtime regressions', () => {
  it('exports default pluginModule from apps/opencode-plugin/src/index.ts for tsconfig path resolution', () => {
    expect(defaultPluginModule).toBe(pluginModule);
    expect((defaultPluginModule as { id?: string }).id).toBe(pluginId);
  });

});

// -----------------------------------------------------------------------------------------------------------------
// V19 A1: request max-tokens observation, request kind and step cache tokens (plugin side). Synthetic data only.
// -----------------------------------------------------------------------------------------------------------------

describe('V19 A1 plugin: request max-tokens observation and cache tokens', () => {
  const SECRET = 'fictional-v19-a1-secret-0123456789';
  /** Values the engine might put in options.maxTokens that are not a legal positive safe integer. */
  const INVALID_MAX_TOKENS: unknown[] = [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, '64', true, Number.MAX_SAFE_INTEGER + 1];
  /** A context event built like the engine's, with `options.maxTokens` set to an arbitrary untrusted value. */
  const contextEvent = (h: PluginHarness, sessionID: string, rawMaxTokens?: unknown, agent = 'coordinator'): ContextEvent => {
    const event: ContextEvent = { sessionID, agent, model: MODEL, messages: h.requestMessages(sessionID), options: {} };
    if (rawMaxTokens !== undefined) Object.assign(event.options, { maxTokens: rawMaxTokens });
    return event;
  };
  const compactionEvent = (rawMaxTokens?: unknown): CompactionEvent => {
    const event: CompactionEvent = { sessionID: 'root', agent: 'coordinator', model: MODEL, messages: [], options: {}, system: [] };
    if (rawMaxTokens !== undefined) Object.assign(event.options, { maxTokens: rawMaxTokens });
    return event;
  };

  it('M01 onContext: absent, lower, higher and invalid engine maxTokens give four observation states and a safe clamp', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      const absent = await h.context({ sessionID: 'root', model: MODEL });
      expect(absent.options.maxTokens).toBe(100);
      expect(control.ops('model.call').at(-1)!.input).toEqual({ agent: 'coordinator', provider: 'p', model: 'm', messageID: 'u1', requestMessageIDs: [], contextDeliveries: [],
        requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: null });
      const lower = await h.context({ sessionID: 'root', model: MODEL, maxTokens: 50 });
      expect(lower.options.maxTokens).toBe(50);
      expect(control.ops('model.call').at(-1)!.input).toEqual({ agent: 'coordinator', provider: 'p', model: 'm', messageID: 'u1', requestMessageIDs: [], contextDeliveries: [],
        requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 50 });
      const higher = await h.context({ sessionID: 'root', model: MODEL, maxTokens: 500 });
      expect(higher.options.maxTokens).toBe(100);
      expect(control.ops('model.call').at(-1)!.input).toMatchObject({ requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 500 });
      expect(control.ops('model.call').at(-1)!.input).not.toHaveProperty('engineMaxTokensInvalid');
      for (const raw of INVALID_MAX_TOKENS) {
        const event = contextEvent(h, 'root', raw);
        await h.controller.onContext(event);
        expect(event.options.maxTokens, String(raw)).toBe(100);
        const input = control.ops('model.call').at(-1)!.input;
        expect(input, String(raw)).toEqual({ agent: 'coordinator', provider: 'p', model: 'm', messageID: 'u1', requestMessageIDs: [], contextDeliveries: [],
          requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: null, engineMaxTokensInvalid: true });
      }
      expect(control.ops('model.call')).toHaveLength(3 + INVALID_MAX_TOKENS.length);
      expect(JSON.stringify(control.calls)).not.toContain('"64"');
    } finally { control.restore(); h.dispose(); }
  });

  it('M01 onContext: refuses a non-object options before any RPC, accepts an SDK class instance and observes the pre-await snapshot', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      for (const options of [null, undefined, [], 'opts', 42]) {
        const event = contextEvent(h, 'root');
        Object.assign(event, { options });
        await expect(h.controller.onContext(event), String(options)).rejects.toThrow('denied: control reply');
      }
      expect(control.calls).toHaveLength(0);
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      class EngineOptions { maxTokens = 70; temperature = 0 }
      const instance = new EngineOptions();
      const withInstance = contextEvent(h, 'root');
      Object.assign(withInstance, { options: instance });
      await h.controller.onContext(withInstance);
      expect(instance.maxTokens).toBe(70);
      expect(control.ops('model.call').at(-1)!.input).toMatchObject({ requestMaxTokensObserved: true, engineMaxTokens: 70 });
      // The engine value changes after the hook started (before its first await finished): observation and clamp keep the entry snapshot.
      const event = contextEvent(h, 'root', 500);
      const pending = h.controller.onContext(event);
      event.options.maxTokens = 1;
      await pending;
      expect(control.ops('model.call').at(-1)!.input).toMatchObject({ requestMaxTokensObserved: true, engineMaxTokens: 500 });
      expect(event.options.maxTokens).toBe(100);
      // A value changed while model.call is pending is ignored as well.
      const late = mockControl(call => { if (call.operation === 'model.call') lateEvent.options.maxTokens = 2; return call.operation === 'model.call' ? ADMIT : {}; });
      const lateEvent = contextEvent(h, 'root', 40);
      try {
        await h.controller.onContext(lateEvent);
        expect(late.ops('model.call').at(-1)!.input).toMatchObject({ engineMaxTokens: 40 });
        expect(lateEvent.options.maxTokens).toBe(40);
      } finally { late.restore(); }
      // Replacing the whole options object during the await never affects the snapshot observation or clamp.
      const replaced = contextEvent(h, 'root', 500);
      const snapshot = replaced.options;
      const pendingReplaced = h.controller.onContext(replaced);
      replaced.options = { maxTokens: 2 };
      await pendingReplaced;
      expect(control.ops('model.call').at(-1)!.input).toMatchObject({ requestMaxTokensObserved: true, engineMaxTokens: 500 });
      expect(snapshot.maxTokens).toBe(100);
      expect(replaced.options.maxTokens).toBe(2);
    } finally { control.restore(); h.dispose(); }
  });

  it('M02 onCompaction: observes the snapshot with requestKind compaction, clamps only after admission and keeps context.prepare first', async () => {
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') return { version: 'v1', text: '[CTX]' };
      if (call.operation === 'model.call') return ADMIT;
      return {};
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      const lower = await h.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL, maxTokens: 50 });
      expect(lower.options.maxTokens).toBe(50);
      expect(control.calls.map(c => c.operation)).toEqual(['context.prepare', 'model.call']);
      expect(control.ops('model.call').at(-1)!.input).toEqual({ agent: 'coordinator', provider: 'p', model: 'm', requestMessageIDs: [], contextDeliveries: [],
        requestKind: 'compaction', requestMaxTokensObserved: true, engineMaxTokens: 50 });
      const absent = await h.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL });
      expect(absent.options.maxTokens).toBe(100);
      expect(control.ops('model.call').at(-1)!.input).toMatchObject({ requestKind: 'compaction', requestMaxTokensObserved: true, engineMaxTokens: null });
      for (const raw of INVALID_MAX_TOKENS) {
        const event = compactionEvent(raw);
        await h.controller.onCompaction(event);
        expect(event.options.maxTokens, String(raw)).toBe(100);
        expect(control.ops('model.call').at(-1)!.input, String(raw)).toMatchObject({ requestKind: 'compaction', requestMaxTokensObserved: true, engineMaxTokens: null, engineMaxTokensInvalid: true });
      }
      // Compaction never opens a primary admission or a retry slot.
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(h.controller.inspect.pendingRetry.size).toBe(0);
      // Invalid options: refused before context.prepare and model.call.
      const before = control.calls.length;
      for (const options of [null, [], 'opts']) {
        const event = compactionEvent();
        Object.assign(event, { options });
        await expect(h.controller.onCompaction(event)).rejects.toThrow('denied: control reply');
      }
      expect(control.calls).toHaveLength(before);
      // Replacing the whole options object while compaction awaits keeps the snapshot observation and clamp target.
      const replaced = compactionEvent(500);
      const snapshot = replaced.options;
      const pendingReplaced = h.controller.onCompaction(replaced);
      replaced.options = { maxTokens: 2 };
      await pendingReplaced;
      expect(snapshot.maxTokens).toBe(100);
      expect(replaced.options.maxTokens).toBe(2);
      expect(control.ops('model.call').at(-1)!.input).toMatchObject({ requestKind: 'compaction', engineMaxTokens: 500 });
    } finally { control.restore(); h.dispose(); }
    // A refused admission leaves the engine value untouched (no clamp).
    const refusing = mockControl(call => call.operation === 'context.prepare' ? { version: 'v1', text: '' } : call.operation === 'model.call' ? denied('denied: budget') : {});
    const h2 = createPluginHarness({ tools: ['recon.note'] });
    try {
      const event = compactionEvent(500);
      await expect(h2.controller.onCompaction(event)).rejects.toThrow('denied: budget');
      expect(event.options.maxTokens).toBe(500);
      expect(refusing.calls.map(c => c.operation)).toEqual(['context.prepare', 'model.call']);
      expect(refusing.ops('model.call')[0]!.input).toMatchObject({ requestKind: 'compaction', engineMaxTokens: 500 });
    } finally { refusing.restore(); h2.dispose(); }
  });

  /** One admitted call (engine maxTokens 500) with a full event-source retry identity pending. */
  const withPendingRetry = async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    h.record('root', { id: 'u1', type: 'user', text: 'go' });
    await h.context({ sessionID: 'root', model: MODEL, maxTokens: 500 });
    await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 1 });
    await h.event('session.retry.scheduled', { sessionID: 'root', assistantMessageID: 'a1', attempt: 1, at: 5000, error: { type: 'provider', status: 503, message: 'server error' } }, { seq: 2 });
    await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true, error: { type: 'provider', status: 503, message: 'server error' } });
    expect(h.controller.inspect.pendingRetry.get('root')).toMatchObject({ admitNo: 1, assistantMessageID: 'a1', attempt: 1 });
    return { control, h };
  };

  it('M03 retry de-duplication: no second model.call, the first observation stays, the clamp uses this request snapshot safely', async () => {
    const cases: Array<readonly [unknown, number]> = [[undefined, 100], [30, 30], [500, 100], ...INVALID_MAX_TOKENS.map((v): readonly [unknown, number] => [v, 100])];
    for (const [raw, expected] of cases) {
      const { control, h } = await withPendingRetry();
      try {
        const first = structuredClone(control.ops('model.call')[0]!.input);
        const event = contextEvent(h, 'root', raw);
        await h.controller.onContext(event);
        expect(event.options.maxTokens, String(raw)).toBe(expected);
        expect(control.ops('model.call'), String(raw)).toHaveLength(1);
        expect(control.ops('model.call')[0]!.input).toEqual(first);
        expect(first).toMatchObject({ requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 500 });
        expect(h.controller.inspect.pendingRetry.size).toBe(0);
      } finally { control.restore(); h.dispose(); }
    }
    // Replacing the whole options object while the retry hook awaits keeps the snapshot target and the single observation.
    const retryReplaced = await withPendingRetry();
    try {
      const event = contextEvent(retryReplaced.h, 'root', 500);
      const snapshot = event.options;
      const pending = retryReplaced.h.controller.onContext(event);
      event.options = { maxTokens: 2 };
      await pending;
      expect(retryReplaced.control.ops('model.call')).toHaveLength(1);
      expect(snapshot.maxTokens).toBe(100);
      expect(event.options.maxTokens).toBe(2);
    } finally { retryReplaced.control.restore(); retryReplaced.h.dispose(); }
    // A different identity (model) is a new admission with its own observation.
    const { control, h } = await withPendingRetry();
    try {
      const event: ContextEvent = { sessionID: 'root', agent: 'coordinator', model: { providerID: 'p', id: 'm2' }, messages: h.requestMessages('root'), options: { maxTokens: 20 } };
      await h.controller.onContext(event);
      expect(control.ops('model.call')).toHaveLength(2);
      expect(control.ops('model.call')[1]!.input).toMatchObject({ model: 'm2', requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 20 });
      expect(control.ops('model.call')[0]!.input).toMatchObject({ engineMaxTokens: 500 });
      expect(event.options.maxTokens).toBe(20);
    } finally { control.restore(); h.dispose(); }
  });

  it('M04 step.ended/step.failed forward legal cache read/write independently; illegal values, unknown keys and secrets never leave', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    const messageEvents = () => control.ops('model.event').map(c => c.input).filter(e => e.kind === 'message' && e.completed !== undefined);
    try {
      const steps: Array<[unknown, Record<string, unknown>]> = [
        [{ read: 0, write: 0 }, { cache: { read: 0, write: 0 } }],
        [{ read: 12, write: 3, extra: 7, note: SECRET }, { cache: { read: 12, write: 3 } }],
        [{ read: -1, write: 2 }, { cache: { write: 2 } }],
        [{ read: 4, write: 1.5 }, { cache: { read: 4 } }],
        [{ read: Number.MAX_SAFE_INTEGER + 1, write: '9' }, {}],
        [{ read: SECRET }, {}],
        [[1, 2], {}],
        [null, {}],
        ['cache', {}]
      ];
      let n = 0;
      for (const [cache, expected] of steps) {
        n++;
        await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: `a${n}`, finish: 'stop', tokens: { input: 1, output: 2, reasoning: 3, cache, secret: SECRET } }, { created: 100 + n });
        await settle();
        expect(messageEvents().at(-1), JSON.stringify(cache)).toEqual({ kind: 'message', messageID: `a${n}`, completed: 100 + n, finish: 'stop', tokens: { input: 1, output: 2, reasoning: 3, ...expected } });
      }
      await h.event('session.step.failed', { sessionID: 'root', assistantMessageID: 'f1', error: { type: 'provider', status: 503, message: SECRET }, tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 7, extra: SECRET } } }, { created: 500 });
      await settle();
      expect(messageEvents().at(-1)).toEqual({ kind: 'message', messageID: 'f1', completed: 500, errorName: 'APIError', statusCode: 503, tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 7 } } });
      // A cache getter is read once: a value that changes after validation never reaches the event.
      let reads = 0;
      const getterCache = { get read() { reads++; return reads === 1 ? 7 : SECRET; } };
      await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'getter', finish: 'stop', tokens: { input: 1, output: 2, reasoning: 3, cache: getterCache } }, { created: 700 });
      await settle();
      expect(messageEvents().at(-1)).toEqual({ kind: 'message', messageID: 'getter', completed: 700, finish: 'stop', tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 7 } } });
      expect(JSON.stringify(control.calls)).not.toContain(SECRET);
      // Invalid observable counters still drop the whole tokens object, cache included.
      await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'bad', finish: 'stop', tokens: { input: 'x', output: 2, reasoning: 3, cache: { read: 1 } } }, { created: 600 });
      await settle();
      expect(messageEvents().at(-1)).toEqual({ kind: 'message', messageID: 'bad', completed: 600, finish: 'stop' });
      expect(JSON.stringify(control.calls)).not.toContain(SECRET);
    } finally { control.restore(); h.dispose(); }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// V19 Batch 4a: decisionLine context_pressure rendering (background and synchronous paths).

describe('V19 Batch 4a plugin decisionLine context pressure token', () => {
  const fact = { role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
  const base = { remainingMs: 760_000, turnMs: 785_000, dispatches: { 'domain-solver': 1 }, packaged: false };
  const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×1, packaged=no';
  async function render(decisionFacts: unknown) {
    const control = mockControl(call => {
      if (call.operation === 'chat.message') return { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] };
      if (call.operation === 'tool.after') return { syncDisplay: { callID: 'call', ...fact, decisionFacts } };
      return {};
    });
    const h = createPluginHarness();
    try {
      const text = (await h.prompt({ sessionID: 'root', messageID: 'notice', text: '' })).split('\n\n').at(-1)!;
      const after = await h.toolAfter({ tool: 'task', sessionID: 'root', callID: 'call', output: 'native', metadata: {} });
      return { text, after: after.output };
    } finally { control.restore(); h.dispose(); }
  }

  it('T4a-11 renders the fixed key/value token on background and sync paths, omitting null subkeys', async () => {
    const full = await render({ ...base, contextPressure: { promptTokens: 96_000, contextLimit: 128_000, ratio: 0.75, effectiveMaxTokens: 1024, recommendFreshSession: true } });
    const expectedFull = `${line}, context_pressure=true(prompt=96000,limit=128000,ratio=0.75,max_tokens=1024,recommend_fresh_session=true)`;
    expect(full.text.endsWith('\n' + expectedFull)).toBe(true);
    expect(full.after.endsWith('\n' + expectedFull)).toBe(true);

    const lowCap = await render({ ...base, contextPressure: { promptTokens: null, contextLimit: null, ratio: null, effectiveMaxTokens: 1024, recommendFreshSession: true } });
    const expectedLow = `${line}, context_pressure=true(max_tokens=1024,recommend_fresh_session=true)`;
    expect(lowCap.text.endsWith('\n' + expectedLow)).toBe(true);
    expect(lowCap.after.endsWith('\n' + expectedLow)).toBe(true);

    const ratioOnly = await render({ ...base, contextPressure: { promptTokens: 96_000, contextLimit: 128_000, ratio: 0.74999, effectiveMaxTokens: null, recommendFreshSession: true } });
    const expectedRatio = `${line}, context_pressure=true(prompt=96000,limit=128000,ratio=0.75,recommend_fresh_session=true)`;
    expect(ratioOnly.text.endsWith('\n' + expectedRatio)).toBe(true);
    expect(ratioOnly.after.endsWith('\n' + expectedRatio)).toBe(true);
  });

  it('T4a-11 is character-for-character unchanged without a trigger and never echoes illegal values or free text', async () => {
    const absent = await render(base);
    expect(absent.text.endsWith('\n' + line)).toBe(true);
    expect(absent.after.endsWith('\n' + line)).toBe(true);

    const notAdvisory = await render({ ...base, contextPressure: { promptTokens: 96_000, contextLimit: 128_000, ratio: 0.75, effectiveMaxTokens: 1024, recommendFreshSession: false } });
    expect(notAdvisory.text.endsWith('\n' + line)).toBe(true);
    expect(notAdvisory.after.endsWith('\n' + line)).toBe(true);

    const SECRET = 'fictional-plugin-context-secret-0123456789';
    const illegal = await render({ ...base, contextPressure: { promptTokens: -1, contextLimit: 0, ratio: 'evil', effectiveMaxTokens: 1.5, recommendFreshSession: true, note: SECRET } });
    const expectedIllegal = `${line}, context_pressure=true(recommend_fresh_session=true)`;
    expect(illegal.text.endsWith('\n' + expectedIllegal)).toBe(true);
    expect(illegal.after.endsWith('\n' + expectedIllegal)).toBe(true);
    expect(illegal.text).not.toContain(SECRET);
    expect(illegal.after).not.toContain(SECRET);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// V26 §2.3: the hypothesis cadence token of the decision line, on the prompt, synthetic and synchronous paths.

describe('V26 plugin decisionLine hypothesis cadence token', () => {
  const fact = { role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
  const base = { remainingMs: 760_000, turnMs: 785_000, dispatches: { 'domain-solver': 1 }, packaged: false };
  const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×1, packaged=no';
  /** The fact block of every display path, for one set of facts. */
  async function render(decisionFacts: unknown) {
    const control = mockControl(call => call.operation === 'chat.message' ? { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] }
      : call.operation === 'tool.after' ? { syncDisplay: { callID: 'call', ...fact, decisionFacts } } : call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      const prompt = (await h.prompt({ sessionID: 'root', messageID: 'notice', text: '', record: false })).split('\n\n').at(-1)!;
      const sync = (await h.toolAfter({ tool: 'task', sessionID: 'root', callID: 'call', output: 'native', metadata: {} })).output;
      const event = await h.synthetic({ sessionID: 'root', messageID: 'syn', text: backgroundResult({ sessionID: 'child', state: 'completed', description: '[ctf:ref-1]' }), model: MODEL });
      const synthetic = contentText(event.messages.at(-1)!.content);
      return { prompt, sync, synthetic };
    } finally { control.restore(); h.dispose(); }
  }

  it.each([
    [0, false], [3, false], [0, true], [Number.MAX_SAFE_INTEGER, true]
  ])('renders %i/%s identically on all three paths, between the checkpoint and the context pressure, outside the JSON', async (experimentsSinceHypothesis, hypothesisWritten) => {
    const token = `, experiments_since_hypothesis=${experimentsSinceHypothesis}, hypothesis_written=${hypothesisWritten}`;
    for (const [path, text] of Object.entries(await render({ ...base, experimentsSinceHypothesis, hypothesisWritten }))) {
      expect(text.endsWith(`\n${line}${token}`), path).toBe(true);
      expect(text, path).toContain(JSON.stringify(path === 'sync' ? { callID: 'call', ...fact } : { ref: 'ref', ...fact }));
      expect(text, path).not.toMatch(/experimentsSinceHypothesis|hypothesisWritten/);
    }
    const full = await render({ ...base, experimentsSinceHypothesis, hypothesisWritten, checkpointReason: 'turn_model_calls', heavyReasoningSteps: 2,
      contextPressure: { promptTokens: null, contextLimit: null, ratio: null, effectiveMaxTokens: 1024, recommendFreshSession: true } });
    for (const [path, text] of Object.entries(full))
      expect(text.endsWith(`\n${line}, checkpoint=turn_model_calls, heavy_reasoning_steps=2${token}, context_pressure=true(max_tokens=1024,recommend_fresh_session=true)`), path).toBe(true);
  });

  it('a missing or illegal half drops the whole pair and leaves the line character for character unchanged', async () => {
    const MARKER = 'fictional-cadence-marker-0123456789';
    // NaN and Infinity do not survive the JSON transport, so the formatter itself is checked for every value.
    const numbers: unknown[] = [undefined, null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '2', MARKER, true];
    const flags: unknown[] = [undefined, null, 0, 1, 'true', MARKER];
    const pairs = [...numbers.map(n => ({ experimentsSinceHypothesis: n, hypothesisWritten: true })), ...flags.map(w => ({ experimentsSinceHypothesis: 2, hypothesisWritten: w }))];
    const plain = syncText({ decisionFacts: base });
    expect(plain.endsWith(`\n${line}`)).toBe(true);
    for (const pair of pairs) {
      const decisionFacts = { ...base, ...pair } as DecisionFacts;
      expect(syncText({ decisionFacts }), String(Object.values(pair))).toBe(plain);
      expect(completionText({ ref: 'ref', ...fact, decisionFacts }).endsWith(`\n${line}`), String(Object.values(pair))).toBe(true);
    }
    for (const pair of [{ experimentsSinceHypothesis: 2 }, { hypothesisWritten: true }, { experimentsSinceHypothesis: MARKER, hypothesisWritten: MARKER }])
      for (const [path, text] of Object.entries(await render({ ...base, ...pair }))) {
        expect(text.endsWith(`\n${line}`), path).toBe(true);
        expect(text, path).not.toContain(MARKER);
      }
  });

  const HALF_TOKEN = ', first_turn_half_elapsed_no_candidate=true';
  it('V26.2: renders the first-turn half-elapsed fact identically on all three paths, after the cadence and before the context pressure', async () => {
    const cadence = { experimentsSinceHypothesis: 3, hypothesisWritten: false }, cadenceToken = ', experiments_since_hypothesis=3, hypothesis_written=false';
    const contextPressure = { promptTokens: null, contextLimit: null, ratio: null, effectiveMaxTokens: 1024, recommendFreshSession: true };
    for (const [extra, tokens] of [
      [{}, HALF_TOKEN],
      [{ ...cadence, contextPressure }, `${cadenceToken}${HALF_TOKEN}, context_pressure=true(max_tokens=1024,recommend_fresh_session=true)`]
    ] as const)
      for (const [path, text] of Object.entries(await render({ ...base, ...extra, firstTurnHalfElapsedNoCandidate: true }))) {
        expect(text.endsWith(`\n${line}${tokens}`), path).toBe(true);
        expect(text, path).toContain(JSON.stringify(path === 'sync' ? { callID: 'call', ...fact } : { ref: 'ref', ...fact }));
        expect(text, path).not.toContain('firstTurnHalfElapsedNoCandidate');
      }
  });

  it('V26.2: anything but a strict true leaves the line character for character unchanged and is never echoed', async () => {
    const MARKER = 'fictional-half-elapsed-marker-0123456789';
    // As above, NaN and Infinity are checked on the formatter because the JSON transport would turn them into null.
    const illegal: unknown[] = [undefined, false, null, 0, 1, 'true', Number.NaN, Number.POSITIVE_INFINITY, { value: MARKER }, MARKER];
    const completion = { ref: 'ref', ...fact };
    for (const value of illegal) {
      const decisionFacts = { ...base, firstTurnHalfElapsedNoCandidate: value } as DecisionFacts;
      expect(syncText({ decisionFacts }), String(value)).toBe(syncText({ decisionFacts: base }));
      expect(completionText({ ...completion, decisionFacts }), String(value)).toBe(completionText({ ...completion, decisionFacts: base }));
    }
    const plain = await render(base);
    for (const value of [false, 1, 'true', { value: MARKER }, MARKER]) expect(await render({ ...base, firstTurnHalfElapsedNoCandidate: value }), String(value)).toEqual(plain);
  });
});
