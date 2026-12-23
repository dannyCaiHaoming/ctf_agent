import { describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// `tests/manual/post-fix-verify.py`: the run report (V8-3), `check --diagnostics` (V13) and its `concurrency` section (V14-1A), over
// synthetic run directories and over records written by the real launcher, ControlService and ProgressLedger around a scripted engine
// (V17-P1). No model, no container, loopback HTTP only.
const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fakeBridge.start }));

import { ControlService, type AuditRecord } from '../../apps/launcher/src/control-service.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { buildControlService } from './helpers/control-service-harness.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'tests', 'manual', 'post-fix-verify.py');
const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); fakeBridge.start.mockReset(); } });
const tempDir = () => temp.tempDir('eval-diagnostics-');

describe('V8-3 post-fix-verify report', () => {
  it('keeps the existing keys and adds status, stopReason, usage and revision from a launcher-shaped run.json', () => {
    const run = join(tempDir(), 'r1');
    for (const d of ['state', 'evidence']) mkdirSync(join(run, d), { recursive: true });
    writeFileSync(join(run, 'evidence', 'completion-results.json'), '[]');
    writeFileSync(join(run, 'state', 'run.json'), JSON.stringify({ status: 'deadline_exceeded', stopReason: 'deadline', configSha256: 'c'.repeat(64), productRevision: { commit: 'a'.repeat(40), productDirty: true },
      usageTotal: { availability: 'reported', input_tokens: 10, output_tokens: 5, reasoning_tokens: 1, lowerBound: true } }));
    const check = (format: string) => execFileSync('python3', ['-B', '-I', SCRIPT, 'check', run, '--format', format], { encoding: 'utf8' });
    const [r] = JSON.parse(check('json')).runs;
    expect(Object.keys(r)).toEqual(expect.arrayContaining(['run', 'hasAudit', 'hasProgress', 'solved', 'submissions', 'stopReason', 'critic', 'closures', 'dispatches', 'skillDelivery', 'testedNonExec', 'tools', 'denialsByReason', 'transport']));
    expect(r).toMatchObject({ solved: false, status: 'deadline_exceeded', stopReason: 'deadline', usage: { availability: 'reported', observableTokens: 16, lowerBound: true },
      revision: { commit: 'a'.repeat(40), productDirty: true, configSha256: 'c'.repeat(64) } });
    expect(check('md')).toContain(`| unsolved | deadline_exceeded / deadline | >=16 (lb) | ${'a'.repeat(12)}* |`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V13: `check --diagnostics`.

/** Planted wherever a run record can hold free text; no diagnostics output may contain any of it. */
const MARK = 'synthetic-v13-marker';
const SECTIONS = ['timing', 'lifecycle', 'tools', 'termination', 'concurrency'] as const;

function check(dirs: string[], format: 'json' | 'md', diagnostics: boolean) {
  const r = spawnSync('python3', ['-B', '-I', SCRIPT, 'check', ...dirs, '--format', format, ...(diagnostics ? ['--diagnostics'] : [])], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const report = (dir: string, diagnostics = true) => JSON.parse(check([dir], 'json', diagnostics).stdout).runs[0] as Record<string, any>;

interface RunFiles { state?: unknown; completion?: unknown; audit?: unknown; progress?: unknown }
/** Writes one run directory; a string or Buffer is written as is, anything else as JSON (progress: one row per line), undefined not at all. */
function writeRun(files: RunFiles, name = 'run') {
  const dir = join(tempDir(), name);
  for (const sub of ['state', 'evidence']) mkdirSync(join(dir, sub), { recursive: true });
  const put = (path: string, value: unknown) => {
    if (value === undefined) return;
    writeFileSync(join(dir, path), typeof value === 'string' || Buffer.isBuffer(value) ? value
      : path.endsWith('.jsonl') ? (value as unknown[]).map(row => `${JSON.stringify(row)}\n`).join('') : JSON.stringify(value));
  };
  put('state/run.json', files.state); put('evidence/completion-results.json', files.completion);
  put('evidence/control-audit.json', files.audit); put('progress.jsonl', files.progress);
  return dir;
}

/** A small coherent run in which every free-text position of the audit and progress records carries the marker. */
function markedRun(): Required<RunFiles> {
  const audit: Array<Record<string, any>> = [], progress: Array<Record<string, any>> = [];
  const log = (t: number, op: string, detail: Record<string, unknown>, { allow = true, reason = undefined as string | undefined } = {}) => {
    const seq = audit.length + 1;
    audit.push({ seq, t, at: 1_000 + t, sessionID: `root-${MARK}`, op, allow, role: 'coordinator', detail, ...(reason ? { reason } : {}) });
    progress.push({ v: 1, seq, at: 1_000 + t, elapsedMs: t, runId: `run-${MARK}`, sessionId: `root-${MARK}`, role: 'coordinator', op, status: allow ? 'observed' : 'denied', facts: detail });
  };
  log(0, 'bind', { role: 'coordinator', via: 'root', note: MARK });
  log(10, 'model.call', { admitNo: 1, role: 'coordinator', messageID: MARK });
  log(60, 'model.settled', { admitNo: 1, outcome: 'completed', timeoutSource: 'none', durationMs: 50, error: `https://${MARK}.invalid/` });
  log(70, 'tool.execute', { tool: 'artifact.read', callID: `call-${MARK}` }, { allow: false, reason: `unexpected ${MARK}` });
  log(75, 'tool.execute', { tool: `tool-${MARK}`, callID: `call-2-${MARK}` }, { allow: false, reason: MARK });
  log(80, 'model.call', { admitNo: 2, role: 'coordinator', messageID: MARK });
  log(95, 'model.settled', { admitNo: 2, outcome: `outcome-${MARK}`, timeoutSource: MARK, durationMs: 15 });
  log(100, 'stop_marked', { reason: `reason-${MARK}` });
  return { audit, progress, completion: [], state: { runId: `run-${MARK}`, rootSessionId: `root-${MARK}`, status: `status-${MARK}`, stopReason: `reason-${MARK}`,
    timeline: [{ t: 0, event: 'start' }, { t: 120, event: 'opencode_closed', detail: MARK }] } };
}

describe('V13 check --diagnostics: the option and the report without it', () => {
  it('adds one key per run and changes nothing else, in either format', () => {
    const dirs = [writeRun(markedRun(), 'first'), writeRun({}, 'second'), writeRun(markedRun(), 'third')];
    const off = check(dirs, 'json', false), on = check(dirs, 'json', true);
    expect([off.status, on.status, off.stderr, on.stderr]).toEqual([0, 0, '', '']);
    const plain = JSON.parse(off.stdout), full = JSON.parse(on.stdout);
    expect(off.stdout).not.toContain('diagnostics');
    for (const run of full.runs) {
      expect(run.diagnostics).toMatchObject({ version: 2 });
      expect(Object.keys(run.diagnostics)).toEqual(['version', 'quality', ...SECTIONS]);
      expect(Object.keys(run.diagnostics.quality)).toEqual([...SECTIONS]);
      delete run.diagnostics;
    }
    expect(full).toEqual(plain);
    // Markdown: the plain report is an unbroken prefix, then one section per input position.
    const md = check(dirs, 'md', false), mdFull = check(dirs, 'md', true);
    expect([md.status, mdFull.status, md.stderr, mdFull.stderr]).toEqual([0, 0, '', '']);
    expect(mdFull.stdout.startsWith(md.stdout.trimEnd())).toBe(true);
    expect(md.stdout).not.toContain('Diagnostics');
    expect(mdFull.stdout.match(/^### Diagnostics: run #\d+$/gm)).toEqual([1, 2, 3].map(n => `### Diagnostics: run #${n}`));
  });

  it('the built-in self-test passes', () => {
    expect(execFileSync('python3', ['-B', '-I', SCRIPT, '--self-test'], { encoding: 'utf8' }).trim()).toBe('self-test ok');
  });
});

describe('V13 diagnostics carry closed values only', () => {
  it('free text from ids, reasons, tools, outcomes and details never reaches them', () => {
    const dir = writeRun(markedRun());
    const { diagnostics } = report(dir);
    expect(JSON.stringify(diagnostics)).not.toContain(MARK);
    // The events are still counted, under the closed fallbacks.
    expect(diagnostics.timing).toMatchObject({ admitted: 2, paired: 2 });
    expect(diagnostics.tools.totals).toMatchObject({ executeDenied: 2 });
    expect(diagnostics.tools.byTool['artifact.read'].executeCauses).toEqual({ other: 1 });
    const md = check([dir], 'md', true);
    expect(md.stdout.slice(md.stdout.indexOf('### Diagnostics'))).not.toContain(MARK);
    expect(md.stderr).toBe('');
  });

  it('unreadable, malformed and escaping sources are reported as such, without an exception text or a zero', () => {
    const outside = join(tempDir(), 'outside.json');
    writeFileSync(outside, JSON.stringify(markedRun().audit));
    const escaping = writeRun({ ...markedRun(), audit: undefined });
    symlinkSync(outside, join(escaping, 'evidence', 'control-audit.json'));
    const cases: Array<[string, string]> = [
      ['missing files', writeRun({})],
      ['malformed JSON', writeRun({ state: `{"${MARK}`, completion: `["${MARK}`, audit: `[{"${MARK}`, progress: `{"${MARK}\n` })],
      ['scalars', writeRun({ state: JSON.stringify(MARK), completion: '7', audit: 'true', progress: `"${MARK}"\n` })],
      ['invalid UTF-8', writeRun({ ...markedRun(), audit: Buffer.from([0x5b, 0xff, 0xfe, 0x5d]), progress: Buffer.from([0xff, 0xfe, 0x0a]) })],
      ['symlink escape', escaping]
    ];
    for (const [name, dir] of cases) {
      for (const format of ['json', 'md'] as const) {
        const r = check([dir], format, true);
        expect([r.status, r.stderr], `${name} ${format}`).toEqual([0, '']);
        expect(r.stdout, `${name} ${format}`).not.toContain('Traceback');
      }
      const { diagnostics } = report(dir);
      expect(JSON.stringify(diagnostics), name).not.toContain(MARK);
      // Without a readable audit no section may claim a complete picture, and unknown counts are null.
      for (const section of SECTIONS) expect(diagnostics.quality[section].status, `${name} ${section}`).not.toBe('complete');
      expect(diagnostics.timing?.admitted ?? null, name).toBeNull();
      expect(diagnostics.tools?.totals?.executeDenied ?? null, name).toBeNull();
      // Registrations are in both streams, so an intact progress ledger alone still proves that there were none.
      expect(diagnostics.tools?.totals?.registered ?? null, name).toBe(name === 'symlink escape' ? 0 : null);
    }
  });
});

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
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V14-1A: the `concurrency` section.

/** Planted in ids and free text; no diagnostics output may contain it. */
const CONCURRENCY_MARK = 'synthetic-v14-marker';

type Row = Record<string, any>;
/** `seq` is the position after sorting by time, as the host would have assigned it; insertion order breaks ties. */
class Run {
  private readonly events: Array<{ t: number; op: string; session: string; role: string; detail: Row; allow: boolean; durationMs?: number }> = [];
  constructor() { this.log(0, 'bind', 'root', { role: 'coordinator', via: 'root' }); }
  log(t: number, op: string, session: string, detail: Row, { role = session === 'root' ? 'coordinator' : 'domain-solver', allow = true, durationMs = undefined as number | undefined } = {}) {
    this.events.push({ t, op, session, role, detail, allow, ...(durationMs !== undefined ? { durationMs } : {}) });
    return this;
  }
  model(admitNo: number, start: number, end: number, session = 'root') {
    this.log(start, 'model.call', session, { admitNo, messageID: CONCURRENCY_MARK });
    return this.log(end, 'model.settled', session, { admitNo, outcome: 'completed', timeoutSource: 'none', durationMs: end - start });
  }
  tool(callID: string, start: number, end: number, session: string, { tool = 'http.request', result = 'completed' } = {}) {
    this.log(start, 'tool.registered', session, { callID, tool });
    return this.settle(callID, end, session, { tool, result, durationMs: end - start });
  }
  settle(callID: string, t: number, session: string, { tool = 'http.request', result = 'completed', durationMs = undefined as number | undefined } = {}) {
    return this.log(t, 'tool.settled', session, { callID, tool, result }, { allow: result !== 'cleanup_unknown', ...(durationMs !== undefined ? { durationMs } : {}) });
  }
  dispatch(t: number, ref: string, child: string, { mode = 'background', resume = false } = {}) {
    const callID = `dispatch-${ref}`;
    this.log(t, resume ? 'dispatch.resume' : 'dispatch.register', 'root', { role: 'domain-solver', ...(resume ? { taskId: child } : { callID }) });
    this.log(t, 'task.execution', 'root', { mode, ref, run: 'r', parent: 'root', callID, role: 'domain-solver', ...(resume ? { childID: child } : {}) });
    return resume ? this : this.log(t, 'bind', child, { role: 'domain-solver', via: 'dispatch', sdkParentID: 'root', callID });
  }
  rows() {
    const ordered = this.events.map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t || a.i - b.i).map(({ e }) => e);
    const audit: Row[] = ordered.map((e, i) => ({ seq: i + 1, t: e.t, at: 1_000_000 + e.t, sessionID: e.session, op: e.op, allow: e.allow, role: e.role, detail: e.detail }));
    const progress: Row[] = ordered.map((e, i) => ({ v: 1, seq: i + 1, elapsedMs: e.t, runId: 'r', sessionId: e.session, role: e.role, op: e.op,
      status: e.allow ? 'observed' : 'unknown', facts: { ...e.detail, ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}) } }));
    return { audit, progress, closedAt: Math.max(...ordered.map(e => e.t)) + 10 };
  }
  write({ audit = true, progress = true } = {}) {
    const rows = this.rows();
    return save(audit ? rows.audit : undefined, progress ? rows.progress.map(row => `${JSON.stringify(row)}\n`).join('') : undefined, 'r', rows.closedAt);
  }
}
function save(audit: unknown, progress: string | undefined, runId: string, closedAt: number) {
  const dir = join(tempDir(), 'run');
  for (const sub of ['state', 'evidence']) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, 'state/run.json'), JSON.stringify({ runId, rootSessionId: 'root', status: 'completed', stopReason: 'completed', budget: {}, timeline: [{ t: 0, event: 'start' }, { t: closedAt, event: 'opencode_closed' }] }));
  writeFileSync(join(dir, 'evidence/completion-results.json'), '[]');
  if (audit !== undefined) writeFileSync(join(dir, 'evidence/control-audit.json'), JSON.stringify(audit));
  if (progress !== undefined) writeFileSync(join(dir, 'progress.jsonl'), progress);
  return dir;
}
function checkConcurrency(dir: string, format: 'json' | 'md') {
  const r = spawnSync('python3', ['-B', '-I', SCRIPT, 'check', dir, '--format', format, '--diagnostics'], { encoding: 'utf8' });
  expect([r.status, r.stderr]).toEqual([0, '']);
  return r.stdout;
}
const section = (dir: string) => {
  const { diagnostics } = JSON.parse(checkConcurrency(dir, 'json')).runs[0];
  expect(JSON.stringify(diagnostics)).not.toContain(CONCURRENCY_MARK);
  return { value: diagnostics.concurrency as Row, quality: diagnostics.quality.concurrency as { status: string; problems: Row } };
};

describe('V14-1A concurrency: model intervals', () => {
  it('overlap is strict: touching and zero-length intervals add nothing to the peak', () => {
    const { value, quality } = section(new Run().model(1, 0, 80).model(2, 40, 100, 'a').model(3, 100, 130, 'b').model(4, 50, 50, 'c').write());
    expect(quality).toEqual({ status: 'complete', problems: {} });
    expect(value).toMatchObject({ modelSpanSumMs: 170, modelSpanUnionMs: 130, modelPeakInFlight: 2, modelOverlapMs: 40, modelAvgInFlight: 170 / 130 });
  });

  it('a repeated record counts once and leaves the section partial', () => {
    const run = new Run().model(1, 0, 10).model(2, 5, 20, 'a');
    run.log(20, 'model.settled', 'root', { admitNo: 1, outcome: 'completed', timeoutSource: 'none', durationMs: 20 });
    run.log(21, 'model.call', 'a', { admitNo: 2 });
    const { value, quality } = section(run.write());
    expect(value).toMatchObject({ modelSpanSumMs: 25, modelSpanUnionMs: 20, modelPeakInFlight: 2, modelAvgInFlight: null });
    expect(quality.status).toBe('partial');
    expect(Object.keys(quality.problems)).toEqual(expect.arrayContaining(['duplicate_admission', 'duplicate_settlement']));
  });

  it('without any model call the average is unknown, not zero', () => {
    expect(section(new Run().log(5, 'stop_marked', 'root', { reason: 'completed' }).write()).value).toMatchObject({ modelSpanSumMs: 0, modelPeakInFlight: 0, modelAvgInFlight: null });
  });
});

describe('V14-1A concurrency: tool calls', () => {
  it('counts overlapping pairs inside one session only, and never claims that they came from one model turn', () => {
    const run = new Run().tool('a', 100, 140, 's').tool('b', 120, 160, 's').tool('c', 160, 170, 's').tool('d', 165, 165, 's').tool('e', 100, 170, 'other');
    const { value, quality } = section(run.write());
    expect(quality).toEqual({ status: 'complete', problems: {} });
    expect(value).toMatchObject({ toolSessionsWithOverlap: 1, toolOverlapPairs: 1, sameTurnAttribution: 'unknown' });
    // Both streams hold every settlement; each is counted once.
    expect(value.resourceCleanup).toEqual({ settledOk: 5, settledFailed: 0, cleanupUnknownEvents: 0, cleanupUnknownFinal: 0 });
  });

  it('durations exist only in the progress ledger: without it overlaps are unknown while the audit still gives the rest', () => {
    const run = new Run().model(1, 0, 10).tool('a', 10, 30, 's').tool('b', 20, 40, 's');
    expect(section(run.write({ progress: false })).value).toMatchObject({ toolSessionsWithOverlap: null, toolOverlapPairs: null, modelSpanSumMs: 10, resourceCleanup: { settledOk: 2 } });
    expect(section(run.write({ audit: false })).value).toMatchObject({ toolOverlapPairs: 1, modelSpanSumMs: null, modelPeakInFlight: null, backgroundDeliveries: null, resourceCleanup: { settledOk: 2 } });
  });

  it('an unknown cleanup is listed as an event and, only when nothing confirmed it, as final', () => {
    const run = new Run().tool('confirmed', 10, 20, 's', { tool: 'job.run', result: 'cleanup_unknown' }).tool('open', 10, 25, 's', { tool: 'job.run', result: 'cleanup_unknown' }).tool('stopped', 30, 35, 's', { tool: 'job.run', result: 'cancelled' });
    run.settle('confirmed', 40, 's', { tool: 'job.run', result: 'cancelled', durationMs: 30 });
    expect(section(run.write()).value.resourceCleanup).toEqual({ settledOk: 0, settledFailed: 2, cleanupUnknownEvents: 2, cleanupUnknownFinal: 1 });
  });
});

describe('V14-1A concurrency: background deliveries', () => {
  it('follows the execution ref, so a resumed session is two deliveries, repeats are one, and a synchronous call is none', () => {
    const run = new Run().dispatch(1, `one-${CONCURRENCY_MARK}`, 's');
    const one = { ref: `one-${CONCURRENCY_MARK}` }, two = { ref: 'two' };
    run.log(5, 'task.completion', 'root', { ...one, childID: 's', state: 'completed' }).log(6, 'task.result', 'root', one).log(7, 'task.delivered', 'root', one);
    run.log(8, 'task.completion.ignored', 'root', one).log(9, 'task.completion.ignored', 'root', one);
    run.dispatch(10, 'two', 's', { resume: true });
    run.log(12, 'solver.closure.cap', 's', { execution: 'two' }).log(12, 'task.cancel', 's', two).log(13, 'solver.closure.cap.wake', 's', { ...two, outcome: 'sent' });
    run.dispatch(14, 'three', 't').log(15, 'model.child_isolated', 't', { ref: 'three' }).log(16, 'model.child_isolated.wake', 't', { ref: 'three', outcome: 'already_delivered' });
    run.dispatch(17, 'sync', 'u', { mode: 'sync' }).log(18, 'model.child_isolated', 'u', { ref: 'sync' });
    expect(section(run.write()).value.backgroundDeliveries).toEqual({ dispatched: 3, completed: 1, resultObserved: 1, delivered: 1, ignoredCompletions: 1, stopped: 2, wakeSent: 1 });
  });

  it('an event that names no known execution is a reported problem, not a delivery', () => {
    const { value, quality } = section(new Run().dispatch(1, 'one', 's').log(5, 'task.completion', 'root', { ref: 'unseen', childID: 's', state: 'completed' }).write());
    expect(value.backgroundDeliveries).toMatchObject({ dispatched: 1, completed: 0 });
    expect(quality).toMatchObject({ status: 'partial', problems: { unknown_execution_ref: { count: 1 } } });
  });

  it('Markdown lists the nested counts under their own keys', () => {
    const md = checkConcurrency(new Run().model(1, 0, 10).dispatch(11, 'one', 's').write(), 'md');
    for (const line of ['| Concurrency | Value |', '| modelPeakInFlight | 1 |', '| sameTurnAttribution | unknown |', '| backgroundDeliveries.dispatched | 1 |', '| resourceCleanup.settledOk | 0 |']) expect(md).toContain(line);
  });
});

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
