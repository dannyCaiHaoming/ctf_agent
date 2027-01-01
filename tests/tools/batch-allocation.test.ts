/**
 * 批次靜態分配的純函式案例（L1）：只算限額與拒絕條件，不建目錄、不連線。
 */
import { describe, expect, it } from 'vitest';
import { MAX_TIMER_MS, planBatch, share, type BatchPlanInput, type ConsumableAllocation } from '../../apps/launcher/src/allocation.js';
import { RunBudget } from '../../apps/launcher/src/budget.js';
import type { Budget, CallbackDeploymentConfig } from '../../apps/launcher/src/profile.js';

const budget = (extra: Partial<Budget> = {}): Budget => ({
  wallClockMs: 300_000, maxSteps: 100, maxToolJobs: 100, maxObservableTokens: 100_000, httpRatePerSecond: 20, httpBurst: 50, maxHttpHops: 5000,
  maxProviderRetries: 3, maxContinuations: 2, callbackMaxActivePerSession: 4, allowHttpBatch: false, allowHttpBodyPacing: false, allowCallbackRespond: false,
  allowCallbackHttpStatic: false, allowAsyncJobs: false, requireVerification: false, solverMaxBranches: 0, solverBranchHttpMode: 'readonly', solverBranchAutoStart: true, ...extra
});
const challenges = (count: number, origins: readonly string[] = []) => Array.from({ length: count }, (_, i) => ({ id: `c${i}`, origins }));
const plan = (count: number, extra: Partial<BatchPlanInput> = {}) => planBatch({ batchId: 'b', challenges: challenges(count), budget: budget(), runId: i => `run_${i}`, ...extra });
const local: CallbackDeploymentConfig = { policy: 'allowed', backend: 'local-listener' };
const allocation = (value: number): ConsumableAllocation => ({ maxSteps: value, maxObservableTokens: value, maxToolJobs: value, maxHttpHops: value });

describe('consumable limits', () => {
  it('L1-01: splits a total with the remainder going to earlier entries', () => {
    expect([0, 1, 2].map(i => share(10, 3, i))).toEqual([4, 3, 3]);
    expect(plan(3, { budget: budget({ maxSteps: 10 }) }).runs.map(run => run.limits.budget.maxSteps)).toEqual([4, 3, 3]);
  });

  it('L1-02: refuses the whole batch when any consumable total is smaller than the challenge count', () => {
    for (const field of ['maxSteps', 'maxObservableTokens', 'maxToolJobs', 'maxHttpHops'] as const) {
      expect(() => plan(3, { budget: budget({ [field]: 2 }) })).toThrow(`budget.${field} is smaller than challenge count`);
    }
  });

  it('L1-03: explicit allocations must cover exactly the listed ids with exactly positive integer fields', () => {
    const ok = { c0: allocation(1), c1: allocation(1) };
    expect(plan(2, { allocations: ok }).runs.map(run => run.limits.budget.maxSteps)).toEqual([1, 1]);
    const cover = /allocations must cover every challenge exactly once/, shape = /must set exactly maxSteps, maxObservableTokens, maxToolJobs, maxHttpHops as positive integers/;
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ c0: allocation(1) }, cover],
      [{ ...ok, c2: allocation(1) }, cover],
      [Object.create(ok) as Record<string, unknown>, cover],
      [{ ...ok, c1: { ...allocation(1), wallClockMs: 1 } }, shape],
      [{ ...ok, c1: { maxSteps: 1, maxObservableTokens: 1, maxToolJobs: 1 } }, shape],
      [{ ...ok, c1: allocation(0) }, shape],
      [{ ...ok, c1: allocation(1.5) }, shape],
      [{ ...ok, c1: allocation(Number.MAX_SAFE_INTEGER + 1) }, shape],
      [{ ...ok, c1: allocation(Infinity) }, shape]
    ];
    for (const [allocations, pattern] of bad) expect(() => plan(2, { allocations: allocations as Record<string, ConsumableAllocation> })).toThrow(pattern);
    expect(() => plan(2, { budget: budget({ maxSteps: 1 }), allocations: ok })).toThrow('allocations exceed budget.maxSteps');
  });

  it('L1-04: accepts explicit allocations below the total and never hands out the remainder', () => {
    const runs = plan(2, { allocations: { c0: allocation(3), c1: allocation(2) } }).runs;
    expect(runs.map(run => [run.limits.budget.maxSteps, run.limits.budget.maxHttpHops])).toEqual([[3, 3], [2, 2]]);
  });

  it('L1-05: stays exact next to MAX_SAFE_INTEGER', () => {
    const max = Number.MAX_SAFE_INTEGER, huge = budget({ maxObservableTokens: max });
    const shares = plan(3, { budget: huge }).runs.map(run => run.limits.budget.maxObservableTokens);
    expect(shares.reduce((sum, n) => sum + BigInt(n), 0n)).toBe(BigInt(max));
    const tokens = (a: number, b: number) => ({ c0: { ...allocation(1), maxObservableTokens: a }, c1: { ...allocation(1), maxObservableTokens: b } });
    expect(() => plan(2, { budget: huge, allocations: tokens(max - 1, 2) })).toThrow('allocations exceed budget.maxObservableTokens');
    expect(plan(2, { budget: huge, allocations: tokens(max - 2, 2) }).runs).toHaveLength(2);
  });
});

