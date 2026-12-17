import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlDenied, ControlService, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';

// V14-1B contract tests: stop refs by execution, stagnation in registration order, the dispatch time reserve and denial categories.
// Synthetic data and loopback listeners only; no model, no container, no external network.

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanups.splice(0).reverse()) await f(); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v14-state-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const messageOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);

/** Loopback target: `/hold/<name>` answers only when released, everything else at once. The body is the last path segment. */
async function target() {
  const held = new Map<string, ServerResponse>();
  const server = createServer((req, res) => {
    const [, first, name] = req.url!.split('/');
    if (first === 'hold') held.set(name!, res); else res.end(first);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    arrived: (name: string) => vi.waitFor(() => expect(held.has(name)).toBe(true)),
    release: (name: string, body: string) => { held.get(name)!.end(body); } };
}

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
function fixture({ budget = {} as Partial<RunBudget>, url = null as string | null, ids = ['X'] as readonly string[] } = {}) {
  const root = tempDir(), store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const agents = new Map<string, string>(), tasks: Array<{ callID: string; child: string }> = [];
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' },
      parts: tasks.map(t => ({ type: 'tool', tool: 'task', callID: t.callID, state: { metadata: { sessionId: t.child } } })) }] }),
    children: async () => ({ data: [] }), abort: async () => ({ data: true }), promptAsync: async () => ({ data: undefined })
  } };
  const options = { client: client as never, runId: 'state', experienceStore: store, expiresAt: Date.now() + 3_600_000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10, ...budget },
    challenges: ids.map(id => {
      const materialsDir = join(root, id, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      return { id, title: null, target: url ? { protocol: 'http', url, host: '127.0.0.1', port: Number(new URL(url).port) } : null, reachability: null, materials: [], materialsDir };
    }) };
  const c = new ControlService(options as never);
  cleanups.push(() => c.stopAll('test'));
  c.bindRoot('root');
  let n = 0;
  const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
  const assign = (role: string, challenge = 'X') => exec('root', 'challenge.assign', { role, challenge });
  const before = (callID: string, args: object) => c.handle('root', 'tool.before', { tool: 'task', callID, args }) as Promise<any>;
  const dispatch = async (child: string, { role = 'domain-solver', background = true, resume = false } = {}) => {
    const callID = `dispatch-${++n}`;
    agents.set(child, role); tasks.push({ callID, child });
    if (!resume && role !== 'recovery-critic') await assign(role);
    await before(callID, { subagent_type: role, background, ...(resume ? { task_id: child } : {}) });
    await c.handle(child, 'chat.message', { agent: role, messageID: `u-${callID}` });
    return execution(child).ref;
  };
  /** The latest execution of a child session. */
  const execution = (child: string) => c.executionSnapshot().filter(e => e.childID === child).at(-1)!;
  const complete = (child: string) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID: `done-${++n}`, parts: [{ type: 'text', synthetic: true,
    text: `<task id="${child}" state="completed">\n<summary>Background task completed: [ctf:${execution(child).ref}]</summary>\n<result>synthetic</result>` }] });
  const stop = (child: string) => c.isolateChildReliabilityStop(child, 'model_request_timeout');
  const stopRefs = (child: string) => (execution(child) as any).reliabilityStop.refs as string[];
  const write = (sid: string, path: string, content: string) => exec(sid, 'workspace.write', { path, content });
  const publish = async (sid: string, path: string) => (await exec(sid, 'artifact.publish', { source: 'file', path })).ref as string;
  const ops = (op: string) => c.audit.filter(r => r.op === op);
  return { c, options, exec, assign, before, dispatch, execution, complete, stop, stopRefs, write, publish, ops };
}

describe('V14-1B stop refs are those the stopped execution itself published', () => {
  it('a resumed session lists what this turn published, including old content and an older source, and nothing of the earlier turn', async () => {
    const t = await target(), f = fixture({ url: t.url });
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
    const f = fixture();
    await f.dispatch('s');
    await f.write('s', 'work/large.txt', 'a'.repeat(40_000));
    expect(f.c.publicationSnapshot().map(p => p.source.kind)).toContain('recon');
    await f.stop('s');
    expect(f.stopRefs('s')).toEqual([]);
  });
});

