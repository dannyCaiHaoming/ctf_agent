import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlDenied, type AuditRecord, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { applyStaticAnalystOptIn } from '../../apps/launcher/src/launch.js';
import { ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createNativeFixture } from './helpers/native-dispatch-fixture.js';
import { messageOf, parseContext, buildControlService } from './helpers/control-service-harness.js';
import { internalsOf } from './helpers/control-service-internals.js';

// V14-2B contract tests: the opt-in read-only static-analyst beside an active domain-solver.
// Synthetic data only; no model, no container, no network.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUN = 'analyst', ROLE = 'static-analyst', REFUSED = 'denied: static-analyst: model-call budget exhausted', REASON = 'static_analyst_model_calls_exhausted';
/** Planted by other sessions in internal publications, private files and step history; a static-analyst may never see it. */
const MARK = 'synthetic-foreign-marker';
const ON = { allowParallelStaticAnalysis: true } as const;
/** The same text for an unknown ref and for one that exists but is hidden, so a refusal tells nothing. */
const MISSING = 'denied: artifact source. ref must be a value actually returned by a prior artifact.publish (or package.publish) call in this run and challenge; a ref-looking string written in a note, handoff or your own reasoning is not one.';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
function fixture({ budget = ON as Partial<RunBudget>, ids = ['X'] as readonly string[], onAudit = undefined as ((r: AuditRecord) => void) | undefined, storage = true, runId = RUN } = {}) {
  const f = createNativeFixture(temp, {
    runId, budget, ids, store: storage ? {} : false, isolationNoticeAckMs: 1000, ...(onAudit ? { onAudit } : {}),
    challenge: id => ({ files: { 'note.txt': `material of ${id}\n` }, materials: [{ name: 'note.txt', size: 14, sha256: 'a'.repeat(64) }] })
  });
  let n = 0;
  const model = (sid: string, role = ROLE, body: object = {}) => messageOf(f.c.handle(sid, 'model.call', { agent: role, messageID: `q${++n}`, ...body }));
  return { ...f, store: f.store!, task: f.before, notice: f.finish, project: f.prepare, model };
}

describe('V14-2B static-analyst is off in four layers', () => {
  it('the product entry is disabled, names no model and allows exactly the read-only tools', () => {
    const entry = JSON.parse(readFileSync(join(REPO, 'product/pi/pi.json'), 'utf8')).roles[ROLE];
    expect(entry.disabled).toBe(true);
    expect(entry).not.toHaveProperty('model');
    expect(readFileSync(join(REPO, 'product/pi/agents/static-analyst.md'), 'utf8').split('---')[1]).not.toMatch(/^\s*model:/m);
    expect([...entry.allowedTools].sort()).toEqual(['ctf_artifact_read', 'ctf_experience_read', 'ctf_experience_search',
      'ctf_workspace_diff', 'ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view']);
  });

  it('the launcher lifts the marker for an exact true only and never changes its input', () => {
    const allowedTools = ['ctf_workspace_list', 'ctf_workspace_read'];
    const agent = { [ROLE]: { disabled: true, allowedTools }, recon: { disabled: true, allowedTools: [] } }, before = structuredClone(agent);
    for (const budget of [{}, { allowParallelStaticAnalysis: false }, { allowParallelStaticAnalysis: 'true' as never }]) expect(applyStaticAnalystOptIn(agent, budget)).toEqual(before);
    expect(applyStaticAnalystOptIn(agent, ON)).toEqual({ [ROLE]: { allowedTools }, recon: { disabled: true, allowedTools: [] } });
    expect(agent).toEqual(before);
    // A legacy v1 spelling is lifted the same way (never left half-disabled).
    expect(applyStaticAnalystOptIn({ [ROLE]: { disable: true } }, ON)).toEqual({ [ROLE]: {} });
  });

  it.each([[{}], [{ allowParallelStaticAnalysis: false }]])('the host refuses declaration, dispatch, binding, tools and admission with %j', async budget => {
    const f = fixture({ budget });
    expect(await messageOf(f.assign(ROLE))).toContain('role disabled');
    expect(await messageOf(f.task('d', { subagent_type: ROLE, background: true }))).toContain('role disabled');
    expect(f.ops('tool.execute').concat(f.ops('tool.before')).map(r => JSON.stringify(r)).join()).not.toContain(`recovery-critic, ${ROLE}`);
    // A session that is nevertheless of this role: neither its first message nor a planted binding helps.
    (f.client.session as any).get = async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: ROLE } });
    expect(await messageOf(f.c.handle('a', 'chat.message', { agent: ROLE, messageID: 'u' }))).not.toBe('allowed');
    f.c.bindings.set('a', { sessionID: 'a', role: ROLE, parentID: 'root', challengeId: 'X', state: 'active', expiresAt: Date.now() + 60_000 } as never);
    expect(await messageOf(f.exec('a', 'workspace.list'))).toContain('role disabled');
    expect(await messageOf(f.check('a', 'ctf_workspace_list'))).toContain('role disabled');
    expect(await f.model('a')).toContain('role disabled');
    expect(f.c.admitted).toBe(0);
  });

  it('a launch that still lists the role as disabled wins over the budget switch', async () => {
    const root = temp.tempDir('v14-analyst-');
    const c = buildControlService({ client: { session: {} }, budget: { maxModelCalls: 1, maxObservableTokens: 1, ...ON }, disabledRoles: [ROLE], expiresAt: Date.now() + 60_000, workdir: root, skillRoot: root,
      challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: root }] } as never);
    temp.register(() => c.stopAll('test end'));
    c.bindRoot('root');
    expect(await messageOf(c.handle('root', 'tool.execute', { tool: 'challenge.assign', callID: 'a', args: { role: ROLE, challenge: 'X' } }))).toContain('role disabled');
  });
});

