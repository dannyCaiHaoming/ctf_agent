# V27：解除過度規格鎖、拆分歷史基線與修正被卡的既有行為

**狀態（2026-12-24）：已實作並通過無模型確定性測試（83 檔／2,658 項、typecheck、build、post-fix-verify self-test）；真實模型行為與解題率收益尚未實測。**

## 0. 範圍、依據與 Non-Goals

- **依據：** [規格限制與遺留問題審計](../analysis/2026-12-24-spec-lock-and-deferred-audit.md) 的 L1–L15、U1–U15，以及 [V22](2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md)、[V25](2026-12-24-design-v25-direction-revisions-and-progress-cadence.md)、[V26](2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md)、[V20](2026-12-22-design-v20-context-compaction.md)、[V21](2026-12-22-design-v21-host-owned-run-lifecycle.md)、[V23](2026-12-23-design-v23-control-service-state-ownership.md)。
- **本輪 P0 做：**
  1. 改寫 V22 §3 形狀不變承諾為「行為與審計事件不變，純觀察欄位可演進」，並剝離 V25／V26 Non-Goals 中的永久凍結與派單檔案範圍。
  2. 保留既有歷史基線 profile 不變；刪除「所有出廠 profile 不得攜帶新欄位」與固定檔數鎖；新增 `config/release-profile.eval-current.example.json`，以既有欄位啟用已實作的 V14／V18／V19-4a／V20／V22 能力。
  3. 修正可直接確定的相容鎖與缺陷：統一 solver closure 觸發順序；壓縮呼叫不再計入回合呼叫／角色呼叫上限／收束寬限（保留全域預算與時間限制）；修正 `deadline` 到期競態；移除 `hasOutstandingWork(status)` 未用參數；修正 `http.batch` 逾時未送出項被計為實驗；修正 `parallel-static-analyst` 恆真斷言。
  4. 收斂測試鎖：工具描述移除精確位元組與固定起訖片語斷言，保留等價語義與既有總量上限；V26 `host_facts` 測試保留九格容量反例與獨立基準，但改為結構等價而非序列化字串相等。
- **本輪 P1（另案，不在本次改動）：**
  - 角色檔位元組上限留餘裕（L5）、工具描述總量上限調整（L6 剩餘部分）、`SKILL_REFERENCES_MAX_BYTES` 24 KiB 重評（L12／U11）。
  - `control-service.ts` facade 行數／欄位數上限調整（L13）、`docs-lint` 可讀性棘輪調整（L14）；本輪保留現行 lint 與基線不調高。
  - 旁路 Observer（U4）、首輪耗用過半預算事件與自動喚醒 coordinator（U3）、動態回呼路線 B 與 gateway 推理參數探針（U13）、大型工具輸出自動 artifact pointer 與自動 phase compaction（U12）。
  - 角色提示詞內容改寫與通用方法資產（U5、U6）；有效實驗／判別力完整投影與停損（U7 完整版）；全域預設停損與 `minDispatchRemainingMs` 校準（U2 程式碼預設）；V7 F-SUSP-12 與 V1 工作簿前提回寫／`answered` 過度概括（U15 剩餘項）。
- **不屬於永久禁令：** 上述 P1 項目只是本輪範圍外；V22／V25／V26 過去把派單範圍寫成永久 Non-Goals 的寫法由本規格改正。

## 1. 根源審查摘要

