import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { collectLayer } from '../../apps/launcher/src/launch.js';
import {
  COMPACT_HEAD_CHARS, formatCompactMethodIndexLine, formatMethodIndex, formatMethodIndexLine, KNOWN_SKILL_CATEGORIES, loadInstalledSkills,
  METHOD_INDEX_MAX_BYTES, SKILL_REFERENCES_MAX_BYTES, skillCategory, type InstalledSkill
} from '../../apps/launcher/src/method-index.js';
import { createCtfAgentHooks, managedToolId } from '../../apps/opencode-plugin/src/index.js';

// r36 A1/A2/A3: unnamed reference delivery without blind fill, settled http/job refs as workbook evidence, bounded two-layer method_index.
// Synthetic skills, synthetic outputs and offline services only; no target service, no model.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HEADER = '[CTF investigation context]\n';
const EVIDENCE_REFUSAL = 'evidence_refs must be complete refs returned by a publish call, settled http/job resource of this challenge, or episode:id@version / lesson:id@version; shortened or copied-looking refs are not accepted';
const LAUNDERING = 'tested premises cite only file-sourced artifacts; publish execution output directly via artifact.publish(source="job"|"http") rather than copying output into work/';

const tempDirs: string[] = [];
const stores: ExperienceStore[] = [];
const services: ControlService[] = [];
afterEach(async () => {
  while (services.length) await services.pop()!.stopAll('test');
  while (stores.length) stores.pop()!.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'r36-'));
  tempDirs.push(root);
  const skillRoot = join(root, 'opencode', 'config', 'opencode', 'skills');
  mkdirSync(skillRoot, { recursive: true });
  const materials = (id: string) => { const d = join(root, 'workspace', id, 'materials'); mkdirSync(d, { recursive: true }); return d; };
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  stores.push(store);
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }),
    messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true })
  } };
  const service = new ControlService({
    client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot,
    expiresAt: Date.now() + 30 * 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3 },
    challenges: ['X', 'Y'].map(id => ({ id, title: null, target: null, reachability: null, materials: [], materialsDir: materials(id) }))
  });
  services.push(service);
  service.bindRoot('root');
  const bind = (sessionID: string, role: string, challengeId?: string) => {
    service.bindings.set(sessionID, { sessionID, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run',
      expiresAt: Date.now() + 60_000, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) });
    if (challengeId) (service as any).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', run: 'A',
      parent: 'root', challengeId, delivered: true, source: { status: 'conflict' } });
  };
  bind('recon-1', 'recon', 'X');
  bind('solver-1', 'domain-solver', 'X');
  bind('solver-2', 'domain-solver', 'X');
  bind('solver-3', 'domain-solver', 'X');
  bind('solver-y', 'domain-solver', 'Y');
  bind('ref-x1', 'reference', 'X');
  bind('critic', 'recovery-critic');
  store.note({ run: 'A', challenge: 'X', session: 'recon-1', role: 'recon', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) =>
    service.handle(session, 'tool.execute', { tool, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  return { root, skillRoot, store, service, bind, call };
}

const skillMd = (name: string, extra = '') => `---\nname: ${name}\ndescription: Synthetic skill ${name}. Second sentence.\n${extra}---\nbody\n`;
function writeSkill(skillRoot: string, name: string, refs: Record<string, string>, extra = '') {
  mkdirSync(join(skillRoot, name, 'references'), { recursive: true });
  writeFileSync(join(skillRoot, name, 'SKILL.md'), skillMd(name, extra));
  for (const [file, content] of Object.entries(refs)) writeFileSync(join(skillRoot, name, 'references', file), content);
}
const sized = (tag: string, bytes: number) => `# ${tag}\n` + 'x'.repeat(bytes - tag.length - 3);
const EIGHT = ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'];
const eight = () => Object.fromEntries(EIGHT.map(n => [`${n}.md`, sized(n, 7000)]));
const SMALL = { 'a-first.md': 'alpha body\n', 'b-second.md': 'beta body\n' };

const prepare = (service: ControlService, session: string, input: Record<string, unknown>) => service.handle(session, 'context.prepare', input) as Promise<any>;
const body = (res: any) => { expect(typeof res?.text).toBe('string'); expect(res.text.startsWith(HEADER)).toBe(true); return JSON.parse(res.text.slice(HEADER.length)); };
const files = (res: any) => (res?.text ? body(res).skill_references?.files?.map((f: any) => `${f.name}/${f.file}`) : undefined);
const loadQuiet = (service: ControlService, session: string, name: string) => (service as any).recordCompletedSkill(service.bindings.get(session), name);
const dispatchText = (service: ControlService, session: string, text: string) => (service as any).recordDispatchText(session, text);
const admit = (service: ControlService, session: string, res: any, messageID: string) =>
  service.handle(session, 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID,
    contextDeliveries: [res.callID ? { version: res.version, placement: res.placement, callID: res.callID } : { version: res.version, placement: 'chat.message', messageID }] });
/** First full projection of a session, admitted (so its presentation is an audit fact). */
async function firstFull(service: ControlService, session: string, messageID = `m-${session}`) {
  const res = await prepare(service, session, { messageID, placement: 'chat.message' });
  return res;
}
const lastPresented = (service: ControlService, session: string) =>
  service.audit.filter(a => a.op === 'context.presented' && a.sessionID === session).at(-1)?.detail as any;
const redirect = (call: ReturnType<typeof makeFixture>['call'], challenge: string) =>
  call('root', 'progress.note', { stage: 'strategy', route: 'redirect', summary: 'synthetic redirect', challenge });

describe('r36 A1: unnamed load/peer reference delivery', () => {
  it('a Skill over 24 KB with no naming sends files [] and lists every file; a later naming supplements exactly that file', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await firstFull(service, 'solver-1');
    loadQuiet(service, 'solver-1', 'synth-web');
    const res = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(res.supplement).toBe(true);
    expect(body(res).skill_references).toEqual({ files: [], remaining: 'remaining: ' + EIGHT.map(n => `synth-web/${n}.md`).join(', ') });
    await admit(service, 'solver-1', { version: res.version, placement: 'tool.execute.after', callID: 'c1' }, 'm2');
    expect(lastPresented(service, 'solver-1').skill_references).toEqual({ count: 0, bytes: 0, targeted: false, files: [], triggers: [] });
    // The listing is printed once per session.
    expect(files(await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: full.version }))).toBeUndefined();
    // A later naming supplements exactly the named file (targeted).
    dispatchText(service, 'solver-1', 'now read template-and-expression');
    const named = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c3', visibleVersion: full.version });
    expect(files(named)).toEqual(['synth-web/template-and-expression.md']);
    await admit(service, 'solver-1', { version: named.version, placement: 'tool.execute.after', callID: 'c3' }, 'm3');
    expect(lastPresented(service, 'solver-1').skill_references).toMatchObject({ count: 1, bytes: 7000, targeted: true, triggers: ['load'] });
  });

  it('the 24 KB boundary is inclusive and counted in UTF-8 bytes', async () => {
    const { skillRoot, service } = makeFixture();
    const half = SKILL_REFERENCES_MAX_BYTES / 2;
    writeSkill(skillRoot, 'synth-edge', { 'a.md': sized('a', half), 'b.md': sized('b', half) });
    // 8,193 CJK characters: 24,579 UTF-8 bytes (> cap) although only 8,193 characters.
    writeSkill(skillRoot, 'synth-cjk', { 'a.md': '測'.repeat(4000), 'b.md': '測'.repeat(4193) });
    const f1 = await firstFull(service, 'solver-1');
    loadQuiet(service, 'solver-1', 'synth-edge');
    expect(files(await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: f1.version }))).toEqual(['synth-edge/a.md', 'synth-edge/b.md']);
    const f2 = await firstFull(service, 'solver-2');
    loadQuiet(service, 'solver-2', 'synth-cjk');
    const cjk = await prepare(service, 'solver-2', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: f2.version });
    expect(files(cjk)).toEqual([]);
    expect(body(cjk).skill_references.remaining).toBe('remaining: synth-cjk/a.md, synth-cjk/b.md');
  });

  it('a zero-file listing never advances r24 delivery: the undelivered hint still applies; a real delivery stops it', async () => {
    const { skillRoot, service, call } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    writeSkill(skillRoot, 'synth-small', SMALL);
    await call('recon-1', 'recon.note', { slot: 'facts', text: 'visible synthetic fact' });
    const full = await firstFull(service, 'solver-1');
    loadQuiet(service, 'solver-1', 'synth-web');
    const res = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    await admit(service, 'solver-1', { version: res.version, placement: 'tool.execute.after', callID: 'c1' }, 'm2');
    expect(files(res)).toEqual([]);
    expect((service as any).skillRefsHintState('domain-solver', 'X')).not.toBeNull();
    loadQuiet(service, 'solver-1', 'synth-small');
    const small = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: full.version });
    expect(files(small)).toEqual(['synth-small/a-first.md', 'synth-small/b-second.md']);
    await admit(service, 'solver-1', { version: small.version, placement: 'tool.execute.after', callID: 'c2' }, 'm3');
    expect((service as any).skillRefsHintState('domain-solver', 'X')).toBeNull();
  });

  it('sessionSkillLoads stores each Skill with its exact audit seq (same source as audit records)', async () => {
    const { skillRoot, service, call } = makeFixture();
    writeSkill(skillRoot, 'synth-small', SMALL);
    writeSkill(skillRoot, 'synth-other', { 'z.md': 'zeta\n' });
    await call('recon-1', 'recon.note', { slot: 'facts', text: 'moves the audit seq' });
    const before = (service as any).seq as number;
    expect(service.audit.at(-1)!.seq).toBe(before);
    loadQuiet(service, 'ref-x1', 'synth-small');
    await call('recon-1', 'recon.note', { slot: 'facts', text: 'moves it again' });
    const later = (service as any).seq as number;
    loadQuiet(service, 'ref-x1', 'synth-other');
    const entry = (service as any).sessionSkillLoads.get('ref-x1');
    expect(entry.skills).toEqual([
      { name: 'synth-small', order: expect.any(Number), auditSeq: before },
      { name: 'synth-other', order: expect.any(Number), auditSeq: later }
    ]);
    expect(entry.skills[1].order).toBeGreaterThan(entry.skills[0].order);
    expect(later).toBeGreaterThan(before);
    // Real event path: the seq is whatever was current when the load was recorded.
    await service.handle('recon-1', 'process.event', { part: { type: 'tool', sessionID: 'recon-1', messageID: 'mk', callID: 'sk', tool: 'skill', state: { status: 'completed', input: { name: 'synth-small' }, output: 'loaded' } } });
    const recon = (service as any).sessionSkillLoads.get('recon-1').skills[0];
    expect(recon.name).toBe('synth-small');
    expect(recon.auditSeq).toBeLessThanOrEqual((service as any).seq);
    expect(recon.auditSeq).toBeGreaterThanOrEqual(later);
  });

  it('a same-challenge Coordinator redirect cuts peer loads at or before its seq; a reload after it relays again; other challenges are untouched', async () => {
    const { skillRoot, service, call } = makeFixture();
    writeSkill(skillRoot, 'synth-small', SMALL);
    loadQuiet(service, 'ref-x1', 'synth-small');
    loadQuiet(service, 'solver-y', 'synth-small');
    await redirect(call, 'Y');
    // A redirect for Y never cuts X.
    const take = (session: string) => (service as any).takeSkillReferences(service.bindings.get(session));
    expect((await take('solver-1'))?.assembled.delivered.map((d: any) => d.trigger)).toEqual(['peer', 'peer']);
    await redirect(call, 'X');
    const redirectSeq = (service as any).latestRedirectSeq('X') as number;
    expect(redirectSeq).toBe(service.audit.filter(a => a.op === 'progress.note' && a.allow).at(-1)!.seq);
    expect(await take('solver-1')).toBeUndefined();
    // Boundary: auditSeq == redirect seq is cut; redirect seq + 1 relays.
    const skill = (service as any).sessionSkillLoads.get('ref-x1').skills[0];
    skill.auditSeq = redirectSeq;
    expect(await take('solver-1')).toBeUndefined();
    skill.auditSeq = redirectSeq + 1;
    expect((await take('solver-1'))?.assembled.delivered).toHaveLength(2);
    // Real reload after the redirect.
    skill.auditSeq = redirectSeq - 1;
    expect(await take('solver-1')).toBeUndefined();
    loadQuiet(service, 'ref-x1', 'synth-small');
    expect(skill.auditSeq).toBeGreaterThan(redirectSeq);
    const full = await firstFull(service, 'solver-1');
    expect(files(full)).toEqual(['synth-small/a-first.md', 'synth-small/b-second.md']);
    // The session's own load is never cut by a redirect.
    loadQuiet(service, 'solver-2', 'synth-small');
    await redirect(call, 'X');
    expect((await take('solver-2'))?.assembled.delivered.map((d: any) => d.trigger)).toEqual(['load', 'load']);
  });

  it('same-challenge same-role unnamed peer relays are deduplicated against admitted presentations; cross-role first relay, naming and compaction are not', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', SMALL);
    loadQuiet(service, 'ref-x1', 'synth-small');
    // reference -> domain-solver: first cross-role relay.
    const s1 = await firstFull(service, 'solver-1');
    expect(files(s1)).toEqual(['synth-small/a-first.md', 'synth-small/b-second.md']);
    // Prepared but not admitted: not a presentation, no dedup yet.
    const take = (session: string) => (service as any).takeSkillReferences(service.bindings.get(session));
    expect((await take('solver-2'))?.assembled.delivered).toHaveLength(2);
    await admit(service, 'solver-1', s1, 'm-solver-1');
    expect(lastPresented(service, 'solver-1').skill_references.triggers).toEqual(['peer', 'peer']);
    // Same role, other session: skipped.
    const s2 = await firstFull(service, 'solver-2');
    expect(files(s2)).toBeUndefined();
    // Different role (recon) still gets its own first relay.
    const r1 = await firstFull(service, 'recon-1');
    expect(files(r1)).toEqual(['synth-small/a-first.md', 'synth-small/b-second.md']);
    // Explicit naming in the same-role session still delivers.
    dispatchText(service, 'solver-2', 'read b-second');
    const named = await prepare(service, 'solver-2', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: s2.version });
    expect(files(named)).toEqual(['synth-small/b-second.md']);
    expect(body(named).skill_references.remaining).toBe('remaining: synth-small/a-first.md');
    // Other challenges never count.
    const y = await firstFull(service, 'solver-y');
    expect(files(y)).toBeUndefined();
  });

  it('a redirect resets the same-role dedup set; compaction of a session re-sends even though a same-role peer has every file', async () => {
    const { skillRoot, service, call } = makeFixture();
    writeSkill(skillRoot, 'synth-small', SMALL);
    loadQuiet(service, 'ref-x1', 'synth-small');
    // Both prepared before either is admitted: both carry the block, both presentations become audit facts.
    const s1 = await firstFull(service, 'solver-1');
    const s2 = await firstFull(service, 'solver-2');
    expect(files(s1)).toHaveLength(2);
    expect(files(s2)).toHaveLength(2);
    await admit(service, 'solver-1', s1, 'm-solver-1');
    await admit(service, 'solver-2', s2, 'm-solver-2');
    // Compaction of solver-1: own earlier presentation -> re-send, not dedup.
    expect(body(await prepare(service, 'solver-1', { placement: 'compacting' })).skill_references).toBeUndefined();
    const after = await prepare(service, 'solver-1', { messageID: 'm-after', placement: 'chat.message' });
    expect(files(after)).toEqual(['synth-small/a-first.md', 'synth-small/b-second.md']);
    // A new same-role session is deduped...
    expect(files(await firstFull(service, 'solver-3'))).toBeUndefined();
    // ...until a redirect: earlier presentations and loads no longer count; a reload after it relays to the new session again.
    await redirect(call, 'X');
    loadQuiet(service, 'ref-x1', 'synth-small');
    const take = (session: string) => (service as any).takeSkillReferences(service.bindings.get(session));
    expect((await take('solver-3'))?.assembled.delivered.map((d: any) => `${d.name}/${d.file}:${d.trigger}`))
      .toEqual(['synth-small/a-first.md:peer', 'synth-small/b-second.md:peer']);
  });
  it('duplicate tool.after + process.event notifications for the same callID never refresh auditSeq across a redirect', async () => {
    const { skillRoot, service, call } = makeFixture();
    writeSkill(skillRoot, 'synth-small', SMALL);
    const take = (session: string) => (service as any).takeSkillReferences(service.bindings.get(session));
    // 1. tool.before + tool.after records the skill load for callID sk-dup-1.
    await service.handle('ref-x1', 'tool.before', { tool: 'skill', callID: 'sk-dup-1', args: { name: 'synth-small' } });
    await service.handle('ref-x1', 'tool.after', { tool: 'skill', callID: 'sk-dup-1', metadata: {}, output: 'loaded' });
    const initialSeq = (service as any).sessionSkillLoads.get('ref-x1').skills[0].auditSeq as number;
    expect((await take('solver-1'))?.assembled.delivered).toHaveLength(2);
    // 2. Coordinator issues a redirect on X, cutting earlier peer loads.
    await redirect(call, 'X');
    expect(await take('solver-1')).toBeUndefined();
    // 3. Delayed duplicate process.event(completed) for the SAME callID must NOT refresh auditSeq or resurrect the peer load,
    // even after >2048 other skill completions across sessions (completedSkillCalls is retained for the full run).
    for (let i = 0; i < 2100; i++) (service as any).recordCompletedSkill(service.bindings.get('solver-y'), 'synth-small', `other-call-${i}`);
    await service.handle('ref-x1', 'process.event', {
      part: { type: 'tool', sessionID: 'ref-x1', messageID: 'm-dup', callID: 'sk-dup-1', tool: 'skill', state: { status: 'completed', input: { name: 'synth-small' }, output: 'loaded' } }
    });
    expect((service as any).sessionSkillLoads.get('ref-x1').skills[0].auditSeq).toBe(initialSeq);
    expect(await take('solver-1')).toBeUndefined();
    // 4. A genuinely NEW skill call (different callID) after the redirect refreshes auditSeq and relays again.
    await service.handle('ref-x1', 'process.event', {
      part: { type: 'tool', sessionID: 'ref-x1', messageID: 'm-new', callID: 'sk-fresh-2', tool: 'skill', state: { status: 'completed', input: { name: 'synth-small' }, output: 'loaded' } }
    });
    expect((service as any).sessionSkillLoads.get('ref-x1').skills[0].auditSeq).toBeGreaterThan(initialSeq);
    expect((await take('solver-1'))?.assembled.delivered).toHaveLength(2);
  });
});

