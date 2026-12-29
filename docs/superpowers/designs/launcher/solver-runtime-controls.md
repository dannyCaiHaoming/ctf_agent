---
spec_schema_version: 1
id: solver-runtime-controls
title: "Solver Skill 路由升級、探索工具收斂與工具並行邊界"
domain: launcher
status: active
depends_on: []
code_refs:
  - apps/launcher/src/skill-routing.ts
  - apps/launcher/src/exploration.ts
  - apps/launcher/src/tools.ts
  - apps/launcher/src/solve.ts
  - product/agents/solver.md
test_refs:
  - tests/tools/skill-routing.test.ts
  - tests/agent/skill-routing.test.ts
  - tests/tools/exploration.test.ts
  - tests/agent/exploration.test.ts
  - tests/agent/tool-concurrency.test.ts
implementation: integrated
verification: passed
verified_at: "2026-12-29T19:54:54+09:00"
created_at: "2026-12-29T19:03:14+09:00"
updated_at: "2026-12-29T19:54:54+09:00"
---

# Solver Skill 路由升級、探索工具收斂與工具並行邊界

基準為 `306b25e1`。三個機制共同影響 solver 每回合的決策與工具排程；設計關聯 [compaction-memory](compaction-memory.md)，且該設計的快照／投影依賴本設計的 `deferredList()` 與 exploration 退休。實作順序：§1 Skill 路由 → §2 探索退休 → §3 工具並行 → `compaction-memory`。避免防禦性編程：不新增隱藏 LLM router、探索工具、批次工具、Agent、自訂並發佇列或 Pi SDK 旁路。

## 1. Skill 路由：依相關性可替換／升級

**現況**：`SkillRouter` 有規則分數與 priority，但每題三個自動注入名額先到先占；名額滿後才命中的高優先 reference 只記 `retrieval.defer`（`challenge_limit`），沒有替換或升級機會。且第三次 `markInjected` 會把當時 pending 全部丟棄，即使其中已有高於最低 active 的項目。原 trace 中晚到被 defer 的規則 priority 80 高於當時最低 active 66，符合下述升級判準。

**契約**：

- 維持每題三個有效自動注入槽位（`MAX_REFERENCES_PER_CHALLENGE = 3`）、每回合最多一份、單檔大小上限與規則指紋不變。
- 以 `#active: Map<string, SkillRouteMatch>` 表示目前佔槽位的自動注入；`loadedSkills`（或等價集合）是所有曾載入 key（含手動 `skill` 與被替換者），用於永不重複自動注入；不另存重複的 everInjected。
- 定義單一 `eligible(match)`：若 key 已在 loadedSkills 或 active 中則排除；`active.size < maxPerChallenge` 時合格；否則只有當 `upgrades < MAX_SKILL_UPGRADES_PER_CHALLENGE = 2` 且 `match.priority` **嚴格大於** active 中最低 priority 時合格（同 priority 不替換，防抖動）。最低 priority 有多個時取最早注入者為汰換目標。
- 同一 eligible 判斷在 `observe`、`peekPending`、`drainPending` 與每次 `markInjected` 後重算 pending：合格者保留；已在 loadedSkills 或 active 的 key 靜默移出 pending（不記 `challenge_limit`，維持現行行為）；其餘不合格者記 `retrieval.defer`（`reason: 'challenge_limit'`）並移出 pending；不得在填滿當下直接清空所有 pending。升級次數用完後其餘 pending 一律 defer。
- `markInjected` 改收完整 `SkillRouteMatch`（`markInjected(match, bytes, messageId?)`），回傳 `{ replaced?: string }`；真正送出時若觸發升級，從 active 汰換最低 priority 鍵、存入新鍵、`upgrades++`；被替換 key 留在 loadedSkills，不再自動注入但可手動重讀；不改寫歷史對話。pending 中原有高於新最低 active 的項目保留待下一回合注入。
- `injectedCount` 表示 active 自動注入數（≤3）；新增 `upgradeCount`、`deferredList(limit = 5)`（排除已 loaded／active，按 priority、score、ruleId 排序，最多 5 筆）；`loadedList()` 仍列出 loadedSkills。
- `solve.ts` 的 `retrieval.inject` 事件加選填 `replaced`（被汰換的 key）；`scripts/trace.ts` retrieval 投影透傳 `replaced`。`scripts/debug-skill-routing.ts` 與測試同步改用 `markInjected(match, ...)`。
- 既有測試 `tests/tools/skill-routing.test.ts` 中「90／85／80 佔滿後 pending 82 被 defer」的斷言改寫：依新契約 82 高於最低 active、可升級；新增「填滿當下 pending 已有高優先項目」反例（先以低 priority 佔兩槽，再一次觀察命中高、中、低三規則，注入最高後其餘合格者仍保留並依序升級；同 priority 或被替換者不再注入；第 2 次升級後其餘 defer）。
- 不做：不新增 LLM 選擇回合、不自動淘汰模型手動載入的 skill、不同 priority 內比分數互換。

## 2. Exploration audit：正式退休 plan／result，保留重複操作偵測

**現況**：`ctf_exploration_plan`／`result` 與 `ExplorationLedger` 在真實 run 0 次使用，與 `ctf_note_write` 的假設／已否定／supersedes 職責重疊，`ActionTracker` 的重複提醒獨立運作。

**決定**：正式退休 `ExplorationLedger`、`ExplorationRefused`、`formatExplorationContext`、`ctf_exploration_plan`、`ctf_exploration_result` 及 `ChallengeState.exploration`。`ActionTracker`、`exploration.duplicate` 與提醒完整保留；筆記由現有 `ctf_note_write` 承接事實／否定與 supersede；探索歷史查詢仍由既有 `scripts/trace.ts` 讀舊事件。舊 run 的 exploration.plan／result／inject 事件保留可讀，新 run 不再產生。

