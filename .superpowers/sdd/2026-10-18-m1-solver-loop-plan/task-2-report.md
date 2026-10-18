# Task 2 report — Refeed model-action policy denials

## Scope and result

Implemented refreshed M1 plan action ② under spec §§6.3 and 8.7. A recoverable `scope_denied` or `blocked_data` produced by an admitted proposed tool action is now retained as a canonical raw observation and returned to the same Solver for a new decision. The host still rejects the denied action before reading data, opening a socket, or running a command. The denial does not create contradicting hypothesis references, authorize mutation of the denied action, or trigger an automatic retry.

Terminal behavior remains for changed/revoked authority, budget exhaustion, unsupported/remote experiment scope, and security evidence invariants such as an incomplete raw transcript. A terminal authority regression confirms a revoked lease prevents the proposed tool call and prevents a follow-up model call.

## Implementation

- Added an explicit `recoverableAction` marker to `SolverFailure`; only selected tool-time policy denials set it.
- Kept scope and authority checks before tool execution. Recoverable denials are published through the artifact store, written as `tool.result` with raw text and immutable artifact refs, and exposed in the next Solver request.
- For planned procedure steps, records the failed runtime receipt and closes the failed experiment as inconclusive. It does not add contradictory refs or invoke the bounded tool-repair lane.
- Kept unmarked `scope_denied`/`blocked_data` terminal, including authority changes and transcript-integrity failures. `resource_exhausted` remains terminal.
- Updated existing policy tests for command, endpoint, and leased-resource denials to require an explicit follow-up decision and verify that the denied action is not replayed.

## TDD evidence

The new regressions initially failed against the old behavior: the out-of-workspace read terminated before the next decision; policy command denials terminated the run; and authority was reported through its existing terminal path. After implementation, the tests prove:

- an out-of-workspace `workspace.read` produces one follow-up decision, which reads `payload.txt` successfully;
- raw denial text and an immutable artifact reference are visible in the observation and canonical `tool.result` event;
- the denied tool action is started once, with no host retry or action mutation;
- policy denials never add hypothesis `contradicting_refs`;
- command, TCP endpoint, and foreign-resource policy denials are fed to the Solver;
- lease revocation remains terminal before tool execution and does not request another model decision;
- symlink escapes remain blocked from reading their target while allowing the Solver to choose a next action.

## Verification

- Focused SolverLoop suites: 9 files, 60 tests passed.
- Full `npm test`: 50 files, 285 tests passed.
- `npm run typecheck`: passed.
- `npm run build`: passed.
- `git diff --check`: passed.
- No live model calls or calibration trajectories were run.

## Files and commit

Task 2 implementation is in `packages/supervisor/src/solver-loop.ts`. Task 2 regressions and compatibility updates are in `tests/integration/solver-loop-failures.test.ts`, `tests/integration/solver-loop-fix1.test.ts`, and `tests/integration/solver-loop-interactive-tools.test.ts`.

Task 1/v6 edits and the refreshed plan were preserved and excluded from the Task 2 commit. Commit: `7b6f302 fix: feed policy denials back to solver`.
