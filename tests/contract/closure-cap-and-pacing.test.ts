import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { type ControlService, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { ProgressLedger, progressDigest } from '../../apps/launcher/src/progress-ledger.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { messageOf, buildControlService } from './helpers/control-service-harness.js';
import { bindSession, createStubService, materialsIn, sharedChallenges } from './helpers/bound-service.js';
import { internalsOf, spyOnInternal } from './helpers/control-service-internals.js';

// Closure cap and turn pacing (V17-P2): the V11-1 eval-primary turn wall clock at the host control layer (one frozen clock) and the
// V12-2 post-closure admission cap. Synthetic data only; no model, no container, no target contact.
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MINUTE = 60_000;
/** V11-1 raised the domain-solver turn wall clock from 8 to 12 minutes; V12-2 sets 11 and adds the post-closure admission limits. */
const TURN_MS = 11 * MINUTE;
const PRIMARY = 'release-profile.eval-primary.example.json';
const load = (name: string) => loadReleaseProfile(join(REPO, 'config', name));
const SECRET = 'synthetic-v12-secret-0123456789';
const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });

describe('V11-1: eval-primary turns enter soft closure after 11 minutes (V12-2) instead of 8', () => {
  it('the host control layer admits exploration at the former 8-minute cut and refuses it at 11 minutes', async () => {
    const { budget } = await load(PRIMARY);
    const start = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => start);
    const root = temp.tempDir('v11-turn-pacing-');
    const materialsDir = materialsIn(root, join('X', 'materials'));
    const service = createStubService(root, { expiresAt: start + budget.wallClockMs,
      budget: { maxModelCalls: budget.maxSteps, maxObservableTokens: budget.maxObservableTokens, maxToolJobs: budget.maxToolJobs, solverStagnationThreshold: budget.solverStagnationThreshold,
        solverClosureAfterTurnMs: budget.solverClosureAfterTurnMs, solverClosureReserveMs: budget.solverClosureReserveMs, solverClosureNoCandidateReserveMs: budget.solverClosureNoCandidateReserveMs },
      challenges: sharedChallenges(materialsDir, ['X']) });
    temp.register(() => service.stopAll('test'));
    service.bindRoot('root');
    bindSession(service, 'solver', 'domain-solver', 'X', start + 30 * MINUTE, start);
    internalsOf(service).executions.set('ex-solver', { ref: 'ex-solver', childID: 'solver', role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: 'X', delivered: true, source: { status: 'conflict' } as never, dispatchedAt: start } as never);
    const explore = (elapsedMs: number) => {
      vi.mocked(Date.now).mockReturnValue(start + elapsedMs);
      return service.handle('solver', 'tool.before', { tool: 'ctf_job_run', callID: `c-${elapsedMs}`, args: {} }).then(() => 'admitted', (error: Error) => error.message);
    };
    expect(await explore(8 * MINUTE)).toBe('admitted');
    expect(await explore(TURN_MS - 1)).toBe('admitted');
    expect(await explore(TURN_MS)).toMatch('solver closure: exploration disabled');
    const closures = service.audit.filter(record => record.op === 'solver.closure');
    expect(closures).toHaveLength(1);
    expect(closures[0]!.detail).toMatchObject({ challengeId: 'X', execution: 'ex-solver', trigger: 'turn_wall_clock', turnElapsedMs: TURN_MS, closureAfterTurnMs: TURN_MS });
  });
});

