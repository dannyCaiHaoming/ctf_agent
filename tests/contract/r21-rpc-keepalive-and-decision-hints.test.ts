import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type IncomingHttpHeaders} from 'node:http';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startControlRpc} from '../../apps/launcher/src/control-rpc.js';
import {ControlDenied, ControlService} from '../../apps/launcher/src/control-service.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {createCtfAgentHooks} from '../../apps/opencode-plugin/src/index.js';

// r21 (role-review design §3.6 / §3.7): long control RPC keepalive, challenge.assign undelivered_skill_refs and
// Coordinator stop_and_report reminders for open hypotheses and post-Critic workbook progress. Synthetic data only.
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const gate = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return {promise, resolve}; };

/** Tracks intervals created and cleared through the globals, so a test can assert no heartbeat timer outlives its request. */
function intervalLedger() {
  const created = new Set<unknown>(), cleared = new Set<unknown>();
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => { const t = realSet(fn, ms); created.add(t); return t; }) as never);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(((t: any) => { cleared.add(t); return realClear(t); }) as never);
  return {created, live: () => [...created].filter(t => !cleared.has(t))};
}
const post = async (rpc: {url: string; token: string}, input: Record<string, unknown>, opts: {heartbeat?: boolean; signal?: AbortSignal} = {}) =>
  fetch(rpc.url, {method: 'POST', signal: opts.signal, headers: {authorization: `Bearer ${rpc.token}`, ...(opts.heartbeat ? {'x-ctf-heartbeat': '1'} : {})},
    body: JSON.stringify({sessionID: 's1', operation: 'tool.execute', input})});