**測試遷移清單（不得以退休為由刪除未列保障）**：

- `tests/tools/exploration.test.ts`：移除 `ExplorationLedger` 專用 4 例（3 個帳本案例與 1 個 `formatExplorationContext` 案例）與其 import／fixture helper；全部 `ActionTracker` 案例保留；新增合成舊事件 trace 的 `RunView.exploration()` 可讀性 L1 案例（plan／result／inject 欄位）。
- `tests/agent/exploration.test.ts`：移除 plan／result 擴壓縮注入案例；保留並改寫重複提醒端到端（以 job／workspace 重複直接觸發），新增 solver／verifier 工具表皆無兩舊工具、呼叫為 `executed:false,isError:true` 的負向守門。原「無空 memory.inject」由 `host-injection.test.ts:113` 承接；假金鑰不落盤由 `security.test.ts` 全目錄掃描承接，於測試註解標明。
- `tests/agent/compaction.test.ts`：移除 plan／result 回合與 `exp-1`／探索注入斷言；原以 `ExplorationLedger.active` 拋錯驗證區段故障隔離（201–214 行）改以索引投影拋錯（不選 `Notes.read`，避免破壞 `NOTE-MARK` 重注斷言），保留「任務仍進摘要輸入與重注」全部斷言，兩次 `retrieval.error.stage` 更新為 `['compaction.index', 'compaction.index']`。
- `tests/tools/compaction.test.ts`：移除 exploration 行；`writtenFiles` 改配合新快照形狀並保留原有欄位檢查。
- `product/agents/solver.md`：移除 plan／result 指示與末段「探索摘要」字樣；`docs/development/run-lifecycle.md` 移除新產生的 exploration.plan／result／inject 說明，保留舊事件讀取說明。

## 3. 工具並行邊界

**現況**：Pi 已支援同一回應多個 tool call，launcher 以 `Tool.sequential` 決定 `executionMode`；但除 verify／completion／verification_report 外其餘工具都標成 parallel，包含寫檔、job、HTTP、callback、publish 等有副作用工具。真實 run 幾乎每回合只有一個 tool call，模型未利用獨立唯讀查詢並行。

**決定**：

- 唯讀／冪等工具維持 parallel：workspace list／read／search／view／diff、artifact／package read、job read、note read、experience search／read、skill、callback poll。
- 有副作用、共享狀態或順序依賴者標 `sequential: true`：`ctf_workspace_write`、`ctf_job_run`、`ctf_job_cancel`、`ctf_http_request`、`ctf_http_batch`、`ctf_callback_create`、`ctf_callback_close`、`ctf_artifact_publish`、`ctf_package_publish`，連同既有 `ctf_verify_candidate`、`ctf_completion_request`、`ctf_verification_report`。`ctf_note_write` 保持 parallel（同步記憶體寫入、無共享副作用，避免連帶序列化唯讀查詢）。Pi 既有語意：同批只要含任一 sequential 工具就整批依序執行，避免同批 write→job／HTTP／publish 與 cookie 狀態競態。
- 代價已知並記錄：未開 `allowHttpBatch` 時多個獨立 HTTP 請求改為序列；多個獨立長 job 也依序；同批 `[callback_poll(wait_ms), http_request]` 會先等 poll。HTTP 並行由既有 `ctf_http_batch` 提供。
- `ActionTracker.ingest()` 改為依 records 原始順序逐筆處理（先套用當筆 write 再評估當筆 job），避免 `[job, write]` 同批時用寫後雜湊標記寫前 job；仍保留原有重複判定與提醒規則。
- 不新增自訂並發信號量或 `maxParallelToolCalls` 選項；Pi 的既有批次執行與工具本身配額是唯一來源，避免在宿主重複實作排程器。
- `product/agents/solver.md` 補一句通用原則：彼此獨立的唯讀查詢可在同一回覆發出多個 tool call；寫檔、job、HTTP、發布、驗證與提交會依序執行，仍維持最小變數實驗原則。

## 基本驗收

| 需求 | 層次 | 反例／正向 |
| --- | --- | --- |
| Skill 替換 | L1／L2 | 低優先占滿三槽後高優先可升級並記 `replaced`；同 priority 或低 priority 仍 defer；第 2 次升級後更高匹配也 defer；被替換 key 不重複自動注入但可手動讀；填滿當下 pending 已有高優先項目仍保留並可升級；trace `retrieval.inject.replaced` 正確 |
| 探索退休 | L1／L2 | ExplorationLedger 專用測試移除；ActionTracker 全部案例保留；solver／verifier 工具表沒有兩舊工具，直接呼叫不執行且報錯；舊 trace 合成事件仍可由 `RunView` 讀取 |
| 工具並行邊界 | L2 | 同批 write→read 依序完成且 read 看到新內容；多個唯讀 read 同批時所有 `tool.start` 早於第一個 `tool.end`（辨識 sequential 誤標）；`[job, write]` 追蹤順序不誤用新雜湊 |

真實模型的並行採用率與解題收益不在離線驗收範圍，須另取真實 run 授權觀察。

2026-12-29 驗收：`npm run check` 29 檔 451 項通過；前置與實作後獨立審計（Opus 5.6 High）皆 APPROVE（主控其後僅追加非阻塞測試斷言與文件）；僅離線工程驗證，真實模型的並行採用率與解題收益未驗證。
