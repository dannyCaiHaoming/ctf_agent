import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { ArtifactPublisher, type ArtifactSource } from '../../apps/launcher/src/artifact-tools.js';
import { ControlDenied, ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { loadInstalledSkills } from '../../apps/launcher/src/method-index.js';
import {
  buildWebKnowledgeBlock, detectWebMaterialReasons, detectWebMaterialSignals, detectWebNameReasons, fitCriticWebKnowledgeBlock,
  WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES, WEB_REASON_CODES, WEB_REASON_REFS
} from '../../apps/launcher/src/web-knowledge-guidance.js';
import { agentDisabled, agentPermission, createPluginHarness, readProductConfig } from './helpers/v2-plugin-test-harness.js';
import { EVAL_PRIMARY_EXPECTED_BUDGET, RELIABILITY_ENVELOPE_CHANGED } from './eval-profile-expectations.js';

// V9 contract tests: synthetic data only; no model, no container, loopback HTTP only.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v9-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

function fixture({ workbook = true, store = true, ids = ['X', 'Y'] as readonly string[], target = null as string | null, budget = {} as Record<string, unknown> } = {}) {
  const root = tempDir();
  const experienceStore = store ? new ExperienceStore(join(root, 'experience.sqlite')) : undefined;
  if (experienceStore) cleanups.push(() => experienceStore.close());
  const agents = new Map<string, string>();
  let service!: ControlService;
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    // Native task parts of the root: each registered dispatch `dispatch-<sid>` names its child session.
    messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: service.audit.filter(r => r.op === 'dispatch.register')
      .map(r => { const callID = (r.detail as { callID: string }).callID; return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice('dispatch-'.length) } } }; }) }] }),
    children: async () => ({ data: [] }),
    abort: async () => ({ data: true })
  } };
  service = new ControlService({
    client: client as never, runId: 'A', ...(experienceStore ? { experienceStore } : {}), workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    context: { workbook }, expiresAt: Date.now() + 30 * 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, modelRequestTimeoutMs: 1000, ...budget },
    challenges: ids.map(id => {
      const materialsDir = join(root, id, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      return { id, title: null, target: target ? { protocol: 'http', url: target, host: '127.0.0.1', port: Number(new URL(target).port) } : null, reachability: null, materials: [], materialsDir };
    })
  } as never);
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const id of ids) {
    const sessionID = `solver-${id}`;
    service.bindings.set(sessionID, { sessionID, role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 20 * 60_000, state: 'active', boundAt: Date.now(), challengeId: id });
    (service as any).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: { status: 'conflict' } });
  }
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown> = {}) =>
    service.handle(session, 'tool.execute', { tool, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const closure = (challenge: string, trigger: 'turn_model_calls' | 'turn_wall_clock' | 'stagnation' | 'time_reserve' = 'turn_wall_clock') =>
    (service as any).record(`solver-${challenge}`, 'solver.closure', true, undefined, { challengeId: challenge, execution: `ex-solver-${challenge}`, trigger });
  /** Dispatches a Recovery Critic through the native admission path (no challenge binding). */
  const critic = async (sid = 'critic', background = false) => {
    agents.set(sid, 'recovery-critic');
    await service.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${sid}`, args: { subagent_type: 'recovery-critic', background } });
    await service.handle(sid, 'chat.message', { agent: 'recovery-critic', messageID: `u-${sid}` });
  };
  const execution = (sid: string) => [...(service as any).executions.values()].find((e: any) => e.childID === sid) as any;
  const facts = (sid = 'critic') => (service as any).decisionFacts(execution(sid)) as Record<string, unknown>;
  const note = (sid: string, extra: Record<string, unknown> = {}) => call(sid, 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'critic checked', ...extra });
  return { root, service, call, closure, critic, execution, facts, note, store: experienceStore };
}

describe('V9-1 eval-primary reliability envelope', () => {
  const read = (name: string) => JSON.parse(readFileSync(join(REPO, 'config', name), 'utf8'));
  const CHANGED = RELIABILITY_ENVELOPE_CHANGED;

  it('carries exactly the authorized values next to the unchanged budget, and loads', async () => {
    const name = 'release-profile.eval-primary.example.json';
    expect(read(name).budget).toEqual({ ...EVAL_PRIMARY_EXPECTED_BUDGET, ...CHANGED });
    expect((await loadReleaseProfile(join(REPO, 'config', name))).budget).toMatchObject(CHANGED);
    // The stage timeouts stay inside the request bound, and one request bound inside a solver turn.
    expect(CHANGED.modelHeaderTimeoutMs).toBeLessThan(CHANGED.modelRequestTimeoutMs);
    expect(CHANGED.modelStreamIdleTimeoutMs).toBeLessThan(CHANGED.modelRequestTimeoutMs);
    expect(CHANGED.modelRequestTimeoutMs).toBeLessThan(CHANGED.solverClosureAfterTurnMs);
  });

  it('leaves eval-baseline without any of these settings, and the README describes the new values', () => {
    for (const key of Object.keys(CHANGED)) expect(read('release-profile.eval-baseline.example.json').budget).not.toHaveProperty(key);
    const line = readFileSync(join(REPO, 'config', 'README.md'), 'utf8').split('\n').find(l => l.startsWith('`eval-primary` '))!;
    for (const text of ['`solverClosureAfterTurnMs`（11 分）', '總時限 6 分', '各 1.5 分', '`maxProviderRetries: 3`']) expect(line).toContain(text);
  });
});

describe('V9-2 Recovery Critic that ended without a note', () => {
  it('reports criticNotesWritten=0 with the maximum pending closures over the challenges that still need a review', async () => {
    const f = fixture();
    f.closure('X');
    f.closure('Y', 'stagnation'); f.closure('Y', 'turn_model_calls');
    await f.critic();
    expect(f.execution('critic').challengeId).toBeUndefined();
    expect(f.facts()).toMatchObject({ criticNotesWritten: 0, closuresSinceReview: 2, criticReviewRecommended: true, dispatches: { 'recovery-critic': 1 } });
    // A higher count on a challenge that no longer needs a review (active proposed candidate) is not the maximum.
    const g = fixture();
    await g.call('solver-Y', 'recon.note', { slot: 'candidate', text: 'synthetic candidate', status: 'proposed' });
    g.closure('X'); g.closure('Y'); g.closure('Y');
    await g.critic();
    expect((g.service as any).closuresSinceReview('Y')).toBe(2);
    expect(g.facts()).toMatchObject({ criticNotesWritten: 0, closuresSinceReview: 1, criticReviewRecommended: true });
  });

  it('reports only criticNotesWritten=0 when no challenge needs a review', async () => {
    const check = async (f: ReturnType<typeof fixture>) => {
      await f.critic();
      const facts = f.facts();
      expect(facts).toMatchObject({ criticNotesWritten: 0 });
      for (const key of ['closuresSinceReview', 'criticReviewRecommended']) expect(facts).not.toHaveProperty(key);
    };
    await check(fixture());
    { const f = fixture(); f.closure('X', 'time_reserve'); await check(f); }
    { const f = fixture({ workbook: false }); f.closure('X'); await check(f); }
    { const f = fixture({ store: false }); f.closure('X'); await check(f); }
  });

  it('keeps the previous shape once this Critic session wrote an admitted note, even while another challenge is still pending', async () => {
    const f = fixture();
    f.closure('X'); f.closure('Y');
    await f.critic();
    const before = Object.keys(f.facts());
    expect(before).toEqual(expect.arrayContaining(['criticNotesWritten', 'closuresSinceReview', 'criticReviewRecommended']));
    await f.note('critic', { challenge: 'X' });
    expect(Object.keys(f.facts()).sort()).toEqual(['dispatches', 'packaged', 'remainingMs', 'turnMs']);
  });

  it('counts neither a refused note, nor the note of another Critic session or of the Coordinator', async () => {
    const f = fixture();
    f.closure('X');
    await f.critic('critic-a');
    await f.note('critic-a', { challenge: 'Y' });
    f.execution('critic-a').state = 'completed';
    await f.critic('critic-b');
    await f.note('root', { route: 'continue', challenge: 'Y' });
    await expect(f.note('critic-b', { challenge: 'outside' })).rejects.toThrow('challenge outside run');
    expect(f.facts('critic-a')).not.toHaveProperty('criticNotesWritten');
    expect(f.facts('critic-b')).toMatchObject({ criticNotesWritten: 0, closuresSinceReview: 1, criticReviewRecommended: true });
  });

  it('a Critic execution that never got a child session also wrote nothing; other roles never carry the field', async () => {
    const f = fixture();
    f.closure('X');
    const solver = (f.service as any).decisionFacts(f.execution('solver-X'));
    expect(solver).toMatchObject({ closuresSinceReview: 1, criticReviewRecommended: true });
    expect(solver).not.toHaveProperty('criticNotesWritten');
    const unstarted = { ...f.execution('solver-X'), role: 'recovery-critic', childID: undefined, challengeId: undefined };
    expect((f.service as any).decisionFacts(unstarted)).toMatchObject({ criticNotesWritten: 0, closuresSinceReview: 1 });
  });

  it.each([false, true])('a reliability isolation hands the facts back to the Coordinator (background=%s), and a fresh Critic can be dispatched', async background => {
    const f = fixture();
    f.closure('X');
    await f.critic('critic', background);
    await f.service.handle('critic', 'model.call', { agent: 'recovery-critic', messageID: 'u-critic' });
    const hit = f.service.checkModelReliabilityDetailed({}, Date.now() + 1500, { rootSessionId: 'root' });
    expect(hit).toMatchObject({ action: 'isolate_child', sessionID: 'critic' });
    await f.service.isolateChildReliabilityStop(hit!.sessionID!, hit!.reason);
    const expected = { role: 'recovery-critic', completeness: 'unknown', reason: 'child_model_request_timeout',
      decisionFacts: { criticNotesWritten: 0, closuresSinceReview: 1, criticReviewRecommended: true } };
    if (background) {
      const text = `<task id="critic" state="error">\n<summary>Background task failed: [ctf:${f.execution('critic').ref}]</summary>`;
      expect(await f.service.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'notice', parts: [{ type: 'text', synthetic: true, text }] })).toMatchObject({ completionDisplays: [expected] });
    } else {
      expect(await f.service.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-critic', metadata: { sessionId: 'critic', parentSessionId: 'root' }, output: '<task id="critic" state="error">aborted</task>' }))
        .toMatchObject({ syncDisplay: expected });
    }
    await f.critic('critic-2');
    await f.note('critic-2', { challenge: 'X' });
    expect(f.facts('critic-2')).not.toHaveProperty('criticNotesWritten');
    expect((f.service as any).decisionFacts(f.execution('solver-X'))).not.toHaveProperty('criticReviewRecommended');
  });

  it('the plugin renders critic_notes_written=0 before the review signals, and nothing for any other value', async () => {
    const fact = { role: 'recovery-critic', completeness: 'unknown', reason: 'child_model_stream_stalled', finish: null, textChars: null, source: 'associated' };
    const base = { remainingMs: 760000, turnMs: 785000, dispatches: { 'recovery-critic': 1 }, packaged: false };
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=recovery-critic×1, packaged=no';
    for (const [decisionFacts, expected] of [
      [{ ...base, remainingJobs: 3, criticNotesWritten: 0, closuresSinceReview: 2, criticReviewRecommended: true }, `${line}, jobs_left=3, critic_notes_written=0, closures_since_review=2, critic_review_recommended=true`],
      [{ ...base, criticNotesWritten: 0 }, `${line}, critic_notes_written=0`],
      [{ ...base, criticNotesWritten: 1 }, line],
      [{ ...base, criticNotesWritten: '0' }, line],
      [base, line]
    ] as const) {
      const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ result: body.operation === 'chat.message' ? { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] } : { syncDisplay: { callID: 'call', ...fact, decisionFacts } } }), { status: 200 });
      });
      try {
        const h = createPluginHarness();
        // The prompt hook appends each fact block after a blank line; the last block is this fact.
        const text = (await h.prompt({ sessionID: 'root', messageID: 'notice', text: '' })).split('\n\n').at(-1)!;
        expect(text.endsWith('\n' + expected)).toBe(true);
        const after = await h.toolAfter({ tool: 'task', sessionID: 'root', callID: 'call', output: 'native', metadata: {} });
        expect(after.output.endsWith('\n' + expected)).toBe(true);
      } finally { mocked.mockRestore(); }
    }
  });

  // V16-1: the fixed wording of the Coordinator's zero-note re-dispatch line is no longer locked here. What the host guarantees
  // stays tested above (the fact `critic_notes_written=0` reaches the Coordinator; a fresh Critic can be dispatched after an
  // isolation) and in v14-1 (`challenge.assign` names the zero-note Critic). The permission that the re-dispatch needs is checked
  // below. Whether the model re-dispatches once is guidance: V16 P2 manual review and V16-4 observation.
  it('the Coordinator alone may dispatch a new recovery-critic, which is an enabled role', () => {
    const config = readProductConfig();
    expect(agentPermission(config, 'coordinator', 'subagent')).toBe('allow');
    for (const role of ['recovery-critic', 'domain-solver', 'static-analyst']) expect(agentPermission(config, role, 'subagent'), role).not.toBe('allow');
    expect(agentDisabled(config, 'recovery-critic')).toBe(false);
  });
});

describe('V9-3 Recovery Critic artifact.read of an unpublished resource', () => {
  const HINT = 'denied: artifact source. ref is an unpublished http/job resource, not a published artifact; recovery-critic artifact.read only reads published artifact refs (artifact.publish).';
  const GENERIC = new ControlDenied('artifact source').message;
  const source = (kind: ArtifactSource['kind'], run: string, challenge: string): ArtifactSource => ({ kind, run, challenge, sessionID: `solver-${challenge}`, execution: 'ex' });
  const messageOf = (work: Promise<unknown>) => work.then(() => { throw new Error('expected a refusal'); }, (e: Error) => e.message);

  it('keeps the bare audit form, fits the plugin error limit, and is limited to this code', () => {
    const denied = new ControlDenied('artifact source', undefined, 'fixed hint');
    expect(denied.message).toBe('denied: artifact source. fixed hint');
    expect(denied.auditMessage).toBe('denied: artifact source');
    expect(GENERIC).toContain('ref must be a value actually returned by a prior artifact.publish');
    expect(HINT.length).toBeLessThanOrEqual(400);
    expect(new ControlDenied('stale parent', undefined, 'ignored').message).not.toContain('ignored');
  });

  it('a real http capture and a real job of this run get the specific hint; their published artifact stays readable', async () => {
    const server = createServer((_q, res) => { res.end('captured body'); });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    cleanups.push(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
    const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const f = fixture({ ids: ['X'], target, budget: { maxToolJobs: 4 } });
    await f.critic();
    await f.call('solver-X', 'http.request', { url: `${target}/` });
    await f.call('solver-X', 'job.run', { argv: [process.execPath, '-e', "console.log('job output')"], timeout_ms: 10_000 });
    const outputs = [...(f.service as any).outputSources.entries()] as Array<[string, { source: ArtifactSource }]>;
    expect(outputs.map(([, o]) => o.source.kind).sort()).toEqual(['http', 'job']);
    for (const [ref] of outputs) expect(await messageOf(f.call('critic', 'artifact.read', { ref }))).toBe(HINT);

    // Audit and the settled resource keep the bare code; neither carries the hint.
    const denials = f.service.audit.filter(a => a.sessionID === 'critic' && !a.allow);
    expect(denials.map(a => a.reason)).toEqual(['denied: artifact source', 'denied: artifact source']);
    expect(JSON.stringify(f.service.audit)).not.toContain('unpublished http/job resource');
    expect(f.service.resourceSnapshot().filter(r => r.sessionID === 'critic').map(r => [r.state, r.result])).toEqual([['settled', 'artifact source'], ['settled', 'artifact source']]);

    const [httpRef] = outputs.find(([, o]) => o.source.kind === 'http')!;
    const published = await f.call('solver-X', 'artifact.publish', { source: 'http', resource: httpRef });
    expect(await f.call('critic', 'artifact.read', { ref: published.ref })).toMatchObject({ challenge: 'X', data: 'captured body', done: true });
    // A malformed call on the same resource is refused before the ref is looked at.
    for (const args of [{ ref: httpRef, cursor: '-1' }, { ref: httpRef, limit: 1 }]) expect(await messageOf(f.call('critic', 'artifact.read', args))).toBe(GENERIC);
    // Only the Critic view has the hint.
    expect(await messageOf(f.call('solver-X', 'artifact.read', { ref: httpRef }))).toBe(GENERIC);
  }, 20_000);

  it('another run, a challenge outside this run, an unknown ref and any other failure keep the same generic refusal', async () => {
    const f = fixture({ ids: ['X'] });
    await f.critic();
    const outputs = (f.service as any).outputSources as Map<string, unknown>;
    const add = (ref: string, s: ArtifactSource) => outputs.set(ref, { source: s, settled: true, seq: 1 });
    add('same-run', source('job', 'A', 'X'));
    add('other-run', source('http', 'B', 'X'));
    add('other-challenge', source('http', 'A', 'Q'));
    add('other-kind', source('file', 'A', 'X'));
    expect(await messageOf(f.call('critic', 'artifact.read', { ref: 'same-run' }))).toBe(HINT);
    for (const ref of ['other-run', 'other-challenge', 'other-kind', 'missing', '', 7, null, ['same-run'], { ref: 'same-run' }, undefined])
      expect(await messageOf(f.call('critic', 'artifact.read', { ref })), JSON.stringify(ref)).toBe(GENERIC);

    // A published artifact whose stored bytes changed is refused generically, not described as unpublished.
    const dir = join(f.root, 'published-store'), publications = (f.service as any).publications as ArtifactPublisher;
    const { ref } = await publications.publish(dir, source('job', 'A', 'X'), Buffer.from('body'), true, {}, () => {});
    writeFileSync(join(dir, `${ref}.bin`), 'BODY');
    expect(await messageOf(f.call('critic', 'artifact.read', { ref }))).toBe(GENERIC);
    // An unrelated failure is never turned into the hint.
    vi.spyOn(publications, 'bytesForRun').mockRejectedValue(new Error('synthetic failure'));
    expect(await messageOf(f.call('critic', 'artifact.read', { ref: 'same-run' }))).not.toContain('artifact source');

    const none = fixture({ ids: [] });
    await none.critic();
    (none.service as any).outputSources.set('same-run', { source: source('job', 'A', 'X'), settled: true, seq: 1 });
    expect(await messageOf(none.call('critic', 'artifact.read', { ref: 'same-run' }))).toBe(GENERIC);
  });

  // V16-1: the fixed wording of the Critic's `nextCursor` line is no longer locked here. The refusal itself and its hint (which
  // tells the Critic to have the resource published) are host text and stay tested above; the V14 opt-in read of settled output
  // (`allowCriticSettledOutputRead`) is covered by v14-critic-settled-read-and-salvage. Below: the Critic can read but cannot
  // publish, so publishing has to be requested. Not retrying is guidance: V16 P2 manual review and V16-4 observation.
  it('the Critic may read artifacts but neither publish nor run anything: by effective permission and at the host', async () => {
    const config = readProductConfig();
    expect(agentPermission(config, 'recovery-critic', 'ctf_artifact_read')).toBe('allow');
    for (const tool of ['ctf_artifact_publish', 'ctf_package_publish', 'ctf_job_run', 'ctf_http_request']) expect(agentPermission(config, 'recovery-critic', tool), tool).not.toBe('allow');
    const f = fixture({ ids: ['X'] });
    expect((f.service as any).options.budget).not.toHaveProperty('allowCriticSettledOutputRead');
    await f.critic();
    await expect(f.service.handle('critic', 'tool.before', { tool: 'ctf_artifact_read', callID: 'b-read', args: {} })).resolves.toMatchObject({ allowed: true });
    for (const tool of ['ctf_artifact_publish', 'ctf_job_run'])
      await expect(f.service.handle('critic', 'tool.before', { tool, callID: `b-${tool}`, args: {} }), tool).rejects.toThrow('tool not permitted');
  });
});

describe('V9-4 generic Web knowledge routing', () => {
  const ADDED = ['config.ini', 'config.yml', 'config.yaml', 'config.toml', 'settings.ini', 'cargo.toml', 'makefile'];
  const installed = async () => loadInstalledSkills(join(REPO, 'product', 'skills'));
  const SESSION_REFS = ['input-to-observable-effect', 'source-version-and-behavior-comparison'];

  it('connection resets route to both session references, which are installed', async () => {
    expect(WEB_REASON_REFS.http_connection_reset).toEqual(SESSION_REFS.map(r => ['web-session-diagnosis', r]));
    const block = buildWebKnowledgeBlock(['http_connection_reset'], await installed())!;
    expect(block.candidates).toEqual([{ skill: 'web-session-diagnosis', refs: SESSION_REFS, reasons: ['http_connection_reset'], sources: ['http_transport'] }]);
  });

  it('standard config and build file names raise material_build_or_config only, in any directory and letter case', async () => {
    for (const name of ADDED) for (const form of [name, name.toUpperCase(), `app/src/${name}`, `app\\${name}`]) expect(detectWebNameReasons(form), form).toEqual(['material_build_or_config']);
    expect(buildWebKnowledgeBlock(['material_build_or_config'], await installed())!.candidates).toEqual([
      { skill: 'web-exploitation', refs: ['build-config-and-supply-chain'], reasons: ['material_build_or_config'], sources: ['material'] }]);
  });

  it('matches whole base names only', () => {
    for (const name of ['config', 'config.txt', 'config.ini.txt', 'myconfig.ini', 'config.ini/readme.txt', 'app.config.yml', 'settings.txt', 'settings.ini.md', 'cargo.lock', 'cargo.toml.orig', 'makefile.txt', 'makefile.am', 'notmakefile', 'data.ini', 'notes.yaml', 'table.toml', 'readme.md', ''])
      expect(detectWebNameReasons(name), name).toEqual([]);
  });

  it('works for pinned material files and ZIP entries of online challenges, never for an offline one', async () => {
    const materialsDir = tempDir();
    mkdirSync(join(materialsDir, 'app'));
    writeFileSync(join(materialsDir, 'app', 'config.ini'), '[server]\nport = 8080\n');
    writeFileSync(join(materialsDir, 'notes.ini'), 'x = 1\n');
    const signals = (target: string | null, names: string[]) => detectWebMaterialSignals({ target, materialsDir, materials: names.map(name => ({ name })) } as never);
    expect(await signals('http://127.0.0.1:1', ['app/config.ini'])).toEqual(['material_build_or_config']);
    expect(await signals('http://127.0.0.1:1', ['notes.ini'])).toEqual([]);
    expect(await signals(null, ['app/config.ini'])).toEqual([]);
    const name = Buffer.from('src/Makefile'), head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(name.length, 26);
    expect(detectWebMaterialReasons('bundle.zip', Buffer.concat([head, name]))).toEqual(['material_build_or_config']);
  });

  it(`stays within ${WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES} B with every reason at once, for one and for several challenges`, async () => {
    const skills = await installed();
    const all = buildWebKnowledgeBlock(WEB_REASON_CODES, skills)!;
    expect(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES).toBe(1536);
    expect(jsonBytes(all)).toBeLessThanOrEqual(1536);
    const both = buildWebKnowledgeBlock(['material_build_or_config', 'http_connection_reset'], skills)!;
    expect(both.candidates.map(c => [c.skill, c.refs])).toEqual([['web-exploitation', ['build-config-and-supply-chain']], ['web-session-diagnosis', SESSION_REFS]]);
    expect(jsonBytes(fitCriticWebKnowledgeBlock(['X', 'Y', 'Z'].map(challenge => ({ challenge, candidates: all.candidates })))!)).toBeLessThanOrEqual(1536);
  });
});
