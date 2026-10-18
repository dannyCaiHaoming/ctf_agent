# Task 2 report — Refeed model-action policy denials

## Scope and result

Implemented refreshed M1 plan action ② under spec §§6.3 and 8.7. A recoverable `scope_denied` or `blocked_data` produced by an admitted proposed tool action is now retained as a canonical raw observation and returned to the same Solver for a new decision. The host still rejects the denied action before reading data, opening a socket, or running a command. The denial does not create contradicting hypothesis references, authorize mutation of the denied action, or trigger an automatic retry.

Terminal behavior remains for changed/revoked authority, actual budget exhaustion, and security evidence invariants such as an incomplete raw transcript. Proposed dispatches that exceed the current run scope receive action-level feedback; this is distinct from host-detected budget exhaustion.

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

Task 1/v6 edits and the refreshed plan were preserved and excluded from the Task 2 commit. Initial Task 2 commit: `f5c33ec fix: feed policy denials back to solver`.

## Review fix 1 — dispatch scope denial feedback

The initial implementation covered tool-time policy denials but left model-proposed dispatch denials terminal. Updated both canonical `dispatch()` validation and legacy `hostBookkeep()` normalization to emit a raw, retained `solver.dispatch` denial observation and allow a follow-up decision. A denied remote-budget dispatch and a denied unsupported legacy procedure now both lead to an admitted local `workspace.read` route, which succeeds. The test confirms only the allowed tool executes and the successful alternate hypothesis has no contradicting refs. Revoked authority, exhausted run budgets, and evidence-integrity failures remain terminal.

Verification for the review fix: focused SolverLoop suites, 9 files / 61 tests passed; `npm run typecheck`, `npm run build`, and `git diff --check` passed. No live model calls or calibration runs were made. The review fix is committed on the requested branch.

## Review fix 2 — invariant checks before dispatch denial classification

Added fresh run-budget and authority checks at the start of both `hostBookkeep()` and `dispatch()`, before they classify any dispatch as a recoverable scope denial. Regressions revoke the lease or expire the deadline while the model is returning an out-of-scope legacy dispatch; the host now terminates immediately, records no recoverable `solver.dispatch` denial, starts no experiment, and makes no follow-up model call. Matching compact-dispatch regressions verify the same pre-bookkeeping checks. Existing valid out-of-scope denials remain recoverable and the allowed alternate route regression still succeeds.

Verification for review fix 2: focused SolverLoop suites, 9 files / 65 tests passed; `npm run typecheck`, `npm run build`, and `git diff --check` passed. No live model calls or calibration runs were made.