describe('V14-1B stagnation is judged in registration order', () => {
  const budget = { solverStagnationThreshold: 3 };
  async function solving(extra: Partial<RunBudget> = {}) {
    const t = await target(), f = fixture({ url: t.url, budget: { ...budget, ...extra } });
    await f.dispatch('s');
    const get = (path: string) => f.exec('s', 'http.request', { url: `${t.url}/${path}` });
    /** Registers now; the returned function lets it settle. */
    const hold = async (name: string) => {
      const work = get(`hold/${name}`);
      await t.arrived(name);
      return (body: string) => { t.release(name, body); return work; };
    };
    const closure = () => (f.c as any).solverClosures.get(f.execution('s').ref);
    return { f, get, hold, closure, closures: () => f.ops('solver.closure') };
  }

  it('later settlements wait for an earlier call, and closure follows once when the gap is filled', async () => {
    const { get, hold, closure, closures } = await solving();
    const first = await hold('a');
    await get('same'); await get('same');
    expect(closures()).toHaveLength(0);
    expect(closure()).toMatchObject({ streak: 0, evaluatedUpTo: 0 });
    await first('same');
    expect(closures()).toMatchObject([{ detail: { trigger: 'stagnation', streak: 3, threshold: 3, tool: 'http.request' } }]);
    expect(closure().settledOutcomes.size).toBe(0);
  });

  it('a different result registered in between breaks the streak, whatever the settling order', async () => {
    const { get, hold, closure, closures } = await solving();
    await get('same');
    const middle = await hold('m');
    // By arrival this would be three identical results in a row.
    await get('same'); await get('same');
    expect(closures()).toHaveLength(0);
    await middle('other');
    expect(closures()).toHaveLength(0);
    expect(closure()).toMatchObject({ streak: 2, evaluatedUpTo: 4 });
    await get('same');
    expect(closures()).toHaveLength(1);
  });

  it('progress drops calls registered before it, in flight or buffered', async () => {
    const { f, get, hold, closure, closures } = await solving();
    const early = await hold('a');
    await get('same'); await get('same');
    expect(closure().settledOutcomes.size).toBe(2);
    await f.exec('s', 'recon.note', { slot: 'facts', text: 'synthetic observation' });
    expect(closure()).toMatchObject({ streak: 0, resetFloor: 3, evaluatedUpTo: 3 });
    expect(closure().settledOutcomes.size).toBe(0);
    await early('same');
    expect(closure()).toMatchObject({ streak: 0, evaluatedUpTo: 3 });
    await get('same'); await get('same');
    expect(closures()).toHaveLength(0);
    await get('same');
    expect(closures()).toHaveLength(1);
  });

  it('an unknown cleanup breaks the streak without blocking it; its late confirmation and a repeated settlement are ignored', async () => {
    const { f, get, hold, closure, closures } = await solving();
    await get('same'); await get('same');
    const lost = await hold('l');
    const resource = [...(f.c as any).resources.values()].at(-1);
    (f.c as any).settleResource(resource, 'cleanup_unknown');
    expect(closure()).toMatchObject({ streak: 0, evaluatedUpTo: 3 });
    await get('same');
    await lost('same');
    // The late confirmation still settles the resource itself.
    expect(resource).toMatchObject({ state: 'settled', outcomeRecorded: true });
    expect(closure()).toMatchObject({ streak: 1, evaluatedUpTo: 4 });
    (f.c as any).settleResource(resource, 'completed');
    expect(closure()).toMatchObject({ streak: 1, evaluatedUpTo: 4 });
    await get('same');
    expect(closures()).toHaveLength(0);
    await get('same');
    expect(closures()).toHaveLength(1);
  });

  it('the end of the execution clears the buffer, and a resume starts at zero', async () => {
    const { f, get, hold, closure, closures } = await solving();
    const open = await hold('a');
    await get('same'); await get('same');
    const ended = closure();
    expect(ended.settledOutcomes.size).toBe(2);
    await f.complete('s');
    expect(ended.settledOutcomes.size).toBe(0);
    await open('same').catch(() => undefined);
    expect(ended).toMatchObject({ streak: 0, evaluatedUpTo: 0 });
    await f.dispatch('s', { resume: true });
    await get('same'); await get('same');
    expect(closures()).toHaveLength(0);
    expect(closure()).toMatchObject({ streak: 2, nextOutcomeOrder: 2 });
  });

  it('the bookkeeping never appears in the resource snapshot', async () => {
    const { f, get } = await solving();
    await get('same');
    for (const key of ['outcomeOrder', 'outcomeRecorded', 'hadCleanupUnknown', 'background']) expect(f.c.resourceSnapshot()[0]).not.toHaveProperty(key);
    expect(() => structuredClone(f.c.resourceSnapshot())).not.toThrow();
  });
});

describe('V14-1B minDispatchRemainingMs', () => {
  const REFUSED = 'denied: dispatch: insufficient remaining time for new dispatch', budget = { minDispatchRemainingMs: 60_000 };
  /** Freezes the host clock with exactly `remaining` ms left. */
  const remaining = (f: ReturnType<typeof fixture>, ms: number) => { const at = f.options.expiresAt - ms; vi.spyOn(Date, 'now').mockImplementation(() => at); };

  it('refuses strictly below the reserve, allows exactly it, and a refusal consumes no declaration', async () => {
    const f = fixture({ budget });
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
    const f = fixture({ budget });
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
    const f = fixture({ budget }), args = { subagent_type: 'domain-solver', background: false };
    await f.assign('domain-solver');
    const first = await f.before('sync', args);
    remaining(f, 1);
    expect(await f.before('sync', args)).toEqual(first);
    expect(f.ops('task.execution')).toHaveLength(1);
  });

  it('never concerns the Verifier, whose dispatch keeps its own checks', async () => {
    const f = fixture({ budget });
    await f.dispatch('s');
    await f.write('s', 'work/c.txt', 'candidate');
    const { version } = await f.exec('s', 'package.publish', { candidate: { ref: await f.publish('s', 'work/c.txt'), start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
    remaining(f, 10_000);
    await f.exec('root', 'challenge.assign', { role: 'verifier', challenge: 'X', version });
    expect(await f.before('v', { subagent_type: 'verifier', background: true })).toMatchObject({ allowed: true });
  });

  it('is off by default', async () => {
    const f = fixture();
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
    ['recon closure: model-call budget exhausted', 'denied: recon closure: model-call budget exhausted', 'closure'],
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
    const f = fixture();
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
