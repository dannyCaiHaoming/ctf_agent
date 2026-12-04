import {describe, expect, it} from 'vitest';
import {mkdtempSync, mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {ProgressLedger, progressDigest} from '../../apps/launcher/src/progress-ledger.js';

// Role-review design (2026-12-04) batch 1: C1 review binding (challenge, reviewed_ids), C2 Critic structured view,
// C3 criticHistory + required_checks, M4 host terminal facts. Synthetic data only; mechanical identity/sequence checks.
const HEADER = '[CTF investigation context]\n';
const SECRET = 'synthetic-control-secret-0123456789';
const RUN_SECRET = 'synthetic-run-redaction-9876543210';
const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};
const ROLES: Record<string, [string, string]> = {recon: ['recon', 'X'], 'solver-a': ['domain-solver', 'X'], 'recon-y': ['recon', 'Y'], 'solver-y': ['domain-solver', 'Y']};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'role-review-')), materials = join(root, 'workspace/X/materials');
  mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite'), [SECRET]);
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3}, redactions: [RUN_SECRET],
    challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  service.bindRoot('root');
  for (const [id, [role, challenge]] of Object.entries(ROLES)) {
    service.bindings.set(id, {sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: challenge});
    (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  const criticNote = (args: Record<string, unknown>) => call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'synthetic review', ...args});
  const publishFile = async (session: string, name: string) => {
    await call(session, 'workspace.write', {path: `work/${name}.txt`, content: `synthetic observation ${name}`});
    return (await call(session, 'artifact.publish', {source: 'file', path: `work/${name}.txt`})).ref as string;
  };
  return {root, store, service, call, note, criticNote, publishFile};
}
const body = (text: string) => { expect(text.startsWith(HEADER)).toBe(true); return JSON.parse(text.slice(HEADER.length)); };
const view = async (service: ControlService, session: string) => {
  const projection = await service.handle(session, 'context.prepare', {placement: 'compacting'}) as any;
  return {projection, payload: body(projection.text)};
};
const section = (payload: any, challenge: string) => payload.workbook.challenges.find((c: any) => c.challenge === challenge);
const refutation = (text: string, refs: string[] = []) => ({slot: 'refuted', text, ...(refs.length ? {evidence_refs: refs} : {}),
  premises: refs.length ? [{statement: `tested ${text}`, status: 'tested', refs}] : [{statement: `assumed ${text}`, status: 'assumed', refs: []}]});

