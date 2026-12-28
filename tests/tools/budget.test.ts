import { expect, it } from 'vitest';
import { RunBudget } from '../../apps/launcher/src/budget.js';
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