describe('r21 §1: long control RPC keepalive', () => {
  it('a long successful heartbeat request gets leading newlines and then the { result } body', async () => {
    const ledger = intervalLedger();
    const rpc = await startControlRpc(async () => { await sleep(120); return {ok: 'synthetic'}; }, {heartbeatIntervalMs: 25}); cleanups.push(rpc.close);
    const response = await post(rpc, {tool: 'synthetic'}, {heartbeat: true});
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toMatch(/^\n{2,}\{/);
    expect(JSON.parse(text)).toEqual({result: {ok: 'synthetic'}});
    expect(ledger.created.size).toBe(1);
    expect(ledger.live()).toEqual([]);
  });

  it('a handler settling before the first tick keeps the original replies (200 { result } / 403 { error }) even with the header', async () => {
    const rpc = await startControlRpc(async (_id, _op, input) => {
      if ((input as {deny?: boolean}).deny) throw new ControlDenied('synthetic refusal');
      return 'fast';
    }, {heartbeatIntervalMs: 1000}); cleanups.push(rpc.close);
    const ok = await post(rpc, {}, {heartbeat: true});
    expect(ok.status).toBe(200); expect(await ok.text()).toBe('{"result":"fast"}');
    const denied = await post(rpc, {deny: true}, {heartbeat: true});
    expect(denied.status).toBe(403); expect(await denied.json()).toEqual({error: 'denied: synthetic refusal'});
  });

  it('without the header a long handler sends no heartbeat and a refusal is still HTTP 403', async () => {
    const rpc = await startControlRpc(async () => { await sleep(80); throw new ControlDenied('synthetic refusal'); }, {heartbeatIntervalMs: 20}); cleanups.push(rpc.close);
    const response = await post(rpc, {});
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('{"error":"denied: synthetic refusal"}');
  });

  it('a long ControlDenied after heartbeats ends the 200 stream with { error } and the plugin throws the original refusal', async () => {
    const rpc = await startControlRpc(async (_id, operation) => {
      if (operation === 'tool.before') return {allowed: true, rpcTimeoutMs: 70_000};
      await sleep(100); throw new ControlDenied('synthetic late refusal');
    }, {heartbeatIntervalMs: 20}); cleanups.push(rpc.close);
    const raw = await post(rpc, {}, {heartbeat: true});
    expect(raw.status).toBe(200);
    const text = await raw.text();
    expect(text.startsWith('\n')).toBe(true);
    expect(JSON.parse(text)).toEqual({error: 'denied: synthetic late refusal'});

    const hooks = createCtfAgentHooks({controlUrl: rpc.url, controlToken: rpc.token, tools: ['http.request']});
    const args = {url: 'http://127.0.0.1:1'};
    await hooks['tool.execute.before']!({sessionID: 's1', tool: 'ctf_http_request', callID: 'late'}, {args});
    await expect(hooks.tool!.ctf_http_request!.execute(args as never, {sessionID: 's1', abort: new AbortController().signal} as never)).rejects.toThrow('denied: synthetic late refusal');
  });

  it('the plugin sends x-ctf-heartbeat only above 60s and parses a newline-prefixed reply', async () => {
    const seen: Array<{operation: string; headers: IncomingHttpHeaders}> = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
      const operation = JSON.parse(Buffer.concat(chunks).toString()).operation as string;
      seen.push({operation, headers: request.headers});
      if (operation === 'tool.before') { response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({result: {allowed: true, rpcTimeoutMs: seen.length === 1 ? 70_000 : 30_000}})); return; }
      response.writeHead(200, {'content-type': 'application/json'}); response.write('\n'); await sleep(20); response.write('\n');
      response.end(JSON.stringify({result: {synthetic: true}}));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); cleanups.push(() => new Promise(r => server.close(r)));
    const port = (server.address() as {port: number}).port;
    const hooks = createCtfAgentHooks({controlUrl: `http://127.0.0.1:${port}/control`, controlToken: 'synthetic-token-0123456789abcdef0123', tools: ['http.request']});
    const args = {url: 'http://127.0.0.1:1'}, context = {sessionID: 's1', abort: new AbortController().signal} as never;
    await hooks['tool.execute.before']!({sessionID: 's1', tool: 'ctf_http_request', callID: 'long'}, {args});
    expect(await hooks.tool!.ctf_http_request!.execute(args as never, context)).toEqual({title: 'http.request', output: '{"synthetic":true}'});
    const args2 = {url: 'http://127.0.0.1:1'};
    await hooks['tool.execute.before']!({sessionID: 's1', tool: 'ctf_http_request', callID: 'short'}, {args: args2});
    await hooks.tool!.ctf_http_request!.execute(args2 as never, context);
    const executes = seen.filter(s => s.operation === 'tool.execute');
    expect(executes.map(s => s.headers['x-ctf-heartbeat'])).toEqual(['1', undefined]);
    // Hooks using the 15s default never ask for heartbeats.
    expect(seen.filter(s => s.operation === 'tool.before').every(s => s.headers['x-ctf-heartbeat'] === undefined)).toBe(true);
  });

  it('a plugin abort after heartbeats began keeps the transport-loss refusal (control unavailable), not a reply error', async () => {
    let handlerSignal: AbortSignal | undefined;
    const rpc = await startControlRpc(async (_id, operation, _input, signal) => {
      if (operation === 'tool.before') return {allowed: true, rpcTimeoutMs: 70_000};
      handlerSignal = signal;
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
      return 'never sent';
    }, {heartbeatIntervalMs: 20}); cleanups.push(rpc.close);
    const hooks = createCtfAgentHooks({controlUrl: rpc.url, controlToken: rpc.token, tools: ['http.request']});
    const args = {url: 'http://127.0.0.1:1'}, abort = new AbortController();
    await hooks['tool.execute.before']!({sessionID: 's1', tool: 'ctf_http_request', callID: 'aborted'}, {args});
    const pending = hooks.tool!.ctf_http_request!.execute(args as never, {sessionID: 's1', abort: abort.signal} as never);
    await sleep(80); abort.abort();
    await expect(pending).rejects.toThrow('denied: control unavailable');
    await vi.waitFor(() => expect(handlerSignal?.aborted).toBe(true));
  });

  it('a client abort during heartbeats aborts the handler signal and leaves no live interval', async () => {
    const ledger = intervalLedger();
    const ticking = gate(), aborted = gate();
    const rpc = await startControlRpc(async (_id, _op, _input, signal) => {
      setTimeout(ticking.resolve, 60);
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
      aborted.resolve(); return 'late';
    }, {heartbeatIntervalMs: 20}); cleanups.push(rpc.close);
    const client = new AbortController();
    const response = await post(rpc, {}, {heartbeat: true, signal: client.signal});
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
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
      return 'never sent';
    }, {heartbeatIntervalMs: 20});
    const response = await post(rpc, {}, {heartbeat: true});
    expect(response.status).toBe(200);
    const body = response.text().catch(error => error);
    await sleep(50);
    await rpc.close();
    expect(handlerSignal?.aborted).toBe(true);
    const settled = await body;
    expect(typeof settled === 'string' ? settled : '').not.toContain('never sent');
    expect(ledger.live()).toEqual([]);
  });

  it('rejects a non-positive or non-integer heartbeat interval', async () => {
    await expect(startControlRpc(async () => null, {heartbeatIntervalMs: 0})).rejects.toThrow('heartbeatIntervalMs');
    await expect(startControlRpc(async () => null, {heartbeatIntervalMs: 1.5})).rejects.toThrow('heartbeatIntervalMs');
  });
});

