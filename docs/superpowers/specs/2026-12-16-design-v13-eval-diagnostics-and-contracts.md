# 評估診斷與契約校正設計 V13

**狀態（2026-12-16）：** V13-01～V13-05 已實作並通過無模型驗收（`typecheck`、`build`、`npm test`、`post-fix-verify.py --self-test`）；V13-06 歷史文件清單留待另案授權。本文件不授予真實模型、容器或新一輪評測權限。

## 1. 背景與範圍

本設計承接 2026-12-15／16 的四輪 Web 評測觀察與 Codex GPT 6.3 Astra High 的獨立設計審計，目標是先把**評測可信度、計時口徑、執行生命週期與工具契約**修到可機械核對，再討論任何能力擴張。設計草案先經主控整理為實作定稿，再由獨立 Codex 審計吸收 M1–M6，交 Claude Opus 5.5 High 實作，主控完成獨立驗收。

本輪全部為 B 級純工程變更：只動離線報告腳本、工具靜態描述、契約測試與設計文件；不改 runtime 行為、不改模型／provider／OpenCode 接入、不改預算或網路／隔離／讀取權限、不重跑歷史 run。

Non-Goals：
- 不擴張 HTTP、輪詢、callback、artifact 讀取、執行環境或資源上限。
- 不增加求解回合、排程器、隔離內容回灌或語義硬閘。
- 不改模型或 provider，不補單題解法或指紋，不將歷史 run 資料植入產品或共用測試 fixture。
- 不修改既有未提交的使用者工作區檔案與 lint 基線。

## 2. 設計項目

### V13-01 timing：模型佔用時間與觀察窗

`post-fix-verify.py check --diagnostics` 在既有報告之外附加 `diagnostics.timing`，預設關閉且不改變既有輸出。

- `serviceWindowMs` 取最後有效 `progress.jsonl` 的 `elapsedMs`；`launcherClosedMs` 獨立取 `state/run.json` timeline 的 `opencode_closed`（缺則 `null`）。
- 模型區間以 audit `model.call` ↔ `model.settled` 的同 run `admitNo` 配對並核對 session/role，半開區間 `[call.t, settled.t)`；含失敗、incomplete、timeout，拒絕准入不計。
- `sumDurationMs`、`completedCount/P50/P90Exclusive/Max`、`allMaxMs` 採 `settled.durationMs`；完成分位數只計 `outcome=completed`，P90 採 exclusive `(n+1)*p` 插值，排位越界為 `null`；`allMaxMs` 含全部 outcome。`unionMs` 取模型區間聯集；與 duration 差 >1ms 記問題碼。
- 工具區間由 progress `tool.settled` 的 `elapsedMs - durationMs` 還原並合併；`toolOnlyMs` 為工具聯集扣除模型聯集；`residualMs = 觀察窗 - unionMs - toolOnlyMs`。越界不靜默裁切。
- 以可核對終止狀態、`stop_marked`、後續停止序列與 `opencode_closed` 判斷觀察窗；正常 deadline／provider error 仍有完整觀察窗。`windowTruncated=true` 時 `coverageRatio=null` 且 quality 至少 `partial`；分母為 0 亦 `null`。

驗收覆蓋合成區間 `[0,80)`、`[40,100)` 與工具 `[90,110)`、觀察窗 120ms（sum 140、union 100、toolOnly 10、residual 10）、P50/P90 單樣本與零樣本、重複准入／跨 session 錯配／負時長／缺末端／雙時鐘辨識，以及 `completedMax == timeout` 僅在指定反例中判失敗。

### V13-02 lifecycle：執行歸屬與交付狀態

以 audit `task.execution.detail` 作 execution 主索引，透過 `(run,parent,callID)`、ref、childID、角色與執行區間交叉確認；新派發 `dispatch.register` 與 `dispatch.resume` 分開辨認，每次 execution 只計一次，既有 `dispatches` 維持原 register 口徑。

