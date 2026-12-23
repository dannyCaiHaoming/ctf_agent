import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_FACTS_MAX_BYTES, compactChannels, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { KNOWLEDGE_FUNNEL_SCHEMA } from '../../apps/launcher/src/knowledge-funnel.js';
import { progressDigest } from '../../apps/launcher/src/progress-ledger.js';
import { RecordingCallbackBackend } from './helpers/http-and-callback-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { bindWorking, createStubService, createToolCaller, storeIn } from './helpers/bound-service.js';
import { internalsOf, replaceInternal, spyOnInternal } from './helpers/control-service-internals.js';

// V18 WP-P2/P4/P5b context and output bounds: the Coordinator/Critic `host_facts` block (1,024 B, deterministic trimming, delta/full),
// the host challenge phase, Coordinator stop facts on progress.note, the R2-MF-03 review coverage matrix and the knowledge.funnel aggregate.
// Synthetic data only; no model, no container, no network, no challenge material.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });
const HEADER = '[CTF investigation context]\n';
const SECRET = 'synthetic-secret-value';
const loneSurrogate = (s: string) => /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

function fixture(opts: { ids?: string[]; budget?: Partial<RunBudget>; skills?: boolean; deployment?: unknown; callbackBackend?: unknown } = {}) {
  const ids = opts.ids ?? ['X', 'Y'], root = temp.tempDir('v18-bounds-');
  const store = storeIn(temp, root);
  const skillRoot = join(root, 'skills');
  if (opts.skills) {
    mkdirSync(join(skillRoot, 'demo-skill', 'references'), { recursive: true });
    writeFileSync(join(skillRoot, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: synthetic skill\n---\n\n# Demo\n');
    writeFileSync(join(skillRoot, 'demo-skill', 'references', 'alpha.md'), '# Alpha\n\nsynthetic reference\n');
  }
  const service = createStubService(root, { experienceStore: store, skillRoot, redactions: [SECRET],
    context: { workbook: true }, expiresAt: Date.now() + 60 * 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, ...opts.budget } as RunBudget,
    ...(opts.deployment !== undefined ? { deployment: opts.deployment as never } : {}),
    ...(opts.callbackBackend ? { callbackBackend: opts.callbackBackend as never } : {}),
    challenges: ids.map(id => { const materialsDir = join(root, 'm', String(ids.indexOf(id)), 'materials'); mkdirSync(materialsDir, { recursive: true }); return { id, title: null, target: null, reachability: null, materials: [], materialsDir }; }) });
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  const bind = (sessionID: string, role: string, challengeId?: string) => bindWorking(service, sessionID, role, challengeId, Date.now() + 600_000);
  bind('critic', 'recovery-critic');
  ids.forEach((id, i) => bind(`solver-${i}`, 'domain-solver', id));
  const { call, next } = createToolCaller(service);
  const note = (i: number, args: Record<string, unknown>) => call(`solver-${i}`, 'recon.note', args);
  const critic = (args: Record<string, unknown> = {}) => call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: ids[0], ...args });
  const coordinator = (args: Record<string, unknown> = {}) => call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', ...args });
  const prepare = async (session: string, visible?: string, placement?: string) => {
    const res = await service.handle(session, 'context.prepare', placement === 'compacting' ? { placement }
      : visible ? { placement: 'tool.execute.after', callID: `p${next()}`, visibleVersion: visible } : { placement: 'chat.message', messageID: `p${next()}` }) as any;
    return { res, body: res.text === undefined ? undefined : JSON.parse((res.text as string).slice(HEADER.length)) };
  };
  const closure = (challengeId: string, trigger = 'stagnation') => internalsOf(service).record('solver-0', 'solver.closure', true, undefined, { challengeId, execution: 'synthetic', trigger });
  return { service, store, ids, call, note, critic, coordinator, prepare, closure, audit: (op: string) => service.audit.filter(a => a.op === op) };
}
const ASSUMED = [{ statement: 'synthetic assumption', status: 'assumed', refs: [] }];

