import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { assembleSkillReferences, matchDispatchReferenceNames, SKILL_REFERENCES_MAX_BYTES } from '../../apps/launcher/src/method-index.js';
import type { ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {
  createMethodIndexFixture, createSolverRefsFixture, EIGHT_REFERENCE_NAMES, eightReferences, lastPresentedDetail, nativeSkillLoad, notedReference,
  presentContext, recordDispatchText, recordSkillLoad, sizedReference, writeSkill
} from './helpers/skill-fixtures.js';
import { prepareContext as prepare, parseResult as parseBody } from './helpers/control-service-harness.js';

// Skill reference delivery (V17-P4): load-triggered and dispatch-named skill_references (method-index Suites E-F), r36 A1 unnamed
// load/peer delivery, and the undelivered-reference hints of challenge.assign (r21 §2, r24) and progress.read (r34 P2).
// Synthetic skills, synthetic audit records and offline services only; no target service, no model.

// Per-case cleanup registry (V17 §4); spies are restored after every case.
const cleanup = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });
const makeFixture = (opts?: { context?: Partial<ContextSettings> }) => createMethodIndexFixture(cleanup, opts);

const stubClient = () => ({session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}});
const SYNTH_METHOD = {description: 'Synthetic method skill. Second sentence.'};

describe('Suite E: skill_references delivery after a successful skill load', () => {
  const small = { 'b-second.md': '# Second\nbeta body\n', 'a-first.md': '# First\nalpha body\n' };
  const load = nativeSkillLoad;
  // Records the load without touching the experience store, so the projection version stays exactly the visible one.
  const loadQuiet = recordSkillLoad;
  const present = (service: ControlService, session: string, res: any, messageID: string) => presentContext(service, session, res, messageID, 'recon');
  const presentedDetail = lastPresentedDetail;

  it('attaches the block to the next projection (whole files, alphabetical, bytes) on delta and on an otherwise unchanged version, without changing the version', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(full).skill_references).toBeUndefined();

    loadQuiet(service, 'recon-1', 'synth-small');
    // Version unchanged and no workbook change: the one-shot block still rides (supplement), the version stays the visible one.
    const res = await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(res.version).toBe(full.version);
    expect(res.supplement).toBe(true);
    const body = parseBody(res);
    expect(body.mode).toBe('delta');
    expect(body.skill_references).toEqual({
      files: [
        { name: 'synth-small', file: 'a-first.md', bytes: Buffer.byteLength(small['a-first.md']), content: small['a-first.md'] },
        { name: 'synth-small', file: 'b-second.md', bytes: Buffer.byteLength(small['b-second.md']), content: small['b-second.md'] }
      ]
    });

    // Audit: fixed fields, mechanical values.
    await service.handle('recon-1', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2',
      contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }]
    });
    expect(presentedDetail(service, 'recon-1').skill_references).toEqual({
      count: 2, bytes: Buffer.byteLength(small['a-first.md']) + Buffer.byteLength(small['b-second.md']),
      targeted: false, files: ['synth-small/a-first.md', 'synth-small/b-second.md'], triggers: ['load', 'load']
    });
  });

  it('sends the block only once per session and Skill; a later Skill sends only itself', async () => {
    const { skillRoot, service, store } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    writeSkill(skillRoot, 'synth-other', { 'z.md': 'zeta\n' });
    const full = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    await load(service, 'solver-1', 'synth-small');
    const first = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(parseBody(first).skill_references.files).toHaveLength(2);

    // Same version again: nothing left to send -> unchanged. A state change: delta without the block.
    await expect(prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: first.version })).resolves.toEqual({ version: first.version, unchanged: true });
    store.note({ run: 'A', challenge: 'X', session: 'solver-1', role: 'domain-solver', call: 'f9', message: 'm9' }, { slot: 'facts', text: 'later fact' }, () => true);
    const delta = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c3', visibleVersion: first.version });
    expect(parseBody(delta).mode).toBe('delta');
    expect(parseBody(delta).skill_references).toBeUndefined();

    // Duplicate load event of the same Skill does not resend; a new Skill sends only its own files.
    await load(service, 'solver-1', 'synth-small', 'sk-dup');
    await load(service, 'solver-1', 'synth-other');
    const next = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c4', visibleVersion: delta.version });
    expect(parseBody(next).skill_references.files.map((f: any) => `${f.name}/${f.file}`)).toEqual(['synth-other/z.md']);
  });

  it('does not send for failed or unknown loads (own or peer) anywhere in the challenge', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(full).skill_references).toBeUndefined();
    expect(parseBody(await prepare(service, 'recon-2', { messageID: 'm2', placement: 'chat.message' })).skill_references).toBeUndefined();
    expect(parseBody(await prepare(service, 'solver-1', { messageID: 'm3', placement: 'chat.message' })).skill_references).toBeUndefined();

    await service.handle('solver-2', 'process.event', {
      part: { type: 'tool', sessionID: 'solver-2', messageID: 'm4', callID: 'sk-err', tool: 'skill', state: { status: 'error', input: { name: 'synth-small' }, error: 'denied' } }
    });
    await load(service, 'solver-2', 'does-not-exist');
    await load(service, 'solver-2', '../../etc');
    const res = parseBody(await prepare(service, 'solver-2', { messageID: 'm5', placement: 'chat.message' }));
    expect(res.skill_references).toBeUndefined();
    // Cross-session isolation moved to Suite H (same-challenge working roles now share load force by design).
  });

  it('never sends to coordinator, engineer or recovery-critic even if a load were recorded for them', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    for (const id of ['root', 'engineer-1', 'critic-1']) await load(service, id, 'synth-small');
    for (const id of ['root', 'engineer-1', 'critic-1'])
      (service as any).sessionSkillLoads.set(id, { sessionID: id, challengeId: 'X', role: 'recon', skills: ['synth-small'], order: 99 });
    for (const id of ['root', 'engineer-1', 'critic-1']) {
      const full = await prepare(service, id, { messageID: `m-${id}`, placement: 'chat.message' });
      expect(parseBody(full).skill_references).toBeUndefined();
      const again = await prepare(service, id, { placement: 'tool.execute.after', callID: `c-${id}`, visibleVersion: full.version });
      expect(again.unchanged === true || parseBody(again).skill_references === undefined).toBe(true);
    }
  });

  it('resends after compaction (compaction text itself carries no block) and resets delivery state', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    await load(service, 'recon-1', 'synth-small');
    const first = await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(parseBody(first).skill_references.files).toHaveLength(2);

    const compact = parseBody(await prepare(service, 'recon-1', { placement: 'compacting' }));
    expect(compact.mode).toBe('full');
    expect(compact.skill_references).toBeUndefined();

    // History was replaced: no visible version; the next projection is full and carries the block again, once.
    const after = await prepare(service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(parseBody(after)).toMatchObject({ mode: 'full' });
    expect(parseBody(after).skill_references.files.map((f: any) => f.file)).toEqual(['a-first.md', 'b-second.md']);
    await expect(prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: after.version })).resolves.toEqual({ version: after.version, unchanged: true });
  });

  it('keeps the block within 24 KB by whole files in alphabetical order and lists the rest', async () => {
    const { skillRoot, service } = makeFixture();
    const big = (tag: string, bytes: number) => `# ${tag}\n` + 'x'.repeat(bytes - tag.length - 3);
    writeSkill(skillRoot, 'synth-big', { 'c-third.md': big('c', 10_000), 'a-first.md': big('a', 10_000), 'b-second.md': big('b', 10_000), 'd-fourth.md': big('d', 100) });
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    // r36: a Skill over 24 KB is never blind-filled without a naming (every file is only listed); a multi-file naming keeps the cap rules.
    (service as any).recordDispatchText('recon-1', 'read a-first, b-second, c-third and d-fourth');
    await load(service, 'recon-1', 'synth-big');
    const body = parseBody(await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version }));
    const sent = body.skill_references.files;
    expect(sent.map((f: any) => f.file)).toEqual(['a-first.md', 'b-second.md']);
    for (const f of sent) { expect(f.bytes).toBe(10_000); expect(Buffer.byteLength(f.content, 'utf8')).toBe(10_000); expect(f.content.endsWith('x')).toBe(true); }
    expect(sent.reduce((n: number, f: any) => n + f.bytes, 0)).toBeLessThanOrEqual(24 * 1024);
    // Whole-file prefix rule: once a file does not fit, it and every later file are listed (read path unchanged), never truncated.
    expect(body.skill_references.remaining).toBe('remaining: synth-big/c-third.md, synth-big/d-fourth.md');
  });

  it('counts UTF-8 bytes (not characters) against the cap', async () => {
    const { skillRoot, service } = makeFixture();
    const cjk = (n: number) => '測'.repeat(n);
    writeSkill(skillRoot, 'synth-cjk', { 'a.md': cjk(5000), 'b.md': cjk(3200), 'c.md': 'tail' });
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    // 24,604 UTF-8 bytes (8,204 characters) is over the cap: named explicitly so the whole-file cap rule (not the r36 listing) applies.
    (service as any).recordDispatchText('recon-1', 'read a.md, b.md and c.md');
    await load(service, 'recon-1', 'synth-cjk');
    const body = parseBody(await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version }));
    expect(body.skill_references.files.map((f: any) => [f.file, f.bytes])).toEqual([['a.md', 15000]]);
    expect(body.skill_references.remaining).toBe('remaining: synth-cjk/b.md, synth-cjk/c.md');
  });

  it('handles missing, empty and unreadable references without a block or a failure', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-norefs');
    writeSkill(skillRoot, 'synth-empty', { 'empty.md': '', 'blank.md': ' \n' });
    mkdirSync(join(skillRoot, 'synth-empty', 'references', 'dir.md'));
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    loadQuiet(service, 'recon-1', 'synth-norefs');
    loadQuiet(service, 'recon-1', 'synth-empty');
    await expect(prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });
  });

  it('is fully off with context.skillReferences:false and leaves versions untouched', async () => {
    const off = makeFixture({ context: { skillReferences: false } });
    const on = makeFixture();
    for (const f of [off, on]) writeSkill(f.skillRoot, 'synth-small', small);
    const fullOff = await prepare(off.service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    const fullOn = await prepare(on.service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    loadQuiet(off.service, 'recon-1', 'synth-small');
    loadQuiet(on.service, 'recon-1', 'synth-small');
    await expect(prepare(off.service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: fullOff.version })).resolves.toEqual({ version: fullOff.version, unchanged: true });
    const withBlock = await prepare(on.service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: fullOn.version });
    expect(withBlock.version).toBe(fullOn.version);
    expect(parseBody(withBlock).skill_references.files).toHaveLength(2);
    // The compaction / full path of the disabled run never carries it either.
    expect(parseBody(await prepare(off.service, 'recon-1', { messageID: 'm2', placement: 'chat.message' })).skill_references).toBeUndefined();
    expect(off.service.audit.filter(a => a.op === 'context.presented').every(a => (a.detail as any).skill_references === undefined)).toBe(true);
  });

  it('presence of the block never changes the projection version (same state, with and without)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    await load(service, 'recon-1', 'synth-small');
    const withBlock = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    const without = await prepare(service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(parseBody(withBlock).skill_references).toBeDefined();
    expect(parseBody(without).skill_references).toBeUndefined();
    expect(withBlock.version).toBe(without.version);
  });

  it('reference role: block after load, supplement on an unchanged version, once, never in compaction text', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    const full = await prepare(service, 'ref-x1', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(full).skill_references).toBeUndefined();
    await load(service, 'ref-x1', 'synth-small');
    const res = await prepare(service, 'ref-x1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(res.version).toBe(full.version);
    expect(res.supplement).toBe(true);
    expect(parseBody(res)).toMatchObject({ mode: 'delta', base_version: full.version });
    expect(parseBody(res).method_index).toBeUndefined();
    expect(parseBody(res).skill_references.files.map((f: any) => f.file)).toEqual(['a-first.md', 'b-second.md']);
    await service.handle('ref-x1', 'model.call', {
      agent: 'reference', provider: 'stub', model: 'scripted', messageID: 'm2',
      contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }]
    });
    expect(presentedDetail(service, 'ref-x1').skill_references).toMatchObject({ count: 2 });
    await expect(prepare(service, 'ref-x1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });

    const compact = parseBody(await prepare(service, 'ref-x1', { placement: 'compacting' }));
    expect(compact.skill_references).toBeUndefined();
    const after = parseBody(await prepare(service, 'ref-x1', { messageID: 'm3', placement: 'chat.message' }));
    expect(after.skill_references.files).toHaveLength(2);
  });

  it('reads reference bodies once per run (cached at load; later file edits are not picked up)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    await load(service, 'recon-1', 'synth-small');
    await (service as any).skillReferenceFiles('synth-small');
    writeFileSync(join(skillRoot, 'synth-small', 'references', 'a-first.md'), 'changed after load\n');
    const body = parseBody(await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' }));
    expect(body.skill_references.files[0].content).toBe(small['a-first.md']);
  });
});

