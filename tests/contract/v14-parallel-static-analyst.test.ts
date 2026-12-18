import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlDenied, ControlService, type AuditRecord, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { applyStaticAnalystOptIn } from '../../apps/launcher/src/launch.js';
import { ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';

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

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanups.splice(0).reverse()) await f(); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v14-analyst-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const messageOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
function fixture({ budget = ON as Partial<RunBudget>, ids = ['X'] as readonly string[], onAudit = undefined as ((r: AuditRecord) => void) | undefined, storage = true, runId = RUN } = {}) {
  const root = tempDir(), store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const agents = new Map<string, string>(), tasks: Array<{ callID: string; child: string }> = [];
  const prompt = vi.fn(async (_input: any): Promise<unknown> => ({ data: undefined }));
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' },
      parts: tasks.map(t => ({ type: 'tool', tool: 'task', callID: t.callID, state: { metadata: { sessionId: t.child } } })) }] }),
    children: async () => ({ data: [] }), abort: vi.fn(async () => ({ data: true })), promptAsync: prompt
  } };
  const challenges = ids.map(id => {
    const materialsDir = join(root, id, 'materials');
    mkdirSync(materialsDir, { recursive: true });
    writeFileSync(join(materialsDir, 'note.txt'), `material of ${id}\n`);
    return { id, title: null, target: null, reachability: null, materials: [{ name: 'note.txt', size: 14, sha256: 'a'.repeat(64) }], materialsDir };
  });
  const c = new ControlService({ client, runId, ...(storage ? { experienceStore: store } : {}), expiresAt: Date.now() + 3_600_000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10, ...budget }, isolationNoticeAckMs: 1000, challenges, ...(onAudit ? { onAudit } : {}) } as never);
  cleanups.push(() => c.stopAll('test'));
  c.bindRoot('root');
  let n = 0;
  const exec = (sid: string, tool: string, args: object = {}) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
  const check = (sid: string, tool: string, args: object = {}) => c.handle(sid, 'tool.before', { tool, args, callID: `b${++n}` }) as Promise<any>;
  const assign = (role: string, challenge = 'X') => exec('root', 'challenge.assign', { role, challenge });
  const task = (callID: string, args: object) => c.handle('root', 'tool.before', { tool: 'task', callID, args }) as Promise<any>;
  /** The latest execution of a child session. */
  const execution = (child: string) => c.executionSnapshot().filter(e => e.childID === child).at(-1)!;
  const dispatch = async (child: string, { role = 'domain-solver', background = true, resume = false, challenge = 'X', prompt: text = '' } = {}) => {
    const callID = `dispatch-${++n}`;
    agents.set(child, role); tasks.push({ callID, child });
    if (!resume) await assign(role, challenge);
    await task(callID, { subagent_type: role, background, ...(text ? { prompt: text } : {}), ...(resume ? { task_id: child } : {}) });
    await c.handle(child, 'chat.message', { agent: role, messageID: `u-${callID}` });
    return execution(child).ref;
  };
  const notice = (child: string, state: 'completed' | 'error', messageID = `done-${++n}`) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true,
    text: `<task id="${child}" state="${state}">\n<summary>Background task ${state === 'error' ? 'failed' : 'completed'}: [ctf:${execution(child).ref}]</summary>\n<result>synthetic</result>` }] }) as Promise<any>;
  const model = (sid: string, role = ROLE) => messageOf(c.handle(sid, 'model.call', { agent: role, messageID: `q${++n}` }));
  const write = (sid: string, path: string, content: string | Buffer) => exec(sid, 'workspace.write', { path, content: content.toString(typeof content === 'string' ? undefined : 'base64'), ...(typeof content === 'string' ? {} : { encoding: 'base64' }) });
  const publish = async (sid: string, path: string) => (await exec(sid, 'artifact.publish', { source: 'file', path })).ref as string;
  const project = (sid: string, placement: string, visibleVersion?: string) => c.handle(sid, 'context.prepare', { placement, messageID: `p${++n}`, callID: `p${n}`, ...(visibleVersion ? { visibleVersion } : {}) }) as Promise<any>;
  const ops = (op: string) => c.audit.filter(r => r.op === op);
  return { c, root, store, client, prompt, exec, check, assign, task, dispatch, execution, notice, model, write, publish, project, ops };
}
const payloadOf = (projection: { text: string }) => JSON.parse(projection.text.slice(projection.text.indexOf('{')));

