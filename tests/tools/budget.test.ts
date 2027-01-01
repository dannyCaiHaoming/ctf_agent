import { expect, it } from 'vitest';
import { planBatch } from '../../apps/launcher/src/allocation.js';
import { BranchBudget, BranchBudgetExceeded, BranchClosed, branchReportReserveMs, BudgetExceeded, DeadlineExceeded, RunBudget } from '../../apps/launcher/src/budget.js';
import { RequestSemaphore } from '../../apps/launcher/src/model-stream.js';
import type { Budget } from '../../apps/launcher/src/profile.js';

const limits = { wallClockMs: 1000, maxSteps: 2, maxToolJobs: 1, maxObservableTokens: 100, httpRatePerSecond: 1, httpBurst: 2, maxHttpHops: 3 } as Budget;

it('目標流量：每題同時在途 8 個，分段寫入每題 1、整個 run 2，釋放後可再用', () => {
  const budget = new RunBudget(limits, Infinity), slots = Array.from({ length: 8 }, () => budget.admitHttp('a', false));
  expect(slots.every(s => typeof s === 'function')).toBe(true);
  expect(budget.admitHttp('a', false)).toBe('http limit');
  expect(budget.admitHttp('b', true)).toBeTypeOf('function');
  expect(budget.admitHttp('b', true)).toBe('http body pacing concurrency');
  expect(budget.admitHttp('c', true)).toBeTypeOf('function');
  expect(budget.admitHttp('d', true)).toBe('http body pacing concurrency');
  (slots[0] as () => void)();
  expect(budget.admitHttp('a', false)).toBeTypeOf('function');
});

it('目標流量：速率與總量依來源計算；取消的 hop 會退回', () => {
  let now = 0;
  const budget = new RunBudget(limits, Infinity, () => now);
  const undo = budget.admitHop('x') as () => void;
  budget.admitHop('x');
  expect(budget.admitHop('x')).toBe('http rate');
  undo();
  expect(budget.hops).toBe(1);
  now = 5000;
  budget.admitHop('x'); budget.admitHop('y');
  expect(budget.admitHop('y')).toBe('http run total');
});

it('並行會話的在途輸出先預留，不會一起衝過 token 上限', () => {
  const budget = new RunBudget(limits, Infinity);
  expect([budget.admitModelCall(80), budget.admitModelCall(80)]).toEqual([80, 20]);
  expect(() => budget.admitModelCall(1)).toThrow('maxSteps');
});


it('中點：牆鐘用掉一半或模型呼叫用掉一半，任一成立即為過半', () => {
  let now = 0;
  const budget = new RunBudget({ ...limits, wallClockMs: 10_000, maxSteps: 5, maxObservableTokens: 1_000 }, 10_000, () => now);
  now = 4_999;
  expect(budget.pastHalfway()).toBe(false);
  now = 5_000;
  expect(budget.pastHalfway()).toBe(true);
  now = 0;
  budget.admitModelCall(1); budget.admitModelCall(1);
  expect(budget.pastHalfway()).toBe(false);
  budget.admitModelCall(1);
  expect(budget.pastHalfway()).toBe(true);
  // 過半不等於低預算，上限與停止條件不變。
  expect(budget.runningLow()).toBe(false);
});

it('驗證時間保護：30 分鐘保留 90 秒、5 分鐘 60 秒，短批次封頂到牆鐘 25%', () => {
  const at = (wallClockMs: number, elapsedMs: number) => new RunBudget({ ...limits, wallClockMs }, wallClockMs, () => elapsedMs);
  expect(at(1_800_000, 0).verifyReserveSeconds()).toBe(90);
  expect(at(300_000, 0).verifyReserveSeconds()).toBe(60);
  expect(at(60_000, 0).verifyReserveSeconds()).toBe(15);
  expect(at(4_000, 0).verifyReserveSeconds()).toBe(1);
  expect(at(1_800_000, 1_720_000).verifyTimeRefusal()).toEqual({ leftSeconds: 80, requiredSeconds: 90 });
  expect(at(1_800_000, 1_710_000).verifyTimeRefusal()).toBeUndefined();
});