describe('V14-2B one static-analyst runs beside the solver of its challenge', () => {
  it('in either order, while a second one is refused until the first has ended', async () => {
    const f = fixture({ ids: ['X', 'Y'] });
    await f.dispatch('s');
    await f.dispatch('a', { role: ROLE });
    expect(['s', 'a'].map(id => f.execution(id).state)).toEqual(['running', 'running']);
    const second = await messageOf(f.assign(ROLE));
    expect(second).toContain('active static-analyst already exists for challenge');
    // The other challenge has its own place, and there the analyst comes first.
    await f.dispatch('a2', { role: ROLE, challenge: 'Y' });
    await f.dispatch('s2', { challenge: 'Y' });
    expect(await messageOf(f.assign('domain-solver'))).toContain('active domain-solver already exists');
    await f.notice('a', 'completed');
    await f.dispatch('a3', { role: ROLE });
    expect(f.execution('a3').state).toBe('running');
    // The earlier session may not come back while another one is active.
    expect(await messageOf(f.task('resume', { subagent_type: ROLE, background: true, task_id: 'a' }))).not.toBe('allowed');
  });

  it('a dispatch that is registered but not yet bound already takes the place', async () => {
    const f = fixture();
    await f.assign(ROLE);
    await f.task('d1', { subagent_type: ROLE, background: true });
    expect(f.c.executionSnapshot().map(e => e.state)).toEqual(['starting']);
    expect(internalsOf(f.c).activeRoleCount(ROLE, 'X')).toBe(1);
    expect(await messageOf(f.assign(ROLE))).toBe('denied: dispatch: pending dispatch exists for role');
    await f.dispatch('s');
  });
});

