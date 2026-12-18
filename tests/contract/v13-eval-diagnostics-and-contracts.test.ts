import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fakeBridge.start }));

import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { CLOSURE_CAP_EXPECTED, EVAL_PRIMARY_EXPECTED_BUDGET, RELIABILITY_BOUNDS, RELIABILITY_ENVELOPE_CHANGED } from './eval-profile-expectations.js';

// V13 contract tests: `post-fix-verify.py check --diagnostics` over synthetic run directories, one of them written by the real launcher
// around a scripted engine. No model, no container, no external network.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'tests', 'manual', 'post-fix-verify.py');
/** Planted wherever a run record can hold free text; no diagnostics output may contain any of it. */
const MARK = 'synthetic-v13-marker';
const SECTIONS = ['timing', 'lifecycle', 'tools', 'termination', 'concurrency'] as const;
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); vi.restoreAllMocks(); fakeBridge.start.mockReset(); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v13-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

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
    cleanups.push(() => vi.unstubAllEnvs());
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

describe('V13-05 shared eval-primary expectations', () => {
  it('are frozen literals that match the loaded profile and contain each named subset', async () => {
    const all = [EVAL_PRIMARY_EXPECTED_BUDGET, RELIABILITY_ENVELOPE_CHANGED, RELIABILITY_BOUNDS, CLOSURE_CAP_EXPECTED];
    for (const value of all) { expect(Object.isFrozen(value)).toBe(true); expect(EVAL_PRIMARY_EXPECTED_BUDGET).toMatchObject(value); }
    expect((await loadReleaseProfile(join(REPO, 'config', 'release-profile.eval-primary.example.json'))).budget).toEqual(EVAL_PRIMARY_EXPECTED_BUDGET);
    // An expectation read from the file under test would confirm any value in it.
    const source = readFileSync(join(REPO, 'tests', 'contract', 'eval-profile-expectations.ts'), 'utf8');
    expect(source).not.toMatch(/^import |\brequire\(|readFile|JSON\.parse/m);
  });
});
