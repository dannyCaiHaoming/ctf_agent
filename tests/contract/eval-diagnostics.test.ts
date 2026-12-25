import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

// What `tests/manual/post-fix-verify.py` reads must stay what the product writes: the diagnostics over records written by the real
// launcher, ControlService and ProgressLedger around a scripted engine (V13, V14-1A), and the Python replay metrics against the TS
// workbook fold (V19). The report's own cases are in tests/eval/. No model, no container, loopback HTTP only.
const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fakeBridge.start }));

import { ControlService, type AuditRecord } from '../../apps/launcher/src/control-service.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { ProgressLedger, criticReviewOf, foldWorkbookAuditState, isRefutationReviewed, workbookAuditKey } from '../../apps/launcher/src/progress-ledger.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { buildControlService } from './helpers/control-service-harness.js';
import { CONCURRENCY_MARK, createDiagnosticsRuns, report, section } from './helpers/eval-diagnostics-runs.js';
import { CHALLENGE, SECTIONS, createReplaySynth, criticLog, finishRun, replay, replayV2 } from './helpers/replay-synth.js';

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); fakeBridge.start.mockReset(); } });
const { tempDir, save } = createDiagnosticsRuns(temp);

/** Planted wherever a run record can hold free text; no diagnostics output may contain any of it. */
const MARK = 'synthetic-v13-marker';

