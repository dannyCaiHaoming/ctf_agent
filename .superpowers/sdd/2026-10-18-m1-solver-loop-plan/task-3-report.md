# Task 3 report: offline M1 action-contract probe

## Result

Implemented the bounded CLI probe on branch `codex/m1-host-contract`. The command accepts a versioned M1 release profile, sends one `ProviderSolverDriver.decide` request per fixed historical request state, and records the action parser/materializer result, provider usage, model and template/tool versions, attempt count, and aggregate gate result. Reports are written as new JSON files; existing report paths are never overwritten. Provider errors are reduced to the error class so credentials and echoed request content do not enter the artifact.

The probe does not invoke runtime tools or start `SolverLoop`. It has no retry path. The four fixed cases cover:

1. Workspace file selection with a relative filename and a separate immutable artifact reference.
2. A running experiment whose admitted `job.run` step has a host-owned ID; the proposal omits that ID and matches the admitted tool/input.
3. A successful read observation followed by the compact semantic dispatch shape.
4. A dispatch that relies on host injection of hypothesis/experiment/step IDs, full material refs, state dependencies, and bounded budgets.

The compact dispatch materializer is now shared by `SolverLoop` and the probe. The gate requires at least 90% valid actions and all four historical cases to pass; therefore all four must pass in this batch.

## Files

- `apps/cli/src/commands/m1ContractProbe.ts`
- `apps/cli/src/main.ts` (probe command wiring only; pre-existing material staging changes are outside this task)
- `packages/supervisor/src/solver-loop.ts` and `packages/supervisor/src/index.ts` (shared materializer refactor/export)
- `tests/contract/m1-contract-probe.test.ts`
- `docs/gates/m1-contract-probe.md`

## Verification

- Focused: probe, provider driver, and SolverLoop host-bookkeeping tests — 19 passed.
- Full suite: `npm test` — 51 files, 293 tests passed.
- `npm run typecheck` — passed.
- `npm run build` — passed.
- `git diff --check` — passed.
- No live provider calls were made. This implementation turn intentionally stops before the controller's reviewed first batch, which is capped at four calls.

The deterministic fake-driver tests confirm four calls for four fixtures, case-level usage recording, parser/materializer rejection behavior, CLI flag parsing, and JSON report persistence. They are not real-model calibration or model-acceptance evidence.

## Follow-up safety cap

Before the first live batch, each fixed request's remaining token allowance and the driver's `maxTokens` control were capped at 4,096. That value proved too small because the production driver reserves a conservative UTF-8 prompt estimate before setting provider output tokens. Offline replay confirms all four cases were rejected before transport, so the batch sent zero provider requests and incurred no provider usage. The report is retained as a preflight diagnostic; it does not demonstrate model behavior.

Budget correction: retain one request per fixed case and no retries; set the **total** per-case admission cap to 6,144 (24,576 across the batch). The driver reserves prompt cost before computing its provider output limit, and the new test exercises that boundary through a fake transport.

## First live contract-probe batch

The first provider batch is recorded in [`docs/gates/m1-contract-probe-20261018-r2.json`](../../../docs/gates/m1-contract-probe-20261018-r2.json). Four responses were received; 2/4 actions were valid (50%), so the gate failed. The `job.run` action without model-authored `step_id` and the compact dispatch with host-injected bookkeeping passed. The workspace path case failed its expected `workspace.read`/relative-path contract. The nested-dispatch case returned a tool action where the fixture expected a compact dispatch. Provider-reported usage was 4,323 input and 3,858 output tokens (8,181 total). No retries or complete calibration trajectories were run.

The plan requires stopping after a failed gate and reviewing evidence before another batch. This report preserves rejection reasons and action kind but not the first case's tool/path category or the third case's tool name. A redacted action summary is now implemented for any future authorized batch; no further live calls are authorized by this batch. M1 remains 0/6 and the full calibration gate is not started.

Budget follow-up: for `nested-dispatch-schema`, provider-reported output was 2,742 tokens. Offline replay of that exact fixture through the production driver computes `max_tokens: 1,660` at this admission cap. The reported per-case input+output total was 3,795, still under the 6,144 total admission, but the provider-reported output exceeded the requested output limit. Resolve this provider limit/usage-semantic discrepancy offline before authorizing another batch.