// ---------------------------------------------------------------- host_facts

describe('V18 host_facts in the Coordinator and Recovery Critic context', () => {
  it('a full projection appends host_facts after the existing keys: phase, stop readiness and compact channels per challenge, no remaining time', async () => {
    const f = fixture();
    await f.note(0, { slot: 'facts', text: 'synthetic fact' });
    for (const session of ['critic', 'root']) {
      const { body } = await f.prepare(session);
      expect(Object.keys(body).at(-1)).toBe('host_facts');
      expect(body.host_facts).toEqual({ challenges: [
        { challenge: 'X', phase: 'explore', stop_readiness: { status: 'blocked', blockers: { no_critic_review: 1 } }, channels: { http: 'not_applicable', jobs: 'unavailable', callback: 'unconfigured', any_active: true } },
        { challenge: 'Y', phase: 'explore', stop_readiness: { status: 'blocked', blockers: { no_critic_review: 1 } }, channels: { http: 'not_applicable', jobs: 'unavailable', callback: 'unconfigured', any_active: true } }] });
      expect(bytes(body.host_facts)).toBeLessThanOrEqual(HOST_FACTS_MAX_BYTES);
      expect(JSON.stringify(body.host_facts)).not.toMatch(/remaining|expires|workDir|token|url/i);
      // B1 compatibility: the challenge header keeps its own compact channels.
      expect(body.workbook.challenges[0].channels).toEqual(body.host_facts.challenges[0].channels);
    }
    // context.presented is written on delivery; the prepared detail already carries the bounded count and size.
    const prepared = [...internalsOf(f.service).context.state.contextPrepared.get('critic')!.values()].at(-1);
    expect(prepared!.host_facts).toEqual({ challenges: 2, bytes: expect.any(Number) });
  });

  it('a host-facts-only change is a delta with host_facts alone; unchanged afterwards; a vanished block falls back to full', async () => {
    const f = fixture();
    await f.note(0, { slot: 'facts', text: 'synthetic fact' });
    const base = await f.prepare('critic');
    f.closure('X'); // phase explore -> integrate; nothing in the workbook view changes
    const delta = await f.prepare('critic', base.res.version);
    expect(delta.body).toEqual({ mode: 'delta', version: delta.res.version, base_version: base.res.version, host_facts: expect.objectContaining({ challenges: expect.any(Array) }) });
    expect(delta.body.host_facts.challenges.map((c: any) => c.phase)).toEqual(['integrate', 'explore']);
    expect((await f.prepare('critic', delta.res.version)).res).toEqual({ version: delta.res.version, unchanged: true });
    // A time-reserve closure is not progress: it never moves the phase.
    f.closure('Y', 'time_reserve');
    expect((await f.prepare('critic', delta.res.version)).res).toEqual({ version: delta.res.version, unchanged: true });
    spyOnInternal(f.service, 'hostFacts').mockReturnValue(undefined);
    const gone = await f.prepare('critic', delta.res.version);
    expect(gone.body.mode).toBe('full');
    expect(gone.body.workbook).toBeDefined();
    expect(gone.body).not.toHaveProperty('host_facts');
  });

  it('multi-byte stress: deterministic trimming keeps the whole block within 1,024 UTF-8 bytes and counts every omission', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `題目-${i}-${'測'.repeat(30)}😀`);
    const f = fixture({ ids });
    const first = (await f.prepare('critic')).body.host_facts, again = (await f.prepare('critic', undefined, 'compacting')).body.host_facts;
    expect(again).toEqual(first);
    expect(bytes(first)).toBeLessThanOrEqual(HOST_FACTS_MAX_BYTES);
    expect(loneSurrogate(JSON.stringify(first))).toBe(false);
    expect(first.omitted.challenges).toBeGreaterThan(0);
    expect(first.omitted.channels).toBe(ids.length);
    const kept = first.challenges.map((c: any) => c.challenge);
    // Whole challenges are dropped from the end: the kept ones are the run-order prefix, and every kept one lost channels first.
    expect(kept).toEqual(ids.slice(0, kept.length));
    expect(kept.length + first.omitted.challenges).toBe(ids.length);
    for (const c of first.challenges) expect(c).not.toHaveProperty('channels');
  });

  it('trimming order: channels from the last challenge first, blocker counts only once no challenge keeps channels', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `c${i}-${'x'.repeat(40)}`);
    const f = fixture({ ids });
    const hf = (await f.prepare('critic')).body.host_facts;
    expect(bytes(hf)).toBeLessThanOrEqual(HOST_FACTS_MAX_BYTES);
    expect(hf.omitted.channels).toBeGreaterThan(0);
    const withChannels = hf.challenges.map((c: any) => 'channels' in c);
    // A prefix keeps channels, the tail lost them.
    expect(withChannels).toEqual([...withChannels].sort((a: boolean, b: boolean) => Number(b) - Number(a)));
    const lostBlockers = hf.challenges.some((c: any) => !('blockers' in c.stop_readiness));
    if (lostBlockers) expect(withChannels.every((v: boolean) => !v)).toBe(true);
    expect(hf.challenges.every((c: any) => typeof c.phase === 'string' && typeof c.stop_readiness.status === 'string')).toBe(true);
  });

  it('only the projected (active) challenges appear, and no block at all without one', async () => {
    const f = fixture({ ids: ['X', 'Y', 'Z'] });
    internalsOf(f.service).executions.delete('ex-solver-2'); // Z: no execution, no workbook entry
    expect((await f.prepare('critic')).body.host_facts.challenges.map((c: any) => c.challenge)).toEqual(['X', 'Y']);
    for (const key of ['ex-solver-0', 'ex-solver-1']) internalsOf(f.service).executions.delete(key);
    const empty = await f.prepare('critic');
    expect(empty.body).not.toHaveProperty('host_facts');
  });
});