| 機制 | 引入／現況證據 | 當時理由與前提現況 | 根源類別 | 本輪處置 |
| --- | --- | --- | --- | --- |
| V22 §3 形狀不變承諾（L7） | V22 `df88427`；V25、V26 已兩次加版本註記 | 當時要保未配置 profile 行為不變；但 `version` 是內容摘要，新增純觀察欄位列已多次打破「形狀與 hash 不變」前提 | 前提過期 | 改寫為兩層契約，行為與封閉審計事件不變，觀察欄位可增 |
| V25／V26 Non-Goals 永久凍結（L4、L15） | 工作區 V25／V26 規格；先例 V16、V22 | 當時要限制單輪改動面與領域文字資產分流；動機細節未落盤，記 unknown。現已阻擋預設檢討與角色／配置改動 | 設計方向錯誤 | 保留架構邊界，派單檔案範圍與「本輪暫不動」移出永久 Non-Goals |
| 出廠 profile 全域缺席鎖（L1–L3、L10） | `release-profiles-and-budgets.test.ts` 550／628／733／869／979 行附近；`EVAL_PRIMARY_EXPECTED_BUDGET` 源自 `0dfc55d`，`114c193` 是 V17 測試整併 | 原意是保 `eval-primary` 等歷史對照；但被擴張為所有出廠範例不得啟用已實作能力 | 設計方向錯誤 | 保留一份不可變歷史基線快照；刪除全域缺席與固定檔數鎖；新增 `eval-current` |
| 角色檔／工具描述精確位元組鎖（L5、L6） | `contract-expectations.ts`；V16、V19 B2b／B3c | 上下文有界前提仍成立；零餘裕與精確位元組相等使合法契約修正困難 | 前提過期 | 本輪只移除工具描述精確位元組與固定起訖片語，保留語義與既有總量上限；角色上限與剩餘預算調整列 P1 |
| V7 F-RULE-9 closure 觸發差異（L9） | V6 `da16ca7`、V7 `dac263f`、V23 `df05908` | 當時要讓未設 `solverClosureAfterTurnMs` 的舊 profile 與歷史基線一致；此過渡期已過 | 前提過期 | 統一 `time_reserve` → `turn_wall_clock` → `turn_model_calls` → `context_pressure` 判定順序 |
| V26 `host_facts` 逐位元組基準鎖（L11） | V26 §2.2、`control-facts.test.ts` | 不擠壓既有保護列、不使既有省略劣化是正確不變量；逐位元組相等把合法演進變成跨版相容事件 | 設計方向錯誤 | 保留九格容量反例與獨立基準，改為結構等價與長度上限 |
| 審計白名單與 Python 驗證器整檔凍結（L8） | V25／V26 Non-Goals；V22 曾協調更新兩端 | 封閉白名單與去敏是安全底線；整檔凍結混淆安全底線與變更紀律，動機細節記 unknown | 設計方向錯誤 | 明定同一工作包同步更新 TS 投影、封閉白名單、Python 驗證器與正反測試的協調演進規則 |
| 壓縮呼叫計入回合／收束上限（U14） | V20 `35a511b` §6；V22 僅 checkpoint 改計 primary | 當時為最小改動未碰既有 `admit()`；自動壓縮後會誤推 closure、殺掉壓縮中會話或消耗 static-analyst 配額 | 設計方向錯誤 | 壓縮仍計全域 `maxModelCalls`／`maxObservableTokens` 與 `admitNo`，豁免回合呼叫數、角色呼叫上限與收束寬限次數；保留唯一 execution 與時間寬限檢查 |
| `deadline` 到期競態（U15） | `run-loop.ts` 計時器與牆鐘二次比對 | 計時器依單調時鐘可早約 1 ms 觸發，catch 重判牆鐘未到而走 `failed` | 實作錯誤 | 計時器回呼先記 `deadlineFired` 再中止；保留原停止原因優先序 |
| `hasOutstandingWork(status)` 未用參數（U15） | `control-service.ts`、`run-loop.ts` | 早期預留 `session.status` 判斷但實際採宿主 execution／資源權威；參數從未讀取 | 前提過期 | 移除參數並同步呼叫端與測試 |
| `http.batch` 逾時實驗計數（U15） | V21 `2010950` §8 已知限制；`solver-tools.ts`、`solver-lifecycle.ts` | 模型回傳未區分「送出後逾時」與「送出前被共享截止中止」；`onHop('started')` 已能證明已啟動 HTTP 嘗試 | 實作錯誤 | 以每項 started 事實計實驗；不改模型回傳、`outcome`、指紋或資源快照 |
| V23 facade 上限與 `docs-lint` 棘輪（L13、L14） | `repo-boundaries.test.ts`、`docs-lint.test.ts` | 沒有證據顯示本輪修正受其阻擋；改門檻屬放寬 lint 基線 | 證據不足 | 本輪不動；列 P1 治理檢討 |