describe('wall clock and concurrency', () => {
  it('L1-06: divides the window by fixed waves and leaves the remainder unused', () => {
    const planned = plan(5, { concurrency: 2, budget: budget({ wallClockMs: 300_002 }) });
    expect([planned.waves, planned.wallClockMs, planned.perRunWallClockMs]).toEqual([3, 300_002, 100_000]);
    expect(planned.runs.map(run => [run.wave, run.slot, run.limits.budget.wallClockMs])).toEqual([[0, 0, 100_000], [0, 1, 100_000], [1, 0, 100_000], [1, 1, 100_000], [2, 0, 100_000]]);
  });

  it('L1-07: keeps the whole window when everything fits one wave, and rejects too short or too long windows', () => {
    const one = plan(2, { concurrency: 9 });
    expect([one.effectiveConcurrency, one.waves, one.perRunWallClockMs]).toEqual([2, 1, 300_000]);
    expect(plan(2).effectiveConcurrency).toBe(2);
    expect(() => plan(3, { concurrency: 1, deadlineMs: 2999 })).toThrow('batch window per wave is shorter than 1000 ms');
    expect(plan(3, { concurrency: 1, deadlineMs: 3000 }).perRunWallClockMs).toBe(1000);
    expect(() => plan(1, { deadlineMs: 300_001 })).toThrow('batch deadline must not exceed budget.wallClockMs');
    expect(() => plan(1, { deadlineMs: MAX_TIMER_MS + 1 })).toThrow(`batch deadline must not exceed ${MAX_TIMER_MS} ms`);
    for (const deadlineMs of [0, -1, 1.5, Number.NaN]) expect(() => plan(1, { deadlineMs })).toThrow('batch deadline must be a positive integer of milliseconds');
    for (const concurrency of [0, -1, 1.5]) expect(() => plan(2, { concurrency })).toThrow('concurrency must be a positive integer');
  });

  it('L1-08/L1-09: splits the effective model limit by slot and refuses a limit smaller than the concurrency', () => {
    const branches = budget({ solverMaxBranches: 3 });
    expect(plan(2, { concurrency: 2, budget: branches }).runs.map(run => run.limits.modelSlots)).toEqual([3, 2]);
    // 第二波沿用同一 slot 的名額，不因最後一波有空位而重分。
    expect(plan(3, { concurrency: 2, budget: branches }).runs.map(run => run.limits.modelSlots)).toEqual([3, 2, 3]);
    expect(plan(2, { concurrency: 2 }).runs.map(run => run.limits.modelSlots)).toEqual([undefined, undefined]);
    expect(() => plan(2, { concurrency: 2, budget: budget({ maxConcurrentModelRequests: 1 }) })).toThrow('effective model request limit is smaller than concurrency');
  });

  it('L1-19: the verification reserve follows each run window', () => {
    for (const [perRun, reserve] of [[300_000, 60], [60_000, 15], [4_000, 1]] as const) {
      const planned = plan(2, { concurrency: 1, budget: budget({ wallClockMs: perRun * 2 }) });
      const limits = planned.runs[1]!.limits.budget, at = (left: number) => new RunBudget(limits, perRun, () => perRun - left);
      expect(limits.wallClockMs).toBe(perRun);
      expect(at(perRun).verifyReserveSeconds()).toBe(reserve);
      expect(at(reserve * 1000).verifyTimeRefusal()).toBeUndefined();
      expect(at(reserve * 1000 - 1).verifyTimeRefusal()).toMatchObject({ requiredSeconds: reserve });
    }
  });
});