describe('Suite F: dispatch-named skill_references (closed-set file names, per-file delivery)', () => {
  // Mirrors the shape that motivated the change: 8 files, 7 KB each (56 KB > 24 KB); the first three alone nearly fill the cap.
  const eight = eightReferences;
  const loadQuiet = recordSkillLoad;
  const dispatchText = recordDispatchText;
  const files = (res: any) => parseBody(res).skill_references?.files?.map((f: any) => `${f.name}/${f.file}`);
  const next = (service: ControlService, session: string, visible: string, n: string) =>
    prepare(service, session, { placement: 'tool.execute.after', callID: n, visibleVersion: visible });

  it('matchDispatchReferenceNames is a strict closed-set, boundary-checked match in order of first appearance', () => {
    const refs = ['auth', 'auth-jwt', 'template-and-expression', 'xxe-and-xml-parsers', 'a.b'];
    expect(matchDispatchReferenceNames('see xxe-and-xml-parsers then template-and-expression.md', refs)).toEqual(['xxe-and-xml-parsers', 'template-and-expression']);
    // Part-of-a-longer-name never matches.
    expect(matchDispatchReferenceNames('auth-jwt-extra, myauth, auth_x, 2template-and-expression', refs)).toEqual([]);
    expect(matchDispatchReferenceNames('use auth-jwt, not auth.', refs)).toEqual(['auth-jwt', 'auth']);
    // `.md` suffix, path prefix and sentence punctuation are fine; unknown names and traversal strings are ignored; repeats de-duplicated.
    expect(matchDispatchReferenceNames('read references/auth-jwt.md, (auth-jwt) and `auth-jwt`', refs)).toEqual(['auth-jwt']);
    expect(matchDispatchReferenceNames('../../etc/passwd references/../secret.md nothing-here', refs)).toEqual([]);
    expect(matchDispatchReferenceNames('a.b', refs)).toEqual(['a.b']);
    expect(matchDispatchReferenceNames('axb', refs)).toEqual([]);
    expect(matchDispatchReferenceNames('', refs)).toEqual([]);
  });

  it('assembleSkillReferences reports delivered files and lists the unnamed rest after the targeted files', () => {
    const f = (file: string, bytes: number) => ({ file, bytes, content: 'x'.repeat(bytes) });
    const out = assembleSkillReferences([{ name: 's', files: [f('b.md', 10)], listed: [f('a.md', 5), f('c.md', 5)], targeted: true }])!;
    expect(out.block.files.map(x => x.file)).toEqual(['b.md']);
    expect(out.block.preamble).toBeUndefined();
    expect(out.block.remaining).toBe('remaining: s/a.md, s/c.md');
    expect(out).toMatchObject({ count: 1, bytes: 10, targeted: true, delivered: [{ name: 's', file: 'b.md', trigger: 'load' }] });
    expect(assembleSkillReferences([{ name: 's', files: [f('a.md', 5)] }])!.targeted).toBe(false);
    // A dispatch-triggered group adds the fixed preamble and marks its delivered files.
    const dispatch = assembleSkillReferences([{ name: 's', files: [f('n.md', 5)], targeted: true, trigger: 'dispatch' }])!;
    expect(dispatch.block.preamble).toContain('SKILL.md');
    expect(dispatch.delivered).toEqual([{ name: 's', file: 'n.md', trigger: 'dispatch' }]);
  });

  it('delivers only the named file when it sits beyond the alphabetical 24 KB prefix; the other 7 are listed', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'Please check the template-and-expression reference for this question.');
    loadQuiet(service, 'recon-1', 'synth-web');
    const res = await next(service, 'recon-1', full.version, 'c1');
    expect(res.supplement).toBe(true);
    expect(res.version).toBe(full.version);
    expect(files(res)).toEqual(['synth-web/template-and-expression.md']);
    expect(parseBody(res).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    await service.handle('recon-1', 'model.call', { agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references)
      .toEqual({ count: 1, bytes: 7000, targeted: true, files: ['synth-web/template-and-expression.md'], triggers: ['load'] });
    // Nothing more once delivered, and no new naming means no re-send (model admission may move the version; the block never reappears).
    expect(parseBody(await next(service, 'recon-1', res.version, 'c2')).skill_references).toBeUndefined();
  });

  it('delivers several named files in order of appearance up to 24 KB and lists the overflow and the rest', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'solver-1', 'compare xxe-and-xml-parsers, ssrf-http.md, template-and-expression and injection');
    loadQuiet(service, 'solver-1', 'synth-web');
    const res = await next(service, 'solver-1', full.version, 'c1');
    const sent = parseBody(res).skill_references;
    expect(sent.files.map((f: any) => f.file)).toEqual(['xxe-and-xml-parsers.md', 'ssrf-http.md', 'template-and-expression.md']);
    expect(sent.files.reduce((n: number, f: any) => n + f.bytes, 0)).toBeLessThanOrEqual(24 * 1024);
    expect(sent.remaining).toBe('remaining: ' + ['injection', 'auth-jwt', 'deser', 'file-upload', 'node-client'].map(n => `synth-web/${n}.md`).join(', '));
    // The overflowed named file is not re-sent by itself on the next projection (no new dispatch naming it).
    await expect(next(service, 'solver-1', full.version, 'c2')).resolves.toEqual({ version: full.version, unchanged: true });
  });

  it('delivers dispatch-named files of a Skill the session never loaded (trigger dispatch, preamble, no fallback)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    writeSkill(skillRoot, 'synth-small', { 'a-first.md': 'alpha\n', 'b-second.md': 'beta\n' });
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'read template-and-expression and a-first');
    const res = await next(service, 'recon-1', full.version, 'c1');
    expect(res.supplement).toBe(true);
    // Dispatch groups follow loaded ones and run in installed (alphabetical) order; named files only, the unnamed rest listed.
    expect(files(res)).toEqual(['synth-small/a-first.md', 'synth-web/template-and-expression.md']);
    expect(parseBody(res).skill_references.preamble).toContain('SKILL.md');
    expect(parseBody(res).skill_references.remaining).toBe('remaining: synth-small/b-second.md, ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    await service.handle('recon-1', 'model.call', { agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references)
      .toEqual({ count: 2, bytes: Buffer.byteLength('alpha\n') + 7000, targeted: true, files: ['synth-small/a-first.md', 'synth-web/template-and-expression.md'], triggers: ['dispatch', 'dispatch'] });
    // No new naming: nothing more to send (the model call moves the version; the block never reappears).
    expect(parseBody(await next(service, 'recon-1', full.version, 'c2')).skill_references).toBeUndefined();
    // A Skill already dispatch-delivered never falls back to the alphabetical prefix when loaded afterwards: only fresh namings.
    loadQuiet(service, 'recon-1', 'synth-small');
    expect(parseBody(await next(service, 'recon-1', full.version, 'c3')).skill_references).toBeUndefined();
  });

  it('lists every file of a Skill over 24 KB (no alphabetical blind fill) when the dispatch names no reference file (r36)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'investigate the login flow; mention of auth, jwt and templates alone must not match');
    loadQuiet(service, 'recon-1', 'synth-web');
    const res = await next(service, 'recon-1', full.version, 'c1');
    expect(files(res)).toEqual([]);
    expect(parseBody(res).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    await service.handle('recon-1', 'model.call', { agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references).toEqual({ count: 0, bytes: 0, targeted: false, files: [], triggers: [] });
  });

  it('supplements a later-named file once after a resume dispatch, for both an alphabetical-prefix and a targeted first delivery', async () => {
    for (const first of ['', 'template-and-expression']) {
      const { skillRoot, service } = makeFixture();
      writeSkill(skillRoot, 'synth-web', eight());
      const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
      if (first) dispatchText(service, 'recon-1', `use ${first}`);
      loadQuiet(service, 'recon-1', 'synth-web');
      const a = await next(service, 'recon-1', full.version, 'c1');
      expect(files(a)).toEqual(first ? ['synth-web/template-and-expression.md'] : []);
      await expect(next(service, 'recon-1', full.version, 'c2')).resolves.toEqual({ version: full.version, unchanged: true });

      // A resume dispatch names a file that fell into `remaining` (and one already delivered): only the new file is sent, once, as a supplement.
      dispatchText(service, 'recon-1', `now also read ${first || 'auth-jwt'} and xxe-and-xml-parsers.md`);
      const b = await next(service, 'recon-1', full.version, 'c3');
      expect(b.supplement).toBe(true);
      expect(b.version).toBe(full.version);
      expect(parseBody(b).mode).toBe('delta');
      // r36: after an unnamed listing-only first delivery both named files are new; after a targeted one only the new file is.
      expect(files(b)).toEqual(first ? ['synth-web/xxe-and-xml-parsers.md'] : ['synth-web/auth-jwt.md', 'synth-web/xxe-and-xml-parsers.md']);
      await expect(next(service, 'recon-1', full.version, 'c4')).resolves.toEqual({ version: full.version, unchanged: true });
      // A resume that names nothing new sends nothing.
      dispatchText(service, 'recon-1', 'continue with the same files');
      await expect(next(service, 'recon-1', full.version, 'c5')).resolves.toEqual({ version: full.version, unchanged: true });
    }
  });

  it('re-sends after compaction from the accumulated namings, or the fallback when none exist', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'use xxe-and-xml-parsers');
    loadQuiet(service, 'recon-1', 'synth-web');
    expect(files(await next(service, 'recon-1', full.version, 'c1'))).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    dispatchText(service, 'recon-1', 'and template-and-expression');
    expect(files(await next(service, 'recon-1', full.version, 'c2'))).toEqual(['synth-web/template-and-expression.md']);

    expect(parseBody(await prepare(service, 'recon-1', { placement: 'compacting' })).skill_references).toBeUndefined();
    const after = await prepare(service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(parseBody(after).mode).toBe('full');
    expect(files(after)).toEqual(['synth-web/xxe-and-xml-parsers.md', 'synth-web/template-and-expression.md']);
    await expect(next(service, 'recon-1', after.version, 'c3')).resolves.toEqual({ version: after.version, unchanged: true });

    const nameless = makeFixture();
    writeSkill(nameless.skillRoot, 'synth-web', eight());
    const f2 = await prepare(nameless.service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    loadQuiet(nameless.service, 'recon-1', 'synth-web');
    const listed = await next(nameless.service, 'recon-1', f2.version, 'c1');
    expect(files(listed)).toEqual([]);
    expect(parseBody(listed).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    await prepare(nameless.service, 'recon-1', { placement: 'compacting' });
    const relisted = await prepare(nameless.service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(files(relisted)).toEqual([]);
    expect(parseBody(relisted).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
  });

  it('keeps dispatch namings per session and never delivers to coordinator, engineer or recovery-critic', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    const full2 = await prepare(service, 'recon-2', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'use xxe-and-xml-parsers');
    loadQuiet(service, 'recon-1', 'synth-web');
    loadQuiet(service, 'recon-2', 'synth-web');
    expect(files(await next(service, 'recon-1', full.version, 'c1'))).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    // The other session loaded the same Skill but was never told about that file: the r36 listing, not recon-1's naming.
    const other = await next(service, 'recon-2', full2.version, 'c1');
    expect(files(other)).toEqual([]);
    expect(parseBody(other).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    for (const id of ['root', 'engineer-1', 'critic-1']) {
      dispatchText(service, id, 'use xxe-and-xml-parsers');
      (service as any).sessionSkillLoads.set(id, { sessionID: id, challengeId: 'X', role: 'recon', skills: ['synth-web'], order: 99 });
      const f = await prepare(service, id, { messageID: `m-${id}`, placement: 'chat.message' });
      expect(parseBody(f).skill_references).toBeUndefined();
    }
  });

  it('collects dispatch text from the creating task call and from a task_id resume (real dispatch path)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const sessions: Record<string, { parentID: string; agent: string }> = { 'recon-new': { parentID: 'root', agent: 'recon' } };
    const client = (service as any).options.client;
    client.session.get = async ({ sessionID }: any) => ({ data: { id: sessionID, ...sessions[sessionID] } });
    client.session.messages = async ({ sessionID }: any) => ({ data: sessionID === 'root'
      ? [{ info: { id: 'd', sessionID: 'root', role: 'user' }, parts: service.audit.filter(r => r.op === 'dispatch.register').map(r => ({ type: 'tool', tool: 'task', callID: (r.detail as any).callID, state: { metadata: { sessionId: 'recon-new' } } })) }]
      : [] });
    await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { challenge: 'X', role: 'recon' } });
    await service.handle('root', 'tool.before', { tool: 'task', callID: 'create-1', args: { subagent_type: 'recon', description: 'dispatch', prompt: 'Start with references/template-and-expression.md' } });
    await service.handle('root', 'tool.after', { tool: 'task', callID: 'create-1', metadata: { sessionId: 'recon-new' } });
    await service.handle('recon-new', 'chat.message', { agent: 'recon' });
    expect((service as any).dispatchTexts.get('recon-new').map((t: any) => t.text).join('\n')).toContain('template-and-expression.md');

    const first = await prepare(service, 'recon-new', { messageID: 'm1', placement: 'chat.message' });
    // The creating task already named the file: the first projection delivers it without any skill load (trigger dispatch).
    expect(files(first)).toEqual(['synth-web/template-and-expression.md']);
    expect(parseBody(first).skill_references.preamble).toContain('SKILL.md');
    // A real skill load of the same Skill afterwards adds nothing: the dispatch delivery already covered its named file
    // (the load tool event moves the version; the delta carries no block).
    await service.handle('recon-new', 'process.event', { part: { type: 'tool', sessionID: 'recon-new', messageID: 'mm', callID: 'sk1', tool: 'skill', state: { status: 'completed', input: { name: 'synth-web' }, output: 'loaded' } } });
    expect(parseBody(await next(service, 'recon-new', first.version, 'c1')).skill_references).toBeUndefined();

    await service.handle('root', 'tool.after', { tool: 'task', callID: 'create-1', metadata: { parentSessionId: 'root', sessionId: 'recon-new' } });
    for (const e of (service as any).executions.values()) if (e.childID === 'recon-new') e.state = 'completed';
    await service.handle('root', 'tool.before', { tool: 'task', callID: 'resume-1', args: { subagent_type: 'recon', task_id: 'recon-new', prompt: 'Next, xxe-and-xml-parsers' } });
    const b = await next(service, 'recon-new', first.version, 'c2');
    expect(files(b)).toEqual(['synth-web/xxe-and-xml-parsers.md']);
  });
});

