# Workflow Governance & State Consistency V7：工作流程治理與狀態一致性設計

狀態（2026-12-15）：V7 已提交 `dac263f`（L1 104 檔／1,671 測、L2 8/8）；後續授權 L3 `run_4df8909d` 與報表稽核缺口由 V8 承接閉合。

本文件承接[核心設計 v1](2026-10-22-ctf-agent-design-v1.md)、[V4 交付鏈瘦身與實證重現驗證設計](2026-12-14-design-v4-delivery-and-empirical-verification.md)、[V6 單輪牆鐘軟關閉設計](2026-12-14-design-v6-turn-wall-clock-closure-and-workbook-persistence.md)與 [V6.1 背景子會話隔離喚醒設計](2026-12-14-design-v6-1-bg-isolation-wake-and-critic-dispatch.md)。它是治理與設計債務文件，不新增能力：以基線 `HEAD=7a7499c` 的實碼、契約測試與既有 L2 證據為準，盤點關鍵流程與判斷規則，審計職責、狀態、資料與驗證契約，只修正有確定性證據的工程缺陷。

### 明確不做（Non-Goals）
- 不更換 DeepSeek V4.1、不替換 OpenCode Runtime、不重寫 Agent Loop、不新增角色或大型工作流／狀態管理框架。
- 不啟動真實題目運行、不做模型對照、不重跑歷史題目；所有重現只用無模型、無目標的本機確定性測試。
- 不因 `control-service.ts`（3,493 行）體積大而拆檔；不為減少條件而放寬工具權限、隔離、驗證標準、資源與時間邊界、異常處理、審計資訊或失敗時的安全預設。
- 不把理論風險轉成必做任務；不以發現數量為驗收目標；不宣稱已證明不存在其他隱藏缺陷。

### 後續授權 L3 與報表稽核銜接（補記）
- 基線 `dac263f` 另行授權執行 `eval-v7-web-20261215-espresso-30m`（`run_4df8909d`，30m／3M tokens／64 jobs／300 steps，未解，428,552 tokens，36/64 jobs，4 Solver／3 Critic，31 筆工作簿，13 件工件），現場觸發 V6.1 `model.child_isolated.wake(outcome='sent')`。
- 針對 6 批次 38 筆執行紀錄之唯讀稽核所指報表缺口（`status` vs `solved`、`usageTotal.lowerBound`、`productRevision.commit` 並列呈現）已移交 [V8 規格](2026-12-15-design-v8-web-capability-and-legacy-closure.md) §2.4 閉合。

## 1. 範圍、基線與證據方法

- **現行角色體系**：`ROLES` 保留 9 個名稱供歷史解析；產品設定（[opencode.json](../../../product/opencode/opencode.json) 的 `disable: true`）經 `extractDisabledRoles()` 傳入 `ControlService.disabledRoles`，與 `PRODUCT_DISABLED_ROLES = intake/recon/reference/strategy/engineer` 由 `role-compression-deterministic` 契約測試釘住一致。現行活躍角色為 **1 主角色 `coordinator` ＋ 3 可派子角色 `domain-solver`／`verifier`／`recovery-critic`**；歷史五角色或「保留 engineer」的描述均非現行實作（見 F-DOC-11）。
- **證據分級**：程式碼位置（函式名與基線行號）、既有契約測試、既有 L2 證據（V6.1 `model-reliability-check.mts` 8/8），以及本次新增的無害確定性重現（只建構 `ControlService` 與合成稽核紀錄，不呼叫模型、不接觸目標，重現檔不入庫）。
- **狀態定義**：Confirmed＝已確定性重現；Supported＝程式碼與既有證據充分支持但未完整重現；Suspected＝合理疑點、證據不足；Not a bug＝符合現行設計。

## 2. MVP 1：流程與關鍵判斷清單

### 2.1 Workflow Inventory

