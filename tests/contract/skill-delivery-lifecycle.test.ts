import { describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import type { ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { makeControlFixture } from './helpers/dispatch-control-fixture.js';
import { createMethodIndexFixture, eightReferences, nativeSkillLoad, recordDispatchText, recordSkillLoad, writeSkill } from './helpers/skill-fixtures.js';
import { bindWorking, createStubService, materialsIn, sharedChallenges, storeIn } from './helpers/bound-service.js';
import { prepareContext as prepare, parseResult as parseBody } from './helpers/control-service-harness.js';
import { internalsOf } from './helpers/control-service-internals.js';

// Skill delivery lifecycle (V17-P4): dispatch-triggered delivery without a load (method-index Suite G), peer-triggered delivery from a
// same-challenge working-role load (Suite H), and MVP-1 §2.2.4 three-stage skill_references delivery with the post-redirect hint reset.
// Synthetic skills and offline services only; no target service, no model.

// Per-case cleanup registry (V17 §4); spies are restored after every case.
const cleanup = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });
const makeFixture = (opts?: { context?: Partial<ContextSettings> }) => createMethodIndexFixture(cleanup, opts);
const eight = eightReferences;
const loadQuiet = recordSkillLoad;
const dispatchText = recordDispatchText;
const files = (res: any) => parseBody(res).skill_references?.files?.map((f: any) => `${f.name}/${f.file}`);
const next = (service: ControlService, session: string, visible: string, n: string) =>
  prepare(service, session, { placement: 'tool.execute.after', callID: n, visibleVersion: visible });

describe('Suite G: dispatch-triggered delivery without a skill load (r10 discretionary-gate fix)', () => {
  it('dispatch deliveries never enter sessionSkillLoads or prior_skills', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'use xxe-and-xml-parsers');
    expect(files(await next(service, 'recon-1', full.version, 'c1'))).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    expect(internalsOf(service).skills['sessionSkillLoads'].size).toBe(0);
    // A later same-challenge same-role session still gets no prior_skills: nothing was ever loaded.
    const first2 = await prepare(service, 'recon-2', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(first2).prior_skills).toBeUndefined();
  });
});

describe('Suite H: peer-triggered delivery from a same-challenge working-role load (r12 relay fix)', () => {
  it('peer load plus the receiving session naming a file stays targeted (load-path rules); a self-load keeps trigger load', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    writeSkill(skillRoot, 'synth-other', { 'z.md': 'zeta\n' });
    const solverFull = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'solver-1', 'use xxe-and-xml-parsers');
    loadQuiet(service, 'ref-x1', 'synth-web');
    const res = await next(service, 'solver-1', solverFull.version, 'c1');
    expect(files(res)).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    await service.handle('solver-1', 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references).toMatchObject({ targeted: true, triggers: ['peer'] });
    // The session itself loads the same Skill afterwards: nothing new arrives (supplement path, no fallback re-delivery).
    loadQuiet(service, 'solver-1', 'synth-web');
    expect(parseBody(await next(service, 'solver-1', solverFull.version, 'c2')).skill_references).toBeUndefined();
    // A different Skill loaded by the session itself still arrives with trigger load.
    loadQuiet(service, 'solver-1', 'synth-other');
    const res2 = await next(service, 'solver-1', solverFull.version, 'c3');
    expect(files(res2)).toEqual(['synth-other/z.md']);
    await service.handle('solver-1', 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm3', contextDeliveries: [{ version: res2.version, placement: 'tool.execute.after', callID: 'c3' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references.triggers).toEqual(['load']);
  });

  it('peer loads stay per challenge and never reach coordinator, engineer or critic sessions', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const solverFull = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    // Y-challenge and non-working-role loads must not deliver to solver-1 (challenge X).
    loadQuiet(service, 'ref-y1', 'synth-web');
    loadQuiet(service, 'root', 'synth-web');
    loadQuiet(service, 'engineer-1', 'synth-web');
    loadQuiet(service, 'critic-1', 'synth-web');
    await expect(next(service, 'solver-1', solverFull.version, 'c1')).resolves.toEqual({ version: solverFull.version, unchanged: true });
    // The same challenge's recon load does.
    loadQuiet(service, 'recon-2', 'synth-web');
    const relayed = await next(service, 'solver-1', solverFull.version, 'c2');
    expect(files(relayed)).toEqual([]);
    expect(parseBody(relayed).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
  });
});

