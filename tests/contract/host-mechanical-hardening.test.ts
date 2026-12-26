import { describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { completionText, syncText } from '../../apps/pi-extension/src/display.js';
import { hardeningBudgetError } from '../../apps/cli/src/composition/releaseProfile.js';
import { classifyChildResult, type ChildMessage, type ChildSource } from '../../apps/launcher/src/child-result.js';
import { childTruncationFacts } from '../../apps/launcher/src/control/execution-facts.js';
import { type ControlService, familyFingerprint, type AuditRecord, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { MODEL_OUTPUT_LIMIT_LOW, outputLimitWarnings, rootContinuationTrigger } from '../../apps/launcher/src/launch.js';
import { modelUsageFinish, truncationStats } from '../../apps/launcher/src/model-reliability.js';
import { isPostCriticPending, ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';
import { classifyRootResult, trailingContinuableTurns } from '../../apps/launcher/src/root-result.js';
import { provenanceTier } from '../../apps/launcher/src/workbook.js';
import { validateWorkspaceArgsShape } from '../../apps/launcher/src/workspace-tools.js';
import { createControlHarness, buildControlService } from './helpers/control-service-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { bindSession, bindWorking, createStubService, createToolCaller, materialsIn, sharedChallenges, storeIn } from './helpers/bound-service.js';
import { internalsOf, replaceInternal } from './helpers/control-service-internals.js';

// V18 WP-P1 host mechanical layer and the WP-P5 model/role-output parts: job reserve and per-execution job limit, child/root empty-length
// handling, call-family stagnation fingerprint, channel snapshot, stop readiness/gate, workspace path shape precheck, model.usage facts and
// role output caps. Synthetic data only; no model, no container, no network, no challenge material.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

const ROLES: ReadonlyArray<readonly [string, string, string | undefined]> = [
  ['recon-x', 'recon', 'X'], ['solver-x', 'domain-solver', 'X'], ['solver-y', 'domain-solver', 'Y'], ['verifier-x', 'verifier', 'X'],
  ['static-x', 'static-analyst', 'X'], ['critic', 'recovery-critic', undefined]];

function hostFixture(opts: { budget?: Partial<RunBudget>; expiresInMs?: number; disabledRoles?: string[]; executions?: boolean } = {}) {
  const root = temp.tempDir('v18-host-'), materials = materialsIn(root);
  const store = storeIn(temp, root);
  const service = createStubService(root, { experienceStore: store,
    expiresAt: Date.now() + (opts.expiresInMs ?? 60 * 60000), budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4, ...opts.budget } as RunBudget,
    ...(opts.disabledRoles ? { disabledRoles: opts.disabledRoles as never } : {}),
    challenges: sharedChallenges(materials) });
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, role, challenge] of ROLES) {
    if (opts.executions !== false) bindWorking(service, id, role, challenge, Date.now() + 600000);
    else bindSession(service, id, role, challenge, Date.now() + 600000);
  }
  const { call, next } = createToolCaller(service);
  const before = (session: string, tool: string, args: Record<string, unknown> = {}) => service.handle(session, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID: `b${next()}`, args }) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  const critic = (args: Record<string, unknown> = {}) => call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X', ...args });
  const audit = (op: string) => service.audit.filter(a => a.op === op);
  return { service, store, call, before, note, critic, audit };
}
const QUESTION = { slot: 'questions', text: 'synthetic question' };

// ---------------------------------------------------------------- job reserve and per-execution job limit