- 固定欄位按角色匯總：`dispatched, resumed, bound, notesAccepted, executionsWithNote, noNoteBeforeGlobalStop, closureEntered, capDenied, stopConfirmed, wakeSent, deliveryObserved, isolationCount`，另提供依派發 seq 排序的 per-execution 固定欄位陣列。
- `notesAccepted` 只計允許的獨立 `progress.note`；分別統計至首位 Critic note 與完整執行的呼叫數／時間；缺明確 `task.completion` 的同步任務不以末次 model.settled 冒充完成。
- `capDenied` 取 `solver.closure.cap`；`stopConfirmed` 取 `task.stop.result` 的 `executionRef` 且 `state=stopped`；`wakeSent` 只取對應 wake 的 `outcome=sent`；`deliveryObserved` 只取 `task.delivered`。
- failed 後隔離可藉唯一 session 執行範圍與 launcher 隔離紀錄的 `admitNo` 交叉確認；無法唯一關聯時保留隔離總數並標 `isolation_ref_missing`，細項為 `null`。`refs=0` 不視為已證明沒有發布物。

### V13-03 tools：拒絕歸因與讀權回歸

既有 `denialsByReason`（before+execute）與 `httpBatchDenied`（execute-only）以及原 `DENIAL_REASON_KEYS` 完全不變；`diagnostics.tools` 使用獨立的封閉原因映射與封閉工具鍵。

- 分固定工具類別記 `beforeDenied, executeDenied, executeDeniedAfterRegistration, distinctDeniedCalls, registered, settledOk, settledFailed, cleanupUnknown, unsettled`，以可驗證的 `(run,session,callID)` 去重；無法關聯者保留事件數。
- 結算判定採 progress `status`／封閉 `result`；`exited` 僅 `exitCode==0` 算成功；`cleanup_unknown` 與後續已確認結算（不同 seq）不當重複事件、也不算兩次註冊。
- artifact 拒絕的引用只能由已關聯 `tool.registered.safeArgs.ref` 內部取得；`priorExitedJobMatches` 只計同 run 較早已確認 exited job 的關聯；缺鍵、截斷、去敏或衝突不得猜測。輸出不含原始 ref、路徑或自由文字。
- 保留讀權邊界與回歸：跨 run、未 settled、`cleanup_unknown`、未知來源與未授權發布物仍拒絕；已發布合法讀取、Critic 二進位摘要、分頁、去敏與通用拒絕文字維持不變。

### V13-04 termination：終態與評測分母

`diagnostics.termination` 固定包含 `runStatus, stopReason, terminalRole, interruption, retryEvents, callsWithRetry, isolatedChildren, usageAvailability, lowerBound`，以及 exposure 分欄（valid／notExposed／unknown／interrupted）與權威結果類別。

- `terminalRole` 僅在能確證終止關聯時填寫：deadline 依 stop 前唯一符合 `deadline_exceeded/overall_deadline` 的在途呼叫；provider 路徑排除已隔離子失敗；正常完成若有可信 root 生命週期證據填 Coordinator，否則 `null`。不得一律取 `stop_marked` 或最後一筆 settled 的角色。
- `interruption` 為固定順序、去重的封閉陣列：`provider_path, global_deadline, child_timeout_observed, none, unknown`；`none` 不與其他值並存，子 timeout 不改寫 runStatus。
- `retryEvents` 計實際重試事件，`callsWithRetry` 計不同的已確認 `admitNo`；不以最大 attempt 推算。
- 保留全部 run 與原始權威結果，禁止以可靠度分類排除樣本、重新提交或恢復額度；沿用既有 `usage_summary` 語義（缺 usage 為 `unknown`、明示 `unavailable` 為 `unavailable`，不以 0 代替）。

### V13-05 工具描述、配置測試與治理契約

