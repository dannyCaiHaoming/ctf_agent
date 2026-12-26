import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ControlDenied, type ControlService, PRODUCT_DISABLED_ROLES, ROLES, normalizeNativeToolArgs, parseCompletionNotice } from '../../apps/launcher/src/control-service.js';
import * as controlServiceEntry from '../../apps/launcher/src/control-service.js';
import * as policy from '../../apps/launcher/src/control/policy.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { buildControlService } from './helpers/control-service-harness.js';

// 宿主端的原生派工判斷：派工引數正規化、子會話綁定、完成通知配對與角色准入。Pi extension 的 `subagent` 走同一條路徑。
// 只用合成資料，不啟動引擎。`task`（v1）拼法是仍保留的過渡別名。
const tempDir = (prefix: string) => temp.tempDir(prefix);
const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.useRealTimers(); } });

/** Pi runtime 送給父會話的原生完成通知（pi-bridge `completionNotice` 的格式）。 */
const backgroundResult = (input: { sessionID: string; state: string; ref: string; body?: string }) =>
  `<background-result kind="subagent" sessionID="${input.sessionID}" state="${input.state}" description="[ctf:${input.ref}]">\n${input.body ?? 'report'}\n</background-result>`;

function dispatchFixture() {
  const dir = tempDir('native-dispatch-');
  const materialsDir = join(dir, 'X', 'materials');
  mkdirSync(materialsDir, { recursive: true });
  const identities: Record<string, any> = {};
  const parentMessages: Record<string, any[]> = {};
  const store = new ExperienceStore(join(dir, 'experience.sqlite'));
  temp.register(() => store.close());
  const client = {
    session: {
      get: async ({ sessionID }: any) => ({ data: identities[sessionID] }),
      messages: async ({ sessionID }: any) => ({ data: parentMessages[sessionID] ?? [] }),
      children: async () => ({ data: [] }),
      abort: async () => ({ data: true }),
      promptAsync: async () => ({ data: undefined })
    }
  };
  const c = buildControlService({
    client: client as never, runId: 'run', experienceStore: store,
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10 },
    expiresAt: Date.now() + 600_000, workdir: join(dir, 'engine'), skillRoot: join(dir, 'skills'),
    challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }] as never
  });
  temp.register(() => c.stopAll('cleanup'));
  c.bindRoot('root');
  return { c, identities, parentMessages, dir, store };
}

async function assignAndDispatch(f: ReturnType<typeof dispatchFixture>, options: { callID?: string; tool?: 'subagent' | 'task'; args?: Record<string, unknown> } = {}) {
  const callID = options.callID ?? 'disp1';
  const tool = options.tool ?? 'subagent';
  await f.c.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'X' }, callID: `assign-${callID}`, messageID: 'm-assign' });
  const approval = await f.c.handle('root', 'tool.before', { tool, callID, args: options.args ?? { agent: 'domain-solver', description: 'work', prompt: 'go' } }) as any;
  const exec = f.c.audit.findLast((a: any) => a.op === 'task.execution' && (a.detail as any).callID === callID)!;
  const ref = (exec.detail as any).ref as string;
  return { approval, ref, callID, tool };
}

/** 父會話裡這次派工呼叫仍在執行中的 `subagent` part。 */
const runningPart = (callID: string, description: string) => ({ info: { id: 'm', sessionID: 'root', role: 'user' },
  parts: [{ type: 'tool', tool: 'subagent', callID, state: { status: 'running', input: { description } } }] });

/** Binds the dispatched child from the running native dispatch part and scripts its finished report turn. */
async function startResumableChild(f: ReturnType<typeof dispatchFixture>, d: Awaited<ReturnType<typeof assignAndDispatch>>) {
  f.identities.child = { parentID: 'root', agent: 'domain-solver', title: d.approval.taskDescription };
  f.parentMessages.root = [runningPart(d.callID, d.approval.taskDescription)];
  await f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
  f.parentMessages.child = [
    { info: { id: 'u-child', sessionID: 'child', role: 'user' }, parts: [] },
    { info: { id: 'a-child', sessionID: 'child', role: 'assistant', parentID: 'u-child', finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'report' }] }
  ];
}

const rejectionOf = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);