| # | 流程 | 主要責任組件（函式） | 權威事實來源 | 主要驗證 |
|---|---|---|---|---|
| 1 | 設定載入與校驗 | `loadReleaseProfile()`、[release-profile.schema.json](../../../config/release-profile.schema.json)、`ControlService` 建構子、`launch.ts` 預算映射 | release profile（schema `additionalProperties:false`） | `solver-stagnation-closure`（三層一致）、`model-reliability`、`opencode-config` |
| 2 | 模型請求生命週期 | 插件 `chat.params` → `model.call` → `admit()`；`ModelReliabilityTracker`；`applyModelReliabilityToConfig()` 寫入 provider 計時器 | 宿主 admit 序號＋tracker 紀錄；usage 不可得記 `unavailable` | `model-reliability`、L2 `model-reliability-check.mts` 8/8 |
| 3 | 任務與會話身分 | `bindRoot()`、`bindFromSdk()`、`toolBefore('task')`、`registerDispatch()`、`Execution.ref` | `bindings`、`executions`、`dispatched` | `g-async-lifecycle`、`c-denial-detail`、`role-compression-deterministic` |
| 4 | 非同步通知與結果記錄 | `receiveCompletion()`、`taskEvent()`、`settleSync()`、`freezeChildSource()`；插件 `experimental.chat.messages.transform` 回報 `requestMessageIDs` | `Execution` 交付欄位（§3.2） | `g-async-lifecycle`、`slow-tools`、`model-reliability`（V6.1） |
| 5 | 預算與資源限制 | `checkBudget()`、`observeUsage()`、`checkToolJobs()`、HTTP ledger、`settleResource()`、`cancelResources()` | `resources`、`observed`、`admitted` | `slow-tools`、`http-ledger`、`http-lifecycle`、`g-coordinator-stop` |
| 6 | 工作簿與證據持久化 | `ExperienceStore`、`recon.note`／`workbook.entry`、`ProgressLedger`（`progress.jsonl`）、`control-audit.json` | 稽核紀錄（append-only）與 SQLite 工作簿 | `progress-ledger`、`workbook`、`experience-store` |
| 7 | 工件發布與版本 | `ArtifactPublisher`、`CandidatePackages.publish/read/prepare/checkPrepared` | 固定發布紀錄（sha256、size）與封包 manifest | `d-candidate-package`、`r36-refs-evidence-method-index` |
| 8 | Verifier 與獨立驗證 | `VerificationResults.register()/read()`、自動 prepare、`checkVerification()` | 每 run 記憶體內驗證結果；宿主 blocker 降級 | `d-verification-result`、`v4-delivery-and-verification`、`verifier-conditional` |
| 9 | 完成狀態與結果歸屬 | `executeManaged('completion.request')`、`CompletionRequests.request()`、`launch.ts` 終態 | `state/completion/<intent>.json`（`wx` 暫存＋`rename` 原子寫入） | `d-trusted-completion`、`launch-evidence` |

### 2.2 Critical Decision Inventory

| Rule ID | Source | Purpose | Owner | Input → Output | Origin | Tests | Status |
|---|---|---|---|---|---|---|---|
| R-01 | `checkRoleEnabled()`、`activeDispatchRoles()`、`admit()` 角色檢查 | 停用角色不可被授權 | ControlService | `disabledRoles` → 拒絕 `role disabled` | 角色壓縮、V4 | `role-compression-deterministic` | 必要 |
| R-02 | `toolBefore()`、`NATIVE_TOOL_ROLES`、`checkSolver()`／`checkProgress()`／`checkExperience()` | 工具權限依角色 | ControlService | 角色＋工具名 → 允許／`tool not permitted` | C 設計 | `c-denial-detail`、`tool-isolation` | 必要 |
| R-03 | `toolBefore('task')`、`resumeDenial()`、`registerDispatch()` | 分派身分與 resume 歸屬 | ControlService | parent、`task_id`、`callID` → 新 `Execution` 或拒絕 | G 設計 | `g-async-lifecycle` | 必要 |
| R-04 | `toolBefore('task')` sync fingerprint | 同一 sync 呼叫不得換參數或並行 | ControlService | `fingerprintJson(args)` → `sync call conflict` | G 設計 | `g-async-lifecycle` | 必要 |
| R-05 | `receiveCompletion()` | 背景通知關聯、重複／遲到拒絕、宿主本地停止只交付一次 | ControlService | 合成通知文字＋ref → 交付或 `duplicate completion` | G、V4、V6.1 | `g-async-lifecycle`、`slow-tools`、`model-reliability` | 必要 |
| R-06 | `admit()` 尾段 | 通知只在模型實際取用時標記 `consumed` | ControlService | `requestMessageIDs` → `task.delivered` | G 設計 | `g-async-lifecycle` | 必要 |
| R-07 | `hasOutstandingWork()`＋`launch.ts` `root_idle`（兩次相同 idle） | 正常結束需無在途工作 | ControlService＋launcher | executions、pending、resources、syncCalls → 可否收束 | G 設計；V6.1 加上有界保活 | `g-async-lifecycle`、`model-reliability` | 必要 |
| R-08 | `checkBudget()`、`admit()` | 模型呼叫與 token 上限 | ControlService | 預算＋觀測用量 → 准入或 `budget` 停止 | 核心設計 | `control-service`、`slow-tools` | 必要 |
| R-09 | `ModelReliabilityTracker.checkDetailed()` | 根會話失敗停 run、子會話失敗在配額內隔離 | model-reliability | 計時與 provider 錯誤 → `stop_run`／`isolate_child` | V3、V4 | `model-reliability` | 必要 |
| R-10 | `isolateChildReliabilityStop()`、`wakeIsolatedParent()` | 隔離後喚醒 idle 父會話 | ControlService | `isolationNotice` 三階段 → 合成通知 | V6.1（症狀修補起源） | `model-reliability`、L2 第 8 案 | 必要；見 F-STATE-1 |
| R-11 | `refreshSolverClosure()`、`admit()`、`noteSolverOutcome()` | Solver 探索單向收束 | ControlService | 停滯／時間保留／單輪牆鐘／單輪呼叫 → `solver.closure` | M5、V6 | `solver-stagnation-closure` | 必要；**重複**（F-RULE-9） |
| R-12 | `challengeTimeReserve()` | 時間保留事實（full／no_candidate） | ControlService | 剩餘時間＋候選狀態 → `active` | r27、r32 | `solver-stagnation-closure`、`r32-time-reserve-and-redirect-warnings` | 必要 |
| R-13 | `closuresSinceReview()`、`criticReviewRecommended()`；`progress-ledger.ts` `stagnationEntries()` | Critic 審查建議與決策事實 | ControlService／ProgressLedger | 稽核序列 → 計數 | r35、V5 | `r35-critic-signals-and-deser-ref`、`v5-web-knowledge-and-closure-critic` | 推導；**重複**（F-DUP-5） |
| R-14 | `settleResource()`、`cancelResources()` | 資源終態；4 秒未確認記 `cleanup_unknown` 並保留名額 | ControlService | 取消結果 → `settled`／`unknown` | G 設計 | `slow-tools`、`http-lifecycle`、`g-coordinator-stop` | 必要 |
| R-15 | `stopChild()`、`abortSession()` | 停止子會話；未確認不宣稱 `stopped` | ControlService | abort 結果 → `TaskStopResult` | G 設計 | `g-coordinator-stop`、`d-h7-rpc-stop` | 必要 |
| R-16 | `launch.ts` 終態（`statusForStopReason`、abort 失敗即 `failed`、根會話錯誤） | run 生命週期狀態 | launcher | 停止原因＋稽核 → `status` | 核心設計 | `launch-evidence`、`model-reliability` | 必要；見 F-STATUS-4 |
| R-17 | `VerificationResults.register()/read()` | 驗證判斷與完成准入 | verification-results | 報告＋宿主 blocker → `effectiveJudgment`、`completionAdmission` | D 設計、V4 | `d-verification-result`、`v4-delivery-and-verification` | 必要 |
| R-18 | `executeManaged('completion.request')`、`CompletionRequests.request()` | 提交前重讀驗證與候選位元組；未決不重送 | ControlService／completion-tools | 驗證＋位元組＋歷史 → 提交或拒絕 | D 設計 | `d-trusted-completion` | 必要 |
| R-19 | `CompletionRequests.request()` 回覆解析 | 只有 judge 確認 `accepted && completed` 才 `solved` | completion-tools | judge 回覆 → `solved` | D 設計 | `d-trusted-completion` | 必要 |
| R-20 | `CandidatePackages.read()/candidateBoundary()/checkPrepared()` | 封包不可變；每次讀取重核範圍與雜湊 | candidate-package-tools | manifest＋發布紀錄 → 位元組或拒絕 | D 設計 | `d-candidate-package` | 必要 |
| R-21 | schema、`loadReleaseProfile()`、建構子三層校驗 | 設定值合法 | CLI／ControlService | profile → 預算或錯誤 | 各版本 | `solver-stagnation-closure` 三層一致測試 | 必要（刻意多層，已由測試釘住） |
| R-22 | `applyModelReliabilityToConfig()` 與 tracker 計時 | provider 計時器＋宿主觀測雙層 | opencode-bridge／model-reliability | 同一組 profile 欄位 → 兩層逾時 | V3 | `model-reliability` | 必要（同源縱深防護） |

