import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { ControlDenied, type ControlService, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { MAX_BODY_BYTES, startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { createExtensionHarness } from './helpers/pi-extension-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createNativeFixture, holdingTarget } from './helpers/native-dispatch-fixture.js';
import { createControlHarness, messageOf, buildControlService } from './helpers/control-service-harness.js';
import { deferred } from './helpers/async-utils.js';
import { internalsOf } from './helpers/control-service-internals.js';

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.useRealTimers(); } });
function materials(id: string) { const dir = join(temp.tempDir('control-contract-'), id, 'materials'); mkdirSync(dir, { recursive: true }); return dir; }

/** SDK stand-in: session.get answers from a table, nothing else is needed without a model. */
function fakeService(sessions: Record<string, { parentID?: string; agent?: string }>, options: {
  messages?: (input: { sessionID: string }) => Promise<{ data: [] }>;
  expiresAt?: number;
} = {}) {
  const client = { session: {
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, ...sessions[sessionID] } }),
    children: async () => ({ data: [] }), messages: async (input: { sessionID: string }) => {
      const response = await (options.messages?.(input) ?? Promise.resolve({ data: [] }));
      if (input.sessionID !== 'root') return response;
      return { data: [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: service.audit.filter(r => r.op === 'dispatch.register').flatMap(r => {
        const d = r.detail as { role: string; callID: string };
        const child = Object.keys(sessions).find(id => sessions[id]?.parentID === 'root' && sessions[id]?.agent === d.role);
        return child ? [{ type: 'tool', tool: 'task', callID: d.callID, state: { metadata: { sessionId: child } } }] : [];
      }) }] };
    }, abort: async () => ({ data: true })
  } };
  const service = buildControlService({ client: client as never, budget: { maxModelCalls: 10, maxObservableTokens: 1000 },
    expiresAt: options.expiresAt ?? Date.now() + 60000, workdir: '/nonexistent', skillRoot: '/nonexistent', challenges: [{ id: 'C-fixture', title: null, target: null, reachability: null, materials: [], materialsDir: materials('C-fixture') }] });
  service.bindRoot('root');
  // C tests exercise identity/budget independently; provide required G declarations before fresh dispatch.
  const handle = service.handle.bind(service);
  service.handle = async (id, op, input) => {
    const b = input as { tool?: string; args?: { subagent_type?: string; task_id?: string } };
    if (id === 'root' && op === 'tool.before' && b.tool === 'task' && !b.args?.task_id &&
        ['recon', 'domain-solver', 'engineer', 'verifier'].includes(b.args?.subagent_type ?? '')) {
      // A duplicate while pending must still reach C's original assertion.
      let version:string|undefined;
      if(b.args!.subagent_type==='verifier'&&![...service.bindings.values()].some(v=>v.role==='engineer')){
        sessions['d-engineer']={parentID:'root',agent:'engineer'};
        await handle('root','tool.execute',{tool:'challenge.assign',args:{role:'engineer',challenge:'C-fixture'}});
        await handle('root','tool.before',{tool:'task',callID:'d-engineer',args:{subagent_type:'engineer',background:true}});
        await handle('root','tool.after',{tool:'task',callID:'d-engineer',metadata:{sessionId:'d-engineer'},output:'running'});
        await handle('d-engineer','chat.message',{agent:'engineer'});
      const engineer=[...service.bindings.values()].find(b=>b.role==='engineer')!.sessionID;
      await service.handle(engineer,'tool.execute',{tool:'workspace.write',callID:'d-input-write',args:{path:'work/d-input',content:'x'}});
      const a=await service.handle(engineer,'tool.execute',{tool:'artifact.publish',callID:'d-input-publish',args:{source:'file',path:'work/d-input'}}) as {ref:string};
      const p=await service.handle(engineer,'tool.execute',{tool:'package.publish',callID:'d-package-publish',args:{candidate:{ref:a.ref,start:0,end:1},files:[],extraction:'all',premises:[]}}) as {version:string};
      version=p.version;
      }
      try { await handle(id, 'tool.execute', { tool: 'challenge.assign', args: { role: b.args!.subagent_type, challenge: 'C-fixture',...(version?{version}:{}) } }); }
      catch (error) { if (!(error instanceof Error) || !error.message.startsWith('denied: dispatch')) throw error; }
    }
    return handle(id, op, input);
  };
  return service;
}
const task = (role: string, extra: object = {}) => ({ tool: 'task', callID: `call-${Math.random()}`, args: { subagent_type: role,...(role==='verifier'?{background:true}:{}), ...extra } });


/** Aborts while the solver's call is being registered, before anything listens for the signal. */
const abortOnRegistered = (callID: string, abort: AbortController) => (record: { sessionID: string; op: string; detail?: unknown }) => {
  if (record.sessionID === 'solver' && record.op === 'tool.registered' &&
      (record.detail as { callID?: string } | undefined)?.callID === callID) abort.abort();
};

describe('model admission after an in-flight usage query', () => {
  it.each([
    { action: 'stop', reason: 'denied: run stopped' },
    { action: 'revoke', reason: 'denied: session revoked' },
    { action: 'expire', reason: 'denied: binding lapsed' },
    { action: 'active', reason: undefined }
  ] as const)('$action: rechecks validity before spending a call', async ({ action, reason }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'));
    const started = deferred();
    const release = deferred();
    try {
      const expiresAt = Date.now() + 60000;
      const service = fakeService({ child: { parentID: 'root', agent: 'recon' } }, {
        expiresAt,
        messages: async ({ sessionID }) => {
          if (sessionID === 'child') {
            started.resolve();
            await release.promise;
          }
          return { data: [] }; // zero usage and ample budget: only validity may refuse admission
        }
      });
      await service.handle('root', 'model.call', { agent: 'coordinator' });
      await service.handle('root', 'tool.before', task('recon'));
      await service.handle('child', 'chat.message', { agent: 'recon' });
      const admittedBefore = service.admitted;
      const pending = service.handle('child', 'model.call', { agent: 'recon' });
      await started.promise;
      expect(service.admitted).toBe(admittedBefore);
      expect(service.audit.filter(r => r.sessionID === 'child' && r.op === 'model.call')).toEqual([]);

      if (action === 'stop') await service.stopAll('deadline');
      if (action === 'revoke') await service.revoke('child');
      if (action === 'expire') vi.setSystemTime(expiresAt); // expiry is inclusive
      release.resolve();

      if (reason) {
        await expect(pending).rejects.toThrow(reason);
        expect(service.admitted).toBe(admittedBefore);
        expect(service.audit.filter(r => r.sessionID === 'child' && r.op === 'model.call'))
          .toEqual([expect.objectContaining({ allow: false, reason })]);
      } else {
        await expect(pending).resolves.toEqual({ maxOutputTokens: 1000, admitNo: 2, role: 'recon' });
        expect(service.admitted).toBe(admittedBefore + 1);
        expect(service.audit.filter(r => r.sessionID === 'child' && r.op === 'model.call'))
          .toEqual([expect.objectContaining({ allow: true, detail: { maxOutputTokens: 1000, admitNo: 2, role: 'recon', hostProjectionBytes: 0, observedProvider: null, observedModel: null } })]);
      }
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  });
});

it('a failed context.prepare denies model calls until a later projection succeeds', async () => {
  const f = createNativeFixture(temp, { runId: 'projection' });
  await f.dispatch('s');
  const model = () => f.c.handle('s', 'model.call', { agent: 'domain-solver' });
  await expect(f.c.handle('s', 'context.prepare', { placement: 'synthetic-unknown' })).rejects.toThrow('context placement');
  await expect(model()).rejects.toThrow('context projection unavailable');
  await f.prepare('s', 'compacting');
  await expect(model()).resolves.toMatchObject({ role: 'domain-solver' });
});

it('fails closed when the usage query before an admission fails', async () => {
  const service = fakeService({}, { messages: async () => { throw new Error('synthetic usage failure'); } });
  await expect(service.handle('root', 'model.call', { agent: 'coordinator' })).rejects.toThrow('denied: usage unavailable');
  expect(service.admitted).toBe(0);
});

describe('control service permission layer', () => {
  it('refuses task from a non-coordinator even when visibility would allow it', async () => {
    const service = fakeService({ child: { parentID: 'root', agent: 'recon' } });
    await service.handle('root', 'tool.before', task('recon'));
    await service.handle('child', 'chat.message', { agent: 'recon' });
    expect(service.bindings.get('child')?.role).toBe('recon');
    await expect(service.handle('child', 'tool.before', task('verifier'))).rejects.toThrow('denied: tool not permitted');
    await expect(service.handle('child', 'tool.before', { tool: 'bash', callID: 'c', args: {} })).rejects.toThrow('denied: tool not permitted');
  });

  it('allows one pending dispatch per parent and role until it is consumed', async () => {
    const service = fakeService({ c1: { parentID: 'root', agent: 'recon' } });
    await service.handle('root', 'tool.before', task('recon'));
    await expect(service.handle('root', 'tool.before', task('recon'))).rejects.toThrow('denied: dispatch');
    await service.handle('root', 'tool.before', task('verifier')); // other roles are not limited
    await service.handle('c1', 'chat.message', { agent: 'recon' }); // consumes the recon dispatch
    await service.handle('root', 'tool.before', task('recon'));
  });

  it.each([true, false, undefined])('inherits creation background %s only when omitted, retaining explicit choices', async (created) => {
    const service = fakeService({ child: { parentID: 'root', agent: 'recon' }, late: { parentID: 'root', agent: 'recon' }, foreign: { parentID: 'root', agent: 'strategy' } });
    const create = task('recon', created === undefined ? {} : { background: created });
    expect(await service.handle('root', 'tool.before', create)).toMatchObject({ taskBackground: created === true });
    await expect(service.handle('late', 'chat.message', { agent: 'recon' })).rejects.toThrow('unbound session');
    await service.handle('root', 'tool.after', { tool: 'task', callID: create.callID, metadata: { sessionId: 'child' } });
    await service.handle('child', 'chat.message', { agent: 'recon' });
    if (created === true) {
      const execution = service.executionSnapshot()[0]!;
      await service.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'notice', parts: [{ type: 'text', synthetic: true,
        text: `<task id="child" state="completed">\n<summary>Background task completed: [ctf:${execution.ref}]</summary></task>` }] });
    }
    const finish = async (callID: string, background: boolean) => {
      if (background) {
        const e = service.executionSnapshot().find(e => e.callID === callID)!;
        await service.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'notice-' + callID, parts: [{ type: 'text', synthetic: true,
          text: `<task id="child" state="completed">\n<summary>Background task completed: [ctf:${e.ref}]</summary></task>` }] });
      } else await service.handle('root', 'tool.after', { tool: 'task', callID, metadata: { parentSessionId: 'root', sessionId: 'child' } });
    };
    for (const explicit of [undefined, true, false, undefined]) {
      const resume = task('recon', { task_id: 'child', ...(explicit === undefined ? {} : { background: explicit }), prompt: 'current instruction' });
      const effective = explicit ?? (created === true);
      expect(await service.handle('root', 'tool.before', resume)).toMatchObject({ allowed: true, taskBackground: effective });
      expect(service.executionSnapshot().find(e => e.callID === resume.callID)?.mode).toBe(effective ? 'background' : 'sync');
      await finish(resume.callID, effective);
    }
    await expect(service.handle('root', 'tool.before', task('strategy', { task_id: 'child' }))).rejects.toThrow('dispatch');
    // A resume that only omits or mismatches subagent_type names the original role instead of reading as an ownership failure.
    await expect(service.handle('root', 'tool.before', task('recon', { task_id: 'child', subagent_type: undefined }))).rejects.toThrow('must include subagent_type when resuming with task_id; this task was created as recon');
    await expect(service.handle('root', 'tool.before', task('recon', { task_id: 'child', subagent_type: undefined, background: true }))).rejects.toThrow('this task was created as recon');
    await expect(service.handle('root', 'tool.before', task('domain-solver', { task_id: 'child' }))).rejects.toThrow('task_id was created as recon');
    await expect(service.handle('root', 'tool.before', task('recon', { task_id: 'foreign' }))).rejects.toThrow('task id not owned');
    await expect(service.handle('root', 'tool.before', task('recon', { task_id: 'missing' }))).rejects.toThrow('dispatch');
    service.bindings.set('unrecorded', { ...service.bindings.get('child')!, sessionID: 'unrecorded' });
    await expect(service.handle('root', 'tool.before', task('recon', { task_id: 'unrecorded' }))).rejects.toThrow('dispatch');
    await expect(service.handle('root', 'tool.before', task('recon', { task_id: 'child', background: 'true' }))).rejects.toThrow('dispatch');
    await service.stopAll('cleanup');
  });

  it('preserves unconsumed pending dispatches across parent admission', async () => {
    const service = fakeService({});
    await service.handle('root', 'tool.before', task('recon'));
    await expect(service.handle('root', 'tool.before', task('recon'))).rejects.toThrow('denied: dispatch'); // same round: still refused
    await service.handle('root', 'model.call', { agent: 'coordinator' });
    expect(service.audit.some(r => r.op === 'dispatch.release')).toBe(false);
    await expect(service.handle('root', 'tool.before', task('recon'))).rejects.toThrow('denied: dispatch');
  });

  it('budget refusal stops the run and clears pending without granting another dispatch', async () => {
    const service = fakeService({});
    internalsOf(service).options.budget.maxModelCalls = 0;
    await service.handle('root', 'tool.before', task('recon'));
    await expect(service.handle('root', 'model.call', {})).rejects.toThrow('budget denied');
    expect(service.stopReason).toBe('budget');
    await expect(service.handle('root', 'tool.before', task('recon'))).rejects.toThrow('run stopped');
  });

  it('refuses a session that was never dispatched and refuses task_id of a foreign session', async () => {
    const service = fakeService({ stray: { parentID: 'root', agent: 'recon' } });
    await expect(service.handle('stray', 'chat.message', { agent: 'recon' })).rejects.toThrow('denied: unbound session');
    await expect(service.handle('stray', 'model.call', {})).rejects.toThrow('denied: unbound session');
    await expect(service.handle('root', 'tool.before', task('recon', { task_id: 'stray' }))).rejects.toThrow('denied: dispatch');
  });
});