describe('C1: Critic review binds (challenge, reviewed_ids)', () => {
  it('two challenges, three claims: reviewing A on X clears only A; same-challenge B and other-challenge C stay; pre_critic_refs never crosses challenges', async () => {
    const {service, note, criticNote, publishFile, store} = fixture();
    await note('recon', OPEN_QUESTION);
    await note('recon-y', OPEN_QUESTION);
    const refY = await publishFile('recon-y', 'y-scan');
    const refX = await publishFile('recon', 'x-scan');
    const a = await note('solver-a', refutation('claim A on X', [refX]));
    const b = await note('solver-a', refutation('claim B on X'));
    await criticNote({challenge: 'X', reviewed_ids: [a.id]});
    const c = await note('solver-y', refutation('claim C on Y written after the X review', [refY]));
    const d = await note('solver-a', refutation('claim D on X written after the X review', [refX]));

    for (const session of ['root', 'critic']) {
      const {payload} = await view(service, session);
      expect(section(payload, 'X').unreviewed_refutations).toEqual([b.id, d.id]);
      expect(section(payload, 'Y').unreviewed_refutations).toEqual([c.id]);
      // X's own review dates D's pre-review ref; the X review never dates Y's evidence.
      expect(section(payload, 'X').slots.refuted.find((e: any) => e.id === d.id).pre_critic_refs).toBe(1);
      expect(section(payload, 'Y').slots.refuted.find((e: any) => e.id === c.id)).not.toHaveProperty('pre_critic_refs');
    }
    // The ledger digest and terminal count use the same algorithm.
    const digest = progressDigest(service.audit as never, {runId: 'A'}) as any;
    expect(digest.unreviewedRefutations.map((u: any) => u.id)).toEqual([b.id, c.id, d.id]);

    // A Y note without reviewed_ids follows the legacy sequence rule on Y only.
    await criticNote({challenge: 'Y'});
    let {payload} = await view(service, 'root');
    expect(section(payload, 'Y')).not.toHaveProperty('unreviewed_refutations');
    expect(section(payload, 'X').unreviewed_refutations).toEqual([b.id, d.id]);
    // A legacy note (no challenge, no reviewed_ids) applies to every challenge.
    await criticNote({});
    ({payload} = await view(service, 'root'));
    expect(section(payload, 'X')).not.toHaveProperty('unreviewed_refutations');
    expect((progressDigest(service.audit as never, {runId: 'A'}) as any).unreviewedRefutations).toEqual([]);
    // An explicit list after the legacy note never re-opens or clears an entry it does not list.
    const e = await note('solver-a', refutation('claim E on X'));
    await criticNote({challenge: 'X', reviewed_ids: [a.id]});
    ({payload} = await view(service, 'root'));
    expect(section(payload, 'X').unreviewed_refutations).toEqual([e.id]);
    await service.stopAll('test');
    store.close();
  });

  it('validates challenge, reviewed_ids and required_checks; a challenge outside the run is refused; lists are deduplicated and sorted', async () => {
    const {service, criticNote, store} = fixture();
    await expect(criticNote({challenge: 'Z'})).rejects.toThrow('challenge outside run');
    await expect(criticNote({challenge: '   '})).rejects.toThrow('progress challenge');
    await expect(criticNote({challenge: 'x'.repeat(129)})).rejects.toThrow('progress challenge');
    await expect(criticNote({reviewed_ids: [0]})).rejects.toThrow('progress reviewed_ids');
    await expect(criticNote({reviewed_ids: [1.5]})).rejects.toThrow('progress reviewed_ids');
    await expect(criticNote({reviewed_ids: Array.from({length: 33}, (_, i) => i + 1)})).rejects.toThrow('progress reviewed_ids');
    await expect(criticNote({required_checks: ['a', 'b', 'c', 'd']})).rejects.toThrow('progress required_checks');
    await expect(criticNote({required_checks: ['  ']})).rejects.toThrow('progress required_checks');
    await expect(criticNote({required_checks: ['x'.repeat(161)]})).rejects.toThrow('progress required_checks');
    const ok = await criticNote({challenge: ' X ', reviewed_ids: [9, 3, 9], required_checks: [' check one ']});
    expect(ok).toMatchObject({challenge: 'X', reviewed_ids: [3, 9], required_checks: ['check one']});
    // Denied notes never count as reviews.
    expect(service.audit.filter(r => r.op === 'progress.note' && r.allow)).toHaveLength(1);

    const {createCtfAgentHooks} = await import('../../apps/opencode-plugin/src/index.js');
    const hooks = createCtfAgentHooks({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['progress.note', 'progress.read']});
    expect(hooks.tool!['ctf_progress_note']!.description).toContain('reviewed_ids');
    expect(hooks.tool!['ctf_progress_note']!.description).toContain('required_checks');
    expect(Object.keys(hooks.tool!['ctf_progress_note']!.args)).toEqual(expect.arrayContaining(['challenge', 'reviewed_ids', 'required_checks']));
    expect(hooks.tool!['ctf_progress_read']!.description).toContain('criticHistory');
    expect(hooks.tool!['ctf_progress_read']!.description).toContain('stagnation');
    await service.stopAll('test');
    store.close();
  });
});