describe('r36 A2: settled http/job resource refs as workbook evidence_refs', () => {
  type Out = { source: Record<string, unknown>; settled: boolean; seq: number; terminalResult?: string; bytes?: Buffer; complete?: boolean };
  function a2() {
    const f = makeFixture();
    const outputs = (f.service as any).outputSources as Map<string, Out>;
    let k = 0;
    const resource = (tool: string, extra: Record<string, unknown> = {}) => ({ run: 'A', sessionID: 'solver-1', challengeId: 'X', callID: `rc${++k}`, tool,
      state: 'active', controller: new AbortController(), deadline: Date.now() + 60_000, execution: 'ex-solver-1', ...extra });
    const src = (kind: string, ref: string, over: Record<string, unknown> = {}) => ({ kind, run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1', resource: ref, ...over });
    /** Mirrors the http.request path: captured at call time (settled, seq now), then the call settles and the seq moves to its tool.settled record. */
    const http = (ref: string, over: Record<string, unknown> = {}) => {
      outputs.set(ref, { source: src('http', ref, over), bytes: Buffer.from('synthetic'), complete: true, settled: true, seq: (f.service as any).seq });
      const r = resource('http.request', { outputKeys: [ref] });
      (f.service as any).settleResource(r, 'completed');
      return r;
    };
    /** Mirrors job.run onRegistered: registered, not settled. */
    const job = (ref: string, over: Record<string, unknown> = {}) => {
      outputs.set(ref, { source: src('job', ref, over), settled: false, seq: (f.service as any).seq });
      return resource('job.run', { job: ref });
    };
    const settle = (r: unknown, result: string, jobTerminalConfirmed = true) => (f.service as any).settleResource(r, result, 0, undefined, undefined, jobTerminalConfirmed);
    const lastSettledSeq = () => f.service.audit.filter(a => a.op === 'tool.settled').at(-1)!.seq;
    const note = (args: Record<string, unknown>, session = 'solver-1') => f.call(session, 'recon.note', args);
    return { ...f, outputs, http, job, settle, lastSettledSeq, note };
  }

  it('http resources are citable once captured; their seq is the exact tool.settled seq (request and every batch item)', async () => {
    const { http, outputs, lastSettledSeq, note, settle, service } = a2();
    http('http-res-1');
    expect(outputs.get('http-res-1')).toMatchObject({ settled: true, seq: lastSettledSeq() });
    // Batch: one call, several captured items, one settle.
    for (const ref of ['http-item-1', 'http-item-2']) outputs.set(ref, { source: { kind: 'http', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' }, settled: true, seq: 0 });
    settle({ run: 'A', sessionID: 'solver-1', challengeId: 'X', callID: 'batch', tool: 'http.batch', state: 'active', controller: new AbortController(), deadline: 0, outputKeys: ['http-item-1', 'http-item-2'] }, 'completed');
    expect(outputs.get('http-item-1')!.seq).toBe(lastSettledSeq());
    expect(outputs.get('http-item-2')!.seq).toBe(lastSettledSeq());
    const written = await note({ slot: 'facts', text: 'observed in a captured response', evidence_refs: ['http-res-1', 'http-item-2'] });
    expect(written).toHaveProperty('id');
    expect(service.audit.filter(a => a.op === 'tool.settled').length).toBe(2);
  });

  it('a job is rejected while running and after cleanup_unknown, accepted at every known terminal result', async () => {
    const { job, settle, outputs, lastSettledSeq, note } = a2();
    const running = job('job-run-1');
    await expect(note({ slot: 'facts', text: 'running job', evidence_refs: ['job-run-1'] })).rejects.toThrow(EVIDENCE_REFUSAL);
    settle(running, 'cleanup_unknown');
    expect(outputs.get('job-run-1')).toMatchObject({ settled: false, terminalResult: 'cleanup_unknown', seq: lastSettledSeq() });
    await expect(note({ slot: 'facts', text: 'unknown cleanup job', evidence_refs: ['job-run-1'] })).rejects.toThrow(EVIDENCE_REFUSAL);
    // A later known terminal result of the same resource settles it.
    settle(running, 'completed');
    expect(outputs.get('job-run-1')).toMatchObject({ settled: true, terminalResult: 'completed', seq: lastSettledSeq() });
    expect(await note({ slot: 'facts', text: 'completed job', evidence_refs: ['job-run-1'] })).toHaveProperty('id');
    for (const result of ['failed', 'timed_out', 'cancelled']) {
      const r = job(`job-${result}`);
      settle(r, result);
      expect(outputs.get(`job-${result}`)).toMatchObject({ settled: true, terminalResult: result, seq: lastSettledSeq() });
      expect(await note({ slot: 'facts', text: `job ended ${result}`, evidence_refs: [`job-${result}`] })).toHaveProperty('id');
    }
  });

  it('rejects cross-challenge, cross-run, non-execution kinds, shortened and fabricated refs', async () => {
    const { http, job, settle, outputs, note } = a2();
    http('http-other-challenge', { challenge: 'Y' });
    http('http-other-run', { run: 'B' });
    http('http-good-0123456789');
    settle(job('job-other-challenge', { challenge: 'Y' }), 'completed');
    outputs.set('recon-kind', { source: { kind: 'recon', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' }, settled: true, seq: 1 });
    outputs.set('file-kind', { source: { kind: 'file', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' }, settled: true, seq: 1 });
    for (const ref of ['http-other-challenge', 'http-other-run', 'job-other-challenge', 'recon-kind', 'file-kind', 'http-good', 'http-good-012345678', 'job:abc', 'http:abc', 'job-unknown'])
      await expect(note({ slot: 'facts', text: `bad ref ${ref}`, evidence_refs: [ref] }), ref).rejects.toThrow(EVIDENCE_REFUSAL);
    // The Y-challenge solver can cite its own challenge's resource.
    expect(await note({ slot: 'facts', text: 'own challenge', evidence_refs: ['http-other-challenge'] }, 'solver-y')).toHaveProperty('id');
  });

  it('the Coordinator questions path shares the same rule', async () => {
    const { http, job, call } = a2();
    http('http-coord-1');
    job('job-coord-running');
    expect(await call('root', 'recon.note', { challenge: 'X', slot: 'questions', status: 'open', text: 'does the capture hold?', evidence_refs: ['http-coord-1'] })).toHaveProperty('id');
    await expect(call('root', 'recon.note', { challenge: 'X', slot: 'questions', status: 'open', text: 'running job', evidence_refs: ['job-coord-running'] })).rejects.toThrow(EVIDENCE_REFUSAL);
    await expect(call('root', 'recon.note', { challenge: 'Y', slot: 'questions', status: 'open', text: 'wrong challenge', evidence_refs: ['http-coord-1'] })).rejects.toThrow(EVIDENCE_REFUSAL);
  });

  it('challengeRefKinds classifies settled http/job refs as execution sources (no laundering warning) and publications still override', async () => {
    const { http, job, settle, service, note } = a2();
    http('http-kind-1');
    settle(job('job-kind-1'), 'completed');
    job('job-kind-running');
    http('http-kind-y', { challenge: 'Y' });
    const pub = { ref: 'pub-file-1', sha256: 'e'.repeat(64), size: 4, source: { kind: 'file', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' } };
    (service as any).publicationSnapshot = () => [pub];
    const kinds = (service as any).challengeRefKinds('A', 'X') as Map<string, string>;
    expect(Object.fromEntries(kinds)).toEqual({ 'http-kind-1': 'http', 'job-kind-1': 'job', 'pub-file-1': 'file' });
    const scope = 'synthetic tested layer';
    const tested = (ref: string) => [{ statement: 'observed in the execution output', status: 'tested', refs: [ref] }];
    for (const ref of ['http-kind-1', 'job-kind-1']) {
      const direct = await note({ slot: 'refuted', text: `route refuted by ${ref}`, scope, evidence_refs: [ref], premises: tested(ref) });
      expect(direct).toHaveProperty('id');
      expect(direct).not.toHaveProperty('warnings');
    }
    const laundered = await note({ slot: 'refuted', text: 'route refuted by a file copy', scope, evidence_refs: ['pub-file-1'], premises: tested('pub-file-1') });
    expect(laundered.warnings).toEqual([LAUNDERING]);
    const entries = service.audit.filter(a => a.op === 'workbook.entry' && (a.detail as any).slot === 'refuted').map(a => (a.detail as any).tested_non_exec);
    expect(entries).toEqual([0, 0, 1]);
  });

  it('auditProvenance.refSeq carries settled http/job refs at their tool.settled seq, keeping an earlier audit seq for the same ref', async () => {
    const { http, job, settle, service, lastSettledSeq } = a2();
    http('http-seq-1');
    const httpSeq = lastSettledSeq();
    const r = job('job-seq-1');
    settle(r, 'completed');
    const jobSeq = lastSettledSeq();
    job('job-seq-running');
    (service as any).record('solver-1', 'recon.snapshot', true, undefined, { ref: 'http-seq-2', source: { challenge: 'X' } });
    const snapSeq = service.audit.at(-1)!.seq;
    http('http-seq-2');
    const refSeq = (service as any).auditProvenance('A', 'X', []).provenance.refSeq as Map<string, number>;
    expect(refSeq.get('http-seq-1')).toBe(httpSeq);
    expect(refSeq.get('job-seq-1')).toBe(jobSeq);
    expect(refSeq.has('job-seq-running')).toBe(false);
    expect(refSeq.get('http-seq-2')).toBe(snapSeq);
    expect(((service as any).auditProvenance('A', 'Y', []).provenance.refSeq as Map<string, number>).has('http-seq-1')).toBe(false);
  });

  it('a job settled via outer error catch (without confirmed waitSettled terminal) stays uncitable, including real job.run rejection', async () => {
    const { job, settle, outputs, note, service, call } = a2();
    // 1. Direct outer-catch settleResource path (jobTerminalConfirmed omitted / false).
    const unconfirmed = job('job-unconfirmed-err');
    settle(unconfirmed, 'failed', false);
    expect(outputs.get('job-unconfirmed-err')).toMatchObject({ settled: false, terminalResult: 'failed' });
    await expect(note({ slot: 'facts', text: 'unconfirmed error settle', evidence_refs: ['job-unconfirmed-err'] })).rejects.toThrow(EVIDENCE_REFUSAL);

    // 2. Real job.run path where onRegistered registers the job, then waitSettled rejects into the outer catch block.
    const jobs = (service as any).jobs;
    const origRun = jobs.run.bind(jobs);
    const origWait = jobs.waitSettled.bind(jobs);
    jobs.run = async (_b: unknown, _a: unknown, opts: { onRegistered: (id: string) => void }) => {
      opts.onRegistered('job-real-reject');
      return { job: 'job-real-reject', state: 'running' };
    };
    jobs.waitSettled = async () => { throw new Error('wait failed'); };
    try {
      await expect(call('solver-1', 'job.run', { argv: ['true'] })).rejects.toThrow('failed');
    } finally {
      jobs.run = origRun;
      jobs.waitSettled = origWait;
    }
    expect(outputs.get('job-real-reject')).toMatchObject({ settled: false, terminalResult: 'failed' });
    await expect(note({ slot: 'facts', text: 'rejected waitSettled job', evidence_refs: ['job-real-reject'] })).rejects.toThrow(EVIDENCE_REFUSAL);
  });

  it('tool.settled seq written to outputSources is immune to synchronous onAudit re-entry', async () => {
    const { outputs, settle, service } = a2();
    let reentered = false;
    (service as any).options.onAudit = (rec: { op: string; seq: number }) => {
      if (rec.op === 'tool.settled' && !reentered) {
        reentered = true;
        (service as any).record('solver-1', 'synthetic.reentrant', true);
      }
    };
    outputs.set('http-reenter', { source: { kind: 'http', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' }, settled: true, seq: 0 });
    settle({ run: 'A', sessionID: 'solver-1', challengeId: 'X', callID: 're1', tool: 'http.request', state: 'active', controller: new AbortController(), deadline: 0, outputKeys: ['http-reenter'] }, 'completed');
    const settledRec = service.audit.find(a => a.op === 'tool.settled' && (a.detail as any)?.callID === 're1')!;
    const reentrantRec = service.audit.find(a => a.op === 'synthetic.reentrant')!;
    expect(reentrantRec.seq).toBeGreaterThan(settledRec.seq);
    expect(outputs.get('http-reenter')!.seq).toBe(settledRec.seq);
  });

  it('refusal text and the recon.note description name http/job resource refs', () => {
    const hooks = createCtfAgentHooks({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: ['recon.note'] });
    const description = (hooks.tool as Record<string, { description: string } | undefined>)[managedToolId('recon.note')]!.description;
    expect(description.endsWith('evidence_refs: artifact refs, http/job resource refs, or episode:id@version / lesson:id@version. No secrets.')).toBe(true);
    expect(EVIDENCE_REFUSAL.startsWith('evidence_refs must be complete refs')).toBe(true);
  });
});

describe('r36 A3: bounded two-layer method_index', () => {
  const synth = (name: string, category: string, refs: string[] = [], description = `Synthetic skill ${name}. Second sentence.`): InstalledSkill => {
    const referenceNotes = Object.fromEntries(refs.map(r => [r, `usage note for ${r} with enough words to cost bytes`]));
    return { name, description, sha256: '0'.repeat(64), references: refs, referenceNotes, category,
      line: formatMethodIndexLine(name, description, refs, referenceNotes), compactLine: formatCompactMethodIndexLine(category, name, description, refs) };
  };
  const bytes = (lines: readonly string[]) => Buffer.byteLength(JSON.stringify(lines), 'utf8');

  it('constants and category inference', () => {
    expect(METHOD_INDEX_MAX_BYTES).toBe(6144);
    expect(COMPACT_HEAD_CHARS).toBe(48);
    expect([...KNOWN_SKILL_CATEGORIES]).toEqual(['web', 'reverse', 'pwn', 'crypto', 'misc', 'mobile', 'general']);
    expect(skillCategory('web-exploitation')).toBe('web');
    expect(skillCategory('reverse-elf')).toBe('reverse');
    expect(skillCategory('pwn-heap')).toBe('pwn');
    expect(skillCategory('crypto-rsa')).toBe('crypto');
    expect(skillCategory('misc-forensics')).toBe('misc');
    expect(skillCategory('mobile-apk')).toBe('mobile');
    expect(skillCategory('recon-investigation')).toBe('general');
    expect(skillCategory('webby')).toBe('general');
    expect(skillCategory('python-runtime-diagnosis', 'Crypto')).toBe('crypto');
    expect(skillCategory('web-x', '  ')).toBe('web');
  });

  it('compact lines: [category] head (<=48 chars) [refs: names], no usage notes', () => {
    const s = synth('web-sample', 'web', ['a-ref', 'b-ref']);
    expect(s.compactLine).toBe('[web] web-sample — Synthetic skill web-sample. [refs: a-ref, b-ref]');
    expect(synth('plain', 'general').compactLine).toBe('[general] plain — Synthetic skill plain.');
    const long = synth('long-skill', 'general', [], 'A very long first sentence that keeps going well past the compact head limit. Next.');
    const head = long.compactLine.slice('[general] '.length);
    expect(Array.from(head)).toHaveLength(COMPACT_HEAD_CHARS);
    expect(s.compactLine).not.toContain('usage note');
  });

  it('real product skills: layer 1 is byte-for-byte the full lines (zero regression) within 6 KiB, with categories and compact lines loaded', async () => {
    const skillRoot = join(mkdtempSync(join(tmpdir(), 'r36-real-')), 'skills');
    tempDirs.push(dirname(skillRoot));
    for (const item of (await collectLayer(join(REPO_ROOT, 'product'))).filter(i => i.target.startsWith('skills/'))) {
      const dest = join(skillRoot, item.target.slice('skills/'.length));
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(item.source, dest);
    }
    const installed = await loadInstalledSkills(skillRoot);
    expect(formatMethodIndex(installed)).toEqual(installed.map(s => s.line));
    expect(bytes(formatMethodIndex(installed))).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
    const nonWebCategories: Record<string, string> = {
      'reverse-binary-analysis': 'reverse',
      'misc-forensics-analysis': 'misc',
      'crypto-mathematics-analysis': 'crypto'
    };
    expect(installed.map(s => s.name).filter(n => n in nonWebCategories).sort()).toEqual(Object.keys(nonWebCategories).sort());
    for (const s of installed) {
      expect(s.category).toBe(s.name.startsWith('web-') ? 'web' : nonWebCategories[s.name] ?? 'general');
      expect(s.compactLine).toBe(formatCompactMethodIndexLine(s.category, s.name, s.description, s.references));
    }
  });

  it('frontmatter category is read (lower-cased) by loadInstalledSkills', async () => {
    const { skillRoot } = makeFixture();
    writeSkill(skillRoot, 'synth-crypto', { 'r.md': 'r\n' }, 'category: Crypto\n');
    writeSkill(skillRoot, 'pwn-synth', {});
    writeSkill(skillRoot, 'synth-plain', {});
    const installed = await loadInstalledSkills(skillRoot);
    expect(Object.fromEntries(installed.map(s => [s.name, s.category]))).toEqual({ 'pwn-synth': 'pwn', 'synth-crypto': 'crypto', 'synth-plain': 'general' });
    expect(installed.find(s => s.name === 'synth-crypto')!.compactLine).toBe('[crypto] synth-crypto — Synthetic skill synth-crypto. [refs: r]');
  });

  it('layers 2 and 3: expanded categories and general keep full lines, the rest compact, sorted by (category, name)', () => {
    const refs = ['one', 'two', 'three', 'four'];
    const skills = [synth('web-b', 'web', refs), synth('pwn-a', 'pwn', refs), synth('helper', 'general', refs), synth('web-a', 'web', refs), synth('crypto-a', 'crypto', refs)];
    const fullBytes = bytes(skills.map(s => s.line));
    const sorted = [...skills].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    const layer2 = sorted.map(s => (s.category === 'web' || s.category === 'general' ? s.line : s.compactLine));
    const layer3 = sorted.map(s => s.compactLine);
    expect(bytes(layer2)).toBeLessThan(fullBytes);
    expect(bytes(layer3)).toBeLessThan(bytes(layer2));
    // Layer 1 when it fits and nothing is expanded.
    expect(formatMethodIndex(skills, { maxBytes: fullBytes })).toEqual(skills.map(s => s.line));
    // Layer 3 when the full lines do not fit and no category is expanded.
    expect(formatMethodIndex(skills, { maxBytes: fullBytes - 1 })).toEqual(layer3);
    // Layer 2 with an expanded category, even when the full lines would fit.
    expect(formatMethodIndex(skills, { maxBytes: fullBytes, expandedCategories: new Set(['web']) })).toEqual(layer2);
    expect(formatMethodIndex(skills, { maxBytes: bytes(layer2), expandedCategories: new Set(['web']) })).toEqual(layer2);
    // Layer 2 over the cap folds to layer 3.
    expect(formatMethodIndex(skills, { maxBytes: bytes(layer2) - 1, expandedCategories: new Set(['web']) })).toEqual(layer3);
  });

  it('layer 4: 120 synthetic skills stay within 6 KiB with minimal lines and a "+K more skills" tail', () => {
    const cats = ['web', 'reverse', 'pwn', 'crypto', 'misc', 'mobile', 'general'];
    const skills = Array.from({ length: 120 }, (_, i) => synth(`synthetic-skill-with-a-long-library-name-${String(i).padStart(3, '0')}`, cats[i % cats.length]!,
      Array.from({ length: i % 10 }, (_, j) => `reference-file-${j}`), `第 ${i} 個合成方法庫，描述刻意寫得很長以耗用位元組。Second sentence.`));
    const out = formatMethodIndex(skills);
    expect(bytes(out)).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
    const tail = out.at(-1)!;
    expect(tail).toMatch(/^\.\.\. \(\+\d+ more skills\)$/);
    expect(out.length - 1 + Number(/\+(\d+)/.exec(tail)![1])).toBe(120);
    for (const line of out.slice(0, -1)) expect(line).toMatch(/^\[[a-z]+\] synthetic-skill-with-a-long-library-name-\d{3}( \(\d+ refs\))?$/);
    expect(out[0]).toBe('[crypto] synthetic-skill-with-a-long-library-name-003 (3 refs)');
    // The tail took the place of dropped lines only as far as needed: one more line would not fit with it.
    const k = out.length - 1;
    const minimal = (s: InstalledSkill) => (s.references.length ? `[${s.category}] ${s.name} (${s.references.length} refs)` : `[${s.category}] ${s.name}`);
    const sorted = [...skills].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    expect(out.slice(0, -1)).toEqual(sorted.slice(0, k).map(minimal));
    expect(bytes([...sorted.slice(0, k + 1).map(minimal), `... (+${120 - k - 1} more skills)`])).toBeGreaterThan(METHOD_INDEX_MAX_BYTES);
    // All fit with enough room: no tail.
    const roomy = formatMethodIndex(skills.slice(0, 5).map(s => ({ ...s, line: s.line + 'x'.repeat(2000), compactLine: s.compactLine + 'y'.repeat(2000) })), { maxBytes: 400 });
    expect(roomy.some(l => l.startsWith('...'))).toBe(false);
    expect(roomy).toHaveLength(5);
  });

  it('never exceeds maxBytes for any cap, including tiny ones and empty input', () => {
    const skills = Array.from({ length: 105 }, (_, i) => synth(`edge-${i}-${'名'.repeat(i % 7)}`, i % 2 ? 'web' : 'general', i % 3 ? ['r'] : []));
    expect(formatMethodIndex([], { maxBytes: 10_000 })).toEqual([]);
    expect(formatMethodIndex(skills, { maxBytes: 0 })).toEqual([]);
    expect(formatMethodIndex(skills, { maxBytes: 1 })).toEqual([]);
    expect(formatMethodIndex(skills, { maxBytes: -5 })).toEqual([]);
    expect(formatMethodIndex(skills, { maxBytes: Number.NaN })).toEqual([]);
    for (let max = 2; max <= 700; max += 1) {
      const out = formatMethodIndex(skills, { maxBytes: max });
      expect(bytes(out), String(max)).toBeLessThanOrEqual(max);
      const outExpanded = formatMethodIndex(skills, { maxBytes: max, expandedCategories: new Set(['web']) });
      expect(bytes(outExpanded), `expanded ${max}`).toBeLessThanOrEqual(max);
    }
    for (const max of [1024, 4096, 6144, 20_000]) expect(bytes(formatMethodIndex(skills, { maxBytes: max }))).toBeLessThanOrEqual(max);
  });

  it('ControlService projections use the bounded index (coordinator and working roles, 110 installed skills)', async () => {
    const { skillRoot, service } = makeFixture();
    for (let i = 0; i < 110; i++) writeSkill(skillRoot, `${['web', 'pwn', 'misc'][i % 3]}-synthetic-${String(i).padStart(3, '0')}`,
      Object.fromEntries(Array.from({ length: 3 }, (_, j) => [`ref-${j}.md`, `---\ndescription: synthetic usage note ${j} for skill ${i}\n---\n# r\n`])));
    const installed = await loadInstalledSkills(skillRoot);
    expect(installed).toHaveLength(110);
    expect(bytes(installed.map(s => s.line))).toBeGreaterThan(METHOD_INDEX_MAX_BYTES);
    const expected = formatMethodIndex(installed);
    for (const session of ['root', 'recon-1', 'solver-1', 'ref-x1']) {
      const index = body(await prepare(service, session, { messageID: `m-${session}`, placement: 'chat.message' })).method_index as string[];
      expect(index, session).toEqual(expected);
      expect(bytes(index), session).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
    }
  });
});

describe('r36 B: deserialization reference contract', () => {
  it('keeps exact frontmatter description, byte cap, ordered five level-2 headings, generic dual-track section, and none of the listed local challenge names', () => {
    const file = join(REPO_ROOT, 'product', 'skills', 'web-exploitation', 'references', 'deserialization-and-chains.md');
    const content = readFileSync(file, 'utf8');
    const utf8Bytes = Buffer.byteLength(content, 'utf8');
    expect(utf8Bytes).toBeGreaterThanOrEqual(3072);
    expect(utf8Bytes).toBeLessThanOrEqual(10240);
    expect(content.startsWith('---\ndescription: 被驗證器拒絕時：反組譯執行檢查的類（拋例外層≠檢查層），依 bytecode 判別\n---\n')).toBe(true);
    const level2Headings = content.split(/\r?\n/).filter(l => /^## /.test(l));
    expect(level2Headings).toEqual([
      '## 1. 適用症狀與排除條件',
      '## 2. 維度拆解與判別表',
      '## 3. 核心利用原語與繞過形態',
      '## 4. 失敗觀察 → 診斷 → 改法範例',
      '## 5. 常見誤判與反例'
    ]);
    const level3Headings = content.split(/\r?\n/).filter(l => /^### /.test(l));
    expect(level3Headings).toContain('### 非標準二進位序列化器與過濾清單／無回顯排查');
    for (const phrase of ['軌道 A', '軌道 B', '次生原語', '無回顯／非 OOB 可觀測驗證']) expect(content).toContain(phrase);
    const lower = content.toLowerCase();
    for (const forbidden of ['fileury', 'fury', 'undertow', 'janino', 'guava', 'espressocoffee', 'mhga', 'ezbean', 'bad_traveling', 'ac5a1bc0']) {
      expect(lower).not.toContain(forbidden);
    }
  });
});