function serviceFixture(context: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'r21-')); cleanups.push(() => rmSync(root, {recursive: true, force: true}));
  const skillRoot = join(root, 'skills');
  mkdirSync(join(skillRoot, 'synth-method', 'references'), {recursive: true});
  writeFileSync(join(skillRoot, 'synth-method', 'SKILL.md'), '---\nname: synth-method\ndescription: Synthetic method skill. Second sentence.\n---\nbody\n');
  writeFileSync(join(skillRoot, 'synth-method', 'references', 'a-noted.md'), '---\ndescription: Synthetic usage note.\n---\n# A\n');
  writeFileSync(join(skillRoot, 'synth-method', 'references', 'b-plain.md'), '# B\nplain body\n');
  const materials = join(root, 'workspace/X/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); cleanups.push(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot, context: context as never,
    expiresAt: Date.now() + 30 * 60000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
    challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, role, challenge] of [['recon-x', 'recon', 'X'], ['solver-x', 'domain-solver', 'X'], ['recon-y', 'recon', 'Y'], ['solver-y', 'domain-solver', 'Y']] as const) {
    service.bindings.set(id, {sessionID: id, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: challenge});
    // Solver sessions carry no running execution, so a new domain-solver assign is not refused by the one-solver slot.
    if (role !== 'domain-solver') (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  // Each assign starts from a cleared declaration, like a Coordinator re-declaring before another dispatch.
  const assign = async (role: string, challenge: string) => { await call('root', 'challenge.unassign', {role}); return call('root', 'challenge.assign', {role, challenge}); };
  return {service, store, call, note, assign};
}
const REFS = ['a-noted — Synthetic usage note.', 'b-plain'];
const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};

describe('r21 §2: challenge.assign undelivered_skill_refs', () => {
  it('is absent on an empty workbook, present for domain-solver once entries exist, never for other roles', async () => {
    const {assign, note} = serviceFixture();
    expect(await assign('domain-solver', 'X')).toEqual({challenge: 'X'});
    await note('recon-x', {slot: 'facts', text: 'synthetic fact on X'});
    expect(await assign('domain-solver', 'X')).toEqual({challenge: 'X', undelivered_skill_refs: REFS});
    expect(await assign('recon', 'X')).toEqual({challenge: 'X'});
    await note('solver-x', {slot: 'candidate', text: 'synthetic candidate'});
    expect(await assign('engineer', 'X')).toEqual({challenge: 'X'});
  });

  it('stops once a working-role projection of that challenge carried skill_references; other challenges stay independent', async () => {
    const {service, assign, note} = serviceFixture();
    await note('recon-x', {slot: 'facts', text: 'synthetic fact on X'});
    await note('recon-y', {slot: 'facts', text: 'synthetic fact on Y'});
    const full = await service.handle('recon-x', 'context.prepare', {messageID: 'p1', placement: 'chat.message'}) as any;
    // Delivered without a presented skill_references block: still undelivered.
    await service.handle('recon-x', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'p1', contextDeliveries: [{version: full.version, placement: 'chat.message', messageID: 'p1'}]});
    expect((await assign('domain-solver', 'X')).undelivered_skill_refs).toEqual(REFS);
    (service as any).recordCompletedSkill(service.bindings.get('recon-x'), 'synth-method');
    const withRefs = await service.handle('recon-x', 'context.prepare', {placement: 'tool.execute.after', callID: 'k1', visibleVersion: full.version}) as any;
    expect(withRefs.text).toContain('skill_references');
    // Prepared but not yet presented: still undelivered.
    expect((await assign('domain-solver', 'X')).undelivered_skill_refs).toEqual(REFS);
    await service.handle('recon-x', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'p2', contextDeliveries: [{version: withRefs.version, placement: 'tool.execute.after', callID: 'k1'}]});
    expect(service.audit.some(a => a.op === 'context.presented' && (a.detail as any).challenge === 'X' && (a.detail as any).skill_references)).toBe(true);
    expect(await assign('domain-solver', 'X')).toEqual({challenge: 'X'});
    expect(await assign('domain-solver', 'Y')).toEqual({challenge: 'Y', undelivered_skill_refs: REFS});
  });

  it('is off when methodIndex, skillReferences or workbook is disabled, and an assign refusal is unchanged', async () => {
    for (const context of [{methodIndex: false}, {skillReferences: false}, {workbook: false}]) {
      const {assign, store} = serviceFixture(context);
      store.note({run: 'A', challenge: 'X', session: 'recon-x', role: 'recon', call: 'seed', message: 'm0'}, {slot: 'facts', text: 'seed fact'}, () => true);
      expect(await assign('domain-solver', 'X')).toEqual({challenge: 'X'});
    }
    const {assign} = serviceFixture();
    await expect(assign('domain-solver', 'Z')).rejects.toThrow(/^denied/);
  });
});

