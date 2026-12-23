import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ControlOptions } from '../../apps/launcher/src/control-service.js';
import { buildControlService } from './helpers/control-service-harness.js';

// V23：同時有多個不合法的建構參數時先回報哪一個，是呼叫端可觀察的行為，在此固定。
// 全部案例都在建構期拋出，不會啟動任何工作；workdir 指向不存在的目錄。

type Budget = Record<string, unknown>;
const build = (budget: Budget, extra: Partial<ControlOptions> = {}) => {
  const root = join(tmpdir(), 'ctf-validation-order-absent');
  return () => buildControlService({ client: {} as ControlOptions['client'], budget: { maxModelCalls: 1, maxObservableTokens: 1, ...budget } as ControlOptions['budget'],
    expiresAt: Date.now() + 60_000, workdir: join(root, 'opencode'), skillRoot: root, ...extra });
};

/** 依建構子回報順序排列；每一項都是單獨成立的不合法值。 */
const STAGES: ReadonlyArray<{ message: string; budget?: Budget; extra?: Partial<ControlOptions> }> = [
  { message: 'invalid isolationNoticeAckMs', extra: { isolationNoticeAckMs: 0 } },
  { message: 'invalid isolationWakeTimeoutMs', extra: { isolationWakeTimeoutMs: 0 } },
  { message: 'invalid http limit perSecond', budget: { httpRatePerSecond: 0 } },
  { message: 'invalid http limit burst', budget: { httpBurst: 0 } },
  { message: 'invalid http limit maxHopsPerRun', budget: { maxHttpHops: 0 } },
  { message: 'invalid target unreachable refusals', budget: { targetUnreachableRefusals: -1 } },
  { message: 'invalid target unreachable span', budget: { targetUnreachableSpanMs: 0 } },
  { message: 'invalid solver stagnation threshold', budget: { solverStagnationThreshold: 1 } },
  { message: 'invalid solver closure reserve', budget: { solverClosureReserveMs: 0 } },
  { message: 'invalid solver closure model calls', budget: { solverClosureAfterModelCalls: 0 } },
  { message: 'invalid solver closure after turn ms', budget: { solverClosureAfterTurnMs: 0 } },
  { message: 'invalid solver closure no-candidate reserve', budget: { solverClosureNoCandidateReserveMs: 0 } },
  { message: 'invalid budget.allowHttpBodyPacing', budget: { allowHttpBodyPacing: 'yes' } },
  { message: 'invalid callback max active per session', budget: { callbackMaxActivePerSession: 0 } }
];

describe('ControlService 建構參數驗證順序', () => {
  it.each(STAGES.map((stage, index) => ({ ...stage, index })))('$message 單獨成立', ({ message, budget, extra }) => {
    expect(build(budget ?? {}, extra)).toThrow(message);
  });

  it('同時不合法時回報順序較前者', () => {
    STAGES.forEach((first, i) => {
      for (const later of STAGES.slice(i + 1))
        expect(build({ ...later.budget, ...first.budget }, { ...later.extra, ...first.extra }), `${first.message} 先於 ${later.message}`).toThrow(first.message);
    });
  });

  it('預算欄位規則排在 solver 欄位之後、callback 上限之前', () => {
    for (const budget of [{ modelRequestTimeoutMs: 0 }, { solverCheckpointAfterModelCalls: 0 }]) {
      expect(build({ ...budget, callbackMaxActivePerSession: 0 })).toThrow(/^invalid (?!callback)/);
      expect(build({ ...budget, solverStagnationThreshold: 1 })).toThrow('invalid solver stagnation threshold');
    }
  });
});