替代方案比較補記：上述各項皆比較保留局部修正、改寫取代與直接移除。例如 F-RULE-9 保留分支會持續誤記 trigger；移除尚存保留價值；故採改寫。壓縮計數若只調大門檻無法解決寬限期殺死壓縮與 static-analyst 配額誤耗；直接移除於全域計數也不符成本事實；故拆開全域計費與執行回合限制。`deadline` 若只延後計時器仍受牆鐘微調影響，故採旗標。

## 2. 不可破壞的不變條件

- 身份、路徑、hash、引用、預算、資源終態、模型可靠性判定、closure／checkpoint 狀態與 `solved` 由宿主計算或綁定；模型自述不改成功狀態。
- 模型呼叫、會話、工具與多 Agent 走 OpenCode 公開 plugin／SDK／server 介面；不自建 provider 求解循環、不 fork。
- 不放寬角色權限、隔離、去敏、審計封閉白名單、獨立驗證與可信提交；未知外部結果不盲目重送。
- 不連目標、不跑真實模型、不寫單題名稱／解法／憑證；無模型測試不宣稱真實收益。
- 壓縮呼叫仍受全域模型呼叫數、觀察 token、模型逾時與用量記帳約束。

## 3. P0 設計

### 3.1 WP-1：規格契約與流程規則鬆綁

- **V22 §3 開頭承諾改寫**（行為不變、觀察可增）：
  - 未配置 V22 設定鍵時，不觸發 checkpoint `due`、不建立 `state.checkpoint`、不產生 `solver.checkpoint`／`solver.checkpoint.presented`／`model.heavy_reasoning` 審計、不影響 closure、工具准入或執行規則。
  - `state`、`host_facts`、`decisionFacts` 與摘要可新增無停損語義的純觀察欄位；衍生 `version` 摘要與位元組數隨內容更新，不視為破壞 V22 相容性。封閉審計事件與既有事件欄位契約仍須遵守協調演進規則。
- **V25／V26 Non-Goals 註記：** 於兩份規格 §0 補註：檔案白名單、「維持既有 opt-in 預設」、「不改停滯／closure／停止邏輯」屬該版工作範圍，不是後續設計案的永久禁令；已由 V27 改寫者以 V27 為準。V26 §2.2 的 `host_facts` 基準由逐位元組相等改為同輸入下既有欄位與既有 `omitted` 結構不劣化、總長不超過 1,024 B；V26 §2.1 不再要求未來新增 `cadence` 欄位時維持另一套凍結鍵集，但既有 `solver.checkpoint` 審計 detail 在本輪不新增鍵。
- **審計白名單協調演進規則：** 後續工作包若要擴充審計欄位，必須同一工作包同步：(a) `apps/launcher/src/progress/audit-projection.ts` 僅放行封閉詞彙或受界整數／短雜湊並去敏；(b) `tests/manual/post-fix-verify.py` 更新對應封閉集合且仍可讀舊 run；(c) 契約測試覆蓋正向投影與非法值／敏感字串被丟棄的負例；(d) 通過 Python `--self-test` 與全套測試。本輪不改任何既有審計事件或白名單。

### 3.2 WP-2：歷史基線與出廠可用性解耦（`eval-current`）

- 既有 `eval-baseline`、`eval-smoke`、`eval-standard`、`eval-long`、`eval-primary`、`eval-long-checkpoint` 全部不改。凍結期望 `EVAL_PRIMARY_EXPECTED_BUDGET`、`EVAL_LONG_CHECKPOINT_EXPECTED_BUDGET` 維持。
- 新增 `config/release-profile.eval-current.example.json`，內容如下（所有欄位已由 Codex 以 loader 與完整 schema 在記憶體核對）：