describe('V14-2B static-analyst is read-only', () => {
  const FORBIDDEN = ['recon.read', 'recon.note', 'workspace.write', 'job.run', 'job.read', 'job.cancel', 'http.request', 'http.batch', 'callback.create', 'callback.poll', 'callback.close', 'artifact.publish',
    'package.publish', 'package.read', 'package.prepare', 'progress.read', 'progress.note', 'completion.request', 'verification.report', 'verification.read', 'challenge.assign', 'challenge.unassign',
    'challenge.list', 'challenge.read', 'task.stop'];

  it('every write, execution, network, history and control tool is refused at the check and at the call', async () => {
    const f = fixture({ budget: { ...ON, allowHttpBatch: true, allowAsyncJobs: true } });
    await f.dispatch('a', { role: ROLE });
    const rows = f.store.allRecords(RUN, 'X').length;
    for (const tool of FORBIDDEN) {
      expect(await messageOf(f.exec('a', tool)), tool).toMatch(/^denied: /);
      expect(await messageOf(f.check('a', `ctf_${tool.replaceAll('.', '_')}`)), tool).toMatch(/^denied: /);
    }
    for (const tool of ['task', 'bash', 'edit', 'write', 'webfetch', 'glob', 'grep']) expect(await messageOf(f.check('a', tool, { subagent_type: 'domain-solver' })), tool).toMatch(/^denied: /);
    expect(await messageOf(f.check('a', 'read', { filePath: join(f.root, 'X', 'materials', 'note.txt') }))).toMatch(/^denied: /);
    expect(f.c.resourceSnapshot().filter(r => r.sessionID === 'a')).toEqual([]);
    expect(internalsOf(f.c).admittedJobs).toBe(0);
    expect(f.store.allRecords(RUN, 'X')).toHaveLength(rows);
  });

  it('what it may call works: materials, published files, experience', async () => {
    const f = fixture();
    await f.dispatch('s');
    await f.write('s', 'work/a.txt', 'one\n'); await f.write('s', 'work/b.png', PNG);
    const text = await f.publish('s', 'work/a.txt'), image = await f.publish('s', 'work/b.png');
    await f.dispatch('a', { role: ROLE });
    expect((await f.exec('a', 'workspace.list')).entries.map((e: any) => e.name)).toEqual(['materials', 'published', 'work']);
    expect((await f.exec('a', 'workspace.list', { path: 'published' })).entries.map((e: any) => e.name).sort()).toEqual([`${text}.bin`, `${image}.bin`].sort());
    expect(await f.exec('a', 'workspace.read', { path: 'materials/note.txt' })).toMatchObject({ text: 'material of X\n' });
    expect(await f.exec('a', 'workspace.read', { path: `published/${text}.bin` })).toMatchObject({ text: 'one\n' });
    expect(Buffer.from((await f.exec('a', 'artifact.read', { ref: text })).data, 'base64').toString()).toBe('one\n');
    expect((await f.exec('a', 'workspace.view', { path: `published/${image}.bin` })).attachments).toHaveLength(1);
    expect(JSON.stringify(await f.exec('a', 'workspace.search', { needle: 'one' }))).toContain(text);
    expect(await messageOf(f.exec('a', 'workspace.diff', { a: 'materials/note.txt', b: `published/${text}.bin` }))).toBe('allowed');
    expect(await f.exec('a', 'experience.search', { query: 'synthetic' })).toMatchObject({ results: [] });
    expect(await messageOf(f.exec('a', 'experience.read', { kind: 'lesson', id: 'none' }))).not.toContain('tool not permitted');
  });

  it('arguments and results above 16 KiB, refused calls and native events leave no history row and no publication', async () => {
    const f = fixture(), large = 'z'.repeat(40_000);
    await f.dispatch('a', { role: ROLE });
    writeFileSync(join(f.root, 'X', 'materials', 'large.txt'), large);
    const before = { rows: f.store.allRecords(RUN, 'X'), publications: f.c.publicationSnapshot() };
    expect((await f.exec('a', 'workspace.read', { path: 'materials/large.txt' })).text.length).toBeGreaterThan(16 * 1024);
    // Whether the host accepts a needle of this size is not the point here; that it records nothing is.
    await messageOf(f.exec('a', 'workspace.search', { needle: large }));
    expect(await messageOf(f.exec('a', 'workspace.write', { path: 'work/x', content: large }))).toBe('denied: tool not permitted');
    for (const [tool, callID] of [['ctf_workspace_write', 'n1'], ['bash', 'n2'], ['read', 'n3']]) for (const status of ['running', 'completed', 'error'])
      await f.c.handle('a', 'process.event', { part: { type: 'tool', sessionID: 'a', messageID: 'm', callID, tool, state: { status, input: { content: large }, output: large, error: large } } });
    expect(f.store.allRecords(RUN, 'X')).toEqual(before.rows);
    expect(f.c.publicationSnapshot()).toEqual(before.publications);
    expect(existsSync(join(f.root, 'X', 'published'))).toBe(false);
    // The same event of a solver is recorded and its payload published: the assertion above is about the role.
    await f.dispatch('s');
    await f.c.handle('s', 'process.event', { part: { type: 'tool', sessionID: 's', messageID: 'm', callID: 'n4', tool: 'bash', state: { status: 'completed', input: { content: large }, output: large } } });
    expect(f.store.allRecords(RUN, 'X').length).toBeGreaterThan(before.rows.length);
    expect(f.c.publicationSnapshot().map(p => p.source.kind)).toContain('recon');
  });

  it('creates its private directory only: published/ and callbacks/ stay absent, list empty and read as a missing source', async () => {
    const f = fixture();
    await f.dispatch('a', { role: ROLE });
    const shared = () => readdirSync(join(f.root, 'X')).sort();
    expect(shared()).toEqual(['materials', 'work']);
    expect(readdirSync(join(f.root, 'X', 'work'))).toEqual(['a']);
    expect(await f.exec('a', 'workspace.list')).toMatchObject({ entries: [{ name: 'materials' }, { name: 'published' }, { name: 'work' }] });
    expect(await f.exec('a', 'workspace.list', { path: 'published' })).toMatchObject({ entries: [], truncated: false });
    expect(await messageOf(f.exec('a', 'workspace.read', { path: 'published/none.bin' }))).toBe(MISSING);
    expect(await messageOf(f.exec('a', 'artifact.read', { ref: 'none' }))).toBe(MISSING);
    await f.exec('a', 'workspace.search', { needle: 'material' });
    await f.project('a', 'chat.message');
    expect(shared()).toEqual(['materials', 'work']);
  });
});