describe('V18 job reserve and solverTurnMaxJobs', () => {
  it('non-verifier job.run stops at maxToolJobs - reserve; the Verifier keeps the reserve; precheck never consumes', async () => {
    const { service, before } = hostFixture({ budget: { maxToolJobs: 3, verificationJobReserve: 1 } });
    const s = internalsOf(service);
    for (let i = 0; i < 3; i++) expect(await before('solver-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true, remainingJobs: 3 });
    replaceInternal(service, 'admittedJobs', 1);
    expect(await before('recon-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true, remainingJobs: 2 });
    replaceInternal(service, 'admittedJobs', 2); // the last exploration slot is gone: only the reserve remains
    await expect(before('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
    await expect(before('recon-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
    expect(await before('verifier-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true, remainingJobs: 1 });
    replaceInternal(service, 'admittedJobs', 3); // a Verifier admission consumed the reserve; nothing is refunded
    await expect(before('verifier-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job limit; remainingJobs=0');
    expect(s.admittedJobs).toBe(3);
  });

  it('a Verifier that runs first consumes from the shared count; exploration is judged on the same level (no double reservation)', async () => {
    const { service, before } = hostFixture({ budget: { maxToolJobs: 3, verificationJobReserve: 1 } });
    replaceInternal(service, 'admittedJobs', 1); // one Verifier admission already counted
    expect(await before('solver-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true });
    replaceInternal(service, 'admittedJobs', 2);
    await expect(before('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
  });

  it('absent reserve keeps the plain maxToolJobs rule', async () => {
    const { service, before } = hostFixture({ budget: { maxToolJobs: 2 } });
    replaceInternal(service, 'admittedJobs', 1);
    expect(await before('solver-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true, remainingJobs: 1 });
  });

  it('solverTurnMaxJobs counts per execution ref, not per session; other tools stay available; a missing execution is refused', async () => {
    const { service, before } = hostFixture({ budget: { maxToolJobs: 4, solverTurnMaxJobs: 2 } });
    const jobs = internalsOf(service).executionJobs as Map<string, number>;
    jobs.set('ex-solver-x', 2);
    await expect(before('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
    expect(await before('solver-x', 'workspace.list', { path: 'work' })).toMatchObject({ allowed: true });
    // A new execution of the same session starts again from zero.
    const old = internalsOf(service).executions.get('ex-solver-x'); old!.state = 'completed';
    internalsOf(service).executions.set('ex-solver-x-2', { ...old, ref: 'ex-solver-x-2', state: 'running' } as never);
    expect(await before('solver-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true });
    // The other challenge's solver has its own count; recon is not limited by the solver cap.
    jobs.set('ex-solver-y', 1);
    expect(await before('solver-y', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true });
    expect(await before('recon-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true });
    internalsOf(service).executions.get('ex-solver-x-2')!.state = 'completed';
    await expect(before('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job execution');
  });

  it('execute admits and counts before any start; a failed start is not refunded', async () => {
    const { service, call } = hostFixture({ budget: { maxToolJobs: 4, verificationJobReserve: 1, solverTurnMaxJobs: 1 } });
    await call('solver-x', 'job.run', { argv: ['true'] }).catch(() => undefined);
    expect(internalsOf(service).admittedJobs).toBe(1);
    expect(internalsOf(service).executionJobs.get('ex-solver-x')).toBe(1);
    await expect(call('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
    expect(internalsOf(service).admittedJobs).toBe(1);
  });
});

// ---------------------------------------------------------------- child empty-length steps

describe('V18 child result: empty length steps before a final answer', () => {
  const source: ChildSource = { status: 'associated', userMessageID: 'u', observedAt: 1, reason: 'test' };
  const user: ChildMessage = { info: { id: 'u', sessionID: 'c', role: 'user', time: { created: 1 } } };
  const step = (id: string, created: number, completed: number, finish: string, text = ''): ChildMessage =>
    ({ info: { id, sessionID: 'c', role: 'assistant', parentID: 'u', finish, time: { created, completed } }, parts: text ? [{ type: 'text', text }] : [] });

  it('earlier strictly ordered empty length steps are intermediate; the last terminal decides', () => {
    const r = classifyChildResult([user, step('a1', 2, 3, 'length'), step('a2', 4, 5, 'length'), step('a3', 6, 7, 'stop', 'final answer')], 'c', source, true);
    expect(r).toMatchObject({ assistantMessageID: 'a3', finish: 'stop', completeness: 'complete', lengthSteps: 2 });
  });

  it('all-empty length steps stay incomplete and count the final one', () => {
    const r = classifyChildResult([user, step('a1', 2, 3, 'length'), step('a2', 4, 5, 'length')], 'c', source, true);
    expect(r).toMatchObject({ assistantMessageID: 'a2', finish: 'length', completeness: 'incomplete', lengthSteps: 2 });
  });

  it('a tie, an overlap, a non-empty earlier step or no trusted completion stays ambiguous', () => {
    for (const messages of [
      [user, step('a1', 2, 4, 'length'), step('a2', 4, 5, 'stop', 'x')],
      [user, step('a1', 2, 5, 'length'), step('a2', 3, 6, 'stop', 'x')],
      [user, step('a1', 2, 3, 'length', 'partial text'), step('a2', 4, 5, 'stop', 'x')],
      [user, step('a1', 2, 3, 'stop'), step('a2', 4, 5, 'stop', 'x')]
    ]) expect(classifyChildResult(messages, 'c', source, true).reason).toBe('multiple_assistants');
    expect(classifyChildResult([user, step('a1', 2, 3, 'length'), step('a2', 4, 5, 'stop', 'x')], 'c', source, false).reason).toBe('multiple_assistants');
  });

  it('duplicate identical ids are idempotent; a conflicting duplicate is refused; a single answer carries no lengthSteps', () => {
    const final = step('a2', 4, 5, 'stop', 'x');
    expect(classifyChildResult([user, step('a1', 2, 3, 'length'), final, final], 'c', source, true)).toMatchObject({ assistantMessageID: 'a2', lengthSteps: 1 });
    expect(classifyChildResult([user, step('a1', 2, 3, 'length'), final, step('a2', 4, 5, 'stop', 'y')], 'c', source, true).reason).toBe('message_conflict');
    expect(classifyChildResult([user, final], 'c', source, false)).not.toHaveProperty('lengthSteps');
  });
});

describe('V19-A3 child result: cross-parent attribution inside one trusted execution segment', () => {
  type Info = ChildMessage['info'];
  type Part = NonNullable<ChildMessage['parts']>[number];
  const source: ChildSource = { status: 'associated', userMessageID: 'u1', observedAt: 1, reason: 'test' };
  const classify = (messages: ChildMessage[], ordinary = true, src: ChildSource = source) => classifyChildResult(messages, 'c', src, ordinary);
  const trigger = (id: string, created: number, kind: 'user' | 'synthetic' = 'synthetic', over: Partial<Info> = {}): ChildMessage =>
    ({ info: { id, sessionID: 'c', role: 'user', time: { created }, executionSegment: 0, triggerKind: kind, ...over }, parts: [{ type: 'text', text: `${id} prompt` }] });
  const reply = (id: string, parentID: string | undefined, created: number, completed: number | undefined, finish: string, text = '', over: Partial<Info> = {}, parts: Part[] = []): ChildMessage =>
    ({ info: { id, sessionID: 'c', role: 'assistant', ...(parentID !== undefined ? { parentID } : {}), finish, time: { created, ...(completed !== undefined ? { completed } : {}) }, executionSegment: 0, ...over },
      parts: [...(text ? [{ type: 'text', text }] : []), ...parts] });
  const toolPart = (id: string, status = 'completed', extra: { providerExecuted?: unknown; interrupted?: unknown } = {}): Part =>
    ({ type: 'tool', id, tool: 'read', callID: id, metadata: { providerExecuted: extra.providerExecuted ?? false }, state: { status, metadata: extra.interrupted === undefined ? {} : { interrupted: extra.interrupted } } });
  const toolStep = (id: string, parentID: string, created: number, completed: number, finish = 'tool-calls', text = '', part: Part = toolPart(`t-${id}`)) =>
    reply(id, parentID, created, completed, finish, text, {}, [part]);
  const stripped = (r: ReturnType<typeof classify>) => ({ ...r, observedAt: 0 });
  const withRawId = (message: ChildMessage, id: unknown): ChildMessage => {
    const info = { ...message.info };
    Reflect.set(info, 'id', id);
    return { ...message, info };
  };
  // u1 → a1 (empty length) → s2 → a2 (stop): the shape that lost its terminal before V19.
  const base = (): ChildMessage[] => [trigger('u1', 10, 'user'), reply('a1', 'u1', 11, 12, 'length'), trigger('s2', 13), reply('a2', 's2', 14, 15, 'stop', 'final')];

  it('T05 u1 → s2 → stop without a direct assistant takes the synthetic terminal', () => {
    const r = classify([trigger('u1', 10, 'user'), trigger('s2', 20), reply('a1', 's2', 21, 25, 'stop', 'final')]);
    expect(r).toMatchObject({ userMessageID: 'u1', assistantMessageID: 'a1', finish: 'stop', completed: true, textChars: 5, completeness: 'complete', reason: 'stop' });
    expect(r).not.toHaveProperty('lengthSteps');
  });

  it('T06 five settled tool steps (one tool error), a synthetic trigger, more tool steps and a 7,671-char final report', () => {
    const tool = (id: string, parent: string, created: number, error = false) =>
      reply(id, parent, created, created + 1, 'tool-calls', '', {}, [toolPart(`t-${id}`, error ? 'error' : 'completed')]);
    const messages: ChildMessage[] = [trigger('u1', 10, 'user'),
      ...[0, 1, 2, 3, 4].map(i => tool(`a${i}`, 'u1', 11 + i * 2, i === 2)),
      trigger('s1', 21, 'synthetic'), tool('b0', 's1', 22), tool('b1', 's1', 24),
      reply('fin', 's1', 26, 27, 'stop', 'x'.repeat(7671))];
    expect(messages.filter(m => m.info.role === 'assistant').map(m => m.info.parentID)).toEqual(['u1', 'u1', 'u1', 'u1', 'u1', 's1', 's1', 's1']);
    expect(classify(messages)).toMatchObject({ assistantMessageID: 'fin', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 7671, hasError: false });
    // Without the segment/trigger facts the direct path cannot cross parents: five direct tool steps and no terminal stay ambiguous.
    const legacy = messages.map(m => { const { executionSegment: _s, triggerKind: _k, ...info } = m.info; return { ...m, info }; });
    expect(classify(legacy)).toMatchObject({ completeness: 'unknown', reason: 'multiple_assistants', assistantMessageID: null });
  });

  it('T07 empty length steps spread over parents before a final stop count once each', () => {
    const messages: ChildMessage[] = [trigger('u1', 10, 'user'),
      { info: { id: 'a1', sessionID: 'c', role: 'assistant', parentID: 'u1', finish: 'length', time: { created: 11, completed: 12 }, executionSegment: 0 }, parts: [{ type: 'reasoning', text: 'r' }] },
      trigger('s2', 13, 'synthetic'), reply('a2', 's2', 14, 15, 'length'), trigger('s3', 16, 'synthetic'), reply('a3', 's3', 17, 18, 'stop', 'done')];
    expect(classify(messages)).toMatchObject({ assistantMessageID: 'a3', completeness: 'complete', reason: 'stop', textChars: 4, lengthSteps: 2 });
  });

  it('T08 all-empty length steps across parents stay incomplete and count the final one', () => {
    expect(classify([trigger('u1', 10, 'user'), reply('a1', 'u1', 11, 12, 'length'), trigger('s2', 13), reply('a2', 's2', 14, 15, 'length')]))
      .toMatchObject({ assistantMessageID: 'a2', completeness: 'incomplete', reason: 'length', finish: 'length', textChars: 0, lengthSteps: 2 });
  });

  it('T09 consecutive synthetic triggers where only the last one produced an assistant', () => {
    expect(classify([trigger('u1', 10, 'user'), trigger('s1', 11), trigger('s2', 12), reply('a1', 's2', 13, 14, 'stop', 'ok')]))
      .toMatchObject({ assistantMessageID: 'a1', completeness: 'complete' });
  });

  it('T10 two idle segments never pollute each other', () => {
    const messages: ChildMessage[] = [trigger('u1', 10, 'user'), trigger('s2', 11, 'synthetic'), reply('a1', 's2', 12, 13, 'stop', 'first'),
      trigger('u2', 20, 'user', { executionSegment: 1 }), reply('a2', 'u2', 21, undefined, 'stop', 'partial', { executionSegment: 1 })];
    expect(classify(messages)).toMatchObject({ assistantMessageID: 'a1', completeness: 'complete', textChars: 5 });
    expect(classify(messages, true, { ...source, userMessageID: 'u2' })).toMatchObject({ assistantMessageID: 'a2', completeness: 'unknown', reason: 'not_completed' });
    // u1 → a1 (length) → idle → s2 → a2 (stop): the later synthetic belongs to another execution and is never taken.
    const crossed: ChildMessage[] = [trigger('u1', 10, 'user'), reply('a1', 'u1', 11, 12, 'length'),
      trigger('s2', 14, 'synthetic', { executionSegment: 1 }), reply('a2', 's2', 15, 16, 'stop', 'later', { executionSegment: 1 })];
    expect(classify(crossed)).toMatchObject({ assistantMessageID: 'a1', completeness: 'incomplete', reason: 'length' });
  });

  it.each([
    ['no direct assistant', [trigger('u1', 10, 'user'), trigger('s2', 11), reply('a1', 's2', 12, 13, 'stop', 'other')], { completeness: 'unknown', reason: 'missing_assistant', assistantMessageID: null }],
    ['one empty direct length', [trigger('u1', 10, 'user'), reply('a0', 'u1', 11, 12, 'length'), trigger('s2', 13), reply('a1', 's2', 14, 15, 'stop', 'other')], { completeness: 'incomplete', reason: 'length', assistantMessageID: 'a0' }],
    ['one non-empty direct stop', [trigger('u1', 10, 'user'), reply('a0', 'u1', 11, 12, 'stop', 'direct'), trigger('s2', 13), reply('a1', 's2', 14, 15, 'stop', 'other')], { completeness: 'complete', reason: 'stop', assistantMessageID: 'a0', textChars: 6 }],
    ['two direct assistants', [trigger('u1', 10, 'user'), reply('a0', 'u1', 11, 12, 'length'), reply('a0b', 'u1', 13, 14, 'stop', 'x'), trigger('s2', 15), reply('a1', 's2', 16, 17, 'stop', 'other')], { completeness: 'unknown', reason: 'multiple_assistants', assistantMessageID: null }],
  ] as const)('T11 ordinaryCompleted=false keeps the direct table: %s', (_, messages, expected) => {
    expect(classify([...messages], false)).toMatchObject(expected);
  });

  it('T12 without trusted segment and trigger facts the classifier never crosses parents', () => {
    const legacy = base().map(m => { const { executionSegment: _s, triggerKind: _k, ...info } = m.info; return { ...m, info }; });
    expect(classify(legacy)).toMatchObject({ assistantMessageID: 'a1', completeness: 'incomplete', reason: 'length' });
    // parts.synthetic alone never proves the raw message type.
    const synthPart = { type: 'text', text: 'notice', synthetic: true };
    const partsOnly = base(); partsOnly[2] = { info: { id: 's2', sessionID: 'c', role: 'user', time: { created: 13 }, executionSegment: 0 }, parts: [synthPart] };
    // Source without triggerKind; source without a segment; an assistant on a trusted trigger without a segment.
    const sourceKindless = base(); sourceKindless[0] = trigger('u1', 10, 'user', { triggerKind: undefined });
    const sourceLegacy = base(); sourceLegacy[0] = { info: { id: 'u1', sessionID: 'c', role: 'user', time: { created: 10 } } };
    const mixedAssistant = base(); mixedAssistant[3] = reply('a2', 's2', 14, 15, 'stop', 'final', { executionSegment: undefined });
    for (const messages of [partsOnly, sourceKindless, mixedAssistant]) expect(classify(messages)).toMatchObject({ completeness: 'unknown', assistantMessageID: null });
    expect(classify(sourceLegacy)).toMatchObject({ assistantMessageID: 'a1', reason: 'length' });
  });

  it.each([
    ['second ordinary user', () => { const m = base(); m[2] = trigger('s2', 13, 'user'); return m; }],
    ['second ordinary user beside a synthetic', () => [...base(), trigger('u3', 16, 'user'), reply('a3', 'u3', 17, 18, 'stop', 'other')]],
    ['orphan assistant', () => [trigger('u1', 10, 'user'), reply('a1', 'u1', 11, 12, 'stop', 'direct'), reply('aX', undefined, 13, 14, 'stop', 'stray')]],
    ['unknown parent', () => [...base(), reply('aY', 'ghost', 16, 17, 'stop', 'stray')]],
    ['unknown trigger kind', () => { const m = base(); m[2] = trigger('s2', 13, 'compaction' as never); return m; }],
    ['synthetic before the source', () => [trigger('s0', 5), ...base()]],
  ] as const)('T13 %s in the source segment stays unknown without falling back', (_, build) => {
    expect(classify(build())).toMatchObject({ completeness: 'unknown', reason: 'multiple_assistants', assistantMessageID: null, textChars: 0 });
  });

  it('T14 missing, non-finite, tied, reversed or overlapping trigger and assistant times refuse the cross-parent path', () => {
    expect(classify(base())).toMatchObject({ assistantMessageID: 'a2', completeness: 'complete', lengthSteps: 1 });
    const variants: Array<(m: ChildMessage[]) => void> = [
      m => { m[0] = trigger('u1', NaN, 'user'); },
      m => { m[0] = { ...trigger('u1', 0, 'user'), info: { ...trigger('u1', 0, 'user').info, time: {} } }; },
      m => { m[2] = trigger('s2', Infinity); },
      m => { m[2] = trigger('s2', 10); },
      m => { m.splice(2, 0, trigger('s1', 13)); },
      m => { m[2] = trigger('s2', 9); },
      m => { m[1] = reply('a1', 'u1', 11, 14, 'length'); },
      m => { m[1] = reply('a1', 'u1', 11, 13, 'length'); },
      m => { m[3] = reply('a2', 's2', 14, NaN, 'stop', 'final'); },
      m => { m[3] = reply('a2', 's2', 14, undefined, 'stop', 'final'); },
      m => { m[3] = reply('a2', 's2', 16, 15, 'stop', 'final'); },
      m => { m[1] = reply('a1', 'u1', -Infinity, 12, 'length'); },
      m => { m.splice(2, 0, toolStep('t1', 'u1', 11, 12), toolStep('t2', 'u1', 11, 12)); },
      m => { m.splice(2, 0, toolStep('t1', 'u1', 11, 13), toolStep('t2', 'u1', 12, 13)); },
    ];
    for (const mutate of variants) {
      const messages = base(); mutate(messages);
      expect(classify(messages)).toMatchObject({ completeness: 'unknown', assistantMessageID: null });
    }
  });

  it('T15 an old-parent step inside a new trigger interval, an assistant before its trigger, or a last trigger without assistant is refused', () => {
    expect(classify([trigger('u1', 10, 'user'), trigger('s2', 30), reply('a1', 'u1', 31, 35, 'length'), reply('a2', 's2', 40, 45, 'stop', 'final')]).reason).toBe('multiple_assistants');
    expect(classify([trigger('u1', 10, 'user'), reply('a1', 'u1', 11, 12, 'length'), trigger('s2', 13), reply('a2', 's2', 12.5, 15, 'stop', 'final')]).reason).toBe('multiple_assistants');
    expect(classify([trigger('u1', 10, 'user'), reply('a1', 'u1', 11, 12, 'stop', 'report'), trigger('s2', 13)])).toMatchObject({ completeness: 'unknown', reason: 'multiple_assistants', assistantMessageID: null });
    expect(classify([trigger('u1', 10, 'user'), trigger('s2', 11), reply('a1', 's2', 12, 13, 'stop', 'report'), trigger('s3', 14)]).reason).toBe('multiple_assistants');
  });

  it('T16 duplicate IDs: identical copies dedupe without recounting; any differing copy or identity is refused', () => {
    const dup = base(); dup.push(structuredClone(dup[1]!));
    expect(classify(dup)).toMatchObject({ assistantMessageID: 'a2', completeness: 'complete', lengthSteps: 1 });
    const withStep = (): ChildMessage[] => [trigger('u1', 10, 'user'), toolStep('t1', 'u1', 11, 12), trigger('s2', 13), reply('a2', 's2', 14, 15, 'stop', 'final')];
    expect(classify(withStep())).toMatchObject({ assistantMessageID: 'a2', completeness: 'complete' });
    const cases: Array<[ChildMessage[], string]> = [
      [[...base(), reply('a2', 's2', 14, 15, 'stop', 'FINAL')], 'message_conflict'],
      [[...withStep(), toolStep('t1', 'u1', 11, 12, 'tool-calls', '', toolPart('t-t1', 'running'))], 'message_conflict'],
      [[...base(), reply('a2', 's2', 14, 15, 'stop', 'final', { executionSegment: 1 })], 'message_conflict'],
      [[...base(), reply('a2', 's2', 14, 15, 'stop', 'final', { sessionID: 'other' })], 'message_conflict'],
      [[...base(), reply('a2', 's2', 14, 15, 'stop', 'final', { parentID: 'u1' })], 'message_conflict'],
      [[...base(), trigger('s2', 13, 'user')], 'message_conflict'],
      [[...base(), trigger('s2', 14)], 'message_conflict'],
      [(() => { const m = base(); m[3] = reply('a2', 's2', 14, Infinity, 'stop', 'final'); return [...m, reply('a2', 's2', 14, undefined, 'stop', 'final')]; })(), 'message_conflict'],
      [(() => { const m = base(); m[3] = reply('a2', 's2', 14, 15, 'stop', 'final', { sessionID: 'other' }); return m; })(), 'message_identity'],
      [(() => { const m = base(); m[3] = reply('a2', 's2', 14, 15, 'stop', 'final', { sessionID: undefined }); return m; })(), 'message_identity'],
      [(() => { const m = base(); m[3] = reply('', 's2', 14, 15, 'stop', 'final'); return m; })(), 'message_identity'],
      [[...base(), structuredClone(base()[2]!)], 'multiple_assistants'],
    ];
    for (const [messages, reason] of cases) expect(classify(messages)).toMatchObject({ completeness: 'unknown', reason, assistantMessageID: null });
    const sourceConflict = [...base(), { ...base()[0]!, info: { ...base()[0]!.info, time: { created: 10.5 } } }];
    expect(classify(sourceConflict)).toMatchObject({ completeness: 'unknown', reason: 'message_conflict', assistantMessageID: null });
    for (const badSegment of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const m = base(); m[0] = trigger('u1', 10, 'user', { executionSegment: badSegment });
      expect(classify(m)).toMatchObject({ completeness: 'unknown', reason: 'message_identity', assistantMessageID: null });
    }
    const directOtherSegment = base(); directOtherSegment[1] = reply('a1', 'u1', 11, 12, 'length', '', { executionSegment: 1 });
    expect(classify(directOtherSegment, false)).toMatchObject({ completeness: 'unknown', reason: 'message_identity', assistantMessageID: null });
    // Direct and expanded paths both reject non-string assistant IDs instead of leaking them into ChildResult facts.
    for (const rawId of [123, { text: 'marker' }]) {
      const expanded = base(); expanded[3] = withRawId(reply('a2', 's2', 14, 15, 'stop', 'final'), rawId);
      expect(classify(expanded)).toMatchObject({ completeness: 'unknown', reason: 'message_identity', assistantMessageID: null });
      const direct = [trigger('u1', 10, 'user'), withRawId(reply('a1', 'u1', 11, 12, 'stop', 'ok'), rawId)];
      expect(classify(direct, false)).toMatchObject({ completeness: 'unknown', reason: 'message_identity', assistantMessageID: null });
    }
    // Direct path: a NaN time and a missing time are different facts, not one `null` after JSON.stringify.
    const legacyUser: ChildMessage = { info: { id: 'u1', sessionID: 'c', role: 'user' } };
    const legacyReply = (time: Info['time']): ChildMessage => ({ info: { id: 'r', sessionID: 'c', role: 'assistant', parentID: 'u1', finish: 'stop', time }, parts: [{ type: 'text', text: 'ok' }] });
    expect(classify([legacyUser, legacyReply({ created: NaN, completed: 5 }), legacyReply({ completed: 5 })]).reason).toBe('message_conflict');
  });

  it.each([
    ['early no-tool stop', () => { const m = base(); m[1] = reply('a1', 'u1', 11, 12, 'stop', 'early'); return m; }],
    ['early blank stop', () => { const m = base(); m[1] = reply('a1', 'u1', 11, 12, 'stop', '   '); return m; }],
    ['non-empty length and a later terminal under one trigger', () => { const m = base(); m.splice(2, 0, reply('a1b', 'u1', 12.2, 12.5, 'length')); m[1] = reply('a1', 'u1', 11, 12, 'length', 'partial'); return m; }],
    ['unfinished final', () => { const m = base(); m[3] = reply('a2', 's2', 14, 15, 'other', 'final'); return m; }],
    ['final with error', () => { const m = base(); m[3] = reply('a2', 's2', 14, 15, 'stop', 'final', { error: { name: 'APIError' } }); return m; }],
    ['error tool step', () => { const m = base(); m[1] = reply('a1', 'u1', 11, 12, 'tool-calls', '', { error: { name: 'APIError' } }, [toolPart('t1')]); return m; }],
    ['pending tool', () => { const m = base(); m[1] = toolStep('a1', 'u1', 11, 12, 'tool-calls', '', toolPart('t1', 'pending')); return m; }],
    ['running tool', () => { const m = base(); m[1] = toolStep('a1', 'u1', 11, 12, 'tool-calls', '', toolPart('t1', 'running')); return m; }],
    ['unknown step finish', () => { const m = base(); m[1] = toolStep('a1', 'u1', 11, 12, 'other'); return m; }],
    ['provider-executed tool', () => { const m = base(); m[1] = toolStep('a1', 'u1', 11, 12, 'tool-calls', '', toolPart('t1', 'completed', { providerExecuted: true })); return m; }],
    ['bridge-unknown provider execution', () => { const m = base(); m[1] = toolStep('a1', 'u1', 11, 12, 'tool-calls', '', toolPart('t1', 'completed', { providerExecuted: 'unknown' })); return m; }],
    ['interrupted tool', () => { const m = base(); m[1] = toolStep('a1', 'u1', 11, 12, 'tool-calls', '', toolPart('t1', 'error', { interrupted: true })); return m; }],
    ['tool step after the terminal', () => [...base(), toolStep('a3', 's2', 16, 17)]],
    ['terminal followed by another assistant', () => [...base(), reply('a3', 's2', 16, 17, 'length')]],
  ] as const)('T17 %s stays ambiguous', (_, build) => {
    expect(classify(build())).toMatchObject({ completeness: 'unknown', reason: 'multiple_assistants', assistantMessageID: null });
  });

  it('T17 an early non-empty length continued by the next synthetic trigger is the accepted counterpart', () => {
    const m = base(); m[1] = reply('a1', 'u1', 11, 12, 'length', 'partial');
    expect(classify(m)).toMatchObject({ assistantMessageID: 'a2', completeness: 'complete', reason: 'stop', textChars: 12, lengthSteps: 1 });
  });

  it.each(['tool-calls', 'stop', 'length'])('T18 a settled tool step with body and finish=%s is never taken for a terminal', finish => {
    const r = classify([trigger('u1', 10, 'user'), toolStep('t1', 'u1', 11, 12, finish, 'thinking aloud', toolPart('tp', 'error')), trigger('s2', 13), reply('a2', 's2', 14, 15, 'stop', 'final')]);
    expect(r).toMatchObject({ assistantMessageID: 'a2', completeness: 'complete', reason: 'stop', textChars: 5 });
    expect(r).not.toHaveProperty('lengthSteps');
  });

  it('T18b a settled tool step may finish exactly when its terminal starts; final blank stop and non-empty length keep their shapes', () => {
    expect(classify([trigger('u1', 10, 'user'), trigger('s2', 11), toolStep('t1', 's2', 11, 13), reply('a2', 's2', 13, 14, 'stop', 'final')]))
      .toMatchObject({ assistantMessageID: 'a2', completeness: 'complete', reason: 'stop', textChars: 5 });
    expect(classify([trigger('u1', 10, 'user'), trigger('s2', 11), reply('a2', 's2', 12, 13, 'stop', '  ')]))
      .toMatchObject({ completeness: 'incomplete', reason: 'missing_text', finish: 'stop', textChars: 2 });
    expect(classify([trigger('u1', 10, 'user'), trigger('s2', 11), reply('a2', 's2', 12, 13, 'length', 'partial')]))
      .toMatchObject({ completeness: 'incomplete', reason: 'length', finish: 'length', textChars: 7 });
  });

  it('T19 array order and observedAt never change the classification', () => {
    const samples: ChildMessage[][] = [base(), [trigger('u1', 10, 'user'), reply('a1', 'u1', 11, 12, 'length'), toolStep('t1', 'u1', 12, 13), trigger('s2', 14), reply('a2', 's2', 15, 16, 'length'), trigger('s3', 17), reply('a3', 's3', 18, 19, 'stop', 'final')],
      [trigger('u1', 10, 'user'), toolStep('t1', 'u1', 11, 12), reply('a1', 'u1', 12, 13, 'length', 'one'), trigger('s2', 14), toolStep('t2', 's2', 15, 17), trigger('s3', 16), reply('a3', 's3', 18, 19, 'stop', 'final')]];
    for (const messages of samples) {
      const expected = stripped(classify(messages));
      expect(expected.completeness).toBe('complete');
      for (const order of [[...messages].reverse(), [...messages.slice(2), ...messages.slice(0, 2)], [messages[3]!, messages[0]!, ...messages.slice(4), messages[2]!, messages[1]!]])
        expect(stripped(classify(order, true, { ...source, observedAt: 999 }))).toEqual(expected);
    }
  });

  // ---- V22 WP-1：非空 `length` 跨 trigger 續寫，以及工具步驟與 synthetic trigger 的時間競態。
  const AMBIGUOUS = { completeness: 'unknown', reason: 'multiple_assistants', assistantMessageID: null, textChars: 0 };
  const rawTrigger = (id: string, created: number, type: 'user' | 'synthetic' = 'synthetic') => ({ id, type, text: `${id} prompt`, time: { created } });
  const rawReply = (id: string, created: number, completed: number, finish: string, text = '') =>
    ({ id, type: 'assistant', finish, content: text ? [{ type: 'text', text }] : [], time: { created, completed } });
  const rawTool = (id: string, created: number, completed: number, over: { finish?: string; status?: string; executed?: boolean; text?: string } = {}) =>
    ({ id, type: 'assistant', finish: over.finish ?? 'tool-calls', time: { created, completed }, content: [
      ...(over.text ? [{ type: 'text', text: over.text }] : []),
      { type: 'tool', id: `t-${id}`, name: 'read', executed: over.executed ?? false, state: { status: over.status ?? 'completed', content: [{ type: 'text', text: 'r' }] } }] });
  // 測試內手寫的最小投影，只把上面的原始片段拼成分類案例要的單段 `ChildMessage`（parent 依同樣的 pending trigger 規則）。
  // 它不是正式 normalizer：正式投影在 packages/pi-bridge/src/message-normalizer.ts，由 pi-config-and-normalizer.test.ts 覆蓋。
  const fixtureProjection = (sessionID: string, raw: Array<Record<string, unknown>>): ChildMessage[] => {
    const out: ChildMessage[] = [];
    let pending: Array<Record<string, any>> = [], parent: string | undefined;
    const resolveParent = (): string | undefined => {
      if (!pending.length) return undefined;
      if (pending.some(t => typeof t.id !== 'string' || !t.id || !Number.isFinite((t.time as { created?: unknown } | undefined)?.created))) return undefined;
      if (pending.filter(t => t.type === 'user').length > 1) return undefined;
      for (let i = 1; i < pending.length; i++) if (!(((pending[i - 1]!.time as { created: number }).created) < ((pending[i]!.time as { created: number }).created))) return undefined;
      return pending.at(-1)!.id as string;
    };
    for (const m of raw) {
      if (m.type === 'user' || m.type === 'synthetic') {
        pending.push(m);
        out.push({ info: { id: m.id as string, sessionID, role: 'user', time: { created: (m.time as { created: number }).created }, executionSegment: 0, triggerKind: m.type as 'user' | 'synthetic' },
          parts: [{ type: 'text', text: String(m.text ?? ''), ...(m.type === 'synthetic' ? { synthetic: true as const } : {}) }] });
        continue;
      }
      if (m.type === 'idle') { pending = []; parent = undefined; continue; }
      if (m.type !== 'assistant') continue;
      if (pending.length) { parent = resolveParent(); pending = []; }
      const parts: Part[] = [];
      for (const part of m.content as Array<Record<string, any>>) {
        if (part.type === 'text') parts.push({ type: 'text', text: String(part.text) });
        else if (part.type === 'reasoning') parts.push({ type: 'reasoning', text: String(part.text) });
        else if (part.type === 'tool') {
          const status = part.state?.status === 'streaming' ? 'pending' : part.state?.status;
          parts.push({ type: 'tool', id: part.id as string, callID: part.id as string, tool: part.name as string,
            metadata: { providerExecuted: part.executed === true ? true : false },
            state: { status, metadata: {}, ...(status === 'completed' ? { output: 'r' } : {}), ...(status === 'error' ? { error: 'tool error' } : {}) } });
        }
      }
      out.push({ info: { id: m.id as string, sessionID, role: 'assistant', ...(parent !== undefined ? { parentID: parent } : {}),
        finish: m.finish as string, time: m.time as { created: number; completed?: number }, executionSegment: 0 },
        parts });
    }
    return out;
  };
  const fixtureMessages = (...raw: Array<Record<string, unknown>>): ChildMessage[] => fixtureProjection('c', raw);

  it('V22 non-empty length → synthetic → stop is one continued report; textChars covers both parts', () => {
    const r = classify(fixtureMessages(rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'partial'), rawTrigger('s2', 13), rawReply('a2', 14, 15, 'stop', 'final')));
    expect(r).toMatchObject({ assistantMessageID: 'a2', finish: 'stop', completeness: 'complete', reason: 'stop', textChars: 12, lengthSteps: 1 });
    expect(childTruncationFacts(r)).toEqual({ childLengthTruncations: 1 });
  });

  it('V22 several continued parts add up; a final length stays incomplete', () => {
    const head = [rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'a'.repeat(3)), rawTrigger('s2', 13)];
    const three = classify(fixtureMessages(...head, rawReply('a2', 14, 15, 'length', 'b'.repeat(5)), rawTrigger('s3', 16), rawReply('a3', 17, 18, 'stop', 'c'.repeat(7))));
    expect(three).toMatchObject({ assistantMessageID: 'a3', completeness: 'complete', reason: 'stop', textChars: 15, lengthSteps: 2 });
    const cut = classify(fixtureMessages(...head, rawReply('a2', 14, 15, 'length', 'b'.repeat(5))));
    expect(cut).toMatchObject({ assistantMessageID: 'a2', completeness: 'incomplete', reason: 'length', textChars: 8, lengthSteps: 2 });
    expect(childTruncationFacts(cut)).toEqual({ childLengthTruncations: 2 });
  });

  it('V22 a blank step may precede the non-empty length of the same trigger; a blank final stop never completes the report', () => {
    expect(classify(fixtureMessages(rawTrigger('u1', 10, 'user'), rawReply('a0', 11, 12, 'length', ' '), rawReply('a1', 13, 14, 'length', 'partial'), rawTrigger('s2', 15), rawReply('a2', 16, 17, 'stop', 'final'))))
      .toMatchObject({ assistantMessageID: 'a2', completeness: 'complete', textChars: 12, lengthSteps: 2 });
    const blank = classify(fixtureMessages(rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'partial'), rawTrigger('s2', 13), rawReply('a2', 14, 15, 'stop', '  ')));
    expect(blank).toMatchObject({ assistantMessageID: 'a2', completeness: 'incomplete', reason: 'missing_text', textChars: 9, lengthSteps: 1 });
    expect(childTruncationFacts(blank)).toEqual({ childLengthTruncations: 1 });
  });

  it('V22 blank intermediate length keeps the V18 counts on both the direct and the cross-parent path', () => {
    const direct = (...replies: Array<Record<string, unknown>>) => classify(fixtureMessages(rawTrigger('u1', 10, 'user'), ...replies));
    const crossed = (first: Record<string, unknown>, second: Record<string, unknown>) => classify(fixtureMessages(rawTrigger('u1', 10, 'user'), first, rawTrigger('s2', 13), second));
    for (const build of [direct, crossed]) {
      const empty = build(rawReply('a1', 11, 12, 'length', '  '), rawReply('a2', 14, 15, 'length'));
      expect(empty).toMatchObject({ completeness: 'incomplete', reason: 'length', textChars: 0, lengthSteps: 2 });
      expect(childTruncationFacts(empty)).toEqual({ childLengthTruncations: 2, emptyChildResult: true });
      const ok = build(rawReply('a1', 11, 12, 'length', '  '), rawReply('a2', 14, 15, 'stop', 'OK'));
      expect(ok).toMatchObject({ completeness: 'complete', reason: 'stop', textChars: 2, lengthSteps: 1 });
      expect(childTruncationFacts(ok)).toEqual({ childLengthTruncations: 1 });
    }
  });

  it('V22 a tool step with finish=length is neither report text nor a report truncation', () => {
    const tool = rawTool('t1', 11, 12, { finish: 'length', text: 'thinking aloud' });
    const plain = classify(fixtureMessages(rawTrigger('u1', 10, 'user'), tool, rawTrigger('s2', 13), rawReply('a2', 14, 15, 'stop', 'final')));
    expect(plain).toMatchObject({ completeness: 'complete', textChars: 5 });
    expect(plain).not.toHaveProperty('lengthSteps');
    expect(childTruncationFacts(plain)).toEqual({});
    expect(classify(fixtureMessages(rawTrigger('u1', 10, 'user'), tool, rawReply('a1', 12, 13, 'length', 'partial'), rawTrigger('s2', 14), rawReply('a2', 15, 16, 'stop', 'final'))))
      .toMatchObject({ completeness: 'complete', textChars: 12, lengthSteps: 1 });
  });

  it.each([
    ['two non-empty lengths under the source', [rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'one'), rawReply('a2', 13, 14, 'length', 'two'), rawTrigger('s2', 15), rawReply('a3', 16, 17, 'stop', 'final')]],
    ['two non-empty lengths under the last trigger', [rawTrigger('u1', 10, 'user'), rawTrigger('s2', 11), rawReply('a1', 12, 13, 'length', 'one'), rawReply('a2', 14, 15, 'length', 'two')]],
    ['non-empty length then stop under the last trigger', [rawTrigger('u1', 10, 'user'), rawTrigger('s2', 11), rawReply('a1', 12, 13, 'length', 'one'), rawReply('a2', 14, 15, 'stop', 'final')]],
    ['two non-empty lengths on the direct path', [rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'one'), rawReply('a2', 13, 14, 'length', 'two')]],
    ['non-empty length then stop on the direct path', [rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'one'), rawReply('a2', 13, 14, 'stop', 'final')]],
    ['non-empty length followed by a blank length of its own trigger', [rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'one'), rawReply('a2', 13, 14, 'length'), rawTrigger('s2', 15), rawReply('a3', 16, 17, 'stop', 'final')]],
    ['non-empty length followed by a tool step of its own trigger', [rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'one'), rawTool('t1', 13, 14), rawTrigger('s2', 15), rawReply('a3', 16, 17, 'stop', 'final')]],
    ['earlier non-empty stop', [rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'stop', 'early'), rawTrigger('s2', 13), rawReply('a2', 14, 15, 'stop', 'final')]],
    ['last trigger without an assistant', [rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'one'), rawTrigger('s2', 13)]],
  ] as const)('V22 %s stays ambiguous', (_, raw) => {
    expect(classify(fixtureMessages(...raw))).toMatchObject(AMBIGUOUS);
  });

  it('V22 a non-empty length never skips a synthetic trigger without an assistant; a blank one still may', () => {
    const chain = (text: string) => fixtureMessages(rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', text), rawTrigger('s2', 13), rawTrigger('s3', 14), rawReply('a3', 15, 16, 'stop', 'final'));
    expect(chain('one').filter(m => m.info.role === 'assistant').map(m => m.info.parentID)).toEqual(['u1', 's3']);
    expect(classify(chain('one'))).toMatchObject(AMBIGUOUS);
    expect(classify(chain(' '))).toMatchObject({ assistantMessageID: 'a3', completeness: 'complete', textChars: 5, lengthSteps: 1 });
    // 空 trigger 在續寫鏈後段時同樣拒絕，不只檢查來源之後的第一個。
    expect(classify(fixtureMessages(rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'one'), rawTrigger('s2', 13), rawReply('a2', 14, 15, 'length', 'two'),
      rawTrigger('s3', 16), rawTrigger('s4', 17), rawReply('a4', 18, 19, 'stop', 'final')))).toMatchObject(AMBIGUOUS);
    // 空 trigger 在非空 length 之前，不影響其後相鄰的續寫。
    expect(classify(fixtureMessages(rawTrigger('u1', 10, 'user'), rawTrigger('s2', 11), rawTrigger('s3', 12), rawReply('a3', 13, 14, 'length', 'one'), rawTrigger('s4', 15), rawReply('a4', 16, 17, 'stop', 'final'))))
      .toMatchObject({ assistantMessageID: 'a4', completeness: 'complete', textChars: 8, lengthSteps: 1 });
  });

  it('V22 without a trusted ordinary completion a non-empty length is never continued', () => {
    const r = classify(fixtureMessages(rawTrigger('u1', 10, 'user'), rawReply('a1', 11, 12, 'length', 'partial'), rawTrigger('s2', 13), rawReply('a2', 14, 15, 'stop', 'final')), false);
    expect(r).toMatchObject({ assistantMessageID: 'a1', completeness: 'incomplete', reason: 'length', textChars: 7 });
    expect(r).not.toHaveProperty('lengthSteps');
  });

  // u1@10000 → 工具步驟 → s2@13000 → a2@14000。
  const race = (created: number, completed: number, over: Parameters<typeof rawTool>[3] = {}) =>
    fixtureMessages(rawTrigger('u1', 10_000, 'user'), rawTool('t1', created, completed, over), rawTrigger('s2', 13_000), rawReply('a2', 14_000, 15_000, 'stop', 'final'));

  it.each([
    ['finishes 8 ms after the trigger', 11_000, 13_008, true],
    ['finishes exactly at the trigger', 11_000, 13_000, true],
    ['starts 1 ms before the trigger', 12_999, 13_008, true],
    ['finishes exactly when the next assistant starts', 11_000, 14_000, true],
    ['finishes 1 ms after the next assistant starts', 11_000, 14_001, false],
    ['starts exactly at the trigger', 13_000, 13_008, false],
    ['starts after the trigger', 13_001, 13_008, false],
  ] as const)('V22 tool race: a settled old-trigger step that %s', (_, created, completed, accepted) => {
    const messages = race(created, completed);
    expect(messages.find(m => m.info.id === 't1')?.info.parentID).toBe('u1');
    expect(classify(messages)).toMatchObject(accepted ? { assistantMessageID: 'a2', completeness: 'complete', reason: 'stop', textChars: 5 } : AMBIGUOUS);
  });

  it('V22 tool race: a step crosses at most the one adjacent trigger', () => {
    const crossing = (completed: number) => fixtureMessages(rawTrigger('u1', 10_000, 'user'), rawTool('t1', 11_000, completed), rawTrigger('s2', 13_000), rawTrigger('s3', 13_500), rawReply('a3', 14_000, 15_000, 'stop', 'final'));
    expect(classify(crossing(13_499))).toMatchObject({ assistantMessageID: 'a3', completeness: 'complete' });
    for (const completed of [13_500, 13_501]) expect(classify(crossing(completed))).toMatchObject(AMBIGUOUS);
  });

  it('V22 tool race: only settled host-visible tool steps get the relaxed bound', () => {
    for (const finish of ['tool-calls', 'stop', 'length']) expect(classify(race(11_000, 13_008, { finish }))).toMatchObject({ completeness: 'complete' });
    for (const over of [{ status: 'running' }, { executed: true }, { finish: 'other' }]) expect(classify(race(11_000, 13_008, over))).toMatchObject(AMBIGUOUS);
    const withStep = (step: ChildMessage) => classify([trigger('u1', 10_000, 'user'), step, trigger('s2', 13_000), reply('a2', 's2', 14_000, 15_000, 'stop', 'final')]);
    const crossing = (...parts: Part[]) => reply('t1', 'u1', 11_000, 13_008, 'tool-calls', '', {}, parts);
    expect(withStep(crossing(toolPart('p1'), toolPart('p2', 'error')))).toMatchObject({ assistantMessageID: 'a2', completeness: 'complete' });
    for (const bad of [toolPart('p2', 'pending'), toolPart('p2', 'running'), toolPart('p2', 'completed', { providerExecuted: true }),
      toolPart('p2', 'completed', { providerExecuted: 'unknown' }), toolPart('p2', 'error', { interrupted: true })])
      expect(withStep(crossing(toolPart('p1'), bad))).toMatchObject(AMBIGUOUS);
    expect(withStep(reply('t1', 'u1', 11_000, 13_008, 'tool-calls', '', { error: { name: 'APIError' } }, [toolPart('p1')]))).toMatchObject(AMBIGUOUS);
    // 非工具步驟沒有放寬：完成時間必須早於下一個 trigger。
    for (const text of ['', 'partial']) {
      expect(withStep(reply('a1', 'u1', 11_000, 12_999, 'length', text))).toMatchObject({ completeness: 'complete', lengthSteps: 1 });
      for (const completed of [13_000, 13_008]) expect(withStep(reply('a1', 'u1', 11_000, completed, 'length', text))).toMatchObject(AMBIGUOUS);
    }
  });

  it.each([
    ['continued non-empty length', 'partial', 'stop', 'final', { completeness: 'complete', reason: 'stop', textChars: 12 }, { childLengthTruncations: 1 }],
    ['all-blank length', '  ', 'length', '', { completeness: 'incomplete', reason: 'length', textChars: 0 }, { childLengthTruncations: 2, emptyChildResult: true }],
  ] as const)('V22 background and sync delivery report the same decisionFacts: %s', async (_, first, finish, last, display, truncation) => {
    const deliver = async (background: boolean) => {
      const h = createControlHarness(temp, { runId: 'v22', budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4 }, challenges: [{ id: 'X' }] });
      const child = 'solver', rootMessages = h.client.session.messages;
      const sdk = fixtureProjection(child, [rawTrigger('u1', 10_000, 'user'), rawTool('t1', 11_000, 11_500), rawReply('a1', 11_600, 12_000, 'length', first),
        rawTrigger('s2', 13_000), rawReply('a2', 14_000, 15_000, finish, last)]);
      h.client.session.messages = async input => input.sessionID === child ? { data: sdk as never } : rootMessages(input);
      const ref = await h.dispatch(child, { challenge: 'X', background, callID: 'dispatch', messageID: 'u1' });
      const result = '<task_result>report</task_result>\n</task>';
      const out = background
        ? (await h.service.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'n1', parts: [{ type: 'text', synthetic: true,
            text: `<task id="${child}" state="completed">\n<summary>Background task completed: [ctf:${ref}]</summary>\n${result}` }] }) as any).completionDisplays[0]
        : (await h.service.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch', metadata: { parentSessionId: 'root', sessionId: child },
            output: `<task id="${child}" state="completed">\n${result}` }) as any).syncDisplay;
      expect(out).toMatchObject(display);
      const { childLengthTruncations, emptyChildResult } = out.decisionFacts;
      return { ...(childLengthTruncations === undefined ? {} : { childLengthTruncations }), ...(emptyChildResult === undefined ? {} : { emptyChildResult }) };
    };
    expect(await deliver(true)).toEqual(truncation);
    expect(await deliver(false)).toEqual(truncation);
  });
});

// ---------------------------------------------------------------- root continuation

describe('V18 root continuation: length and missing_text', () => {
  const user = (id: string, t: number) => ({ info: { id, role: 'user', time: { created: t } }, parts: [] });
  const turn = (id: string, parent: string, t: number, finish: string, text = '', error?: unknown) =>
    ({ info: { id, role: 'assistant', parentID: parent, finish, ...(error ? { error } : {}), time: { created: t, completed: t + 1 } }, parts: text ? [{ type: 'text', text }] : [] });
  const judge = (messages: any[], max: number | undefined) => rootContinuationTrigger(classifyRootResult(messages), messages, max);

  it('absent maxRootContinuations keeps the HEAD rule: length only, up to two in a row', () => {
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'length')], undefined)).toBe('length');
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop')], undefined)).toBeUndefined();
    const three = [user('u1', 1), turn('a1', 'u1', 2, 'length'), user('u2', 4), turn('a2', 'u2', 5, 'length'), user('u3', 7), turn('a3', 'u3', 8, 'length')];
    expect(judge(three, undefined)).toBeUndefined();
  });

  it('configured: missing_text and alternating length/missing_text share one bound; 0 turns both off; errors never continue', () => {
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop')], 2)).toBe('missing_text');
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop', 'report')], 2)).toBeUndefined();
    const alt = [user('u1', 1), turn('a1', 'u1', 2, 'length'), user('u2', 4), turn('a2', 'u2', 5, 'stop')];
    expect(trailingContinuableTurns(alt)).toBe(2);
    expect(judge(alt, 2)).toBe('missing_text');
    expect(judge([...alt, user('u3', 7), turn('a3', 'u3', 8, 'length')], 2)).toBeUndefined();
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'length')], 0)).toBeUndefined();
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop')], 0)).toBeUndefined();
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop', '', { name: 'x' })], 2)).toBeUndefined();
    // A text turn in between resets the run of continuable turns.
    expect(trailingContinuableTurns([user('u1', 1), turn('a1', 'u1', 2, 'length'), user('u2', 4), turn('a2', 'u2', 5, 'stop', 'ok'), user('u3', 7), turn('a3', 'u3', 8, 'stop')])).toBe(1);
  });
});

// ---------------------------------------------------------------- stagnation family fingerprint

describe('V18 call-family fingerprint', () => {
  it('is bounded to listed fields: values, bodies and numeric ids do not change it; method, path shape and flag names do', () => {
    const a = familyFingerprint('http.request', { method: 'post', url: 'http://h.test/api/items/123?q=1&page=2', headers: { 'X-A': '1' }, body: 'alpha' });
    expect(familyFingerprint('http.request', { method: 'POST', url: 'http://h.test/api/items/456?page=9&q=zz', headers: { 'x-a': 'other' }, body: 'beta' })).toBe(a);
    expect(familyFingerprint('http.request', { method: 'GET', url: 'http://h.test/api/items/123?q=1&page=2', headers: { 'X-A': '1' }, body: 'alpha' })).not.toBe(a);
    expect(familyFingerprint('http.request', { method: 'POST', url: 'http://h.test/api/users/123?q=1&page=2', headers: { 'X-A': '1' }, body: 'alpha' })).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    const j = familyFingerprint('job.run', { argv: ['/usr/bin/tool', '--mode=a', 'input-1'] });
    expect(familyFingerprint('job.run', { argv: ['tool', '--mode=b', 'input-2'] })).toBe(j);
    expect(familyFingerprint('job.run', { argv: ['tool', '--other', 'input-2'] })).not.toBe(j);
    expect(familyFingerprint('job.run', { argv: ['tool', '--mode=a', 'input-1', 'extra'] })).not.toBe(j);
  });

  it('family_and_outcome fixes the family at registration of a domain-solver call; outcome_only keeps the old key', () => {
    for (const mode of ['outcome_only', 'family_and_outcome'] as const) {
      const { service } = hostFixture({ budget: { stagnationMode: mode, solverStagnationThreshold: 3 } });
      const resource: any = { tool: 'http.request', execution: 'ex-solver-x' };
      internalsOf(service).registerOutcomeOrder(resource, { url: 'http://h.test/a/1' });
      expect(resource.outcomeOrder).toBe(1);
      if (mode === 'family_and_outcome') expect(resource.familyFingerprint).toBe(familyFingerprint('http.request', { url: 'http://h.test/a/1' }));
      else expect(resource.familyFingerprint).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------- channel snapshot

describe('V18 channel snapshot', () => {
  it('reports unconfigured callbacks, an inapplicable HTTP target and the job reserve; pure projection', () => {
    const { service } = hostFixture({ budget: { maxToolJobs: 4, verificationJobReserve: 1 } });
    const auditBefore = service.audit.length;
    const { challenge } = service.channelCapabilities(undefined, 'X');
    expect(challenge).toMatchObject({ challenge: 'X', http: { applicable: false, targetUnreachable: false }, jobs: { remaining: 4, explorationRemaining: 3, reserve: 1 },
      workspace: { roots: ['materials', 'work', 'published'] }, anyActiveObservationChannel: true });
    expect(challenge!.callback.status).not.toBe('available');
    expect(challenge!.callback).not.toHaveProperty('challengeActiveRemaining');
    replaceInternal(service, 'admittedJobs', 3);
    expect(service.channelCapabilities(undefined, 'X').challenge).toMatchObject({ jobs: { remaining: 1, explorationRemaining: 0 }, anyActiveObservationChannel: false });
    expect(service.audit.length).toBe(auditBefore);
  });

  it('binding layer follows role permissions and the per-execution job limit', () => {
    const { service } = hostFixture({ budget: { maxToolJobs: 4, solverTurnMaxJobs: 2 } });
    const of = (id: string) => service.channelCapabilities(service.bindings.get(id)).binding;
    expect(of('solver-x')).toMatchObject({ role: 'domain-solver', tools: { http: true, jobs: true, callback: false, workspace: true }, roleJobsRemaining: 2 });
    expect(of('static-x')).toMatchObject({ tools: { http: false, jobs: false, workspace: true } });
    expect(of('verifier-x')).toMatchObject({ tools: { http: false, jobs: true } });
    expect(of('verifier-x')).not.toHaveProperty('roleJobsRemaining');
    expect(service.channelCapabilities(service.bindings.get('root')).binding).toMatchObject({ role: 'coordinator', tools: { http: false, jobs: false, callback: false, workspace: false } });
  });

  it('progress.read lists every challenge and the caller binding', async () => {
    const { call } = hostFixture();
    const read = await call('root', 'progress.read', {});
    expect(Object.keys(read.channels.challenges)).toEqual(['X', 'Y']);
    expect(read.channels.challenges.X).not.toHaveProperty('challenge');
    expect(read.channels.binding).toMatchObject({ role: 'coordinator' });
  });
});

// ---------------------------------------------------------------- stop readiness and gate

describe('V18 stop readiness', () => {
  it('per-entry post-Critic coverage: a later review covers only listed ids; a legacy note without reviewed_ids covers all', () => {
    const entry = { id: 5, challenge: 'X', seq: 10 };
    expect(isPostCriticPending(entry, [])).toBe(false);
    expect(isPostCriticPending(entry, [{ seq: 3, challenge: 'X' }])).toBe(true);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12, challenge: 'X', reviewed_ids: [4] }])).toBe(true);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12, challenge: 'X', reviewed_ids: [5] }])).toBe(false);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12, challenge: 'X', reviewed_ids: [] }])).toBe(true);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12 }])).toBe(false);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12, challenge: 'Y' }])).toBe(true);
  });

  it('counts blockers of all nine codes; exempts an unreachable target', async () => {
    const { service, note, critic } = hostFixture();
    expect(service.stopReadiness('X')).toMatchObject({ status: 'blocked', blockers: { no_critic_review: 1 } });
    const q = await note('recon-x', QUESTION);
    const h = await note('solver-x', { slot: 'hypotheses', status: 'open', text: 'synthetic hypothesis' });
    await critic();
    const a = await note('recon-x', { ...QUESTION, status: 'answered', supersedes: q.id });
    const f = await note('solver-x', { slot: 'facts', text: 'synthetic fact' });
    const r = service.stopReadiness('X');
    expect(Object.keys(r.blockers).sort()).toEqual(['critic_redirect_unexecuted', 'latest_critic_zero_note', 'no_critic_review', 'open_hypotheses', 'open_questions',
      'post_critic_closed_questions', 'post_critic_entries', 'proposed_candidates', 'unreviewed_refutations']);
    expect(r).toMatchObject({ status: 'blocked', blockers: { no_critic_review: 0, open_hypotheses: 1, open_questions: 0, post_critic_closed_questions: 1, post_critic_entries: 1 },
      ids: { open_hypotheses: [h.id], post_critic_closed_questions: [a.id], post_critic_entries: [f.id] } });
    await critic({ reviewed_ids: [a.id, f.id] });
    expect(service.stopReadiness('X').blockers).toMatchObject({ post_critic_closed_questions: 0, post_critic_entries: 0, open_hypotheses: 1 });
    vi.spyOn(internalsOf(service).reachability, 'snapshot').mockReturnValue({ X: { active: true } as never });
    expect(service.stopReadiness('X')).toMatchObject({ status: 'exempt', exempt: 'target_unreachable' });
  });

  it('visibility is bounded: at most 8 closed questions and 16 ids, overflow flagged; counts stay complete', async () => {
    const { service, note, critic } = hostFixture();
    await critic();
    for (let i = 0; i < 10; i++) {
      const q = await note('recon-x', { slot: 'questions', text: `synthetic question ${i}` });
      await note('recon-x', { slot: 'questions', text: `closed ${i}`, status: 'dropped', supersedes: q.id });
    }
    for (let i = 0; i < 12; i++) await note('solver-x', { slot: 'facts', text: `synthetic fact ${i}` });
    const r = service.stopReadiness('X');
    expect(r.blockers).toMatchObject({ post_critic_closed_questions: 10, post_critic_entries: 12 });
    expect(r.ids.post_critic_closed_questions).toHaveLength(8);
    expect(r.ids.post_critic_entries).toHaveLength(8);
    expect(r.overflow).toBe(true);
  });

  it('records one fixed-field stop.readiness audit, with the skip-review fact taken when the note was written', async () => {
    const { service, call, audit } = hostFixture();
    await call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', skip_review_reason: 'deadline reached' });
    service.recordStopReadiness(); service.recordStopReadiness();
    expect(audit('stop.readiness')).toHaveLength(1);
    expect(audit('stop.readiness')[0]!.detail).toMatchObject({ status: 'blocked', activeChannels: true, skipReviewUsedWithActiveChannels: true,
      blockers: { no_critic_review: 2 }, exemptChallenges: 0, blockedChallenges: 2 });
  });
});