### 2.3 職責分布

- **宿主計算或綁定**：身分（bindings／Execution ref）、路徑、雜湊、預算、資源終態、模型可靠性判定、closure 觸發、時間保留、驗證 blocker、完成准入與 `solved`。
- **模型只做選擇與判斷**：Coordinator 分派與停止、Solver 探索與打包、Verifier 報告、Critic 審查筆記；其自述不改成功狀態（R-17～R-19）。
- **插件只轉送**：`chat.message`／`chat.params`／`tool.execute.before` 轉 RPC；`transform` 只讀回報通知 ID，不改訊息。

### 2.4 歷史設計與現行實作差異

| 歷史描述 | 現行實作 | 處理 |
|---|---|---|
| 角色壓縮設計與核心設計 v1 寫「5 個活躍角色（含 `engineer`）」 | V4 起產品停用 `engineer`，僅 3 個可派子角色 | F-DOC-11：標記被替代範圍 |
| G 設計：正常 idle 收束須「結果已交付」 | V6.1 對背景隔離採有界保活；喚醒失敗時可在未交付下 `root_idle` 結束 | F-LIFE-3：澄清為已知取捨 |
| `recon`／`engineer`／`intake` 相關程式路徑（recon closure 預算、`checkReconTool()`、intake 工具） | 產品設定下不可達，但非產品設定與大量契約測試仍使用 | Legacy，Defer（移除屬大範圍重構） |
| `tests/manual/g-joint-lifecycle.ts` 等手動腳本 | 使用停用角色與舊平台固定路徑，非 `npm test` 範圍 | F-TEST-7：已移除 |

## 3. MVP 2：職責、狀態與複雜度審計

### 3.1 職責一致性