describe('V14-2B only explicitly published artifacts of the challenge are visible', () => {
  /** A solver with one explicit publication, a private file, an auto-published payload, and one internal publication of each handoff kind. */
  async function planted() {
    const f = fixture({ ids: ['X', 'Y'] });
    await f.dispatch('s');
    await f.write('s', 'work/shown.txt', 'shown content\n');
    const shown = await f.publish('s', 'work/shown.txt');
    await f.write('s', 'work/private.txt', `${MARK} ${'p'.repeat(40_000)}`);
    const internal = async (resource: string, bytes: Buffer) => {
      const c = internalsOf(f.c), binding = f.c.bindings.get('s')!;
      return (await c.publications.publish(c.roots(binding).publishedDir, c.source(binding, 'file', resource), bytes, true, {}, () => undefined)).ref as string;
    };
    const hidden = { export: await internal('recon-export', Buffer.from(`${MARK} export`)), part: await internal('recon-handoff-part', Buffer.from(`${MARK} part`)), index: await internal('recon-handoff-index', Buffer.from(`${MARK} index`)),
      image: await internal('recon-export', PNG), auto: f.c.publicationSnapshot().find(p => p.source.kind === 'recon')!.ref };
    // An explicit publication of another challenge, and a package, which is read through its own tool only.
    await f.dispatch('y', { challenge: 'Y' });
    await f.write('y', 'work/other.txt', `${MARK} other challenge`);
    const other = await f.publish('y', 'work/other.txt');
    const { version } = await f.exec('s', 'package.publish', { candidate: { ref: shown, start: 0, end: 5 }, files: [], extraction: 'all', premises: [] });
    await f.dispatch('a', { role: ROLE });
    return { f, shown, hidden: { ...hidden, other, package: version } };
  }

  it('at every reading entry', async () => {
    const { f, shown, hidden } = await planted();
    expect(Object.values(hidden).every(ref => typeof ref === 'string')).toBe(true);
    for (const [name, ref] of Object.entries(hidden)) {
      const path = `published/${ref}.bin`;
      expect(await messageOf(f.exec('a', 'artifact.read', { ref })), name).toBe(MISSING);
      expect(await messageOf(f.exec('a', 'workspace.read', { path })), name).toBe(MISSING);
      expect(await messageOf(f.exec('a', 'workspace.view', { path })), name).toBe(MISSING);
      expect(await messageOf(f.exec('a', 'workspace.diff', { a: 'materials/note.txt', b: path })), name).toBe(MISSING);
      expect(await messageOf(f.exec('a', 'workspace.diff', { a: path, b: 'materials/note.txt' })), name).toBe(MISSING);
    }
    expect((await f.exec('a', 'workspace.list', { path: 'published' })).entries.map((e: any) => e.name)).toEqual([`${shown}.bin`]);
    for (const args of [{ needle: MARK }, { needle: MARK, path: 'published' }, { needles: [MARK, 'shown'] }]) {
      const found = await f.exec('a', 'workspace.search', args);
      expect(found.matches.filter((m: any) => JSON.stringify(m).includes(MARK) && m.needle !== 'shown')).toEqual([]);
      for (const ref of Object.values(hidden)) expect(JSON.stringify(found)).not.toContain(ref);
    }
    // Positive control: the solver of the challenge does read the internal ones, so the refusals are about the role.
    expect(Buffer.from((await f.exec('s', 'artifact.read', { ref: hidden.export })).data, 'base64').toString()).toContain(MARK);
    // The solver's private file has no address in the analyst's workspace.
    for (const path of ['work/private.txt', 'work/../s/private.txt', '../s/private.txt']) expect(await messageOf(f.exec('a', 'workspace.read', { path })), path).not.toBe('allowed');
  });

  it('in the full, incremental and compaction projections, which also carry no step history', async () => {
    const { f, shown, hidden } = await planted();
    await f.exec('s', 'recon.note', { slot: 'facts', text: 'the header has four bytes' });
    const clean = (text: string) => { expect(text).not.toContain(MARK); for (const ref of Object.values(hidden)) expect(text).not.toContain(ref); };
    const full = await f.project('a', 'chat.message'), first = parseContext(full.text);
    clean(full.text);
    expect(first).toMatchObject({ mode: 'full', version: full.version, state: { publications: [{ ref: shown, kind: 'file' }] } });
    expect(Object.keys(first.state)).toEqual(['publications']);
    expect(JSON.stringify(first.workbook)).toContain('the header has four bytes');
    for (const key of ['index', 'index_summary', 'recent', 'experience', 'interpretation', 'prior_skills']) expect(first).not.toHaveProperty(key);
    expect(JSON.stringify(first)).not.toMatch(/ctf_recon_read|recon\.read|supersedes/);
    expect(await f.project('a', 'tool.execute.after', full.version)).toEqual({ version: full.version, unchanged: true });

    await f.write('s', 'work/more.txt', 'more');
    const more = await f.publish('s', 'work/more.txt');
    await f.write('s', 'work/private2.txt', `${MARK} ${'q'.repeat(40_000)}`);
    await f.exec('s', 'recon.note', { slot: 'facts', text: 'the body is little endian' });
    const delta = await f.project('a', 'tool.execute.after', full.version), changed = parseContext(delta.text);
    clean(delta.text);
    expect(changed).toMatchObject({ mode: 'delta', base_version: full.version, state: { publications: { upserted: [{ ref: more }], removed: [] } } });
    expect(delta.text).toContain('the body is little endian');
    expect(delta.text).not.toContain(shown);

    const compacted = await f.project('a', 'compacting', delta.version);
    clean(compacted.text);
    expect(parseContext(compacted.text)).toMatchObject({ mode: 'full', state: { publications: [{ ref: shown }, { ref: more }] } });
    // An unknown base is never guessed at.
    expect(parseContext((await f.project('a', 'tool.execute.after', 'unknown')).text).mode).toBe('full');
  });

  it('the projection is read from workbook rows without the raw step columns, and works without a store', async () => {
    const { f } = await planted();
    await f.exec('s', 'recon.note', { slot: 'questions', text: 'which table is used', status: 'open' });
    const rows = f.store.workbookRecords(RUN, 'X');
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!).sort()).toEqual(['id', 'kind', 'note_json', 'role', 'sequence']);
    const all = vi.spyOn(f.store, 'allRecords');
    await f.project('a', 'chat.message');
    expect(all).not.toHaveBeenCalled();
    const bare = fixture({ storage: false });
    await bare.dispatch('a', { role: ROLE });
    expect(parseContext((await bare.project('a', 'chat.message')).text)).toMatchObject({ mode: 'full', state: { publications: [] } });
  });

  it('its own Skill load is recorded for no peer, while a domain-solver load on the same path is', async () => {
    const f = fixture();
    for (const name of ['solver-skill', 'analyst-skill']) {
      mkdirSync(join(f.h.skillRoot, name));
      writeFileSync(join(f.h.skillRoot, name, 'SKILL.md'), `---\nname: ${name}\ndescription: synthetic\n---\nbody\n`);
    }
    const load = (sid: string, name: string) => f.c.handle(sid, 'process.event', { part: { type: 'tool', sessionID: sid, messageID: 'm', callID: `k-${sid}`, tool: 'skill', state: { status: 'completed', input: { name } } } });
    const loads = internalsOf(f.c).skills['sessionSkillLoads'];
    await f.dispatch('s');
    await load('s', 'solver-skill');
    expect(loads.get('s')).toMatchObject({ sessionID: 's', challengeId: 'X', role: 'domain-solver', skills: [{ name: 'solver-skill' }] });
    const peers = structuredClone([...loads]);
    // The analyst's load comes later, so it would win as the most recent peer load if it were recorded.
    await f.dispatch('a', { role: ROLE });
    await load('a', 'analyst-skill');
    expect(loads.has('a')).toBe(false);
    expect([...loads]).toEqual(peers);
    // It is only signalled (knowledge funnel visibility), once per callID however often the engine reports it.
    await load('a', 'analyst-skill');
    expect(f.c.audit.filter(a => a.op === 'knowledge.signal' && a.sessionID === 'a').map(a => a.detail)).toEqual([{ tool: 'skill', name: 'analyst-skill' }]);
    await f.notice('s', 'completed');
    await f.dispatch('s2');
    expect(parseContext((await f.project('s2', 'chat.message')).text).prior_skills.records.map((r: { name: string }) => r.name)).toEqual(['solver-skill']);
    expect(parseContext((await f.project('a', 'chat.message')).text)).not.toHaveProperty('prior_skills');
  });
});