// ---------------------------------------------------------------- phase

describe('V18 challenge phase', () => {
  it('explore -> integrate (3 facts) -> verify_ready (proposed candidate); shown in progress.read, Solver state and host_facts', async () => {
    const f = fixture();
    expect(f.service.challengePhase('X')).toBe('explore');
    for (let i = 0; i < 2; i++) await f.note(0, { slot: 'facts', text: `fact ${i}` });
    expect(f.service.challengePhase('X')).toBe('explore');
    await f.note(0, { slot: 'facts', text: 'fact 2' });
    expect(f.service.challengePhase('X')).toBe('integrate');
    const solver = await f.prepare('solver-0');
    expect(solver.body.state.phase).toBe('integrate');
    await f.note(0, { slot: 'candidate', text: 'synthetic candidate' });
    expect(f.service.challengePhase('X')).toBe('verify_ready');
    const delta = await f.prepare('solver-0', solver.res.version);
    expect(delta.body.state.phase).toBe('verify_ready');
    const read = await f.call('root', 'progress.read', {});
    expect(read.phase).toEqual({ X: 'verify_ready', Y: 'explore' });
    // The Critic and the Recon-less roles never get a Solver phase key; the static view is untouched elsewhere.
    expect((await f.prepare('critic')).body.host_facts.challenges[0].phase).toBe('verify_ready');
  });

  it('a supported hypothesis or half of the exploration job allowance also means integrate', async () => {
    const f = fixture({ budget: { maxToolJobs: 6, verificationJobReserve: 2 } });
    await f.note(1, { slot: 'hypotheses', status: 'supported', text: 'synthetic supported hypothesis' });
    expect(f.service.challengePhase('Y')).toBe('integrate');
    expect(f.service.challengePhase('X')).toBe('explore');
    replaceInternal(f.service, 'admittedJobs', 1);
    expect(f.service.challengePhase('X')).toBe('explore');
    replaceInternal(f.service, 'admittedJobs', 2); // 2 of the 4 exploration jobs
    expect(f.service.challengePhase('X')).toBe('integrate');
  });
});

// ---------------------------------------------------------------- progress.note stop facts and review mode

