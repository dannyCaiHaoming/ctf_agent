# 開發索引

先讀 [AGENTS.md](../../AGENTS.md) 與[開發手冊的入口分流](../multi-model-arch-dev-workflow.md#入口分流)，再按任務選讀。

| 要做的事 | 入口 |
| --- | --- |
| 了解產品、設定與驗收命令 | [README](../../README.md)、[設定](../../config/README.md)、[npm scripts](../../package.json) |
| 查求解與驗證會話、停止、預算及紀錄 | [執行與紀錄](../development/run-lifecycle.md) |
| 查看題型能力覆蓋矩陣（知識／工具／CVE 缺口） | [能力覆蓋矩陣](../capability-coverage.md) |
| 了解上下文壓縮策略與三個方案 | [策略分析](analysis/2026-12-29-context-compaction-strategies-and-options.md)、[調研補充](analysis/2026-12-29-compaction-memory-research.md)、[壓縮生命週期設計](designs/launcher/compaction-lifecycle.md) |
| 復盤最近 Fileury 壓縮品質驗收 run | [2026-12-30 Fileury 壓縮品質驗收 Run 分析](analysis/2026-12-30-fileury-compaction-quality-run-analysis.md) |
| 復盤 12-31 Fileury 缺口補齊 10m run 與版本記帳收口 | [2026-12-31 Fileury 缺口補齊 10 分鐘 Run 分析](analysis/2026-12-31-fileury-gapfill-10m-run-analysis.md) |
| 規劃並發能力與背景任務 | [2026-12-30 做題 Agent 並發能力落差分析](analysis/2026-12-30-concurrency-gap-analysis.md) |
| 批次實驗與提交守門（A＋D） | [設計與實作結果](designs/launcher/batched-experiments-and-submission-guards.md) |
| Probes 並發修復與壓縮保真／配速加固 | [設計](designs/launcher/probes-and-compaction-hardening.md) |
| Solver 分支並發與多 probe 一律並行 | [設計與離線實作結果](designs/launcher/solver-branch-concurrency-and-always-parallel-probes.md) |
| 跨題批次執行與單題 Run 生命週期隔離 | [設計與離線實作結果](designs/launcher/independent-challenge-runs.md) |
| 宿主環境 Adapter（mac-docker／windows-cage／windows-native） | [設計與審計紀錄](designs/launcher/host-environment-adapter.md) |
| CTF 技法覆蓋缺口補齊（兩輪） | [第一輪](designs/launcher/ctf-technique-gap-fill-1.md)、[第二輪](designs/launcher/ctf-technique-gap-fill-2.md)、[能力覆蓋率現況](../capability-coverage.md) |
| 工具映像缺口補齊（反序列化工具） | [設計與實作結果](designs/launcher/tool-gap-fill-1.md) |
| 修改程式或測試 | [TypeScript 準則](../development/typescript-guidelines.md) |
| 接續工作或核對流程決策 | [當前交接](handoff.md)、[工作流設計](designs/workflow/multi-model-dev-workflow.md) |
| 接手未解批次 | [做題手冊](../multi-model-solving-workflow.md)的模式 C、[診斷手冊](../unsolved-challenge-diagnosis-playbook.md) |
| 追溯舊規格、工作包與驗收證據 | [歷史資料索引](../archive.md) |

只在有長期決策時更新 `designs/`。跨會話的活動計畫按需放入 `plans/`，結案後將有效結論回寫設計並移除計畫。新分析須標明適用版本與證據限制。