describe('V14-2B model-call limit', () => {
  const cap = (calls: number, more: Partial<RunBudget> = {}) => fixture({ budget: { ...ON, staticAnalystMaxModelCalls: calls, ...more } });

  it('is twelve by default', async () => {
    const f = fixture();
    await f.dispatch('a', { role: ROLE, background: false });
    const results: string[] = [];
    for (let i = 0; i < 13; i++) results.push(await f.model('a'));
    expect(results).toEqual([...Array(12).fill('allowed'), REFUSED]);
    expect(f.c.admitted).toBe(12);
  });

  it('background: the refused call is not admitted, is no model failure, and wakes the parent once', async () => {
    const f = cap(2, { maxChildReliabilityStops: 1, modelRequestTimeoutMs: 1000 });
    await f.dispatch('s');
    const ref = await f.dispatch('a', { role: ROLE });
    expect([await f.model('a'), await f.model('a')]).toEqual(['allowed', 'allowed']);
    const admitted = f.c.admitted, stopAll = vi.spyOn(f.c, 'stopAll');
    const denied = await f.c.handle('a', 'model.call', { agent: ROLE, messageID: 'over' }).then(() => undefined, e => e);
    expect(denied).toBeInstanceOf(ControlDenied);
    expect([denied.message, denied.category]).toEqual([REFUSED, 'budget']);
    expect(f.c.admitted).toBe(admitted);
    expect(f.execution('a')).toMatchObject({ state: 'cancelled', delivered: true, delivery: 'stop_reply', modelCalls: 2, staticAnalystCapStop: { reason: REASON, refs: [] } });
    for (const other of ['reliabilityStop', 'closureCapStop', 'reconStop']) expect((f.execution('a') as any)[other]).toBeUndefined();
    expect(f.c.bindings.get('a')!.state).toBe('revoked');
    expect(f.ops('static_analyst.cap')).toMatchObject([{ allow: true, sessionID: 'a', detail: { challengeId: 'X', execution: ref, modelCalls: 2, maxModelCalls: 2, mode: 'background', refs: 0 } }]);
    await vi.waitFor(() => expect(f.ops('static_analyst.cap.wake')).toMatchObject([{ allow: true, detail: { ref, role: ROLE, challenge: 'X', reason: REASON, outcome: 'sent' } }]));
    expect(f.prompt).toHaveBeenCalledTimes(1);
    const sent = f.prompt.mock.calls[0]![0];
    expect(sent).toMatchObject({ sessionID: 'root', agent: 'coordinator', parts: [{ type: 'text', synthetic: true }] });
    expect(sent.parts[0].text).toContain(`[ctf:${ref}]`);
    expect(sent.parts[0].text).toContain(REASON);
    expect(sent.parts[0].text).toContain('not a model failure');
    // The wake is received as the completion notice with the stop facts; the late native one is a duplicate.
    expect(await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'wake', parts: sent.parts })).toMatchObject({ completionDisplays: [{ ref, reason: REASON, localStop: { reason: REASON } }] });
    expect(await messageOf(f.notice('a', 'error'))).toContain('duplicate completion');
    expect(await f.model('a')).toBe('denied: session revoked');
    expect([f.ops('static_analyst.cap').length, f.ops('model.child_isolated').length, f.prompt.mock.calls.length]).toEqual([1, 0, 1]);
    // The run, the solver and the place on the challenge are unaffected.
    expect(stopAll).not.toHaveBeenCalled();
    expect(f.c.stopReason).toBeUndefined();
    expect(await f.model('s', 'domain-solver')).toBe('allowed');
    await f.dispatch('a2', { role: ROLE });
    expect(await f.model('a2')).toBe('allowed');
  });

  it('V27: a compaction neither uses nor hits the limit, but still needs the one running execution', async () => {
    const f = cap(2), compact = () => f.model('a', ROLE, { requestKind: 'compaction' });
    await f.dispatch('a', { role: ROLE });
    expect([await compact(), await f.model('a'), await compact(), await f.model('a', ROLE, { requestKind: 'mystery' }), await compact()]).toEqual(Array(5).fill('allowed'));
    expect([f.execution('a').modelCalls, f.c.admitted, f.ops('static_analyst.cap').length]).toEqual([2, 5, 0]);
    const live = [...internalsOf(f.c).executions.values()].find((e: any) => e.childID === 'a')!;
    live.state = 'starting';
    expect(await compact()).toBe('denied: static-analyst execution');
    live.state = 'running';
    expect(await f.model('a')).toBe(REFUSED);
    expect([f.c.admitted, f.ops('static_analyst.cap').length]).toEqual([5, 1]);
  });

  it('a resumed session starts a new count, because the limit is per execution', async () => {
    const f = cap(1);
    await f.dispatch('a', { role: ROLE });
    expect(await f.model('a')).toBe('allowed');
    await f.notice('a', 'completed');
    await f.dispatch('a', { role: ROLE, resume: true });
    expect([await f.model('a'), await f.model('a')]).toEqual(['allowed', REFUSED]);
  });

  it('a foreground child is stopped without a wake', async () => {
    const f = cap(1);
    await f.dispatch('a', { role: ROLE, background: false });
    expect([await f.model('a'), await f.model('a')]).toEqual(['allowed', REFUSED]);
    await vi.waitFor(() => expect((f.execution('a') as any).staticAnalystCapStop.result).toBeDefined());
    expect([f.ops('static_analyst.cap').length, f.ops('static_analyst.cap.wake').length, f.prompt.mock.calls.length]).toEqual([1, 0, 0]);
  });

  it('with the salvage switch the sealed inventory is recorded once', async () => {
    const f = cap(1, { allowIsolationSalvageSummary: true });
    await f.dispatch('a', { role: ROLE });
    await f.model('a'); await f.model('a');
    await vi.waitFor(() => expect(f.ops('static_analyst.cap.wake')).toHaveLength(1));
    expect(f.ops('static_analyst.cap.settled')).toMatchObject([{ allow: true, detail: { challengeId: 'X' } }]);
  });

  it('without exactly one running execution the call is refused and nothing is counted or stopped', async () => {
    const f = cap(5);
    await f.dispatch('a', { role: ROLE });
    const live = [...internalsOf(f.c).executions.values()].find((e: any) => e.childID === 'a');
    live!.state = 'starting';
    expect(await f.model('a')).toBe('denied: static-analyst execution');
    live!.state = 'running';
    internalsOf(f.c).executions.set('twin', { ...live, ref: 'twin' } as never);
    expect(await f.model('a')).toBe('denied: static-analyst execution');
    internalsOf(f.c).executions.delete('twin');
    expect([f.c.admitted, f.ops('static_analyst.cap').length, f.c.bindings.get('a')!.state]).toEqual([0, 0, 'active']);
    expect(await f.model('a')).toBe('allowed');
  });
});

