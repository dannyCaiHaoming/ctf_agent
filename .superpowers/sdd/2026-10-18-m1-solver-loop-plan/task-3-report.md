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

Before the live batch, each fixed request's remaining token allowance and the driver's `maxTokens` control were capped at 4,096. The fake-driver test asserts four one-shot calls with exactly 4,096 admitted tokens each, for a batch ceiling of 16,384 admitted output tokens. No live provider calls were made.

Follow-up verification: focused probe tests — 3 passed; typecheck, build, and diff-check passed.