describe('V18 progress.note stop_reason_code, unverified_risks and review_mode', () => {
  it('a Coordinator stop_and_report may state a closed stop reason and cleaned risks; solved is a claim, never a success state', async () => {
    const f = fixture();
    const reply = await f.coordinator({ stop_reason_code: 'solved', unverified_risks: [`token ${SECRET}`, 'flag{synthetic} seen', 'Authorization: Bearer abc.def'], skip_review_reason: 'synthetic' });
    expect(reply.stop_reason_code).toBe('solved');
    expect(reply.unverified_risks).toHaveLength(3);
    const detail = f.audit('progress.note').at(-1)!.detail as any;
    expect(JSON.stringify(detail.unverified_risks)).not.toMatch(new RegExp(`${SECRET}|flag\\{synthetic\\}|abc\\.def`));
    expect(f.service.completionSnapshot()).toEqual([]);
    expect(f.service.stopReadiness('X').exempt).toBeUndefined();
    const digest = progressDigest(f.service.audit, { runId: 'A', redactions: [SECRET] }) as any;
    expect(digest.latestDecision.facts).toMatchObject({ stop_reason_code: 'solved', unverified_risks: expect.any(Array) });
    // The Critic may record risks too.
    expect((await f.critic({ unverified_risks: ['synthetic risk'] })).unverified_risks).toEqual(['synthetic risk']);
  });

  it.each([
    ['critic stop_reason_code', 'critic', { route: 'stop_and_report', stop_reason_code: 'other' }, 'only accepted from the Coordinator'],
    ['coordinator review_mode', 'root', { review_mode: 'triage' }, 'only accepted from the Recovery Critic'],
    ['code without stop_and_report', 'root', { route: 'continue', stop_reason_code: 'other' }, 'only accepted with route stop_and_report'],
    ['code outside the closed set', 'root', { stop_reason_code: 'gave_up' }, 'stop_reason_code must be one of'],
    ['four risks', 'root', { unverified_risks: ['a', 'b', 'c', 'd'] }, 'at most 3'],
    ['a long risk', 'root', { unverified_risks: ['r'.repeat(121)] }, 'at most 120 characters'],
    ['an empty risk', 'root', { unverified_risks: ['  '] }, 'non-empty'],
    ['unknown review mode', 'critic', { review_mode: 'full' }, 'review_mode must be one of'],
  ])('refuses %s', async (_name, who, extra, message) => {
    const f = fixture();
    const before = f.audit('progress.note').length;
    await expect(who === 'critic' ? f.critic(extra) : f.coordinator(extra)).rejects.toThrow(message);
    expect(f.audit('progress.note').filter(a => a.allow)).toHaveLength(before);
  });

  it('a stop review without reviewed_ids is accepted with a warning; with ids it is not', async () => {
    const f = fixture();
    expect((await f.critic({ review_mode: 'stop_review' })).warnings).toEqual([expect.stringContaining('stop_review without reviewed_ids clears nothing')]);
    expect(await f.critic({ review_mode: 'stop_review', reviewed_ids: [] })).not.toHaveProperty('warnings');
    expect(await f.critic({ review_mode: 'triage' })).not.toHaveProperty('warnings');
  });

  it('records progress.note before the returned tool.execute, with matching warnings and no source in the audit detail', async () => {
    const f = fixture();
    const start = f.service.audit.length;
    const reply = await f.critic({ review_mode: 'stop_review' });
    const added = f.service.audit.slice(start);
    const notes = added.filter(a => a.op === 'progress.note' && a.allow);
    const executed = added.filter(a => a.op === 'tool.execute' && a.allow);
    expect(notes).toHaveLength(1);
    expect(executed).toHaveLength(1);
    expect(notes[0]!.seq).toBeLessThan(executed[0]!.seq);
    expect(added.filter(a => a.allow).map(a => a.op)).toEqual(['progress.note', 'tool.execute']);
    expect(notes[0]!.sessionID).toBe('critic');
    expect(executed[0]!.sessionID).toBe('critic');
    expect(reply.source).toBe('recovery-critic');
    expect(reply.warnings.length).toBeGreaterThan(0);
    const detail = notes[0]!.detail as Record<string, unknown>;
    expect(detail.warnings).toEqual(reply.warnings);
    expect(detail).not.toHaveProperty('source');
    expect(executed[0]!.detail).toMatchObject({ tool: 'progress.note', result: 'returned' });
  });

  it('refuses an empty progress summary without a progress.note audit record and classifies the denial as other', async () => {
    const f = fixture();
    const start = f.service.audit.length;
    await expect(f.coordinator({ summary: '' })).rejects.toThrow('denied: progress summary');
    const added = f.service.audit.slice(start);
    expect(added.filter(a => a.op === 'progress.note')).toHaveLength(0);
    const denied = added.filter(a => a.op === 'tool.execute' && !a.allow);
    expect(denied).toHaveLength(1);
    expect(denied[0]!.reason).toBe('denied: progress summary');
    expect(denied[0]!.detail).toMatchObject({ tool: 'progress.note', denialCategory: 'other' });
  });
});