describe('plugin denies when the control service cannot answer', () => {
  const facts = () => ({ requestKind: 'primary' as const, attempt: 0, providerID: 'p', modelID: 'm', messageID: 'msg_u1', requestMessageIDs: ['msg_u1'], engineMaxTokens: 1000, requestMaxTokensObserved: 1000 });
  const extensionFor = async (controlUrl: string, controlToken: string, options: { tools?: string[]; requestTimeoutMs?: number } = {}) => {
    const h = await createExtensionHarness(temp, { controlUrl, controlToken, tools: options.tools ?? [], ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}) });
    await h.start('root', 'coordinator'); h.assistant('root', 'msg_a1');
    return h;
  };
  const context = (h: Awaited<ReturnType<typeof extensionFor>>) => h.gate.beforeModelCall('root', facts());

  it('rejects a wrong transport credential and accepts the right one', async () => {
    const rpc = await startControlRpc(async () => ({ maxOutputTokens: 500, admitNo: 1 }));
    try {
      const wrong = await extensionFor(rpc.url, 'x'.repeat(48));
      await expect(context(wrong)).rejects.toThrow('denied');
      const right = await extensionFor(rpc.url, rpc.token);
      await expect(context(right)).resolves.toEqual({ admitNo: 1, maxOutputTokens: 500 });
    } finally { await rpc.close(); }
  });

  it('refuses bad credentials, routes and session ids before the handler runs', async () => {
    const handler = vi.fn(async () => 'handled');
    const rpc = await startControlRpc(handler);
    const send = async (o: { authorization?: string; method?: string; path?: string; sessionID?: string } = {}) => (await fetch(new URL(o.path ?? '/control', rpc.url), {
      method: o.method ?? 'POST', headers: o.authorization === '' ? {} : { authorization: o.authorization ?? `Bearer ${rpc.token}` },
      body: JSON.stringify({ sessionID: o.sessionID ?? 'root', operation: 'op' }) })).status;
    try {
      // `Digest ` is as long as `Bearer `, so only the scheme check can refuse it.
      for (const authorization of ['', `Bearer ${'0'.repeat(rpc.token.length)}`, 'Bearer short', `Digest ${rpc.token}`]) expect(await send({ authorization }), authorization).toBe(401);
      expect(await send({ path: '/other' })).toBe(404);
      expect(await send({ method: 'PUT' })).toBe(404);
      for (const sessionID of ['', 'a/b', 'x'.repeat(129)]) expect(await send({ sessionID }), sessionID).toBe(403);
      const oversized = await fetch(rpc.url, { method: 'POST', headers: { authorization: `Bearer ${rpc.token}` }, body: 'x'.repeat(MAX_BODY_BYTES + 1) });
      expect(oversized.status).toBe(413);
      expect(handler).not.toHaveBeenCalled();
      expect(await send()).toBe(200);
    } finally { await rpc.close(); }
  });

  it('rejects when the service never replies, is unreachable, or replies with something unusable', async () => {
    const silent = await startControlRpc(() => new Promise(() => undefined));
    try {
      const h = await extensionFor(silent.url, silent.token, { requestTimeoutMs: 200 });
      await expect(context(h)).rejects.toThrow('denied');
      const verdict = await h.approve('root', 'read', 'c', {});
      expect(verdict).toMatchObject({ block: true, reason: expect.stringContaining('denied') });
    } finally { await silent.close(); }
    const garbage = await startControlRpc(async () => 'not an admission');
    try {
      await expect(context(await extensionFor(garbage.url, garbage.token))).rejects.toThrow('denied: control reply');
    } finally { await garbage.close(); }
    // An admission without a positive admitNo is no admission either.
    const partial = await startControlRpc(async () => ({ maxOutputTokens: 500 }));
    try {
      await expect(context(await extensionFor(partial.url, partial.token))).rejects.toThrow('denied: control reply');
    } finally { await partial.close(); }
    const gone = await extensionFor(silent.url, silent.token);
    await expect(context(gone)).rejects.toThrow('denied');
  });
});

const message = (id: string, input = 400, output = 150, reasoning = 50) => ({ info: {
  id, sessionID: 'root', role: 'assistant', tokens: { input, output, reasoning }, time: { completed: 1 }
} });

