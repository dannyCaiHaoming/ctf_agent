import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactPublisher } from '../../apps/launcher/src/artifact-tools.js';
import { CandidatePackages } from '../../apps/launcher/src/candidate-package-tools.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { AuditView } from '../../apps/launcher/src/control/audit-view.js';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import { EvidenceFacts } from '../../apps/launcher/src/control/evidence-facts.js';
import { ProcessRecorder } from '../../apps/launcher/src/control/process-recorder.js';
import { ResourceLedger } from '../../apps/launcher/src/control/resource-ledger.js';
import type { ControlOptions, Role } from '../../apps/launcher/src/control/types.js';
import { addRootSession, createDispatch, createIdleSolver, createQuietLedger, openChildSession } from './helpers/state-machine-fixture.js';

// V23：ProcessRecorder 搭真的狀態機與 ExperienceStore；session 訊息與 facade 的序列區檢查用窄假件。
const T0 = 1_000_000;
const PAUSED = 'history persistence failed; exploration paused for challenge';
let dir: string;
const stores: ExperienceStore[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); dir = mkdtempSync(join(tmpdir(), 'v23-recorder-')); });
afterEach(() => { vi.useRealTimers(); for (const s of stores.splice(0)) s.db.close(); rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const store = new ExperienceStore(join(dir, 'experience.sqlite'), []);
  stores.push(store);
  const texts = new Map<string, string>();
  const world = { queued: [] as string[], skills: [] as Array<[string | undefined, unknown]>, completions: [] as never[], stopReason: undefined as string | undefined };
  const options = { budget: { maxModelCalls: 100, maxObservableTokens: 1000 }, expiresAt: T0 + 600_000, runId: 'A', challenges: [{ id: 'X', title: 'synthetic' }],
    experienceStore: store, redactions: [],
    client: { session: { messages: async ({ sessionID }: { sessionID: string }) => ({ data: [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: texts.get(sessionID) ?? '' }] }] }) } } } as unknown as ControlOptions;
  const settings = new ControlSettings(options);
  const { dispatch, log } = createDispatch({ options, settings }, {
    onExecutionEnded: () => undefined, onExecutionCancelled: () => undefined, telemetryOf: execution => ledger.telemetry(execution)
  });
  const solver = createIdleSolver({ options, settings, dispatch, log });
  const ledger: ResourceLedger = createQuietLedger({ options, settings, dispatch, log }, solver);
  const evidence = new EvidenceFacts({
    options: () => options, settings: () => settings, audit: () => log.entries, auditView: () => new AuditView(log.entries, options),
    dispatch: () => dispatch, ledger: () => ledger, publicationSnapshot: () => []
  });
  const publications = new ArtifactPublisher();
  const recorder = new ProcessRecorder({
    options: () => options, record: (...entry) => log.record(...entry), auditEntries: () => log.entries, bindings: () => dispatch.bindings,
    dispatch: () => dispatch, ledger: () => ledger, solver: () => solver, evidence: () => evidence,
    skills: () => ({ recordCompletedSkill: (binding, name) => { world.skills.push([binding?.sessionID, name]); } }),
    publications: () => publications, packages: () => new CandidatePackages(publications),
    roots: () => ({ publishedDir: join(dir, 'published') }) as never,
    checkReconInQueue: async (_binding, name) => { world.queued.push(name); },
    stopReason: () => world.stopReason, executionSnapshot: () => dispatch.executionSnapshot(), completionSnapshot: () => world.completions,
    publicationSnapshot: () => [], verificationResultSnapshot: () => []
  });
  const root = addRootSession(dispatch, options.expiresAt, T0);
  const child = (sessionID = 's1', role: Role = 'domain-solver') => openChildSession(dispatch, root, sessionID, role, 'X', options.expiresAt, T0);
  const ops = (op: string) => log.entries.filter(e => e.op === op);
  return { store, texts, world, log, dispatch, ledger, solver, recorder, root, child, ops };
}