// ---------------------------------------------------------------- R2-MF-03 coverage matrix

describe('V18 review coverage matrix (legacy / triage / stop_review x reviewed_ids absent / [] / listed)', () => {
  const matrix: Array<[string, Record<string, unknown>, boolean]> = [
    ['legacy, ids absent', {}, true], ['legacy, ids []', { reviewed_ids: [] }, false], ['legacy, ids listed', { reviewed_ids: ['ID'] }, true],
    ['triage, ids absent', { review_mode: 'triage' }, false], ['triage, ids []', { review_mode: 'triage', reviewed_ids: [] }, false], ['triage, ids listed', { review_mode: 'triage', reviewed_ids: ['ID'] }, true],
    ['stop_review, ids absent', { review_mode: 'stop_review' }, false], ['stop_review, ids []', { review_mode: 'stop_review', reviewed_ids: [] }, false], ['stop_review, ids listed', { review_mode: 'stop_review', reviewed_ids: ['ID'] }, true]];
  const resolve = (args: Record<string, unknown>, id: number) => Array.isArray(args.reviewed_ids) ? { ...args, reviewed_ids: args.reviewed_ids.map(v => v === 'ID' ? id : v) } : args;

  it.each(matrix)('refutation then Critic note — %s', async (_name, args, covers) => {
    const f = fixture();
    await f.note(0, { slot: 'questions', text: 'synthetic open question' });
    const refuted = await f.note(0, { slot: 'refuted', text: 'synthetic refuted route', scope: 'synthetic scope', premises: ASSUMED });
    await f.critic(resolve(args, refuted.id));
    expect(f.service.stopReadiness('X').blockers.unreviewed_refutations).toBe(covers ? 0 : 1);
    expect(f.service.stopReadiness('X').blockers.no_critic_review).toBe(0);
  });

  it.each(matrix)('post-Critic entry then a later Critic note — %s', async (_name, args, covers) => {
    const f = fixture();
    await f.critic({ reviewed_ids: [] });
    const fact = await f.note(0, { slot: 'facts', text: 'synthetic post-critic fact' });
    expect(f.service.stopReadiness('X').ids.post_critic_entries).toEqual([fact.id]);
    await f.critic(resolve(args, fact.id));
    expect(f.service.stopReadiness('X').blockers.post_critic_entries).toBe(covers ? 0 : 1);
  });

  it('each entry keeps its own seq: a later note covering another id never hides it, and the Coordinator warning uses the same rule', async () => {
    const f = fixture();
    await f.critic({ review_mode: 'triage', reviewed_ids: [] });
    const a = await f.note(0, { slot: 'facts', text: 'fact a' });
    const b = await f.note(0, { slot: 'facts', text: 'fact b' });
    await f.critic({ review_mode: 'stop_review', reviewed_ids: [b.id] });
    expect(f.service.stopReadiness('X').ids.post_critic_entries).toEqual([a.id]);
    const warnings = (await f.coordinator({ challenge: 'X' })).warnings as string[];
    expect(warnings.find(w => w.includes('after the latest Critic review'))).toContain(`[${a.id}]`);
    await f.critic({ review_mode: 'stop_review', reviewed_ids: [a.id] });
    expect(f.service.stopReadiness('X').blockers.post_critic_entries).toBe(0);
  });

  it('a question closed after the Critic is pending until listed; reopening it through supersedes keeps no old blocker', async () => {
    const f = fixture();
    const q = await f.call('root', 'recon.note', { challenge: 'X', slot: 'questions', text: 'synthetic question' });
    await f.critic({ reviewed_ids: [] });
    const closed = await f.call('root', 'recon.note', { challenge: 'X', slot: 'questions', status: 'answered', text: 'synthetic answer', supersedes: q.id });
    expect(f.service.stopReadiness('X').ids.post_critic_closed_questions).toEqual([closed.id]);
    const reopened = await f.call('root', 'recon.note', { challenge: 'X', slot: 'questions', status: 'open', text: 'synthetic reopened', supersedes: closed.id });
    const r = f.service.stopReadiness('X');
    expect(r.blockers.post_critic_closed_questions).toBe(0);
    expect(r.ids.open_questions).toEqual([reopened.id]);
  });

  it('overflow: full counts and at most 16 visible ids (8 closed questions)', async () => {
    const f = fixture();
    await f.critic({ reviewed_ids: [] });
    for (let i = 0; i < 20; i++) await f.note(0, { slot: 'facts', text: `fact ${i}` });
    const r = f.service.stopReadiness('X');
    expect(r.blockers.post_critic_entries).toBe(20);
    expect(Object.values(r.ids).flat().length).toBeLessThanOrEqual(16);
    expect(r.overflow).toBe(true);
  });
});