describe('V13 diagnostics read what the launcher writes', () => {
  /**
   * One run of the real launcher: ControlService, ProgressLedger and the evidence writers are the production ones; only the engine is scripted.
   * `drive` acts as the engine while the Coordinator prompt is pending.
   */
  async function launched(budget: Record<string, unknown>, drive: (f: { handle: ControlService['handle']; dispatch: (child: string, role: string) => Promise<void>; exec: (session: string, tool: string, args: object) => Promise<any> }) => Promise<void>) {
    const dir = tempDir(), file = join(dir, 'profile.json');
    vi.stubEnv('SYNTH_PROVIDER_KEY', 'synthetic-provider-key-1234567890');
    temp.register(() => { vi.unstubAllEnvs(); });
    writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ model: 'fake/model', provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:SYNTH_PROVIDER_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } } }));
    writeFileSync(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'X', statement: 'synthetic statement' }] }));
    writeFileSync(file, JSON.stringify({ profileId: 'synthetic-v13', opencode: { configPath: 'opencode.json' }, challenges: 'challenges.json', reference: { enabled: false },
      budget: { wallClockMs: 60_000, maxSteps: 50, maxToolJobs: 5, maxObservableTokens: 1_000_000, ...budget }, os: { platform: 'linux' } }));
    let service!: ControlService, n = 0, driven: Promise<void> | undefined;
    const bindRoot = ControlService.prototype.bindRoot;
    vi.spyOn(ControlService.prototype, 'bindRoot').mockImplementation(function (this: ControlService, id: string) { service = this; return bindRoot.call(this, id); });
    const agents = new Map([['root', 'coordinator']]), children: string[] = [];
    const exec = (session: string, tool: string, args: object) => service.handle(session, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
    const dispatch = async (child: string, role: string) => {
      agents.set(child, role); children.push(child);
      if (role !== 'recovery-critic') await exec('root', 'challenge.assign', { role, challenge: 'X' });
      await service.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${child}`, args: { subagent_type: role, background: true } });
      await service.handle(child, 'chat.message', { agent: role, messageID: `u-${child}` });
    };
    const answer = [{ info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [] },
      { info: { id: 'a1', sessionID: 'root', parentID: 'u1', role: 'assistant', agent: 'coordinator', tokens: { input: 1, output: 1, reasoning: 0 }, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'done' }] }];
    const dispatches = () => ({ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: children.map(child => ({ type: 'tool', tool: 'task', callID: `dispatch-${child}`, state: { metadata: { sessionId: child } } })) });
    fakeBridge.start.mockResolvedValue({ version: 'fake-1', close: async () => {}, client: { track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) }, session: {
      create: async () => ({ data: { id: 'root' } }), abort: async () => ({ data: true }), children: async () => ({ data: [] }),
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, agent: agents.get(sessionID), ...(sessionID === 'root' ? {} : { parentID: 'root' }) } }),
      messages: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root' ? [...answer, dispatches()] : [] }),
      status: async () => ({ data: { root: { type: 'idle' } } }),
      promptAsync: async () => { await (driven ??= drive({ handle: service.handle.bind(service), dispatch, exec })); return {}; }
    } } });
    await launch({ profile: file, runsRoot: join(dir, 'runs'), runId: 'v13', allowHostJobs: true, toolImage: undefined });
    await driven;
    return join(dir, 'runs', 'v13');
  }

  it('a dispatched solver past its closure: calls, notes, denial causes and the two event streams line up', async () => {
    const refused: string[] = [];
    const dir = await launched({ wallClockMs: 3_000, solverClosureAfterModelCalls: 1 }, async ({ handle, dispatch, exec }) => {
      await dispatch('solver', 'domain-solver');
      for (let i = 0; i < 2; i++) await handle('solver', 'model.call', { agent: 'domain-solver', provider: 'fake', model: 'model', messageID: 'u-solver' });
      await exec('solver', 'workspace.write', { path: 'work/out.txt', content: MARK });
      await exec('solver', 'job.run', { argv: ['true'] }).catch((e: Error) => refused.push(e.message));
      await dispatch('critic', 'recovery-critic');
      await handle('critic', 'model.call', { agent: 'recovery-critic', provider: 'fake', model: 'model', messageID: 'u-critic' });
      await exec('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: MARK, challenge: 'X' });
      // Still in flight when the run deadline passes. (V15: the host admits only the configured provider/model the plugin always sends.)
      await handle('root', 'model.call', { agent: 'coordinator', provider: 'fake', model: 'model', messageID: 'u-root' });
    });
    expect(refused).toEqual([expect.stringMatching(/^denied: solver closure: exploration disabled — /)]);
    const { diagnostics } = report(dir), { timing, lifecycle, tools, termination } = diagnostics;
    // Real launcher timestamps can drift by more than 1 ms between the audit record and the tracker under load; that is reported as
    // duration_mismatch (partial), while the other sections still have to be complete.
    const timingProblems = Object.keys(diagnostics.quality.timing.problems);
    expect(timingProblems.every(code => code === 'duration_mismatch')).toBe(true);
    expect(diagnostics.quality.timing.status).toBe(timingProblems.length ? 'partial' : 'complete');
    for (const section of ['lifecycle', 'tools', 'termination'] as const) expect(diagnostics.quality[section], section).toEqual({ status: 'complete', problems: {} });
    expect(JSON.stringify(diagnostics)).not.toContain(MARK);

    expect(timing).toMatchObject({ windowTruncated: false, admitted: 4, paired: 4 });
    expect(timing.launcherClosedMs).toBeGreaterThanOrEqual(timing.serviceWindowMs);
    expect(timing.unionMs + timing.toolOnlyMs + timing.residualMs).toBe(timing.serviceWindowMs);

    const [solver, critic] = lifecycle.executions;
    expect(lifecycle.executions).toHaveLength(2);
    expect(solver).toMatchObject({ role: 'domain-solver', mode: 'background', bound: true, calls: 2, endKind: 'global_stop', closureEntered: true, closurePhase: 'uncapped', capDenied: false, toolSettledCount: 1, publicationCount: 0 });
    expect(critic).toMatchObject({ role: 'recovery-critic', bound: true, calls: 1, firstNoteReached: true, callsToFirstNote: 1, closureEntered: false });
    expect(lifecycle.byRole['recovery-critic']).toMatchObject({ dispatched: 1, notesAccepted: 1, executionsWithNote: 1, noNoteBeforeGlobalStop: 0 });

    // The refused exploration call never registered; its production reason text maps to the closed code.
    expect(tools.byTool['job.run']).toMatchObject({ executeDenied: 1, registered: 0, executeCauses: { closure: 1 } });
    expect(tools.byTool['workspace.write']).toMatchObject({ executeDenied: 0, registered: 1, settledOk: 1 });

    expect(termination).toMatchObject({ runStatus: 'deadline_exceeded', stopReason: 'deadline', terminalRole: 'coordinator', interruption: ['global_deadline'], retryEvents: 0, isolatedChildren: 0, authoritativeResult: 'no_submission' });
  });

  // V33 §5.1: `model.usage` is written after the engine has closed. A slow shutdown used to push the service window past the close.
  it('work after the engine has closed is not service time, however long it takes', async () => {
    const close = ExperienceStore.prototype.close, wait = new Int32Array(new SharedArrayBuffer(4));
    const slow = vi.spyOn(ExperienceStore.prototype, 'close').mockImplementation(function (this: ExperienceStore) { Atomics.wait(wait, 0, 0, 1_500); return close.call(this); });
    const dir = await launched({ wallClockMs: 3_000 }, async ({ handle }) => {
      await handle('root', 'model.call', { agent: 'coordinator', provider: 'fake', model: 'model', messageID: 'u-root' });
    });
    expect(slow).toHaveBeenCalled();
    const events = readFileSync(join(dir, 'progress.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { op: string; elapsedMs: number });
    const { timing } = report(dir).diagnostics;
    expect(events.at(-1)!.op).toBe('model.usage');
    expect(timing).toMatchObject({ windowTruncated: false, serviceWindowMs: events.findLast(e => e.op !== 'model.usage')!.elapsedMs });
    expect(timing.launcherClosedMs).toBeGreaterThanOrEqual(timing.serviceWindowMs);
    expect(timing.unionMs + timing.toolOnlyMs + timing.residualMs).toBe(timing.serviceWindowMs);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V14-1A: the `concurrency` section.

describe('V14-1A concurrency reads what the host writes', () => {
  it('two overlapping requests, a background child and its delivery, from the real service and ledger', async () => {
    const held: ServerResponse[] = [];
    const server = createServer((_req, res) => { held.push(res); if (held.length === 2) for (const r of held) setTimeout(() => r.end('body'), 40); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    temp.register(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const root = tempDir(), materialsDir = join(root, 'X', 'materials'), startedAt = Date.now();
    mkdirSync(materialsDir, { recursive: true });
    const ledger = new ProgressLedger({ directory: root, runId: 'real', redactions: [], startedAt });
    await ledger.initialize();
    const c = buildControlService({ client: { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: 'domain-solver' } }),
      messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'task', callID: 'd', state: { metadata: { sessionId: 's' } } }] }] }),
      children: async () => ({ data: [] }), abort: async () => ({ data: true }) } } as never, runId: 'real', budget: { maxModelCalls: 5, maxObservableTokens: 1_000 }, expiresAt: Date.now() + 60_000,
      workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), onAudit: (record: AuditRecord) => ledger.append(record),
      challenges: [{ id: 'X', title: null, target: { protocol: 'http', url, host: '127.0.0.1', port: Number(new URL(url).port) }, reachability: null, materials: [], materialsDir }] } as never);
    temp.register(() => c.stopAll('test'));
    c.bindRoot('root');
    await c.handle('root', 'tool.execute', { tool: 'challenge.assign', callID: 'as', args: { role: 'domain-solver', challenge: 'X' } });
    await c.handle('root', 'tool.before', { tool: 'task', callID: 'd', args: { subagent_type: 'domain-solver', background: true } });
    await c.handle('s', 'chat.message', { agent: 'domain-solver', messageID: 'u' });
    await Promise.all(['h1', 'h2'].map(callID => c.handle('s', 'tool.execute', { tool: 'http.request', callID, args: { url: `${url}/${CONCURRENCY_MARK}` } })));
    const { ref } = c.executionSnapshot()[0]!;
    await c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'done', parts: [{ type: 'text', synthetic: true, text: `<task id="s" state="completed">\n<summary>Background task completed: [ctf:${ref}]</summary>\n<result>${CONCURRENCY_MARK}</result>` }] });
    await c.stopAll('completed');
    await ledger.flush();
    const { value, quality } = section(save(c.audit, readFileSync(join(root, 'progress.jsonl'), 'utf8'), 'real', Date.now() - startedAt + 100));
    expect(quality).toEqual({ status: 'complete', problems: {} });
    expect(value).toMatchObject({ toolSessionsWithOverlap: 1, toolOverlapPairs: 1, backgroundDeliveries: { dispatched: 1, completed: 1, resultObserved: 1, stopped: 0 }, resourceCleanup: { settledOk: 2, cleanupUnknownFinal: 0 } });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V19 B2b T15/T18: the Python replay and the TS workbook fold read the same events alike.

const { SynthRun } = createReplaySynth(temp);
type SynthRun = InstanceType<typeof SynthRun>;

/** The audited non-Critic workbook writes of a synthetic run, in the shape `foldWorkbookAuditState` reads. */
const workbookAuditEvents = (r: SynthRun) => r.audit.filter(a => a.op === 'workbook.entry' && a.allow && a.role !== 'recovery-critic').map(a => ({
  seq: a.seq, challenge: typeof a.detail.challenge === 'string' ? a.detail.challenge : null, id: a.detail.id, slot: a.detail.slot,
  ...(typeof a.detail.status === 'string' ? { status: a.detail.status } : {}),
  ...(typeof a.detail.supersedes === 'number' ? { supersedes: a.detail.supersedes } : {}),
  invalidates: a.detail.invalidates,
}));

describe('V19 B2b replay-metrics: invalidates folding, review, restoration and consistency', () => {
  const OTHER = 'chal-other';

  it('T15: a dead-key supersede event still restores its affected refutation in Python replay and TS fold', () => {
    const r = new SynthRun();
    r.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    r.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 1, scope_present: false });
    r.entry(3, 'solver-a', 'domain-solver', { slot: 'facts', id: 2, invalidates: [1] });
    r.entry(4, 'solver-a', 'domain-solver', { slot: 'facts', id: 3 });
    r.entry(5, 'solver-a', 'domain-solver', { slot: 'facts', id: 4, supersedes: 3 });
    criticLog(r, 6, {});
    r.entry(7, 'solver-a', 'domain-solver', { slot: 'facts', id: 3, supersedes: 2 });
    finishRun(r);
    const events = workbookAuditEvents(r);
    const fold = foldWorkbookAuditState(events);
    const keyR = workbookAuditKey(CHALLENGE, 1), keyId3 = workbookAuditKey(CHALLENGE, 3);
    expect(fold.live.has(keyId3)).toBe(false);
    expect(fold.restoredSeq.get(keyR)).toBe(7);
    expect(fold.invalidators.get(keyR) ?? []).toEqual([]);
    expect(fold.entrySeq.get(keyId3)).toBe(7);
    const dir = r.write('inv-dead-key-restore');
    const m = replay(dir);
    expect(m.scopeAndProvenance.refutationsMissingScope).toBe(1);
    expect(m.postCriticWrites.postCriticEntryIds).toBe(1);
    const v2 = replayV2(dir);
    expect(v2.scopeAndProvenance).toEqual(m.scopeAndProvenance);
    expect(v2.postCriticWrites).toEqual(m.postCriticWrites);
  });

  it('T18: the TS replay metrics match the Python self-test on the identical event sequence and stay version-consistent', () => {
    const r = new SynthRun();
    r.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    r.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 10, scope_present: false, tested_non_exec: 1, premises_tested: 0, premises_assumed: 1 });
    r.log(3, 'workbook.entry', 'solver-a', 'domain-solver', { challenge: OTHER, slot: 'refuted', id: 10, scope_present: false, tested_non_exec: 0, premises_tested: 0, premises_assumed: 1 });
    r.entry(4, 'solver-a', 'domain-solver', { slot: 'facts', id: 20, invalidates: [10], evidence_kinds: ['http'], provenance_tier: 'exec' });
    criticLog(r, 5, { reviewed_ids: [10] });
    r.entry(6, 'solver-a', 'domain-solver', { slot: 'hypotheses', status: 'refuted', id: 12, scope_present: true });
    r.entry(7, 'solver-a', 'domain-solver', { slot: 'facts', id: 21, invalidates: [10, 12], evidence_kinds: ['job'], provenance_tier: 'exec' });
    r.entry(8, 'solver-a', 'domain-solver', { slot: 'facts', id: 22, supersedes: 20, invalidates: [10], evidence_kinds: ['http'], provenance_tier: 'exec' });
    r.entry(9, 'solver-a', 'domain-solver', { slot: 'facts', id: 23, supersedes: 21, evidence_kinds: ['job'], provenance_tier: 'exec' });
    r.entry(10, 'solver-a', 'domain-solver', { slot: 'facts', id: 24, supersedes: 22, evidence_kinds: ['http'], provenance_tier: 'exec' });
    criticLog(r, 11, { reviewed_ids: [10] });
    criticLog(r, 12, { review_mode: 'stop_review' });
    criticLog(r, 13, {});
    r.entry(14, 'solver-a', 'domain-solver', { slot: 'refuted', id: 13, scope_present: false, tested_non_exec: 1 });
    r.entry(15, 'solver-a', 'domain-solver', { slot: 'facts', id: 25, invalidates: [13] });
    r.entry(16, 'solver-a', 'domain-solver', { slot: 'refuted', id: 14, scope_present: false });
    r.entry(17, 'solver-a', 'domain-solver', { slot: 'facts', id: 26, invalidates: [14, 'evil'] });
    r.entry(18, 'solver-a', 'domain-solver', { slot: 'facts', id: 27, invalidates: [27] });
    r.entry(19, 'solver-a', 'domain-solver', { slot: 'facts', id: 28, invalidates: [10, 11, 12, 13, 14] });
    r.entry(20, 'solver-a', 'domain-solver', { slot: 'facts', id: 29, invalidates: [999] });
    r.log(21, 'stop.readiness', 'root', 'coordinator', { status: 'blocked', remainingMs: 1000, activeChannels: false, skipReviewUsedWithActiveChannels: false, blockers: { unreviewed_refutations: 3 } });
    finishRun(r);
    const dir = r.write('inv-ts-python');
    const v1 = replay(dir);
    expect(v1.quality.scopeAndProvenance.status).toBe('complete');
    expect(v1.scopeAndProvenance).toEqual({ refutationsMissingScope: 3, testedNonExecEntries: 1, supportedHypothesesFileOnly: 0, openHypothesesWithoutTest: 0, staticAnalystZeroRefCaps: 0 });
    expect(v1.postCriticWrites).toEqual({ lastCriticSeqCount: 1, postCriticEntryIds: 7, postCriticClosedQuestionIds: 0, skipReviewUsedWithActiveChannels: false });
    const v2 = replayV2(dir);
    for (const section of SECTIONS) expect(v2[section]).toEqual(v1[section]);

    const events = workbookAuditEvents(r);
    const fold = foldWorkbookAuditState(events);
    const key = (challenge: string, id: number) => workbookAuditKey(challenge, id);
    expect(fold.live.has(key(CHALLENGE, 10))).toBe(true);
    expect(fold.live.has(key(CHALLENGE, 12))).toBe(true);
    expect(fold.live.has(key(CHALLENGE, 13))).toBe(true);
    expect(fold.live.has(key(CHALLENGE, 14))).toBe(true);
    expect(fold.live.has(key(OTHER, 10))).toBe(true);
    for (const dead of [20, 21, 22]) expect(fold.live.has(key(CHALLENGE, dead)), `dead ${dead}`).toBe(false);
    expect(fold.restoredSeq.get(key(CHALLENGE, 10))).toBe(10);
    expect(fold.restoredSeq.get(key(CHALLENGE, 12))).toBe(9);
    expect(fold.restoredSeq.has(key(CHALLENGE, 13))).toBe(false);
    expect(fold.restoredSeq.has(key(CHALLENGE, 14))).toBe(false);
    expect(fold.invalidators.get(key(CHALLENGE, 10)) ?? []).toEqual([]);
    expect(fold.invalidators.get(key(CHALLENGE, 12)) ?? []).toEqual([]);
    expect(fold.invalidators.get(key(CHALLENGE, 13))).toEqual([{ id: 25, seq: 15 }]);
    expect(fold.invalidators.get(key(CHALLENGE, 14)) ?? []).toEqual([]);
    expect(fold.invalidators.get(key(OTHER, 10)) ?? []).toEqual([]);
    expect(fold.entrySeq.get(key(CHALLENGE, 10))).toBe(2);
    expect(fold.entrySeq.get(key(OTHER, 10))).toBe(3);
    expect(fold.entrySeq.get(key(CHALLENGE, 12))).toBe(6);
    expect(fold.entrySeq.get(key(CHALLENGE, 13))).toBe(14);
    expect(fold.entrySeq.get(key(CHALLENGE, 14))).toBe(16);
    for (const dead of [20, 21, 22]) expect(fold.entrySeq.get(key(CHALLENGE, dead)), `dead seq ${dead}`).toBe(dead === 20 ? 4 : dead === 21 ? 7 : 8);

    const reviews = r.audit.filter(a => a.op === 'progress.note' && a.allow && a.role === 'recovery-critic').map(a => criticReviewOf(a.seq, a.detail));
    const reviewed = (challenge: string, id: number) => {
      const k = key(challenge, id);
      const entry = fold.live.get(k)!;
      const effectiveSeq = Math.max(fold.entrySeq.get(k) ?? entry.seq, fold.restoredSeq.get(k) ?? 0);
      const activeInvalidators = fold.invalidators.get(k) ?? [];
      return isRefutationReviewed({ id, challenge, seq: effectiveSeq, ...(activeInvalidators.length ? { activeInvalidators } : {}) }, reviews);
    };
    expect(reviewed(CHALLENGE, 10)).toBe(true);
    expect(reviewed(CHALLENGE, 12)).toBe(true);
    expect(reviewed(CHALLENGE, 13)).toBe(false);
    expect(reviewed(CHALLENGE, 14)).toBe(false);
    expect(reviewed(OTHER, 10)).toBe(false);
    const activeRefutations = [key(CHALLENGE, 10), key(CHALLENGE, 12), key(CHALLENGE, 13), key(CHALLENGE, 14), key(OTHER, 10)]
      .map(k => fold.live.get(k)!).filter(e => !(fold.invalidators.get(key(e.challenge!, e.id)) ?? []).length);
    expect(activeRefutations.filter(e => e.challenge === CHALLENGE && e.slot === 'refuted').length).toBe(2);
    expect(activeRefutations.some(e => e.challenge === OTHER && e.id === 10)).toBe(true);
    expect(v1.postCriticWrites.postCriticEntryIds).toBe(7);
  });
});