describe('retained usage evidence', () => {
  it('retains usage by SDK message identity across abort, rereads and a new message', async () => {
    const service = fakeService({});
    service.observeUsage('root', [message('m1')]);
    const aborted = { info: { ...message('m1', 0, 0, 0).info, error: { name: 'MessageAbortedError' } } };
    service.observeUsage('root', [aborted]);
    service.observeUsage('root', [aborted]);
    expect(service.observed).toBe(600);
    expect(service.usageSnapshot().total).toMatchObject({ input: 400, output: 150, reasoning: 50, incomplete: true });
    service.observeUsage('root', [aborted, message('m2', 100, 0, 0)]);
    expect(service.observed).toBe(700);
    // Mutation of a snapshot must not change the ledger.
    service.usageSnapshot().sessions.root!.input = 0;
    expect(service.observed).toBe(700);
    expect(() => service.observeUsage('foreign', [message('m1')])).toThrow();
  });

  it('marks missing usage, including completed messages, while accepting reported zero', () => {
    const missing = { info: { id: 'missing', sessionID: 'root', role: 'assistant', time: { completed: 1 } } };
    const service = fakeService({});
    service.observeUsage('root', [missing]);
    expect(service.usageSnapshot().total).toMatchObject({ availability: 'unavailable', incomplete: true });
    service.observeUsage('root', [missing, message('known')]);
    expect(service.usageSnapshot().total).toMatchObject({ availability: 'reported', input: 400, incomplete: true });
    const zero = fakeService({});
    zero.observeUsage('root', [message('zero', 0, 0, 0)]);
    expect(zero.usageSnapshot().total).toMatchObject({ availability: 'reported', incomplete: false, input: 0 });
    zero.observeUsage('root', [{ info: { role: 'assistant', tokens: { input: 9, output: 0, reasoning: 0 }, time: { completed: 1 } } }]);
    expect(zero.usageSnapshot().total).toMatchObject({ input: 0, incomplete: true });
  });

  it('retains an earlier session observation when a later SDK read fails and denies the threshold', async () => {
    const service = fakeService({ child: { parentID: 'root', agent: 'recon' } });
    await service.handle('root', 'tool.before', task('recon'));
    await service.handle('child', 'chat.message', {});
    const options = internalsOf(service).options;
    options.client.session.messages = (async ({ sessionID }: { sessionID: string }) => {
      if (sessionID === 'child') throw new Error('usage read failed');
      return { data: [message('m1', 1000, 0, 0)] };
    }) as never;
    await expect(service.checkBudget()).rejects.toThrow('usage read failed');
    expect(service.observed).toBe(1000);
    expect(service.usageSnapshot().total.incomplete).toBe(true);
    options.client.session.messages = async () => ({ data: [] });
    await expect(service.handle('root', 'model.call', {})).rejects.toThrow('budget denied');
    expect(service.admitted).toBe(0);
  });
});

describe('abort evidence', () => {
  it('records enumeration and revoke failures without claiming successful abort', async () => {
    const service = fakeService({ child: { parentID: 'root', agent: 'recon' } });
    await service.handle('root', 'tool.before', task('recon'));
    await service.handle('child', 'chat.message', {});
    const session = internalsOf(service).options.client.session;
    const attempted: string[] = [];
    session.abort = async ({ sessionID }: { sessionID: string }) => { attempted.push(sessionID); if (sessionID === 'child') throw new Error('abort refused'); return { data: true }; };
    session.children = async () => { throw new Error('enumeration failed'); };
    await service.revoke('child');
    expect(service.audit).toContainEqual(expect.objectContaining({ op: 'aborted', sessionID: 'child', allow: false, detail: expect.stringContaining('abort refused') }));
    await service.stopAll('test');
    expect(attempted).toContain('root');
    expect(service.audit).toContainEqual(expect.objectContaining({ op: 'stop_enumerated', allow: false }));
    expect(service.audit.filter(r => r.op === 'aborted' && r.allow).every(r => r.sessionID !== 'child')).toBe(true);
  });
});

describe('usage SDK edge cases', () => {
  it('marks disappearing messages and malformed tokens incomplete without losing known consumption', () => {
    const service = fakeService({});
    service.observeUsage('root', [message('m')]);
    service.observeUsage('root', []);
    expect(service.usageSnapshot().total).toMatchObject({ input: 400, incomplete: true });
    service.observeUsage('root', [message('bad', Number.NaN, 0, 0)]);
    expect(service.usageSnapshot().total).toMatchObject({ input: 400, incomplete: true });
  });
  it('allows an in-progress reading to become complete when the SDK reports completion', () => {
    const service = fakeService({});
    service.observeUsage('root', [{ info: { ...message('m').info, time: {} } }]);
    expect(service.usageSnapshot().total.incomplete).toBe(true);
    service.observeUsage('root', [message('m')]);
    expect(service.usageSnapshot().total.incomplete).toBe(false);
  });
});


// G-V1: explicit declarations; unlike the C fixtures these tests never auto-declare.
describe('G-V1 cross-round challenge binding', () => {
  function fixture(get?: (id: string) => Promise<{ parentID?: string; agent?: string }>) {
    const sessions: Record<string, { parentID?: string; agent?: string }> = { child: { parentID: 'root', agent: 'recon' } };
    const client = { session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: get ? await get(sessionID) : sessions[sessionID] }),
      messages: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root' ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: service.audit.filter(r => r.op === 'dispatch.register').map(r => ({ type: 'tool', tool: 'task', callID: (r.detail as { callID: string }).callID, state: { metadata: { sessionId: 'child' } } })) }] : [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true })
    } };
    const service = buildControlService({ client: client as never, budget: { maxModelCalls: 100, maxObservableTokens: 1000 },
      expiresAt: Date.now() + 60000, workdir: '/nonexistent', skillRoot: '/nonexistent',
      challenges: ['X', 'Y'].map(id => ({ id, title: null, target: null, reachability: null, materials: [], materialsDir: materials(id) })) });
    service.bindRoot('root');
    return service;
  }
  const assign = (s: ControlService, challenge = 'X', role = 'recon', id = 'root') =>
    s.handle(id, 'tool.execute', { tool: 'challenge.assign', args: { challenge, role } });
  const unassign = (s: ControlService, role = 'recon', id = 'root') =>
    s.handle(id, 'tool.execute', { tool: 'challenge.unassign', args: { role } });
  const dispatch = (s: ControlService, extra = {}) => s.handle('root', 'tool.before', task('recon', extra));
  const bind = (s: ControlService) => s.handle('child', 'chat.message', { agent: 'recon' });
  const topic = (s: ControlService) => (s.bindings.get('child') as { challengeId?: string } | undefined)?.challengeId;

  it('T1 assign execute succeeds, parent readmission preserves it, binding precedes child admission', async () => {
    const s = fixture();
    await expect(assign(s)).resolves.toEqual({ challenge: 'X' });
    await s.handle('root', 'model.call', {});
    await dispatch(s); await bind(s); await s.handle('child', 'model.call', {});
    expect(topic(s)).toBe('X');
    expect(s.audit.find(r => r.op === 'bind' && r.sessionID === 'child')!.seq)
      .toBeLessThan(s.audit.find(r => r.op === 'model.call' && r.sessionID === 'child')!.seq);
  });
  it('T2 precheck and free text do not declare or authorize task', async () => {
    const s = fixture();
    await s.handle('root', 'tool.before', { tool: 'ctf_challenge_assign', args: { challenge: 'X', role: 'recon' } });
    await expect(dispatch(s, { prompt: 'challenge X' })).rejects.toThrow('denied: dispatch');
    await expect(bind(s)).rejects.toThrow('denied: unbound session');
    expect(s.bindings.size).toBe(1);
    await assign(s); await dispatch(s); await bind(s); expect(topic(s)).toBe('X');
  });
  it('dispatch denial shows hard-coded reason and fixed hint to the model, audit keeps bare form', async () => {
    const s = fixture();
    await expect(s.handle('root', 'tool.before', { tool: 'task', callID: 'c1', args: { prompt: 'x' } }))
      .rejects.toThrow(/^denied: dispatch: role not dispatchable\. task must include subagent_type/);
    await expect(s.handle('root', 'tool.before', { tool: 'task', callID: 'c2', args: { subagent_type: 'nobody' } }))
      .rejects.toThrow(/role not dispatchable\. subagent_type must be one of: .*recon/);
    await expect(dispatch(s)).rejects.toThrow(/^denied: dispatch: no challenge declared for role\. call ctf_challenge_assign/);
    await assign(s); await dispatch(s);
    await expect(dispatch(s)).rejects.toThrow('denied: dispatch: pending dispatch exists for role');
    const denials = s.audit.filter(r => !r.allow && r.reason?.startsWith('denied: dispatch'));
    expect(denials.length).toBeGreaterThan(0);
    expect(denials.every(r => r.reason === 'denied: dispatch' && typeof (r.detail as { error?: string }).error === 'string')).toBe(true);
  });
  it('unbound session denial does not leak its detail to the model', async () => {
    const s = fixture();
    const err = await bind(s).catch((e: Error) => e);
    expect((err as Error).message).toBe('denied: unbound session');
  });
  it('T3 duplicate declarations preserve original, unassign is idempotent, pending cannot be cancelled', async () => {
    const s = fixture(); await assign(s);
    await expect(assign(s)).rejects.toThrow('denied: dispatch');
    await expect(assign(s, 'Y')).rejects.toThrow('denied: dispatch');
    await dispatch(s); await expect(unassign(s)).rejects.toThrow('denied: dispatch');
    await bind(s); expect(topic(s)).toBe('X');
    await expect(unassign(s)).resolves.toEqual({ cleared: false });
    await assign(s); await expect(unassign(s)).resolves.toEqual({ cleared: true });
    await expect(unassign(s)).resolves.toEqual({ cleared: false }); await assign(s, 'Y');
  });
  it.each(['stop', 'revoke', 'expire'] as const)('T4 declaration survives rounds but is cleared on %s', async action => {
    const s = fixture(); await assign(s);
    await s.handle('root', 'model.call', {}); await s.handle('root', 'model.call', {});
    await expect(assign(s, 'Y')).rejects.toThrow('denied: dispatch');
    if (action === 'stop') await s.stopAll('test');
    if (action === 'revoke') { await dispatch(s); await bind(s); await assign(s); s.bindings.get('root')!.state = 'revoked'; }
    if (action === 'expire') s.bindings.get('root')!.expiresAt = 0;
    await expect(dispatch(s)).rejects.toThrow('denied:');
    // Inspect absence only for terminal cleanup; positive behaviour is asserted through dispatch above.
    expect(internalsOf(s).declarationRecords.get('root')).toBeUndefined();
  });
  it('T5 resume keeps topic; no/same declaration creates no pending, foreign/conflict preserves declaration', async () => {
    const s = fixture(); await assign(s); await dispatch(s); await bind(s);
    const finish = async () => {
      const callID = s.audit.filter(a => a.op === 'dispatch.register' || a.op === 'tool.before').map(a => a.detail as {callID?:string}).filter(d => d?.callID).at(-1)!.callID;
      await s.handle('root','tool.after',{tool:'task',callID,metadata:{parentSessionId:'root',sessionId:'child'}});
    };
    await finish(); await dispatch(s, { task_id: 'child' }); await finish();
    await assign(s); await dispatch(s, { task_id: 'child' }); await finish();
    await assign(s, 'Y'); // same declaration was consumed, no pending
    await expect(dispatch(s, { task_id: 'foreign' })).rejects.toThrow('denied: dispatch');
    await expect(dispatch(s, { task_id: 'child' })).rejects.toThrow('denied: dispatch');
    await expect(assign(s)).rejects.toThrow('denied: dispatch');
    expect(topic(s)).toBe('X');
    await expect(unassign(s)).resolves.toEqual({ cleared: true }); // no pending from resume
    await dispatch(s, { task_id: 'child' });
  });
  it('T6 only coordinator, solver roles and in-run topics may declare', async () => {
    const s = fixture(); await assign(s); await dispatch(s); await bind(s);
    await expect(assign(s, 'X', 'recon', 'child')).rejects.toThrow('denied: tool not permitted');
    await expect(unassign(s, 'recon', 'child')).rejects.toThrow('denied: tool not permitted');
    for (const role of ['intake','reference','strategy','recovery-critic']) {
      await expect(assign(s, 'X', role)).rejects.toThrow('denied: dispatch');
      await expect(unassign(s, role)).rejects.toThrow('denied: dispatch');
    }
    await expect(assign(s, 'OTHER')).rejects.toThrow('denied: dispatch');
  });
  it('T7 task before delayed assign execute rejects; later declaration survives and next round succeeds', async () => {
    const s = fixture(); const start = deferred(); const release = deferred();
    const laterAssign = (async () => { start.resolve(); await release.promise; return assign(s); })();
    await start.promise; await expect(dispatch(s)).rejects.toThrow('denied: dispatch');
    release.resolve(); await laterAssign; await s.handle('root', 'model.call', {});
    await dispatch(s); await bind(s); expect(topic(s)).toBe('X');
    // Opposite same-round order is already covered by T3's successful assign→task without admission.
  });
  it('T8 pre-registration refusal preserves declaration; unknown registered task stays pending across admission', async () => {
    const s = fixture(); await assign(s);
    await expect(s.handle('root', 'tool.before', { tool: 'task', args: { subagent_type: 'recon' } })).rejects.toThrow('denied: dispatch');
    await dispatch(s); // task fails before child hook; no tool.after
    await expect(assign(s)).rejects.toThrow('denied: dispatch');
    await s.handle('root', 'model.call', {});
    await expect(dispatch(s)).rejects.toThrow('denied: dispatch');
    await expect(assign(s, 'Y')).rejects.toThrow('denied: dispatch');
  });
  it.each(['stop', 'revoke', 'expire'] as const)('T9 %s during SDK binding wait cannot create valid binding', async action => {
    const started = deferred(); const release = deferred();
    const s = fixture(async () => { started.resolve(); await release.promise; return { parentID: 'root', agent: 'recon' }; });
    await assign(s); await dispatch(s); const binding = bind(s); await started.promise;
    if (action === 'stop') await s.stopAll('test');
    if (action === 'revoke') s.bindings.get('root')!.state = 'revoked';
    if (action === 'expire') s.bindings.get('root')!.expiresAt = 0;
    release.resolve(); await expect(binding).rejects.toThrow('denied:'); expect(s.bindings.has('child')).toBe(false);
    expect(internalsOf(s).pending.get('root')).toBeUndefined();
  });
  it('T9 stop while assign/task are queued behind an SDK wait rejects both without new state', async () => {
    const started = deferred(); const release = deferred();
    const s = fixture(async () => { started.resolve(); await release.promise; return { parentID: 'root', agent: 'intake' }; });
    await s.handle('root', 'tool.before', task('intake'));
    const binding = s.handle('unknown', 'chat.message', { agent: 'intake' }); await started.promise;
    const a = assign(s); const d = dispatch(s);
    await s.stopAll('test'); release.resolve();
    await expect(binding).rejects.toThrow('denied:'); await expect(a).rejects.toThrow('denied:'); await expect(d).rejects.toThrow('denied:');
    expect(s.bindings.size).toBe(1);
    expect(internalsOf(s).declarationRecords.size).toBe(0);
  });
});