```json
{
  "profileId": "eval-current-local-docker",
  "opencode": { "configPath": "opencode.volcano-plan.example.json" },
  "challenges": "challenges.example.json",
  "reference": { "enabled": false },
  "budget": {
    "wallClockMs": 1800000,
    "maxSteps": 300,
    "maxToolJobs": 64,
    "maxObservableTokens": 3000000,
    "allowHttpBatch": true,
    "allowHttpBodyPacing": false,
    "allowCallbackRespond": true,
    "allowCallbackHttpStatic": true,
    "callbackMaxActivePerSession": 6,
    "solverStagnationThreshold": 4,
    "stagnationMode": "family_and_outcome",
    "solverClosureReserveMs": 300000,
    "solverClosureNoCandidateReserveMs": 120000,
    "solverClosureGraceCalls": 4,
    "solverClosureGraceMs": 180000,
    "solverCheckpointAfterModelCalls": 24,
    "solverCheckpointAfterTurnMs": 600000,
    "solverCheckpointOnCompactionWithoutWorkbook": true,
    "solverCheckpointGraceCalls": 6,
    "heavyReasoningStepMs": 120000,
    "heavyReasoningStepTokens": 6000,
    "solverCheckpointHeavyReasoningStreak": 2,
    "solverCheckpointHeavyReasoningTotalMs": 300000,
    "contextPressureWarnRatio": 0.8,
    "contextPressureMinMaxTokens": 2048,
    "contextClosureMinOutputTokens": 4096,
    "minDispatchRemainingMs": 120000,
    "allowAsyncJobs": true,
    "allowParallelStaticAnalysis": true,
    "staticAnalystMaxModelCalls": 12,
    "allowCriticSettledOutputRead": true,
    "allowIsolationSalvageSummary": true,
    "verificationJobReserve": 4,
    "solverTurnMaxJobs": 16,
    "maxRootContinuations": 3,
    "modelRequestTimeoutMs": 360000,
    "modelHeaderTimeoutMs": 90000,
    "modelStreamIdleTimeoutMs": 90000,
    "modelReasoningTimeoutMs": 240000,
    "maxProviderRetries": 3,
    "maxChildReliabilityStops": 6,
    "requireVerification": false
  },
  "learning": { "enabled": false, "maxObservableTokens": 40000, "wallClockMs": 120000 },
  "deployment": {
    "mode": "local-docker",
    "callback": {
      "policy": "allowed",
      "backend": "local-listener",
      "bindHost": "127.0.0.1",
      "advertiseHost": "127.0.0.1"
    }
  },
  "os": { "platform": "linux" }
}
```

- 版本註記（2026-12-27）：上方 JSON 是 V27 當時內容。2026-12-27 已把 `eval-current` 的 `solverCheckpointGraceCalls` 由 6 校準為 12（待真實 run 驗證）；現行值以 `config/release-profile.eval-current.example.json` 為準，歷史凍結基線不變。
- 版本註記（2026-12-28）：`eval-current` 另設 `solverCheckpointGraceMs: 240000` 與 `roleReasoningTimeoutMs: {"recovery-critic": 120000}`（待真實 run 驗證），語義見 [V22 規格](2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md) §3；歷史凍結基線不變。
- 選值理由：沿用 `eval-primary` 的 30 分／300 步／64 job／3M token；啟用 V14 六項能力、V18 `family_and_outcome`／`verificationJobReserve`／`solverTurnMaxJobs`／`maxRootContinuations`、V19-4a 警告、V20 飽和收束、V22 軟檢查點與推理逾時。`roleMaxOutputTokens` 刻意省略，避免未實測前壓縮思考模型輸出。`solverClosureAfterModelCalls`／`solverClosureAfterTurnMs` 省略，改用軟檢查點；`contextClosureMinOutputTokens=4096` 小於宣告輸出上限 8,000，相容 `model_output_limit_low` 既有警告。
- `config/README.md` 新增 `eval-current` 說明，明記它是當前建議範本而非執行授權；歷史基線保持凍結。
- 版本註記（V28）：批次產生器已可明選 `--eval-tier current` 使用這份範例，四個限制由範例推導。見 [V28 規格](2026-12-25-design-v28-deterministic-eval-and-snapshot-fixes.md) §2.2。
- 測試修改（`release-profiles-and-budgets.test.ts`、`eval-profile-expectations.ts`）：
  - 保留四個歷史 tier 比較、歷史 tier 無回合牆鐘設定、`eval-primary` 與 `eval-long-checkpoint` 手寫凍結期望、退役範例拒絕測試。
  - 刪除五處「所有出廠 profile／前 N 份與凍結期望不得含 V14／V18／V4A／V20／V22 欄位」與固定 10／11 檔數斷言；改為對凍結歷史群組（`eval-baseline`、`eval-smoke`、`eval-standard`、`eval-long`、`eval-primary`）斷言舊欄位不存在。
  - 新增通用檢查：有效具名出廠範例（排除 `release-profile.example.json` 與 `release-profile.m1-bailian-deepseek-v4-flash.example.json` 兩份退役樣例）皆通過 schema 與 `loadReleaseProfile()`，且包含 `eval-primary`、`eval-long-checkpoint`、`eval-current`。
  - 為 `eval-current` 新增正向測試：schema、loader、跨欄位關係、launch 透傳與模型輸出上限檢查；測試不得使用會與 `minDispatchRemainingMs: 120000` 衝突的 4,000 ms deadline，並提供有效模型輸出限制，保留低輸出上限警告。更新 `eval-profile-expectations.ts` 過時註釋。

