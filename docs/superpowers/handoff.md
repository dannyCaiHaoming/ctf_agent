---
spec_schema_version: 1
spec_ids: [multi-model-dev-workflow]
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-29T22:31:45+09:00"
---

# 當前開發交接

產品基準 `fe849b35`（於 `4bb5056e` 上回退 `216fb6c5` 的五項實驗；保留 `306b25e1` 的單 solver、方案 A 壓縮、Skill 路由與 exploration 審計）。控制流與紀錄格式見[執行與紀錄](../development/run-lifecycle.md)。

## 上下文壓縮分析（2026-12-29 刷新）

- 分析與三個方案：[策略分析（384k 工作窗口版）](analysis/2026-12-29-context-compaction-strategies-and-options.md)；上一輪調研與最新 run 補充：[調研補充](analysis/2026-12-29-compaction-memory-research.md)。
- 目前 repo 模型範例仍為 `contextWindow=128000`、評測批次 `maxTokens=32000`；使用者的求解模型能力上限為 1M context／384k output，下一輪分析前提為 384k 工作窗口。384k 不能只用改 `contextWindow`：需同步調整 reserve 上限、keepRecent、摘要參數，且 `maxTokens` 不可與 384k context 同時設 384k（輸入輸出共用視窗）。
- 最新結構化 run 觀察：`0fb1`（`306b25e1`，解出，3 次壓縮、7 次讀檔）對照 `3a60`／`dd20`（`4bb5056e`，未解，5／6 次壓縮、36／46 次讀檔、14／30 次重複事件）；三次皆無 provider／engine 或環境錯誤。壓縮是連續循環，需同時處理壓縮前狀態選擇、摘要中的成本與失敗、壓縮後「下一步」重注、跨循環量測；`216fb6c5` 的已讀檔案索引與較頻繁壓縮與重讀增加同時出現，已回退且不預設恢復。
- 使用者已選方案二實作並完成離線驗收（`fe849b35` 上的未提交變更）：`contextWindow=384000`、`maxTokens=64000`（`config/pi.volcano-plan.example.json`）；`next` note kind、狀態優先排序與證據前置、壓縮 cycle/duration/summaryUsage/aftermath、壓縮後重注順序與固定續做原則；`npm run check` 27 檔 473 項、前後 Opus 5.6 High 審計 APPROVE。方案一／三未實作；真實 Fileury 效果驗收待確認模型與 token 預算後執行（尚未 commit）。

## 工作樹狀態

- `216fb6c5` 已由 `fe849b35` 回退並 push；`npm run check` 27 檔 439 項通過。
- 工作樹另有未提交文件變更：`docs/learning/*`（非本次）、`docs/local-challenges.md`（兩題並發 run 結果）、`docs/superpowers/README.md`、分析／設計／handoff 與本次方案二程式設定測試。

## 開發流程清理

主控統籌設計與驗收，Claude Sonnet 5.6 分別處理手冊、程式清理與歸檔。主控核對歸檔 10,329 檔與退休工具及專用測試 36 檔，保留批次基線三檔。改前及改後產品測試均為 19 檔 327 項通過，改後 `npm run check`、未使用宣告與手動腳本型別檢查通過。現行入口與手冊共 16 份文件，127 個相對連結及錨點核對通過。Bash 與 zsh 均已驗證歸檔取回與合成 trace 欄位篩選。Claude Opus 5.6 High 實作後審計發現三個設定檔漏列敏感 B，補齊後差異複核通過（B1 已關閉）。本次僅做離線驗收。

- [工作流設計](designs/workflow/multi-model-dev-workflow.md)記錄分工和決策。[歸檔索引](../archive.md)保存舊規格、批次與證據的原始版本。
- 舊架構最後記錄的 `c1e2f11d` 批次已因四題均無提交、無解出而停批。接手時依[做題手冊](../multi-model-solving-workflow.md)的模式 C 先做離線核對，保留原計次與停點。舊版結果和未決項見歸檔提交的同路徑交接。本次不啟動真實執行。
- 開發 Skill 入口為 `~/.codex/skills/fucxxx-codex-spec/SKILL.md`，各階段能力位於同一技能根。資料根為 `docs/superpowers/`。