describe('r21 §3: stop_and_report reminders for open hypotheses and post-Critic workbook progress', () => {
  const stop = (call: ReturnType<typeof serviceFixture>['call'], args: Record<string, unknown> = {}) =>
    call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', ...args});
  const critic = (call: ReturnType<typeof serviceFixture>['call'], args: Record<string, unknown> = {}) =>
    call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X', ...args});

  it('lists open hypotheses and open questions until they are closed; the note is always recorded; skip_review_reason silences it', async () => {
    const {service, call, note} = serviceFixture();
    const q = await note('recon-x', OPEN_QUESTION);
    const h = await note('solver-x', {slot: 'hypotheses', status: 'open', text: 'synthetic open hypothesis'});
    const before = service.audit.filter(a => a.op === 'progress.note' && a.allow).length;
    // r22: the open question (default status open) is listed after the open hypothesis.
    // r28: with no applicable Critic note yet, working-role facts/hypotheses are also listed.
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: open hypotheses [${h.id}]`), expect.stringContaining(`X: open questions [${q.id}]`), expect.stringContaining(`X: no applicable recovery-critic note yet for workbook entries [${h.id}]`)]);
    expect(service.audit.filter(a => a.op === 'progress.note' && a.allow)).toHaveLength(before + 1);
    expect(await stop(call, {skip_review_reason: 'deadline reached'})).not.toHaveProperty('warnings');
    const hs = await note('solver-x', {slot: 'hypotheses', status: 'supported', text: 'synthetic hypothesis supported', supersedes: h.id});
    const noCritic = expect.stringContaining(`X: no applicable recovery-critic note yet for workbook entries [${hs.id}]`);
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: open questions [${q.id}]`), noCritic]);
    await note('recon-x', {...OPEN_QUESTION, status: 'answered', supersedes: q.id});
    expect((await stop(call)).warnings).toEqual([noCritic]);
  });

  it('lists facts/hypotheses written by working roles after the latest Critic note for that challenge; a newer Critic note clears it', async () => {
    const {call, note} = serviceFixture();
    const q1 = await note('recon-x', OPEN_QUESTION);
    const openQ = (ids: number[]) => expect.stringContaining(`X: open questions [${ids.join(',')}]`);
    const fx0 = await note('recon-x', {slot: 'facts', text: 'synthetic fact before review'});
    // No Critic note yet: r28 lists each challenge's working-role entries as unreviewed. X's open question is reminded on X only.
    const fy0 = await note('recon-y', {slot: 'facts', text: 'synthetic fact on Y before any review'});
    expect((await stop(call, {challenge: 'Y'})).warnings).toEqual([expect.stringContaining(`Y: no applicable recovery-critic note yet for workbook entries [${fy0.id}]`)]);
    expect((await stop(call)).warnings).toEqual([openQ([q1.id]), expect.stringContaining(`X: no applicable recovery-critic note yet for workbook entries [${fx0.id}]`)]);
    // A Critic review never closes a question.
    await critic(call);
    expect((await stop(call)).warnings).toEqual([openQ([q1.id])]);
    const f = await note('solver-x', {slot: 'facts', text: 'synthetic fact after review'});
    const q2 = await note('recon-x', OPEN_QUESTION);
    const q3 = await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question after review'});
    // Open questions of every author are listed; post-Critic progress counts working-role facts/hypotheses only.
    expect((await stop(call)).warnings).toEqual([openQ([q1.id, q2.id, q3.id]), expect.stringContaining(`X: workbook entries after the latest Critic review [${f.id}]`)]);
    // A review of Y does not cover X.
    await critic(call, {challenge: 'Y'});
    expect((await stop(call)).warnings).toHaveLength(2);
    await critic(call);
    expect((await stop(call)).warnings).toEqual([openQ([q1.id, q2.id, q3.id])]);
    // Only answering or dropping a question (supersedes) clears it, whoever wrote it.
    await note('recon-x', {...OPEN_QUESTION, status: 'dropped', supersedes: q1.id});
    await note('recon-x', {...OPEN_QUESTION, status: 'answered', supersedes: q2.id});
    expect((await stop(call)).warnings).toEqual([openQ([q3.id])]);
    await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question settled', status: 'answered', supersedes: q3.id});
    expect(await stop(call)).not.toHaveProperty('warnings');
    // Y's own review dates Y entries only.
    const fy = await note('solver-y', {slot: 'facts', text: 'synthetic fact on Y'});
    expect((await stop(call, {challenge: 'Y'})).warnings).toEqual([expect.stringContaining(`Y: workbook entries after the latest Critic review [${fy.id}]`)]);
    expect(await stop(call)).not.toHaveProperty('warnings');
  });

  it('an active target_unreachable fact suppresses the open-hypothesis, open-question and post-Critic reminders for that challenge', async () => {
    const {service, call, note} = serviceFixture();
    await note('recon-x', OPEN_QUESTION);
    await critic(call);
    await note('solver-x', {slot: 'hypotheses', status: 'open', text: 'synthetic open hypothesis'});
    expect((await stop(call)).warnings).toEqual([expect.stringContaining('open hypotheses'), expect.stringContaining('open questions'), expect.stringContaining('after the latest Critic review')]);
    vi.spyOn((service as any).reachability, 'snapshot').mockReturnValue({X: {active: true}});
    expect(await stop(call)).not.toHaveProperty('warnings');
  });

  // r28: with no applicable Critic note for a challenge, working-role facts/hypotheses get a non-blocking reminder.
  const NO_CRITIC = 'no applicable recovery-critic note yet';
  const stopAll = (call: ReturnType<typeof serviceFixture>['call']) =>
    call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop'});

  it('r28: an empty workbook or only Coordinator questions does not trigger the no-Critic reminder', async () => {
    const {call} = serviceFixture();
    expect(await stop(call)).not.toHaveProperty('warnings');
    const q = await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question'});
    const warnings = (await stop(call)).warnings as string[];
    expect(warnings).toEqual([expect.stringContaining(`X: open questions [${q.id}]`)]);
    expect(warnings.some(w => w.includes(NO_CRITIC))).toBe(false);
  });

  it('r28: an active target_unreachable fact suppresses the no-Critic reminder for that challenge', async () => {
    const {service, call, note} = serviceFixture();
    const f = await note('recon-x', {slot: 'facts', text: 'synthetic fact without review'});
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: ${NO_CRITIC} for workbook entries [${f.id}]`)]);
    vi.spyOn((service as any).reachability, 'snapshot').mockReturnValue({X: {active: true}});
    expect(await stop(call)).not.toHaveProperty('warnings');
  });

  it('r28: a named Critic note on X does not cover Y; an unnamed stop reminds Y only', async () => {
    const {call, note} = serviceFixture();
    await note('recon-x', {slot: 'facts', text: 'synthetic fact on X'});
    const fy = await note('recon-y', {slot: 'facts', text: 'synthetic fact on Y'});
    await critic(call);
    expect((await stopAll(call)).warnings).toEqual([expect.stringContaining(`Y: ${NO_CRITIC} for workbook entries [${fy.id}]`)]);
  });

  it('r28: a legacy Critic note without challenge applies to every challenge', async () => {
    const {service, call, note} = serviceFixture();
    await note('recon-x', {slot: 'facts', text: 'synthetic fact on X'});
    await note('solver-y', {slot: 'hypotheses', status: 'supported', text: 'synthetic supported hypothesis on Y'});
    expect(((await stopAll(call)).warnings as string[]).filter(w => w.includes(NO_CRITIC))).toHaveLength(2);
    await call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic legacy review'});
    expect(service.audit.some(a => a.op === 'progress.note' && a.allow && a.role === 'recovery-critic' && (a.detail as any)?.challenge === undefined)).toBe(true);
    expect(await stopAll(call)).not.toHaveProperty('warnings');
  });
});
