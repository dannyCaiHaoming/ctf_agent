import { describe, expect, it, vi } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ControlDenied, ControlService, PRODUCT_DISABLED_ROLES, ROLES, normalizeNativeToolArgs, parseCompletionNotice } from '../../apps/launcher/src/control-service.js';
import * as controlServiceEntry from '../../apps/launcher/src/control-service.js';
import * as policy from '../../apps/launcher/src/control/policy.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import {
  backgroundResult, createPluginHarness, mockControl
} from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// OpenCode v2 dispatch (V17-P5a): V15 group 11 and the dispatch case of group 13. Synthetic data only.
const tempDir = (prefix: string) => temp.tempDir(prefix);
const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.useRealTimers(); } });

// -----------------------------------------------------------------------------------------------------------------
// 11. Dispatch (R2-05)
// -----------------------------------------------------------------------------------------------------------------

function dispatchFixture() {
  const dir = tempDir('v15-dispatch-');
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
  const c = new ControlService({
    client: client as never, runId: 'run', experienceStore: store,
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10 },
    expiresAt: Date.now() + 600_000, workdir: join(dir, 'opencode'), skillRoot: join(dir, 'skills'),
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

describe('V15 group 11: dispatch binding, correlation and completion replay', () => {
  it('normalizes v2/v1 native dispatch arguments and refuses synonym conflicts', () => {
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

  it('writes the host-approved description on execute.before and normalizes execute.after metadata with conflict refusal', async () => {
    const h = createPluginHarness();
    const control = mockControl(call => {
      if (call.operation === 'tool.before') return { taskDescription: '[ctf:ref-1]', taskBackground: true };
      if (call.operation === 'tool.after') return {};
      return {};
    });
    try {
      for (const tool of ['subagent', 'task']) {
        const args = { agent: 'domain-solver', description: 'current', prompt: 'prompt stays' };
        await h.toolBefore({ sessionID: 'root', tool, callID: `c-${tool}`, input: args });
        expect(args).toEqual({ agent: 'domain-solver', description: '[ctf:ref-1]', prompt: 'prompt stays' });
      }
      await h.toolAfter({ sessionID: 'root', tool: 'subagent', callID: 'c1', output: 'native', metadata: { sessionId: 'child', parentSessionId: 'root' } });
      expect(control.ops('tool.after').at(-1)!.input).toMatchObject({ tool: 'subagent', callID: 'c1', metadata: { sessionID: 'child', parentSessionId: 'root' }, output: 'native' });
      expect(control.ops('tool.after').at(-1)!.input.metadata).toEqual({ sessionID: 'child', parentSessionId: 'root' });
      await h.toolAfter({ sessionID: 'root', tool: 'subagent', callID: 'c2', output: 'native', metadata: { sessionID: 'child' }, resultOutput: { sessionId: 'child', extra: 1 } });
      expect(control.ops('tool.after').at(-1)!.input.metadata).toEqual({ sessionID: 'child', extra: 1 });
      await expect(h.toolAfter({ sessionID: 'root', tool: 'subagent', callID: 'c3', output: 'native', metadata: { sessionID: 'a', sessionId: 'b' } })).rejects.toThrow('conflicting session identity');
      await expect(h.toolAfter({ sessionID: 'root', tool: 'subagent', callID: 'c4', output: 'native', metadata: { sessionID: 'a' }, resultOutput: { sessionId: 'b' } })).rejects.toThrow('conflicting session identity');
      await h.toolAfterError({ sessionID: 'root', tool: 'subagent', callID: 'err1', message: 'boom' });
      expect(control.ops('task.event').at(-1)!.input).toEqual({ callID: 'err1', state: 'error', error: 'boom' });
      await h.toolAfterError({ sessionID: 'root', tool: 'task', callID: 'err2', message: 'boom2' });
      expect(control.ops('task.event').at(-1)!.input).toEqual({ callID: 'err2', state: 'error', error: 'boom2' });
    } finally { control.restore(); h.dispose(); }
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
    }
  });

  it('binds a child from pre-tool.after only with one running matching part and all four server-side facts', async () => {
    const setup = async () => {
      const f = dispatchFixture();
      const d = await assignAndDispatch(f);
      f.identities.child = { parentID: 'root', agent: 'domain-solver', title: d.approval.taskDescription };
      f.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: d.callID,
        state: { status: 'running', input: { description: d.approval.taskDescription } } }] }];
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
    const negatives: Array<[string, (f: Awaited<ReturnType<typeof setup>>) => void]> = [
      ['wrong parent', f => { f.identities.child.parentID = 'other'; }],
      ['wrong agent', f => { f.identities.child.agent = 'verifier'; }],
      ['missing ref in title', f => { f.identities.child.title = 'no ref'; }],
      ['description differs from title', f => { f.parentMessages.root![0].parts[0].state.input.description = 'different'; }],
      ['part not running', f => { f.parentMessages.root![0].parts[0].state.status = 'completed'; }],
      ['two matching parts', f => { f.parentMessages.root![0].parts.push(structuredClone(f.parentMessages.root![0].parts[0])); }],
      ['conflicting metadata', f => { f.parentMessages.root![0].parts[0].state = { status: 'completed', metadata: { sessionID: 'child', sessionId: 'other' } }; }]
    ];
    for (const [name, mutate] of negatives) {
      const f = await setup();
      mutate(f);
      await expect(f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' }), name).rejects.toThrow(/unbound session/);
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
    f.identities.child = { parentID: 'root', agent: 'domain-solver', title: d.approval.taskDescription };
    f.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: d.callID, state: { status: 'running', input: { description: d.approval.taskDescription } } }] }];
    await f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    f.parentMessages.child = [
      { info: { id: 'u-child', sessionID: 'child', role: 'user' }, parts: [] },
      { info: { id: 'a-child', sessionID: 'child', role: 'assistant', parentID: 'u-child', finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'report' }] }
    ];
    const notice = backgroundResult({ sessionID: 'child', state: 'completed', description: `[ctf:${d.ref}]`, body: 'report' });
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
      f.identities.child = { parentID: 'root', agent: 'domain-solver', title: d.approval.taskDescription };
      f.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: d.callID, state: { status: 'running', input: { description: d.approval.taskDescription } } }] }];
      await f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
      f.parentMessages.child = [
        { info: { id: 'u-child', sessionID: 'child', role: 'user' }, parts: [] },
        { info: { id: 'a-child', sessionID: 'child', role: 'assistant', parentID: 'u-child', finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'report' }] }
      ];
      const text = format === 'v2' ? backgroundResult({ sessionID: 'child', state: 'completed', description: `[ctf:${d.ref}]`, body: 'report' }) : v1(d.ref);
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