const shared = { ...limits, wallClockMs: 60_000, maxSteps: 40, maxToolJobs: 12, maxObservableTokens: 400_000, maxHttpHops: 40, httpBurst: 40, httpRatePerSecond: 40 } as Budget;
const usage = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 });

it('分支只限時間：超過舊子上限的呼叫、job 與 hop 照常准入，用量同時記進分支與共用預算', () => {
  const parent = new RunBudget(shared, Infinity, () => 0);
  const branch = new BranchBudget(parent, Infinity, Infinity, () => 0);
  for (let i = 0; i < 12; i++) branch.settleModelCall(branch.admitModelCall(100), usage(10, 20));
  branch.settleModelCall(branch.admitModelCall(100), undefined);
  for (let i = 0; i < 7; i++) branch.admitJob();
  for (let i = 0; i < 30; i++) expect(branch.admitHop(`http://t${i}.test`)).toBeTypeOf('function');
  expect(branch.atSoftLimit()).toBe(false);
  expect([parent.modelCalls, parent.tokens, parent.usageUnavailable, parent.jobs, parent.hops]).toEqual([13, 360, 1, 7, 30]);
  expect(branch.snapshot()).toMatchObject({ modelCalls: 13, observableTokens: 360, usageUnavailable: 1, observableTokensIsLowerBound: true, jobs: 7, httpHops: 30 });
  expect(branch.remaining()).toMatchObject({ modelCalls: 27, jobs: 5, httpHops: 10 });
});

it('回報保留時間：批次兩成夾在 5–20 秒，短批次不超過一半', () => {
  expect([5_000, 6_000, 10_000, 30_000, 90_000, 300_000].map(ms => branchReportReserveMs(ms))).toEqual([2_500, 3_000, 5_000, 6_000, 18_000, 20_000]);
});

it('分支時間：softDeadline 後拒絕新 job 但模型仍可用；剩餘秒數夾到本分支硬截止', () => {
  let now = 0;
  const parent = new RunBudget(shared, 60_000, () => now);
  const branch = new BranchBudget(parent, 30_000, 25_000, () => now);
  expect(branch.remaining().seconds).toBe(30);
  branch.admitJob();
  now = 25_000;
  expect(branch.atSoftLimit()).toBe(true);
  expect(() => branch.checkJobAvailable()).toThrow(BranchBudgetExceeded);
  expect(() => branch.admitJob()).toThrow('branch_budget_exceeded deadline');
  expect(branch.admitModelCall(1)).toBe(1);
  expect([parent.jobs, branch.jobs, branch.modelCalls]).toEqual([1, 1, 1]);
});

it('回報登記後拒絕新的模型、job 與 HTTP 准入；共用上限用完仍由父預算拒絕且不記到分支', () => {
  const parent = new RunBudget({ ...shared, maxSteps: 10, maxToolJobs: 0, maxHttpHops: 0 }, Infinity, () => 0);
  const branch = new BranchBudget(parent, Infinity, Infinity, () => 0);
  for (let i = 0; i < 10; i++) parent.settleModelCall(parent.admitModelCall(1), undefined);
  expect(() => branch.admitModelCall(1)).toThrow(BudgetExceeded);
  expect(() => branch.admitJob()).toThrow(BudgetExceeded);
  expect(branch.admitHop('http://t.test')).toBe('http run total');
  expect([branch.modelCalls, branch.jobs, branch.hops]).toEqual([0, 0, 0]);
  branch.close();
  for (const admit of [() => branch.admitModelCall(1), () => branch.checkJobAvailable(), () => branch.assertOpen()]) expect(admit).toThrow(BranchClosed);
  expect([branch.admitHop('http://t.test'), branch.admitHttp('c', false)]).toEqual(['branch_closed', 'branch_closed']);
});