- `http.batch` 靜態描述改為正向列出批次 schema 實際支援欄位（`url, method, headers, body, body_base64, body_path, follow_redirects, use_cookies`）與批次共用 `timeout_ms`，移除「繼承全部 `http.request` fields/rules」與不可保證的送出語義；新長度 285 B ≤ 294 B、`http.request` 維持 492 B，總描述與角色預算不變。
- 新增 `tests/contract/eval-profile-expectations.ts` 以獨立、手寫、凍結字面值維護 `eval-primary` 期望（完整 budget 與各版本子集合），V8–V12 測試統一引用；不從被測 JSON 動態導出期望值，不改變各版本子集合斷言語義。V12 另補 `deadlineMs` 顯式覆寫與省略回退。
- `required_checks` 分測 plugin schema 與 host `validateProgressNote` 的邊界差異（160/161、3/4 條、純空白、首尾空白、代理對字元），不靜默截斷或改上限。
- 停止警告以凍結 `Date.now()` 補 `effectiveReserveMs + 180000` 與 `+179999` 毫秒邊界，以及只有 open 條目、沒有新工作角色條目時不出現時間後綴；保留既有 `skip_review_reason` 例外。

配置分表（回溯記錄；當批生效配置不進入共用 fixture）：

| 欄位 | 共用 `eval-primary` 範例 | V12 批次生效配置（外部批次） |
| --- | ---: | ---: |
| `wallClockMs` | 1,800,000 | 2,100,000 |
| `solverClosureAfterTurnMs` | 660,000 | 660,000 |
| `solverClosureGraceCalls` | 4 | 4 |
| `solverClosureGraceMs` | 180,000 | 180,000 |
| `solverClosureReserveMs` | 300,000 | 180,000 |
| `solverClosureNoCandidateReserveMs` | 120,000 | 60,000 |
| `allowHttpBodyPacing` | false | true |
| `allowHttpBatch` / callback 兩開關／活動上限 | true / true / true / 6 | 相同 |
| `solverStagnationThreshold` | 4 | 4 |
| `modelRequestTimeoutMs` / header / idle | 360,000 / 90,000 / 90,000 | 相同 |
| `maxProviderRetries` / `maxChildReliabilityStops` | 3 / 6 | 相同 |
| `maxSteps` / `maxToolJobs` / `maxObservableTokens` | 300 / 64 / 3,000,000 | 相同 |
| `requireVerification` / `solverClosureAfterModelCalls` | false / 省略 | 相同 |

共用範例維持 30 分鐘與預設關閉；V12 批次的 35 分鐘、3 分鐘／1 分鐘保留區與 pacing 開啟只記錄於外部批次 profile、run state 與本表，不寫入共用期望 fixture。

### V13 文件與後續（V13-06）

本文件與 `docs/superpowers/README.md` 索引已同步。既有 V9–V12 缺失設計文件不在本次補造，V13-06 的歷史規格整理、舊測試逐條映射與 `product/` 通用性審查列為後續另案；不得把既有具體角色條文直接搬入 Skill、fixture 或規格。

## 3. 驗證與邊界

- 無模型驗收：`npm run typecheck`、`npm run build`、`npm test`（含 `docs-lint`、`repo-boundaries`）、`python3 -B -I tests/manual/post-fix-verify.py --self-test` 全數通過；`git diff --check` 無錯誤；反洩露掃描 0 命中。
- 對 V12 三個歷史 run 以唯讀 `check --diagnostics` 驗證：模型呼叫聯集佔比 86.57%–93.42%，三筆分別為 provider 路徑中斷、Critic 撞全局死線、completed 帶子 timeout；所有原始結果與下界保留，不被新診斷改寫。
- 預設 `post-fix-verify.py check` 輸出不含 `diagnostics` 欄位，既有 JSON key/Markdown 表/exit code 不變。
- 限制：本設計只修正離線量測與工程契約，未證明任何模型行為、解出率或延遲收益；真實 run 與 A 級能力變更須另行取得使用者授權與獨立技術安全審計。