// ---------------------------------------------------------------- knowledge.funnel

describe('V18 knowledge.funnel aggregate', () => {
  it('is written once as the fixed knowledge-funnel/v1 aggregate and projects into the ledger as counts only', async () => {
    const f = fixture({ skills: true });
    internalsOf(f.service).record('solver-0', 'context.presented', true, undefined, { challenge: 'X', skill_references: { files: ['demo-skill/alpha.md', 'other/unknown.md'] } });
    internalsOf(f.service).record('solver-0', 'knowledge.signal', true, undefined, { tool: 'read', path: 'demo-skill/references/alpha.md' });
    expect(await f.service.recordKnowledgeFunnel()).toBe(true);
    expect(await f.service.recordKnowledgeFunnel()).toBe(false);
    const events = f.audit('knowledge.funnel');
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toMatchObject({ schema: KNOWLEDGE_FUNNEL_SCHEMA, installedRefs: 1, delivered: 1, read: 1, suggested: 0, rates: { delivery: null, read: null } });
    const projected = progressDigest(f.service.audit, { runId: 'A' }) as any;
    const event = projected.recent.find((e: any) => e.op === 'knowledge.funnel');
    expect(event.facts).toEqual({ schema: KNOWLEDGE_FUNNEL_SCHEMA, installedRefs: 1, suggested: 0, delivered: 1, read: 1, suggestedDelivered: 0, suggestedRead: 0,
      rates: { delivery: null, read: null }, postDeliveryEvents: { newToolFamilies: 0, workbookEntries: 0, hypothesesWithTest: 0 }, appliedProxyObserved: false });
    expect(JSON.stringify(event)).not.toContain('alpha');
  });

  it('an unreadable installed-skill list writes nothing and never throws (the replay reports unavailable)', async () => {
    const f = fixture();
    vi.spyOn(internalsOf(f.service).knowledge, 'getInstalledSkills').mockRejectedValue(new Error('synthetic unreadable'));
    await expect(f.service.recordKnowledgeFunnel()).resolves.toBe(false);
    expect(f.audit('knowledge.funnel')).toEqual([]);
  });
});

