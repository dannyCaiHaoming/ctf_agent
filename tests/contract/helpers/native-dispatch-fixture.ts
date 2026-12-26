import type { ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { ControlOptions, RunBudget } from '../../../apps/launcher/src/control-service.js';
import { buildControlService, createControlHarness, type ControlHarnessOptions, type HarnessChallengeSpec } from './control-service-harness.js';
import { createToolCaller, materialsIn, sharedChallenges, storeIn, stubClient } from './bound-service.js';
import type { TempCleanup } from './temp-cleanup.js';
import { internalsOf } from './control-service-internals.js';

/**
 * Per-case fixtures for the V14 native dispatch path (task call registers the execution, the child's first message
 * binds it, a native notice ends it), shared by the ControlService, Critic, job, static-analyst and closure contract
 * files. Built on `createControlHarness`; every service, store, counter and listener belongs to the caller's per-case
 * `temp` registry. Nothing here asserts, swallows a refusal or supplies a result that could let a negative case pass.
 */

export interface NativeFixtureOptions {
  runId: string;
  budget?: Partial<RunBudget>;
  ids?: readonly string[];
  url?: string | null;
  /** Extra per-challenge spec (material files, material records). */
  challenge?: (id: string) => Partial<HarnessChallengeSpec>;
  /** Default `{}` (a store without redactions); false runs without an ExperienceStore. */
  store?: false | { redactions?: string[] };
  redactions?: readonly string[];
  isolationNoticeAckMs?: number;
  expiresInMs?: number;
  context?: ControlOptions['context'];
  disabledRoles?: readonly string[];
  onAudit?: ControlOptions['onAudit'];
  /** Default: a scripted `promptAsync` that resolves `{ data: undefined }`; false leaves the client without one. */
  promptAsync?: false | ((input: any) => Promise<unknown>);
  /** Further harness options (injected clock, probe, limits, backend) forwarded as given; applied over the fields above. */
  harness?: Partial<ControlHarnessOptions>;
}

const NATIVE_BUDGET = { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10 };

export function createNativeFixture(temp: TempCleanup, o: NativeFixtureOptions) {
  const promptAsync = o.promptAsync === undefined ? async () => ({ data: undefined }) : o.promptAsync;
  const h = createControlHarness(temp, {
    runId: o.runId,
    budget: { ...NATIVE_BUDGET, ...o.budget } as RunBudget,
    challenges: (o.ids ?? ['X']).map(id => ({ id, target: o.url ?? null, ...o.challenge?.(id) })),
    ...(o.store !== false ? { store: o.store ?? {} } : {}),
    expiresInMs: o.expiresInMs ?? 3_600_000,
    ...(o.redactions !== undefined ? { redactions: o.redactions } : {}),
    ...(o.isolationNoticeAckMs !== undefined ? { isolationNoticeAckMs: o.isolationNoticeAckMs } : {}),
    ...(o.context !== undefined ? { context: o.context } : {}),
    ...(o.disabledRoles !== undefined ? { disabledRoles: o.disabledRoles as never } : {}),
    ...(o.onAudit !== undefined ? { onAudit: o.onAudit } : {}),
    ...(promptAsync ? { client: { promptAsync } } : {}),
    ...o.harness
  });
  const c = h.service;
  let n = 0;
  const exec = (sid: string, tool: string, args: object = {}) => h.execute(sid, tool, args, { callID: `x${++n}`, messageID: `m${n}` });
  const assign = (role: string, challenge = 'X', extra: object = {}) => exec('root', 'challenge.assign', { role, challenge, ...extra });
  /** `tool.before` of the root `task` call under the given call id. */
  const before = (callID: string, args: object) => h.before('root', 'task', args, { callID });
  /** `tool.before` of an arbitrary tool for a session. */
  const check = (sid: string, tool: string, args: object = {}) => h.before(sid, tool, args, { callID: `b${++n}` });
  /** The latest execution of a child session. */
  const execution = (child: string) => h.execution(child);
  /**
   * Registers the task call naming the child, declares the challenge unless resuming (or, by default, for a
   * recovery-critic), approves the task call and sends the child's first message. Returns the execution ref.
   */
  const dispatch = async (child: string, opts: {
    role?: string; background?: boolean; resume?: boolean; version?: string; challenge?: string | null; prompt?: string;
  } = {}) => {
    const { role = 'domain-solver', background = true, resume = false, version, prompt } = opts;
    const challenge = opts.challenge === undefined ? (role === 'recovery-critic' ? null : 'X') : opts.challenge;
    const callID = `dispatch-${++n}`;
    h.setIdentity(child, role);
    h.recordTask(callID, child);
    if (!resume && challenge !== null) await assign(role, challenge, version ? { version } : {});
    await before(callID, { subagent_type: role, background, ...(resume ? { task_id: child } : {}), ...(prompt ? { prompt } : {}) });
    await c.handle(child, 'chat.message', { agent: role, messageID: `u-${callID}` });
    return execution(child).ref;
  };
  /** Native background notice for the child's latest execution, with a synthetic result. */
  const finish = (child: string, state: 'completed' | 'error' = 'completed', messageID = `done-${++n}`) => c.handle('root', 'chat.message', {
    agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true,
      text: `<task id="${child}" state="${state}">\n<summary>Background task ${state === 'error' ? 'failed' : 'completed'}: [ctf:${execution(child).ref}]</summary>\n<result>synthetic</result>` }]
  }) as Promise<any>;
  const complete = (child: string) => finish(child);
  /** Native failure notice without a result body. */
  const failedNotice = (child: string, messageID: string) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true,
    text: `<task id="${child}" state="error">\n<summary>Background task failed: [ctf:${execution(child).ref}]</summary>` }] }) as Promise<any>;
  const write = (sid: string, path: string, content: string | Buffer) => exec(sid, 'workspace.write', typeof content === 'string'
    ? { path, content } : { path, content: content.toString('base64'), encoding: 'base64' });
  const publish = async (sid: string, path: string) => (await exec(sid, 'artifact.publish', { source: 'file', path })).ref as string;
  const ops = (op: string) => c.audit.filter(r => r.op === op);
  const http = async (sid: string, path: string) => (await exec(sid, 'http.request', { url: `${o.url}/${path}` })).resource as string;
  const job = (sid: string, script: string, args: object = {}) => exec(sid, 'job.run', { argv: [process.execPath, '-e', script], ...args });
  const read = (args: object) => exec('critic', 'artifact.read', args);
  const isolate = (child: string) => c.isolateChildReliabilityStop(child, 'model_request_timeout');
  const stopRefs = (child: string) => (execution(child) as any).reliabilityStop.refs as string[];
  const prepare = (sid: string, placement: string, visibleVersion?: string) =>
    h.prepare(sid, { placement, messageID: `p${++n}`, callID: `p${n}`, ...(visibleVersion ? { visibleVersion } : {}) });
  return {
    h, c, root: h.dir, store: h.store, client: h.client, prompt: h.promptAsync!, options: h.options,
    exec, assign, before, check, dispatch, execution, finish, complete, failedNotice, write, publish, ops, http, job, read,
    isolate, stop: isolate, stopRefs, prepare
  };
}