describe('C2: Critic structured view', () => {
  it('Critic full rows carry supersedes_id, tested_premises (ref_kinds, cleaned twice) and 200-char lines; the Coordinator view carries none of them', async () => {
    const {service, note, publishFile, store} = fixture();
    await note('recon', OPEN_QUESTION);
    const ref = await publishFile('recon', 'probe');
    const first = await note('recon', {slot: 'facts', text: 'header rule applies to every path'});
    const narrowed = await note('recon', {slot: 'facts', text: 'header rule applies to the documented path only', supersedes: first.id});
    const long = await note('recon', {slot: 'facts', text: `long fact `.padEnd(260, 'f')});
    const tested = await note('solver-a', {slot: 'refuted', text: 'route excluded on a tested premise', evidence_refs: [ref], premises: [
      {statement: `probe saw ${RUN_SECRET} only`, status: 'tested', refs: [ref]},
      {statement: 'store-level secret ' + SECRET, status: 'tested', refs: [ref]},
      {statement: 'an assumption left open', status: 'assumed', refs: []}]});

    const {payload: k} = await view(service, 'critic');
    const kx = section(k, 'X');
    expect(kx.slots.facts.find((e: any) => e.id === narrowed.id).supersedes_id).toBe(first.id);
    expect(kx.slots.facts.find((e: any) => e.id === long.id)).not.toHaveProperty('supersedes_id');
    const longText = kx.slots.facts.find((e: any) => e.id === long.id).text as string;
    expect(Array.from(longText).length).toBe(200);
    expect(longText.endsWith('…')).toBe(true);
    const row = kx.slots.refuted.find((e: any) => e.id === tested.id);
    expect(row.tested_premises).toHaveLength(2);
    for (const p of row.tested_premises) {
      expect(Object.keys(p).sort()).toEqual(['ref_kinds', 'statement']);
      expect(p.ref_kinds).toEqual(['file']);
      expect(Array.from(p.statement as string).length).toBeLessThanOrEqual(80);
    }
    expect(JSON.stringify(row.tested_premises)).toContain('<redacted>');
    expect(JSON.stringify(k)).not.toContain(RUN_SECRET);
    expect(JSON.stringify(k)).not.toContain(SECRET);
    expect(row.assumed_premises).toEqual(['an assumption left open']);

    const {payload: c} = await view(service, 'root');
    const cx = section(c, 'X');
    const text = JSON.stringify(c);
    for (const field of ['supersedes_id', 'tested_premises', 'assumed_premises']) expect(text).not.toContain(field);
    expect(Array.from(cx.slots.facts.find((e: any) => e.id === long.id).text as string).length).toBe(120);
    expect(cx.slots.refuted.find((e: any) => e.id === tested.id)).toMatchObject({premises_count: 3, assumed_count: 1});
    await service.stopAll('test');
    store.close();
  });

  it('truncation at the 200/120-char boundaries never splits a 4-byte character into a lone surrogate', async () => {
    const {service, note, store} = fixture();
    // Emoji at code points 118 and 197: the old code-unit slices would have cut each one in half.
    const wide = 'a'.repeat(118) + '\u{1F600}' + 'a'.repeat(78) + '\u{1F600}' + 'a'.repeat(100);
    const fact = await note('recon', {slot: 'facts', text: wide});
    const q = await note('recon', {slot: 'questions', text: 'closing question'});
    await note('recon', {slot: 'questions', text: wide, status: 'answered', supersedes: q.id});
    const lone = (s: string) => /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
    for (const [session, limit] of [['critic', 200], ['root', 120]] as const) {
      const {payload} = await view(service, session);
      const x = section(payload, 'X'), row = x.slots.facts.find((e: any) => e.id === fact.id);
      // Closed questions always use the 120-char Coordinator line.
      const texts: Array<[string, number]> = [[row.text, limit], ...(session === 'critic' ? [[x.closed_questions[0].text, 120] as [string, number]] : [])];
      for (const [t, max] of texts) {
        expect(Array.from(t).length).toBe(max);
        expect(t.endsWith('…')).toBe(true);
        expect(lone(t)).toBe(false);
      }
      expect(payload.workbook.coverage.truncated_ids).toContain(fact.id);
    }
    await service.stopAll('test');
    store.close();
  });

  it('8K worst case: dense facts/refutations with tested premises, supersedes, scopes, tests, protected entries and closures on two challenges keep both views <= 8000 chars with no capacity_shortfall', async () => {
    const {service, note, publishFile, store} = fixture();
    const refX = await publishFile('recon', 'x-static');
    const refY = await publishFile('recon-y', 'y-static');
    const dense = (ref: string) => Array.from({length: 4}, (_, i) => ({statement: `tested premise ${i} `.padEnd(80, 't'), status: 'tested', refs: [ref]}));
    for (const [recon, solver, ref] of [['recon', 'solver-a', refX], ['recon-y', 'solver-y', refY]] as const) {
      for (let i = 0; i < 8; i++) await note(recon, {slot: 'questions', text: `open question ${i} `.padEnd(300, 'q')});
      for (let i = 0; i < 8; i++) await note(solver, {slot: 'hypotheses', status: 'open', text: `open hypothesis ${i} `.padEnd(300, 'h'), scope: 's'.repeat(160), test: 't'.repeat(200), evidence_refs: [ref]});
      for (let i = 0; i < 3; i++) await note(solver, {slot: 'candidate', text: `candidate ${i}`, evidence_refs: [ref]});
      for (let i = 0; i < 24; i++) {
        const f = await note(recon, {slot: 'facts', text: `fact ${i} `.padEnd(300, 'f'), scope: 's'.repeat(160), evidence_refs: [ref]});
        await note(recon, {slot: 'facts', text: `revised fact ${i} `.padEnd(300, 'f'), scope: 's'.repeat(160), evidence_refs: [ref], supersedes: f.id});
      }
      for (let i = 0; i < 24; i++) await note(solver, {slot: 'refuted', text: `route ${i} `.padEnd(300, 'r'), scope: 's'.repeat(160), evidence_refs: [ref], premises: dense(ref)});
      for (let i = 0; i < 6; i++) await note(solver, {slot: 'hypotheses', status: 'refuted', text: `refuted hypothesis ${i} `.padEnd(300, 'x'), evidence_refs: [ref], premises: dense(ref)});
      for (let i = 0; i < 12; i++) {
        const q = await note(recon, {slot: 'questions', text: `closing question ${i}`});
        await note(recon, {slot: 'questions', text: `closure ${i} `.padEnd(300, 'c'), status: i % 2 ? 'answered' : 'dropped', supersedes: q.id});
      }
    }
    const critic = await view(service, 'critic');
    const coord = await view(service, 'root');
    const criticChars = JSON.stringify(critic.payload.workbook).length, coordChars = JSON.stringify(coord.payload.workbook).length;
    console.log(`[8K worst case] critic workbook chars=${criticChars}, coordinator workbook chars=${coordChars}`);
    expect(criticChars).toBeLessThanOrEqual(8000);
    expect(coordChars).toBeLessThanOrEqual(8000);
    for (const p of [critic, coord]) {
      expect(p.payload.workbook.coverage.max_chars).toBe(8000);
      expect(p.payload.workbook.coverage).not.toHaveProperty('capacity_shortfall');
      expect(p.payload.workbook.coverage.omitted_ids.length + p.payload.workbook.coverage.short_ids.length).toBeGreaterThan(0);
    }
    const presented = service.audit.filter(r => r.op === 'context.presented').map(r => (r.detail as any).workbook);
    expect(presented).toHaveLength(2);
    for (const w of presented) { expect(w).not.toHaveProperty('capacity_shortfall'); expect(w.chars).toBeLessThanOrEqual(8000); }
    // Protected entries of the most recent challenge survive (never omitted for space).
    const live = [critic, coord].map(p => p.payload.workbook.challenges.find((c: any) => !c.collapsed));
    for (const c of live) {
      expect(c.slots.questions).toHaveLength(8);
      expect(c.slots.hypotheses.filter((e: any) => e.status === 'open')).toHaveLength(8);
      expect(c.slots.candidate).toHaveLength(3);
    }
    await service.stopAll('test');
    store.close();
  });
});

