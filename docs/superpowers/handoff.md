---
spec_schema_version: 1
spec_ids: [multi-model-dev-workflow, compaction-lifecycle]
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-30T02:31:03+09:00"
---

# 當前開發交接

產品基準 `5efc3f15`，在 `fe849b35` 上整合[壓縮生命週期](designs/launcher/compaction-lifecycle.md)。控制流與紀錄格式見[執行與紀錄](../development/run-lifecycle.md)。

## 上下文壓縮（2026-12-30）

在 `ef3cd2fb` 上修正[重注裁切](designs/launcher/compaction-lifecycle.md#壓縮後重注)。按實際位元組數裁切，最小重注優先保留任務限制，Skill 參考整份放不下就延後。離線核對原案例及 `npm run check`（27 檔 487 項）通過，尚未用真實模型驗證本次修正。

Fileury 真實效果驗收已於 30 分／5M 執行（`eval-fileury-20261230-compaction-quality-30m`，`ef3cd2fb`）：未解（deadline、1 提交 rejected wrong_answer），1 次 custom 壓縮（330,831 tokens、32.6s、摘要 input 123,686／output 5,597），壓縮後首動作 experiment、1 條 notes 入選送達、讀檔 11／重複 0、無退回或 headroom 觸發；verifier 取消未登記。與 `5efc3f15` 同設定對照：摘要輸入增加、讀檔與重複事件減少，但 calls／jobs 較高且同樣未解；n=1 不能宣稱因果。獨立審計未執行（本次無多模型委派工具）。 流程復盤見[2026-12-30 Fileury 壓縮品質驗收 Run 分析](analysis/2026-12-30-fileury-compaction-quality-run-analysis.md)。 並發能力落差見[2026-12-30 做題 Agent 並發能力落差分析](analysis/2026-12-30-concurrency-gap-analysis.md)（目前已具備同回合平行工具呼叫與序列 variants；背景驗證、子代理、可調並發上限與角色資源隔離仍待設計）。 依該分析 §7 的優先序，A（`ctf_job_run` variants 批次實驗＋同回合平行呼叫指引）＋D（提交前格式預檢、驗證時間保護）已於 2026-12-30 完成離線實作（[設計與結果](designs/launcher/batched-experiments-and-submission-guards.md)）；`npm run check` 27 檔 497 項通過；B（收斂與配速）、C（觀察折疊）另案。 真實驗收：r2 `eval-fileury-20261230-batched-guards-30m-r2`（`217ad1da`）解出（1 提交 accepted、28 分 35 秒、206 calls、572,826 tokens、1 次壓縮、variants 0 次、verify 0 次、格式預檢未觸發），A＋D 未曝露不能歸因；r1（`719cb4a8`）因工具 schema 根層非 object 被供應商拒絕（0 jobs、未接觸目標），已由 `217ad1da` 修正。

壓縮品質調整已於 2026-12-30 完成離線實作並移除計畫：重注受 `reinjectBudget(視窗)`（8%、2–24 KiB）限制並依序裁 route／exploration／notes／題面／宿主狀態，`session_compact` 加 headroom 檢查（不足改送 2 KiB 最小重注並記 `compaction.headroom`）；摘要軟目標取 `min(6000, maxTokens×0.6)`、輸入預算改以 token 計（ASCII /4、非 ASCII /1）、`length` 失敗當次重試一次且不再永久關閉自訂摘要；重注新增宿主狀態段（最近 publications ref、執行中 job、未知／進行中提交、已寫檔）；`scripts/trace.ts` 新增 `compactionCycles()`／`cycles` 週期統計。`npm run check` 27 檔 482 項通過；來源標識、摘要欄名驗證、`previousSummary` 上限、observation masking 列為已知限制，真實模型效果對照待另取授權。

- 分析與三個方案：[策略分析（384k 工作窗口版）](analysis/2026-12-29-context-compaction-strategies-and-options.md)；上一輪調研與最新 run 補充：[調研補充](analysis/2026-12-29-compaction-memory-research.md)。
- 評測範例 [pi.volcano-plan.example.json](../../config/pi.volcano-plan.example.json) 已採 384,000 視窗及 64,000 輸出上限。[未指定模型設定時的預設值](../../apps/launcher/src/pi-config.ts)為 128,000／16,384。
- 歷史批次：`0fb1`（`306b25e1`，解出，3 次壓縮、7 次讀檔）對照 `3a60`／`dd20`（`4bb5056e`，未解，5／6 次壓縮、36／46 次讀檔、14／30 次重複事件）；三次皆無 provider／engine 或環境錯誤。壓縮是連續循環，需同時處理壓縮前狀態選擇、摘要中的成本與失敗、壓縮後「下一步」重注、跨循環量測；`216fb6c5` 的已讀檔案索引與較頻繁壓縮與重讀增加同時出現，已回退且不預設恢復。
- 使用者已選方案二並已 commit（`5efc3f15`）且完成離線驗收（原為 `fe849b35` 上變更）：`contextWindow=384000`、`maxTokens=64000`（`config/pi.volcano-plan.example.json`）；`next` note kind、狀態優先排序與證據前置、壓縮 cycle/duration/summaryUsage/aftermath、壓縮後重注順序與固定續做原則；`npm run check` 27 檔 473 項、前後 Opus 5.6 High 審計 APPROVE。方案一／三未實作；Fileury 真實效果驗收已於 30 分／5M 執行（`eval-fileury-20261229-lifecycle-30m`）：未解（deadline、0 提交）、1 次壓縮（332,775 tokens、28.2s）、aftermath experiment、0 條 next notes；僅證明生命週期觀測鏈路與 384k 壓縮頻率，未證明解題收益。

## 工作樹狀態

- `216fb6c5` 已由 `fe849b35` 回退並 push；`npm run check` 27 檔 439 項通過。
- 工作樹另有未提交文件變更：`docs/learning/*`（非本次）、`docs/local-challenges.md`（兩題並發 run 結果）、`docs/superpowers/README.md`、壓縮設計的驗收紀錄、交接與待驗證計畫。

## 開發流程清理

主控統籌設計與驗收，Claude Sonnet 5.6 分別處理手冊、程式清理與歸檔。主控核對歸檔 10,329 檔與退休工具及專用測試 36 檔，保留批次基線三檔。改前及改後產品測試均為 19 檔 327 項通過，改後 `npm run check`、未使用宣告與手動腳本型別檢查通過。現行入口與手冊共 16 份文件，127 個相對連結及錨點核對通過。Bash 與 zsh 均已驗證歸檔取回與合成 trace 欄位篩選。Claude Opus 5.6 High 實作後審計發現三個設定檔漏列敏感 B，補齊後差異複核通過（B1 已關閉）。本次僅做離線驗收。

- [工作流設計](designs/workflow/multi-model-dev-workflow.md)記錄分工和決策。[歸檔索引](../archive.md)保存舊規格、批次與證據的原始版本。
- 舊架構最後記錄的 `c1e2f11d` 批次已因四題均無提交、無解出而停批。接手時依[做題手冊](../multi-model-solving-workflow.md)的模式 C 先做離線核對，保留原計次與停點。舊版結果和未決項見歸檔提交的同路徑交接。本次不啟動真實執行。
- 開發 Skill 入口為 `~/.codex/skills/fucxxx-codex-spec/SKILL.md`，各階段能力位於同一技能根。資料根為 `docs/superpowers/`。