describe('native dispatch arguments, child binding, correlation and completion replay', () => {
  it('normalizes subagent/task native dispatch arguments and refuses synonym conflicts', () => {
    expect(normalizeNativeToolArgs('subagent', { agent: 'domain-solver', sessionID: 's', description: 'd', prompt: 'p' })).toEqual({
      subagent_type: 'domain-solver', task_id: 's', description: 'd', prompt: 'p', background: true
    });
    expect(normalizeNativeToolArgs('subagent', { agent: 'domain-solver', background: true })).toMatchObject({ subagent_type: 'domain-solver', background: true });
    expect(() => normalizeNativeToolArgs('subagent', { agent: 'domain-solver', background: false })).toThrow(/subagent always runs in the background/);
    expect(normalizeNativeToolArgs('task', { agent: 'domain-solver', sessionID: 's', background: false })).toMatchObject({ subagent_type: 'domain-solver', task_id: 's', background: false });
    expect(normalizeNativeToolArgs('task', { subagent_type: 'domain-solver', task_id: 's' })).toEqual({ subagent_type: 'domain-solver', task_id: 's' });
    for (const [tool, args] of [
      ['subagent', { agent: 'domain-solver', subagent_type: 'verifier' }],
      ['subagent', { sessionID: 'a', task_id: 'b' }],
      ['task', { agent: 'domain-solver', subagent_type: 'verifier' }],
      ['read', { path: 'a', filePath: 'b' }],
      ['skill', { id: 'a', name: 'b' }]
    ] as const) expect(() => normalizeNativeToolArgs(tool, args), `${tool} ${JSON.stringify(args)}`).toThrow(/native arguments/);
    expect(normalizeNativeToolArgs('read', { path: 'skills/x' })).toEqual({ filePath: 'skills/x' });
    expect(normalizeNativeToolArgs('skill', { id: 'x' })).toEqual({ name: 'x' });
    expect(normalizeNativeToolArgs('skill', { id: 'x', name: 'x' })).toEqual({ name: 'x' });
  });

  it('recognizes subagent/task in ControlService toolAfter and refuses sessionID/sessionId conflicts', async () => {
    for (const tool of ['subagent', 'task'] as const) {
      const f = dispatchFixture();
      const { callID } = await assignAndDispatch(f, { tool });
      await expect(f.c.handle('root', 'tool.after', { tool, callID, metadata: { sessionID: 'a', sessionId: 'b' }, output: '' })).rejects.toThrow(/completion correlation/);
      await f.c.handle('root', 'tool.after', { tool, callID, metadata: { sessionID: 'childA' }, output: 'native' });
      const correlate = f.c.audit.findLast((a: any) => a.op === 'task.correlate')!;
      expect(correlate.detail).toMatchObject({ callID, childSessionID: 'childA', childBoundToCaller: false });
      await expect(f.c.handle('root', 'tool.before', { tool, callID: `${callID}-bad`, args: { agent: 'domain-solver', subagent_type: 'verifier' } })).rejects.toThrow(/native arguments/);
      await expect(f.c.handle('root', 'tool.before', { tool, callID: `${callID}-bad-session`, args: { agent: 'domain-solver', sessionID: 'a', task_id: 'b' } })).rejects.toThrow(/native arguments/);
    }
  });

  it('binds a child from pre-tool.after only with one running matching part and all four server-side facts', async () => {
    const setup = async () => {
      const f = dispatchFixture();
      const d = await assignAndDispatch(f);
      f.identities.child = { parentID: 'root', agent: 'domain-solver', title: d.approval.taskDescription };
      f.parentMessages.root = [runningPart(d.callID, d.approval.taskDescription)];
      return { ...f, ...d };
    };
    const ok = await setup();
    await ok.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    expect(ok.c.bindings.has('child')).toBe(true);
    expect(ok.c.audit.findLast((a: any) => a.op === 'bind' && a.sessionID === 'child')!.detail).toMatchObject({ via: 'dispatch', sdkParentID: 'root', sdkAgent: 'domain-solver', callID: ok.callID });
    // Main path uses the metadata sessionID and does not require the four facts.
    const main = dispatchFixture();
    const d = await assignAndDispatch(main);
    main.identities.child = { parentID: 'root', agent: 'domain-solver', title: 'any title' };
    main.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: d.callID,
      state: { status: 'completed', metadata: { sessionID: 'child' } } }] }];
    await main.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    expect(main.c.bindings.has('child')).toBe(true);
    // 每一例只改一個事實；`detail` 指出拒絕落在哪個分支，避免被別的檢查先攔下而看似通過。
    type Setup = Awaited<ReturnType<typeof setup>>;
    const part = (f: Setup) => f.parentMessages.root![0].parts[0];
    const bindFailure = (detail: string) => expect.stringContaining(`"detail":"${detail}"`);
    const negatives: Array<[string, (f: Setup) => void, unknown]> = [
      ['wrong parent', f => { f.identities.child.parentID = 'other'; }, bindFailure('parent not bound')],
      ['wrong agent', f => { f.identities.child.agent = 'verifier'; }, bindFailure('hook agent differs from SDK agent')],
      // title 與 input.description 同時改，只留 `[ctf:<ref>]` 缺失這一項。
      ['missing ref in title', f => { f.identities.child.title = 'no ref'; part(f).state.input.description = 'no ref'; }, bindFailure('native call child mismatch')],
      ['description differs from title', f => { part(f).state.input.description = 'different'; }, bindFailure('native call child mismatch')],
      ['part not running', f => { part(f).state.status = 'completed'; }, bindFailure('native call child mismatch')],
      ['two matching parts', f => { f.parentMessages.root![0].parts.push(structuredClone(part(f))); }, bindFailure('native call child mismatch')],
      ['conflicting metadata', f => { part(f).state = { status: 'completed', metadata: { sessionID: 'child', sessionId: 'other' } }; }, 'native dispatch metadata conflict'],
      ['two parts naming different children', f => {
        part(f).state = { status: 'completed', metadata: { sessionID: 'child' } };
        f.parentMessages.root![0].parts.push({ ...structuredClone(part(f)), state: { status: 'completed', metadata: { sessionID: 'other' } } });
      }, 'native dispatch metadata conflict']
    ];
    for (const [name, mutate, detail] of negatives) {
      const f = await setup();
      mutate(f);
      const refused = await rejectionOf(f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' }));
      expect(refused, name).toBeInstanceOf(ControlDenied);
      expect(refused, name).toMatchObject({ auditMessage: 'denied: unbound session', detail });
      expect(f.c.bindings.has('child'), name).toBe(false);
    }
  });

  it('ends starting and resumed running background executions on task.event error', async () => {
    // Starting failure.
    const starting = dispatchFixture();
    const d0 = await assignAndDispatch(starting, { callID: 'start1' });
    await starting.c.handle('root', 'task.event', { callID: d0.callID, state: 'error', error: 'boom' });
    expect(starting.c.executionSnapshot().find((e: any) => e.callID === d0.callID)).toMatchObject({ state: 'failed', delivered: true, delivery: 'stop_reply', result: 'boom' });
    expect(starting.c.audit.some((a: any) => a.op === 'task.start.failed' && a.detail.ref === d0.ref)).toBe(true);
    // Resumed running failure.
    const f = dispatchFixture();
    const d = await assignAndDispatch(f, { callID: 'disp1' });
    await startResumableChild(f, d);
    const notice = backgroundResult({ sessionID: 'child', state: 'completed', ref: d.ref });
    await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'n1', parts: [{ type: 'text', synthetic: true, text: notice }] });
    const resumed = await f.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'resume1', args: { agent: 'domain-solver', sessionID: 'child', description: 'again', prompt: 'again' } }) as any;
    expect(resumed).toMatchObject({ allowed: true, taskBackground: true });
    const resumedRef = (f.c.audit.findLast((a: any) => a.op === 'task.execution' && a.detail.callID === 'resume1')!.detail as any).ref;
    expect(f.c.executionSnapshot().find((e: any) => e.callID === 'resume1')).toMatchObject({ state: 'running', childID: 'child' });
    await f.c.handle('root', 'task.event', { callID: 'resume1', state: 'error', error: 'resume failed' });
    expect(f.c.executionSnapshot().find((e: any) => e.callID === 'resume1')).toMatchObject({ state: 'failed', result: 'resume failed' });
    expect(f.c.audit.some((a: any) => a.op === 'task.start.failed' && a.detail.ref === resumedRef)).toBe(true);
  });

  it('accepts both completion notice formats, replays the same message id idempotently and refuses a different id', async () => {
    const v1 = (ref: string, child = 'child') => `<task id="${child}" state="completed">\n<summary>Background task completed: [ctf:${ref}]</summary>\nreport\n</task>`;
    for (const format of ['v2', 'v1'] as const) {
      const f = dispatchFixture();
      const d = await assignAndDispatch(f);
      await startResumableChild(f, d);
      const text = format === 'v2' ? backgroundResult({ sessionID: 'child', state: 'completed', ref: d.ref }) : v1(d.ref);
      expect(parseCompletionNotice(text)?.ref).toBe(d.ref);
      const body = { agent: 'coordinator', messageID: 'n1', parts: [{ type: 'text', synthetic: true, text }] };
      const reply = await f.c.handle('root', 'chat.message', body) as any;
      expect(reply.completionDisplays).toHaveLength(1);
      expect(reply.completionDisplays[0]).toMatchObject({ ref: d.ref, role: 'domain-solver' });
      // Consume the notice through a root model.call, then replay the same canonical message id.
      await f.c.handle('root', 'model.call', { agent: 'coordinator', provider: 'p', model: 'm', messageID: 'u-root', requestMessageIDs: ['n1'], contextDeliveries: [] });
      expect(f.c.audit.some((a: any) => a.op === 'task.delivered' && a.detail.ref === d.ref)).toBe(true);
      const replay = await f.c.handle('root', 'chat.message', body) as any;
      expect(replay).toEqual(reply);
      expect(f.c.audit.some((a: any) => a.op === 'task.completion.replayed' && a.detail.messageID === 'n1')).toBe(true);
      expect(f.c.audit.filter((a: any) => a.op === 'task.completion')).toHaveLength(1);
      await expect(f.c.handle('root', 'chat.message', { ...body, messageID: 'n2' })).rejects.toThrow('duplicate completion');
      expect(f.c.audit.some((a: any) => a.op === 'task.completion.ignored' && a.detail.ref === d.ref)).toBe(true);
    }
  });
});

