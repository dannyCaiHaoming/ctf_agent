---
spec_schema_version: 1
id: compaction-memory
title: "Solver 上下文壓縮與 Run-Local 記憶索引"
domain: launcher
status: active
depends_on: [solver-runtime-controls]
code_refs:
  - apps/launcher/src/compaction.ts
  - apps/launcher/src/agent.ts
  - apps/launcher/src/solve.ts
  - apps/launcher/src/context-index.ts
  - apps/launcher/src/memory.ts
  - apps/launcher/src/exploration.ts
  - apps/launcher/src/workspace-tools.ts
test_refs:
  - tests/tools/compaction.test.ts
  - tests/agent/compaction.test.ts
  - tests/tools/context-index.test.ts
implementation: integrated
verification: passed
verified_at: "2026-12-29T19:54:54+09:00"
created_at: "2026-12-29T17:23:57+09:00"
updated_at: "2026-12-29T19:54:54+09:00"
---

# Solver 上下文壓縮與 Run-Local 記憶索引

基準為 `306b25e1`、Pi SDK 1.11.0。沿用 [AGENTS.md](../../../../AGENTS.md) 的架構邊界及[執行與紀錄](../../../development/run-lifecycle.md#上下文壓縮)中的方案 A。背景見[調研報告](../../analysis/2026-12-29-compaction-memory-research.md)。本設計與 [solver-runtime-controls](solver-runtime-controls.md) 有實作依賴：先完成其 §1 的 `deferredList()` 與 §2 的 exploration 退休，再接入本設計的快照與索引投影。

## 目標與非目標

壓縮後 solver 仍應能從宿主保留的資料與精確回查 handle 找回已讀檔案、已寫檔案、job、HTTP 回應、已發布 artifact、已載入 Skill 與有效筆記，不必靠摘要轉述或重讀整份文件。同一份索引以 run-local 檔案保存，壓縮時只投影精簡索引與關鍵摘要，完整內容按需由既有工具讀取。

避免防禦性編程：不新增摘要欄位驗證器、引用驗證器、模型評審、重試、指標平台、新工具或新 workspace root；不修改 Pi 的切點、預算與 fallback 流程。verifier 繼續使用 Pi 預設摘要。

## 為什麼先改這裡

[現行摘要模板](../../../../apps/launcher/src/compaction.ts)要求精確引用，但兩個步驟會在模型看到資料前省掉來源。

| 來源 | 基線的可重現結果 | 設計決定 |
| --- | --- | --- |
| Pi 工具結果 | `serializeConversation()` 將文字裁至前 2,000 字元，未帶入訊息的 `toolCallId`／`toolName` | 在結果文字前放入已綁定的工具名稱與呼叫 ID |
| 有效筆記 | 宿主快照總量超過 6 KiB 後，過長條目的行尾引用比正文先被裁掉，對應 N5 | 將條目 ID、狀態與已有引用置於長正文前，證據部分限制佔比 |
| 已讀／已生成檔案、job、HTTP | 宿主快照沒有這些位置，壓縮後只能靠摘要或重猜 | 由宿主 run-local 索引確定性記錄有限摘要與回查 ref |

## 資料流與契約

新增 `apps/launcher/src/context-index.ts` 的 `RunContextIndex`，由 `solve.ts` 的 solver 建立；verifier 不建立。宿主是索引的唯一寫入者，於 `onToolBatch` 更新記憶體索引並 await 落盤（不在工具執行中寫暫存檔）；記憶體索引是權威，磁碟檔案只是給 solver 按需讀取的靜態快取，模型改寫不影響宿主投影。

### Run-local 索引檔

- 位置：solver 自己的 `work/.ctf-context.json`（由 `workspace-tools.ts` 匯出單一常數 `CONTEXT_INDEX_NAME`／`CONTEXT_INDEX_PATH`，實際路徑 `join(binding.roots.workDir, CONTEXT_INDEX_NAME)`）；可由既有 `ctf_workspace_read` 以 `work/.ctf-context.json` 直接讀取，不新增工具、參數或 workspace root。檔名由宿主固定，寫入用專案既有 temp + rename 模式、`0o600`；落在 `work/` 的檔案不進 `product/` 或 `materials/`。
- 回流隔離（B5）：`listWorkspace` 列出 `work` 根時在 `LIST_LIMIT` 與 `truncated` 計算前略過該完整路徑、`searchWorkspace` 遞迴收集時略過該完整路徑（只略過 `work/<CONTEXT_INDEX_NAME>`，不隱藏子目錄同名檔；直接 `readWorkspace` 仍可讀）；`extractScanObservations` 以既有 `written` 排除集合跳過讀取／搜尋該檔，避免索引內容誤觸 Skill 路由；`ActionTracker` 不把宿主索引檔當模型寫檔，避免 list／search 指紋隨索引更新改變；`readFiles` 不記錄索引檔本身。補 L1 與 L2 反例：讀含 `/graphql` label 的索引後（含 `solve.ts` 實際排除集合接線）router 無 pending；索引檔從不存在到首次建立及後續更新前後 `list work`／`search work` 結果相同。
- 內容只由宿主自持三類 `StateIndex`（其餘由既有擁有者即時提供）：`readFiles` 100、`jobs` 200、`httpResponses` 100；超限汰舊留新並在格式中標省略數；整份 JSON 上限 64 KiB，超限由最舊記錄開始淘汰。`readFiles` 只存 `{path, size, nextCursor}`（`path` 是完整回查 handle，不截斷；不存頁面 `done`、不存頁面內容雜湊）；`jobs` 存 `{job, label, state, exitCode}`，其中 `state` 是**最後觀察值**（`ctf_job_run`／`ctf_job_read`／`ctf_job_cancel` 回傳時更新），格式標明「last observed」；`httpResponses` 存 `{resource, label, status, bodyPath}`。
- 快照其餘分區直接取自既有擁有者：`notes`、`writtenFiles`、`publications`、`loadedSkills`、`deferredSkills`；不在索引檔重複複製。索引檔只作 `work/.ctf-context.json` 的按需完整版（三類狀態），壓縮投影另含所有分區的精簡行。
- 落盤前去敏再截斷：索引自行由安全原始欄位產生 label（workspace `args.path`、job `argv[0]` 的程式名、HTTP `method` + `origin/pathname`，不含 query string／header 值／body／argv 其餘參數），先經 `createRedactor(secrets)` 去敏再截到 label 200 字元（`path`／`bodyPath` 等 handle 不截斷）；不使用已截斷的 `ToolAuditAction.label`，避免秘密跨截點殘留。`ctf_job_run` 回傳 `running`／`reapIncomplete` 而無 `audit` 時，以 `argv[0]` 安全程式名作 label。flush 失敗只回報第一次，記 `retrieval.error`（`stage: 'context_index.flush'`），維持記憶體索引，不中止 run。

### 壓縮輸入與快照

- `CompactionHostSnapshot` 改為 `{ task, notes, readFiles, writtenFiles, jobs, httpResponses, publications, loadedSkills, deferredSkills }`，移除已退休的 explorations。
- `formatCompactionHostSnapshot()` 維持 6 KiB 總上限、每類由新到舊輪流選取、單行裁切與省略計數；`notes` 格式改為 `- note-2 [hypothesis]（證據：call-17）正文`，證據字串最多佔該行上限的 1/3（超過以省略標記），避免長證據把正文擠掉；`jobs` 標明 last observed；`loadedSkills`／`deferredSkills` 與 `buildCompaction` 只保留一處，避免重複。
- 新增純函式 `annotateMessageForSummary()`：只對 `role === 'toolResult'` 且有文字與 `toolCallId` 的訊息，在首個文字區塊前加 `[tool=<toolName> id=<toolCallId>]`（錯誤加 ` error`）；不改原始 session 訊息，不補造缺失 ID，沿用 Pi `serializeConversation()` 的 2,000 字元上限與既有整段 `clipMiddle()`。
- `SUMMARY_SYSTEM_PROMPT`／`SUMMARY_TEMPLATE` 移除 `exp` 代號字樣，維持既有 7 個固定欄名；`validateCompactionResponse()` 維持只要求完整結束且有文字，不新增欄名檢查或 `missing_sections` fallback。

### 壓縮後重注

- `buildCompaction()` 保持既有順序：pending Skill route、任務與授權範圍、有效 notes、**context index 精簡投影**、重複操作提醒、budget reminder。索引投影包含已讀／已寫檔案、job、HTTP、publications、已載入與未注入 Skill 候選，每筆一行含 ref／handle，總量上限 6 KiB；並附一行完整索引位置 `work/.ctf-context.json`。已載入 Skill 不再另列第二份。
- 無 notes 時不記空 `memory.inject`；索引投影隨合併訊息送出，不新增 `exploration.inject` 或新的注入事件類型。只有 notes 存在時合併訊息用 `customType: memory`／`kind: memory`；僅有索引投影／route／提醒而無 notes 時沿用 `customType: host-reminder`／`kind: reminder`。
- 既有 `authorization`／task 區塊、預算拒絕、紀錄失敗或中止取消、自訂摘要失敗轉 Pi 預設等行為不變。已知限制：16k 級小視窗下每次壓縮最多多注入 6 KiB 索引投影，可能加重既有 N1（極小視窗反覆壓縮）；容器與宿主同 uid，`grep`／job 輸出仍可能帶回索引內容並進入 Skill 掃描（限少數誤注入，受每題上限約束）；記入 `run-lifecycle.md`。

## 基本驗收

在既有 [compaction.test.ts](../../../../tests/tools/compaction.test.ts) 與新增 `tests/tools/context-index.test.ts` 檢查：

| 合成輸入 | 要能看見的結果 |
| --- | --- |
| 一筆帶唯一 `toolCallId` 的長文字 toolResult，正文超過 2,000 字元，整段對話仍放得下 | `<conversation>` 的該筆結果開頭有完整 `[tool=... id=...]`，尾端測試標記仍被截掉，原訊息不變 |
| 筆記正文很長且總證據超過 6 KiB（短證據放在另一則筆記） | `<host-state>` 開頭有 note ID、kind、完整短證據，總長不超過上限且正文不被證據擠掉 |
| 混合 read／write／job／http／publication／skill 記錄 | 快照與壓縮後重注含對應 ref；索引檔在 solver `work/.ctf-context.json`、可用既有 `ctf_workspace_read` 讀到且無明文 secret／query string，verifier 不建立 |
| 大量記錄超過分區或 64 KiB 上限 | 穩定保留最新記錄並限制大小，不產生半截 JSON；job 狀態標明 last observed |
| flush 失敗 | 不中止 run，只記一次 `retrieval.error`，既有記憶與投影仍可用 |

`tests/agent/compaction.test.ts` 更新接線、重注與 fallback 覆蓋；原本以 `ExplorationLedger.active` 拋錯驗證「某段失敗時任務仍進摘要／重注」的案例（201–214 行）改以索引投影拋錯（例如 mock `RunContextIndex` 的 snapshot／投影方法）承接，保留 task 重注與其餘斷言，兩次 `retrieval.error.stage` 皆為 `compaction.index`，不重建案例矩陣。離線結果不推論模型會採用引用、重讀會減少或成功率提升。

## 文件同步

`docs/development/run-lifecycle.md` 同步：run 目錄與 solver work 索引檔位置、`work/.ctf-context.json` 權限／去敏／上限、壓縮快照分區與 N5 關閉、16k N1 新增限制、retrieval.error stage。`docs/superpowers/README.md` 連結本設計與 `solver-runtime-controls.md`。

## 後續取捨

- **B1 可恢復觀察**：若來源已保留但仍找不到正確版本或頁面，先查既有回查路徑與結果預覽。
- **B2 批次折疊**：若舊工具結果仍推高視窗用量，才評估 Pi 公開介面、快取與推理狀態相容性。
- **C 背景壓縮**：若同步等待仍明顯影響可用時間，再評估預算與取消成本。
- 跨 run 經驗維持現況；本設計不複刻 Compact-Bench。
- 若後續長 run 觀察到 6 KiB 投影仍頻繁截掉必要舊條目，先讀完整索引檔；仍不足才評估既有唯讀工具查詢參數，不在本階段新增 workspace root 或工具。

2026-12-29 驗收：`npm run check` 29 檔 451 項通過；前置與實作後獨立審計（Opus 5.6 High）皆 APPROVE（主控其後僅追加非阻塞測試斷言與文件）；僅離線工程驗證，真實模型是否採用索引或減少重讀未驗證。