it('目標流量：分支在途最多 6 個，其餘 2 個留給 lead；各題分開計', () => {
  const parent = new RunBudget(limits, Infinity);
  const branch = new BranchBudget(parent, Infinity, Infinity);
  const held = Array.from({ length: 6 }, () => branch.admitHttp('a', false));
  expect(held.every(s => typeof s === 'function')).toBe(true);
  expect(branch.admitHttp('a', false)).toBe('branch http limit');
  expect(branch.admitHttp('b', false)).toBeTypeOf('function');
  expect(parent.admitHttp('a', false)).toBeTypeOf('function');
  expect(parent.admitHttp('a', false)).toBeTypeOf('function');
  expect(parent.admitHttp('a', false)).toBe('http limit');
  (held[0] as () => void)();
  expect(branch.admitHttp('a', false)).toBeTypeOf('function');
});

it('全域請求名額：依序排隊，中止即退隊不佔名額，重複釋放只算一次', async () => {
  const slots = new RequestSemaphore(1), order: string[] = [], cancelled = new AbortController();
  const first = await slots.acquire();
  const dropped = slots.acquire(cancelled.signal).then(() => order.push('dropped-got-slot'), () => order.push('dropped'));
  const second = slots.acquire().then(release => { order.push('second'); return release; });
  const third = slots.acquire().then(release => { order.push('third'); return release; });
  cancelled.abort(new Error('stop'));
  await dropped;
  first(); first();
  const releaseSecond = await second;
  await new Promise(resolve => setImmediate(resolve));
  expect(order).toEqual(['dropped', 'second']);
  releaseSecond();
  (await third)();
  expect(order).toEqual(['dropped', 'second', 'third']);
  await expect(slots.acquire(cancelled.signal)).rejects.toThrow('stop');
});

// ---- 批次子 run：origin 名額、窗口起點、硬截止與未送出撤銷（L1） ----

const originLimits = { ...shared, httpRatePerSecond: 2, httpBurst: 3, maxHttpHops: 100 };
const admitted = (budget: RunBudget, origin: string) => typeof budget.admitHop(origin) === 'function';

it('L1-12: 下一波重用同一名額時從 0 起算，上一波最後瞬間用盡突發量也不重新發滿', () => {
  const planned = planBatch({ batchId: 'b', budget: { ...originLimits, wallClockMs: 20_000 }, concurrency: 1, runId: String,
    challenges: ['a', 'b'].map(id => ({ id, origins: ['http://t.test'] })) });
  let now = 9_999;
  const run = (wave: number) => {
    const limits = planned.runs[wave]!.limits;
    return new RunBudget(limits.budget, (wave + 1) * 10_000, () => now, { origins: limits.origins, windowStart: wave * 10_000 });
  };
  const first = run(0);
  expect([1, 2, 3, 4].map(() => admitted(first, 'http://t.test'))).toEqual([true, true, true, false]);
  now = 10_000;
  const second = run(1);
  expect(admitted(second, 'http://t.test')).toBe(false);
  now = 10_500;
  expect([admitted(second, 'http://t.test'), admitted(second, 'http://t.test')]).toEqual([true, false]);
});