describe('V12-2 post-closure admission cap', () => {
  const REASON = 'solver_closure_grace_exhausted', REFUSED = 'denied: solver closure: grace budget exhausted';
  type Prompt = (input: { sessionID: string; agent: string; parts: Array<{ type: string; synthetic: boolean; text: string }> }) => Promise<unknown>;
  /** Native dispatch path: each registered dispatch `dispatch-<sid>` names its child session. */
  async function fixture(budget: Partial<RunBudget>, promptAsync: Prompt = async () => ({ data: undefined })) {
    const root = temp.tempDir('v12-'), materialsDir = join(root, 'X', 'materials');
    mkdirSync(materialsDir, { recursive: true });
    const store = new ExperienceStore(join(root, 'experience.sqlite'));
    temp.register(() => store.close());
    const agents = new Map<string, string>(), prompt = vi.fn(promptAsync);
    let c!: ControlService;
    const client = { session: {
      get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
      messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: c.audit.filter(r => r.op === 'dispatch.register')
        .map(r => { const callID = (r.detail as { callID: string }).callID; return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice('dispatch-'.length) } } }; }) }] }),
      children: async () => ({ data: [] }), abort: vi.fn(async () => ({ data: true })), promptAsync: prompt
    } };
    c = buildControlService({ client: client as never, runId: 'cap', experienceStore: store, budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4, modelRequestTimeoutMs: 1000, maxChildReliabilityStops: 1, ...budget },
      expiresAt: Date.now() + 3_600_000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), isolationNoticeAckMs: 1000, challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }] } as never);
    temp.register(() => c.stopAll('test'));
    c.bindRoot('root');
    let n = 0;
    const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
    const model = (sid: string, body: object = {}) => messageOf(c.handle(sid, 'model.call', { agent: 'domain-solver', messageID: `u-${sid}`, ...body }));
    const bind = async (sid: string, background: boolean) => {
      agents.set(sid, 'domain-solver');
      await exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
      await c.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${sid}`, args: { subagent_type: 'domain-solver', background } });
      await c.handle(sid, 'chat.message', { agent: 'domain-solver', messageID: `u-${sid}` });
    };
    const publish = async (sid: string) => { await exec(sid, 'workspace.write', { path: 'work/out.txt', content: 'synthetic result' }); return exec(sid, 'artifact.publish', { source: 'file', path: 'work/out.txt' }); };
    const execution = (sid: string) => c.executionSnapshot().find(e => e.childID === sid)!;
    const ops = (op: string) => c.audit.filter(r => r.op === op);
    const settled = (sid: string) => vi.waitFor(() => expect(execution(sid).closureCapStop?.result).toBeDefined());
    const notice = (sid: string, messageID: string) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true,
      text: `<task id="${sid}" state="error">\n<summary>Background task failed: [ctf:${execution(sid).ref}]</summary>` }] }) as Promise<any>;
    return { c, store, client, prompt, exec, model, bind, publish, execution, ops, settled, notice };
  }
  const CALLS = { solverClosureAfterModelCalls: 1, solverClosureGraceCalls: 2 };

  it('background, call limit: the triggering call and the allowance are admitted, the next is refused, the parent is woken once', async () => {
    const f = await fixture(CALLS);
    await f.bind('bg', true);
    const artifact = await f.publish('bg');
    expect([await f.model('bg'), await f.model('bg'), await f.model('bg')]).toEqual(['allowed', 'allowed', 'allowed']);
    const admitted = f.c.admitted, publications = structuredClone(f.c.publicationSnapshot());
    expect(f.execution('bg').modelCalls).toBe(3);
    const stopAll = vi.spyOn(f.c, 'stopAll');
    expect(await f.model('bg')).toBe(REFUSED);
    // Terminal at once, before any SDK wait.
    expect(f.execution('bg')).toMatchObject({ mode: 'background', state: 'cancelled', delivered: true, delivery: 'stop_reply', modelCalls: 3, resultFacts: { completeness: 'unknown', reason: REASON }, closureCapStop: { reason: REASON, refs: [artifact.ref] } });
    expect(f.execution('bg').reliabilityStop).toBeUndefined();
    expect(f.c.bindings.get('bg')!.state).toBe('revoked');
    expect(f.c.admitted).toBe(admitted);
    expect(f.ops('solver.closure.cap')).toMatchObject([{ allow: true, sessionID: 'bg', challengeId: 'X', detail: { challengeId: 'X', execution: f.execution('bg').ref, closureReason: 'turn_model_calls', closureCalls: 2, closureElapsedMs: expect.any(Number), graceCalls: 2, mode: 'background', refs: 1 } }]);
    expect(f.ops('solver.closure.cap')[0]!.detail).not.toHaveProperty('graceMs');
    await vi.waitFor(() => expect(f.ops('solver.closure.cap.wake')).toHaveLength(1));
    const ref = f.execution('bg').ref;
    expect(f.ops('solver.closure.cap.wake')[0]).toMatchObject({ allow: true, detail: { ref, role: 'domain-solver', challenge: 'X', reason: REASON, outcome: 'sent' } });
    expect(f.ops('task.stop.result')).toMatchObject([{ allow: true, detail: { state: 'stopped', executionRef: ref } }]);
    expect(f.prompt).toHaveBeenCalledTimes(1);
    const sent = f.prompt.mock.calls[0]![0];
    expect(sent).toMatchObject({ sessionID: 'root', agent: 'coordinator', parts: [{ type: 'text', synthetic: true }] });
    expect(sent.parts[0]!.text.startsWith(`<background-result kind="subagent" sessionID="bg" state="error" description="[ctf:${ref}]">\n`)).toBe(true);
    expect(sent.parts[0]!.text.endsWith('\n</background-result>')).toBe(true);
    expect(sent.parts[0]!.text).toContain(REASON);
    expect(sent.parts[0]!.text).not.toContain('Host isolated background child session');
    // The wake itself is received as a completion notice, with the stop facts, exactly once.
    expect(await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'wake-1', parts: sent.parts })).toMatchObject({ completionDisplays: [{ ref, completeness: 'unknown', reason: REASON, localStop: { reason: REASON, refs: [artifact.ref], result: { state: 'stopped' } } }] });
    await expect(f.notice('bg', 'native-late')).rejects.toThrow('duplicate completion');
    await f.c.handle('root', 'model.call', { agent: 'coordinator', messageID: 'wake-1', requestMessageIDs: ['wake-1'] });
    expect(f.execution('bg').delivery).toBe('consumed');
    expect(f.c.hasOutstandingWork()).toBe(false);
    expect(f.c.publicationSnapshot()).toEqual(publications);
    expect(stopAll).not.toHaveBeenCalled();
    expect(f.c.stopReason).toBeUndefined();
    // A later admission of the stopped child meets the revoked binding and never a second cap.
    expect(await f.model('bg')).toBe('denied: session revoked');
    expect(f.ops('solver.closure.cap')).toHaveLength(1);
    // The challenge is free for a fresh solver.
    await f.bind('next', true);
    expect(await f.model('next')).toBe('allowed');
  });

  it('a pending wake keeps the run alive only until its acknowledgement window ends', async () => {
    let release!: () => void;
    const f = await fixture(CALLS, () => new Promise(r => { release = () => r({ data: undefined }); }));
    await f.bind('bg', true);
    for (let i = 0; i < 4; i++) await f.model('bg');
    expect(f.execution('bg').isolationNotice).toBe('pending');
    expect(f.c.hasOutstandingWork(Date.now() + 3_600_000)).toBe(true);
    await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledTimes(1));
    release();
    await vi.waitFor(() => expect(f.execution('bg').isolationNotice).toBe('sent'));
    const at = f.execution('bg').isolationNoticeSentAt!;
    expect([f.c.hasOutstandingWork(at + 999), f.c.hasOutstandingWork(at + 1000)]).toEqual([true, false]);
  });

  it('a native notice that arrives during the stop wins: one already_delivered record and no second wake', async () => {
    const f = await fixture(CALLS);
    await f.bind('bg', true);
    let abort!: () => void;
    f.client.session.abort.mockImplementationOnce(() => new Promise(r => { abort = () => r({ data: true }); }));
    for (let i = 0; i < 4; i++) await f.model('bg');
    await vi.waitFor(() => expect(abort).toBeTypeOf('function'));
    expect(await f.notice('bg', 'native-1')).toMatchObject({ completionDisplays: [{ reason: REASON }] });
    abort();
    await vi.waitFor(() => expect(f.ops('solver.closure.cap.wake')).toHaveLength(1));
    expect(f.ops('solver.closure.cap.wake')[0]!.detail).toMatchObject({ outcome: 'already_delivered' });
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it('a failing stopChild still leaves the child refused, the execution terminal and the parent woken', async () => {
    const f = await fixture(CALLS);
    await f.bind('bg', true);
    for (let i = 0; i < 3; i++) await f.model('bg');
    const stop = spyOnInternal(f.c, 'stopChild').mockRejectedValue(new Error('synthetic stop failure'));
    expect(await f.model('bg')).toBe(REFUSED);
    await vi.waitFor(() => expect(f.ops('solver.closure.cap.wake')).toMatchObject([{ allow: true, detail: { outcome: 'sent' } }]));
    expect(f.execution('bg')).toMatchObject({ state: 'cancelled', delivery: 'stop_reply' });
    expect(await f.model('bg')).toBe('denied: session revoked');
    stop.mockRestore();
  });

  it('sync, time limit: admitted below the limit, refused at it; the wait closes and tool.after shows the stop facts once', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const f = await fixture({ solverClosureAfterTurnMs: 60_000, solverClosureGraceMs: 5_000 });
    await f.bind('sy', false);
    expect(await f.model('sy')).toBe('allowed');
    now += 90_000;
    // Crosses the turn wall clock itself: admitted, however late, and not counted.
    expect(await f.model('sy')).toBe('allowed');
    const closure = () => internalsOf(f.c).solverClosures.get(f.execution('sy').ref);
    expect(closure()).toMatchObject({ state: 'closure', reason: 'turn_wall_clock', enteredAt: now, closureCalls: 0 });
    now += 4_999;
    expect(await f.model('sy')).toBe('allowed');
    expect(closure()!.closureCalls).toBe(1);
    now += 1;
    expect(await f.model('sy')).toBe(REFUSED);
    expect(f.ops('solver.closure.cap')).toMatchObject([{ detail: { closureReason: 'turn_wall_clock', closureCalls: 1, closureElapsedMs: 5_000, graceMs: 5_000, mode: 'sync', refs: 0 } }]);
    expect(internalsOf(f.c).syncCalls.get('root/dispatch-sy')).toMatchObject({ state: 'done', displayed: false, facts: { reason: REASON } });
    expect(f.execution('sy')).toMatchObject({ state: 'cancelled', closureCapStop: { reason: REASON } });
    expect(f.execution('sy').isolationNotice).toBeUndefined();
    await f.settled('sy');
    expect(f.c.hasOutstandingWork()).toBe(false);
    expect(f.ops('solver.closure.cap.wake')).toHaveLength(0);
    expect(f.prompt).not.toHaveBeenCalled();
    const after = () => f.c.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-sy', metadata: { sessionId: 'sy', parentSessionId: 'root' }, output: '<task id="sy" state="error">aborted</task>' });
    expect(await after()).toMatchObject({ ok: true, syncDisplay: { callID: 'dispatch-sy', completeness: 'unknown', reason: REASON, localStop: { reason: REASON, result: { state: 'stopped' } } } });
    expect(await after()).toEqual({ ok: true });
  });

  it('V27: a compaction neither uses nor hits the call limit; the next ordinary call beyond it is refused as before', async () => {
    const f = await fixture(CALLS), compact = () => f.model('bg', { requestKind: 'compaction' });
    await f.bind('bg', true);
    const closureCalls = () => internalsOf(f.c).solverClosures.get(f.execution('bg').ref)!.closureCalls;
    await f.model('bg'); // Enters closure.
    expect([await compact(), await compact(), await compact(), closureCalls()]).toEqual(['allowed', 'allowed', 'allowed', 0]);
    expect([await f.model('bg'), await f.model('bg', { requestKind: 'mystery' }), closureCalls()]).toEqual(['allowed', 'allowed', 2]);
    expect([await compact(), closureCalls(), f.execution('bg').modelCalls]).toEqual(['allowed', 2, 3]);
    expect(f.ops('solver.closure.cap')).toHaveLength(0);
    expect(await f.model('bg')).toBe(REFUSED);
    expect(f.ops('solver.closure.cap')).toMatchObject([{ detail: { closureCalls: 2, graceCalls: 2 } }]);
  });

  it('V27: the time limit still refuses a compaction', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const f = await fixture({ solverClosureAfterModelCalls: 1, solverClosureGraceMs: 5_000 });
    await f.bind('bg', true);
    await f.model('bg');
    now += 4_999;
    expect(await f.model('bg', { requestKind: 'compaction' })).toBe('allowed');
    now += 1;
    expect(await f.model('bg', { requestKind: 'compaction' })).toBe(REFUSED);
    expect(f.ops('solver.closure.cap')).toMatchObject([{ detail: { closureCalls: 0, closureElapsedMs: 5_000, graceMs: 5_000 } }]);
  });

  it('never counts as a model reliability failure, even when the refusal surfaces as a session error', async () => {
    const f = await fixture(CALLS);
    await f.bind('bg', true);
    for (let i = 0; i < 4; i++) await f.model('bg');
    await f.c.handle('bg', 'model.event', { kind: 'session_error', errorName: 'UnknownError' });
    await f.settled('bg');
    expect(f.c.checkModelReliabilityDetailed({}, Date.now() + 3_600_000, { rootSessionId: 'root' })).toBeUndefined();
    expect(f.c.modelReliability.isolatedChildStops).toBe(0);
    expect(f.c.modelCallSnapshot().map(r => r.outcome)).toEqual(['incomplete', 'incomplete', 'incomplete']);
    expect(f.ops('model.child_isolated')).toHaveLength(0);
    expect(f.ops('model.child_isolated.wake')).toHaveLength(0);
  });

  it('is off by default: closure alone never refuses a model call', async () => {
    const f = await fixture({ solverClosureAfterModelCalls: 1 });
    await f.bind('bg', true);
    for (let i = 0; i < 12; i++) expect(await f.model('bg')).toBe('allowed');
    expect(f.ops('solver.closure')).toHaveLength(1);
    expect(f.ops('solver.closure.cap')).toHaveLength(0);
  });

  it('does not apply before closure', async () => {
    const f = await fixture({ solverClosureAfterModelCalls: 6, solverClosureGraceCalls: 1 });
    await f.bind('bg', true);
    for (let i = 0; i < 7; i++) expect(await f.model('bg')).toBe('allowed');
    expect(await f.model('bg')).toBe(REFUSED);
  });

  it('the ledger files both records under budget through a whitelist', async () => {
    const dir = temp.tempDir('v12-'), ledger = new ProgressLedger({ directory: dir, runId: 'cap', redactions: [SECRET] });
    await ledger.initialize();
    const base = { t: 1, at: Date.now(), sessionID: 'bg', role: 'domain-solver' as const, challengeId: 'X' };
    const audit = [
      { ...base, seq: 1, op: 'solver.closure.cap', allow: true, detail: { challengeId: 'X', execution: 'e1', closureReason: 'stagnation', closureCalls: 4, closureElapsedMs: 9, graceCalls: 4, graceMs: 1000, mode: 'sync', refs: 2, raw: SECRET } },
      { ...base, seq: 2, op: 'solver.closure.cap', allow: true, detail: { closureReason: `forged ${SECRET}`, closureCalls: SECRET, mode: 'other', closureElapsedMs: Number.NaN } },
      { ...base, seq: 3, op: 'solver.closure.cap.wake', allow: true, detail: { ref: 'e1', role: 'domain-solver', challenge: 'X', reason: REASON, outcome: 'sent', raw: SECRET } },
      { ...base, seq: 4, op: 'solver.closure.cap.wake', allow: false, reason: `wake ${SECRET}`, detail: { reason: SECRET, outcome: 'failed' } }
    ];
    for (const record of audit) ledger.append(record);
    await ledger.flush();
    const text = readFileSync(join(dir, 'progress.jsonl'), 'utf8'), events = text.trim().split('\n').map(line => JSON.parse(line));
    expect(events.map(e => e.kind)).toEqual(['budget', 'budget', 'budget', 'budget']);
    expect(events.map(e => e.facts ?? {})).toEqual([
      { challengeId: 'X', execution: 'e1', closureReason: 'stagnation', closureCalls: 4, closureElapsedMs: 9, graceCalls: 4, graceMs: 1000, refs: 2, mode: 'sync' }, {},
      { ref: 'e1', role: 'domain-solver', challenge: 'X', reason: REASON, outcome: 'sent' }, { outcome: 'failed' }]);
    expect(events[0].summary).toContain('4 post-closure model calls');
    expect(events.slice(2).map(e => e.summary)).toEqual(['closure cap wake: sent', 'closure cap wake: failed']);
    expect(text).not.toContain(SECRET);
    // Neither record counts as another exploration closure.
    expect((progressDigest(audit, { runId: 'cap' }) as any).stagnation.every((s: any) => s.closuresSinceReview === 0)).toBe(true);
  });
});