describe('ProcessRecorder：過程記錄', () => {
  it('每題只寫一筆 process.paused', () => {
    const f = setup();
    const { binding } = f.child();
    expect(f.recorder.isPaused('X')).toBe(false);
    f.recorder.pauseProcess(binding, 'k1');
    f.recorder.pauseProcess(binding, 'k2');
    expect(f.recorder.isPaused('X')).toBe(true);
    expect(f.recorder.processFailureView.get('X')).toEqual({ at: T0, callID: 'k1' });
    expect(f.ops('process.paused')).toHaveLength(1);
  });

  it('持久化失敗：closure 工具只記錄，其他工具拋錯', async () => {
    const f = setup();
    const { binding } = f.child();
    vi.spyOn(f.store, 'start').mockImplementation(() => { throw new Error('disk full'); });
    await f.recorder.recordProcess(binding, 'tool.before', { tool: 'ctf_artifact_publish', callID: 'k1' }, 'running');
    expect(f.ops('process.storage')).toEqual([expect.objectContaining({ allow: false, reason: 'storage failure', detail: 'Error: disk full' })]);
    await expect(f.recorder.recordProcess(binding, 'tool.before', { tool: 'ctf_http_request', callID: 'k2' }, 'running')).rejects.toThrow(PAUSED);
    expect(f.world.queued).toEqual(['artifact.publish', 'http.request']);
    expect(f.ops('process.paused')).toHaveLength(1);
  });

  it('job.run 的 tail 在寫入共享紀錄前移除；序列區檢查只在 running 時做', async () => {
    const f = setup();
    const { binding } = f.child();
    await f.recorder.recordProcess(binding, 'tool.before', { tool: 'job.run', callID: 'k1', args: {} }, 'running');
    await f.recorder.recordProcess(binding, 'tool.execute', { tool: 'job.run', callID: 'k1' }, 'completed',
      { state: 'exited', excerpts: { stdout: { data: 'head', tail: { data: 'private tail' } } } });
    expect(f.world.queued).toEqual(['job.run']);
    const stored = JSON.stringify(f.store.allRecords('A', 'X'));
    expect(stored).toContain('head');
    expect(stored).not.toContain('private tail');
  });

  it('skill 名稱回退到准入時的名稱，取用即刪；不記過程的角色也處理', async () => {
    const f = setup();
    const part = (callID: string, status: string) => ({ part: { sessionID: 'root', type: 'tool', tool: 'skill', callID, state: { status } } });
    f.recorder.noteSkillCall('root', 'k1', 'synthetic-skill');
    await f.recorder.processEvent('root', part('k1', 'completed'));
    expect(f.world.skills).toEqual([['root', 'synthetic-skill']]);
    expect(f.recorder.takeSkillCall('root', 'k1')).toBeUndefined();
    f.recorder.noteSkillCall('root', 'k2', 'other');
    await f.recorder.processEvent('root', part('k2', 'error'));
    expect(f.world.skills).toHaveLength(1);
    expect(f.recorder.takeSkillCall('root', 'k2')).toBeUndefined();
    expect(f.store.allRecords('A', 'X')).toEqual([]);
  });

  it('handoff 匯出按 note id 保留同一個 Promise', () => {
    const f = setup();
    const operation = Promise.resolve('frozen');
    expect(f.recorder.handoffExportOf(1)).toBeUndefined();
    f.recorder.registerHandoffExport(1, operation);
    expect(f.recorder.handoffExportOf(1)).toBe(operation);
  });
});

