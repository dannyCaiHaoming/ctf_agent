// 劇本式組裝的預設行為（V35 §3B）與復現範本的可執行性；覆寫點由三個試點檔涵蓋。
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { reportedPromptUsage } from './helpers/model-call-records.js';
import { createStateMachineScenario } from './helpers/state-machine-fixture.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('createStateMachineScenario', () => {
  it('以真實狀態機組出 root 與執行中的子會話，到期時間從現在起算', () => {
    const before = Date.now();
    const scenario = createStateMachineScenario();
    const { binding, execution } = scenario.openChild();
    expect(scenario.options.expiresAt).toBeGreaterThanOrEqual(before + 600_000);
    expect(scenario.root.role).toBe('coordinator');
    expect(binding).toMatchObject({ sessionID: 's1', role: 'domain-solver', challengeId: 'X' });
    expect(execution.state).toBe('running');
    expect(scenario.solver.contextSnapshot(binding).turn).toEqual({ dispatchedAt: execution.dispatchedAt, modelCalls: 0 });
  });

  it('模型紀錄與壓縮序號依 execution 分開', () => {
    const scenario = createStateMachineScenario();
    const one = scenario.openChild('s1'), two = scenario.openChild('s2');
    for (const admitNo of [1, 6]) scenario.addModelRecord({ admitNo, executionRef: one.execution.ref });
    scenario.confirmCompaction(one.execution.ref, 5);
    scenario.confirmCompaction(one.execution.ref, 2);
    expect(scenario.solver.contextSnapshot(one.binding).cadence).toMatchObject({ compactions: 2, calls_since_compaction: 1 });
    expect(scenario.solver.contextSnapshot(two.binding).cadence).toMatchObject({ compactions: 0, calls_since_compaction: 0 });
  });

  it('預設時間保留與停止狀態由 state 控制', () => {
    // closure 只在預算有設定任一收束條件時追蹤；時間保留本身由 `timeReserve` 決定。
    const scenario = createStateMachineScenario({ budget: { contextPressureWarnRatio: 0.5, solverClosureReserveMs: 1 } });
    scenario.solver.setModelContextLimits(new Map([['p/m', 100]]));
    const { binding, execution } = scenario.openChild();
    scenario.addModelRecord({ admitNo: 1, executionRef: execution.ref, promptUsage: reportedPromptUsage(90) });
    scenario.state.reserveActive = true;
    expect(scenario.solver.contextSnapshot(binding).closure).toEqual({ state: 'closure', reason: 'time_reserve' });
    execution.state = 'completed';
    scenario.state.stopped = true;
    expect(scenario.solver.recordExecutionContextPressure(execution)).toBeUndefined();
    scenario.state.stopped = false;
    expect(scenario.solver.recordExecutionContextPressure(execution)).toBeDefined();
    expect(scenario.auditOps()).toEqual(expect.arrayContaining(['solver.closure', 'context.pressure']));
  });

  it('queueReasoningUpdate 只排入佇列，drain 之後才寫事件', () => {
    const scenario = createStateMachineScenario({ budget: { heavyReasoningStepMs: 500 } });
    const { execution } = scenario.openChild();
    scenario.queueReasoningUpdate({ admitNo: 1, executionRef: execution.ref, reasoningDurationMs: 1000 });
    expect(scenario.events('model.heavy_reasoning')).toEqual([]);
    scenario.solver.drainRecordUpdates();
    expect(scenario.events('model.heavy_reasoning')).toEqual([expect.objectContaining({ admitNo: 1, trigger: 'duration' })]);
  });

  it('復現範本可由子程序執行，並重現 checkpoint、附帶與寬限用盡', () => {
    const script = join(REPO, 'tests', 'manual', 'state-machine-repro-template.ts');
    const run = spawnSync(process.execPath, ['--import', 'tsx', script], { cwd: REPO, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const { events } = JSON.parse(run.stdout) as { events: Array<Record<string, unknown>> };
    expect(events).toMatchObject([
      { op: 'solver.checkpoint', reason: 'turn_model_calls', primaryCalls: 3, compactions: 1, primaryCallsSinceCompaction: 1 },
      { op: 'solver.checkpoint.presented', admitNo: 5 },
      { op: 'solver.closure', trigger: 'checkpoint_grace_exhausted', graceCalls: 1 },
    ]);
  }, 60_000);
});