describe('local stop: completion notices and host wake in either order', () => {
  it('rejects completed notices after localStop and delivers the stop facts exactly once, whichever of the native notice and the host wake arrives first', async () => {
    const setupIsolated = async () => {
      const dir = tempDir('native-wake-');
      const materialsDir = join(dir, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      const store = new ExperienceStore(join(dir, 'memory.sqlite'));
      temp.register(() => store.close());
      const sentWakes: Array<{ sessionID: string; messageID?: string; text: string }> = [];
      let parentTitle = '';
      const client = {
        session: {
          abort: async () => ({ data: true }),
          promptAsync: async (input: { sessionID: string; messageID?: string; parts: Array<{ text: string }> }) => {
            sentWakes.push({ sessionID: input.sessionID, messageID: input.messageID, text: input.parts[0]!.text });
            return { data: { id: input.messageID ?? 'msg_wake' } };
          },
          messages: async () => ({ data: [runningPart('c1', parentTitle)] }),
          get: async () => ({ data: { id: 'child-1', parentID: 'root', agent: 'domain-solver', title: parentTitle } })
        }
      };
      const svc = buildControlService({
        runId: 'run-wake', client: client as never, experienceStore: store,
        budget: { maxModelCalls: 20, maxToolJobs: 4, maxObservableTokens: 200_000,
          modelRequestTimeoutMs: 10_000, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: 2 },
        expiresAt: Date.now() + 600_000, workdir: join(dir, 'engine'), skillRoot: join(dir, 'skills'),
        challenges: [{ id: 'ch1', title: null, target: null, reachability: null, materials: [], materialsDir }] as never
      });
      temp.register(() => svc.stopAll('cleanup'));
      svc.bindRoot('root');
      await svc.handle('root', 'tool.execute', { tool: 'challenge.assign', callID: 'c0', messageID: 'm0', args: { role: 'domain-solver', challenge: 'ch1' } });
      const disp = await svc.handle('root', 'tool.before', { tool: 'subagent', callID: 'c1', args: { agent: 'domain-solver', description: 'work', prompt: 'go' } }) as { taskDescription: string };
      parentTitle = disp.taskDescription;
      const ref = /\[ctf:([a-f0-9-]+)\]/.exec(disp.taskDescription)![1]!;
      await svc.handle('root', 'tool.after', { tool: 'subagent', callID: 'c1', metadata: { sessionID: 'child-1' }, output: 'started' });
      await svc.handle('child-1', 'chat.message', { agent: 'domain-solver', messageID: 'u-child', parts: [{ type: 'text', text: 'go' }] });
      await svc.isolateChildReliabilityStop('child-1', 'model_stream_stalled');
      expect(sentWakes).toHaveLength(1);
      return { svc, ref, wake: sentWakes[0]! };
    };
    const send = (svc: ControlService, messageID: string, text: string) =>
      svc.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true, text }] }) as Promise<{ completionDisplays?: unknown[] }>;
    const ofRef = (svc: ControlService, op: string, ref: string) => svc.audit.filter(a => a.op === op && (a.detail as { ref?: string } | undefined)?.ref === ref);
    const notice = (ref: string, state: string, body: string) => backgroundResult({ sessionID: 'child-1', state, ref, body });

    // Case A: the first notice after localStop is state="completed": refused, nothing delivered.
    const firstCompleted = await setupIsolated();
    await expect(send(firstCompleted.svc, 'msg_bad_first', notice(firstCompleted.ref, 'completed', 'done'))).rejects.toThrow('duplicate completion');
    expect(ofRef(firstCompleted.svc, 'task.result', firstCompleted.ref)).toHaveLength(0);

    // Case B: the native interrupted notice arrives first; the host wake that follows is refused, so the parent gets one notice.
    const nativeFirst = await setupIsolated();
    const nativeNotice = notice(nativeFirst.ref, 'interrupted', 'Subagent interrupted');
    const first = await send(nativeFirst.svc, 'msg_native_1', nativeNotice);
    expect(first.completionDisplays).toHaveLength(1);
    await expect(send(nativeFirst.svc, nativeFirst.wake.messageID!, nativeFirst.wake.text)).rejects.toThrow('duplicate completion');
    expect(nativeFirst.svc.audit.findLast(a => a.op === 'task.completion.ignored')!.detail)
      .toEqual({ ref: nativeFirst.ref, reason: 'already delivered before host wake', messageID: nativeFirst.wake.messageID });
    // A replay of the accepted notice stays idempotent.
    expect(await send(nativeFirst.svc, 'msg_native_1', nativeNotice)).toEqual(first);
    await nativeFirst.svc.handle('root', 'model.call', { agent: 'coordinator', requestMessageIDs: ['msg_native_1'], contextDeliveries: [] });
    expect(ofRef(nativeFirst.svc, 'task.result', nativeFirst.ref)).toHaveLength(1);
    expect(ofRef(nativeFirst.svc, 'task.delivered', nativeFirst.ref)).toHaveLength(1);
    await expect(send(nativeFirst.svc, 'msg_third', notice(nativeFirst.ref, 'error', 'third'))).rejects.toThrow('duplicate completion');

    // Case C: the host wake arrives first; the native interrupted notice that follows is paired once without re-delivery.
    const wakeFirst = await setupIsolated();
    const woken = await send(wakeFirst.svc, wakeFirst.wake.messageID!, wakeFirst.wake.text);
    expect(woken.completionDisplays).toHaveLength(1);
    const companion = await send(wakeFirst.svc, 'msg_native_2', notice(wakeFirst.ref, 'interrupted', 'Subagent interrupted'));
    expect(companion.completionDisplays ?? []).toHaveLength(0);
    await wakeFirst.svc.handle('root', 'model.call', { agent: 'coordinator', requestMessageIDs: [wakeFirst.wake.messageID!, 'msg_native_2'], contextDeliveries: [] });
    expect(ofRef(wakeFirst.svc, 'task.result', wakeFirst.ref)).toHaveLength(1);
    expect(ofRef(wakeFirst.svc, 'task.delivered', wakeFirst.ref)).toHaveLength(1);
    expect(wakeFirst.svc.audit.filter(a => a.op === 'task.completion.ignored')).toHaveLength(0);
    await expect(send(wakeFirst.svc, 'msg_done_late', notice(wakeFirst.ref, 'completed', 'done'))).rejects.toThrow('duplicate completion');
  });
});