describe('ProcessRecorder：工作簿與學習輸入', () => {
  it('工作簿寫入次序：audit、遙測、noteWorkbookWrite、重置 streak；警告順序固定', () => {
    const f = setup();
    const { execution } = f.child();
    const order: string[] = [];
    vi.spyOn(f.solver, 'noteWorkbookWrite').mockImplementation((ref, slot) => { order.push(`write:${ref}:${slot}:${f.ledger.telemetry(ref).workbookEntries}:${f.ops('workbook.entry').length}`); });
    vi.spyOn(f.solver, 'resetSolverStreak').mockImplementation(session => { order.push(`reset:${session}`); });
    const written = f.recorder.recordWorkbookEntry('s1', f.store, 'X', { slot: 'hypotheses', text: 'synthetic', status: 'supported' }, { id: 7, sequence: 2 });
    expect(order).toEqual([`write:${execution.ref}:hypotheses:1:1`, 'reset:s1']);
    expect(written!.warnings).toHaveLength(1);
    expect(f.ops('workbook.entry')[0]!.detail).toMatchObject({ challenge: 'X', slot: 'hypotheses', id: 7, sequence: 2, status: 'supported', text: 'synthetic',
      execution: execution.ref, scope_present: false, evidence_ref_count: 0 });
    expect(f.recorder.recordWorkbookEntry('s1', f.store, 'X', { text: 'no slot' }, { id: 8, sequence: 3 })).toBeUndefined();
  });

  it('每種槽位都原樣傳給 noteWorkbookWrite；沒有 execution 的寫入不傳', () => {
    const f = setup();
    const { execution } = f.child();
    const writes = vi.spyOn(f.solver, 'noteWorkbookWrite');
    const premises = [{ statement: 'synthetic premise', status: 'assumed', refs: [] }];
    const entries = [{ slot: 'facts' }, { slot: 'questions' }, { slot: 'candidate' }, { slot: 'refuted', scope: 'synthetic scope', premises }, { slot: 'hypotheses', status: 'open' }];
    entries.forEach((entry, i) => f.recorder.recordWorkbookEntry('s1', f.store, 'X', { text: 'synthetic', ...entry }, { id: i + 1, sequence: i + 1 }));
    expect(writes.mock.calls).toEqual(entries.map(entry => [execution.ref, entry.slot]));
    f.recorder.coordinatorNote(f.root, { callID: 'k1', args: { challenge: 'X', slot: 'questions', text: 'synthetic question' } });
    expect(writes).toHaveBeenCalledTimes(entries.length);
  });

  it('Coordinator 重播直接返回，不重複寫 audit', () => {
    const f = setup();
    const body = { callID: 'k1', args: { challenge: 'X', slot: 'questions', text: 'synthetic question' } };
    const first = f.recorder.coordinatorNote(f.root, body);
    expect(f.recorder.coordinatorNote(f.root, body)).toEqual(first);
    expect(first).not.toHaveProperty('replayed');
    expect(f.ops('workbook.entry')).toHaveLength(1);
    expect(() => f.recorder.coordinatorNote(f.root, { args: { challenge: 'Z', slot: 'questions' } })).toThrow('the Coordinator must name a challenge of this run');
  });

  it('學習輸入：保持來源時間序；完成紀錄不變時沿用同一份', async () => {
    const f = setup();
    const first = f.child('s1');
    const second = f.child('s2', 'recon');
    f.texts.set('s1', 'solver return');
    f.texts.set('s2', 'recon return');
    const [episode] = await f.recorder.learningInputs();
    expect(episode).toMatchObject({ outcome: 'unsolved', end_reason: 'unknown' });
    expect((episode!.input as { sources: Array<{ ref: string }> }).sources.map(s => s.ref)).toEqual([`execution:${first.execution.ref}`, `execution:${second.execution.ref}`]);
    expect((await f.recorder.learningInputs())[0]).toBe(episode);
    f.world.completions = [{ challenge: 'X', intent: 'i', state: 'confirmed', solved: true } as never];
    const [solved] = await f.recorder.learningInputs();
    expect(solved).not.toBe(episode);
    expect(solved).toMatchObject({ outcome: 'solved', end_reason: 'trusted_completed' });
    expect(await f.recorder.learningInputs(true)).toEqual([]);
  });
});