it('cancels a registered solver operation when onAudit aborts the RPC before its listener is installed', async () => {
  const abort = new AbortController();
  const callID = 'abort-before-listener';
  const h = createControlHarness(temp, {
    runId: 'cancel-before-listener',
    budget: { maxModelCalls: 10, maxObservableTokens: 1000 },
    challenges: [{ id: 'X', target: null }],
    onAudit: abortOnRegistered(callID, abort)
  });
  h.bindDirect('solver', 'domain-solver', 'X');
  const error = await h.service.handle('solver', 'tool.execute', {
    tool: 'workspace.list', callID, args: {}
  }, abort.signal).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ControlDenied);
  if (!(error instanceof ControlDenied)) throw error;
  expect(error.message).toBe('denied: cancelled');
  expect(error.auditMessage).toBe('denied: cancelled');
  expect(error.category).toBe('transport');

  const resources = h.service.resourceSnapshot().filter(r => r.sessionID === 'solver' && r.callID === callID);
  expect(resources).toHaveLength(1);
  expect(resources[0]).toMatchObject({ state: 'settled', result: 'cancelled' });

  const recordsFor = (op: string, allow?: boolean) => h.service.audit.filter(r => r.sessionID === 'solver' && r.op === op &&
    (allow === undefined || r.allow === allow) && (r.detail as { callID?: string } | undefined)?.callID === callID);
  const registered = recordsFor('tool.registered');
  const abandoned = recordsFor('rpc.abandoned');
  const settled = recordsFor('tool.settled');
  const denied = recordsFor('tool.execute', false);
  expect([registered.length, abandoned.length, settled.length, denied.length]).toEqual([1, 1, 1, 1]);
  const registeredRecord = registered[0], abandonedRecord = abandoned[0], settledRecord = settled[0], deniedRecord = denied[0];
  if (!registeredRecord || !abandonedRecord || !settledRecord || !deniedRecord) throw new Error('missing cancellation audit records');
  expect(registeredRecord.seq).toBeLessThan(abandonedRecord.seq);
  expect(abandonedRecord.seq).toBeLessThan(settledRecord.seq);
  expect(settledRecord.seq).toBeLessThan(deniedRecord.seq);
  expect(abandonedRecord.detail).toMatchObject({ callID, tool: 'workspace.list', delivery: 'not_finished' });
  expect(settledRecord.detail).toMatchObject({ result: 'cancelled' });
  expect(deniedRecord.reason).toBe('denied: cancelled');
});

it('exposes the active solver resource during tool.registered before cancellation', async () => {
  const abort = new AbortController();
  const callID = 'active-before-cancel';
  const runId = 'active-resource-before-cancel';
  let registeredCount = 0;
  let activeSnapshot: ReturnType<ControlService['resourceSnapshot']> = [];
  let registeredDeadline: number | undefined;
  let h: ReturnType<typeof createControlHarness> | undefined;
  h = createControlHarness(temp, {
    runId,
    budget: { maxModelCalls: 10, maxObservableTokens: 1000, allowHttpBatch: true },
    challenges: [{ id: 'X', target: null }],
    onAudit: record => {
      const detail = record.detail as { callID?: string; deadline?: number } | undefined;
      if (record.sessionID === 'solver' && record.op === 'tool.registered' && detail?.callID === callID) {
        registeredCount += 1;
        activeSnapshot = h!.service.resourceSnapshot().filter(r => r.sessionID === 'solver' && r.callID === callID);
        registeredDeadline = detail.deadline;
        abort.abort();
      }
    }
  });
  const execution = await h.dispatch('solver', { role: 'domain-solver', challenge: 'X', background: false });
  const error = await h.service.handle('solver', 'tool.execute', {
    tool: 'http.batch', callID,
    args: { requests: [{ url: 'http://fixture.invalid/a' }, { url: 'http://fixture.invalid/b' }] }
  }, abort.signal).catch((reason: unknown) => reason);

  expect(registeredCount).toBe(1);
  expect(activeSnapshot).toHaveLength(1);
  const active = activeSnapshot[0];
  if (!active) throw new Error('missing active solver resource during tool.registered');
  expect(active.run).toBe(runId);
  expect(active.sessionID).toBe('solver');
  expect(active.challengeId).toBe('X');
  expect(active.callID).toBe(callID);
  expect(active.tool).toBe('http.batch');
  expect(active.execution).toBe(execution);
  expect(active.httpSlots).toBe(2);
  expect(active.state).toBe('active');
  expect(typeof registeredDeadline).toBe('number');
  expect(active.deadline).toBe(registeredDeadline);
  expect(active).not.toHaveProperty('result');
  expect(active).not.toHaveProperty('paced');

  expect(error).toBeInstanceOf(ControlDenied);
  if (!(error instanceof ControlDenied)) throw error;
  expect(error.message).toBe('denied: cancelled');

  const resources = h.service.resourceSnapshot().filter(r => r.sessionID === 'solver' && r.callID === callID);
  expect(resources).toHaveLength(1);
  expect(resources[0]).toMatchObject({ state: 'settled', result: 'cancelled' });
});