| 事實 | 產生者 | 儲存者 | 使用者 | 展示者 | 結論 |
|---|---|---|---|---|---|
| 停用角色 | `opencode.json` | `ControlService.disabledRoles` | R-01 | 拒絕 hint | 單一來源＋一致性測試，Keep |
| 預算欄位 | release profile | `RunBudget` | ControlService、tracker、bridge | `run.json` | schema↔`RunBudget`↔`launch.ts` 映射逐欄一致，Keep |
| closure 次數 | `solver.closure` 稽核 | 稽核序列 | `criticReviewRecommended()`、decisionFacts | progress 摘要 | 兩份計數實作（F-DUP-5），現行等價 |
| 未審查否定 | 工作簿＋Critic 筆記 | 稽核／工作簿 | `auditProvenance()`、ledger | Critic 視圖 | 共用 `isRefutationReviewed()`／`criticReviewApplies()` 判斷，窗口不同屬展示用途，Derived |
| 驗證結果 | Verifier 報告＋宿主 job | `VerificationResults`（記憶體） | completion 准入 | `verification.read` | 單一權威，Keep |
| `solved` | judge 回覆 | completion 紀錄 | 終態、學習輸入 | run 報告 | 單一權威，Keep |
| run `status` | 停止原因＋稽核 | `run.json` | 報告 | 報告 | 生命週期狀態，不等於 `solved`（F-STATUS-4） |

稽核摘要沒有被當成權威狀態：ledger 只由稽核投影，ControlService 的決策只讀自身 `audit`／`executions`。角色提示詞沒有承擔應由程式強制的安全要求（R-01、R-02、R-17～R-20 均在宿主）。

### 3.2 狀態一致性：子任務交付狀態

`Execution` 以多欄位表達「子任務結果如何回到父會話」：`state`、`delivered`、`delivery`（`queued`／`consumed`／`suppressed`／`stop_reply`）、`noticeMessageID`、`lateResult`、`resultFacts`、`reconStop`／`reliabilityStop`，以及 V6.1 的 `isolationNotice`（`pending`／`sent`／`delivered`／`failed`）與兩個時間戳。

| 情境 | 寫入點 | 狀態組合 | 父會話如何得知 |
|---|---|---|---|
| Coordinator `task.stop` | `stopChild()` | `cancelled`／`delivered=true`／`stop_reply` | 工具回覆本身 |
| 宿主可靠性隔離（背景） | `isolateChildReliabilityStop()` → `stopChild()` | 同上＋`reliabilityStop`＋`isolationNotice='pending'` | 合成喚醒或原生通知（首筆接受） |
| 宿主 recon 本地停止 | recon closure | 同上＋`reconStop` | 原生通知（首筆接受） |
| 背景啟動失敗 | `taskEvent()` | `failed`／`delivered=true`／`stop_reply` | `task` 工具錯誤 |
| 測試入口 `revoke()` | `stopChild(…, true)` | 同第一列 | 無正式呼叫者（僅測試） |

**判定（F-STATE-1，Supported，P2，Clarify）**：`stop_reply` 同時代表「呼叫者已收到回覆」與「宿主停止、尚無人收到」。`receiveCompletion()` 以 `localStop` 是否存在區分兩者，`hasOutstandingWork()` 以 `isolationNotice !== undefined` 改走另一組條件。這是 V6.1 在既有欄位上疊加的修補。現行每個寫入點與讀取點都已由契約測試覆蓋，未發現可構造的矛盾組合，所以本階段不重構狀態欄位：重構會牽動 G 設計全部交付測試，收益不明確。處理方式只限於本表的明文化，新增判斷前須先對照本表（§7）。

### 3.3 Rule Complexity Matrix

| 分類 | 規則 | 預設處理 |
|---|---|---|
| Essential | R-01～R-10、R-12、R-14～R-20、R-22 | 保留 |
| Derived | R-13 的展示窗口（`unreviewedRefutations` 兩處截取筆數不同但共用判斷） | 檢查一致性，保留 |
| Duplicate | R-11：`admit()` 內聯複製 `refreshSolverClosure()` 的時間保留＋單輪牆鐘判定（F-RULE-9）；R-13：closure 計數兩份實作（F-DUP-5）；R-20：`candidateBoundary()` 與 `read()` 兩段相同範圍／雜湊條件 | F-RULE-9 合併；其餘 Defer |
| Conflict | 文件層：角色數量（F-DOC-11） | 澄清 |
| Legacy | 停用角色的 recon／intake 程式路徑；`revoke()` 測試入口；手動 lifecycle 腳本 | Defer／Keep |
| Symptom Patch | R-10 的 `isolationNotice` 疊加（F-STATE-1） | 明文化，不重構 |
| Unknown | `solverExecution()` 與 `turnExecution()` 兩種 Execution 解析（F-SUSP-12） | 暫留 |

### 3.4 Verifier Integrity Audit

- **輸入對應正確工件與版本**：`verification.report` 綁定 `version`；`reproduce`／`recompute` 須有自身版本綁定的 job 與候選比對；封包每次讀取重核發布紀錄的 sha256、size 與候選範圍（R-20）。
- **證據替換**：`checkPrepared()` 重核 prepare 後的 manifest、候選與輸入檔雜湊；`completion.request` 在提交前重讀驗證並重核候選位元組（R-18）。
- **缺證據時的表達**：宿主 blocker 把 `effectiveJudgment` 降級；advisory 不降級（V4 決定）。`evidence_audit` 只要求宿主擷取來源、不做位元組比對；`llm` 模式無候選比對。
- **成功仍依賴權威結果**：`solved` 只來自 judge 確認回覆（R-19）；`requireVerification` 只表示「須有 Verifier 報告」，`inconclusive` 仍可准入完成（V4 設計）。
- **判定（F-VERIFY-6，Not a bug，Clarify）**：上述語義符合 V4 設計；成功終態仍由獨立 judge 決定，驗證不構成成功來源。本文件記錄此語義，避免後續把 `requireVerification` 誤讀為「須 `verified`」。