// -----------------------------------------------------------------------------------------------------------------
// 13. L2 runtime regressions (dispatch)
// -----------------------------------------------------------------------------------------------------------------

describe('V15 Group 13: L2-uncovered v2.5.1 runtime regressions', () => {
  it('rejects completed notices after localStop (first or later) and pairs native+host wake in either arrival order with single task.result/task.delivered', async () => {
    const setupIsolated = async () => {
      const dir = tempDir('v15-l2-wake-');
      const materialsDir = join(dir, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      const store = new ExperienceStore(join(dir, 'memory.sqlite'));
      temp.register(() => store.close());
      const sentWakes: Array<{ sessionID: string; messageID?: string; text: string }> = [];
      let parentTitle = '';
      const client = {
        track: vi.fn(),
        session: {
          abort: vi.fn(async () => ({ data: true })),
          promptAsync: vi.fn(async (input: { sessionID: string; messageID?: string; parts: Array<{ text: string }> }) => {
            sentWakes.push({ sessionID: input.sessionID, messageID: input.messageID, text: input.parts[0]!.text });
            return { data: { id: input.messageID ?? 'msg_wake' } };
          }),
          messages: vi.fn(async () => ({ data: [{ info: { id: 'p-a1', role: 'assistant', time: { created: 1 } },
            parts: [{ type: 'tool', callID: 'c1', tool: 'subagent', state: { status: 'running', input: { description: parentTitle } } }] }] })),
          get: vi.fn(async () => ({ data: { id: 'child-1', parentID: 'root', agent: 'domain-solver', title: parentTitle } }))
        }
      };
      const svc = new ControlService({
        runId: 'run-l2-wake', client: client as never, experienceStore: store,
        budget: { maxModelCalls: 20, maxToolJobs: 4, maxObservableTokens: 200_000,
          modelRequestTimeoutMs: 10_000, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: 2 },
        expiresAt: Date.now() + 600_000, workdir: join(dir, 'opencode'), skillRoot: join(dir, 'skills'),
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

    // Case A: First notice after localStop is state="completed" -> MUST be rejected
    const firstCompleted = await setupIsolated();
    const badFirst = backgroundResult({ sessionID: 'child-1', state: 'completed', description: `[ctf:${firstCompleted.ref}]`, body: 'done' });
    await expect(firstCompleted.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_bad_first',
      parts: [{ type: 'text', synthetic: true, text: badFirst }] })).rejects.toThrow('duplicate completion');
    expect(firstCompleted.svc.audit.filter(a => a.op === 'task.result' && (a.detail as { ref?: string } | undefined)?.ref === firstCompleted.ref)).toHaveLength(0);

    // Case B: Native interrupted first, host wake second -> paired cleanly, single task.result & task.delivered, 3rd/completed rejected
    const nativeFirst = await setupIsolated();
    const nativeNotice = backgroundResult({ sessionID: 'child-1', state: 'interrupted', description: `[ctf:${nativeFirst.ref}]`, body: 'Subagent interrupted' });
    const nb1 = await nativeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_native_1', parts: [{ type: 'text', synthetic: true, text: nativeNotice }] }) as { completionDisplays?: unknown[] };
    expect(nb1?.completionDisplays).toHaveLength(1);
    const nb2 = await nativeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: nativeFirst.wake.messageID!, parts: [{ type: 'text', synthetic: true, text: nativeFirst.wake.text }] }) as { completionDisplays?: unknown[] };
    expect(nb2?.completionDisplays ?? []).toHaveLength(0);
    // Companion replay is idempotent
    const nb2Replay = await nativeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: nativeFirst.wake.messageID!, parts: [{ type: 'text', synthetic: true, text: nativeFirst.wake.text }] }) as { completionDisplays?: unknown[] };
    expect(nb2Replay?.completionDisplays ?? []).toHaveLength(0);
    await nativeFirst.svc.handle('root', 'model.call', { agent: 'coordinator', requestMessageIDs: ['msg_native_1', nativeFirst.wake.messageID!], contextDeliveries: [] });
    expect(nativeFirst.svc.audit.filter(a => a.op === 'task.result' && (a.detail as { ref?: string } | undefined)?.ref === nativeFirst.ref)).toHaveLength(1);
    expect(nativeFirst.svc.audit.filter(a => a.op === 'task.delivered' && (a.detail as { ref?: string } | undefined)?.ref === nativeFirst.ref)).toHaveLength(1);
    expect(nativeFirst.svc.audit.filter(a => a.op === 'task.completion.ignored')).toHaveLength(0);
    await expect(nativeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_third',
      parts: [{ type: 'text', synthetic: true, text: backgroundResult({ sessionID: 'child-1', state: 'error', description: `[ctf:${nativeFirst.ref}]`, body: 'third' }) }] })).rejects.toThrow('duplicate completion');

    // Case C: Host wake first, native interrupted second -> paired cleanly, single task.result & task.delivered, 3rd/completed rejected
    const wakeFirst = await setupIsolated();
    const wb1 = await wakeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: wakeFirst.wake.messageID!, parts: [{ type: 'text', synthetic: true, text: wakeFirst.wake.text }] }) as { completionDisplays?: unknown[] };
    expect(wb1?.completionDisplays).toHaveLength(1);
    const wb2 = await wakeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_native_2',
      parts: [{ type: 'text', synthetic: true, text: backgroundResult({ sessionID: 'child-1', state: 'interrupted', description: `[ctf:${wakeFirst.ref}]`, body: 'Subagent interrupted' }) }] }) as { completionDisplays?: unknown[] };
    expect(wb2?.completionDisplays ?? []).toHaveLength(0);
    await wakeFirst.svc.handle('root', 'model.call', { agent: 'coordinator', requestMessageIDs: [wakeFirst.wake.messageID!, 'msg_native_2'], contextDeliveries: [] });
    expect(wakeFirst.svc.audit.filter(a => a.op === 'task.result' && (a.detail as { ref?: string } | undefined)?.ref === wakeFirst.ref)).toHaveLength(1);
    expect(wakeFirst.svc.audit.filter(a => a.op === 'task.delivered' && (a.detail as { ref?: string } | undefined)?.ref === wakeFirst.ref)).toHaveLength(1);
    expect(wakeFirst.svc.audit.filter(a => a.op === 'task.completion.ignored')).toHaveLength(0);
    await expect(wakeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_done_late',
      parts: [{ type: 'text', synthetic: true, text: backgroundResult({ sessionID: 'child-1', state: 'completed', description: `[ctf:${wakeFirst.ref}]`, body: 'done' }) }] })).rejects.toThrow('duplicate completion');
  });
});