### 3.3 WP-3：確定性相容鎖與既定缺陷修復

1. **F-RULE-9 統一 closure 判定順序：**
   - `SolverLifecycle.evaluateAdmissionTriggers()` 移除「有無 `solverClosureAfterTurnMs`」的雙分支。只要配置任一 closure 觸發鍵（`solverClosureReserveMs`、`solverClosureAfterTurnMs`、`solverClosureAfterModelCalls`），以同一 `now` 依序判定 `time_reserve` → `turn_wall_clock` → `turn_model_calls`，再判定 `context_pressure`（僅 primary）。未配置任何 closure 鍵且未配置飽和收束時，不建立 closure 狀態、不寫 `solver.closure`。
   - 沿用 `ControlService.admit()` 既有順序：先檢查已成立 closure 的寬限上限，再評估本次觸發；首次觸發呼叫仍准入且不扣寬限。`refreshSolverClosure()` 與准入共用時間判定，保留兩者既有 execution 解析差異（F-SUSP-12 另案）。
   - 更新 `solver-closure-and-stagnation.test.ts` 鎖舊行為的測試，補 reserve-only、reserve 與 context pressure 同時成立、缺 `dispatchedAt`、既有 closure 不改原因等案例。

2. **壓縮呼叫豁免回合／角色／寬限次數，保留全域預算與時間限制：**
   - `ControlService.admit()` 計算 `isCompaction = resolveRequestKind(body.requestKind) === 'compaction'`；仍執行全域 `maxModelCalls`／`maxObservableTokens` 與 token room 檢查、`this.admitted++`、通知消費、`admitNo`、`modelReliability.start()`、checkpoint 准入與用量記帳；`unknown` 仍按既有方式計入一般次數。
   - 壓縮時：`countModelCall(turn)` 不增加 `turn.modelCalls`；`evaluateAdmissionTriggers` 仍評估時間觸發，但跳過 `turn_model_calls` 與 `context_pressure`；`static-analyst` 仍檢查唯一 running execution，已達 `staticAnalystMaxModelCalls` 時允許壓縮且不增配額；`countClosureCall` 對壓縮不計數、不觸發 `solver.closure.cap` 的次數上限，但仍保留 `solverClosureGraceMs` 時間檢查（時間已過仍拒絕）；`solverClosureGraceCalls` 不消耗。
   - 更新 `config/release-profile.schema.json` 中 `solverClosureAfterModelCalls`、`staticAnalystMaxModelCalls` 等描述，明記壓縮呼叫排除；同步 V20 §6 與 V21 等相關規格註記。

3. **`deadline` 到期競態：** `run-loop.ts` 新增 `deadlineFired` 旗標，計時器回呼先設旗標再中止；`runStopReason()` 依序判 `control.stopReason` → 外部取消 → `deadlineFired || Date.now() >= deadlineAt` → 無。保留正常 deadline 退出碼 1 與清理失敗仍可能最終 failed 的既有行為；新增測試覆蓋計時器早觸發、外部取消優先、已鎖定 budget 與 deadline 同時可見、SDK 等待中斷、僅一筆 `run.end`。