// ---------------------------------------------------------------- workspace path hint and shape precheck

describe('V18 workspace path shape precheck', () => {
  it('tool.before refuses the same shapes execution refuses, with the fixed code and hint; missing arguments are left to execution', async () => {
    const { before, call } = hostFixture();
    for (const [tool, args] of [['workspace.read', { path: '/etc/passwd' }], ['workspace.view', { path: 'work' }], ['workspace.list', { path: '../x' }], ['workspace.diff', { a: 'work/a', b: 'x' }]] as const) {
      const pre = await before('solver-x', tool, args).then(() => 'allowed', (e: Error) => e.message);
      const exec = await call('solver-x', tool, args).then(() => 'allowed', (e: Error) => e.message);
      expect(pre, tool).toMatch(/^denied: workspace path\./);
      expect(exec, tool).toMatch(/^denied: workspace path/);
    }
    expect(await before('solver-x', 'workspace.view', {})).toMatchObject({ allowed: true });
    expect(await before('solver-x', 'workspace.read', { path: 'published/abc.bin' })).toMatchObject({ allowed: true });
    expect(() => validateWorkspaceArgsShape('workspace.list', { path: 'work/' })).not.toThrow();
    expect(() => validateWorkspaceArgsShape('workspace.view', { path: 'work/a.png' })).not.toThrow();
  });

  it('a path through a regular file is refused with the extract-first hint', async () => {
    const { call } = hostFixture();
    await call('solver-x', 'workspace.write', { path: 'work/archive.zip', content: 'synthetic' });
    const message = await call('solver-x', 'workspace.read', { path: 'work/archive.zip/inner.txt' }).then(() => 'allowed', (e: Error) => e.message);
    expect(message).toMatch(/^denied: workspace path/);
    expect(message).toContain('extract it into work/');
  });
});

