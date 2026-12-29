---
spec_schema_version: 1
spec_ids: [multi-model-dev-workflow, compaction-memory, solver-runtime-controls]
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-29T19:54:54+09:00"
---

# 當前開發交接

產品基準 `306b25e1`。單行程執行求解與獨立驗證，控制流和 trace 格式見[執行與紀錄](../development/run-lifecycle.md)。

## 五項上下文效率優化（已實作，離線驗證）

依 2026-12-29 真實 run 檢討實作五項；設計見[壓縮與記憶](designs/launcher/compaction-memory.md)與[Skill 路由與並行邊界](designs/launcher/solver-runtime-controls.md)。前置與實作後獨立審計皆由 Opus 5.6 High 完成並 APPROVE（其後主控僅追加非阻塞測試斷言與文件）；`npm run check` 29 檔 451 項、`debug:skill-routing` 33 例、反洩露掃描 0 命中與 `git diff --check` 均通過。僅離線 fixture／假模型驗證，真實模型效果未驗證。

- **Skill 路由升級**：`SkillRouter` 改為每題 3 個 active 名額、最多 2 次汰換；只有 priority 嚴格高於最低 active 才汰換，同 priority 不換、取最早注入者；被汰換者留在 `loadedSkills` 不再自動注入；新增 `deferredList()`、trace `retrieval.inject.replaced` 與 `scripts/trace.ts` 投影。填滿當下仍在 pending 的高優先匹配會保留並可續升級。
- **探索工具退休**：移除 `ExplorationLedger`、`ctf_exploration_plan` 與 `ctf_exploration_result`；`ActionTracker`、`exploration.duplicate` 與提醒保留，並改依同批呼叫順序逐筆處理；舊 trace 的 exploration 事件仍可由 `RunView` 讀取；`product/agents/solver.md` 已移除相關指示。
- **工具並行邊界**：`ctf_workspace_write`、`ctf_job_run`、`ctf_job_cancel`、`ctf_http_request`、`ctf_http_batch`、`ctf_callback_create`、`ctf_callback_close`、`ctf_artifact_publish`、`ctf_package_publish`（連同 verify／completion／verification_report）標為 sequential；`ctf_note_write` 與唯讀工具維持 parallel。`solver.md` 補上獨立唯讀查詢可同批並行的通用原則。不新增自訂並發佇列。
- **回查索引與壓縮**：新增 `apps/launcher/src/context-index.ts`；solver 的 `work/.ctf-context.json`（0600、64 KiB、先去敏再截 label、只於 `onToolBatch` 落盤）記錄已讀檔案、job（最後觀察狀態）與 HTTP 回應；list／遞迴 search／Skill 掃描／readFiles 隔離該檔。`CompactionHostSnapshot` 改為 notes、readFiles、writtenFiles、jobs、httpResponses、publications、loadedSkills、deferredSkills；notes 證據前置並限佔行寬 1/3；toolResult 摘要輸入前標 `[tool=… id=…]`（N5 關閉）；壓縮後投影 6 KiB 回查索引並附完整索引位置，已載入 Skill 只列一處。不新增摘要欄名驗證。
- **已知限制**：16k 小視窗下索引投影最多再加 6 KiB，可能加重 N1；容器與宿主同 uid，job 的 grep 輸出仍可能帶回索引內容造成少量 Skill 誤注入；索引更新會改變列出／遞迴搜尋 `work/` 的輸出，可能使這類重複操作指紋改變而少一次提醒。方案 B／C、N2／N3 未變。
- **文件**：[執行與紀錄](../development/run-lifecycle.md)已同步工具排程、摘要輸入、回查索引與已知限制；`docs/superpowers/README.md` 加入兩份設計連結。

## 開發流程清理

主控統籌設計與驗收，Claude Sonnet 5.6 分別處理手冊、程式清理與歸檔。主控核對歸檔 10,329 檔與退休工具及專用測試 36 檔，保留批次基線三檔。改前及改後產品測試均為 19 檔 327 項通過，改後 `npm run check`、未使用宣告與手動腳本型別檢查通過。現行入口與手冊共 16 份文件，127 個相對連結及錨點核對通過。Bash 與 zsh 均已驗證歸檔取回與合成 trace 欄位篩選。Claude Opus 5.6 High 實作後審計發現三個設定檔漏列敏感 B，補齊後差異複核通過（B1 已關閉）。本次僅做離線驗收。

- [工作流設計](designs/workflow/multi-model-dev-workflow.md)記錄分工和決策。[歸檔索引](../archive.md)保存舊規格、批次與證據的原始版本。
- 舊架構最後記錄的 `c1e2f11d` 批次已因四題均無提交、無解出而停批。接手時依[做題手冊](../multi-model-solving-workflow.md)的模式 C 先做離線核對，保留原計次與停點。舊版結果和未決項見歸檔提交的同路徑交接。本次不啟動真實執行。
- 開發 Skill 入口為 `~/.codex/skills/fucxxx-codex-spec/SKILL.md`，各階段能力位於同一技能根。資料根為 `docs/superpowers/`。
- 上下文壓縮調研與教材見[開發索引](README.md)。