// ---------------------------------------------------------------- V19 Batch 4b (A4)

it('compact channels report callback as its own status, or available/exhausted from all four remaining counts', () => {
  const room = { challengeActiveRemaining: 1, challengeTotalRemaining: 1, runActiveRemaining: 1, runTotalRemaining: 1 };
  const callbackOf = (callback: Record<string, unknown>) => compactChannels({ http: { applicable: false }, jobs: {}, callback } as never).callback;
  expect(callbackOf({ status: 'unconfigured', ...room })).toBe('unconfigured');
  expect(callbackOf({ status: 'available', ...room })).toBe('available');
  for (const key of Object.keys(room)) {
    expect(callbackOf({ status: 'available', ...room, [key]: 0 }), key).toBe('exhausted');
    expect(callbackOf({ status: 'available', ...room, [key]: undefined }), key).toBe('exhausted');
  }
});

it('compact channels report an applicable HTTP target without remaining hops as exhausted', () => {
  const httpOf = (remainingHops: number) => compactChannels({ http: { applicable: true, targetUnreachable: false, remainingHops }, jobs: {}, callback: {} } as never).http;
  expect([httpOf(1), httpOf(0)]).toEqual(['available', 'exhausted']);
});

describe('V19 Batch 4b T4b-05 callback capabilities keep host_facts bounded and compact channels concise', () => {
  const deployment = { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'unknown' } };
  const COMPACT_KEYS = ['any_active', 'callback', 'http', 'jobs'];

  it.each([2, 4, 12])('keeps host_facts <= 1,024 B for %i multi-byte challenges with full local-listener opt-ins', async count => {
    const ids = Array.from({ length: count }, (_, i) => `題目-${i}-${'測'.repeat(20)}😀`);
    const f = fixture({ ids, budget: { allowCallbackRespond: true, allowCallbackHttpStatic: true }, deployment,
      callbackBackend: new RecordingCallbackBackend() });
    const { body } = await f.prepare('critic');
    expect(bytes(body.host_facts)).toBeLessThanOrEqual(HOST_FACTS_MAX_BYTES);
    expect(JSON.stringify(body.host_facts)).not.toMatch(/tcpModes|httpModes|callback_capabilities|framingModes|default_empty_200|remote_passive/);
    for (const challenge of body.host_facts.challenges) {
      if (!challenge.channels) continue;
      expect(Object.keys(challenge.channels).sort()).toEqual(COMPACT_KEYS);
      expect(['available', 'exhausted']).toContain(challenge.channels.callback);
    }
    // The full channel snapshot still carries mode arrays, while compactChannels and the workbook channels header stay concise.
    const channel = f.service.channelCapabilities(undefined, ids[0]).challenge!;
    expect(channel.callback).toMatchObject({ status: 'available',
      tcpModes: ['receive_only', 'static_prefilled_sequence'],
      httpModes: ['default_empty_200', 'static_single_response', 'static_exact_routes'] });
    const compact = compactChannels(channel);
    expect(Object.keys(compact).sort()).toEqual(COMPACT_KEYS);
    expect(compact).not.toHaveProperty('tcpModes');
    expect(compact).not.toHaveProperty('httpModes');
    expect(compact.callback).toBe('available');
    expect(f.service.callbackSnapshot().capabilities).toMatchObject({ backend: 'local-listener' });
    const workbookChallenge = body.workbook?.challenges?.[0];
    if (workbookChallenge?.channels) {
      expect(Object.keys(workbookChallenge.channels).sort()).toEqual(COMPACT_KEYS);
      expect(workbookChallenge.channels).not.toHaveProperty('tcpModes');
      expect(workbookChallenge.channels).not.toHaveProperty('httpModes');
      expect(workbookChallenge.channels.callback).toBe('available');
    }
    if (count === 2) {
      // The coordinator/Critic header uses the same compactChannels shape as host_facts.
      expect(body.workbook.challenges[0].channels).toEqual(body.host_facts.challenges[0].channels);
    }
  });
});