// ---------------------------------------------------------------- model usage, truncation stats and role output caps

describe('V18 model usage facts and role output caps', () => {
  const rec = (role: string, finish: string | null, output?: number) => ({ role, finish, observedUsage: output === undefined ? { availability: 'unavailable' } : { availability: 'reported', input: 1, output, reasoning: 0 } }) as any;

  it('truncationStats counts length finishes per role and empty reported outputs; unavailable usage is never counted as empty', () => {
    expect(truncationStats([rec('coordinator', 'stop', 5), rec('coordinator', 'length', 0), rec('recon', 'length'), rec('recon', 'length', 9)])).toEqual({
      total: 4, length: 3, emptyOutputLength: 1, byRole: { coordinator: { total: 2, length: 1 }, recon: { total: 2, length: 2 } } });
    expect([null, 'stop', 'length', 'weird'].map(f => modelUsageFinish(f))).toEqual(['unknown', 'stop', 'length', 'other']);
  });

  it('roleMaxOutputTokens only tightens the admission cap and is recorded in model.usage once per admission', async () => {
    const { service, audit } = hostFixture({ budget: { maxObservableTokens: 5_000, roleMaxOutputTokens: { recon: 1_024, coordinator: 9_999 } } });
    await expect(service.handle('recon-x', 'model.call', { agent: 'recon' })).resolves.toMatchObject({ maxOutputTokens: 1_024, admitNo: 1 });
    await expect(service.handle('root', 'model.call', { agent: 'coordinator' })).resolves.toMatchObject({ maxOutputTokens: 5_000, admitNo: 2 });
    await expect(service.handle('solver-x', 'model.call', { agent: 'domain-solver' })).resolves.toMatchObject({ maxOutputTokens: 5_000, admitNo: 3 });
    expect(audit('model.call').map(a => (a.detail as any).hostProjectionBytes)).toEqual([0, 0, 0]);
    expect(service.recordModelUsage()).toBe(3);
    expect(service.recordModelUsage()).toBe(0);
    expect(audit('model.usage').map(a => a.detail)).toEqual([
      expect.objectContaining({ admitNo: 1, maxOutputTokens: 1_024, availability: 'unavailable', input: null, output: null, reasoning: null }),
      expect.objectContaining({ admitNo: 2, maxOutputTokens: 5_000 }), expect.objectContaining({ admitNo: 3, maxOutputTokens: 5_000 })]);
  });

  it('warns model_output_limit_low from the declared model limit or a role cap, never from an unknown limit alone', () => {
    const config = { providers: { p: { models: { small: { maxTokens: 4_096 }, big: { maxTokens: 65_536 }, unknown: {} } } } };
    expect(outputLimitWarnings({ config, agentModels: { coordinator: 'p/small' }, roles: ['coordinator'] })).toEqual(['model_output_limit_low']);
    expect(outputLimitWarnings({ config, agentModels: {}, defaultModel: 'p/big', roles: ['coordinator', 'recon'] })).toEqual([]);
    expect(outputLimitWarnings({ config, agentModels: {}, defaultModel: 'p/unknown', roles: ['recon'] })).toEqual([]);
    expect(outputLimitWarnings({ config, agentModels: {}, defaultModel: 'p/big', roles: ['recon'], roleMaxOutputTokens: { recon: MODEL_OUTPUT_LIMIT_LOW } })).toEqual(['model_output_limit_low']);
    expect(outputLimitWarnings({ config, agentModels: {}, defaultModel: 'p/unknown', roles: ['recon'], roleMaxOutputTokens: { recon: MODEL_OUTPUT_LIMIT_LOW + 1 } })).toEqual([]);
  });
});

