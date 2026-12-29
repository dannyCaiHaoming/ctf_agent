---
spec_schema_version: 1
spec_ids: [multi-model-dev-workflow]
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-29T02:13:09+09:00"
---

# 當前開發交接

產品基準 `baf9af81`。單行程執行求解與獨立驗證，控制流和 trace 格式見[執行與紀錄](../development/run-lifecycle.md)。

## 開發流程清理

主控統籌設計與驗收，Claude Sonnet 5.6 分別處理手冊、程式清理與歸檔。主控核對歸檔 10,329 檔與退休工具及專用測試 36 檔，保留批次基線三檔。改前及改後產品測試均為 19 檔 327 項通過，改後 `npm run check`、未使用宣告與手動腳本型別檢查通過。現行入口與手冊共 16 份文件，127 個相對連結及錨點核對通過。Bash 與 zsh 均已驗證歸檔取回與合成 trace 欄位篩選。Claude Opus 5.6 High 實作後審計發現三個設定檔漏列敏感 B，補齊後差異複核通過（B1 已關閉）。本次僅做離線驗收。

- [工作流設計](designs/workflow/multi-model-dev-workflow.md)記錄分工和決策。[歸檔索引](../archive.md)保存舊規格、批次與證據的原始版本。
- 舊架構最後記錄的 `c1e2f11d` 批次已因四題均無提交、無解出而停批。接手時依[做題手冊](../multi-model-solving-workflow.md)的模式 C 先做離線核對，保留原計次與停點。舊版結果和未決項見歸檔提交的同路徑交接。本次不啟動真實執行。
- 開發 Skill 入口為 `~/.codex/skills/fucxxx-codex-spec/SKILL.md`，各階段能力位於同一技能根。資料根為 `docs/superpowers/`。