describe('observed-only loads: coordinator and static-analyst are signalled, never relayed', () => {
  const signals = (service: ControlService, session: string) => service.audit.filter(a => a.op === 'knowledge.signal' && a.sessionID === session).map(a => a.detail);
  const delivered = async (service: ControlService, session: string, messageID: string) => parseBody(await prepare(service, session, { messageID, placement: 'chat.message' })).skill_references;

  it('a coordinator load in a single-challenge run is signalled once but never reaches the solver, the analyst or itself as references', async () => {
    const root = cleanup.tempDir('observed-');
    const skillRoot = join(root, 'skills');
    writeSkill(skillRoot, 'synth-web', eight());
    const store = storeIn(cleanup, root);
    const service = createStubService(root, { experienceStore: store, skillRoot, expiresAt: Date.now() + 60_000,
      budget: { maxModelCalls: 50, maxObservableTokens: 10_000, maxToolJobs: 3, allowParallelStaticAnalysis: true }, challenges: sharedChallenges(materialsIn(root), ['X']) });
    cleanup.register(() => service.stopAll('test'));
    service.bindRoot('root');
    bindWorking(service, 'solver-1', 'domain-solver', 'X');
    bindWorking(service, 'analyst-1', 'static-analyst', 'X');
    store.note({ run: 'A', challenge: 'X', session: 'solver-1', role: 'domain-solver', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);

    // The real tool path: admission, completion, then the duplicate native event of the same call.
    await service.handle('root', 'tool.before', { tool: 'skill', callID: 'sk1', args: { name: 'synth-web' } });
    await service.handle('root', 'tool.after', { tool: 'skill', callID: 'sk1', metadata: {}, output: 'loaded' });
    await nativeSkillLoad(service, 'root', 'synth-web', 'sk1');
    expect(signals(service, 'root')).toEqual([{ tool: 'skill', name: 'synth-web' }]);
    expect(internalsOf(service).skills['sessionSkillLoads'].size).toBe(0);
    for (const session of ['solver-1', 'analyst-1', 'root']) expect(await delivered(service, session, `m-${session}`), session).toBeUndefined();
    expect(parseBody(await prepare(service, 'solver-1', { messageID: 'm2', placement: 'chat.message' })).prior_skills).toBeUndefined();

    // A solver load is a peer source for the other working roles; the analyst still receives nothing from it.
    await nativeSkillLoad(service, 'solver-1', 'synth-web', 'sk2');
    await nativeSkillLoad(service, 'analyst-1', 'synth-web', 'sk3');
    expect(signals(service, 'analyst-1')).toEqual([{ tool: 'skill', name: 'synth-web' }]);
    expect(await delivered(service, 'analyst-1', 'm-analyst-2')).toBeUndefined();
    expect([...internalsOf(service).skills['sessionSkillLoads'].keys()]).toEqual(['solver-1']);
  });
});

// ---- MVP-1 §2.2.4 (moved from mvp1-audit-fixes in V17-P4) ----

describe('MVP-1 §2.2.4: skill_references 3-stage delivery & post-redirect hint reset', () => {
  const skills = {
    'skill-alpha': {
      'guide-one': '# Guide One\nfirst body\n',
      'guide-two': '---\ndescription: Use when second method applies\n---\n# Guide Two\nsecond body\n'
    }
  };

  it('tracks pending -> committed across failed model.call, direct retry, aborted prepare, parallel prepares & compacting', async () => {
    const { service, dispatch, callTool } = await makeControlFixture(cleanup, { withSkills: skills });
    await dispatch('solver-1', 'domain-solver', 'X', { description: 'Read guide-one' });

    // Initial full context prepares skill_references into pending (not committed yet).
    const prep1 = await service.handle('solver-1', 'context.prepare', { placement: 'chat.message', messageID: 'm1' }) as any;
    expect(JSON.parse(prep1.text.slice('[CTF investigation context]\n'.length)).skill_references.files.map((f: any) => f.file))
      .toEqual(['guide-one.md']);
    expect(internalsOf(service).skills['skillReferencesDelivered'].get('solver-1')).toBeUndefined();

    // Failed model.call clears pending so next context.prepare re-delivers.
    await expect(service.handle('solver-1', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm1',
      contextDeliveries: [{ version: prep1.version, placement: 'chat.message', messageID: 'm1' }]
    })).rejects.toThrow('denied: agent mismatch');

    const prep2 = await service.handle('solver-1', 'context.prepare', { placement: 'chat.message', messageID: 'm2' }) as any;
    expect(JSON.parse(prep2.text.slice('[CTF investigation context]\n'.length)).skill_references.files.map((f: any) => f.file))
      .toEqual(['guide-one.md']);

    // Direct plugin retry on failed model.call (without fresh context.prepare) still commits on valid admission.
    await expect(service.handle('solver-1', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2',
      contextDeliveries: [{ version: prep2.version, placement: 'chat.message', messageID: 'm2' }]
    })).rejects.toThrow('denied: agent mismatch');
    await service.handle('solver-1', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm2',
      contextDeliveries: [{ version: prep2.version, placement: 'chat.message', messageID: 'm2' }]
    });
    expect([...internalsOf(service).skills['skillReferencesDelivered'].get('solver-1')!.get('skill-alpha')!.files]).toEqual(['guide-one.md']);

    // Subsequent prepare (budget count delta, then same version) does not resend committed file.
    const delta1 = await service.handle('solver-1', 'context.prepare', {
      placement: 'tool.execute.after', callID: 'c1', visibleVersion: prep2.version
    }) as any;
    expect(JSON.parse(delta1.text.slice('[CTF investigation context]\n'.length)).skill_references).toBeUndefined();
    await expect(service.handle('solver-1', 'context.prepare', {
      placement: 'tool.execute.after', callID: 'c2', visibleVersion: delta1.version
    })).resolves.toEqual({ version: delta1.version, unchanged: true });

    await callTool('root', 'task.stop', { task_id: 'solver-1' });
    await dispatch('solver-2', 'domain-solver', 'X', { description: 'Use guide-one and guide-two' });

    // Pre-aborted signal rejects without mutating pending or committed.
    const aborted = new AbortController();
    aborted.abort();
    await expect(service.handle('solver-2', 'context.prepare', { placement: 'chat.message', messageID: 'm3' }, aborted.signal))
      .rejects.toThrow('denied: rpc abandoned');
    expect(internalsOf(service).skills['skillReferencesPending'].get('solver-2')).toBeUndefined();
    expect(internalsOf(service).skills['skillReferencesDelivered'].get('solver-2')).toBeUndefined();

    // Parallel tool.execute.after projections before model.call suppress duplicate assembly.
    const full2 = await service.handle('solver-2', 'context.prepare', { placement: 'chat.message', messageID: 'm3' }) as any;
    expect(JSON.parse(full2.text.slice('[CTF investigation context]\n'.length)).skill_references.files.map((f: any) => f.file))
      .toEqual(['guide-one.md', 'guide-two.md']);
    await expect(Promise.all([
      service.handle('solver-2', 'context.prepare', { placement: 'tool.execute.after', callID: 'p1', visibleVersion: full2.version }),
      service.handle('solver-2', 'context.prepare', { placement: 'tool.execute.after', callID: 'p2', visibleVersion: full2.version })
    ])).resolves.toEqual([
      { version: full2.version, unchanged: true },
      { version: full2.version, unchanged: true }
    ]);

    await service.handle('solver-2', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm3',
      contextDeliveries: [{ version: full2.version, placement: 'chat.message', messageID: 'm3' }]
    });

    // compacting clears both committed and pending and never marks delivery: 'compaction_context' as having delivered refs.
    const compact = await service.handle('solver-2', 'context.prepare', { placement: 'compacting' }) as any;
    expect(JSON.parse(compact.text.slice('[CTF investigation context]\n'.length)).skill_references).toBeUndefined();
    expect(internalsOf(service).skills['skillReferencesDelivered'].get('solver-2')).toBeUndefined();
    expect(internalsOf(service).skills['skillReferencesPending'].get('solver-2')).toBeUndefined();

    const afterCompact = await service.handle('solver-2', 'context.prepare', { placement: 'chat.message', messageID: 'm4' }) as any;
    expect(JSON.parse(afterCompact.text.slice('[CTF investigation context]\n'.length)).skill_references.files.map((f: any) => f.file))
      .toEqual(['guide-one.md', 'guide-two.md']);
  });

  it('resets undelivered_skill_refs after Coordinator redirect so Solver B receives full diff again', async () => {
    const { service, dispatch, callTool } = await makeControlFixture(cleanup, { withSkills: skills });
    await dispatch('solver-a', 'domain-solver', 'X', { description: 'Inspect guide-one' });

    const prepA = await service.handle('solver-a', 'context.prepare', { placement: 'chat.message', messageID: 'ma' }) as any;
    await service.handle('solver-a', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'ma',
      contextDeliveries: [{ version: prepA.version, placement: 'chat.message', messageID: 'ma' }]
    });
    // First workbook entry arrives after initial guide-one delivery (r24 trigger b: remaining guide-two surfaced).
    await callTool('solver-a', 'recon.note', { slot: 'facts', text: 'initial synthetic fact' });
    await callTool('root', 'task.stop', { task_id: 'solver-a' });

    const partialBefore = await callTool('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(partialBefore.undelivered_skill_refs).toEqual(['guide-two — Use when second method applies']);

    // Deliver guide-two in a second solver turn before Critic/redirect so all installed files were presented.
    await callTool('root', 'challenge.unassign', { role: 'domain-solver' });
    await dispatch('solver-a-2', 'domain-solver', 'X', { description: 'Inspect guide-two' });
    const prepA2 = await service.handle('solver-a-2', 'context.prepare', { placement: 'chat.message', messageID: 'ma2' }) as any;
    await service.handle('solver-a-2', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'ma2',
      contextDeliveries: [{ version: prepA2.version, placement: 'chat.message', messageID: 'ma2' }]
    });
    await callTool('root', 'task.stop', { task_id: 'solver-a-2' });

    const allDeliveredBefore = await callTool('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(allDeliveredBefore.undelivered_skill_refs).toBeUndefined();

    await callTool('root', 'progress.note', { stage: 'strategy', route: 'redirect', summary: 'pivot hypothesis', challenge: 'X' });
    await callTool('root', 'challenge.unassign', { role: 'domain-solver' });
    const afterRedirect = await callTool('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(afterRedirect.undelivered_skill_refs).toEqual(['guide-one', 'guide-two — Use when second method applies']);
  });
});