describe('r36 A1: unnamed load/peer reference delivery', () => {
  const makeFixture = () => createSolverRefsFixture(cleanup);
  const EIGHT = EIGHT_REFERENCE_NAMES;
  const eight = eightReferences;
  const sized = sizedReference;
  const SMALL = { 'a-first.md': 'alpha body\n', 'b-second.md': 'beta body\n' };
  const body = parseBody;
  const files = (res: any) => (res?.text ? body(res).skill_references?.files?.map((f: any) => `${f.name}/${f.file}`) : undefined);
  const loadQuiet = recordSkillLoad;
  const dispatchText = recordDispatchText;
  const admit = (service: ControlService, session: string, res: any, messageID: string) =>
    service.handle(session, 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID,
      contextDeliveries: [res.callID ? { version: res.version, placement: res.placement, callID: res.callID } : { version: res.version, placement: 'chat.message', messageID }] });
  /** First full projection of a session (admitted separately, so its presentation is an audit fact). */
  const firstFull = (service: ControlService, session: string, messageID = `m-${session}`) => prepare(service, session, { messageID, placement: 'chat.message' });
  const lastPresented = lastPresentedDetail;
  const redirect = (call: ReturnType<typeof createSolverRefsFixture>['call'], challenge: string) =>
    call('root', 'progress.note', { stage: 'strategy', route: 'redirect', summary: 'synthetic redirect', challenge });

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

// ---- r24 / r34: challenge.assign and progress.read undelivered_skill_refs ----
// r24 (role-review design §3.7, extending §3.5/§3.6): challenge.assign undelivered_skill_refs is the per-challenge set difference of installed
// reference files minus presented `skill/ref.md` keys, re-triggered after the first visible workbook entry and after an applicable Critic note or
// Coordinator redirect. r34: progress.read carries the same per-challenge hint.
const ALL = ['a-only', 'shared — Note A.', 'shared — Note B.'];

function undeliveredFixture(ids: readonly string[] = ['X', 'Y'], {context = {} as Record<string, unknown>, critic: bindCritic = true} = {}) {
  const root = cleanup.tempDir('r24-');
  const skillRoot = join(root, 'skills');
  writeSkill(skillRoot, 'skill-a', {'a-only.md': notedReference('a-only', ''), 'shared.md': notedReference('shared', 'Note A.')}, SYNTH_METHOD);
  writeSkill(skillRoot, 'skill-b', {'shared.md': notedReference('shared', 'Note B.')}, SYNTH_METHOD);
  const materials = join(root, 'workspace/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); cleanup.register(() => store.close());
  const service = new ControlService({client: stubClient() as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot, context: context as never,
    expiresAt: Date.now() + 30 * 60000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
    challenges: ids.map(id => ({id, title: null, target: null, reachability: null, materials: [], materialsDir: materials}))});
  cleanup.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const id of ids) {
    const recon = `recon-${id}`;
    service.bindings.set(recon, {sessionID: recon, role: 'recon', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: id});
    (service as any).executions.set(`ex-${recon}`, {ref: `ex-${recon}`, childID: recon, role: 'recon', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: {status: 'conflict'}});
  }
  if (bindCritic) service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (challenge: string, text = `synthetic fact on ${challenge}`) => call(`recon-${challenge}`, 'recon.note', {slot: 'facts', text});
  const directNote = (challenge: string) => store.note({run: 'A', challenge, session: `recon-${challenge}`, role: 'recon', call: `d${++n}`, message: `m${n}`}, {slot: 'facts', text: 'direct synthetic fact'}, () => true);
  const assign = async (challenge: string, role = 'domain-solver') => { await call('root', 'challenge.unassign', {role}); return call('root', 'challenge.assign', {role, challenge}); };
  const refs = async (challenge: string) => (await assign(challenge)).undelivered_skill_refs as string[] | undefined;
  const record = (session: string, op: string, detail: Record<string, unknown>) => (service as any).record(session, op, true, undefined, detail);
  /** A synthetic presented projection audit record carrying a skill_references summary. */
  const present = (challenge: string, skillReferences: Record<string, unknown>) => record(`recon-${challenge}`, 'context.presented', {challenge, delivery: 'model_request', skill_references: skillReferences});
  const presentFiles = (challenge: string, ...files: string[]) => present(challenge, {count: files.length, files});
  let extra = 0;
  /** Presents a fresh synthetic key that is not an installed reference: advances delivery without touching the installed difference. */
  const presentFresh = (challenge: string) => presentFiles(challenge, `synthetic/extra-${++extra}.md`);
  const critic = (args: Record<string, unknown> = {}) => call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic review', ...args});
  const redirect = (args: Record<string, unknown> = {}) => call('root', 'progress.note', {stage: 'strategy', route: 'redirect', summary: 'synthetic redirect', ...args});
  const progress = () => call('root', 'progress.read', {});
  return {service, store, call, note, directNote, assign, refs, record, present, presentFiles, presentFresh, critic, redirect, progress};
}

describe('r24 §1: file identity and capacity edges', () => {
  it('keys deliveries by skill/ref.md, so the same base name in another Skill stays undelivered', async () => {
    const {note, refs, presentFiles, critic} = undeliveredFixture();
    await note('X');
    expect(await refs('X')).toEqual(ALL);
    presentFiles('X', 'skill-a/shared.md');
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['a-only', 'shared — Note B.']);
  });

  it('a zero-file block (first file over the cap) or a repeated key never advances delivery; one new file stops the hint', async () => {
    const {note, refs, present, presentFiles, critic} = undeliveredFixture();
    await note('X');
    present('X', {count: 0, bytes: 0, files: [], remaining: ['skill-a/a-only.md']});
    expect(await refs('X')).toEqual(ALL);
    presentFiles('X', 'skill-a/a-only.md');
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
    presentFiles('X', 'skill-a/a-only.md');
    present('X', {count: 0, files: []});
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
    presentFiles('X', 'skill-a/a-only.md', 'skill-b/shared.md');
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['shared — Note A.']);
  });

  it('a legacy block without files counts as a delivery of unknown files: no re-trigger without a pivot, re-trigger after one', async () => {
    const {note, refs, present, critic} = undeliveredFixture();
    await note('X');
    present('X', {count: 1});
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(ALL);
    present('X', {count: 1});
    expect(await refs('X')).toBeUndefined();
  });

  it('a real presented projection records skill/ref.md keys and drives the difference; prepared but not presented does not', async () => {
    const {service, note, refs, critic} = undeliveredFixture();
    await note('X');
    (service as any).recordCompletedSkill(service.bindings.get('recon-X'), 'skill-a');
    const prepared = await service.handle('recon-X', 'context.prepare', {messageID: 'p1', placement: 'chat.message'}) as any;
    expect(prepared.text).toContain('skill_references');
    expect(await refs('X')).toEqual(ALL);
    await service.handle('recon-X', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'p1', contextDeliveries: [{version: prepared.version, placement: 'chat.message', messageID: 'p1'}]});
    const presented = service.audit.filter(a => a.op === 'context.presented' && (a.detail as any).skill_references).map(a => (a.detail as any).skill_references.files);
    expect(presented).toEqual([['skill-a/a-only.md', 'skill-a/shared.md']]);
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['shared — Note B.']);
  });
});