it.each([
  { label: 'http.request without timeout_ms', tool: 'http.request', args: {}, expectedMs: 15000, bindingRemainingMs: null },
  { label: 'http.request with timeout_ms 23000', tool: 'http.request', args: { timeout_ms: 23000 }, expectedMs: 23000, bindingRemainingMs: null },
  { label: 'http.batch with timeout_ms 25000 and two requests', tool: 'http.batch', args: { timeout_ms: 25000, requests: [{ url: 'http://fixture.invalid/a' }, { url: 'http://fixture.invalid/b' }] }, expectedMs: 25000, bindingRemainingMs: null },
  { label: 'job.run without timeout_ms', tool: 'job.run', args: {}, expectedMs: 60000, bindingRemainingMs: null },
  { label: 'job.run with wait_ms 0 and timeout_ms 120000', tool: 'job.run', args: { wait_ms: 0, timeout_ms: 120000 }, expectedMs: 120000, bindingRemainingMs: null },
  { label: "job.run with completion 'terminal' and timeout_ms 20000", tool: 'job.run', args: { completion: 'terminal', timeout_ms: 20000 }, expectedMs: 20000, bindingRemainingMs: null },
  { label: 'callback.poll without wait_ms', tool: 'callback.poll', args: {}, expectedMs: 5000, bindingRemainingMs: null },
  { label: 'callback.poll with wait_ms 3000', tool: 'callback.poll', args: { wait_ms: 3000 }, expectedMs: 8000, bindingRemainingMs: null },
  { label: 'callback.close without arguments', tool: 'callback.close', args: {}, expectedMs: 15000, bindingRemainingMs: null },
  { label: 'workspace.list without arguments', tool: 'workspace.list', args: {}, expectedMs: 15000, bindingRemainingMs: null },
  { label: 'job.run with timeout_ms 120000 and binding remaining 7000', tool: 'job.run', args: { timeout_ms: 120000 }, expectedMs: 7000, bindingRemainingMs: 7000 }
] as const)('registers the solver resource deadline independently of the RPC wait: $label', async ({ tool, args, expectedMs, bindingRemainingMs }) => {
  const now = 1_800_000_000_000;
  const callID = 'deadline-call';
  const abort = new AbortController();
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
  let h: ReturnType<typeof createControlHarness> | undefined;
  try {
    h = createControlHarness(temp, {
      runId: 'solver-deadline',
      budget: { maxModelCalls: 10, maxObservableTokens: 1000, allowAsyncJobs: true, allowHttpBatch: true, maxToolJobs: 8 },
      challenges: [{ id: 'X', target: null }],
      onAudit: abortOnRegistered(callID, abort)
    });
    h.bindDirect('solver', 'domain-solver', 'X');
    if (bindingRemainingMs !== null) h.service.bindings.get('solver')!.expiresAt = now + bindingRemainingMs;
    const error = await h.service.handle('solver', 'tool.execute', {
      tool, callID, args
    }, abort.signal).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ControlDenied);
    if (!(error instanceof ControlDenied)) throw error;
    expect(error.message).toBe('denied: cancelled');

    const registered = h.service.audit.filter(r => r.sessionID === 'solver' && r.op === 'tool.registered' &&
      (r.detail as { callID?: string } | undefined)?.callID === callID);
    expect(registered).toHaveLength(1);
    expect((registered[0]!.detail as { deadline?: number }).deadline).toBe(now + expectedMs);

    const resources = h.service.resourceSnapshot().filter(r => r.sessionID === 'solver' && r.callID === callID);
    expect(resources).toHaveLength(1);
    expect(resources[0]!.deadline).toBe(now + expectedMs);
    expect(resources[0]).toMatchObject({ state: 'settled', result: 'cancelled' });
  } finally {
    nowSpy.mockRestore();
    if (h) await h.service.stopAll('test cleanup');
  }
});

describe('ControlService http.request body_path integration', () => {
  it('reads work/ and same-challenge published/<ref>.bin, denies cross-challenge ref, and summarizes bodyPath', async () => {
    const received: Buffer[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => { received.push(Buffer.concat(chunks)); res.writeHead(200); res.end('ok'); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const matA = materials('C-alpha');
    const matB = materials('C-beta');
    const sessions: Record<string, { parentID: string; agent: string }> = {
      'solver-a': { parentID: 'root', agent: 'domain-solver' },
      'solver-b': { parentID: 'root', agent: 'domain-solver' }
    };
    const client = { session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, ...sessions[sessionID] } }),
      children: async () => ({ data: [] }),
      messages: async ({ sessionID }: { sessionID: string }) => ({
        data: sessionID === 'root' ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: service.audit.filter(r => r.op === 'dispatch.register').map(r => {
          const d = r.detail as { role: string; callID: string };
          return { type: 'tool', tool: 'task', callID: d.callID, state: { metadata: { sessionId: d.callID === 'call-a' ? 'solver-a' : 'solver-b' } } };
        }) }] : []
      }),
      abort: async () => ({ data: true })
    } };
    const service = buildControlService({
      client: client as never, runId: 'bp-run', budget: { maxModelCalls: 10, maxObservableTokens: 1000 },
      expiresAt: Date.now() + 60000, workdir: '/nonexistent', skillRoot: '/nonexistent',
      challenges: [
        { id: 'C-alpha', title: null, target: { protocol: 'http', url: origin, host: '127.0.0.1', port }, reachability: null, materials: [], materialsDir: matA },
        { id: 'C-beta', title: null, target: { protocol: 'http', url: origin, host: '127.0.0.1', port }, reachability: null, materials: [], materialsDir: matB }
      ]
    });
    service.bindRoot('root');
    try {
      await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'C-alpha' } });
      await service.handle('root', 'tool.before', { tool: 'task', callID: 'call-a', args: { subagent_type: 'domain-solver' } });
      await service.handle('solver-a', 'chat.message', { agent: 'domain-solver' });
      await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'C-beta' } });
      await service.handle('root', 'tool.before', { tool: 'task', callID: 'call-b', args: { subagent_type: 'domain-solver' } });
      await service.handle('solver-b', 'chat.message', { agent: 'domain-solver' });

      const workBytes = Buffer.from([0xac, 0xed, 0x00, 0x05, 0x01, 0xff]);
      const pubBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00]);
      const workFile = join(matA, '..', 'work', 'solver-a', 'raw.bin');
      mkdirSync(join(matA, '..', 'work', 'solver-a'), { recursive: true });
      writeFileSync(workFile, workBytes);
      const pubA = await service.handle('solver-a', 'tool.execute', { tool: 'artifact.publish', callID: 'pub-a', args: { source: 'file', path: 'work/raw.bin' } }) as { ref: string };

      const workOther = join(matB, '..', 'work', 'solver-b', 'other.bin');
      mkdirSync(join(matB, '..', 'work', 'solver-b'), { recursive: true });
      writeFileSync(workOther, pubBytes);
      const pubB = await service.handle('solver-b', 'tool.execute', { tool: 'artifact.publish', callID: 'pub-b', args: { source: 'file', path: 'work/other.bin' } }) as { ref: string };

      await expect(service.handle('solver-a', 'tool.execute', {
        tool: 'http.request', callID: 'http-work', args: { url: `${origin}/w`, method: 'POST', body_path: 'work/raw.bin' }
      })).resolves.toMatchObject({ status: 200 });
      await expect(service.handle('solver-a', 'tool.execute', {
        tool: 'http.request', callID: 'http-pub', args: { url: `${origin}/p`, method: 'POST', body_path: `published/${pubA.ref}.bin` }
      })).resolves.toMatchObject({ status: 200 });
      await expect(service.handle('solver-a', 'tool.execute', {
        tool: 'http.request', callID: 'http-cross', args: { url: `${origin}/x`, method: 'POST', body_path: `published/${pubB.ref}.bin` }
      })).rejects.toThrow('denied: body_path');

      expect(received).toHaveLength(2);
      expect(received[0]!.equals(workBytes)).toBe(true);
      expect(received[1]!.equals(workBytes)).toBe(true);
      const reg = service.audit.find(r => r.op === 'tool.registered' && (r.detail as { callID?: string }).callID === 'http-work');
      expect((reg?.detail as { safeArgs?: unknown })?.safeArgs).toMatchObject({ method: 'POST', bodyBytes: 0, bodyPath: 'work/raw.bin' });
    } finally {
      await service.stopAll('cleanup');
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

// C design section 3.2: four denial classes observed in the alibaba-easy a2-a8 batches.
async function cDenialFixture(expiresAt = Date.now() + 60000, target?: string, disabledRoles?: string[]) {
  const h = createControlHarness(temp, {
    runId: 'c-denial',
    budget: { maxModelCalls: 100, maxObservableTokens: 100000 },
    expiresAt,
    challenges: [{ id: 'X', target: target ?? null }],
    ...(disabledRoles ? { disabledRoles: disabledRoles as never } : {})
  });
  const exec = (sid: string, tool: string, args: object = {}) => h.execute(sid, tool, args);
  const before = (sid: string, tool: string, args: object = {}) => h.before(sid, tool, args);
  async function bind(sid: string, role = 'domain-solver', challenge = 'X') {
    await h.dispatch(sid, { role, challenge, background: true, toolAfter: true });
  }
  // Roles outside CHALLENGE_ROLES (e.g. `reference`, `recovery-critic`) are dispatched without a declared
  // challenge, same as the production dispatch table.
  async function bindPlain(sid: string, role: string) {
    await h.dispatch(sid, { role, background: true, toolAfter: true });
  }
  await bind('solver');
  return { root: h.dir, workdir: h.workdir, skillRoot: h.skillRoot, service: h.service, exec, before, bind, bindPlain };
}

describe('C design section 3.2 item 1: read path denial carries rootTag diagnostics, never widens access', () => {
  it('classifies materials/work/published-looking sandbox paths and skill-adjacent paths, never allowing them', async () => {
    const { workdir, before, service } = await cDenialFixture();
    for (const [sub, tag] of [['materials/statement.md', 'materials'], ['work/ses_x/note.txt', 'work'],
      ['published/abc.bin', 'published'], ['config/pi/skills/x/SKILL.md', 'skill'],
      // `skill` needs both a leading config/ and a skills segment; either one alone stays outside.
      ['config/pi/other/SKILL.md', 'outside'], ['other/skills/x/SKILL.md', 'outside']] as const) {
      const err = await before('solver', 'read', { filePath: join(workdir, sub) }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('denied: read path. read is limited to the Skill directory; '
        + 'for materials/work/published use workspace.read (or workspace.list/workspace.search/workspace.view) with a path rooted at materials/, work/ or published/.');
      const record = service.audit.at(-1)!;
      expect(record.detail).toMatchObject({ error: `rootTag=${tag} path=${join(workdir, sub)}` });
    }
  });
  it('classifies a wholly unrelated host path as outside', async () => {
    const { before, service } = await cDenialFixture();
    await before('solver', 'read', { filePath: '/opt/synthetic/outside.txt' }).catch((e: Error) => e);
    expect(service.audit.at(-1)!.detail).toMatchObject({ error: 'rootTag=outside path=/opt/synthetic/outside.txt' });
  });
  it('a real file inside the Skill root is still allowed', async () => {
    const { skillRoot, before } = await cDenialFixture();
    await writeFile(join(skillRoot, 'note.md'), 'hi');
    await expect(before('solver', 'read', { filePath: join(skillRoot, 'note.md') })).resolves.toMatchObject({ allowed: true });
  });
  it('resolves a relative path against the workdir: inside the Skill root is allowed, `../` out of it is refused', async () => {
    const { workdir, skillRoot, before } = await cDenialFixture();
    await writeFile(join(skillRoot, 'note.md'), 'hi');
    await writeFile(join(skillRoot, '../outside.md'), 'no');
    const inside = relative(workdir, join(skillRoot, 'note.md'));
    await expect(before('solver', 'read', { filePath: inside })).resolves.toMatchObject({ allowed: true });
    await expect(before('solver', 'read', { filePath: join(relative(workdir, skillRoot), '..') + '/outside.md' })).rejects.toThrow('denied: read path');
  });
  it('a role with no workspace.* grant (e.g. reference, recovery-critic) gets a different hint, never told to use workspace.read', async () => {
    const { workdir, before, bindPlain } = await cDenialFixture();
    await bindPlain('ref', 'reference');
    const err = await before('ref', 'read', { filePath: join(workdir, 'materials/statement.md') }).catch((e: Error) => e);
    expect((err as Error).message).toBe('denied: read path. read is limited to the Skill directory; '
      + 'your role has no workspace.* grant and no other file access to materials/work/published.');
  });
});

describe('C design section 3.2 item 2: artifact.read on an unpublished ref is a model mistake, not a registration gap', () => {
  it('a ref string the model invented in its own notes was never published and is refused with a fixed hint', async () => {
    const { exec } = await cDenialFixture();
    await expect(exec('solver', 'artifact.read', { ref: '3e374c14-707c-4c07-8efe-a39e535a1a16' }))
      .rejects.toThrow('denied: artifact source. ref must be a value actually returned by a prior artifact.publish (or package.publish) call '
        + 'in this run and challenge; a ref-looking string written in a note, handoff or your own reasoning is not one.');
  });
  it('registering the ref via artifact.publish first makes the same ref readable', async () => {
    const { exec, workdir } = await cDenialFixture();
    await mkdir(join(workdir, '../X/work/solver'), { recursive: true });
    await writeFile(join(workdir, '../X/work/solver/out.txt'), 'evidence');
    const published = await exec('solver', 'artifact.publish', { source: 'file', path: 'work/out.txt' }) as { ref: string };
    await expect(exec('solver', 'artifact.read', { ref: published.ref })).resolves.toMatchObject({ ref: published.ref });
  });
});

describe('C design section 3.2 item 3: the 4 recorded http.request timeout denials were deadline races, not bad arguments', () => {
  it('the recorded timeout_ms values (absent, absent, 20000, 20000), with a synthetic request, all pass argument validation against a fast target', async () => {
    const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const target = `http://127.0.0.1:${port}`;
    try {
      const { exec, workdir } = await cDenialFixture(Date.now() + 60000, target);
      await mkdir(join(workdir, '../X/work/solver'), { recursive: true });
      for (const timeout_ms of [undefined, undefined, 20000, 20000]) {
        const result = await exec('solver', 'http.request', { method: 'POST', url: `${target}/synthetic`,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ probe: 'synthetic' }),
          ...(timeout_ms === undefined ? {} : { timeout_ms }) }) as { status: number };
        expect(result.status).toBe(200); // reached the target; no `tool timeout` or `timeout` denial from these arguments
      }
    } finally { await new Promise<void>(r => server.close(() => r())); }
  });
});