describe('V14-2B static-analyst is off in four layers', () => {
  it('the product entry is disabled, names no model and allows exactly the read-only tools', () => {
    const entry = JSON.parse(readFileSync(join(REPO, 'product/opencode/opencode.json'), 'utf8')).agents[ROLE];
    expect(entry.disabled).toBe(true);
    expect(entry).not.toHaveProperty('model');
    expect(readFileSync(join(REPO, 'product/opencode/agents/static-analyst.md'), 'utf8').split('---')[1]).not.toMatch(/^model:/m);
    expect(entry.permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }, ...['doom_loop', 'read', 'skill', 'ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view',
      'ctf_workspace_diff', 'ctf_artifact_read', 'ctf_experience_search', 'ctf_experience_read'].map(action => ({ action, resource: '*', effect: 'allow' }))]);
  });

  it('the launcher lifts the marker for an exact true only and never changes its input', () => {
    const agent = { [ROLE]: { disabled: true, permissions: [{ action: '*', resource: '*', effect: 'deny' }] }, recon: { disabled: true } }, before = structuredClone(agent);
    for (const budget of [{}, { allowParallelStaticAnalysis: false }, { allowParallelStaticAnalysis: 'true' as never }]) expect(applyStaticAnalystOptIn(agent, budget)).toEqual(before);
    expect(applyStaticAnalystOptIn(agent, ON)).toEqual({ [ROLE]: { permissions: [{ action: '*', resource: '*', effect: 'deny' }] }, recon: { disabled: true } });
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
    const root = tempDir();
    const c = new ControlService({ client: { session: {} }, budget: { maxModelCalls: 1, maxObservableTokens: 1, ...ON }, disabledRoles: [ROLE], expiresAt: Date.now() + 60_000, workdir: root, skillRoot: root,
      challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: root }] } as never);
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
    expect((f.c as any).activeRoleCount(ROLE, 'X')).toBe(1);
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
    expect((f.c as any).admittedJobs).toBe(0);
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
      const c = f.c as any, binding = c.bindings.get('s');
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
    const full = await f.project('a', 'chat.message'), first = payloadOf(full);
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
    const delta = await f.project('a', 'tool.execute.after', full.version), changed = payloadOf(delta);
    clean(delta.text);
    expect(changed).toMatchObject({ mode: 'delta', base_version: full.version, state: { publications: { upserted: [{ ref: more }], removed: [] } } });
    expect(delta.text).toContain('the body is little endian');
    expect(delta.text).not.toContain(shown);

    const compacted = await f.project('a', 'compacting', delta.version);
    clean(compacted.text);
    expect(payloadOf(compacted)).toMatchObject({ mode: 'full', state: { publications: [{ ref: shown }, { ref: more }] } });
    // An unknown base is never guessed at.
    expect(payloadOf(await f.project('a', 'tool.execute.after', 'unknown')).mode).toBe('full');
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
    expect(payloadOf(await bare.project('a', 'chat.message'))).toMatchObject({ mode: 'full', state: { publications: [] } });
  });

  it('its own Skill load is recorded for no peer', async () => {
    const f = fixture();
    await f.dispatch('a', { role: ROLE });
    await f.c.handle('a', 'process.event', { part: { type: 'tool', sessionID: 'a', messageID: 'm', callID: 'k', tool: 'skill', state: { status: 'completed', input: { name: 'synthetic-skill' } } } });
    expect((f.c as any).sessionSkillLoads.get('a')?.size ?? 0).toBe(0);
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
    const live = [...(f.c as any).executions.values()].find((e: any) => e.childID === 'a');
    live.state = 'starting';
    expect(await f.model('a')).toBe('denied: static-analyst execution');
    live.state = 'running';
    (f.c as any).executions.set('twin', { ...live, ref: 'twin' });
    expect(await f.model('a')).toBe('denied: static-analyst execution');
    (f.c as any).executions.delete('twin');
    expect([f.c.admitted, f.ops('static_analyst.cap').length, f.c.bindings.get('a')!.state]).toEqual([0, 0, 'active']);
    expect(await f.model('a')).toBe('allowed');
  });
});

describe('V14-2B attribution in the progress ledger and the offline diagnostics', () => {
  it('a capped child beside a running solver is a budget end with one wake, from records the host wrote', async () => {
    const directory = tempDir(), startedAt = Date.now(), ledger = new ProgressLedger({ directory, runId: 'real', redactions: [], startedAt });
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

    const run = join(tempDir(), 'run');
    for (const sub of ['state', 'evidence']) mkdirSync(join(run, sub), { recursive: true });
    writeFileSync(join(run, 'state/run.json'), JSON.stringify({ runId: 'real', rootSessionId: 'root', status: 'completed', stopReason: 'completed', budget: {},
      timeline: [{ t: 0, event: 'start' }, { t: Date.now() - startedAt + 100, event: 'opencode_closed' }] }));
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
