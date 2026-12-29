# 開發索引

先讀 [AGENTS.md](../../AGENTS.md) 與[開發手冊的入口分流](../multi-model-arch-dev-workflow.md#入口分流)，再按任務選讀。

| 要做的事 | 入口 |
| --- | --- |
| 了解產品、設定與驗收命令 | [README](../../README.md)、[設定](../../config/README.md)、[npm scripts](../../package.json) |
| 查求解與驗證會話、停止、預算及紀錄 | [執行與紀錄](../development/run-lifecycle.md) |
| 了解上下文壓縮與工具效率設計 | [方案 A／B／C](analysis/2026-12-29-context-compaction-strategies-and-options.md)、[調研與建議](analysis/2026-12-29-compaction-memory-research.md)、[壓縮與記憶設計](designs/launcher/compaction-memory.md)、[Skill 路由與並行邊界](designs/launcher/solver-runtime-controls.md) |
| 自學 Agent 上下文壓縮與記憶 | [課程與練習](../learning/README.md) |
| 修改程式或測試 | [TypeScript 準則](../development/typescript-guidelines.md) |
| 接續工作或核對流程決策 | [當前交接](handoff.md)、[工作流設計](designs/workflow/multi-model-dev-workflow.md) |
| 接手未解批次 | [做題手冊](../multi-model-solving-workflow.md)的模式 C、[診斷手冊](../unsolved-challenge-diagnosis-playbook.md) |
| 追溯舊規格、工作包與驗收證據 | [歷史資料索引](../archive.md) |

只在有長期決策時更新 `designs/`。跨會話的活動計畫按需放入 `plans/`，結案後將有效結論回寫設計並移除計畫。新分析須標明適用版本與證據限制。