describe('C design section 3.2 item 4: binding lapsed at the run deadline is expected, and now self-documents in the audit', () => {
  it('a call denied exactly at expiresAt records the race in the audit detail, never in the model-visible message', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const expiresAt = Date.now() + 1000;
      const { exec, service } = await cDenialFixture(expiresAt);
      vi.setSystemTime(expiresAt);
      const err = await exec('solver', 'workspace.list', {}).catch((e: Error) => e);
      expect((err as Error).message).toBe('denied: binding lapsed');
      const record = service.audit.at(-1)!;
      expect(record.allow).toBe(false);
      expect(record.reason).toBe('denied: binding lapsed');
      expect((record.detail as { error?: string }).error).toBe(`expiresAt=${expiresAt} now=${expiresAt}`);
    } finally { vi.useRealTimers(); }
  });
});

describe('V6.1 §2: recovery-critic is dispatched by native task, never through challenge.assign', () => {
  const CRITIC_HINT = 'recovery-critic is read-only and does not use challenge.assign; dispatch it directly via native task';
  const call = (service: ControlService, op: string, tool: string, args: object, callID: string) => service.handle('root', op, { tool, args, callID });
  it.each([
    ['tool.before', 'ctf_challenge_assign'], ['tool.before', 'ctf_challenge_unassign'],
    ['tool.execute', 'challenge.assign'], ['tool.execute', 'challenge.unassign'],
  ])('%s %s: fixed hint for the model, unchanged bare audit fields', async (op, tool) => {
    const { service } = await cDenialFixture();
    const err = await call(service, op, tool, { role: 'recovery-critic', challenge: 'X' }, 'k1').catch((e: Error) => e);
    expect((err as Error).message).toBe(`denied: dispatch: role cannot accept challenge. ${CRITIC_HINT}`);
    const record = service.audit.at(-1)!;
    expect(record).toMatchObject({ sessionID: 'root', op, allow: false, reason: 'denied: dispatch' });
    expect(record.detail).toEqual({ tool, callID: 'k1', error: 'role cannot accept challenge', denialCategory: 'dispatch' });
    expect(JSON.stringify(record)).not.toContain('native task');
    // Nothing was declared: the critic needs no challenge declaration.
    expect(service.audit.some(r => r.op === 'assign' && (r.detail as { role?: string })?.role === 'recovery-critic')).toBe(false);
  });
  it('a disabled recovery-critic keeps the role-disabled denial first (no critic hint)', async () => {
    const { service } = await cDenialFixture(undefined, undefined, ['recovery-critic']);
    for (const [op, tool] of [['tool.before', 'ctf_challenge_assign'], ['tool.execute', 'challenge.assign'], ['tool.execute', 'challenge.unassign']] as const) {
      const err = await call(service, op, tool, { role: 'recovery-critic', challenge: 'X' }, 'k2').catch((e: Error) => e);
      expect((err as Error).message).toMatch(/^denied: dispatch: role disabled\. active subagents: /);
      expect((err as Error).message).not.toContain(CRITIC_HINT);
      expect(service.audit.at(-1)!).toMatchObject({ allow: false, reason: 'denied: dispatch', detail: { error: 'role disabled' } });
    }
  });
  it.each([['reference'], ['coordinator'], ['nobody'], [undefined]])('role %s outside CHALLENGE_ROLES keeps the bare denial without the critic hint', async role => {
    const { service } = await cDenialFixture();
    for (const [op, tool] of [['tool.before', 'ctf_challenge_assign'], ['tool.execute', 'challenge.assign'], ['tool.execute', 'challenge.unassign']] as const) {
      const err = await call(service, op, tool, { ...(role === undefined ? {} : { role }), challenge: 'X' }, 'k3').catch((e: Error) => e);
      expect((err as Error).message).toBe('denied: dispatch: role cannot accept challenge');
      expect(service.audit.at(-1)!).toMatchObject({ allow: false, reason: 'denied: dispatch', detail: { tool, callID: 'k3', error: 'role cannot accept challenge' } });
    }
  });
});

// r21 (role-review design §3.6): long control RPC keepalive. Synthetic data only.
const rpcSleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const rpcGate = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
/** Tracks intervals created and cleared through the globals, so a test can assert no heartbeat timer outlives its request. */
function intervalLedger() {
  const created = new Set<unknown>(), cleared = new Set<unknown>();
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => { const t = realSet(fn, ms); created.add(t); return t; }) as never);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(((t: any) => { cleared.add(t); return realClear(t); }) as never);
  return { created, live: () => [...created].filter(t => !cleared.has(t)) };
}
const postHeartbeat = async (rpc: { url: string; token: string }, input: Record<string, unknown>, opts: { heartbeat?: boolean; signal?: AbortSignal } = {}) =>
  fetch(rpc.url, { method: 'POST', signal: opts.signal, headers: { authorization: `Bearer ${rpc.token}`, ...(opts.heartbeat ? { 'x-ctf-heartbeat': '1' } : {}) },
    body: JSON.stringify({ sessionID: 's1', operation: 'tool.execute', input }) });