describe('C3: progress.read criticHistory and required_checks', () => {
  it('keeps the newest 4 Critic notes per challenge with challenge, reviewed_ids and cleaned required_checks; latestCritic is unchanged', async () => {
    const {service, call, criticNote, store} = fixture();
    for (let i = 0; i < 5; i++) await criticNote({summary: `x review ${i}`, challenge: 'X', reviewed_ids: [i + 1], nextAction: `next ${i}`});
    // Y's reviews never push X's out of the history.
    for (let i = 0; i < 5; i++) await criticNote({summary: `y review ${i}`, challenge: 'Y'});
    await criticNote({summary: 'with checks', challenge: 'X', required_checks: [`re-read the filter ${RUN_SECRET}`, 'probe flag{synthetic_rc} boundary', 'compare scopes']});
    await call('root', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'coordinator decision', challenge: 'X', required_checks: ['adopted check']});
    const digest = await call('critic', 'progress.read', {});
    expect(digest.criticHistory).toHaveLength(8);
    expect(digest.criticHistory.map((h: any) => h.summary)).toEqual(['x review 2', 'x review 3', 'x review 4', 'y review 1', 'y review 2', 'y review 3', 'y review 4', 'with checks']);
    const seqs = digest.criticHistory.map((h: any) => h.seq);
    expect(seqs).toEqual([...seqs].sort((a: number, b: number) => a - b));
    expect(digest.criticHistory.filter((h: any) => h.challenge === 'X').map((h: any) => h.summary)).toEqual(['x review 2', 'x review 3', 'x review 4', 'with checks']);
    expect(digest.criticHistory[0]).toMatchObject({challenge: 'X', stage: 'recovery', route: 'redirect', reviewed_ids: [3], nextAction: 'next 2'});
    expect(Object.keys(digest.criticHistory[0]).sort()).toEqual(['at', 'challenge', 'nextAction', 'reviewed_ids', 'route', 'seq', 'stage', 'summary']);
    const checks = digest.criticHistory[7].required_checks as string[];
    expect(checks).toHaveLength(3);
    expect(checks.join(' ')).not.toContain(RUN_SECRET);
    expect(checks.join(' ')).not.toContain('flag{synthetic_rc}');
    expect(digest.latestCritic.facts.summary).toBe('with checks');
    expect(digest.latestDecision.facts.summary).toBe('coordinator decision');
    // The raw audit holds the cleaned checks too.
    const raw = JSON.stringify(service.audit.filter(r => r.op === 'progress.note'));
    expect(raw).not.toContain(RUN_SECRET);
    await service.stopAll('test');
    store.close();
  });
});