describe('V14-2B attribution in the progress ledger and the offline diagnostics', () => {
  it('a capped child beside a running solver is a budget end with one wake, from records the host wrote', async () => {
    const directory = temp.tempDir('v14-analyst-'), startedAt = Date.now(), ledger = new ProgressLedger({ directory, runId: 'real', redactions: [], startedAt });
    await ledger.initialize();
    const f = fixture({ budget: { ...ON, staticAnalystMaxModelCalls: 1 }, onAudit: r => { ledger.append(r); }, runId: 'real' });
    await f.dispatch('s');
    const ref = await f.dispatch('a', { role: ROLE });
    expect([await f.model('a'), await f.model('a')]).toEqual(['allowed', REFUSED]);
    await vi.waitFor(() => expect(f.ops('static_analyst.cap.wake')).toHaveLength(1));
    await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'wake', parts: f.prompt.mock.calls[0]![0].parts });
    await f.notice('s', 'completed');
    await f.c.stopAll('completed');
    await ledger.flush();

    const lines = readFileSync(join(directory, 'progress.jsonl'), 'utf8'), events = lines.trim().split('\n').map(l => JSON.parse(l));
    const of = (op: string) => events.filter(e => e.op === op);
    expect(of('static_analyst.cap')).toMatchObject([{ kind: 'budget', role: ROLE, facts: { execution: ref, modelCalls: 1, maxModelCalls: 1, mode: 'background' } }]);
    expect(of('static_analyst.cap')[0].summary).toBe('static-analyst cap: child stopped after 1 model calls; run continues');
    expect(of('static_analyst.cap.wake')).toMatchObject([{ kind: 'budget', facts: { outcome: 'sent', reason: REASON }, summary: 'static-analyst cap wake: sent' }]);

    const run = join(temp.tempDir('v14-analyst-'), 'run');
    for (const sub of ['state', 'evidence']) mkdirSync(join(run, sub), { recursive: true });
    writeFileSync(join(run, 'state/run.json'), JSON.stringify({ runId: 'real', rootSessionId: 'root', status: 'completed', stopReason: 'completed', budget: {},
      timeline: [{ t: 0, event: 'start' }, { t: Date.now() - startedAt + 100, event: 'engine_closed' }] }));
    writeFileSync(join(run, 'evidence/completion-results.json'), '[]');
    writeFileSync(join(run, 'evidence/control-audit.json'), JSON.stringify(f.c.audit));
    writeFileSync(join(run, 'progress.jsonl'), lines);
    const r = spawnSync('python3', ['-B', '-I', join(REPO, 'tests/manual/post-fix-verify.py'), 'check', run, '--format', 'json', '--diagnostics'], { encoding: 'utf8' });
    expect([r.status, r.stderr]).toEqual([0, '']);
    const { lifecycle, concurrency } = JSON.parse(r.stdout).runs[0].diagnostics;
    expect(lifecycle.byRole[ROLE]).toBeDefined();
    const rows = lifecycle.executions.filter((e: any) => e.role === ROLE);
    expect(rows).toMatchObject([{ endKind: 'static_analyst_cap', capDenied: true, wakeExpected: true, wakeSent: true }]);
    expect(concurrency.backgroundDeliveries).toMatchObject({ dispatched: 2, stopped: 1, wakeSent: 1 });
  });
});

