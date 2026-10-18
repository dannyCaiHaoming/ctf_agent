# Task 1 report — host-owned action bookkeeping

- Implemented compact semantic dispatch proposals with only claim, falsifier, expected observation, minimal experiment, and ordered tool/input procedure entries.
- SolverLoop injects linked hypothesis/experiment IDs, procedure step IDs, current snapshot dependencies, all supplied full immutable refs, and bounded run-derived budgets.
- Tool actions infer the active procedure step only when tool and input match; job.run without a match remains rejected.
- Preserved canonical full dispatch actions for deterministic drivers and retained existing scope and semantic evidence checks.
- Updated provider instructions and added compact, host-injection, step-inference, malformed, and out-of-scope regressions.
- Design ruling: use challenge.material_refs as host-known experiment inputs; copy the active snapshot as dependencies; cap proposal procedures at 16 steps, experiment wall time at 60 seconds, tokens at 4096, and remote units at zero.
- TDD evidence: the compact proposal regression failed before implementation and passed afterward.
- Focused tests: 9 passed before final regression refinement; final bookkeeping integration tests: 2 passed.
- Full suite: 50 files / 281 tests passed once; typecheck, build, and diff check passed.
- No live model calls or calibration trajectories were run.
- Existing v6 worktree changes and the refreshed plan were preserved; only task-specific files were staged for commit.
- Commit: task implementation and report committed on the requested branch.