describe('M4: host terminal facts in progress.md', () => {
  it('lists open ids, historical hypotheses test writes next to the current count, and renders challenge/reviewed_ids/required_checks', async () => {
    const {root, service, note, criticNote, call, store} = fixture();
    const q = await note('recon', OPEN_QUESTION);
    const closed = await note('recon', {slot: 'questions', text: 'closed question'});
    await note('recon', {slot: 'questions', text: 'answered', status: 'answered', supersedes: closed.id});
    const h1 = await note('solver-a', {slot: 'hypotheses', status: 'open', text: 'tested hypothesis', test: 'if true see A; else B'});
    // Superseded hypothesis: its test write still counts historically; the replacement has no test.
    await note('solver-a', {slot: 'hypotheses', status: 'open', text: 'replacement without test', supersedes: h1.id});
    const h3 = await note('solver-a', {slot: 'hypotheses', status: 'open', text: 'second tested', test: 'if true see C; else D'});
    const cand = await note('solver-a', {slot: 'candidate', text: 'candidate'});
    const refuted = await note('solver-a', refutation('excluded route'));
    await criticNote({challenge: 'X', reviewed_ids: [refuted.id], required_checks: ['re-check the scope', `confirm ${RUN_SECRET}`]});
    await call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'stop', challenge: 'X'});

    const dir = mkdtempSync(join(root, 'run-'));
    const ledger = new ProgressLedger({directory: dir, runId: 'A', redactions: [RUN_SECRET]});
    await ledger.initialize();
    for (const record of service.audit) ledger.append(record);
    const last = service.audit.at(-1)!;
    ledger.append({...last, seq: last.seq + 1, op: 'stop_marked', allow: true, detail: {reason: 'completed'}} as never);
    await ledger.finalize({status: 'completed', model: 'fake/model', budget: {maxModelCalls: 10, maxObservableTokens: 1000},
      usage: {availability: 'reported', observableTokens: 1, lowerBound: false}, trustedResults: {publications: 0, verifications: 0, completions: 0}});
    const report = readFileSync(join(dir, 'progress.md'), 'utf8');
    const exits = report.split('\n').find(line => line.startsWith('- 工作簿出口'))!;
    const replacement = store.allRecords('A', 'X').find(r => r.note_json?.supersedes === h1.id)!;
    expect(exits).toContain(`open_ids questions=[${q.id}]／hypotheses=[${[Number(replacement.id), h3.id].sort((a, b) => a - b).join(',')}]／candidate=[${cand.id}]`);
    expect(exits).toContain('hypotheses_test_writes=2（現行 has_test=1）');
    expect(exits).toContain('unreviewed_refutations=0');
    const criticSection = report.slice(report.indexOf('## Recovery Critic 判斷'), report.indexOf('## Coordinator 決策'));
    expect(criticSection).toContain('challenge=`X`');
    expect(criticSection).toContain(`reviewed_ids=[${refuted.id}]`);
    expect(criticSection).toContain('必查項：(1) re-check the scope');
    expect(report).not.toContain(RUN_SECRET);
    const decisionSection = report.slice(report.indexOf('## Coordinator 決策'), report.indexOf('## 能力缺口候選'));
    expect(decisionSection).toContain('challenge=`X`');
    await service.stopAll('test');
    store.close();
  });
});

