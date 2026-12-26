# CLAUDE.md

@AGENTS.md

- 需求判斷、design、brief 與驗收在主 session；改代碼與測試按已定 brief 分派：A、B 級交 `implementer-high`（`claude-sonnet-5-6`），C 級交 `implementer`（`claude-sonnet-5-6`）；分級見 [開發手冊](docs/multi-model-arch-dev-workflow.md#審計門檻與分級)。brief 寫明目標與操作對象、設計依據與完成條件、工作區基線與改動歸屬、授權來源與剩餘預算、證據位置、已知失敗與待驗證項。依手冊 §4 列出沿用的保障、缺口與代理開發檢查，主 session 對整合結果執行完整驗收。
- 用戶明說用 codex 時才用 `scripts/codex.sh think|impl`。
- 模型固定使用上列版本，由 `scripts/devloop/policy.json` 統一定義。直接使用 Claude Code 時，由客戶端決定子代理的 effort。T3 派單仍使用政策指定的選項。

<!-- handoff:learnings:begin -->
<!-- handoff:learnings:end -->