4. **`hasOutstandingWork` 未用參數：** 簽名改為 `hasOutstandingWork(now = Date.now()): boolean`，同步 `run-loop.ts` 與所有直接呼叫測試；不再傳假狀態物件。

5. **`http.batch` 逾時實驗計數：**
   - `runSolverTool()` 的 `http.batch` 分支為每個 item 維護區域 `hopStarted[index]`，以每項包裝的 `onHop` 在 `started` 時設 true，同時完整保留原 `onHop`／`admitHop` 參數與副作用；重導向不重置既有 true。此陣列不放入 `Resource`、不進 `outcome`、指紋、審計或資源快照。
   - `settleResource()` 新增內部選填參數將已啟動事實傳給 `noteSettledExperiment()`；`noteSettledExperiment()` 對 `http.batch` 僅在 `result` 為 `completed` 或 `timeout` 且至少一項為 HTTP 狀態碼，或該項為 `timeout` 且其 `hopStarted` 為 true 時計為實驗。取消、`cleanup_unknown`、重複結算與全 hop 拒絕維持 0 次；`http.request` 行為不變（極端 DNS 階段逾時未達 started 的已知邊界明列）。
   - 補測：全 DNS 未 started 逾時 0 次、已 started 逾時 1 次、一成功一未 started 為 1 次、started 後連線拒絕且另一未 started 逾時為 0 次、取消與 cleanup_unknown 為 0 次、重複結算最多 1 次、`outcomeFingerprint` 與快照不變。

6. **恆真斷言：** `parallel-static-analyst.test.ts` 改為正向核對 `domain-solver` 確實記錄該 skill，再負向核對 `static-analyst` 的 `skill` 不污染同題 peer 載入紀錄（含投影）。

### 3.4 WP-4：測試行為等價整理（不改預算上限與 lint 基線）

- **工具描述**：移除 `recon.note === 935`、`challenge.assign === 608`、`http.request === 492`、`job.run === 452`、`artifact.read === 414`、`DESCRIBED_TOOLS === 11,151`、`domainSolverAllowed() === 6,785` 等精確相等斷言與起訖片語鎖；保留 33 工具矩陣、schema 鍵、29＋4 分類、`STRICT_TOOLS`、`http.batch` 欄位一致性、所有安全／權威／拒絕語義關鍵詞與反洩漏檢查。改用既有上限斷言（總量在 6,000–11,264 B、Solver ≤6,800 B、`http.batch` ≤294 B、`challenge.assign` ≤608 B、`job.run` ≤452 B、`artifact.read` ≤414 B），並把 B3c 十條逐字片語映射為獨立語義斷言：verifier 版本、`focus_ids` 1–12 且非 verifier、engineer 僅在已有 proposed candidate 且啟用時、停用角色拒絕、resume 需重新宣告、同題最多一個 pending／running domain-solver、prompt 非授權、opt-in static-analyst 唯讀且可並行、發布自身 candidate package。
- **`host_facts` 測試**：保留手寫 V18 基準與九格容量案例（三題放得下、差 1 B、略去兩題、只剩計數、退回基準、恰好 1,024 B、舊 omitted 各邊界）；把 `JSON.stringify(...) === JSON.stringify(...)` 改為結構 `toEqual`，仍驗證移除 direction／`omitted.direction` 後結構等於基準、充裕時輸出 direction、無 store／workbook 關閉省略且無 `omitted.direction`、不劣化與 `<=1,024 B`。
- **不改：** 角色檔位元組上限與 `product/` 文字、`docs-lint` 與 `repo-boundaries` 現行規則／基線、`SKILL_REFERENCES_MAX_BYTES`、工作簿 8K／12K、`host_facts` 1,024 B 等常數。

## 4. 舊規格與索引同步