/** Loopback target: `/hold/<name>` answers only when released, everything else at once. The body is the first path segment. */
export async function holdingTarget(temp: TempCleanup) {
  const held = new Map<string, ServerResponse>();
  const server = createServer((req, res) => {
    const [, first, name] = req.url!.split('/');
    if (first === 'hold') held.set(name!, res); else res.end(first);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  temp.register(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Waits until the held request has reached the target; times out with an error otherwise. */
    arrived: (name: string) => vi.waitFor(() => { if (!held.has(name)) throw new Error(`request ${name} has not arrived`); }),
    release: (name: string, body: string) => { held.get(name)!.end(body); }
  };
}

/**
 * V14.1 switch-projection fixture: challenge X with one material, a workbook switch and optional disabled roles.
 * The expiry sits half a minute past the hour, so whole-minute budget facts do not roll over within a test.
 */
export function createSwitchFixture(temp: TempCleanup, o: { runId: string; budget?: Partial<RunBudget>; workbook?: boolean; disabledRoles?: string[] }) {
  const f = createNativeFixture(temp, {
    runId: o.runId, budget: o.budget, store: {}, expiresInMs: 3_630_000, context: { workbook: o.workbook ?? true },
    ...(o.disabledRoles ? { disabledRoles: o.disabledRoles } : {}),
    challenge: () => ({ files: { 'note.txt': 'synthetic\n' }, materials: [{ name: 'note.txt', size: 10, sha256: 'a'.repeat(64) }] })
  });
  const { c } = f;
  /** The stored execution record of the latest dispatch of a child session (planted records included). */
  const live = (child: string): any => [...internalsOf(c).executions.values()].filter((e: any) => e.childID === child).at(-1);
  const start = async (child: string, role = 'recovery-critic', resume = false) => {
    await f.dispatch(child, { role, resume });
    return live(child);
  };
  const note = (sid: string) => f.exec(sid, 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'critic checked' });
  const facts = (e: any) => internalsOf(c).decisionFacts(e) as Record<string, unknown>;
  /** A session of a role that is not dispatched natively here, with its running execution. */
  const plant = (sid: string, role: string, challengeId: string | undefined = 'X', version?: string) => {
    c.bindings.set(sid, { sessionID: sid, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: f.options.expiresAt, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) } as never);
    internalsOf(c).executions.set(`ex-${sid}`, { ref: `ex-${sid}`, childID: sid, role: role as never, state: 'running', run: o.runId, parent: 'root', ...(challengeId ? { challengeId } : {}), ...(version ? { version } : {}), delivered: true, source: { status: 'conflict' } as never } as never);
  };
  const project = async (sid: string, placement = 'chat.message', visibleVersion?: string) => {
    const res = await f.prepare(sid, placement, visibleVersion);
    return { res, text: (res.text ?? '') as string, body: res.text === undefined ? undefined : JSON.parse(res.text.slice(res.text.indexOf('{'))) };
  };
  const packageVersion = async () => {
    await start('s', 'domain-solver');
    await f.exec('s', 'workspace.write', { path: 'work/c.txt', content: 'candidate' });
    const { ref } = await f.exec('s', 'artifact.publish', { source: 'file', path: 'work/c.txt' });
    const { version } = await f.exec('s', 'package.publish', { candidate: { ref, start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
    await f.finish('s');
    return version as string;
  };
  /** Declares for `X` and clears again; returns the reply with what the host recorded before clearing. */
  const assignOnce = async (role: string, extra: object = {}) => {
    const reply = await f.assign(role, 'X', extra);
    const declared = internalsOf(f.c).declarationRecords.get('root')!.get(role as never)?.challenge;
    const audited = f.c.audit.filter(r => r.op === 'assign').at(-1)!.detail as { role: string; warnings?: string[] };
    await f.exec('root', 'challenge.unassign', { role });
    return { reply, declared, audited };
  };
  return { ...f, assignOnce, assign: (role = 'domain-solver', extra: object = {}) => f.assign(role, 'X', extra), live, start, note, facts, plant, project, packageVersion };
}

export interface BoundHostOptions {
  budget?: Partial<RunBudget>; ids?: readonly string[]; target?: string | null; deployment?: Record<string, unknown> | null;
  toolMounts?: Array<{ source: string; target: string }>; expiresInMs?: number; workbook?: boolean; callbackBackend?: ControlOptions['callbackBackend'];
}

/**
 * V12 host control layer: sessions are bound directly (no dispatch call), each solver `solver-<id>` and the `critic`
 * with one running execution. `secret` is the caller's own redaction; `deployment: null` omits the deployment.
 */
export function createBoundHostFixture(temp: TempCleanup, secret: string, {
  budget = {}, ids = ['X', 'Y', 'Z'], target = null, deployment = { mode: 'local-docker' }, toolMounts, expiresInMs = 30 * 60_000, workbook = true, callbackBackend
}: BoundHostOptions = {}) {
  const h = createControlHarness(temp, {
    runId: 'A', store: {}, redactions: [secret], context: { workbook }, expiresInMs,
    budget: { maxModelCalls: 100, maxObservableTokens: 100_000, allowHttpBatch: true, ...budget } as RunBudget,
    ...(deployment ? { deployment: deployment as never } : {}), ...(toolMounts ? { toolMounts } : {}), ...(callbackBackend ? { callbackBackend } : {}),
    challenges: ids.map(id => ({ id, target })),
    client: { get: async ({ sessionID }) => ({ data: { id: sessionID, parentID: 'root' } }) }
  });
  const { service, store } = h;
  const bind = (sessionID: string, role: 'domain-solver' | 'recovery-critic', challengeId?: string) => {
    service.bindings.set(sessionID, { sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + expiresInMs, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) });
    internalsOf(service).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', mode: 'sync', run: 'A', parent: 'root', ...(challengeId ? { challengeId } : {}), delivered: true, source: { status: 'conflict' } as never } as never);
  };
  for (const id of ids) bind(`solver-${id}`, 'domain-solver', id);
  bind('critic', 'recovery-critic');
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown> = {}) => service.handle(session, 'tool.execute', { tool, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const context = async (session: string) => {
    const { text } = await service.handle(session, 'context.prepare', { placement: 'compacting' }) as { text: string };
    return { text, value: JSON.parse(text.slice(text.indexOf('\n') + 1)) as Record<string, any> };
  };
  const resources = () => [...internalsOf(service).resources.values()] as Array<{ tool: string; state: string; paced?: boolean; result?: string }>;
  return { service, store: store!, call, context, resources };
}

/** Checkpoint 與 compaction 走相同的背景派發流程，保留每案自己的時鐘、預算及訊息讀取。 */
export function createModelSessionFixture(temp: TempCleanup, root: string, options: {
  budget: RunBudget; expiresInMs: number; context?: ControlOptions['context'];
  messages?: (input: { sessionID: string }) => Promise<{ data: unknown[] }>;
}) {
  const materials = materialsIn(root), store = storeIn(temp, root);
  const agents = new Map<string, string>();
  const { session } = stubClient();
  const client = { session: {
    ...session, messages: options.messages ?? session.messages,
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } })
  } };
  const service = buildControlService({
    client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    expiresAt: Date.now() + options.expiresInMs, budget: options.budget, challenges: sharedChallenges(materials, ['X']),
    ...(options.context ? { context: options.context } : {})
  });
  temp.register(() => service.stopAll('cleanup'));
  service.bindRoot('root');
  const { call: exec, next } = createToolCaller(service);
  const dispatch = async (sid: string, role = 'domain-solver', taskId?: string) => {
    agents.set(sid, role);
    if (role !== 'recovery-critic') await exec('root', 'challenge.assign', { role, challenge: 'X' });
    const callID = `t${next()}`;
    await service.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: true, ...(taskId ? { task_id: taskId } : {}) } });
    await service.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: sid }, output: 'running' });
    await service.handle(sid, 'chat.message', { agent: role });
  };
  return { service, agents, exec, next, dispatch };
}
