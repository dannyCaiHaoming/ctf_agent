# CLAUDE.md

@AGENTS.md

- Claude Code 直接開發時，主 session 判斷需求、分流與驗收。程式與測試按 brief 分派：A、B 級交 `implementer-high`（`claude-sonnet-5-6`），C 級交 `implementer`（`claude-sonnet-5-6`）；分級見 [開發手冊](docs/multi-model-arch-dev-workflow.md#審計門檻與分級)。驗收依手冊入口分流，沿用有效證據。
- 用戶明說用 Codex CLI 時才用 `scripts/codex.sh think|impl`。
- 模型固定使用上列版本，分工由[開發手冊 §1](docs/multi-model-arch-dev-workflow.md#1-角色與模型分工t3-code-delegate_task) 統一定義。直接使用 Claude Code 時，由客戶端決定子代理的 effort。T3 派單仍使用手冊指定的選項。

<!-- handoff:learnings:begin -->
<!-- handoff:learnings:end -->
