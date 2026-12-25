// 狀態機復現範本（V35 §3B）。複製後改呼叫順序與預算即可重現自己的序列；不觸網、不啟動容器、不呼叫模型。
// 執行：npx --no-install tsx tests/manual/state-machine-repro-template.ts
// 只用次數型觸發：需要推進時間的情境請改在 vitest 內用假計時器。
import { createStateMachineScenario } from '../contract/helpers/state-machine-fixture.js';

const scenario = createStateMachineScenario({ budget: { solverCheckpointAfterModelCalls: 3, solverCheckpointGraceCalls: 1 } });
const { binding, execution } = scenario.openChild();

/** 一次模型請求的宿主順序：先取快照（決定這次請求附不附 checkpoint），再記帳，最後准入。 */
function modelCall(admitNo: number, requestKind: 'primary' | 'compaction' = 'primary') {
  const due = scenario.solver.contextSnapshot(binding).checkpoint;
  scenario.addModelRecord({ admitNo, executionRef: execution.ref, requestKind });
  const deliveries = due ? [{ checkpoint: { due: true, reason: due.view.reason, executionRef: due.executionRef } }] : [];
  scenario.solver.admitSolverCheckpoint(binding, admitNo, requestKind, deliveries, Date.now());
  return { admitNo, requestKind, attached: due?.view.reason ?? null };
}

const calls = [modelCall(1), modelCall(2), modelCall(3, 'compaction')];
scenario.confirmCompaction(execution.ref, 3);
calls.push(...[4, 5, 6, 7].map(admitNo => modelCall(admitNo)));

const events = scenario.log.entries.filter(entry => entry.op.startsWith('solver.')).map(entry => ({ op: entry.op, ...entry.detail as Record<string, unknown> }));
console.log(JSON.stringify({ executionRef: execution.ref, calls, events }, null, 2));