- V22 §3 改寫為兩層契約並連到本規格；V25／V26 §0 補註派單範圍非永久禁令；V26 §2.2 改為結構不劣化；V26 §2.1 註記未來觀察欄位不受凍結鍵集限制。
- V6 §2.1.2 與 V7 §4.2／§9 註記 F-RULE-9 已統一；V20 §6 註記壓縮呼叫不計回合／角色／寬限次數；V21 §8 註記 `http.batch` 逾時未送出項計實驗之限制已修；V23 §9 註記 deadline 競態、未用參數與恆真斷言已修，facade 上限不變。
- `docs/superpowers/README.md` 新增本規格索引列；審計報告狀態更新為「部分併入 V27，P1 仍有效」。所有連結用倉庫相對路徑；不新增本機路徑、禁用詞或日期的標題。

## 5. 驗收與未驗證邊界

- 主控獨立驗收（2026-12-24）：`npm run typecheck`、`npm run build`、`npm test`（83 檔／2,658 項全過）、`python3 -B -I tests/manual/post-fix-verify.py --self-test`、`docs-lint` 與 `repo-boundaries` 全數通過；`git diff --check` 無錯誤；`product/` 與 lint 基線未改。
- 實作後執行 `npm run typecheck`、`npm run build`、`npm test`、`python3 -B -I tests/manual/post-fix-verify.py --self-test`；全套無模型測試通過且不調高任何 lint 基線。
- 新增／更新契約測試覆蓋：`eval-current` 正向與歷史基線隔離；F-RULE-9 統一順序；壓縮准入豁免與唯一 execution／時間寬限反例；deadline 計時器早觸發與取消優先；`hasOutstandingWork` 新簽名；`http.batch` started 矩陣與快照不外流；工具描述語義映射；`host_facts` 結構等價九格；恆真斷言正向對照。
- 本輪只證明無模型工程契約；`eval-current` 能力組合、預設行為修正與真實模型上的 token／收束／解題率影響均未驗證，需另行授權對象、環境、模型與預算後才能測試。

## 6. 審計意見處置

| 審計項 | 處置 |
| --- | --- |
| B1 放寬 lint／角色上限違反流程約束 | 已採納：`docs-lint`、`repo-boundaries`、角色與工具總量上限全部維持；L5、L12–L14 移 P1；WP-4 只做等價語義整理。 |
| B2 壓縮跳過整個准入函式 | 已採納：保留唯一 execution 檢查、時間觸發與 `solverClosureGraceMs`；只豁免 `turn.modelCalls`、`solverClosureGraceCalls` 次數、static-analyst 次數與 `turn_model_calls` 觸發；補反例測試。 |
| B3 `http.batch` 欄位外流 | 已採納：started 事實留在 `runSolverTool` 區域變數，經 `settleResource` 選填參數傳給 `noteSettledExperiment`，不進 `Resource`／`snapshot`／`outcome`／指紋。 |
| B4 已送出定義過強與邊界 | 已採納：明確口徑為「已啟動 HTTP 嘗試」，接受 Codex 矩陣；保留 `onHop`／`admitHop` 原副作用、重導向不去重、取消與 cleanup_unknown 為 0、重複結算最多 1。 |
| B5 `host_facts` 對照組改變事實 | 已採納：保留獨立手寫 V18 基準與九格，僅將序列化字串相等改為結構等價。 |
| B6 統一順序低估行為變化 | 已採納：保留統一順序，明定先查既有 closure 上限、首次觸發准入不扣寬限、reserve-only／多觸發同時／缺 `dispatchedAt`／既有 closure 不改原因等契約與測試。 |
| B7 工具描述刪除過多保障 | 已採納：保留現行總量與單工具上限、建立十條片語至語義斷言的逐項映射，更新重複引用。 |
| B8 Step 0 證據與替代方案 | 已採納：修正 commit／V22 協調史，未知處記 unknown，補三替代方案比較，L13／L14 移 P1。 |
| N1–N6 | 已全部納入 WP-2 測試方式、五處 profile 假設位置、壓縮計費與 checkpoint 保留、deadline 測試範圍、簽名更新位置、相對連結與索引時機。 |