describe('HTTP, callback and prefetch shares', () => {
  it('L1-10/L1-11: splits only the origins shared within a wave', () => {
    const planned = planBatch({ batchId: 'b', budget: budget({ httpBurst: 5 }), concurrency: 2, runId: i => `run_${i}`, challenges: [
      { id: 'a', origins: ['http://shared.test', 'http://shared.test', 'http://only-a.test'] }, { id: 'b', origins: ['http://shared.test'] }, { id: 'c', origins: ['http://shared.test'] }] });
    const [a, b, c] = planned.runs.map(run => run.limits.origins);
    expect(a!.get('http://shared.test')).toEqual({ burst: 3, ratePerSecond: 10, initialTokens: 3 });
    expect(b!.get('http://shared.test')).toEqual({ burst: 2, ratePerSecond: 10, initialTokens: 2 });
    expect(a!.get('http://only-a.test')).toEqual({ burst: 5, ratePerSecond: 20, initialTokens: 5 });
    expect([...a!.keys()]).toHaveLength(2);
    // 下一波重用同一名額時，不重新發滿桶。
    expect(c!.get('http://shared.test')).toEqual({ burst: 3, ratePerSecond: 10, initialTokens: 0 });
  });

  it('refuses a burst smaller than the number of challenges sharing an origin in one wave', () => {
    const shared = challenges(3, ['http://shared.test']);
    expect(() => planBatch({ batchId: 'b', challenges: shared, budget: budget({ httpBurst: 2 }), runId: String })).toThrow('budget.httpBurst is smaller than the concurrent challenges sharing an origin');
    expect(planBatch({ batchId: 'b', challenges: shared, budget: budget({ httpBurst: 2 }), concurrency: 2, runId: String }).runs).toHaveLength(3);
  });

  it('L1-14: paced writes are split over at most two concurrent runs', () => {
    const paced = budget({ allowHttpBodyPacing: true });
    expect(plan(2, { concurrency: 2, budget: paced }).runs.map(run => run.limits.pacedRun)).toEqual([1, 1]);
    expect(plan(2, { concurrency: 1, budget: paced }).runs.map(run => run.limits.pacedRun)).toEqual([2, 2]);
    expect(() => plan(3, { concurrency: 3, budget: paced })).toThrow('http body pacing allows at most 2 concurrent challenges');
    // 分段寫入未開啟時不因並發而拒絕，原工具照舊拒絕該參數。
    expect(plan(3, { concurrency: 3 }).runs).toHaveLength(3);
  });

  it('L1-15/L1-16: splits callback capacity over every challenge and refuses what cannot be split', () => {
    const limits = plan(3, { callback: local }).runs.map(run => run.limits.callback!);
    expect([limits.map(l => l.active), limits.map(l => l.created), limits.map(l => l.connections)]).toEqual([[6, 5, 5], [43, 43, 42], [6, 5, 5]]);
    expect(plan(16, { callback: local }).runs).toHaveLength(16);
    expect(() => plan(17, { callback: local })).toThrow('callback capacity cannot provide a positive allocation to every challenge');
    expect(plan(17, { callback: { policy: 'disabled' } }).runs.map(run => run.limits.callback)).toEqual(Array(17).fill(undefined));
    for (const fixed of [{ ...local, httpPort: 4444 }, { ...local, tcpPort: 4445 }]) {
      expect(() => plan(2, { concurrency: 2, callback: fixed })).toThrow('concurrent local callbacks require dynamic ports');
      expect(plan(2, { concurrency: 1, callback: fixed }).runs).toHaveLength(2);
    }
  });

  it('L1-17: a zero prefetch share stays zero', () => {
    const shares = plan(5).runs.map(run => run.limits.prefetch);
    expect(shares.map(p => p.runtimeUrls)).toEqual([1, 1, 1, 1, 0]);
    expect(shares.reduce((sum, p) => sum + p.mavenTotalBytes, 0)).toBe(512 * 1024 * 1024);
    expect(shares.reduce((sum, p) => sum + p.crates, 0)).toBe(2000);
  });
});