// ---------------------------------------------------------------- provenance and budget validation

describe('V18 provenance and hardening budget validation', () => {
  it('provenance tier: exec beats static_only beats none', () => {
    const kinds = new Map([['p-http', 'http'], ['p-job', 'job'], ['p-file', 'file']]);
    expect(provenanceTier([], kinds)).toBe('none');
    expect(provenanceTier(['p-unknown'], kinds)).toBe('none');
    expect(provenanceTier(['p-file', 'lesson:x@1'], kinds)).toBe('static_only');
    expect(provenanceTier(['p-file', 'p-job'], kinds)).toBe('exec');
    expect(provenanceTier(['p-http'], kinds)).toBe('exec');
  });

  it('workbook.entry audit carries scope presence, evidence ref count and tier; a supported hypothesis without exec evidence warns, non-blocking', async () => {
    const { note, audit } = hostFixture();
    await note('solver-x', { slot: 'facts', text: 'synthetic fact' });
    expect(audit('workbook.entry').at(-1)!.detail).toMatchObject({ scope_present: false, evidence_ref_count: 0, provenance_tier: 'none' });
    const supported = await note('solver-x', { slot: 'hypotheses', status: 'supported', text: 'synthetic supported hypothesis' });
    expect(supported.id).toEqual(expect.any(Number));
    expect(supported.warnings).toContainEqual(expect.stringMatching(/^supported_non_exec:/));
    expect(audit('workbook.entry').at(-1)!.detail).toMatchObject({ slot: 'hypotheses', status: 'supported', provenance_tier: 'none' });
    const open = await note('solver-x', { slot: 'hypotheses', status: 'open', text: 'synthetic open hypothesis' });
    expect(open.warnings ?? []).not.toContainEqual(expect.stringMatching(/^supported_non_exec:/));
    expect(audit('workbook.entry').at(-1)!.detail).not.toHaveProperty('provenance_tier');
  });

  it('hardeningBudgetError checks ranges and the maxToolJobs dependency; the constructor refuses the same', () => {
    expect(hardeningBudgetError({})).toBeUndefined();
    expect(hardeningBudgetError({ maxToolJobs: 3, verificationJobReserve: 2, solverTurnMaxJobs: 3 })).toBeUndefined();
    expect(hardeningBudgetError({ verificationJobReserve: 0 })).toBe('budget.verificationJobReserve');
    expect(hardeningBudgetError({ maxToolJobs: 3, verificationJobReserve: 3 })).toBe('budget.verificationJobReserve');
    expect(hardeningBudgetError({ maxToolJobs: 3, solverTurnMaxJobs: 0 })).toBe('budget.solverTurnMaxJobs');
    expect(hardeningBudgetError({ maxToolJobs: 3, solverTurnMaxJobs: 4 })).toBe('budget.solverTurnMaxJobs');
    expect(hardeningBudgetError({ stagnationMode: 'family' })).toBe('budget.stagnationMode');
    expect(hardeningBudgetError({ maxRootContinuations: 6 })).toBe('budget.maxRootContinuations');
    expect(hardeningBudgetError({ roleMaxOutputTokens: { recon: 255 } })).toBe('budget.roleMaxOutputTokens.recon');
    expect(hardeningBudgetError({ roleMaxOutputTokens: { nobody: 1_000 } })).toBe('budget.roleMaxOutputTokens.unknown');
    expect(hardeningBudgetError({ roleMaxOutputTokens: [] })).toBe('budget.roleMaxOutputTokens');
    expect(() => hostFixture({ budget: { maxToolJobs: 2, verificationJobReserve: 2 } })).toThrow('budget.verificationJobReserve');
  });
});