describe('r24 §2: workbook age from three write paths', () => {
  it('host recon.note: a delivery before the first workbook entry re-triggers with the remaining difference; a newer file stops it', async () => {
    const {note, refs, presentFiles} = undeliveredFixture();
    presentFiles('X', 'skill-a/a-only.md');
    expect(await refs('X')).toBeUndefined();
    await note('X');
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
    presentFiles('X', 'skill-b/shared.md');
    expect(await refs('X')).toBeUndefined();
  });

  it('direct store writes leave no visible workbook entry: an earlier delivery is not read as (b); (a) and (c) still apply', async () => {
    const {directNote, refs, presentFiles, critic} = undeliveredFixture();
    directNote('Y');
    expect(await refs('Y')).toEqual(ALL);
    presentFiles('X', 'skill-a/a-only.md');
    directNote('X');
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
  });

  it('mixed: the first visible workbook.entry dates the workbook even after a direct store write', async () => {
    const {note, directNote, refs, presentFiles} = undeliveredFixture();
    directNote('X');
    presentFiles('X', 'skill-a/a-only.md');
    expect(await refs('X')).toBeUndefined();
    await note('X');
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
    presentFiles('X', 'skill-a/shared.md');
    await note('X', 'second visible fact');
    expect(await refs('X')).toBeUndefined();
  });
});

