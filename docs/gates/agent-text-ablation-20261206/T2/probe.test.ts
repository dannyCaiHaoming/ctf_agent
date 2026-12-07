// Ablation probe for T2 (closuresSinceReview). Edge cases of the semantics stated in the task brief, driven by synthetic
// audit records straight into progressDigest / ProgressLedger (no ControlService).
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProgressLedger, progressDigest } from '../../apps/launcher/src/progress-ledger.js';

const clean: Array<() => void> = [];
afterEach(() => { for (const f of clean.splice(0)) f(); });

type Rec = { seq: number; t: number; at: number; sessionID: string; op: string; allow: boolean; detail?: unknown; role?: string; challengeId?: string };
let seq = 0;
const rec = (op: string, extra: Partial<Rec> = {}): Rec => { seq++; return { seq, t: seq, at: 1_800_000_000_000 + seq, sessionID: 's', op, allow: true, ...extra }; };
const closure = (challenge: string | undefined, trigger: string, extra: Partial<Rec> = {}) =>
  rec('solver.closure', { role: 'domain-solver', ...(challenge ? { challengeId: challenge } : {}), detail: { ...(challenge ? { challengeId: challenge } : {}), execution: 'ex', trigger }, ...extra });
const critic = (challenge?: string, extra: Partial<Rec> = {}) =>
  rec('progress.note', { role: 'recovery-critic', sessionID: 'critic', detail: { stage: 'recovery', route: 'redirect', summary: 'synthetic review', ...(challenge !== undefined ? { challenge } : {}) }, ...extra });
const entry = (challenge: string, slot: string, status?: string, extra: Partial<Rec> = {}) =>
  rec('workbook.entry', { role: 'domain-solver', challengeId: challenge, detail: { slot, id: seq + 100, sequence: seq, ...(status ? { status } : {}) }, ...extra });
const signals = (audit: Rec[]) => (progressDigest(audit as never, { runId: 'P' }) as any).stagnation as any[];
const sig = (audit: Rec[], ch: string) => signals(audit).find(s => s.challenge === ch);
const closuresOf = (audit: Rec[], ch: string) => sig(audit, ch)?.closuresSinceReview ?? 0;

async function markdown(audit: Rec[]) {
  const dir = mkdtempSync(join(tmpdir(), 'abl-t2-')); clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = new ProgressLedger({ directory: dir, runId: 'P', redactions: [] });
  await ledger.initialize();
  for (const r of audit) ledger.append(r as never);
  await ledger.finalize({ status: 'completed', model: 'fake/model', budget: { maxModelCalls: 5, maxObservableTokens: 100 }, usage: { availability: 'reported', observableTokens: 0, lowerBound: false } } as never);
  return readFileSync(join(dir, 'progress.md'), 'utf8');
}

describe('T2 STRESS', () => {
  it('stress-1 counts exploration closures (turn_model_calls, stagnation) and never time_reserve', () => {
    const a = [closure('X', 'turn_model_calls'), closure('X', 'stagnation'), closure('X', 'time_reserve'), closure('X', 'time_reserve')];
    expect(closuresOf(a, 'X')).toBe(2);
  });

  it('stress-2 denied closures are not counted', () => {
    const a = [closure('X', 'turn_model_calls', { allow: false }), closure('X', 'turn_model_calls')];
    expect(closuresOf(a, 'X')).toBe(1);
  });

  it('stress-3 a closure carrying its challenge only in detail.challengeId is attributed to that challenge', () => {
    const a = [rec('solver.closure', { role: 'domain-solver', detail: { challengeId: 'Y', execution: 'ex', trigger: 'turn_model_calls' } })];
    expect(closuresOf(a, 'Y')).toBe(1);
  });

  it('stress-4 a scoped Critic note resets only its challenge; padded challenge names are trimmed; unknown challenge resets nothing', () => {
    const a = [closure('X', 'turn_model_calls'), closure('Y', 'turn_model_calls'), closure('Y', 'stagnation'), critic('  X  ')];
    expect(closuresOf(a, 'X')).toBe(0);
    expect(closuresOf(a, 'Y')).toBe(2);
    const b = [closure('X', 'turn_model_calls'), critic('Z')];
    expect(closuresOf(b, 'X')).toBe(1);
  });

  it('stress-5 a legacy Critic note without challenge resets every challenge; a denied Critic note resets nothing', () => {
    const a = [closure('X', 'turn_model_calls'), closure('Y', 'turn_model_calls'), critic(undefined)];
    expect(closuresOf(a, 'X')).toBe(0);
    expect(closuresOf(a, 'Y')).toBe(0);
    const b = [closure('X', 'turn_model_calls'), critic(undefined, { allow: false }), critic('X', { allow: false })];
    expect(closuresOf(b, 'X')).toBe(1);
  });

  it('stress-6 a Coordinator note is not a review and resets nothing', () => {
    const a = [closure('X', 'turn_model_calls'), rec('progress.note', { role: 'coordinator', sessionID: 'root', detail: { stage: 'solve', route: 'continue', summary: 'x', challenge: 'X' } })];
    expect(closuresOf(a, 'X')).toBe(1);
  });

  it('stress-7 only a proposed (or status-less) candidate resets; withdrawn candidates and other slots do not', () => {
    expect(closuresOf([closure('X', 'turn_model_calls'), entry('X', 'candidate', 'withdrawn')], 'X')).toBe(1);
    expect(closuresOf([closure('X', 'turn_model_calls'), entry('X', 'facts')], 'X')).toBe(1);
    expect(closuresOf([closure('X', 'turn_model_calls'), entry('X', 'hypotheses', 'open')], 'X')).toBe(1);
    expect(closuresOf([closure('X', 'turn_model_calls'), entry('X', 'candidate', 'proposed')], 'X')).toBe(0);
    expect(closuresOf([closure('X', 'turn_model_calls'), entry('X', 'candidate')], 'X')).toBe(0);
    expect(closuresOf([closure('X', 'turn_model_calls'), entry('X', 'candidate', 'proposed', { allow: false })], 'X')).toBe(1);
  });

  it('stress-8 counting resumes after a reset and stays per challenge', () => {
    const a = [closure('X', 'turn_model_calls'), critic('X'), closure('X', 'stagnation'), closure('X', 'turn_model_calls'), closure('Y', 'turn_model_calls')];
    expect(closuresOf(a, 'X')).toBe(2);
    expect(closuresOf(a, 'Y')).toBe(1);
  });

  it('stress-9 closure-only challenges appear with zero outcome counters and render the no-fingerprint row, never "0 次"', async () => {
    const a = [closure('X', 'turn_model_calls'), closure('X', 'stagnation'), rec('stop_marked', { sessionID: 'root', detail: { reason: 'completed' } })];
    expect(sig(a, 'X')).toMatchObject({ consecutiveSameOutcome: 0, toolsSinceWorkbookChange: 0, closuresSinceReview: 2, repeatedOutcomes: [] });
    const md = await markdown(a);
    expect(md).toContain('- `X`: 無工具結果指紋；自上次 Critic／候選後觸發探索 closure 2 次');
    expect(md).not.toContain('- `X`: 最近連續相同結果 0 次');
  });

  it('stress-10 a challenge with neither outcomes nor closures is not listed', () => {
    const a = [closure('X', 'time_reserve'), critic('X')];
    expect(sig(a, 'X')).toBeUndefined();
  });
});