// -----------------------------------------------------------------------------------------------------------------
// Control roles and native tool policy (control/policy.ts, re-exported through the control-service facade)
// -----------------------------------------------------------------------------------------------------------------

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
    const invalid = await f.c.handle('root', 'tool.before', { tool: 'task', callID: 'task-bg-invalid',
      args: { subagent_type: 'domain-solver', background: 'false' } }).catch((error: unknown) => error);
    expect(invalid).toBeInstanceOf(ControlDenied);
    expect(invalid).toMatchObject({ auditMessage: 'denied: dispatch', category: 'dispatch', detail: 'background must be boolean' });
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
    const missingError = await missing.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'missing-agent',
      args: { description: 'work', prompt: 'go' } }).catch((error: unknown) => error);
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
    const unknownError = await unknown.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'unknown-agent',
      args: { agent: 'nobody', description: 'work', prompt: 'go' } }).catch((error: unknown) => error);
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
    const v1MissingError = await v1Missing.c.handle('root', 'tool.before', { tool: 'task', callID: 'v1-missing',
      args: { description: 'work', prompt: 'go' } }).catch((error: unknown) => error);
    expect(v1MissingError).toMatchObject({
      message: 'denied: dispatch: role not dispatchable. task must include subagent_type (also when resuming with task_id)',
      auditMessage: 'denied: dispatch', category: 'dispatch', detail: 'role not dispatchable'
    });
    expect(v1Missing.c.audit.at(-1)).toMatchObject({ allow: false, reason: 'denied: dispatch',
      detail: { tool: 'task', callID: 'v1-missing', error: 'role not dispatchable', denialCategory: 'dispatch' } });

    const v1Unknown = dispatchFixture();
    const v1UnknownError = await v1Unknown.c.handle('root', 'tool.before', { tool: 'task', callID: 'v1-unknown',
      args: { agent: 'nobody' } }).catch((error: unknown) => error);
    expect(v1UnknownError).toMatchObject({ auditMessage: 'denied: dispatch', category: 'dispatch', detail: 'role not dispatchable' });
    expect((v1UnknownError as Error).message).toContain('subagent_type must be one of:');
    expect(v1Unknown.c.audit.at(-1)).toMatchObject({ allow: false, reason: 'denied: dispatch',
      detail: { tool: 'task', callID: 'v1-unknown', error: 'role not dispatchable', denialCategory: 'dispatch' } });

    const v2Resume = dispatchFixture();
    const v2Dispatched = await assignAndDispatch(v2Resume, { callID: 'v2-seed-dispatch' });
    v2Resume.identities.child = { parentID: 'root', agent: 'domain-solver', title: v2Dispatched.approval.taskDescription };
    v2Resume.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: v2Dispatched.callID,
      state: { status: 'running', input: { description: v2Dispatched.approval.taskDescription } } }] }];
    await v2Resume.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    const v2ResumeError = await v2Resume.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'v2-resume-mismatch',
      args: { agent: 'verifier', sessionID: 'child', description: 'again', prompt: 'again' } }).catch((error: unknown) => error);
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
    v1Resume.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: v1Dispatched.callID,
      state: { status: 'running', input: { description: v1Dispatched.approval.taskDescription } } }] }];
    await v1Resume.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child-v1' });
    const v1ResumeError = await v1Resume.c.handle('root', 'tool.before', { tool: 'task', callID: 'v1-resume-mismatch',
      args: { subagent_type: 'verifier', task_id: 'child', background: true } }).catch((error: unknown) => error);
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
    f.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: dispatched.callID,
      state: { status: 'running', input: { description: dispatched.approval.taskDescription } } }] }];
    await f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    for (const tool of ['subagent', 'task'] as const) {
      const error = await f.c.handle('child', 'tool.before', { tool, callID: `noncoord-${tool}`,
        args: { agent: 'domain-solver', subagent_type: 'verifier', sessionID: 'a', task_id: 'b', background: false } }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ControlDenied);
      if (!(error instanceof ControlDenied)) throw new Error('expected ControlDenied');
      expect(error).toMatchObject({ auditMessage: 'denied: tool not permitted', category: 'policy', detail: tool });
    }
    const inherited = await f.c.handle('root', 'tool.before', { tool: 'toString', callID: 'own-key-check', args: {} }).catch((thrown: unknown) => thrown);
    expect(inherited).toBeInstanceOf(ControlDenied);
    expect(inherited).toMatchObject({ auditMessage: 'denied: tool not permitted', category: 'policy', detail: 'toString' });
  });
});