describe('P0-A: engineer dispatch requires an active proposed candidate', () => {
  const assign = (service: ControlService, role: string, challenge = 'X') =>
    service.handle('root', 'tool.execute', {tool: 'challenge.assign', callID: `assign-${role}-${Math.random()}`, messageID: 'm-assign', args: {role, challenge}}) as Promise<any>;
  const REASON = 'engineer requires an active proposed candidate in the challenge workbook; use recon or domain-solver for investigation';

  it('denies engineer without a candidate, allows it after a proposed candidate, denies again once withdrawn; recon and domain-solver unaffected', async () => {
    const {service, note, store} = fixture();
    await expect(assign(service, 'engineer')).rejects.toThrow(REASON);
    await expect(assign(service, 'recon')).resolves.toBeDefined();
    // Single-active-solver guard blocks a second domain-solver on X while ex-solver-a is still running; settle it first to test engineer guard independence.
    (service as any).executions.get('ex-solver-a').state = 'completed';
    await expect(assign(service, 'domain-solver')).resolves.toBeDefined();
    // A candidate on another challenge never unlocks X.
    await note('solver-y', {slot: 'candidate', text: 'candidate on Y'});
    await expect(assign(service, 'engineer')).rejects.toThrow(REASON);

    const cand = await note('solver-a', {slot: 'candidate', text: 'synthetic candidate'});
    await expect(assign(service, 'engineer')).resolves.toBeDefined();
    (service as any).declarations.get('root')?.delete('engineer');

    await note('solver-a', {slot: 'candidate', text: 'synthetic candidate', status: 'withdrawn', supersedes: cand.id});
    await expect(assign(service, 'engineer')).rejects.toThrow(REASON);
    await service.stopAll('test');
    store.close();
  });

  it('the guard also applies on the ctf_challenge_assign tool.before path', async () => {
    const {service, store} = fixture();
    await expect(service.handle('root', 'tool.before', {tool: 'ctf_challenge_assign', callID: 'b1', args: {role: 'engineer', challenge: 'X'}})).rejects.toThrow(REASON);
    await service.stopAll('test');
    store.close();
  });
});