describe('control roles and native tool policy', () => {
  it('preserves public entry compatibility, reference identity and role/policy tables without private leaks', () => {
    expect(ROLES).toBe(policy.ROLES);
    expect(PRODUCT_DISABLED_ROLES).toBe(policy.PRODUCT_DISABLED_ROLES);
    expect(controlServiceEntry.ROLES).toBe(policy.ROLES);
    expect(controlServiceEntry.PRODUCT_DISABLED_ROLES).toBe(policy.PRODUCT_DISABLED_ROLES);
    expect(normalizeNativeToolArgs).toBe(policy.normalizeNativeToolArgs);
    expect(controlServiceEntry.normalizeNativeToolArgs).toBe(policy.normalizeNativeToolArgs);
    expect(Object.keys(controlServiceEntry)).toHaveLength(35);
    for (const name of ['isRole', 'DISPATCH', 'NATIVE_TOOL_ROLES', 'isDispatchTool', 'SUBAGENT_WORDING', 'subagentWording'])
      expect(Object.keys(controlServiceEntry), name).not.toContain(name);
    // The facade re-exports exactly these policy names; every other policy export stays private to the launcher.
    const publicPolicy = ['CHALLENGE_PHASES', 'CRITIC_SETTLED_READ_GENERIC_HINT', 'ControlDenied', 'EXPERIENCE_TOOLS', 'MANAGED_TOOLS', 'PRODUCT_DISABLED_ROLES', 'PROGRESS_TOOLS',
      'ROLES', 'SOLVER_TOOLS', 'STOP_BLOCKERS', 'normalizeNativeToolArgs'];
    expect(Object.keys(policy).filter(name => Object.keys(controlServiceEntry).includes(name)).sort()).toEqual(publicPolicy);
    for (const name of Object.keys(policy).filter(name => !publicPolicy.includes(name))) expect(Object.keys(controlServiceEntry), name).not.toContain(name);

    expect(ROLES).toEqual(['coordinator', 'intake', 'recon', 'reference', 'strategy', 'domain-solver', 'engineer', 'verifier', 'recovery-critic', 'static-analyst']);
    expect(PRODUCT_DISABLED_ROLES).toEqual(['intake', 'recon', 'reference', 'strategy', 'engineer']);
    expect(policy.isRole('coordinator')).toBe(true);
    expect(policy.isRole('static-analyst')).toBe(true);
    for (const value of ['unknown', '', undefined, null, 1, ['coordinator']])
      expect(policy.isRole(value), String(value)).toBe(false);
    expect(policy.DISPATCH).toEqual({ coordinator: ROLES.filter(role => role !== 'coordinator') });
    expect(Object.keys(policy.DISPATCH)).toEqual(['coordinator']);
    expect(policy.NATIVE_TOOL_ROLES.skill).toBe(policy.ROLES);
    expect(policy.NATIVE_TOOL_ROLES.read).toBe(policy.ROLES);
    expect(policy.NATIVE_TOOL_ROLES.subagent).toEqual(['coordinator']);
    expect(policy.NATIVE_TOOL_ROLES.task).toEqual(['coordinator']);
    for (const tool of ['subagent', 'task']) expect(policy.isDispatchTool(tool), tool).toBe(true);
    for (const tool of ['read', 'skill', 'Subagent', null, undefined])
      expect(policy.isDispatchTool(tool), String(tool)).toBe(false);
  });

  it('keeps normalizeNativeToolArgs conflicts on the single ControlDenied identity and prioritizes role aliases', () => {
    let conflict: unknown;
    try { normalizeNativeToolArgs('read', { path: 'a', filePath: 'b' }); } catch (error) { conflict = error; }
    expect(conflict).toBeInstanceOf(ControlDenied);
    expect(conflict).toMatchObject({ auditMessage: 'denied: native arguments', category: 'validation', detail: 'path and filePath disagree' });

    const canonical = { nested: { items: [1, { value: 'x' }] } };
    const alias = { nested: { items: [1, { value: 'x' }] } };
    expect(canonical).not.toBe(alias);
    expect(canonical).toEqual(alias);
    expect(normalizeNativeToolArgs('read', { filePath: canonical, path: alias })).toEqual({ filePath: canonical });

    let compound: unknown;
    try {
      normalizeNativeToolArgs('subagent', { agent: 'domain-solver', subagent_type: 'verifier', sessionID: 'a', task_id: 'b', background: false });
    } catch (error) { compound = error; }
    expect(compound).toBeInstanceOf(ControlDenied);
    expect(compound).toMatchObject({ auditMessage: 'denied: native arguments', category: 'validation', detail: 'agent and subagent_type disagree' });
  });

  it('preserves non-object inputs, falsy values, unknown fields, key order and caller input', () => {
    for (const raw of [undefined, null, false, 0, 'text', [], ['x']])
      expect(normalizeNativeToolArgs('unknown.tool', raw)).toEqual({});
    const unknownInput = { keep: 1 };
    const unknownOutput = normalizeNativeToolArgs('unknown.tool', unknownInput);
    expect(unknownOutput).toEqual({ keep: 1 });
    expect(unknownOutput).not.toBe(unknownInput);

    const input = { agent: undefined, subagent_type: undefined, sessionID: null, task_id: null, description: '', prompt: false, extra: { keep: true } };
    const snapshot = structuredClone(input);
    const output = normalizeNativeToolArgs('task', input);
    expect(output).toEqual({ description: '', prompt: false, extra: { keep: true }, task_id: null });
    expect(Object.keys(output)).toEqual(['description', 'prompt', 'extra', 'task_id']);
    expect(input).toEqual(snapshot);
    expect(output).not.toBe(input);
    expect(Object.hasOwn(output, 'background')).toBe(false);
  });

  it('keeps task background default, explicit booleans, non-booleans and subagent background-only semantics', async () => {
    const defaulted = normalizeNativeToolArgs('task', { subagent_type: 'domain-solver' });
    expect(defaulted).toEqual({ subagent_type: 'domain-solver' });
    expect(Object.hasOwn(defaulted, 'background')).toBe(false);
    expect(normalizeNativeToolArgs('task', { subagent_type: 'domain-solver', background: true })).toEqual({ subagent_type: 'domain-solver', background: true });
    expect(normalizeNativeToolArgs('task', { subagent_type: 'domain-solver', background: false })).toEqual({ subagent_type: 'domain-solver', background: false });
    for (const value of ['false', 0, null, {}])
      expect(normalizeNativeToolArgs('task', { subagent_type: 'domain-solver', background: value })).toEqual({ subagent_type: 'domain-solver', background: value });
    expect(() => normalizeNativeToolArgs('subagent', { agent: 'domain-solver', background: false })).toThrow(/subagent always runs in the background/);
    expect(() => normalizeNativeToolArgs('subagent', { agent: 'domain-solver', background: null })).toThrow(/subagent always runs in the background/);
    expect(normalizeNativeToolArgs('subagent', { agent: 'domain-solver' })).toMatchObject({ subagent_type: 'domain-solver', background: true });
    expect(normalizeNativeToolArgs('subagent', { agent: 'domain-solver', background: undefined })).toMatchObject({ subagent_type: 'domain-solver', background: true });
    expect(normalizeNativeToolArgs('subagent', { agent: 'domain-solver', background: true })).toMatchObject({ subagent_type: 'domain-solver', background: true });

    for (const [background, expected] of [[undefined, false], [true, true], [false, false]] as const) {
      const f = dispatchFixture();
      await f.c.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'X' },
        callID: `assign-bg-${String(background)}`, messageID: 'm-assign-bg' });
      const args = { subagent_type: 'domain-solver', description: 'work', prompt: 'go', ...(background === undefined ? {} : { background }) };
      const reply = await f.c.handle('root', 'tool.before', { tool: 'task', callID: `task-bg-${String(background)}`, args }) as Record<string, unknown>;
      expect(reply).toMatchObject({ allowed: true, taskBackground: expected });
    }
    const f = dispatchFixture();
    const invalid = await rejectionOf(f.c.handle('root', 'tool.before', { tool: 'task', callID: 'task-bg-invalid',
      args: { subagent_type: 'domain-solver', background: 'false' } }));
    expect(invalid).toBeInstanceOf(ControlDenied);
    expect(invalid).toMatchObject({ auditMessage: 'denied: dispatch', category: 'dispatch', detail: 'background must be boolean' });
    // 經控制面的 `subagent` 同樣拒收前景派工，且不登記任何執行。
    const g = dispatchFixture();
    const foreground = await rejectionOf(g.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'subagent-foreground',
      args: { agent: 'domain-solver', description: 'work', prompt: 'go', background: false } }));
    expect(foreground).toMatchObject({ auditMessage: 'denied: dispatch', category: 'dispatch', detail: 'subagent always runs in the background' });
    expect(g.c.executionSnapshot()).toEqual([]);
  });

  it('subagentWording preserves error identity on non-matches and rebuilds changed dispatch text with its hint', () => {
    const plain = new Error('subagent_type task_id');
    expect(policy.subagentWording(plain)).toBe(plain);
    const otherCode = new ControlDenied('tool not permitted', 'subagent_type');
    expect(policy.subagentWording(otherCode)).toBe(otherCode);
    const noPrefix = new ControlDenied('dispatch');
    expect(policy.subagentWording(noPrefix)).toBe(noPrefix);
    const unchanged = new ControlDenied('dispatch', 'role not dispatchable');
    expect(policy.subagentWording(unchanged)).toBe(unchanged);

    const changed = new ControlDenied('dispatch', 'role not dispatchable', 'task must include subagent_type; resume task_id or dispatch a new task');
    const rewritten = policy.subagentWording(changed);
    expect(rewritten).toBeInstanceOf(ControlDenied);
    expect(rewritten).not.toBe(changed);
    expect(rewritten).toMatchObject({
      auditMessage: 'denied: dispatch', category: 'dispatch',
      detail: 'role not dispatchable. subagent must include agent; resume sessionID or dispatch a new subagent',
      message: 'denied: dispatch: role not dispatchable. subagent must include agent; resume sessionID or dispatch a new subagent'
    });
    const boundaries = new ControlDenied('dispatch', 'mytask_id not task_id; task must include subagent_type');
    expect(policy.subagentWording(boundaries)).toMatchObject({ detail: 'mytask_id not sessionID; subagent must include agent' });
  });

  it('applies v2 wording to subagent denials while keeping v1 task names and audit/detail compatibility', async () => {
    const missing = dispatchFixture();
    const missingError = await rejectionOf(missing.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'missing-agent',
      args: { description: 'work', prompt: 'go' } }));
    expect(missingError).toBeInstanceOf(ControlDenied);
    if (!(missingError instanceof ControlDenied)) throw new Error('expected ControlDenied');
    expect(missingError).toMatchObject({
      message: 'denied: dispatch: role not dispatchable. subagent must include agent (also when resuming with sessionID)',
      auditMessage: 'denied: dispatch', category: 'dispatch',
      detail: 'role not dispatchable. subagent must include agent (also when resuming with sessionID)'
    });
    expect(missing.c.audit.at(-1)).toMatchObject({ allow: false, reason: 'denied: dispatch',
      detail: { tool: 'subagent', callID: 'missing-agent', error: missingError.detail, denialCategory: 'dispatch' } });

    const unknown = dispatchFixture();
    const unknownError = await rejectionOf(unknown.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'unknown-agent',
      args: { agent: 'nobody', description: 'work', prompt: 'go' } }));
    expect(unknownError).toBeInstanceOf(ControlDenied);
    if (!(unknownError instanceof ControlDenied)) throw new Error('expected ControlDenied');
    expect(unknownError.auditMessage).toBe('denied: dispatch');
    expect(unknownError.category).toBe('dispatch');
    expect(unknownError.message).toContain('denied: dispatch: role not dispatchable. agent must be one of:');
    expect(unknownError.message).not.toContain('subagent_type');
    expect(unknownError.detail).toBe(unknownError.message.slice('denied: dispatch: '.length));
    expect(unknown.c.audit.at(-1)).toMatchObject({ allow: false, reason: 'denied: dispatch',
      detail: { tool: 'subagent', callID: 'unknown-agent', error: unknownError.detail, denialCategory: 'dispatch' } });

    const v1Missing = dispatchFixture();
    const v1MissingError = await rejectionOf(v1Missing.c.handle('root', 'tool.before', { tool: 'task', callID: 'v1-missing',
      args: { description: 'work', prompt: 'go' } }));
    expect(v1MissingError).toMatchObject({
      message: 'denied: dispatch: role not dispatchable. task must include subagent_type (also when resuming with task_id)',
      auditMessage: 'denied: dispatch', category: 'dispatch', detail: 'role not dispatchable'
    });
    expect(v1Missing.c.audit.at(-1)).toMatchObject({ allow: false, reason: 'denied: dispatch',
      detail: { tool: 'task', callID: 'v1-missing', error: 'role not dispatchable', denialCategory: 'dispatch' } });

    const v1Unknown = dispatchFixture();
    const v1UnknownError = await rejectionOf(v1Unknown.c.handle('root', 'tool.before', { tool: 'task', callID: 'v1-unknown',
      args: { agent: 'nobody' } }));
    expect(v1UnknownError).toMatchObject({ auditMessage: 'denied: dispatch', category: 'dispatch', detail: 'role not dispatchable' });
    expect((v1UnknownError as Error).message).toContain('subagent_type must be one of:');
    expect(v1Unknown.c.audit.at(-1)).toMatchObject({ allow: false, reason: 'denied: dispatch',
      detail: { tool: 'task', callID: 'v1-unknown', error: 'role not dispatchable', denialCategory: 'dispatch' } });

    const v2Resume = dispatchFixture();
    const v2Dispatched = await assignAndDispatch(v2Resume, { callID: 'v2-seed-dispatch' });
    v2Resume.identities.child = { parentID: 'root', agent: 'domain-solver', title: v2Dispatched.approval.taskDescription };
    v2Resume.parentMessages.root = [runningPart(v2Dispatched.callID, v2Dispatched.approval.taskDescription)];
    await v2Resume.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    const v2ResumeError = await rejectionOf(v2Resume.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'v2-resume-mismatch',
      args: { agent: 'verifier', sessionID: 'child', description: 'again', prompt: 'again' } }));
    expect(v2ResumeError).toBeInstanceOf(ControlDenied);
    if (!(v2ResumeError instanceof ControlDenied)) throw new Error('expected ControlDenied');
    expect(v2ResumeError).toMatchObject({
      message: 'denied: dispatch: sessionID was created as domain-solver; resume it with agent domain-solver or dispatch a new subagent',
      auditMessage: 'denied: dispatch', category: 'dispatch',
      detail: 'sessionID was created as domain-solver; resume it with agent domain-solver or dispatch a new subagent'
    });
    expect(v2Resume.c.audit.at(-1)).toMatchObject({ allow: false, reason: 'denied: dispatch',
      detail: { tool: 'subagent', callID: 'v2-resume-mismatch', error: v2ResumeError.detail, denialCategory: 'dispatch' } });

    const v1Resume = dispatchFixture();
    const v1Dispatched = await assignAndDispatch(v1Resume, { callID: 'v1-seed-dispatch' });
    v1Resume.identities.child = { parentID: 'root', agent: 'domain-solver', title: v1Dispatched.approval.taskDescription };
    v1Resume.parentMessages.root = [runningPart(v1Dispatched.callID, v1Dispatched.approval.taskDescription)];
    await v1Resume.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child-v1' });
    const v1ResumeError = await rejectionOf(v1Resume.c.handle('root', 'tool.before', { tool: 'task', callID: 'v1-resume-mismatch',
      args: { subagent_type: 'verifier', task_id: 'child', background: true } }));
    expect(v1ResumeError).toBeInstanceOf(ControlDenied);
    if (!(v1ResumeError instanceof ControlDenied)) throw new Error('expected ControlDenied');
    expect(v1ResumeError).toMatchObject({
      message: 'denied: dispatch: task_id was created as domain-solver; resume it with subagent_type domain-solver or dispatch a new task',
      auditMessage: 'denied: dispatch', category: 'dispatch',
      detail: 'task_id was created as domain-solver; resume it with subagent_type domain-solver or dispatch a new task'
    });
    expect(v1Resume.c.audit.at(-1)).toMatchObject({ allow: false, reason: 'denied: dispatch',
      detail: { tool: 'task', callID: 'v1-resume-mismatch', error: v1ResumeError.detail, denialCategory: 'dispatch' } });
  });

  it('refuses non-coordinator dispatch before argument normalization and uses own capability keys only', async () => {
    const f = dispatchFixture();
    const dispatched = await assignAndDispatch(f, { callID: 'noncoord-seed' });
    f.identities.child = { parentID: 'root', agent: 'domain-solver', title: dispatched.approval.taskDescription };
    f.parentMessages.root = [runningPart(dispatched.callID, dispatched.approval.taskDescription)];
    await f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    for (const tool of ['subagent', 'task'] as const) {
      const error = await rejectionOf(f.c.handle('child', 'tool.before', { tool, callID: `noncoord-${tool}`,
        args: { agent: 'domain-solver', subagent_type: 'verifier', sessionID: 'a', task_id: 'b', background: false } }));
      expect(error).toBeInstanceOf(ControlDenied);
      if (!(error instanceof ControlDenied)) throw new Error('expected ControlDenied');
      expect(error).toMatchObject({ auditMessage: 'denied: tool not permitted', category: 'policy', detail: tool });
    }
    const inherited = await rejectionOf(f.c.handle('root', 'tool.before', { tool: 'toString', callID: 'own-key-check', args: {} }));
    expect(inherited).toBeInstanceOf(ControlDenied);
    expect(inherited).toMatchObject({ auditMessage: 'denied: tool not permitted', category: 'policy', detail: 'toString' });
  });
});