## 4. MVP 3：隱藏缺陷與邊界條件

### 4.1 Findings Matrix

| ID | 流程 | 狀態 | 嚴重度 | 確定性重現 | 既有保護 | 推薦處理 |
|---|---|---|---|---|---|---|
| F-RULE-9 | 預算／closure | **Confirmed**（行為差異屬 V6 刻意相容，程式重複屬設計債） | P3 | 是（本次） | 單向 closure、時間保留期間不建議 Critic | Consolidate 程式、保留行為（T1）＋Clarify |
| F-DOC-11 | 文件權威 | **Confirmed** | P3 | 是（文字比對） | 根目錄 README 已寫對 | Clarify（T2） |
| F-STATE-1 | 非同步交付 | Supported | P2 | 不適用（結構性） | 契約測試覆蓋各寫入點 | Clarify（§3.2） |
| F-LIFE-3 | 隔離喚醒失敗收束 | Supported | P3 | 既有測試已覆蓋 | `model.child_isolated.wake` 失敗稽核 | Clarify |
| F-DUP-5 | Critic 建議計數 | Supported（現行等價） | P3 | 否 | 兩份實作規則相同 | T1 加一致性測試；合併 Defer |
| F-SUSP-12 | Execution 解析 | Suspected | P3 | 否 | resume 規則限制並行 | Defer |
| F-TEST-7 | 測試有效性 | Supported | P3 | 不適用 | 契約測試覆蓋同類路徑 | Defer（標為歷史） |
| F-TEST-13 | 測試有效性 | Supported | P3 | 否（並行負載下偶發） | 單獨執行穩定 | Defer（記錄） |
| F-LIFE-2 | 背景 `task.stop` 後原生通知 | Not a bug | — | 是（本次） | 設計即拒絕重複 | Keep |
| F-STATUS-4 | run 終態 | Not a bug | — | 程式碼直讀 | 刻意失敗安全預設 | Keep＋Clarify |
| F-RES-8 | `cleanup_unknown` 資源 | Not a bug | — | 既有測試已覆蓋 | 保留名額直到宿主對帳 | Keep |
| F-VERIFY-6 | 驗證語義 | Not a bug | — | 不適用 | judge 權威 | Clarify（§3.4） |

### 4.2 已確認項目

