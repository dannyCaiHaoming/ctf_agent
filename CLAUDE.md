# CLAUDE.md

@AGENTS.md

- 需求判斷、design、brief 與驗收在主 session；按已定 brief 改代碼與測試交給 `implementer` 子代理（Sonnet）。brief 寫明目標與操作對象、設計依據與完成條件、工作區基線與改動歸屬、授權來源與剩餘預算、證據位置、已知失敗與待驗證項。
- 用戶明說用 codex 時才用 `scripts/codex.sh think|impl`。
- 模型一律用族名（Opus／Sonnet），不寫死版本：`implementer` 沿用 `.claude/agents/implementer.md` 的 `model: sonnet` 別名，由執行環境解析為當前最新 Sonnet；派單前查當前執行環境的模型目錄，按角色族選最高可用版本。

<!-- handoff:learnings:begin -->
## Session Learnings (auto-updated by handoff)

### Implicit Rules
- Reply in Chinese, user prefers Traditional
- Implementer sub-agent must not commit; main session does acceptance
- product/, AGENTS.md, CLAUDE.md, docs/ off-limits for this dispatch
- Dispatches 1→2→3 strictly serial because they share control-service.ts
- Real runs / target contact / real model calls need explicit user authorization with object, env, model/provider, token budget
- Lint baselines (docs-lint, repo-boundaries) never raised
- Commit messages end with Co-Authored-By: Claude Opus 5.6 trailer

### Key Decisions
- Decision: gate on settings.methodIndex && offlineKnowledgeGuidanceEnabled(context) — Reason: brief specifies both; methodIndex off also disables candidates
- Decision: per-challenge Promise cache in ControlService, failure evicted and folds to undefined — Reason: materialsDir pinned read-only; detection must never fail a projection
- Decision: field omitted entirely when empty; included in intakeHash (coordinator) and version digest (solver/recon) only when non-empty — Reason: zero shape/version change for existing Web/no-material tests
- Decision: candidate file names passed through store.clean + redactions at presentation, then re-fit to 1536 B — Reason: cache holds raw names; later-added secrets must still be redacted
- Decision: new audit op knowledge.signal {tool:'skill',name} recorded after sessionSkillLoads update and {tool:'read',path} after checkReadPath (now returns path relative to skillRoot) — Reason: existing audit lacks skill names/read paths so usedSignals would be empty in real runs; placed after auditSeq update to keep existing seq semantics; flagged as beyond brief
- Decision: audit summary refs use skill/ref keys, coordinator folds multiple challenge blocks into one summary — Reason: avoid ref-name collisions, whitelist-only no file names
- Decision: stricter magic rules: GZIP needs 1F8B08, pcapng needs byte-order magic at offset 8, pyc check moved after other magics (pcapng 0A0D0D0A collided), tar checked last; base64 rejects intra-line spaces and needs mixed case plus digit/symbol; statement.md crypto/number-theory only when target===null — Reason: reduce false positives per strict no-mis-trigger rule
- Decision: 16-material slice includes statement.md — Reason: matches existing intake names slice(0,16)
- Decision: truncation clamps names to 64 chars, then round-robin pops files from last candidate backward, then reasons, then whole tail candidates — Reason: deterministic interpretation of spec §2.2.2

<!-- handoff:learnings:end -->