describe('r21 §1: long control RPC keepalive', () => {
  it('a long successful heartbeat request gets leading newlines and then the { result } body', async () => {
    const ledger = intervalLedger();
    const rpc = await startControlRpc(async () => { await rpcSleep(120); return { ok: 'synthetic' }; }, { heartbeatIntervalMs: 25 }); temp.register(rpc.close);
    const response = await postHeartbeat(rpc, { tool: 'synthetic' }, { heartbeat: true });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toMatch(/^\n{2,}\{/);
    expect(JSON.parse(text)).toEqual({ result: { ok: 'synthetic' } });
    expect(ledger.created.size).toBe(1);
    expect(ledger.live()).toEqual([]);
  });

  it('a handler settling before the first tick keeps the original replies (200 { result } / 403 { error }) even with the header', async () => {
    const rpc = await startControlRpc(async (_id, _op, input) => {
      if ((input as { deny?: boolean }).deny) throw new ControlDenied('synthetic refusal');
      return 'fast';
    }, { heartbeatIntervalMs: 1000 }); temp.register(rpc.close);
    const ok = await postHeartbeat(rpc, {}, { heartbeat: true });
    expect(ok.status).toBe(200); expect(await ok.text()).toBe('{"result":"fast"}');
    const denied = await postHeartbeat(rpc, { deny: true }, { heartbeat: true });
    expect(denied.status).toBe(403); expect(await denied.json()).toEqual({ error: 'denied: synthetic refusal' });
  });

  it('without the header a long handler sends no heartbeat and a refusal is still HTTP 403', async () => {
    const rpc = await startControlRpc(async () => { await rpcSleep(80); throw new ControlDenied('synthetic refusal'); }, { heartbeatIntervalMs: 20 }); temp.register(rpc.close);
    const response = await postHeartbeat(rpc, {});
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('{"error":"denied: synthetic refusal"}');
  });

  it('a long ControlDenied after heartbeats ends the 200 stream with { error } and the plugin throws the original refusal', async () => {
    const rpc = await startControlRpc(async (_id, operation) => {
      if (operation === 'tool.before') return { allowed: true, rpcTimeoutMs: 70_000 };
      await rpcSleep(100); throw new ControlDenied('synthetic late refusal');
    }, { heartbeatIntervalMs: 20 }); temp.register(rpc.close);
    const raw = await postHeartbeat(rpc, {}, { heartbeat: true });
    expect(raw.status).toBe(200);
    const text = await raw.text();
    expect(text.startsWith('\n')).toBe(true);
    expect(JSON.parse(text)).toEqual({ error: 'denied: synthetic late refusal' });

    const h = await createExtensionHarness(temp, { controlUrl: rpc.url, controlToken: rpc.token, tools: ['http.request'] });
    await h.start('s1', 'domain-solver'); h.assistant('s1', 'msg_a1');
    const args = { url: 'http://127.0.0.1:1' };
    await h.approve('s1', 'ctf_http_request', 'late', args);
    await expect(h.execute('s1', 'ctf_http_request', 'late', args)).rejects.toThrow('denied: synthetic late refusal');
  });

  it('the extension sends x-ctf-heartbeat only above 60s and parses a newline-prefixed reply', async () => {
    const seen: Array<{ operation: string; headers: IncomingHttpHeaders }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
      const operation = JSON.parse(Buffer.concat(chunks).toString()).operation as string;
      seen.push({ operation, headers: request.headers });
      if (operation === 'tool.before') { const count = seen.filter(entry => entry.operation === 'tool.before').length; response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { allowed: true, rpcTimeoutMs: count === 1 ? 70_000 : 30_000 } })); return; }
      response.writeHead(200, { 'content-type': 'application/json' }); response.write('\n'); await rpcSleep(20); response.write('\n');
      response.end(JSON.stringify({ result: { synthetic: true } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    temp.register(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const port = (server.address() as { port: number }).port;
    const h = await createExtensionHarness(temp, { controlUrl: `http://127.0.0.1:${port}/control`, controlToken: 'synthetic-token-0123456789abcdef0123', tools: ['http.request'] });
    await h.start('s1', 'domain-solver'); h.assistant('s1', 'msg_a1');
    const args = { url: 'http://127.0.0.1:1' };
    expect((await h.callTool('s1', 'ctf_http_request', 'long', args)).text).toBe('{"synthetic":true}');
    expect((await h.callTool('s1', 'ctf_http_request', 'short', args)).text).toBe('{"synthetic":true}');
    const executes = seen.filter(s => s.operation === 'tool.execute');
    expect(executes.map(s => s.headers['x-ctf-heartbeat'])).toEqual(['1', undefined]);
    // Hooks using the 15s default never ask for heartbeats.
    expect(seen.filter(s => s.operation === 'tool.before').every(s => s.headers['x-ctf-heartbeat'] === undefined)).toBe(true);
  });

  it('a plugin abort after heartbeats began keeps the transport-loss refusal (control unavailable), not a reply error', async () => {
    let handlerSignal: AbortSignal | undefined;
    const rpc = await startControlRpc(async (_id, operation, _input, signal) => {
      if (operation === 'tool.before') return { allowed: true, rpcTimeoutMs: 70_000 };
      handlerSignal = signal;
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return 'never sent';
    }, { heartbeatIntervalMs: 20 }); temp.register(rpc.close);
    const h = await createExtensionHarness(temp, { controlUrl: rpc.url, controlToken: rpc.token, tools: ['http.request'] });
    await h.start('s1', 'domain-solver'); h.assistant('s1', 'msg_a1');
    const args = { url: 'http://127.0.0.1:1' }, abort = new AbortController();
    await h.approve('s1', 'ctf_http_request', 'aborted', args);
    const pending = h.execute('s1', 'ctf_http_request', 'aborted', args, abort.signal);
    await rpcSleep(80); abort.abort();
    await expect(pending).rejects.toThrow('denied: control unavailable');
    await vi.waitFor(() => expect(handlerSignal?.aborted).toBe(true));
  });

  it('a client abort during heartbeats aborts the handler signal and leaves no live interval', async () => {
    const ledger = intervalLedger();
    const ticking = rpcGate(), aborted = rpcGate();
    const rpc = await startControlRpc(async (_id, _op, _input, signal) => {
      setTimeout(ticking.resolve, 60);
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      aborted.resolve(); return 'late';
    }, { heartbeatIntervalMs: 20 }); temp.register(rpc.close);
    const client = new AbortController();
    const response = await postHeartbeat(rpc, {}, { heartbeat: true, signal: client.signal });
    expect(response.status).toBe(200);
    await ticking.promise;
    client.abort();
    await aborted.promise;
    await vi.waitFor(() => expect(ledger.live()).toEqual([]));
    expect(ledger.created.size).toBe(1);
  });

  it('close() ends an in-flight heartbeat request cleanly', async () => {
    const ledger = intervalLedger();
    let handlerSignal: AbortSignal | undefined;
    const rpc = await startControlRpc(async (_id, _op, _input, signal) => {
      handlerSignal = signal;
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return 'never sent';
    }, { heartbeatIntervalMs: 20 });
    const response = await postHeartbeat(rpc, {}, { heartbeat: true });
    expect(response.status).toBe(200);
    const body = response.text().catch(error => error);
    await rpcSleep(50);
    await rpc.close();
    expect(handlerSignal?.aborted).toBe(true);
    const settled = await body;
    expect(typeof settled === 'string' ? settled : '').not.toContain('never sent');
    expect(ledger.live()).toEqual([]);
  });

  it('rejects a non-positive or non-integer heartbeat interval', async () => {
    await expect(startControlRpc(async () => null, { heartbeatIntervalMs: 0 })).rejects.toThrow('heartbeatIntervalMs');
    await expect(startControlRpc(async () => null, { heartbeatIntervalMs: 1.5 })).rejects.toThrow('heartbeatIntervalMs');
  });
});

describe('MVP-1 §2.2.3: control-rpc 8 MiB request cap & JSON 413', () => {
  it('permits 1 MiB base64 and 1 MiB utf8 control-char workspace.write, enforces 1 MiB decoded cap, and returns JSON 413 over 8 MiB', async () => {
    expect(MAX_BODY_BYTES).toBe(8 * 1024 * 1024);
    const h = createControlHarness(temp, {
      runId: 'run-mvp1',
      budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 10 },
      store: {},
      expiresInMs: 120_000,
      challengeLayout: 'workspace',
      challenges: [{ id: 'X' }, { id: 'Y' }]
    });
    await h.dispatch('solver-1', { role: 'domain-solver', challenge: 'X', background: false, callID: 'dispatch-solver-1' });

    const rpc = await startControlRpc((sid, op, input, signal) => h.service.handle(sid, op, input, signal));
    temp.register(rpc.close);
    const ext = await createExtensionHarness(temp, { controlUrl: rpc.url, controlToken: rpc.token, tools: ['workspace.write'] });
    await ext.start('solver-1', 'domain-solver'); ext.assistant('solver-1', 'msg_a1');
    const execWrite = async (callID: string, args: Record<string, unknown>) => {
      const out = await ext.callTool('solver-1', 'ctf_workspace_write', callID, structuredClone(args));
      if (out.isError) throw new Error(out.text);
      return out;
    };

    // 1 MiB base64 (~1.33 MiB RPC payload)
    const rawBin = Buffer.alloc(1024 * 1024, 0xab);
    await execWrite('w-b64', { path: 'work/bin.dat', content: rawBin.toString('base64'), encoding: 'base64' });
    expect((await stat(join(h.dir, 'workspace', 'X', 'work', 'solver-1', 'bin.dat'))).size).toBe(1024 * 1024);

    // 1 MiB utf8 \x01 (~6 MiB JSON-escaped RPC payload)
    await execWrite('w-ctrl', { path: 'work/ctrl.bin', content: '\x01'.repeat(1024 * 1024), encoding: 'utf8' });
    expect((await stat(join(h.dir, 'workspace', 'X', 'work', 'solver-1', 'ctrl.bin'))).size).toBe(1024 * 1024);

    // 1 MiB + 1 decoded byte is still refused by workspace.write's own 1 MiB cap.
    const overDecoded = Buffer.alloc(1024 * 1024 + 1, 0x01).toString('base64');
    await expect(execWrite('w-over-decoded', { path: 'work/over.dat', content: overDecoded, encoding: 'base64' }))
      .rejects.toThrow('denied: content size');

    // Raw HTTP > 8 MiB returns 413 JSON, and plugin surfaces 'denied: request too large'.
    const bigRaw = await fetch(rpc.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${rpc.token}`, 'content-type': 'application/json' },
      body: 'x'.repeat(MAX_BODY_BYTES + 16)
    });
    expect(bigRaw.status).toBe(413);
    expect(bigRaw.headers.get('content-type')).toContain('application/json');
    expect(await bigRaw.json()).toEqual({ error: 'denied: request too large' });

    const hugeArgs = { path: 'work/huge.txt', content: '\x01'.repeat(1_500_000), encoding: 'utf8' };
    const huge = await ext.callTool('solver-1', 'ctf_workspace_write', 'w-8m', hugeArgs);
    expect(huge.isError).toBe(true); expect(huge.text).toContain('denied: request too large');
  });
});

// V14-1B contract tests: stop refs by execution, the dispatch time reserve and denial categories.

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
const stateFixture = ({ budget = {} as Partial<RunBudget>, url = null as string | null, ids = ['X'] as readonly string[] } = {}) =>
  createNativeFixture(temp, { runId: 'state', budget, url, ids });

describe('V14-1B stop refs are those the stopped execution itself published', () => {
  it('a resumed session lists what this turn published, including old content and an older source, and nothing of the earlier turn', async () => {
    const t = await holdingTarget(temp), f = stateFixture({ url: t.url });
    await f.dispatch('s');
    await f.write('s', 'work/old.txt', 'old content');
    const first = await f.publish('s', 'work/old.txt');
    const captured = (await f.exec('s', 'http.request', { url: `${t.url}/captured` })).resource as string;
    expect(captured).toEqual(expect.any(String));
    await f.complete('s');

    await f.dispatch('s', { resume: true });
    const again = await f.publish('s', 'work/old.txt');
    const older = (await f.exec('s', 'artifact.publish', { source: 'http', resource: captured })).ref as string;
    // The candidate package is a publication of this turn although its content came from the first one.
    const { version } = await f.exec('s', 'package.publish', { candidate: { ref: first, start: 0, end: 11 }, files: [], extraction: 'all', premises: [] });
    expect(f.c.publicationSnapshot().find(p => p.ref === older)!.source.execution).not.toBe(f.execution('s').ref);
    await f.stop('s');
    expect([...f.stopRefs('s')].sort()).toEqual([again, older, version].sort());
    expect(f.stopRefs('s')).not.toContain(first);
  });

  it('automatic history snapshots never count, and a turn that published nothing has none', async () => {
    const f = stateFixture();
    await f.dispatch('s');
    await f.write('s', 'work/large.txt', 'a'.repeat(40_000));
    expect(f.c.publicationSnapshot().map(p => p.source.kind)).toContain('recon');
    await f.stop('s');
    expect(f.stopRefs('s')).toEqual([]);
  });
});

describe('V14-1B minDispatchRemainingMs', () => {
  const REFUSED = 'denied: dispatch: insufficient remaining time for new dispatch', budget = { minDispatchRemainingMs: 60_000 };
  /** Freezes the host clock with exactly `remaining` ms left. */
  const remaining = (f: ReturnType<typeof stateFixture>, ms: number) => { const at = f.options.expiresAt - ms; vi.spyOn(Date, 'now').mockImplementation(() => at); };

  it('refuses strictly below the reserve, allows exactly it, and a refusal consumes no declaration', async () => {
    const f = stateFixture({ budget });
    await f.assign('domain-solver');
    remaining(f, 59_999);
    expect(await messageOf(f.before('d1', { subagent_type: 'domain-solver', background: true }))).toBe(REFUSED);
    expect(f.c.executionSnapshot()).toEqual([]);
    expect([f.ops('dispatch.register'), f.ops('task.execution')]).toEqual([[], []]);
    expect(f.c.audit.at(-1)).toMatchObject({ op: 'tool.before', allow: false, detail: { denialCategory: 'dispatch' } });
    remaining(f, 60_000);
    // The same declaration still serves the next attempt.
    expect(await f.before('d2', { subagent_type: 'domain-solver', background: true })).toMatchObject({ allowed: true });
  });

  it('covers the Recovery Critic and resumes, with the declaration of a refused resume left in place', async () => {
    const f = stateFixture({ budget });
    await f.dispatch('s'); await f.complete('s');
    await f.assign('domain-solver');
    remaining(f, 59_999);
    expect(await messageOf(f.before('c1', { subagent_type: 'recovery-critic', background: true }))).toBe(REFUSED);
    expect(await messageOf(f.before('r1', { subagent_type: 'domain-solver', background: true, task_id: 's' }))).toBe(REFUSED);
    expect(f.ops('dispatch.resume')).toEqual([]);
    remaining(f, 60_000);
    expect(await f.before('r2', { subagent_type: 'domain-solver', background: true, task_id: 's' })).toMatchObject({ allowed: true });
    expect(f.ops('dispatch.resume')).toMatchObject([{ detail: { declarationConsumed: true } }]);
  });

  it('a replay of an admitted synchronous call stays allowed after the reserve is reached', async () => {
    const f = stateFixture({ budget }), args = { subagent_type: 'domain-solver', background: false };
    await f.assign('domain-solver');
    const first = await f.before('sync', args);
    remaining(f, 1);
    expect(await f.before('sync', args)).toEqual(first);
    expect(f.ops('task.execution')).toHaveLength(1);
  });

  it('never concerns the Verifier, whose dispatch keeps its own checks', async () => {
    const f = stateFixture({ budget });
    await f.dispatch('s');
    await f.write('s', 'work/c.txt', 'candidate');
    const { version } = await f.exec('s', 'package.publish', { candidate: { ref: await f.publish('s', 'work/c.txt'), start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
    remaining(f, 10_000);
    await f.exec('root', 'challenge.assign', { role: 'verifier', challenge: 'X', version });
    expect(await f.before('v', { subagent_type: 'verifier', background: true })).toMatchObject({ allowed: true });
  });

  it('is off by default', async () => {
    const f = stateFixture();
    await f.assign('domain-solver');
    remaining(f, 10);
    expect(await f.before('d', { subagent_type: 'domain-solver', background: true })).toMatchObject({ allowed: true });
  });
});

describe('V14-1B denial categories', () => {
  it.each([
    ['budget', 'budget denied', 'budget'],
    ['http run total', 'denied: http run total', 'budget'],
    ['solver closure: grace budget exhausted', 'denied: solver closure: grace budget exhausted', 'closure'],
    ['dispatch', 'denied: dispatch', 'dispatch'],
    ['tool not permitted', 'denied: tool not permitted', 'policy'],
    ['async jobs disabled', 'denied: async jobs disabled', 'policy'],
    ['job arguments', 'denied: job arguments', 'validation'],
    ['artifact source', 'denied: artifact source', 'artifact_source'],
    ['connection reset', 'denied: connection reset', 'transport'],
    ['duplicate tool call', 'denied: duplicate tool call', 'state'],
    ['a code nobody listed', 'denied: a code nobody listed', 'other'],
    ['toString', 'denied: toString', 'other']
  ] as const)('%s is %s-classified by its exact code and keeps its message', (code, audit, category) => {
    const denied = new ControlDenied(code, 'synthetic detail', undefined);
    expect([denied.auditMessage, denied.category]).toEqual([audit, category]);
    expect(denied.message.startsWith(audit)).toBe(true);
    expect(denied.message).not.toContain(`category`);
  });

  it('the detail never decides the category', () => {
    expect(new ControlDenied('unlisted', 'budget').category).toBe('other');
    expect(new ControlDenied('budget ').category).toBe('other');
  });

  it('only the audit of a refused tool check or call carries it', async () => {
    const f = stateFixture();
    await f.dispatch('s');
    const reply = await messageOf(f.exec('s', 'http.batch', { requests: [] }));
    expect(reply).toBe('denied: http batch disabled');
    expect(await messageOf(f.before('none', { subagent_type: 'domain-solver', background: true }))).toContain('no challenge declared for role');
    await messageOf(f.c.handle('ghost', 'model.call', { agent: 'domain-solver' }));
    const denials = f.c.audit.filter(r => !r.allow);
    expect(denials.find(r => r.op === 'tool.execute')!.detail).toMatchObject({ tool: 'http.batch', denialCategory: 'policy' });
    expect(denials.find(r => r.op === 'tool.before')!.detail).toMatchObject({ denialCategory: 'dispatch' });
    expect(denials.filter(r => r.op !== 'tool.execute' && r.op !== 'tool.before').length).toBeGreaterThan(0);
    for (const r of denials) if (r.op !== 'tool.execute' && r.op !== 'tool.before') expect(r.detail ?? {}).not.toHaveProperty('denialCategory');
  });
});