**F-RULE-9：closure 判定重複，觸發標籤隨 `solverClosureAfterTurnMs` 是否設定而不同。**
- 涉及組件：[control-service.ts](../../../apps/launcher/src/control-service.ts) `admit()`（基線約 L2302–L2318）與 `refreshSolverClosure()`（約 L2400–L2416）。
- 設計依據：V6 §2.1.2 規定設定 `solverClosureAfterTurnMs` 時，同一個 `now` 下依序判定 `time_reserve` → `turn_wall_clock` → `turn_model_calls`；同節另明文規定**未設定時 `admit()` 完全維持既有實作（只判 `turn_model_calls`）**，由契約測試 `without solverClosureAfterTurnMs admit() keeps the previous model-call-only behaviour` 釘住，目的是讓未加新欄位的 `eval-*` 設定行為與歷史基線一致。`time_reserve` 不計入 `closuresSinceReview`。
- 實際行為：同一事實（時間保留已生效、本次呼叫達 `solverClosureAfterModelCalls`）在兩種設定下記錄不同 trigger；這是上述相容決策的直接結果，不是實作偏離。
- 確定性重現（無模型、合成 Execution）：`solverClosureAfterModelCalls=1`、`solverClosureReserveMs=60000`、綁定剩 30 秒、單次 `model.call`。未設 `solverClosureAfterTurnMs` 時記錄 `["turn_model_calls"]`，ledger `closuresSinceReview=1`；設為 600000 時記錄 `["time_reserve"]`、`closuresSinceReview=0`。
- 影響：`eval-*` 範例設定（`solverClosureAfterModelCalls=24`、`solverClosureReserveMs=180000`、未設單輪牆鐘）與 V6 實測（另加 `solverClosureAfterTurnMs`）兩種組合都在使用。誤記會把時間保留期的收束算成探索收束，影響 decisionFacts 的 `closures_since_review` 與撤回候選後的 Critic 建議；時間保留生效期間 `criticReviewRecommended()` 本身回 false，所以實際影響窄。
- 根因與判定：行為差異是 V6 有記載的相容取捨，V7 保留，不改既有斷言；真正的設計債是 V6 在 `admit()` 內聯複製 `refreshSolverClosure()` 的時間保留＋單輪牆鐘判定，兩份程式日後可各自漂移。若未來要讓所有設定採同一順序，須另行決定是否放棄與歷史基線的可比性，不在本階段。
- 版本註記（V27）：已作出該決定。[V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3 移除兩種設定的分支並統一判定順序，上面的重現在兩種設定下都記錄 `time_reserve`；相容測試已改寫為新順序的測試。

**F-DOC-11：兩份文件把被替代的角色數量描述為現行。** [核心設計 v1](2026-10-22-ctf-agent-design-v1.md) 的角色壓縮段落與[角色壓縮子設計](2026-12-04-design-v1-role-compression-and-deterministic-flows.md)決定段仍寫「5 個活躍角色（含 `engineer`）」，[文件索引](../README.md)角色壓縮列同樣如此；V4 起 `engineer` 已停用（`PRODUCT_DISABLED_ROLES` 與 `opencode.json`）。

### 4.3 有證據支持或已排除的項目

- **F-LIFE-3**：背景隔離喚醒失敗（`isolationNotice='failed'`）時，`hasOutstandingWork()` 不再保活，run 可經 `root_idle` 以 `completed` 結束，而 Coordinator 未收到隔離事實；唯一痕跡是 `allow:false` 的 `model.child_isolated.wake`。這是 V6.1 有界保活的取捨：不結束只會空等到 deadline，所以保留現行行為，只在本文件明文化。
- **F-DUP-5**：`ControlService.closuresSinceReview()` 註明為 ledger `stagnationEntries()` 的鏡像，逐條比對規則等價（`allow`／`status` 過濾、Critic 筆記範圍重置、候選重置、排除 `time_reserve`），但沒有測試釘住兩者一致。合併需改寫一方的輸入型別，收益不明確，故 Defer；T1 驗收順帶加一致性斷言。
- **F-SUSP-12**：`refreshSolverClosure()` 以 `solverExecution()`（同 childID 第一筆 running）解析，`admit()` 以 `turnExecution()`（唯一且 run／challenge／parent 相符）解析。只有同一 child 同時存在兩筆 running Execution 時兩者才會分歧，現行 resume 規則下未找到可構造路徑，故 Suspected、Defer。
- **F-TEST-7**：`tests/manual/g-joint-lifecycle.ts`、`d-h7-rpc-stop.ts` 等使用停用角色與舊平台固定 binary 路徑，非 `npm test` 範圍。同類路徑已由 `g-coordinator-stop`、`d-h7-rpc-stop` 契約測試覆蓋；這些腳本原保留為歷史證據產生器，現已移除，原檔見 commit `6a6c214`；`docs/gates/` 的既有證據不變。
- **F-TEST-13**：`launch-evidence` 的 `does not settle uncertain historical provenance` 以 `deadlineMs: 20` 期待 `deadline_exceeded`。T1 驗收期間於全套並行執行中出現一次 `failed`；該檔單獨重跑兩次、主 session 全套重跑一次均通過。該測試只有 root 會話、未設任何 closure 欄位，不經 T1 改動路徑，判定為既有時序敏感測試；本階段不改，留待測試品質工作處理。
- **F-LIFE-2（Not a bug）**：重現 Coordinator 停止背景 `domain-solver` 後再送原生「Background task failed」通知，得到 `stopped`／`stop_reply` → `denied: duplicate completion`、一筆 `task.completion.ignored`、無在途工作。工具回覆已是交付，後到通知屬重複，符合 G 設計。V6.1 L2 亦實證 SDK abort 後零 `task.completion.ignored`，觸發前提在 OpenCode `1.19.3` 未出現。
- **F-STATUS-4（Not a bug）**：任何 `aborted`／`stop_enumerated` 失敗都使 run `status='failed'`（含 run 中途子會話 abort 逾時），程式註明「abort 失敗是清理失敗的證據」。這是失敗時的安全預設，不放寬；`status` 是生命週期狀態，題目是否解出以 completion 紀錄的 `solved` 為準。
- **F-RES-8（Not a bug）**：`cleanup_unknown` 資源維持 `unknown`、佔用名額並使 `hasOutstandingWork()` 為真，run 只能由 deadline 或預算結束，符合 G 設計「非 settled 資源阻止正常 idle 收尾」。
- **已核對無缺陷**：completion 紀錄 `wx` 暫存檔＋`rename` 原子寫入、未決紀錄不重送、持久化失敗回退 `unknown`；設定三層校驗與映射一致；`revoke()` 僅為測試入口；provider 計時器與宿主 tracker 同源。

## 5. MVP 4：整改決策矩陣與最小任務

### 5.1 決策矩陣

| Finding | 決定 | 必要性 | 原有保護 | 預期收益 | 成本／回歸風險 |
|---|---|---|---|---|---|
| F-RULE-9 | **Consolidate**（程式）＋**Keep**（V6 相容行為） | 已確認的重複判定 | 單向 closure、不拒絕已准入呼叫、V6 相容閘門 | 時間類判定只剩一份，行為逐筆不變 | 低：只動 `admit()`、`refreshSolverClosure()` 與一個私有輔助函式 |
| F-DOC-11 | **Clarify** | 多份文件定義互相衝突的現行行為 | 程式與根 README 正確 | 維護者不再誤讀角色體系 | 極低：只改文件 |
| F-STATE-1 | Clarify | 結構性複雜度 | 契約測試 | 新增判斷有對照表 | 無程式變更 |
| F-LIFE-3、F-VERIFY-6、F-STATUS-4 | Clarify／Keep | 設計取捨 | 稽核紀錄、judge 權威、失敗安全預設 | 明確語義 | 無程式變更 |
| F-DUP-5 | Defer（T1 加一致性測試） | 現行等價 | 規則相同 | 防漂移 | 測試成本低 |
| F-SUSP-12、F-TEST-7、Legacy 角色路徑、R-20 局部重複 | Defer | 證據不足或收益不明確 | 既有測試 | — | 移除屬大範圍重構 |
| F-LIFE-2、F-RES-8 | Keep | 符合設計 | — | — | — |

### 5.2 任務

| 欄位 | T1 | T2 |
|---|---|---|
| Task ID | `V7-T1-CLOSURE-EVAL-CONSOLIDATE` | `V7-T2-ROLE-DOC-CLARIFY` |
| Finding ID | F-RULE-9（附 F-DUP-5 一致性測試） | F-DOC-11 |
| Goal | `admit()` 與 `refreshSolverClosure()` 共用同一份時間類 closure 判定，所有可觀測行為逐筆不變 | 在既有權威文件標記被 V4 替代的角色數量 |
| Scope | `apps/launcher/src/control-service.ts`（`admit()`、`refreshSolverClosure()`、新私有輔助函式）；`tests/contract/solver-stagnation-closure.test.ts` | 核心設計 v1 角色壓縮段落、角色壓縮子設計決定段、`docs/superpowers/README.md` 角色壓縮列；狀態行不動 |
| Invariants | closure 單向；已准入呼叫不被拒絕；`time_reserve` 不計入 closure 次數；未設定任何 closure 欄位時不產生 `solver.closure`；未設 `solverClosureAfterTurnMs` 時 `admit()` 仍只判 `turn_model_calls`（V6 相容）；既有測試零修改；工具權限、預算與稽核欄位不變；插件零變動 | 不改歷史決策理由與量測數據；不調高 docs-lint 基線 |
| Implementation | 抽出 `refreshSolverClosure()` 現有的時間保留＋單輪牆鐘判定為私有函式 `evaluateTimedClosure()`（入參為 sessionID、Execution、closure、`expiresAt`、`now`），由 `refreshSolverClosure()` 與 `admit()` 的 `solverClosureAfterTurnMs` 分支共用；`admit()` 保留原兩分支閘門，只把內聯判定換成呼叫 | 在相關段落加一句「V4 起停用 `engineer`，現行為 1＋3」並連到 V4 設計 |
| Validation | 既有 closure／V5／V6／r32／r35／可靠性測試零修改全過；新增 F-DUP-5 一致性測試（同一稽核序列上 ControlService 與 ledger 的 `closuresSinceReview` 逐步相等，含 `turn_model_calls` 計入、Critic 筆記歸零、`time_reserve` 不計入）與「未設任何 closure 欄位不產生 `solver.closure`」負向測試 | `docs-lint`、`repo-boundaries` 通過且基線不變 |
| Risk | 純搬移，回歸風險低；由既有 V6-1 測試逐筆比對 | 無 |
| Stop Condition | 任一既有測試需修改斷言才能通過時停止並回報（首版曾統一順序而觸發此條件，已依 V6 相容決策改為本版） | 需改狀態行或調基線時停止 |

## 6. MVP 5：回歸、不變量與複雜度複核

### 6.1 工程回歸

| 項目 | 結果 |
|---|---|
| `npm run typecheck`、`npm run build` | 通過 |
| 全套 `npm test`（含 `docs-lint`、`repo-boundaries`） | 104 檔／1,671 測試全過（基線 1,668，新增 3 項 T1 測試；既有斷言零修改） |
| T1 相關定向（closure、V5、r32、r35、可靠性） | 5 檔／160 測試全過 |
| 既有可靠性模擬 `model-reliability-check.mts --json`（真實 OpenCode `1.19.3`＋本機 mock provider） | 8/8，`realModelCalls=0` |
| 文件 lint | `docs-lint`、`repo-boundaries` 通過，基線未調整 |

T1 程式改動：`control-service.ts` 淨減 3 行（3,493 → 3,490），時間類 closure 判定由兩份變一份；插件、`product/`、設定與 schema 零變動。

### 6.2 設計不變量

| 不變量 | 證據 |
|---|---|
| 權限及隔離始終有效 | R-01／R-02 相關測試未改且通過；T1 不觸及工具權限 |
| 資料歸屬正確 | Execution／binding 解析未改；F-SUSP-12 記錄唯一疑點 |
| 終態與證據一致、未完成任務不被標成功 | R-16～R-19 未改；`solved` 仍只來自 judge 確認回覆 |
| 重複操作不破壞資料完整性 | F-LIFE-2 重現確認重複通知被拒；completion 未決不重送 |
| 異常能受控結束 | 可靠性模擬 8/8（逾時、串流卡死、provider 錯誤、取消、整體 deadline、背景隔離） |
| 設定與實際行為一致 | 三層校驗測試通過；V6 相容閘門保留並寫明（F-RULE-9） |
| 驗證結論可獨立核對 | `VerificationResults` 與封包重核未改（§3.4） |

### 6.3 複雜度複核

| 指標 | 治理前 | 治理後 |
|---|---|---|
| 關鍵判斷規則 | 22 | 22（未刪除任何保護） |
| 已確認重複的判定實作 | 時間類 closure 判定 2 份；closure 計數 2 份無一致性測試 | 時間類判定 1 份；closure 計數仍 2 份但已有逐步一致性測試 |
| 職責衝突 | 程式 0；文件 1（角色數量） | 程式 0；文件 0 |
| 隱式狀態問題 | `stop_reply` 多義、`isolationNotice` 疊加（未成文） | 同（已成文於 §3.2，未重構） |
| 不可達或無效邏輯 | 停用角色路徑、`revoke()` 僅測試使用 | 同（Defer／Keep，理由見 §5.1） |
| 測試覆蓋的設計不變量 | — | 新增 closure 計數一致性與未設定不收束兩項 |

複雜度沒有轉移到新組件：未新增狀態欄位、設定欄位、稽核 op 或模組。

## 7. 後續設計紀律

不建立自動化審批平台。下次需要新增流程條件時，先在設計或派單中逐條回答：

1. 該條件保護什麼具體行為？
2. 事實來源是否已經存在？（先查 §2.2 與 §3.1）
3. 是否與現有規則重複？（先查 §3.3）
4. 是否違反已有職責邊界？（§2.3：身分、路徑、雜湊、預算與狀態由宿主計算）
5. 是否存在更早的設計原因？（§2.4、各子設計決定段）
6. 是否可以使用現有機制解決？（例如交付狀態先對照 §3.2，不再疊加新欄位）
7. 哪個獨立測試可以證明修復有效？（無模型確定性契約測試優先）
8. 是否影響已有安全及驗證契約？（R-01、R-02、R-14～R-20 不得放寬）

新增判斷不是禁止事項，但必須能解釋它為何屬於必要複雜度。

## 8. 最終報告

1. **當前複雜度主要來自哪裡？** 主要來自非同步子任務交付：多個 `Execution` 欄位共同表達「結果如何回到父會話」，V6.1 又在其上疊加 `isolationNotice`（§3.2）。其次是各版本以可選設定逐步加入的 closure 觸發與相容閘門（R-11）。`control-service.ts` 的體積本身不是根因。
2. **哪些判斷必須保留？** R-01～R-10、R-12、R-14～R-20、R-22：角色與工具權限、分派身分、通知關聯與重複拒絕、在途工作判定、預算、可靠性分級與隔離、資源未知保留、abort 失敗即 run 失敗、驗證降級、提交前重核、`solved` 只來自 judge、封包不可變。
3. **哪些屬於不必要或重複的工程邏輯？** `admit()` 內聯複製的時間類 closure 判定（已合併）；兩份 closure 計數（現行等價，已加一致性測試，合併 Defer）；封包讀取的兩段相同重核條件（Defer）；產品設定下不可達的停用角色路徑（Legacy，Defer）。
4. **哪些問題來自職責或狀態設計？** `stop_reply` 同時代表「已回覆」與「宿主停止未通知」（F-STATE-1）；喚醒失敗後 run 以 `completed` 結束（F-LIFE-3）；run `status` 與 `solved` 是兩個不同事實（F-STATUS-4）。三者都是有記載或可解釋的取捨，本階段只成文、不改。
5. **找到哪些之前未發現的確定性問題？** 兩項：F-RULE-9（同一事實下 closure trigger 隨 `solverClosureAfterTurnMs` 是否設定而不同；行為差異源自 V6 有記載的相容決策，程式重複是真正的設計債），以及 F-DOC-11（三處文件仍把 `engineer` 描述為活躍）。另記錄一項既有時序敏感測試（F-TEST-13）。
6. **哪些修改真正消除了問題？** T1 讓時間類 closure 判定只剩一份，並以測試釘住 closure 計數兩份實作的一致性；T2 消除文件中互相衝突的現行角色描述。
7. **哪些風險仍然存在？** 見 §9。
8. **如何避免重新陷入補丁式開發？** 新增流程條件前逐條回答 §7 的 8 問，並以 §2.2、§3.2、§3.3 為對照：先找既有事實來源與規則，再判斷是否真屬必要複雜度。修復一律附無模型確定性測試；若需改既有斷言，先查該斷言是否承載有記載的設計決策（T1 首版即因此停止並改版）。

## 9. 剩餘風險與誠實邊界

- 本審計覆蓋 §2.1 九條流程的主要判斷，不宣稱已證明不存在其他隱藏缺陷；未逐行審查 `control-service.ts` 全部 3,490 行，也未審查 `product/` 提示詞內容。
- F-STATE-1、F-LIFE-3、F-SUSP-12 仍存在：交付狀態仍靠多欄位組合表達；喚醒失敗時 Coordinator 不知隔離事實；兩種 Execution 解析在極端並存情況下可能分歧。
- F-RULE-9 的行為差異依 V6 相容決策保留；若未來要統一順序，須另行決定是否放棄 `eval-*` 設定與歷史基線的可比性。（V27 已統一順序，見 [V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3；在此之前的 run 若未設 `solverClosureAfterTurnMs`，closure 原因與 `closuresSinceReview` 不能與之後直接比較。F-SUSP-12 仍未處理。）
- F-TEST-13 的偶發失敗未定位根因；手動 lifecycle 腳本（F-TEST-7）不代表現行角色體系。
- 本階段所有驗證均為無模型或 mock provider；未做真實模型或真實題目驗證，也不以解題率作為本次治理的驗收指標。