describe('r24 §3: per-challenge attribution and an invalid null challenge', () => {
  it('Critic notes re-trigger their named challenge only (continue or redirect); an unnamed Critic note re-triggers both', async () => {
    const {note, refs, presentFresh, critic} = undeliveredFixture();
    await note('X'); await note('Y');
    presentFresh('X'); presentFresh('Y');
    expect([await refs('X'), await refs('Y')]).toEqual([undefined, undefined]);
    await critic({challenge: 'X'});
    expect([await refs('X'), await refs('Y')]).toEqual([ALL, undefined]);
    presentFresh('X');
    await critic({challenge: 'Y', route: 'redirect'});
    expect([await refs('X'), await refs('Y')]).toEqual([undefined, ALL]);
    presentFresh('Y');
    await critic();
    expect([await refs('X'), await refs('Y')]).toEqual([ALL, ALL]);
  });

  it('Coordinator redirect: named re-triggers that challenge; unnamed applies only in a single-challenge run', async () => {
    const two = undeliveredFixture();
    await two.note('X'); await two.note('Y');
    two.presentFresh('X'); two.presentFresh('Y');
    await two.redirect({challenge: 'X'});
    expect([await two.refs('X'), await two.refs('Y')]).toEqual([ALL, undefined]);
    two.presentFresh('X');
    await two.redirect();
    expect([await two.refs('X'), await two.refs('Y')]).toEqual([undefined, undefined]);
    // A continue route from the Coordinator is not a pivot.
    await two.call('root', 'progress.note', {stage: 'strategy', route: 'continue', summary: 'synthetic continue', challenge: 'Y'});
    expect(await two.refs('Y')).toBeUndefined();

    const one = undeliveredFixture(['X']);
    await one.note('X');
    one.presentFresh('X');
    expect(await one.refs('X')).toBeUndefined();
    await one.redirect();
    expect(await one.refs('X')).toEqual(ALL);
  });

  it('a legacy record with challenge: null is never a wildcard, for Critic notes or Coordinator redirects, single or multi challenge', async () => {
    for (const ids of [['X', 'Y'], ['X']]) {
      const f = undeliveredFixture(ids);
      for (const id of ids) { await f.note(id); f.presentFresh(id); }
      f.record('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'legacy', challenge: null});
      f.record('root', 'progress.note', {stage: 'strategy', route: 'redirect', summary: 'legacy', challenge: null});
      for (const id of ids) expect(await f.refs(id)).toBeUndefined();
    }
  });
});

describe('r24 §4: commit and fault tolerance', () => {
  it('a failed installed-skill read still commits the assign and folds into no hint', async () => {
    const {service, note, assign} = undeliveredFixture();
    await note('X');
    vi.spyOn(service as any, 'getInstalledSkills').mockRejectedValue(new Error('synthetic unreadable skill root'));
    expect(await assign('X')).toEqual({challenge: 'X'});
    expect((service as any).declarations.get('root')?.get('domain-solver')).toBe('X');
    expect(service.audit.filter(a => a.op === 'assign' && a.allow).at(-1)?.detail).toMatchObject({role: 'domain-solver', challenge: 'X'});
  });

  it('once every installed file was presented, a Critic note adds no hint, while a Coordinator redirect resets deliveredFiles for that challenge only', async () => {
    const {note, assign, presentFiles, critic, redirect} = undeliveredFixture();
    await note('X');
    await note('Y');
    presentFiles('X', 'skill-a/a-only.md', 'skill-a/shared.md', 'skill-b/shared.md');
    presentFiles('Y', 'skill-a/a-only.md', 'skill-a/shared.md', 'skill-b/shared.md');
    await critic({challenge: 'X'});
    expect(await assign('X')).toEqual({challenge: 'X'});
    await redirect({challenge: 'X'});
    expect(await assign('X')).toEqual({challenge: 'X', undelivered_skill_refs: ALL});
    expect(await assign('Y')).toEqual({challenge: 'Y'});
    presentFiles('X', 'skill-a/a-only.md');
    expect(await assign('X')).toEqual({challenge: 'X'});
  });

  it('other roles never carry the hint', async () => {
    const {note, assign} = undeliveredFixture();
    await note('X');
    expect(await assign('X', 'recon')).toEqual({challenge: 'X'});
  });
});

// ---- r21 §2: challenge.assign undelivered_skill_refs ----
function assignHintFixture(context: Record<string, unknown> = {}) {
  const root = cleanup.tempDir('r21-');
  const skillRoot = join(root, 'skills');
  writeSkill(skillRoot, 'synth-method', {'a-noted.md': '---\ndescription: Synthetic usage note.\n---\n# A\n', 'b-plain.md': '# B\nplain body\n'}, SYNTH_METHOD);
  const materials = join(root, 'workspace/X/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); cleanup.register(() => store.close());
  const service = new ControlService({client: stubClient() as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot, context: context as never,
    expiresAt: Date.now() + 30 * 60000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
    challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  cleanup.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, role, challenge] of [['recon-x', 'recon', 'X'], ['solver-x', 'domain-solver', 'X'], ['recon-y', 'recon', 'Y'], ['solver-y', 'domain-solver', 'Y']] as const) {
    service.bindings.set(id, {sessionID: id, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: challenge});
    // Solver sessions carry no running execution, so a new domain-solver assign is not refused by the one-solver slot.
    if (role !== 'domain-solver') (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  // Each assign starts from a cleared declaration, like a Coordinator re-declaring before another dispatch.
  const assign = async (role: string, challenge: string) => { await call('root', 'challenge.unassign', {role}); return call('root', 'challenge.assign', {role, challenge}); };
  return {service, store, call, note, assign};
}
const REFS = ['a-noted — Synthetic usage note.', 'b-plain'];

describe('r21 §2: challenge.assign undelivered_skill_refs', () => {
  it('is absent on an empty workbook, present for domain-solver once entries exist, never for other roles', async () => {
    const {assign, note} = assignHintFixture();
    expect(await assign('domain-solver', 'X')).toEqual({challenge: 'X'});
    await note('recon-x', {slot: 'facts', text: 'synthetic fact on X'});
    expect(await assign('domain-solver', 'X')).toEqual({challenge: 'X', undelivered_skill_refs: REFS});
    expect(await assign('recon', 'X')).toEqual({challenge: 'X'});
    await note('solver-x', {slot: 'candidate', text: 'synthetic candidate'});
    expect(await assign('engineer', 'X')).toEqual({challenge: 'X'});
  });

  it('stops once a working-role projection of that challenge carried skill_references; other challenges stay independent', async () => {
    const {service, assign, note} = assignHintFixture();
    await note('recon-x', {slot: 'facts', text: 'synthetic fact on X'});
    await note('recon-y', {slot: 'facts', text: 'synthetic fact on Y'});
    const full = await service.handle('recon-x', 'context.prepare', {messageID: 'p1', placement: 'chat.message'}) as any;
    // Delivered without a presented skill_references block: still undelivered.
    await service.handle('recon-x', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'p1', contextDeliveries: [{version: full.version, placement: 'chat.message', messageID: 'p1'}]});
    expect((await assign('domain-solver', 'X')).undelivered_skill_refs).toEqual(REFS);
    (service as any).recordCompletedSkill(service.bindings.get('recon-x'), 'synth-method');
    const withRefs = await service.handle('recon-x', 'context.prepare', {placement: 'tool.execute.after', callID: 'k1', visibleVersion: full.version}) as any;
    expect(withRefs.text).toContain('skill_references');
    // Prepared but not yet presented: still undelivered.
    expect((await assign('domain-solver', 'X')).undelivered_skill_refs).toEqual(REFS);
    await service.handle('recon-x', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'p2', contextDeliveries: [{version: withRefs.version, placement: 'tool.execute.after', callID: 'k1'}]});
    expect(service.audit.some(a => a.op === 'context.presented' && (a.detail as any).challenge === 'X' && (a.detail as any).skill_references)).toBe(true);
    expect(await assign('domain-solver', 'X')).toEqual({challenge: 'X'});
    expect(await assign('domain-solver', 'Y')).toEqual({challenge: 'Y', undelivered_skill_refs: REFS});
  });

  it('is off when methodIndex, skillReferences or workbook is disabled, and an assign refusal is unchanged', async () => {
    for (const context of [{methodIndex: false}, {skillReferences: false}, {workbook: false}]) {
      const {assign, store} = assignHintFixture(context);
      store.note({run: 'A', challenge: 'X', session: 'recon-x', role: 'recon', call: 'seed', message: 'm0'}, {slot: 'facts', text: 'seed fact'}, () => true);
      expect(await assign('domain-solver', 'X')).toEqual({challenge: 'X'});
    }
    const {assign} = assignHintFixture();
    await expect(assign('domain-solver', 'Z')).rejects.toThrow(/^denied/);
  });
});

describe('r34 P2: progress.read undeliveredSkillRefs', () => {
  // r34 used the same synthetic skills without a bound Critic session.
  const fixture = ({context = {} as Record<string, unknown>} = {}) => undeliveredFixture(['X', 'Y'], {context, critic: false});
  it('lists undelivered references per challenge once workbook entries exist, and clears once a presented projection delivers them', async () => {
    const {note, progress, presentFiles} = fixture();
    expect(await progress()).not.toHaveProperty('undeliveredSkillRefs');
    await note('X');
    expect((await progress()).undeliveredSkillRefs).toEqual({X: ALL});
    await note('Y');
    expect((await progress()).undeliveredSkillRefs).toEqual({X: ALL, Y: ALL});
    presentFiles('X', 'skill-a/a-only.md');
    expect((await progress()).undeliveredSkillRefs).toEqual({Y: ALL});
    presentFiles('Y', 'skill-a/a-only.md', 'skill-a/shared.md', 'skill-b/shared.md');
    expect(await progress()).not.toHaveProperty('undeliveredSkillRefs');
  });

  it('matches the challenge.assign hint for the same challenge, and leaves challenge.assign unchanged', async () => {
    const {note, call, progress, presentFiles} = fixture();
    const assign = async (challenge: string) => { await call('root', 'challenge.unassign', {role: 'domain-solver'}); return call('root', 'challenge.assign', {role: 'domain-solver', challenge}); };
    await note('X');
    presentFiles('X', 'skill-a/shared.md');
    // A delivery after the first workbook entry suppresses both hints until a pivot.
    expect(await progress()).not.toHaveProperty('undeliveredSkillRefs');
    expect((await assign('X')).undelivered_skill_refs).toBeUndefined();
    await call('root', 'progress.note', {stage: 'strategy', route: 'redirect', summary: 'synthetic redirect', challenge: 'X'});
    const assigned = (await assign('X')).undelivered_skill_refs;
    expect(assigned).toEqual(ALL);
    expect((await progress()).undeliveredSkillRefs).toEqual({X: assigned});
  });

  it('omits the field when skillReferences is off, even with workbook entries and nothing delivered', async () => {
    const {note, progress} = fixture({context: {skillReferences: false}});
    await note('X');
    expect(await progress()).not.toHaveProperty('undeliveredSkillRefs');
  });
});