// ---------------------------------------------------------------- progress ledger whitelist

describe('V18 progress ledger facts', () => {
  it('keeps the fixed stop.readiness / stop.gate / model.usage fields and drops everything else', async () => {
    const dir = temp.tempDir('v18-ledger-'), startedAt = Date.now();
    const ledger = new ProgressLedger({ directory: dir, runId: 'run-v18', startedAt });
    await ledger.initialize();
    const blockers = { unreviewed_refutations: 0, post_critic_entries: 2, post_critic_closed_questions: 1, no_critic_review: 0, critic_redirect_unexecuted: 0,
      open_hypotheses: 1, open_questions: 0, proposed_candidates: 0, latest_critic_zero_note: 0 };
    const events = [
      { op: 'model.usage', sessionID: 'root', role: 'coordinator', detail: { admitNo: 1, finish: 'length', availability: 'reported', input: 10, output: 0, reasoning: 0, maxOutputTokens: 900, text: 'dropped' } },
      { op: 'stop.readiness', sessionID: 'root', role: 'coordinator', detail: { status: 'blocked', remainingMs: 1234, activeChannels: true, skipReviewUsedWithActiveChannels: false,
        blockers: { ...blockers, invented_code: 3 }, overflow: false, exemptChallenges: 0, blockedChallenges: 1, enforced: true, ids: [1, 2] } },
      { op: 'stop.gate', sessionID: 'root', role: 'coordinator', detail: { action: 'continue', reason: 'blocked', sequence: 1, remainingMs: 1200, challenges: 1, blockers, text: 'dropped' } }
    ];
    events.forEach((e, i) => ledger.append({ seq: i + 1, t: i + 1, at: startedAt + i + 1, allow: true, ...e } as never));
    await ledger.finalize({ status: 'completed', model: 'fake/model', budget: { maxModelCalls: 10, maxObservableTokens: 1000 }, usage: { availability: 'reported', observableTokens: 10, lowerBound: false } });
    const rows = (await readFile(join(dir, 'progress.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const text = JSON.stringify(rows);
    expect(text).not.toContain('dropped');
    expect(text).not.toContain('invented_code');
    const factsOf = (op: string) => { const row = rows.find(r => r.op === op); return row.facts ?? row.detail; };
    expect(factsOf('model.usage')).toMatchObject({ admitNo: 1, finish: 'length', availability: 'reported', output: 0, maxOutputTokens: 900 });
    expect(factsOf('stop.readiness')).toMatchObject({ status: 'blocked', remainingMs: 1234, activeChannels: true, skipReviewUsedWithActiveChannels: false, blockers });
    expect(factsOf('stop.readiness')).not.toHaveProperty('ids');
    expect(factsOf('stop.gate')).toMatchObject({ action: 'continue', reason: 'blocked', sequence: 1, blockers });
  });
});

// ---------------------------------------------------------------- V19 A1 token measures (host side)

describe('V19 A1 ControlService token measures', () => {
  const HUGE_CACHE_READ = 9_000_000_000;
  function usageFixture() {
    const root = temp.tempDir('v19-usage-');
    const store = new ExperienceStore(join(root, 'experience.sqlite')); temp.register(() => store.close());
    const sdk = new Map<string, unknown[]>();
    const client = { session: { get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root' } }),
      messages: async ({ sessionID }: { sessionID: string }) => ({ data: sdk.get(sessionID) ?? [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
    const budget: RunBudget = { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4 };
    const service = buildControlService({ client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
      expiresAt: Date.now() + 60 * 60000, budget });
    temp.register(() => service.stopAll('test'));
    service.bindRoot('root');
    return { service, sdk, audit: (op: string) => service.audit.filter(a => a.op === op) };
  }
  const assistant = (tokens: Record<string, unknown>) => ({ info: { id: 'a1', sessionID: 'root', role: 'assistant', parentID: 'u1', time: { created: Date.now(), completed: Date.now() + 1 },
    finish: 'stop', tokens }, parts: [] });

  it('M09 admission → model.event → SDK refresh → model.usage: three measures stay separate and cache never reaches the budget', async () => {
    const { service, sdk, audit } = usageFixture();
    const first = await service.handle('root', 'model.call', { agent: 'coordinator', provider: 'p', model: 'm', messageID: 'u1', requestMessageIDs: [], contextDeliveries: [],
      requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 500 });
    expect(first).toEqual({ maxOutputTokens: 100_000, admitNo: 1, role: 'coordinator' });
    expect(audit('model.call').map(a => a.detail)).toEqual([{ maxOutputTokens: 100_000, admitNo: 1, role: 'coordinator', hostProjectionBytes: 0,
      observedProvider: 'p', observedModel: 'm', requestKind: 'primary' }]);
    await service.handle('root', 'model.event', { kind: 'message', messageID: 'a1', parentID: 'u1', created: Date.now(), completed: Date.now() + 1, finish: 'stop',
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: HUGE_CACHE_READ } } });
    // The SDK export carries the same reading plus the cache write.
    const exported = [assistant({ input: 10, output: 5, reasoning: 0, cache: { read: HUGE_CACHE_READ, write: 3 } })];
    sdk.set('root', exported);
    await service.checkBudget();
    service.observeModelMessages('root', exported);
    expect(service.observed).toBe(15);
    expect(service.usageSnapshot().total).toMatchObject({ availability: 'reported', input: 10, output: 5, reasoning: 0 });
    // An old-shape RPC: the next admission cap is computed from the observable budget only, and its audit keeps the pre-V19 exact shape.
    const second = await service.handle('root', 'model.call', { agent: 'coordinator' });
    expect(second).toEqual({ maxOutputTokens: 100_000 - 15, admitNo: 2, role: 'coordinator' });
    expect(audit('model.call')[1]!.detail).toEqual({ maxOutputTokens: 100_000 - 15, admitNo: 2, role: 'coordinator', hostProjectionBytes: 0, observedProvider: null, observedModel: null });
    await service.handle('root', 'model.call', { agent: 'coordinator', provider: 'p', model: 'm', requestKind: 'compaction', requestMaxTokensObserved: true, engineMaxTokens: null, engineMaxTokensInvalid: true });
    await service.handle('root', 'model.call', { agent: 'coordinator', provider: 'p', model: 'm', requestKind: 'side-channel', requestMaxTokensObserved: true, engineMaxTokens: null });
    expect(audit('model.call').map(a => (a.detail as { requestKind?: unknown }).requestKind)).toEqual(['primary', undefined, 'compaction', undefined]);
    expect(audit('model.call')[3]!.detail).not.toHaveProperty('requestKind');
    expect(service.modelCallSnapshot()[0]).toMatchObject({ observedUsage: { availability: 'reported', input: 10, output: 5, reasoning: 0 },
      promptUsage: { availability: 'reported', cacheRead: HUGE_CACHE_READ, cacheWrite: 3, promptTokens: HUGE_CACHE_READ + 10 },
      requestMaxTokens: { availability: 'reported', hostCap: 100_000, engineMaxTokens: 500, effectiveMaxTokens: 500 }, requestKind: 'primary' });
    expect(service.recordModelUsage()).toBe(4);
    expect(service.recordModelUsage()).toBe(0);
    const cap = 100_000 - 15;
    const none = { availability: 'unavailable', input: null, output: null, reasoning: null, promptAvailability: 'unavailable', cacheRead: null, cacheWrite: null, promptTokens: null };
    expect(audit('model.usage').map(a => a.detail)).toEqual([
      { admitNo: 1, finish: 'stop', availability: 'reported', input: 10, output: 5, reasoning: 0, maxOutputTokens: 100_000, promptAvailability: 'reported',
        cacheRead: HUGE_CACHE_READ, cacheWrite: 3, promptTokens: HUGE_CACHE_READ + 10, requestKind: 'primary', maxTokensAvailability: 'reported', engineMaxTokens: 500, effectiveMaxTokens: 500 },
      { admitNo: 2, finish: 'unknown', ...none, maxOutputTokens: cap, requestKind: 'unknown', maxTokensAvailability: 'unobserved', engineMaxTokens: null, effectiveMaxTokens: null },
      { admitNo: 3, finish: 'unknown', ...none, maxOutputTokens: cap, requestKind: 'compaction', maxTokensAvailability: 'invalid_engine_value', engineMaxTokens: null, effectiveMaxTokens: cap },
      { admitNo: 4, finish: 'unknown', ...none, maxOutputTokens: cap, requestKind: 'unknown', maxTokensAvailability: 'host_cap_only', engineMaxTokens: null, effectiveMaxTokens: cap }]);
    // The budget view is still the observable one after all of this.
    expect(service.observed).toBe(15);
  });

  it('M09 a model.usage without any observation keeps maxOutputTokens as the host cap and reports unobserved/null/null', async () => {
    const { service, audit } = usageFixture();
    await service.handle('root', 'model.call', { agent: 'coordinator', provider: 'p', model: 'm', messageID: 'u1' });
    expect(service.recordModelUsage()).toBe(1);
    expect(audit('model.usage')[0]!.detail).toMatchObject({ maxOutputTokens: 100_000, maxTokensAvailability: 'unobserved', engineMaxTokens: null, effectiveMaxTokens: null,
      requestKind: 'unknown', promptAvailability: 'unavailable' });
    expect(service.recordModelUsage()).toBe(0);
    expect(audit('model.usage')).toHaveLength(1);
  });
});

describe('V19 A1 progress ledger token facts', () => {
  it('M10 keeps legal new model.usage / model.call fields, never invents keys for old records and drops illegal or free-text values', async () => {
    const dir = temp.tempDir('v19-ledger-'), startedAt = Date.now();
    const ledger = new ProgressLedger({ directory: dir, runId: 'run-v19', startedAt });
    await ledger.initialize();
    const SECRET = 'fictional-v19-ledger-secret-0123456789';
    const old = { admitNo: 1, finish: 'stop', availability: 'reported', input: 10, output: 2, reasoning: 0, maxOutputTokens: 900 };
    const full = { ...old, admitNo: 2, promptAvailability: 'reported', cacheRead: 0, cacheWrite: null, promptTokens: 10, requestKind: 'compaction',
      maxTokensAvailability: 'invalid_engine_value', engineMaxTokens: null, effectiveMaxTokens: 900 };
    const illegal = { ...old, admitNo: 3, promptAvailability: 'maybe', cacheRead: -1, cacheWrite: 1.5, promptTokens: Number.MAX_SAFE_INTEGER + 1, requestKind: SECRET,
      maxTokensAvailability: 'reported!', engineMaxTokens: 0, effectiveMaxTokens: '900', note: SECRET };
    const mixed = { ...old, admitNo: 4, promptAvailability: 'unavailable', cacheRead: null, cacheWrite: 0, promptTokens: Number.MAX_SAFE_INTEGER, requestKind: 'unknown',
      maxTokensAvailability: 'unobserved', engineMaxTokens: Number.MAX_SAFE_INTEGER, effectiveMaxTokens: Number.MAX_SAFE_INTEGER + 1 };
    const call = { maxOutputTokens: 900, admitNo: 1, role: 'coordinator', hostProjectionBytes: 0, observedProvider: 'p', observedModel: 'm' };
    const records = [
      { op: 'model.usage', detail: old }, { op: 'model.usage', detail: full }, { op: 'model.usage', detail: illegal }, { op: 'model.usage', detail: mixed },
      { op: 'model.call', detail: call }, { op: 'model.call', detail: { ...call, admitNo: 2, requestKind: 'primary' } },
      { op: 'model.call', detail: { ...call, admitNo: 3, requestKind: 'unknown' } }, { op: 'model.call', detail: { ...call, admitNo: 4, requestKind: SECRET } }
    ];
    records.forEach((e, i) => { const record: AuditRecord = { seq: i + 1, t: i + 1, at: startedAt + i + 1, allow: true, sessionID: 'root', role: 'coordinator', ...e }; ledger.append(record); });
    await ledger.finalize({ status: 'completed', model: 'fake/model', budget: { maxModelCalls: 10, maxObservableTokens: 1000 }, usage: { availability: 'reported', observableTokens: 12, lowerBound: false } });
    const rows: Array<{ op: string; facts?: Record<string, unknown> }> = (await readFile(join(dir, 'progress.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    const facts = (op: string) => rows.filter(r => r.op === op).map(r => r.facts);
    expect(facts('model.usage')).toEqual([
      old,
      full,
      { ...old, admitNo: 3 },
      { ...old, admitNo: 4, promptAvailability: 'unavailable', cacheRead: null, cacheWrite: 0, promptTokens: Number.MAX_SAFE_INTEGER, requestKind: 'unknown',
        maxTokensAvailability: 'unobserved', engineMaxTokens: Number.MAX_SAFE_INTEGER }]);
    expect(facts('model.call')).toEqual([
      { admitNo: 1, maxOutputTokens: 900, hostProjectionBytes: 0, role: 'coordinator' },
      { admitNo: 2, maxOutputTokens: 900, hostProjectionBytes: 0, role: 'coordinator', requestKind: 'primary' },
      { admitNo: 3, maxOutputTokens: 900, hostProjectionBytes: 0, role: 'coordinator', requestKind: 'unknown' },
      { admitNo: 4, maxOutputTokens: 900, hostProjectionBytes: 0, role: 'coordinator' }]);
  });
});

// ---------------------------------------------------------------- V19 Batch 4a context pressure end-to-end

describe('V19 Batch 4a ControlService context pressure end-to-end', () => {
  const LIMITS = new Map<string, number>([['p/m', 128_000]]);
  const sdkUser = (id: string, sessionID: string) => ({ info: { id, sessionID, role: 'user', time: { created: Date.now() - 100 } }, parts: [] });
  const sdkAssistant = (sessionID: string, id: string, parentID: string, tokens: Record<string, unknown>, finish = 'stop') => ({
    info: { id, sessionID, role: 'assistant', parentID, finish, time: { created: Date.now() - 50, completed: Date.now() }, tokens },
    parts: [{ type: 'text', text: 'done' }]
  });
  const notice = (childID: string, ref: string, messageID: string, state: 'completed' | 'error' = 'completed') => ({
    agent: 'coordinator', messageID,
    parts: [{ type: 'text', synthetic: true, text: `<task id="${childID}" state="${state}">\n<summary>Background task ${state === 'completed' ? 'completed' : 'failed'}: [ctf:${ref}]</summary>\n<task_result>report</task_result>\n</task>` }]
  });

  function pressureFixture(options: { budget?: Record<string, unknown>; limits?: Map<string, number> } = {}) {
    const sdk = new Map<string, any[]>();
    const h = createControlHarness(temp, {
      runId: 'v4a',
      budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4, ...(options.budget ?? {}) } as never,
      challenges: [{ id: 'X' }],
      expiresInMs: 3_600_000,
      ...(options.limits ? { modelContextLimits: options.limits } : {})
    });
    const defaultMessages = h.client.session.messages.bind(h.client.session);
    (h.client.session as any).messages = async (input: { sessionID: string }) => input.sessionID === 'root'
      ? defaultMessages(input) : { data: sdk.get(input.sessionID) ?? [] };
    const audit = (op: string) => h.service.audit.filter(a => a.op === op);
    const modelCall = (child: string, body: Record<string, unknown> = {}) =>
      h.service.handle(child, 'model.call', { agent: 'domain-solver', provider: 'p', model: 'm', ...body }) as Promise<any>;
    return { ...h, sdk, audit, modelCall };
  }

  const highPromptTokens = { input: 100, output: 1, reasoning: 0, cache: { read: 95_900 } };

  it('T4a-06 background completion backfills cache.read via observeModelMessages, audits once and renders decisionFacts', async () => {
    const f = pressureFixture({ budget: { contextPressureWarnRatio: 0.75 }, limits: LIMITS });
    const child = 'solver-a';
    const ref = await f.dispatch(child, { role: 'domain-solver', challenge: 'X', background: true, messageID: 'u1' });
    const execution = f.execution(child);
    expect(execution.ref).toBe(ref);
    await f.modelCall(child, { messageID: 'u1', requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 4096 });
    f.sdk.set(child, [sdkUser('u1', child), sdkAssistant(child, 'a1', 'u1', highPromptTokens, 'stop')]);
    const reply = await f.service.handle('root', 'chat.message', notice(child, ref, 'notice-1')) as any;
    expect(reply.completionDisplays).toHaveLength(1);
    expect(reply.completionDisplays[0].decisionFacts.contextPressure).toEqual({
      promptTokens: 96_000, contextLimit: 128_000, ratio: 0.75, effectiveMaxTokens: 4096, recommendFreshSession: true
    });
    const pressure = f.audit('context.pressure');
    expect(pressure).toHaveLength(1);
    expect(pressure[0]).toMatchObject({ sessionID: child, role: 'domain-solver', challengeId: 'X', allow: true });
    expect(pressure[0]!.detail).toEqual({ execution: ref, admitNo: 1, trigger: 'ratio', promptTokens: 96_000, contextLimit: 128_000,
      ratio: 0.75, effectiveMaxTokens: 4096, lengthCalls: 0 });
    expect(Object.keys(pressure[0]!.detail as object).sort()).toEqual(['admitNo', 'contextLimit', 'effectiveMaxTokens', 'execution', 'lengthCalls', 'promptTokens', 'ratio', 'trigger']);
    // The accepted observeModelMessages side effect settled the still-active admission.
    expect(f.audit('model.settled')).toHaveLength(1);
    // decisionFacts is a pure read: repeated reads never add audit records.
    const facts = internalsOf(f.service).decisionFacts(execution);
    expect(facts.contextPressure).toEqual(reply.completionDisplays[0].decisionFacts.contextPressure);
    expect(internalsOf(f.service).decisionFacts(execution).contextPressure).toEqual(facts.contextPressure);
    expect(f.audit('context.pressure')).toHaveLength(1);
    // Same-messageID replay returns the cached reply and writes no second context.pressure audit.
    const replay = await f.service.handle('root', 'chat.message', notice(child, ref, 'notice-1')) as any;
    expect(replay).toEqual(reply);
    expect(f.audit('context.pressure')).toHaveLength(1);
    await expect(f.service.handle('root', 'chat.message', notice(child, ref, 'notice-2'))).rejects.toThrow('duplicate completion');
    expect(f.audit('context.pressure')).toHaveLength(1);
    // The internal receiveCompletion same-messageID replayed branch also never re-evaluates.
    const replayed = await internalsOf(f.service).receiveCompletion('root', notice(child, ref, 'notice-1'));
    expect(replayed.replayed.has(ref)).toBe(true);
    expect(f.audit('context.pressure')).toHaveLength(1);
  });

  it('T4a-07 synchronous completion evaluates once, duplicate tool.after is idempotent and promotion never evaluates early', async () => {
    const f = pressureFixture({ budget: { contextPressureWarnRatio: 0.75 }, limits: LIMITS });
    const child = 'solver-sync';
    const ref = await f.dispatch(child, { role: 'domain-solver', challenge: 'X', background: false, messageID: 'u1' });
    await f.modelCall(child, { messageID: 'u1', requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 4096 });
    f.sdk.set(child, [sdkUser('u1', child), sdkAssistant(child, 'a1', 'u1', highPromptTokens, 'stop')]);
    const output = `<task id="${child}" state="completed">\n<task_result>report</task_result>\n</task>`;
    const after = await f.service.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-1', metadata: { parentSessionId: 'root', sessionId: child }, output }) as any;
    expect(after.syncDisplay.decisionFacts.contextPressure).toEqual({
      promptTokens: 96_000, contextLimit: 128_000, ratio: 0.75, effectiveMaxTokens: 4096, recommendFreshSession: true
    });
    expect(f.audit('context.pressure')).toHaveLength(1);
    expect(f.audit('context.pressure')[0]!.detail).toMatchObject({ execution: ref, admitNo: 1, trigger: 'ratio', ratio: 0.75 });
    expect(await f.service.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-1', metadata: { parentSessionId: 'root', sessionId: child }, output })).toEqual({ ok: true });
    expect(f.audit('context.pressure')).toHaveLength(1);
    const execution = f.execution(child);
    for (let i = 0; i < 3; i++) expect(internalsOf(f.service).decisionFacts(execution).contextPressure!.ratio).toBe(0.75);
    expect(f.audit('context.pressure')).toHaveLength(1);

    // Promotion (background metadata) keeps the sync execution running, returns no pressure fact and writes no audit.
    const p = pressureFixture({ budget: { contextPressureWarnRatio: 0.75 }, limits: LIMITS });
    const promotedChild = 'solver-promoted';
    const promotedRef = await p.dispatch(promotedChild, { role: 'domain-solver', challenge: 'X', background: false, messageID: 'u1' });
    await p.modelCall(promotedChild, { messageID: 'u1', requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 4096 });
    p.sdk.set(promotedChild, [sdkUser('u1', promotedChild), sdkAssistant(promotedChild, 'a1', 'u1', highPromptTokens, 'stop')]);
    const promoted = await p.service.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-1',
      metadata: { parentSessionId: 'root', sessionId: promotedChild, background: true }, output: 'running' }) as any;
    expect(promoted.syncDisplay.decisionFacts).not.toHaveProperty('contextPressure');
    expect(p.execution(promotedChild)).toMatchObject({ ref: promotedRef, state: 'running' });
    expect(internalsOf(p.service).executionContextPressure.has(promotedRef)).toBe(false);
    expect(internalsOf(p.service).decisionFacts(p.execution(promotedChild))).not.toHaveProperty('contextPressure');
    expect(p.audit('context.pressure')).toHaveLength(0);
  });

  it('T4a-07 synchronous localStop evaluates once before building syncDisplay', async () => {
    const f = pressureFixture({ budget: { contextPressureWarnRatio: 0.75, modelRequestTimeoutMs: 1_000 }, limits: LIMITS });
    const child = 'solver-stop';
    const ref = await f.dispatch(child, { role: 'domain-solver', challenge: 'X', background: false, messageID: 'u1' });
    await f.modelCall(child, { messageID: 'u1', requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 4096 });
    await f.service.handle(child, 'model.event', { kind: 'message', messageID: 'a1', parentID: 'u1', created: Date.now() - 10, finish: 'length', tokens: highPromptTokens });
    const hit = f.service.checkModelReliabilityDetailed({}, Date.now() + 2_000, { rootSessionId: 'root' });
    expect(hit).toMatchObject({ action: 'isolate_child', sessionID: child });
    await f.service.isolateChildReliabilityStop(child, hit!.reason);
    const after = await f.service.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-1',
      metadata: { parentSessionId: 'root', sessionId: child }, output: '<task id="solver-stop" state="error">aborted</task>' }) as any;
    expect(after.syncDisplay).toMatchObject({ localStop: { reason: 'child_model_request_timeout' },
      decisionFacts: { contextPressure: { promptTokens: 96_000, contextLimit: 128_000, ratio: 0.75, effectiveMaxTokens: 4096, recommendFreshSession: true } } });
    expect(f.audit('context.pressure')).toHaveLength(1);
    expect(f.audit('context.pressure')[0]!.detail).toMatchObject({ execution: ref, trigger: 'ratio', ratio: 0.75 });
  });

  it('T4a-08 default off writes zero pressure audits, zero contextPressure keys and does not call observeModelMessages', async () => {
    const f = pressureFixture({ limits: LIMITS });
    const child = 'solver-off';
    const ref = await f.dispatch(child, { role: 'domain-solver', challenge: 'X', background: true, messageID: 'u1' });
    await f.modelCall(child, { messageID: 'u1', requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 1024 });
    f.sdk.set(child, [sdkUser('u1', child), sdkAssistant(child, 'a1', 'u1', highPromptTokens, 'length')]);
    const reply = await f.service.handle('root', 'chat.message', notice(child, ref, 'notice-off')) as any;
    expect(internalsOf(f.service).contextPressureConfigured()).toBe(false);
    expect(reply.completionDisplays[0].decisionFacts).not.toHaveProperty('contextPressure');
    expect(f.audit('context.pressure')).toHaveLength(0);
    // Without the 4a opt-in observeModelMessages is not called at hand-back: the active admission stays unsettled.
    expect(f.audit('model.settled')).toHaveLength(0);
    expect(f.service.modelCallSnapshot()[0]).toMatchObject({ outcome: null, finish: null });
  });

  it('T4a-08 root Coordinator never binds an executionRef, caches pressure or writes a context.pressure audit', async () => {
    const f = pressureFixture({ budget: { contextPressureWarnRatio: 0.75 }, limits: LIMITS });
    await f.service.handle('root', 'model.call', { agent: 'coordinator', provider: 'p', model: 'm', messageID: 'u1', requestKind: 'primary',
      requestMaxTokensObserved: true, engineMaxTokens: 4096 });
    await f.service.handle('root', 'model.event', { kind: 'message', messageID: 'a1', parentID: 'u1', created: Date.now() - 10, completed: Date.now(), finish: 'stop', tokens: highPromptTokens });
    expect(f.service.modelCallSnapshot()[0]).not.toHaveProperty('executionRef');
    expect(f.service.executionSnapshot()).toHaveLength(0);
    await f.service.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'root-next' });
    expect(f.audit('context.pressure')).toHaveLength(0);
    expect(internalsOf(f.service).executionContextPressure.size).toBe(0);
  });

  it('T4a-09 resuming the same child session is not refused and execution #2 does not inherit execution #1 pressure', async () => {
    const f = pressureFixture({ budget: { contextPressureWarnRatio: 0.75 }, limits: LIMITS });
    const child = 'solver-resume';
    const ref1 = await f.dispatch(child, { role: 'domain-solver', challenge: 'X', background: true, messageID: 'u1' });
    await f.modelCall(child, { messageID: 'u1', requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 4096 });
    f.sdk.set(child, [sdkUser('u1', child), sdkAssistant(child, 'a1', 'u1', highPromptTokens, 'stop')]);
    const first = await f.service.handle('root', 'chat.message', notice(child, ref1, 'resume-notice-1')) as any;
    expect(first.completionDisplays[0].decisionFacts.contextPressure).toMatchObject({ ratio: 0.75 });
    expect(f.audit('context.pressure')).toHaveLength(1);
    // Resume the same childID through task_id: allowed (no hard refusal under context pressure).
    const ref2 = await f.dispatch(child, { role: 'domain-solver', challenge: 'X', background: true, resume: true, messageID: 'u2' });
    expect(ref2).not.toBe(ref1);
    expect(f.service.bindings.get(child)?.state).toBe('active');
    expect(f.execution(child)).toMatchObject({ ref: ref2, state: 'running' });
    await f.modelCall(child, { messageID: 'u2', requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 4096 });
    f.sdk.set(child, [sdkUser('u2', child), sdkAssistant(child, 'a2', 'u2', { input: 100, output: 1, reasoning: 0, cache: { read: 9_000 } }, 'stop')]);
    const second = await f.service.handle('root', 'chat.message', notice(child, ref2, 'resume-notice-2')) as any;
    expect(second.completionDisplays[0].decisionFacts).not.toHaveProperty('contextPressure');
    expect(f.audit('context.pressure')).toHaveLength(1);
    expect(f.audit('context.pressure')[0]!.detail).toMatchObject({ execution: ref1 });
    expect(internalsOf(f.service).executionContextPressure.get(ref2)).toBeNull();
  });
});

// ---------------------------------------------------------------- V26 hypothesis cadence at the hand-back

describe('V26 §2.3: the hand-back keeps the hypothesis cadence it was first given', () => {
  const ordinary = '<task id="solver" state="completed">\n<task_result>report</task_result>\n</task>';
  async function handBackFixture(background: boolean) {
    const h = createControlHarness(temp, { runId: 'v26', budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4 }, challenges: [{ id: 'X' }] });
    const ref = await h.dispatch('solver', { challenge: 'X', background, callID: 'dispatch', messageID: 'u1' });
    const inner = internalsOf(h.service);
    let seq = 0;
    const settleOne = () => inner.noteSettledExperiment({ tool: 'http.request', execution: ref, challengeId: 'X' }, 'completed', false, ++seq, 'fp');
    const after = (metadata: Record<string, unknown> = {}, output = ordinary) => h.service.handle('root', 'tool.after',
      { tool: 'task', callID: 'dispatch', metadata: { parentSessionId: 'root', sessionId: 'solver', ...metadata }, output }) as Promise<any>;
    const notice = () => h.service.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'n1', parts: [{ type: 'text', synthetic: true,
      text: `<task id="solver" state="completed">\n<summary>Background task completed: [ctf:${ref}]</summary>\n<task_result>report</task_result>\n</task>` }] }) as Promise<any>;
    return { ref, settleOne, wrote: () => inner.noteWorkbookWrite(ref, 'hypotheses'), after, notice, live: () => inner.decisionFacts(h.execution('solver')) };
  }

  it('background: a replayed notice returns the first snapshot even though the live facts moved on', async () => {
    const f = await handBackFixture(true);
    f.settleOne(); f.settleOne();
    const first = await f.notice();
    expect(first.completionDisplays[0].decisionFacts).toMatchObject({ experimentsSinceHypothesis: 2, hypothesisWritten: false });
    expect(completionText(first.completionDisplays[0])).toContain(', experiments_since_hypothesis=2, hypothesis_written=false');
    f.wrote();
    expect(f.live()).toMatchObject({ experimentsSinceHypothesis: 0, hypothesisWritten: true });
    expect(await f.notice()).toEqual(first);
  });

  it('sync: the final value is shown once', async () => {
    const f = await handBackFixture(false);
    f.settleOne(); f.wrote(); f.settleOne();
    const { syncDisplay } = await f.after();
    expect(syncDisplay.decisionFacts).toMatchObject({ experimentsSinceHypothesis: 1, hypothesisWritten: true });
    expect(syncText(syncDisplay)).toContain(', experiments_since_hypothesis=1, hypothesis_written=true');
    expect(await f.after()).toEqual({ ok: true });
  });

  it('sync promoted to background: the running snapshot is shown once and never refreshed by a repeated reply', async () => {
    const f = await handBackFixture(false);
    f.settleOne();
    const { syncDisplay } = await f.after({ background: true }, 'running');
    expect(syncDisplay.decisionFacts).toMatchObject({ experimentsSinceHypothesis: 1, hypothesisWritten: false });
    f.wrote(); f.settleOne(); f.settleOne();
    expect(await f.after({ background: true }, 'running')).toEqual({ ok: true });
    expect(await f.after()).toEqual({ ok: true });
    expect(syncDisplay.decisionFacts).toMatchObject({ experimentsSinceHypothesis: 1, hypothesisWritten: false });
    expect(f.live()).toMatchObject({ experimentsSinceHypothesis: 2, hypothesisWritten: true });
    // A promoted execution has no accepted background notice today, so no second display can carry newer values.
    await expect(f.notice()).rejects.toThrow('duplicate completion');
  });
});