it('L1-13: 小數速率均分後不超過原值，均分到 0 就拒絕；時間回退不重複計時，undo 只退一次', () => {
  const split = (rate: number, count: number) => planBatch({ batchId: 'b', budget: { ...originLimits, httpRatePerSecond: rate, httpBurst: count }, runId: String,
    challenges: Array.from({ length: count }, (_, i) => ({ id: `c${i}`, origins: ['http://t.test'] })) }).runs.map(r => r.limits.origins.get('http://t.test')!.ratePerSecond);
  for (const [rate, count] of [[0.5, 3], [0.1, 7], [1, 3], [20, 9]] as const) {
    const shares = split(rate, count);
    expect(shares.every(value => value > 0)).toBe(true);
    // 逐份以精確二進位分數相加，和不大於原值。
    const exact = (value: number) => { const view = new DataView(new ArrayBuffer(8)); view.setFloat64(0, value); const bits = view.getBigUint64(0); const exp = Number((bits >> 52n) & 0x7ffn); const frac = bits & 0xfffffffffffffn; return [exp ? frac | (1n << 52n) : frac, (exp || 1) - 1075] as const; };
    const parts = [...shares, rate].map(exact), low = Math.min(...parts.map(([, e]) => e));
    const scaled = parts.map(([m, e]) => m << BigInt(e - low)), total = scaled.pop()!;
    expect(scaled.reduce((a, b) => a + b, 0n) <= total).toBe(true);
  }
  expect(() => split(Number.MIN_VALUE, 2)).toThrow('budget.httpRatePerSecond cannot be divided');

  let now = 1000;
  const budget = new RunBudget({ ...originLimits, httpRatePerSecond: 1, httpBurst: 1 }, Infinity, () => now);
  const undo = budget.admitHop('x') as () => void;
  now = 500;
  expect(admitted(budget, 'x')).toBe(false);
  now = 1999;
  expect(admitted(budget, 'x')).toBe(false);
  undo(); undo();
  expect(budget.hops).toBe(0);
  expect([admitted(budget, 'x'), admitted(budget, 'x')]).toEqual([true, false]);
});

it('L1-21: 初始 token 為 0 時以窗口起點補充，第一次申請的時間不當作起點', () => {
  let now = 1500;
  const budget = new RunBudget(originLimits, Infinity, () => now, { origins: new Map([['o', { burst: 3, ratePerSecond: 2, initialTokens: 0 }]]), windowStart: 1000 });
  expect([admitted(budget, 'o'), admitted(budget, 'o')]).toEqual([true, false]);
});

it('L1-22: 到達硬截止的 hop 先停止 run 再拒單，不增加 hop 也不消耗 token', () => {
  let now = 999, stops = 0;
  const budget = new RunBudget(originLimits, 1000, () => now);
  budget.onDeadline(() => { stops++; });
  const branch = new BranchBudget(budget, 900, 800, () => now);
  now = 1000;
  expect([budget.admitHop('x'), branch.admitHop('x'), budget.admitHttp('c', false)]).toEqual(['deadline', 'deadline', 'deadline']);
  expect(stops).toBeGreaterThan(0);
  expect([budget.hops, branch.hops]).toEqual([0, 0]);
  expect(() => budget.admitModelCall(1)).toThrow(DeadlineExceeded);
  expect(() => branch.admitModelCall(1)).toThrow(DeadlineExceeded);
  expect(() => branch.checkJobAvailable()).toThrow(DeadlineExceeded);
  expect(budget.snapshot()).toMatchObject({ modelCalls: 0, jobs: 0, httpHops: 0 });
});

it('L1-23: 撤銷一筆未送出的預留只退回該筆父與分支計數', () => {
  const parent = new RunBudget({ ...shared, maxObservableTokens: 300 }, Infinity, () => 0);
  const branch = new BranchBudget(parent, Infinity, Infinity, () => 0);
  const mine = branch.admitModelCall(100), lead = parent.admitModelCall(100), other = branch.admitModelCall(100);
  branch.cancelUnsentModelCall(mine);
  expect([parent.modelCalls, branch.modelCalls, parent.tokens, parent.usageUnavailable, branch.usageUnavailable]).toEqual([2, 1, 0, 0, 0]);
  // 只有撤銷的那筆預留釋出。
  expect(parent.admitModelCall(1000)).toBe(100);
  parent.settleModelCall(lead, usage(1, 1));
  branch.settleModelCall(other, usage(2, 3));
  expect([parent.modelCalls, branch.modelCalls, parent.tokens, branch.tokens]).toEqual([3, 1, 7, 5]);
});