describe('V18 static-analyst last allowed call reminder (MF-15)', () => {
  const cap = (calls: number) => fixture({ budget: { ...ON, staticAnalystMaxModelCalls: calls } });
  const LAST = { state: 'last_allowed_call', remaining_calls: 1, message: expect.stringContaining('next admitted model call is the last one allowed') };

  it('max=1: the first full projection already says the next admitted call is the last; projecting consumes no call', async () => {
    const f = cap(1);
    await f.dispatch('a', { role: ROLE });
    const full = await f.project('a', 'chat.message'), body = parseContext(full.text);
    expect(body).toMatchObject({ mode: 'full', state: { closure: LAST } });
    expect(Object.keys(body.state)).toEqual(['publications', 'closure']);
    expect(f.c.admitted).toBe(0);
    expect(await f.model('a')).toBe('allowed');
    expect(await f.model('a')).toBe(REFUSED);
  });

  it('one call left: a delta carries state.closure alone, a retry with no new data is unchanged, compaction repeats it in full', async () => {
    const f = cap(3);
    await f.dispatch('a', { role: ROLE });
    const first = await f.project('a', 'chat.message');
    expect(parseContext(first.text).state).not.toHaveProperty('closure');
    expect(await f.model('a')).toBe('allowed');
    // Two calls left: nothing changed for the projection.
    expect(await f.project('a', 'tool.execute.after', first.version)).toEqual({ version: first.version, unchanged: true });
    expect(await f.model('a')).toBe('allowed');
    const delta = await f.project('a', 'tool.execute.after', first.version), changed = parseContext(delta.text);
    expect(changed).toEqual({ mode: 'delta', version: delta.version, base_version: first.version, state: { closure: LAST } });
    // A retried request sees the same count: same version, no repeat.
    expect(await f.project('a', 'tool.execute.after', delta.version)).toEqual({ version: delta.version, unchanged: true });
    expect(parseContext((await f.project('a', 'compacting')).text)).toMatchObject({ mode: 'full', state: { closure: LAST } });
    expect(f.c.admitted).toBe(2);
    expect(await f.model('a')).toBe('allowed');
    expect(await f.model('a')).toBe(REFUSED);
  });

  it('a reminder that no longer applies (fresh execution count) cannot be expressed as a delta: full projection without it', async () => {
    const f = cap(2);
    await f.dispatch('a', { role: ROLE });
    expect(await f.model('a')).toBe('allowed');
    const shown = await f.project('a', 'chat.message');
    expect(parseContext(shown.text).state.closure).toMatchObject({ state: 'last_allowed_call' });
    [...internalsOf(f.c).executions.values()].find((e: any) => e.childID === 'a')!.modelCalls = 0; // a resumed execution starts its own count
    const next = parseContext((await f.project('a', 'tool.execute.after', shown.version)).text);
    expect(next.mode).toBe('full');
    expect(next.state).not.toHaveProperty('closure');
  });
});
