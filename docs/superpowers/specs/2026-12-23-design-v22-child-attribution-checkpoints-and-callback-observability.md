# V22：子結果歸因修復、非停擺式檢查點交接與回呼觀測硬化

**狀態（2026-12-23）：設計定稿，已吸收三輪 Codex 審計並完成無模型實作驗收；真實模型行為與解題率收益未驗證。**

## 0. 範圍、依據與 Non-Goals

- **依據：** [重構後瓶頸復查](../analysis/2026-12-23-post-refactor-bottleneck-recheck.md)、[V18 設計](2026-12-19-design-v18-p0-p5-reliability-workflow-and-context-hardening.md)、[V20 設計](2026-12-22-design-v20-context-compaction.md)、[V21 設計](2026-12-22-design-v21-host-owned-run-lifecycle.md)、[G 最小版設計](2026-10-23-design-v1-g-solver-minimal.md)。
- **範圍：**
  1. **WP-1（V19-A3 漏判修復）：** 分離同 parent 與跨 `synthetic` 擴展鏈規則，修復非空 `length` 續寫誤判與工具步驟收尾時間競態，明確 `textChars`／`lengthSteps` 口徑並更新鎖定舊行為的契約測試。
  2. **WP-2（檢查點交接與重推理治理，opt-in）：** 新增子 execution 層二階段非停擺式檢查點交接、可歸因的單步重推理觀測與推理逾時保底，以及獨立長跑檢查點範例 profile；未配置時既有 profile、投影與審計形狀不變。
  3. **WP-3（回呼觀測模型 P0 修正＋路線 A 防盲試訊號）：** 維持 Tier-1 靜態能力邊界，修正 `bodyTruncated`／`closeReason`、`activeConnections`（TCP＋HTTP）、`exchanges` 時序中繼資料、`observedReturnPath`、HTTP `responseStatus`／`serveOutcome`、`observationState` 與 dropped 一致性、`callback.create` 參數錯誤短碼，並補上由本地後端結算事實驅動的靜態 TCP 逾時停滯提示。
- **架構不變條件：**
  - 身份、路徑、hash、引用、預算、配額與運行狀態一律由宿主計算或綁定；模型只做選擇、解釋與判斷，模型自述不改成功狀態。
  - 模型呼叫、會話、工具呼叫與多 Agent 全走 OpenCode 公開 plugin／SDK／server 介面；不自建 provider 求解循環或 JSON 動作協議。
  - `apps/launcher/src/{control,callback,reliability,progress,launch}/` 子模組不得反向匯入對應 facade；`control/types.ts` 保持純型別無 runtime 宣告。
  - 不調高 `docs-lint`、`repo-boundaries`、角色檔位元組上限（`domain-solver.md <= 4,500` B、`coordinator.md <= 4,000` B、`recovery-critic.md <= 3,500` B、四檔合計 `<= 15,000` B）或插件工具描述上限（總計 `<= 11,264` B、Domain Solver `<= 6,800` B）。
  - 產品資產不含單題名稱、端點、payload 或旗標。
- **明確不做（Non-Goals）：**
  - **回呼路線 B（動態協議／欄位回填／長度前綴宣告式回應／互動 socket）：** 不在本次範圍；不放寬 `job --network none`，不開放自訂 HTTP 標頭或 3xx 重導向，不保存額外回呼原文。
  - **未經探針驗證的 gateway 推理參數注入：** 不在 `product/opencode/opencode.json` 硬編碼 `reasoning_effort` 或 `thinking.budget_tokens`，亦不以調低 `roleMaxOutputTokens` 代替重推理控制。
  - **更動既有凍結基線 profile：** 不改動 `eval-primary` 與 `eval-baseline`／`eval-smoke`／`eval-standard`／`eval-long` 既有欄位。
  - **多模型路由、SFT／RL、真實靶機或真實模型執行。**

---

## 1. 設計歷史、前提變遷與替代方案評估

### 1.1 瓶頸 1（V19-A3 漏判）

- **引入點：** V18（`9b1f799`）在 `child-result.ts` 分類器內只允許較早的**空文字** `finish=length`；V19-A3（`51a8c03`）引入 `expandSegment` 支援跨 `synthetic` 歸因，直接沿用 V18 終態規則並加嚴格 `a.completed < next`。當時前提是同一 `parentID` 下 reasoning 耗盡產生空 `length`，以及引擎必先完成舊 assistant 的 `time.completed` 才建立下一個 `synthetic`。
- **前提變遷：** OpenCode 2.5.1 在正文輸出中途撞 `length` 後注入 `synthetic` 續寫，使「非空 `length` → `synthetic` → `stop`」成為合法單段執行；工具步驟收尾時，引擎可比 `assistant.time.completed` 提前數毫秒建立下一個 `synthetic`。V20 自動壓縮降低 `length` 頻率但未消除截斷與競態。
- **限制：** bridge 的 `triggerKind` 只證明原始訊息類型，沒有提供 synthetic 的產生原因。V22 的規則只證明「同一 execution segment、較早未完成的 `length`、後續 synthetic trigger 與有序終態」的結構關係，**不宣稱證明語義上的正文續寫身份**；不以正文內容或模型自述推測續寫。
- **替代方案：**
  - *不採用：直接放寬 `selectV18Terminal` 允許任意早期非空 `length`。* 這會讓同一個 `parentID` 下兩個非空 `length` 也被放行，破壞 V18 防雙報告原則。
  - *採用：* 直接路徑保持 V18 不變；只有跨 `synthetic` 的 expanded 路徑才依結構化條件放行，並維持所有既有 fail-closed 負例。

### 1.2 瓶頸 2（檢查點交接與重推理）

- **引入點：** 單向 `SolverClosure` 始於 M5（`164ad37`），後加呼叫次數、V6 牆鐘（`da16ca7`）與 V12 寬限硬停（`6582670`）。通用串流活動節流與 `lastActivityAt` 始於 V3（`22613da`），V10 與 V15 延續並修改；`session.reasoning.delta` 與一般 delta 共用活動時間。V20（`35a511b`）開啟自動壓縮、V21（`2010950`）引入根回合，但兩者皆不覆蓋長時間不交回的子 execution。
- **前提變遷：** 當時尚無 V20 自動壓縮與 V21 宿主回合，所有超限一律導向單向 closure；V3 把推理 delta 當作上游存活證明以防誤判斷線；V6 否決調低 `maxOutputTokens`，以免 reasoning 吃光 output 重演空正文。V20 後單一子會話可持續百步以上，但壓縮呼叫仍累加 `turn.modelCalls`；V21 根回合在子 execution 不交回時不會啟動（`hostRounds` 可維持 0）。
- **替代方案：**
  - *不採用：* 由宿主主動向執行中的子會話注入 `promptAsync` 檢查點，或無預警 abort 子會話。這會干擾原生工具循環、前綴快取與未落盤的工作簿事實。
  - *不採用：* 直接調低 `roleMaxOutputTokens`。reasoning 與 output 共用 `maxTokens`，調低只會重演空正文 `length`。
  - *採用：* opt-in 二階段子 execution 檢查點（透過既有 `context.prepare` 投影軟提醒，首次確認送達後才計寬限；超限才升級既有單向 closure），加上宿主層單步重推理觀測與獨立推理逾時保底；不假設 gateway 支援未驗證的推理參數。

### 1.3 瓶頸 3（回呼觀測模型與能力邊界）

- **引入點：** `d798792` 確立 Tier-1 靜態被動邊界，且首版已把 TCP timeout 傳成 `recordAndClose(true, 'timeout')`；`acdb745` 加入 `closeReason`／`responsesQueued` 與 HTTP 靜態回應但延續截斷混用；`914dc81` 加入 `tcp_framing`／`http_routes` 並延續所有參數錯共用 `CallbackRefused('argument')`；`51a8c03` 加入 `capabilitySnapshot`。
- **前提變遷：** 首版假設回呼多為「收一包即斷線」的單次驗證；實戰多步回呼常保持連線等待回應，進行中不可見會誘發重複輪詢與誤判 `return_path_unknown`；HTTP 同樣存在進行中不可見、404 成因混雜與 dropped 事件時 `observationState` 失真；靜態序列無法應對動態協議時缺少機械提示。
- **替代方案：**
  - *不採用：* TCP `data` 階段每收到一塊就 push 局部事件。這會破壞 `MAX_EVENTS_PER_CHANNEL=50` 與單連線單 `callbacks/<ch>/<id>.bin` 落盤模型。
  - *採用：* 維持連線結算時落盤單事件，同時回報 `activeConnections`、在結算事件內附有界 `exchanges` 時序中繼資料（零額外原文），並以本地後端一次性結算事實驅動路線 A 提示。
  - *維持 Tier-1：* `dynamicProtocol: false`、`dynamicHandler: false`，不擴大權限或配額；回呼資料永遠 `untrusted: true`，不替代可信裁判。

---

## 2. WP-1：V19-A3 子結果歸因修復

### 2.1 `expandSegment` 時間規則（`apps/launcher/src/child-result.ts`）

1. 抽出純函式 `isSettledToolStep(m)`：
   - `!m.hasError && m.tools.length > 0 && ['tool-calls', 'stop', 'length'].includes(m.finish ?? '')`。
   - `m.tools.every(t => ['completed', 'error'].includes(t.status ?? '') && t.providerExecuted === false && t.interrupted === false)`。
   - **區分三種錯誤語義：** assistant 本身有 error 拒絕；已結算工具 `status='error'` 允許（與既有 T06／T18 一致）；工具被中斷或 provider-executed 拒絕。不得用容忍值（如 8 ms）繞過結構檢查。
2. 每個 assistant 仍須滿足 `start <= a.created <= a.completed`（`start` 為所屬 trigger 的 `created`）。
3. 若該 trigger 後面有 `next` trigger：
   - 非工具步驟（或未通過 `isSettledToolStep`）維持嚴格 `a.completed < next`。
   - 已結算宿主可見工具步驟放寬為 `a.created < next`；若其後還有 `nextNext` trigger，另須 `a.completed < nextNext`（至多跨過緊鄰的一個 trigger 建立點）。
4. 跨 parent 全域排序維持不變：`ordered` 依 `created` 升序，要求相鄰 `prev.created < cur.created && prev.completed <= cur.created`。這同時保證工具步驟不與下一個 assistant 重疊，且不得等於下一 trigger 所屬 assistant 之後才完成。

### 2.2 終態選擇與續寫鏈

- 抽出共用核心 `selectTerminal(assistants, allowNonEmptyIntermediate)`，避免複製整套 V18 規則：
  - 候選終態仍為 `!m.tools.length && !m.hasError && finiteTime(m.completed) && (m.finish==='stop' || m.finish==='length')`。
  - 終態依 `created` 排序，須 `created <= completed` 且相鄰 `ordered[i-1].completed < ordered[i].created`；最終終態須屬於 `lastTriggerID`。
- **直接路徑（`classifyDirect`）** 呼叫 `allowNonEmptyIntermediate = false`，行為與現行 V18 完全相同：較早終態必須是空文字 `length`（空白字串以 `trim() === ''` 判定）。
- **擴展路徑（expanded）** 呼叫 `allowNonEmptyIntermediate = true`：
  - 較早終態必為 `finish==='length'`；較早 `stop` 一律拒絕。
  - 若非空正文（`m.text.trim() !== ''`），僅在同時符合下列條件時允許：
    1. `m.parentID !== lastTriggerID`（必屬較早 trigger）；
    2. 同一 `m.parentID` 下沒有其他非空且無工具的終態；
    3. 同一 `m.parentID` 下沒有比 `m` 更晚開始的 assistant（`m` 是該 trigger 被 `length` 截斷後的最後一步）；
    4. 排序鏈中緊接 `m.parentID` 的下一個 trigger **至少有一個** assistant（`parentID` 為該 trigger）；不得跨過空的 synthetic trigger（例如 T09 型連續 synthetic 只有最後一個產生 assistant 的情況，非空 `length` 一律拒絕）。
  - 其餘非終態訊息一律須通過 `isSettledToolStep` 且 `step.completed <= 最終 assistant.created`。

### 2.3 `textChars`／`lengthSteps` 口徑

- `finalize(result, assistant, intermediate: readonly ProjectedMessage[])`：
  - `textChars = assistant.text.length + sum(m.text.length for m in intermediate if m.text.trim() !== '')`。
  - **直接路徑與純空白相容：** 純空白中間 `length` 不增加 `textChars`（例如 `length("  ") → length("")` 仍為 0，`emptyChildResult: true`；`length("  ") → stop("OK")` 仍為 2）；非空 `length → synthetic → stop` 的 `textChars` 為兩段正文總長。
  - `lengthSteps`：`intermediate.length > 0` 時為 `intermediate.length + (assistant.finish==='length' ? 1 : 0)`；無中間步時省略。所有中間 `length`（含空白與非空）都計入；帶工具的 `finish=length` 不屬 terminal，不計入。
  - 更新 `ChildResult.lengthSteps` 型別註釋。
- `completeness` 維持 fail-closed：最終 `stop` 仍須 `assistant.text.trim() !== ''` 才判 `complete/stop`；最終續寫為空白 `stop` 判 `incomplete/missing_text`。
- `childTruncationFacts` 規則不變：`childLengthTruncations` 讀 `lengthSteps ?? (finish==='length' ? 1 : 0)`；`emptyChildResult` 依 `textChars === 0`。

### 2.4 WP-1 測試清單

- 更新 `tests/contract/host-mechanical-hardening.test.ts`：
  - T17 移除跨 `synthetic` 的 `'early non-empty length'` 失敗期待，拆成獨立正向與同 trigger 負向案例。
  - 正向：非空 `length`（較早 trigger）→ `synthetic` → `stop`（最後 trigger）：`complete/stop`、`textChars` 總長、`lengthSteps:1`、`childTruncationFacts` 含 `childLengthTruncations:1` 且不含 `emptyChildResult`。
  - 正向：多段 `length(a) → synthetic → length(b) → synthetic → stop(c)`：`textChars=a+b+c`、`lengthSteps=2`；`length(a) → synthetic → length(b)`：`incomplete/length`、`textChars=a+b`、`lengthSteps=2`。
  - 相容：純空白中間 `length` 的兩個舊案例（含 `emptyChildResult` 與舊 `textChars`）；帶工具 `finish=length` 不增加報告截斷計數。
  - 工具競態：已結算工具步驟 `created=11000, completed=13008` 跨 `synthetic` `created=13000` 但早於新 assistant `created=14000` → `complete/stop`；另測 `completed === nextAssistant.created` 邊界（允許）與 `completed > nextAssistant.created`（拒絕）。
  - 負向：同 trigger 兩個非空 `length`（直接與擴展路徑皆 `multiple_assistants`）；較早非空 `length` 後同 parent 有更晚 assistant；較早非空 `stop`；空 synthetic trigger 夾在非空 `length` 與最後 assistant 之間；工具 `created >= next.created`；跨兩個 trigger（`completed >= nextNext.created`）；未結算工具、`providerExecuted:true`、`interrupted:true`、assistant error；最終空白 `stop`。
  - 以 `normalizeV2Messages()` 建構跨 trigger 序列（不可只有手工投影）；保留 T05–T19 原有衝突、重複 ID、混合 metadata 與非 ordinary completion 防線。
  - 同步／背景通知端到端的 `decisionFacts` 一致性。

---

## 3. WP-2：Opt-in 檢查點交接與重推理治理

所有新設定鍵預設省略（關閉）。相容承諾分兩層（由 [V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.1 改寫，取代原先「未配置時 state／version hash 與摘要形狀不變」的說法）：

- **行為與審計事件不變：** 未配置本節設定鍵時，不觸發 checkpoint `due`、不建立 `state.checkpoint`、不產生 `solver.checkpoint`／`solver.checkpoint.presented`／`model.heavy_reasoning` 審計，也不影響 closure、工具准入或執行規則。
- **純觀察欄位可新增：** `state`、`host_facts`、`decisionFacts` 與摘要可新增沒有停損語義的觀察欄位；`version` 摘要與位元組數隨內容更新，不視為破壞相容。封閉審計事件與既有事件欄位要擴充時，依 V27 §3.1 的協調演進規則同步修改投影、白名單、Python 驗證器與正反測試。

> 版本註記（V25）：自 V25 起，唯一正確 running `domain-solver` execution 的 snapshot、`state`、version 及衍生 bytes／hash 會新增 always-on `cadence` 欄位（`experiments_since_workbook`、`compactions`、`calls_since_compaction`）；checkpoint 設定鍵、`state.checkpoint` 與審計事件契約不變。其餘角色與非 running 狀態的形狀不變。
>
> 版本註記（V26）：上述 `cadence` 再新增 `experiments_since_hypothesis` 與 `hypothesis_written`，共 5 欄。另有兩處在未配置本節設定鍵時也會改變形狀：`domain-solver` 交回的 `decisionFacts`（及其顯示行）新增 `experimentsSinceHypothesis` 與 `hypothesisWritten`；工作簿啟用時，Coordinator 與 Recovery Critic 的 `host_facts` 每題新增 `direction`，放不下時計入 `omitted.direction`。由此衍生的 version、bytes／hash 與 `context.presented` 摘要隨之改變。checkpoint 設定鍵、`state.checkpoint` 與審計事件契約不變。詳見 [V26 規格](2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md)。
>
> 版本註記（V26.2）：在未配置本節設定鍵時，另有一個選填的正向布林會改變形狀：僅當可確認本題首次 `domain-solver` 派發的剩餘牆鐘已過半、且無候選與 package 時，`cadence` 新增 `first_turn_half_elapsed_no_candidate: true`，交回的 `decisionFacts` 新增 `firstTurnHalfElapsedNoCandidate: true`，顯示行新增對應 token；其餘情形完全省略。由此衍生的 version、bytes／hash 隨之改變。checkpoint 設定鍵、`state.checkpoint` 與審計事件契約不變。詳見 [V26.2 規格](2026-12-24-design-v26-2-first-turn-half-elapsed-fact.md)。

> 版本註記（V26.4）：`eval-long-soft` 範例與 `--eval-tier long-soft` 屬明選評估組，不改本節設定鍵未配置時的語義。詳見 [V26.4 規格](2026-12-24-design-v26-4-long-soft-eval-tier.md)。

> 版本註記（2026-12-27）：只有 `post_compaction` 可由落盤解除：仍在執行且未進 closure 的 execution 成功寫入工作簿後，該檢查點清除並記 `solver.checkpoint.satisfied` 審計；其餘原因與單向 closure 不變。詳見 [檢查點落盤解除與壓縮摘要單次化及軟上限設計](2026-12-27-design-checkpoint-satisfaction-and-compaction-summary.md)。

> 版本註記（2026-12-28）：新增兩個可選 budget 鍵，省略即維持原行為。
> - `solverCheckpointGraceMs`（`10000..3600000`，觸發依賴同 `solverCheckpointGraceCalls`）：檢查點呈現後的牆鐘寬限，與呼叫寬限先到者生效；超限進入既有單向 closure（`trigger: checkpoint_grace_exhausted`，審計帶 `graceMs`／`graceElapsedMs`），`state.checkpoint` 另帶取整分鐘的 `grace_remaining_min`。`post_compaction` 的牆鐘只在 `model.call` 准入判定，工具入口與投影不判定，讓同批工具先完成工作簿寫入。
> - `roleReasoningTimeoutMs`（角色 → `10000..2147483647`，不得超過 `modelRequestTimeoutMs`）：按角色覆寫本節的 `modelReasoningTimeoutMs`，未列角色沿用它；判定、結算與子會話隔離不變。

### 3.1 新預算設定鍵與校驗

| 設定鍵（`budget`） | 型別與範圍 | 預設 | 語義與跨欄位規則 |
| --- | --- | --- | --- |
| `solverCheckpointAfterModelCalls` | safe int `2..200` | 關閉 | 單次 `domain-solver` execution 的 primary 模型呼叫（僅 `requestKind === 'primary'`，排除 compaction／unknown）達此值時觸發軟檢查點 `turn_model_calls`。 |
| `solverCheckpointAfterTurnMs` | safe int `10_000..3_600_000` | 關閉 | 距 execution `dispatchedAt` 牆鐘達此值時觸發 `turn_wall_clock`。 |
| `solverCheckpointOnCompactionWithoutWorkbook` | boolean | `false` | 為 `true` 且 `context.workbook` 啟用時：該 execution 有新的成功 compaction，且「尚未有工作簿寫入（`!hasWorkbookWrite`）或自上次工作簿寫入後已有 `>=1` 次有效實驗」時觸發 `post_compaction`。`context.workbook=false` 時此觸發條件不生效。 |
| `solverCheckpointGraceCalls` | safe int `1..20` | 關閉（僅軟提醒） | 檢查點首次確認送達後仍容許的額外 primary 呼叫數。僅在已配置任一觸發條件時允許：`afterModelCalls` 存在、`afterTurnMs` 存在、或 `onCompactionWithoutWorkbook === true`；單獨 `false` 不滿足。超限才升級既有單向 closure，`trigger: 'checkpoint_grace_exhausted'`。 |
| `heavyReasoningStepMs` | safe int `10_000..600_000` | 關閉 | 單次 primary 呼叫的 `reasoningDurationMs`（見 §3.3）達此值時視為重推理步。 |
| `heavyReasoningStepTokens` | safe int `1_000..131_072` | 關閉 | 單次 primary 呼叫實測 `reasoning` token（僅 `observedUsage.availability === 'reported'`）達此值時視為重推理步。 |
| `solverCheckpointHeavyReasoningStreak` | safe int `1..20` | 關閉 | 單次 execution 最近連續重推理 primary 步數達此值時觸發 `heavy_reasoning_streak`；需配置 `heavyReasoningStepMs` 或 `heavyReasoningStepTokens`。 |
| `solverCheckpointHeavyReasoningTotalMs` | safe int `30_000..3_600_000` | 關閉 | 單次 execution 所有已確認重推理 primary 步的 `durationMs` 合計達此值時觸發 `heavy_reasoning_total_ms`；需配置任一重推理門檻。 |
| `modelReasoningTimeoutMs` | safe int `10_000..2_147_483_647` | 關閉 | 單次請求自首次 reasoning 活動起，持續只收到 reasoning、尚未出現任何正文或工具輸出超過此時間，判 `model_stream_stalled`（`timeoutSource: 'reasoning_timeout'`）。若同時配置 `modelRequestTimeoutMs`，須 `modelReasoningTimeoutMs <= modelRequestTimeoutMs`。 |

**校驗與透傳：**
- `apps/cli/src/composition/releaseProfile.ts`：`HardeningBudget` 新增前 8 鍵；新增 `checkpointAndReasoningBudgetError` 檢查上下界與跨欄位依賴（含 `solverCheckpointGraceCalls` 需任一真觸發條件、重推理檢查點需門檻）；`modelReasoningTimeoutMs` 併入 `ReleaseProfile.budget` 與 `modelReliabilityBudgetError`（同時更新 `MODEL_TIMER_MAX_MS` 檢查、與 `modelRequestTimeoutMs` 的 `<=` 比較）；`allowedBudgetKeys` 全部加入。
- `apps/launcher/src/model-reliability.ts`：`ModelReliabilityBudget` 與 `effectiveModelReliability` 加入 `modelReasoningTimeoutMs`；`anyTimeout` 必須包含它，避免單獨設定時 `enabled` 為 false 而完全無效。
- `apps/launcher/src/launch.ts` 與 `launch/config.ts`：`modelReasoningTimeoutMs` 隨既有模型逾時欄位透傳；其餘 8 鍵加入 `HARDENING_BUDGET_KEYS`，由 `hardeningBudget` 透傳。`control/types.ts` 的 `RunBudget` 已繼承 `HardeningBudget`，不重複宣告。
- `apps/launcher/src/control-service.ts` 建構子呼叫同一 `checkpointAndReasoningBudgetError`（以及既有 `modelReliabilityBudgetError`）。
- `config/release-profile.schema.json`：新增 9 個 `budget.properties`；以 `allOf` 補相依條件（不可覆蓋既有 `staticAnalystMaxModelCalls` 的 `if/then`）：`solverCheckpointGraceCalls` 需 `anyOf` 三個觸發條件（其中 boolean 條件須 `const: true`）；重推理檢查點需 `heavyReasoningStepMs` 或 `heavyReasoningStepTokens`。JSON Schema 不比較數值大小；`modelReasoningTimeoutMs <= modelRequestTimeoutMs` 由 loader／constructor 比較並在描述註明。

### 3.2 檢查點狀態機與投影

**狀態所有權：** 所有狀態轉移、closure 刷新與審計都由 `ControlService` 的序列區方法執行；`contextState()` 只組裝不可變資料，不呼叫 `refreshSolverClosure()`、不建立狀態、不寫審計、不暴露內部 Map／Set。實作方式：`ControlService` 新增序列化的 `contextSnapshot(binding, now)`，在序列區內先刷新既有 timed closure、評估並提交 checkpoint `due`（首次觸發時寫一次審計），再回傳不可變的 execution／closure／checkpoint／workbook 快照；`contextState()` 僅讀取此快照。

- **資料（以 `execution.ref` 為鍵，新派或 `task_id` 續接的新 execution 自動重新開始）：**
  - `due?: { reason: SolverCheckpointReason; triggeredAt: number }`，首次觸發後固定第一個原因，不重複記錄。多個原因同時成立時採封閉優先序：`turn_wall_clock` → `turn_model_calls` → `post_compaction` → `heavy_reasoning_streak` → `heavy_reasoning_total_ms`。
  - `presented?: { admitNo: number; at: number; reason: SolverCheckpointReason }`。
  - `graceCallsUsed: number`。
  - `hasWorkbookWrite: boolean`、`experimentsSinceWorkbook: number`。
  - `lastEvaluatedCompactions: number`（每個新成功 compaction 只評估一次 `post_compaction`）。
  - `heavySteps: Map<number, StepFact>`（見 §3.3，依 `admitNo` 排序計算 streak／total）。
- **事實來源（不由事件順序直接累加）：**
  - `primaryCalls`：`modelReliability.snapshot()` 中該 `executionRef` 且 `requestKind === 'primary'` 的紀錄數。`requestKind === 'unknown'`、compaction 與無 `executionRef` 的紀錄不計入治理。
  - **成功 compaction 的保守歸因（區分統計去重與終態事件）：**
    - tracker 的 `onCompaction` 仍保留 V20「晚到 `ended` 不污染 primary」的行為；但公開的 `session.compaction.ended/failed` 事件沒有 compaction admission 身份，故：
      - 同一 session 只有 **一筆** compaction 紀錄時，最新且未結算的該筆可接受 `ended`／`failed`（含下一個 primary 之後晚到的 `ended`，只補 usage，不重算已完成 outcome；既有 V20 測試保留）。
      - 同一 session 已出現第二筆以上 compaction 紀錄時，任何 `ended`／`failed` 視為**模糊**：不結算任何 compaction、不把 usage 回填到另一筆；開著的 compaction 只由下一個 primary 准入觸發的 `superseded()` 推定成功（引擎只有在壓縮成功後才會發出下一個請求；這是 host 順序證據）或既有 session error／finalize 路徑處理。若沒有後續 primary，該 compaction 維持未確認，不得猜測成功。
    - 治理用的 `completedCompactions` 只計「該 `executionRef`、`requestKind==='compaction'`、outcome 為 `completed`，且有明確成功證據」：`superseded()` **由同 session 後續 `requestKind==='primary'` 准入**推定，或上述單一 compaction 的 `ended`。由 idle／`toolStarted()`／其他非 primary 路徑產生的 `completed` 不算治理成功證據；已有 failure／error 的 compaction 不被晚到 `ended` 翻案。`primaryCallsSinceCompaction` 為 `admitNo` 大於最後一筆符合此條件的 compaction 的 primary 數。失敗、模糊或未確認的 compaction 不重置此計數。
  - `experimentsSinceWorkbook` 只在 `noteSettledExperiment()` 對「同一 `resource.execution`」的有效實驗計數時遞增；`hasWorkbookWrite` 只在該 execution 的 `recordWorkbookEntry()` 成功寫入時設 true 並歸零 `experimentsSinceWorkbook`。其他角色、其他 execution、一般 note 與失敗寫入不得影響。
  - `post_compaction`：當 `completedCompactions > lastEvaluatedCompactions` 時更新 `lastEvaluatedCompactions`；若 `context.workbook` 啟用且（`!hasWorkbookWrite || experimentsSinceWorkbook >= 1`）則觸發。
- **何時評估與計數時點：** 在序列化的 `model.call` 准入、`tool.before`／`tool.execute` 檢查與 `contextSnapshot()` 中呼叫 `evaluateSolverCheckpoint`；牆鐘門檻可先在快照中預覽，但 `due` 的首次提交、原因固定與審計只在序列區發生。`contextState()` 本身不做任何狀態轉移。**計數順序：** 現行 `model.call` 先 `admit()` 再 `tracker.start()`；checkpoint 評估與 `presented`／grace 判定必須安排在同一序列區、能看到「本次 primary 已計入」及「本次 primary 啟動時 `superseded()` 已確認的前一筆 compaction」的狀態，不得因先讀舊 snapshot 而漏計當前呼叫或誤判 presented；同時不得重複計入本次呼叫。
- **送達三階段（防止 compaction 或其他 delivery 冒充 primary 提醒）：**
  1. `due`：達門檻，提交 `due` 並寫一次 `solver.checkpoint` 審計（含 `challengeId`、`execution`、`reason`、`primaryCalls`、`primaryCallsSinceCompaction`、`compactions`、`turnElapsedMs`、`experimentsSinceWorkbook`、`heavyReasoningSteps`、`heavyReasoningTotalMs`）。
  2. `prepared`：`context.prepare` 建好 payload 後，僅在 **payload 實際包含 `state.checkpoint`**（full 或 delta 都可能是載體）時，detail 才附 `checkpoint: { due: true, reason, executionRef }`；`executionRef` 由宿主綁定當前 running execution。未實際攜帶 checkpoint 的 delta（例如只變更其他 state 欄位）不得附上此標記。
  3. `presented`：只有成功准入的 `requestKind === 'primary'` 且本次 `contextDeliveries` 含 `checkpoint.due` detail、其 `executionRef` 與原因均匹配當前 running execution 的 `due` 時，才記錄 `solver.checkpoint.presented`（含 `admitNo`、`reason`）一次。**compaction 請求即使帶走同一 pending delivery 也不算 presented**；若 compaction 消耗了該 delivery，下一次 primary 的 V20 re-anchor full projection 必須重新攜帶尚未 presented 的 `state.checkpoint`，primary 准入時才計 presented。`presented` 的定義是「宿主確認投影已附於獲准入的 primary 請求」，不宣稱模型已成功閱讀內容。
  - **只有 `presented` 之後才開始計 grace**；一直沒有有效 primary 投影時不扣 grace，由既有硬限制（closure／時間／預算／請求逾時）保護。
- **寬限與升級順序（`admit()`）：**
  1. 已成立的 closure 維持原原因。
  2. 既有全域／本地硬限制（含 `admitClosureCall`）先行。
  3. 既有 closure trigger 依既定優先序（time_reserve → turn_wall_clock → turn_model_calls → context_pressure，保留現有相容分支）執行。
  4. 仍在 exploration 時評估 checkpoint `due`；若本次 primary 准入完成首次 `presented`，記錄 presented 且不計 grace。
  5. 已 presented 後每個 primary 准入：若 `graceCallsUsed >= solverCheckpointGraceCalls` 則進入 closure `trigger: 'checkpoint_grace_exhausted'`（本次呼叫已由既有流程准入，且不重複計入 closure grace），否則 `graceCallsUsed++`。
  6. Stage 1 不增加 `closuresSinceReview`；Stage 2 沿用既有非 `time_reserve` closure 規則，計入一次。
- **投影與 delta 清除：**
  - 未配置檢查點、未 due、或已進 closure 時，`contextState()` **完全省略 `checkpoint`**。
  - due 且未 closure 時輸出：`checkpoint: { due: true, reason, primary_calls, calls_since_compaction, compactions, experiments_since_workbook, ...(grace configured ? { grace_calls_remaining: max(0, grace - graceCallsUsed) } : {}), heavy_reasoning_steps, heavy_reasoning_total_ms }`。
  - 若上一版有 `checkpoint`、本版沒有（進 closure、execution 結束或新 execution），`investigation.ts` 強制 full projection（不得用只遍歷現有鍵的 delta 留下舊值）。
  - `decisionFacts()` 增加選填 `checkpointReason` 與 `heavyReasoningSteps`（僅非空／>0 時）；`display.ts` 以封閉枚舉與非負整數驗證並在決策事實行輸出，覆蓋同步、背景、合成通知三條路徑。
- **只配置 checkpoint 升級時：** 分開 `solverClosureTrackingConfigured()`（既有 closure 欄位 **或** `solverCheckpointGraceCalls !== undefined`）與 `solverClosureConfigured()`（state closure 顯示：既有 closure 欄位或 grace 已配置；純軟提醒不配置 grace 時維持原 closure 投影形狀）。`solverExecution()`／`checkSolverClosure()` 使用 tracking 判斷；checkpoint execution 查找使用 `turnExecution`／`runningExecutionOf`，不依賴 closure tracking，確保純軟提醒也能產生。加「只配置 checkpointAfterModelCalls + graceCalls」獨立契約測試。

### 3.3 單步重推理觀測與推理逾時

- **事件階段事實（plugin）：**
  - 保留既有 `streamActivity` 節流與 `stream_activity` RPC 契約不變；但為治理計時新增選填身份欄位：plugin 只在原始事件已確認屬於**當前 admission／attempt**（`late === false`、activeAdmission 存在、`messageID` 與 `activeAdmission.assistantMessageID` 相符或該 admission 尚無 assistant 且事件不是舊 seq）時，於 `stream_activity` 附 `admitNo`／`attempt`（及 `messageID`）；無法確認的晚到或舊事件仍可維持原 `stream_activity` 心跳，但**不得**套用當前 admission 身份。
  - 新增無正文、每呼叫每 attempt 最多兩筆的階段事件 `model.event` kind `stream_phase`：`{ kind:'stream_phase', phase:'reasoning'|'output', messageID?, admitNo, attempt }`。`admitNo` 使用 host `model.call` 回應的值；`attempt` 初始為 0，合法 retry 時使用該 attempt 序號（只有 `attempt` 大於上次已處理值才算新 attempt；重複 retry 事件不重置）。plugin 只對已確認屬於當前 admission／attempt 的原始 `session.reasoning.delta` 首次送 `reasoning`，首次 `session.text.delta`（`delta`）或 `session.tool.input.*`（`tool-call-delta`）送 `output`；不受 200 ms activity 節流覆蓋。於新 admission／step 開始、合法 retry、execution 結束、session delete 時清除該 session/message 的已送階段旗標，並取消／清除舊的 pending activity timer，避免舊 attempt 的 timer 在新 attempt 更新 activity。
  - **晚到事件保守處理：** 已判定 `late` 的 `session.retry.scheduled` 不再送出 retry status；非晚到的 retry status 保留 `messageID`，tracker 在 `messageID` 存在且與 active assistant 不符時忽略。已判定 `late` 的 `session.step.ended`／`session.step.failed` 不送出可歸屬於新 admission 的 terminal／`session_error` 事實；舊 A 的 reasoning delta 在 B 准入後抵達時，plugin 因 `late` 或 messageID 不符不附 B 身份，tracker 也拒絕未知 admitNo／舊 attempt／不符 messageID 的身份事件。
- **tracker 計時（`model-reliability.ts`）：**
  - `ModelEvent`／`parseModelEvent` 加入 `stream_phase`（驗證 `admitNo` 正整數、`attempt` 非負整數、`phase` 封閉枚舉）；`ModelCallRecord` 新增選填 `reasoningFirstAt`、`nonReasoningFirstAt`、`reasoningDurationMs`（僅觀測到時出現，`copy()` 手動逐欄複製且未觀測時省略）。
  - `stream_phase` 與帶身份的 `stream_activity` 只作用於 `active` 中 `admitNo` 與 `attempt` 均相符、且 `messageID`（若有）與已綁定 assistant 或當前 admission 一致的 record：`reasoning` 設 `reasoningFirstAt ??= now`，`output` 設 `nonReasoningFirstAt ??= now`；**不改動**既有 `lastActivityAt`／`firstActivityAt`／`timeoutHint`，未配置新功能時舊 watchdog 行為不變。舊 attempt、未知 admitNo、不符 messageID、已結算 record 的身份事件忽略。
  - 無身份的既有 `stream_activity` 維持舊 `lastActivityAt` 行為，但不設定 `reasoningFirstAt`／`nonReasoningFirstAt`；只有在配置 `modelReasoningTimeoutMs` 且事件帶匹配 `admitNo`／`attempt` 身份（plugin 已確認非晚到）時，`delta` 或 `tool-call-delta` activity 才可保守補記 `nonReasoningFirstAt ??= now`。因此同一 assistant ID 跨 retry 的舊 output activity 因 attempt 不符不會污染新 attempt；舊節流事件亦不污染。
  - 合法 retry（`advanced && !record.failure`，plugin 與 tracker 採同一 `attempt > lastAttempt` 定義）重置 `reasoningFirstAt`／`nonReasoningFirstAt`；重複 retry 不重置。`settle()` 時若 `reasoningFirstAt !== undefined`，計算 `reasoningDurationMs = max(0, (nonReasoningFirstAt ?? endedAt) - reasoningFirstAt)`。
  - `modelReasoningTimeoutMs` 加入 `checkDetailed()` 的 `crossings`：`reasoningFirstAt !== undefined && nonReasoningFirstAt === undefined && now - reasoningFirstAt >= limit` → `model_stream_stalled`，source `'reasoning_timeout'`。維持單次請求最早越界、跨請求固定 STOP_ORDER、同 reason 以 `admitNo` 排序；若同一 record 同一 `at` 多個 source，固定 source 優先序 `request_timeout` → `stream_idle_timeout` → `reasoning_timeout` → `provider_retry_limit`。`timingReason()` 對 abort／provider error 同樣檢查推理逾時（容許 `timingTolerance`）。`TimeoutSource`、audit-projection 白名單與 `MODEL_TIMEOUT_SOURCES` 加入 `'reasoning_timeout'`。
  - `modelReasoningTimeoutMs` 只影響已配置的 run；`ModelReliabilityConfig` 的 `modelReasoningTimeoutMs?: number` 為選填，未配置時 `effectiveModelReliability({})` 回傳形狀與舊版逐鍵相等（不補 null）；`anyTimeout` 必須包含它。`RunBudget` 需在模型逾時欄位旁明確加入此鍵。
- **未綁定 terminal／usage 的保守歸因（相容缺 `created` 的既有契約）：**
  - 現行多個正向契約（正常完成、provider auth error、未配置可靠性限制仍保留 provider error、合法 retry 後完成）在 terminal 事件未預先綁 assistant ID、且 plugin 未提供 `created` 時仍須成立；plugin 的 `step.ended`／`step.failed` 目前只傳 `completed`。
  - 規則：若 terminal／usage 事件可綁到唯一 active record（messageID 未被他筆使用、`parentID` 若存在需相容、`created` 若存在不得早於該 record `startedAt`），且同一 session **不存在**其他已結算但未綁 assistant 的較早呼叫，則保留既有回填行為。若同一 session 存在較早的已結算未綁呼叫，或事件無 `created`／`parentID` 而無法排除屬於該較早呼叫，則忽略該晚到事件並維持 `unavailable`；不得把前一個呼叫的晚到 terminal／usage 綁到後一個 active record。`observeMessages` 仍以唯一匹配規則回填；若全面收緊缺 `created` 行為，必須同步列出受影響正向測試與替代驗證，不可默默削弱既有覆蓋。
- **步驟事實與重推理分類（`ControlService`）：**
  - `ModelReliabilityHooks` 新增 `onRecordUpdated?: (record: ModelCallRecord) => void`，於每次 record settle 或 `observedUsage` 首次轉為 `reported`（含晚到 SDK 回填）時呼叫一次；tracker 維持純觀測。**序列化：** hook 只把不可變 record 複本推入 `ControlService` 的 pending 更新佇列，不在回呼內修改治理 Map、不寫審計、不等待序列區；`ControlService` 在每個序列化任務開始、准入前、`contextSnapshot`、`decisionFacts` 讀取前先同步消化 pending 更新（若已在序列區內直接消化，避免重入等待同一佇列）。
  - `ControlService` 依 `record.executionRef` 與 `requestKind === 'primary'` 維護 `heavySteps: Map<admitNo, StepFact>`：`{ settled, durationMs, reasoningDurationMs, reasoningTokens, heavy: boolean | undefined, eventRecorded }`。晚到事實只更新原 `executionRef`；已結束 execution 可更新統計，但不得改寫既有 checkpoint／closure／decisionFacts 交接結論，也不重新觸發治理。
  - 重推理判定（門檻可單獨或同時配置）：
    - token 門檻：`observedUsage.availability === 'reported' && reasoning >= heavyReasoningStepTokens` → 超標；未 reported 則 token 證據未知。
    - 時長門檻：`reasoningDurationMs >= heavyReasoningStepMs` → 超標；`reasoningFirstAt === undefined` 且已 settle 視為無推理活動（0）；有 reasoning 但 duration 未知則證據未知。
    - `heavy = true` 若任一已配置門檻超標；`heavy = false` 僅在已 settle 且所有已配置門檻的證據都已知且未超標；否則 `heavy = undefined`（未知）。
  - `heavyReasoningStreak`：評估 checkpoint 時，將該 execution 已准入且**非本次正在准入**的 primary 步依 `admitNo` 降序；本次正在准入且尚無證據的呼叫不納入本次 streak 計算（否則 token-only 門檻無法在准入時觸發）；其他已准入但尚未產生 StepFact 的較早呼叫視為 `undefined`（未知，會打斷可證明的連續）。從最新開始連續 `heavy === true` 的數量；遇到 `false` 或 `undefined` 即停止。
  - `heavyReasoningTotalMs`：所有 `heavy === true` 且 `durationMs` 有限的步的 `durationMs` 總和。
  - 首次確認 `heavy === true` 且 execution 仍在 running 時，每 `admitNo` 至多寫一筆 `model.heavy_reasoning` 審計（含 `admitNo`、`execution`、`role`、`trigger: 'tokens'|'duration'|'both'`、`durationMs`、`reasoningDurationMs`、`reasoningTokens`、`outputTokens`、`thresholdMs`、`thresholdTokens` 中合法欄位）；同一 `admitNo` 後續更新不重複記錄。既有 `model.settled` 形狀不變，`model.usage` 仍在結束時輸出。
- **請求層：** `v2-config.ts` 已支援 `agents.<role>.request.body`；本設計不注入未驗證參數。待另行授權的 gateway 探針確認支援後，才由外部 runtime config 啟用；不支援則記錄上游接口缺口，由宿主觀測、檢查點與 `modelReasoningTimeoutMs`／`modelRequestTimeoutMs` 承接。

### 3.4 長跑 Profile 與角色／描述同步

- **新增 `config/release-profile.eval-long-checkpoint.example.json`**（保留既有 10 份 profile 不變）：
  - 與 `eval-long` 相同的基礎：`wallClockMs: 2700000`、`maxSteps: 300`、`maxToolJobs: 48`、`maxObservableTokens: 3500000`，`opencode.configPath: "opencode.volcano-plan.example.json"`。
  - 檢查點：`solverCheckpointAfterModelCalls: 24`、`solverCheckpointAfterTurnMs: 600000`、`solverCheckpointOnCompactionWithoutWorkbook: true`、`solverCheckpointGraceCalls: 6`。
  - 重推理：`heavyReasoningStepMs: 120000`、`heavyReasoningStepTokens: 6000`、`solverCheckpointHeavyReasoningStreak: 2`、`solverCheckpointHeavyReasoningTotalMs: 300000`。
  - 時間保底：`solverStagnationThreshold: 4`、`solverClosureReserveMs: 240000`、`solverClosureNoCandidateReserveMs: 90000`、`solverClosureGraceCalls: 4`、`solverClosureGraceMs: 180000`、`contextClosureMinOutputTokens: 4096`、`modelRequestTimeoutMs: 480000`、`modelHeaderTimeoutMs: 90000`、`modelStreamIdleTimeoutMs: 120000`、`modelReasoningTimeoutMs: 240000`、`maxProviderRetries: 3`、`maxChildReliabilityStops: 6`。
  - **不使用** `solverClosureAfterModelCalls`（避免 24 步即單向 closure 繞過軟檢查點）。
  - **Runtime config 說明：** 範例引用 `opencode.volcano-plan.example.json`（context 128000、output 8000）；`heavyReasoningStepTokens: 6000` 在 8000 宣告上限內可達。實際批次若以 `--context-limit 262144 --output-limit 32000` 覆寫，仍可沿用同一 profile 的門檻。於 `config/README.md` 明寫 `eval-long`（歷史對照）與 `eval-long-checkpoint`（V22 軟檢查點＋請求逾時保底）差異。
- **既有測試更新：** `release-profiles-and-budgets.test.ts` 中 shipped profile 數量由 10 改為 11，新增 `eval-long-checkpoint` 的明確預期（含 `contextClosureMinOutputTokens: 4096`）；保留舊 10 份「不得含 V4A／V20 欄位」的斷言；新 profile 明確預期含 `contextClosureMinOutputTokens`，全部 11 份仍不得含 V4A 欄位，不以取消斷言處理。
- **角色與插件描述（獨立驗收步驟，提供位元組差異）：**
  - `product/opencode/agents/domain-solver.md`：以精簡替換納入 `state.checkpoint.due=true` 時收尾當前微步、寫工作簿後交回（不等 closure）；收到 `staticProtocolStallSignal` 時不再重建同類靜態 TCP 通道，改記 `harness_contract` 缺口或換路。嚴守 `<=4,500` B。
  - `product/opencode/agents/coordinator.md`：改寫既有將 `turn_model_calls`／`turn_wall_clock` 一律視為 closure 後 Critic 派遣條件的句子，明確區分 `state.checkpoint.due` 的正常軟交接與已升級 closure；嚴守 `<=4,000` B（目前僅餘 13 B）。
  - `apps/opencode-plugin/src/descriptions.ts`：`callback.poll` 描述更新 `observationState` 封閉集合（加入 `connection_in_progress`、`events_dropped`）與 `activeConnections`／`observedReturnPath`／`staticProtocolStallSignal` 摘要；以精簡替換維持 29 項總描述 `<=11,264` B、Domain Solver 描述 `<=6,800` B，保留 `UNTRUSTED`、`proof of solved` 鎖定語義。
- **新 profile 不破壞既有測試：** 明確更新 shipped profile 數量與欄位斷言，詳見 §6.2。

### 3.5 WP-2 測試清單

- **設定與 Schema：** 9 鍵合法邊界、非法值、跨欄位依賴（`grace` 無觸發條件被拒、單獨 `onCompactionWithoutWorkbook:false` 不滿足、重推理檢查點無門檻被拒、`modelReasoningTimeoutMs > modelRequestTimeoutMs` 被拒、單獨 `modelReasoningTimeoutMs` 有效）；四層入口（schema／loader／constructor／launch）一致；`eval-long-checkpoint` 載入通過，舊 10 份 profile 測試保留並更新數量。
- **治理矩陣（新增 `tests/contract/checkpoint-and-heavy-reasoning.test.ts`，並擴充 `solver-closure-and-stagnation.test.ts`）：**
  - 未配置時 state、version hash、audit、snapshot、summary 與舊形狀完全一致；純軟提醒（無 grace）不改變 closure 投影形狀。
  - 只配置 `solverCheckpointAfterModelCalls` + `solverCheckpointGraceCalls`（無舊 closure trigger）時，升級後探索工具被拒、state closure 顯示、審計一致。
  - 各觸發：`turn_model_calls`（compaction 與 unknown 不計入 primary）、`turn_wall_clock`、`post_compaction`（未寫工作簿觸發；剛寫工作簿且無新實驗不觸發；其他角色／舊 execution 實驗不計；`context.workbook=false` 不觸發）、`heavy_reasoning_streak`、`heavy_reasoning_total_ms`。
  - 三階段：`due` 但不 `prepared` 不扣 grace；`prepared` 但未 `presented` 不扣 grace；`presented` 當次不扣；`grace=1` 精確邊界；未送達提醒時工具失敗／重試／連續模型請求不誤升級；既有 hard limits 仍生效。
  - **送達邊界：** `prepared → compaction（帶走 delivery）→ primary re-anchor full projection → presented → grace`；compaction 的 `model.call` 不得計 presented；只含其他 state 欄位的 delta 不得計 presented；舊 execution 的 delivery 重播不得匹配新 execution；compaction 被拒後重試仍保留未 presented 狀態。
  - **准入計數與 presented 順序：** `admit()` 後才 `tracker.start()` 的現行順序下，checkpoint 評估能計入本次 primary 與本次 primary 觸發的 supersede compaction，且不重複計入當前呼叫；presented 當次不扣 grace。
  - **純讀取與序列化：** `contextState()` 不建立狀態／不寫審計；`context.prepare` 的牆鐘 closure 觸發經由 `contextSnapshot` 序列區完成，既有牆鐘測試仍成立；多個 checkpoint 原因同時成立時固定優先序且首次 due 原因不再改變；`contextState` 與 admission 對 due 原因一致。
  - 與 stagnation、time reserve、turn wall clock、context pressure 同時命中時依 §3.2 優先序，既有 closure 原因不被覆蓋；Stage 2 計入 `closuresSinceReview` 一次。
  - `task_id` 續接新 execution 重置狀態；上一 execution 的舊 delta 不殘留（進 closure／換 execution 時強制 full projection 清除 checkpoint）。
  - `decisionFacts` 與 `display.ts` 在同步、背景、合成通知三條路徑一致且只輸出封閉枚舉／整數。
- **模型事件矩陣（擴充 `model-reliability-tracker.test.ts`、`model-reliability-isolation.test.ts`）：**
  - `step.started → tool.before → step.ended` 與 `step.started → step.ended → tool.before` 兩種順序；未綁 assistant ID 即結算；A 的 usage 晚於 B 結算（不得污染 B 的 streak）；無法唯一歸因的晚到 terminal／usage 保持 `unavailable`；同一 admission duration 與 tokens 先後命中（只記一次事件）；usage `unavailable`、reported zero、重複 SDK 回填；execution 結束後晚到回填不觸發治理或改寫交接結論。
  - 第一次 reasoning 與第一次正文／工具活動落在同一 200 ms 節流視窗時仍各自送達 `stream_phase`；既有 `stream_activity` 節流測試與未配置時 watchdog 行為保持不變；`stream_phase` 與身份 `stream_activity` 帶 `admitNo`／`attempt`，舊 attempt、未知 admitNo、重複 retry 不重置，合法 retry 重置並清除舊 pending timer；身份 output activity 可保守補 output 證據，無身份／舊 attempt 不補；session 清理。
  - **晚到事件隔離：** A→B 准入後晚到 A 的 reasoning delta／output 不附 B 身份且 tracker 忽略；已排入 RPC queue 的舊 attempt 事件不影響新 attempt；晚到 `session.retry.scheduled` 不送 retry status；晚到 `session.step.failed` 不送新 `session_error`；同一 assistant ID 跨 retry 的舊 output 不補記新 attempt。
  - **缺 `created` 相容：** 未預綁 assistant ID、terminal 無 `created` 的既有正向契約（正常完成、provider auth error、未配置限制仍統計 provider error、合法 retry 後完成）保留；存在較早已結算未綁呼叫的歧義情境則忽略晚到事件並維持 `unavailable`。
  - `onRecordUpdated` 只排入不可變更新，治理狀態在序列區消化；不在 hook 內修改 Map／寫審計；不重入等待同一佇列。
  - 只有 `modelReasoningTimeoutMs` 的設定有效且 `effectiveModelReliability({})` 形狀不變；request、idle、reasoning 同時越界與跨 session 優先序；`timingReason()` abort／provider error；根會話停止、子會話隔離、隔離配額耗盡。
  - **Compaction 終態矩陣：** C1／C2 交錯時晚到 C1 `ended` 不結算 C2；多 compaction session 的模糊 `ended`／`failed` 不猜測成功且不回填錯誤紀錄；舊 execution 晚到事件隔離；重複 `ended` 不重複；`failed` 後晚到 `ended` 不翻案；單一 compaction 的晚到 `ended` 補 usage 保留 V20 行為；下一個 primary 推定成功可用於 checkpoint 計數。
- **Audit／progress 白名單：** `solver.checkpoint`（欄位見 §3.2）、`solver.checkpoint.presented`（`admitNo`、`reason`）、`model.heavy_reasoning`（封閉 `trigger` 與非負整數）、`callback.static_stall_signal`（`challengeId`、`stalledChannels`）逐一指定 eventKind、欄位與 summary；`solver.closure` 與 `solver.closure.cap` 使用分開的封閉原因集合，加入 `checkpoint_grace_exhausted` 與 `checkpointReason`／`primaryCalls`／`graceCalls`；`timeoutSource` 加入 `reasoning_timeout`；未知原因／數值回退為 `other` 或省略，不回顯原始字串；`post-fix-verify.py` 更新 closure 白名單並補 self-test 案例；未配置時既有報告形狀不變。

---

## 4. WP-3：回呼觀測模型 P0 修正與路線 A 提示

全程維持 Tier-1 靜態被動邊界（`dynamicProtocol:false`、`dynamicHandler:false`），不擴大權限、不增加原文保存、不調高配額。本地專屬欄位皆為選填；遠端 OAST 後端缺少時省略，不填 0 或猜測。

### 4.1 分離 `bodyTruncated`、`closeReason` 與 `totalBytesReceived`

- `CallbackCloseReason = 'peer_end' | 'timeout' | 'error' | 'size_limit' | 'aborted' | 'unknown'`（統一 TCP／HTTP）。
- **TCP：** `timeout` 傳 `truncated=false`；`peer_end` 為 false；`size_limit` 為 true；`error` 為 true（傳輸中斷，body 可能不完整）；`unknown` 為 false；最終 `bodyTruncated = truncated || total > MAX_EVENT_BYTES`。新增 `totalBytesReceived`（實際收到的總位元組數，可大於保存的 64 KiB）。
- **HTTP：** 以 `bodyComplete` 布林值區分是否收到完整 `end`；`bodyTruncated = total > MAX_EVENT_BYTES || !bodyComplete`；正常 `end` 為 `peer_end`；aborted 為 `aborted`；error 為 `error`；timeout 為 `timeout`；超量為 `size_limit`；socket close 未完成為 `unknown`。`totalBytesReceived` 同 TCP。
- **語義：** `closeReason` 是本地結算原因；`bodyTruncated` 只描述保存／完整性，不再把 TCP 閒置逾時當成截斷。既有測試 `callback-respond.test.ts:102` 更新為 `timeout` 時 `bodyTruncated:false` 與正確 `totalBytesReceived`。

### 4.2 `activeConnections`、HTTP 事件欄位與 `observationState`

- **active 定義：** 尚未結算的觀測單元。
  - TCP：每條已接受連線在 `recordAndClose` **pushEvent 之前**遞減 `activeTcpConnections`，確保第一次 poll 取得已結算事件時 `activeConnections` 已反映實際在途數；連線建立時遞增；`markClosed`／socket close 需保證只釋放一次。`recordAndClose` 先釋放 active、凍結事件、再 pushEvent。
  - HTTP：只計「已匹配到開啟通道、正在讀取 body 的 request」；從匹配成功遞增，至單次 `finalize`（end／aborted／error／size_limit／socket timeout／`res.close` 清理，以單次旗標保證只扣一次）遞減；未解析到 channel 的連線不歸因。socket timeout 觸發時先以 `timeout` 呼叫 `finalize`（peerGone，不選靜態回應、不消耗 `staticServes`）再 destroy；若通道已關閉，見下方 `channel_closed` 一次性計數。
  - `pollChannel()` 回傳選填 `activeConnections`（本地 listener 為 `activeTcpConnections + httpActiveRequests`；遠端省略）。長輪詢仍只由已結算事件、drop、關閉或逾時喚醒；連線開始不喚醒等待中的 poll（保留既有事件語義）。
- **HTTP 事件欄位與凍結順序：**
  - `responseStatus?: 200 | 404`：只在宿主 `writeHead` 成功提交該狀態碼時記錄；不代表對端已收到。
  - `serveOutcome`（事件）封閉集合：`'default_empty_200' | 'static_response' | 'static_route_hit' | 'static_route_miss' | 'static_serves_exhausted' | 'peer_aborted'`。在 `finalize` 中同步決定 body 完整性、peer 狀態、live 通道、靜態回應選擇與 outcome，再嘗試提交回應，最後才 push 已凍結事件（不再先 push 才選回應）。
  - **固定結果表：**

    | 情形 | `responseStatus` | `serveOutcome` | 備註 |
    | --- | ---: | --- | --- |
    | 普通空回應 | 200 | `default_empty_200` | 無靜態設定 |
    | 靜態回應本身設定 404 | 404 | `static_response` | `writeHead` 成功才計 `staticServes` |
    | 路由命中且設定 404 | 404 | `static_route_hit` | 同上 |
    | 路由未命中 | 404 | `static_route_miss` | 不消耗 `staticServes` |
    | 靜態服務次數用盡 | 404 | `static_serves_exhausted` | 第 51 次起；事件可能因事件上限被丟棄，channel 統計仍計數 |
    | 對端提前中止／`writeHead` 失敗 | 省略 | `peer_aborted` | 不計 `staticServes`，不推論對端收到 |
    | 通道關閉前已匹配的在途請求 | 依既有空 404 行為 | channel 統計 `channel_closed` | 見下方一次性結算 |

  - `staticServes` 只在選定靜態回應且 `writeHead` 成功後遞增；`writeHead` 同步拋錯或 peerGone 時 outcome 為 `peer_aborted`、不消耗配額，保留第 51 次服務與並行配額測試。
  - **不可達原因移到 channel 級統計：** `channel_closed` 與 `static_serves_exhausted` 不承諾成為可讀事件；由 `CallbackChannelStat.httpServeOutcomes` 有界計數（封閉集合 `default_empty_200 | static_response | static_route_hit | static_route_miss | static_serves_exhausted | peer_aborted | channel_closed`）累計，涵蓋事件被丟棄或通道已關閉的情況。未知 token 的 404 不歸屬任何通道、不計入。
  - **關閉時一次性結算：**
    - 每個已匹配的 HTTP request 在 manager/backend 有一個在途 entry；`markClosed()` 對尚未登記 outcome 的在途 entry 一次性記 `channel_closed` 並標記 `outcomeCounted=true`，之後該 request 仍可讀完 body 並依既有行為回空 404；後續 `end/error/aborted/res.close/timeout` 不得重複計數、不得 push 已關閉通道的新事件。`closeChannel()` 在 `markClosed()` 之後才取得並回傳 stats，確保剛關閉時已含 `channel_closed`。
    - `closeAll()` 先對所有 channel 執行 `markClosed()`（含一次性 `channel_closed` 登記）再取最終 stats，之後才 destroy sockets／關 listener，維持既有有界等待；被強制 destroy 的請求不再重複計數。既有「close 後送完 body 仍回 404」測試不需等待 request 自然完成。
- **`observationState` 與 dropped：**
  - 新增具名型別 `CallbackObservationState = 'event_observed' | 'connection_in_progress' | 'events_dropped' | 'return_path_unknown' | 'no_events_yet'`。
  - `pollChannel()` 本地回傳選填 `unreadEvents?: number`（目前 cursor 後尚存事件數，供判斷）；遠端省略。
  - `poll()` 依序判定（先命中者勝）：
    1. 本次 `events.length > 0` → `event_observed`；
    2. `(activeConnections ?? 0) > 0` → `connection_in_progress`；
    3. `droppedEvents > 0 && (unreadEvents ?? 0) === 0` → `events_dropped`（`droppedEvents` 為歷史累計；遠端無 unreadEvents 時以 `events.length === 0` 保守判斷）；
    4. `observedReturnPath === 'unobserved' && returnPath === 'unknown'` → `return_path_unknown`；
    5. 其餘 → `no_events_yet`。
  - 舊 `totalEvents > 0` 不再單獨造成空 `events` 時回 `event_observed`；歷史事件已讀完且無新活動時依上述規則回 `no_events_yet` 或 `return_path_unknown`。

### 4.3 有界 TCP `exchanges` 時序中繼資料

- `MAX_TCP_EXCHANGES = 16`（入站與出站**合計**上限，包含 `sendFirstOnConnect` 的首筆寫出）；超過則標 `exchangesTruncated: true`，不再新增。
- 型別：
  - 入站：`{ dir:'in'; offsetMs:number; bytes:number; receivedOffset:number }`；`receivedOffset` 是 host 在結算前觀測到的原始入站位元組偏移（遮蔽可能改變落盤長度，故不宣稱是檔案 offset）；`offsetMs` 以相對單調時鐘（如 `performance.now()`）計，不使用 `Date.now()`。
  - 出站：`{ dir:'out'; offsetMs:number; segmentIndex:number; bytes:number; writeState:'queued'|'flushed'|'failed'|'unknown' }`。`queueReply()` 先嘗試 `socket.write`，成功呼叫後才遞增 `responsesQueued`／`replyIndex` 並建立 `queued` entry；同步拋錯或 socket 已 destroy 記 `failed` 且不計入 `responsesQueued`。`socket.write` callback 成功改 `flushed`、失敗改 `failed`；結算時仍未回呼則凍結為 `queued`（無法判定時 `unknown`）。`responsesQueued` 與 `writeState` 分開。
- 事件結算時逐筆複製 exchange 並凍結陣列及元素；同一事件重複 poll 或晚到 write callback 不得改變已保存事件內容。`data` chunk 是 Node.js 交付邊界，不宣稱網路封包邊界；不含任何位元組內容。16 筆上限只限制 exchanges 陣列，不影響既有回應發送流程或 framing／超量順序。
- `totalBytesReceived` 定義為 host 在結算前實際觀測到的位元組數（可大於保存的 64 KiB）。
- `RawCallbackEvent`／`CallbackEventView` 選填 `totalBytesReceived`、`exchanges`、`exchangesTruncated`、`responseStatus`、`serveOutcome`、`closeReason`（HTTP 與 TCP 皆可有 `closeReason`；`responsesQueued` 仍只屬 TCP）。

### 4.4 分離靜態 `returnPath` 與動態 `observedReturnPath`

- 保留 `availability()` 與 `progress.read.callback` 既有鍵集合不變；靜態 `returnPath` 不改語義。`compactChannels()` 維持既有精簡鍵集合不新增欄位（Solver 透過 `callback.create`／`callback.poll` 直接取得 `observedReturnPath` 與 `staticProtocolStallSignal`；Coordinator／Critic 透過完整 `progress.read.channels` 與 `CallbackSnapshot` 檢視）。
- **即時同步契約（本地後端）：** `CallbackBackend` 新增選填 `channelObservations?(): Record<string, CallbackChannelObservation>`（`CallbackChannelObservation = { hadConnection:boolean; totalEvents:number; staticTcpStallObserved?:boolean; httpServeOutcomes?: Partial<Record<CallbackServeOutcome, number>>; revision:number }`）。本地後端在 TCP 接受連線、HTTP request 匹配成功、事件 push、stall 旗標變更或 httpServeOutcomes 變更時遞增 channel `revision`，並保存最新快照；遠端後端省略此方法。`CallbackManager` 在每次 `create`、`poll`、`close` 回傳前，先向本地後端拉取所有同 challenge／全部 channel 的最新 observation，並只在 `revision >= record.lastRevision` 時套用（防止舊 poll 結果覆寫較新的清除）；遠端後端退回 poll／close 回報的最終一致性，並在回傳中如實反映，不猜測未提供的 active 狀態。
- `observedReturnByChallenge: Map<challengeId, Set<'http'|'tcp'>>`：
  - 當任一通道的本地 observation 或 poll／close／closeAll stats 顯示 `hadConnection === true`、`totalEvents > 0`、`events.length > 0` 或 `activeConnections > 0` 時，立即記錄該通道 protocol（涵蓋從未 poll 的通道與同題新建立的通道）。
  - `CallbackChannelStat` 新增選填 `hadConnection?: boolean`、`httpServeOutcomes?`、`staticTcpStallObserved?`；本地後端在 TCP 接受連線或 HTTP request 匹配成功時設 `hadConnection=true`（遠端省略）。
- 輸出：
  - `callback.create`、`callback.poll` 新增 `observedReturnPath: 'observed' | 'unobserved'`（保留原靜態 `returnPath`）。
  - `ChallengeChannelSnapshot.callback`（`channelCapabilities` 實際接線）在 available 時新增 `observedReturnPath`。
  - `CallbackSnapshot` 新增 `observedReturnByChallenge: Record<string, { status:'observed'; protocols:Array<'http'|'tcp'> }>`（僅含已觀測題目）。
  - 既有鎖定測試（初始 `return_path_unknown`）保留；新測試驗證同題未 poll 通道 A 收到連線後立即建立的通道 B 已顯示 `observed`、其他題仍 `unobserved`、並行／亂序更新不覆蓋新 revision、`closeSession`／`closeAll` 合併未 poll 通道。

### 4.5 `callback.create` 參數錯誤固定短碼

- 保留 `CallbackRefused.code === 'argument'`（既有 `error.code`／`denied: argument` 前綴不變），建構子新增第三個選填 `argCode?: CallbackArgCode`（封閉枚舉，絕不含原始輸入）。`CallbackArgCode` 包含：
  `unknown_key | invalid_shape | invalid_protocol | invalid_label | responses_require_tcp | responses_bounds | responses_base64 | tcp_framing_requires_responses | tcp_framing_mode_fields | http_static_requires_http | http_static_mutually_exclusive | http_response_fields | http_routes_fields`。
- **無回顯契約範圍：** 限定於錯誤 RPC response、模型可見例外、denial audit 與 progress 事件不得回顯未受信任的原始參數；正常工具 request 本身與既有 process history 的 sanitized 保存維持現行行為，不在本規格變更（不得在新增錯誤欄位中帶入原始參數）。**`progress/redaction.ts` 的 `summarizeToolArgs('callback.create')` 必須收斂 protocol 摘要：** 保留 protocol／labelPresent 鍵集合，但 protocol 只允許封閉值 `'http' | 'tcp' | 'unknown'`；缺省（`undefined`）沿用 `'http'`，其他任何字串／型別／`null` 均摘要為 `'unknown'`（不回顯原始值）。`tool.registered` 在語義校驗前寫入時也不得把非法 protocol 帶進 audit／progress。
- **分工（不重製完整 parser）：**
  - 宿主 `requests.ts`／`callback-tools.ts` 完整覆蓋上述全部語義錯誤，回傳 `CallbackRefused('argument', undefined, argCode)`；`solver-tools.ts` 轉成 `ControlDenied('argument', fixedDetail, hint)`，detail 只含固定 `callback_arg=<code>`，hint 取封閉 `CALLBACK_ARG_HINTS` 固定句。`policy.ts` 的 `ControlDenied` 對 `'argument'` 放行此固定 hint，使模型訊息為 `denied: argument. callback_arg=<code>: <fixed sentence>`；`auditMessage` 維持 `denied: argument`。不得在 detail、audit、progress 或例外訊息回顯任何原始參數值。
  - 宿主頂層 args 處理：省略／`undefined` 視為 `{}`（維持既有預設 http 行為）；顯式 `null`、陣列或非 plain object 回 `invalid_shape`；未知頂層 key 回 `unknown_key`。TCP `responses` 維持現有寬鬆 base64 行為，不順便引入 canonical 規則。
  - plugin `onToolBefore` 只對 **Effect Schema 已拒絕** 的 `callback.create` 輸入，以純函式 `classifyCallbackCreateArgError` 回傳可由形狀判定的短碼（`invalid_shape`／`unknown_key`／`invalid_protocol`／`invalid_label`／`responses_bounds`／`tcp_framing_mode_fields`／`http_response_fields`／`http_routes_fields` 等）；不重製 protocol 相依、framing mode 必要欄位、路徑語義或 base64 規則，這些仍送達宿主後由宿主拒絕。保留 `callback` policy disabled／prohibited 優先於語義校驗的既有順序。
  - 測試涵蓋 plugin 形狀錯、host 全部 `CallbackArgCode`、null／陣列／缺省 args、policy disabled 優先、RPC/audit/progress 無原始秘密回顯（process history 既有行為另註明不在此契約）。

### 4.6 路線 A：靜態 TCP 逾時停滯提示

- **可信來源：** 由本地後端在連線結算時產生一次不可變 channel 級事實，並以 §4.4 的 `revision` 同步；不以可重播的 poll 事件驅動狀態轉移。
- **本地後端：** `LocalChannelState` 追蹤 `staticTcpStallObserved: boolean`：
  - 僅當通道有靜態 `responses`（`expectedResponseCount = responses.length`）、連線 `closeReason === 'timeout'`、`responsesQueued === expectedResponseCount`、且該連線至少收到過入站資料（`totalBytesReceived > 0`，排除只有 `sendFirstOnConnect` 的空連線）時，設為 true 並遞增 revision。
  - 同通道後續連線若以 `closeReason === 'peer_end'` 且 `responsesQueued > 0` 結算，可清除為 false 並遞增 revision；此為本地結算事實，不宣稱對端成功解析協議。清除後同一通道再次符合 timeout 條件可再設 true（仍按不同通道計數）。
  - 透過 `CallbackChannelStat.staticTcpStallObserved?: boolean`、`channelObservations()` 與 `pollChannel` 回傳選填 `staticTcpStallObserved` 暴露（遠端省略）；`CallbackManager` 依 challenge 統計不同通道中最新 revision 旗標為 true 的數量，並由 `close`／`closeAll` 的 stats 合併（涵蓋未 poll 的通道），不以 poll 頁面事件增減。
- **提示輸出（`STATIC_TCP_STALL_SIGNAL_THRESHOLD = 2`）：**
  - 當同 challenge 有 `>=2` 個不同靜態 TCP 通道的旗標為 true：
    - `callback.poll` 回傳固定結構 `staticProtocolStallSignal: { code:'static_tcp_sequence_stalled', stalledChannels:number, notice:string }`（固定句：宿主僅支援靜態序列、`dynamicProtocol=false`；勿重複重建同類通道，改記 `harness_contract` 缺口或換路）。
    - `ChallengeChannelSnapshot.callback` 附選填 `staticTcpStallCount`（僅 `>=2` 時）；`CallbackManager` 以選填 `onStaticStallSignal` 通知 `ControlService` 寫 `callback.static_stall_signal` 審計（每個 challenge 的每個 `stalledChannels` 值至多一次）。
  - 訊號只作提示：不封鎖 `callback.create`、不自動關閉通道、不改准入或判定能力缺口已獲證實。

### 4.7 WP-3 測試清單

- 更新既有測試：`callback-respond.test.ts:102`（TCP timeout `bodyTruncated:false` 與 `totalBytesReceived`）、`:124`（HTTP 事件新增 `closeReason:'peer_end'`、`responseStatus:200`、`serveOutcome:'default_empty_200'`，仍無 `responsesQueued`）；`callback-static-and-framing.test.ts` 與 `callback-deployment-and-reachability.test.ts` 的 timeout／returnPath 期待按新欄位更新，保留原有安全斷言。
- 新增 `tests/contract/callback-observability-and-stall.test.ts`：
  - TCP／HTTP active 生命週期：進行中 poll 回 `activeConnections:1`、`connection_in_progress`；首次 poll 取得完成事件時 active 已釋放；`end/aborted/error/timeout/res.close` 各種順序只結算與扣減一次；`closeSession`／`closeAll`／啟動中止／未 poll 通道清理。
  - **HTTP 關閉結算：** `closeChannel()` 在 `markClosed()` 登記 `channel_closed` 後立即回傳的 stats 已含在途請求；之後送完 body 仍回空 404 且不重複計數、不 push 已關閉通道事件；`closeAll()` 最終 stats 含強制清理結算且維持有界等待；socket timeout 先 finalize（peerGone、不選靜態回應、不消耗 `staticServes`）；`writeHead` 失敗 outcome `peer_aborted`、不消耗配額；第 51 次服務與並行配額測試保留。
  - `exchanges`：多段收發交錯、`offsetMs` 單調、`receivedOffset`、`segmentIndex`、`writeState`（含 callback 晚於結算時事件快照凍結不變）、同步 write 拋錯不計 `responsesQueued`、入站＋出站合計 16 筆與第 17 筆 `exchangesTruncated`、遮蔽改變 body 長度不影響原始 offset 語義、事件不含原文、framing／超量順序不變。
  - HTTP 結果：固定結果表全部列與 `httpServeOutcomes` 在事件配額已滿、通道關閉、第 51 次服務時仍正確計數；未知 token 404 不進任何通道統計；`responseStatus` 只在 `writeHead` 成功提交時出現。
  - `observationState`：cursor=0、恰好最後 ID、超前 cursor、分頁、重播、並行 poll、事件滿載後 dropped（累計值）、進行中連線與歷史事件並存、遠端缺少 `activeConnections`／`unreadEvents` 時不猜測。
  - `observedReturnPath`：同題未 poll 通道 A 收到連線或事件後，立即建立的新 channel B 顯示 `observed`；其他題 `unobserved`；並行／亂序 revision 不覆蓋較新清除；`closeSession`／`closeAll` 合併未 poll 通道；遠端後端不猜測；`availability()`／`progress.read.callback` 鍵集合不變；`compactChannels()` 維持舊鍵集合。
  - 參數短碼：plugin 形狀錯與 host 全 13 個 `CallbackArgCode` 的固定訊息、null／陣列／缺省 args、policy disabled 優先、無配額消耗、錯誤 RPC/例外/denial audit/progress 無秘密回顯（正常請求與既有 process history 邊界另註明）；直接呼叫 host 的非法 `protocol` 字串在 `tool.registered`、完整 audit 與 progress 中只呈現 `unknown`，不得出現原始字串。
  - 路線 A：2 個不同靜態 TCP 通道皆在送出全部 `responses` 後 `timeout` 且曾收到入站資料 → 提示與審計；同通道重複 timeout 只計 1；`peer_end`（`responsesQueued>0`）清除並可再次達門檻；revision 亂序不覆寫；純接收通道與只有 `sendFirstOnConnect` 無入站資料的 timeout 不計入；重播舊 poll 不改變計數；不擋後續建立。

---

## 5. 精確改動清單

| 檔案 | 改動摘要 |
| --- | --- |
| `apps/launcher/src/child-result.ts` | `isSettledToolStep`、共用 `selectTerminal` 與 `selectExpandedTerminal`；工具時間規則；`finalize` 計算續寫鏈 `textChars`／`lengthSteps`；更新 `ChildResult.lengthSteps` 註釋。 |
| `apps/cli/src/composition/releaseProfile.ts` | `HardeningBudget` 新增 8 鍵、`ReleaseProfile.budget`／`modelReliabilityBudgetError` 加入 `modelReasoningTimeoutMs`；`allowedBudgetKeys`、`checkpointAndReasoningBudgetError` 與 loader 校驗。 |
| `config/release-profile.schema.json` | 新增 9 鍵 properties 與 `allOf` 相依條件（不覆蓋既有 `if/then`）；數值比較留 loader／constructor。 |
| `config/release-profile.eval-long-checkpoint.example.json` | 新增 45 分鐘軟檢查點＋重推理觀測＋請求逾時保底範例（不修改既有 10 份）。 |
| `config/README.md` | 新鍵、`eval-long-checkpoint` 與 runtime config 門檻說明。 |
| `apps/launcher/src/reliability/types.ts` | `TimeoutSource` 增 `'reasoning_timeout'`；`ModelCallRecord` 增選填推理階段計時欄位。 |
| `apps/launcher/src/model-reliability.ts` | `modelReasoningTimeoutMs` 選填設定（未配置不增鍵）與 crossings／timingReason；`stream_phase` 以 admitNo／attempt 驗證，未配置不改舊 watchdog；retry 重置；`reasoningDurationMs`；未綁定晚到事件保守歸因；compaction 單一／多筆模糊終態規則；`onRecordUpdated` hook；`copy()` 複製新欄位。 |
| `apps/launcher/src/reliability/events.ts` | `stream_phase` 解析與 admitNo／attempt 驗證；既有事件形狀不變。 |
| `apps/opencode-plugin/src/controller.ts` | 每 active call／attempt 首次 reasoning／output 送 `stream_phase`（不受 activity 節流覆蓋）；清理時重置；callback.create schema 錯誤短碼分類呼叫。 |
| `apps/opencode-plugin/src/facts.ts` | `classifyCallbackCreateArgError` 與封閉 `CALLBACK_ARG_HINTS`（plugin 形狀層）；`DecisionFacts` 驗證輔助（若放此）。 |
| `apps/opencode-plugin/src/display.ts` | `DecisionFacts` 新增 `checkpointReason`、`heavyReasoningSteps` 並在決策行輸出；三條路徑共用。 |
| `apps/opencode-plugin/src/descriptions.ts` | `callback.poll` 描述更新新 observationState／active／observedReturnPath／stall 摘要，嚴守總位元組與鎖定語義。 |
| `apps/launcher/src/control/types.ts` | `SolverCheckpointReason`、`SolverCheckpointView` 等純型別；`ChallengeChannelSnapshot.callback` 增 `observedReturnPath`／`staticTcpStallCount`；`RunBudget` 明確加入 `modelReasoningTimeoutMs` 並繼承新 HardeningBudget。 |
| `apps/launcher/src/control/policy.ts` | `ControlDenied` 放行 `'argument'` 固定 hint；`CALLBACK_ARG_HINTS`／分類；`DENIAL_CATEGORY_BY_CODE` 加入 `argument`。 |
| `apps/launcher/src/control/host.ts` | 暴露 `solverCheckpointView(binding, now)` 不可變投影與 callback 接線所需讀取介面。 |
| `apps/launcher/src/control/context/shared.ts` | `contextState()` 只組裝 `contextSnapshot` 提供的不可變資料；due 且未 closure 時注入 `checkpoint`；移除直接呼叫 `refreshSolverClosure()`。 |
| `apps/launcher/src/control/context/investigation.ts` | 上一版有 checkpoint、本版沒有時強制 full projection；只在 payload 實際含 `state.checkpoint` 時於 detail 附 `{due,reason,executionRef}`。 |
| `apps/launcher/src/control-service.ts` | 建構子校驗；`solverCheckpoints` 與 heavy step facts；`contextSnapshot` 序列化刷新／提交 due；`evaluateSolverCheckpoint` 在 `tracker.start()` 後於同一序列區計數本次 primary／superseded compaction；primary delivery presented 追蹤（含 executionRef／reason 比對與 compaction 排除）、grace 升級、`solver.checkpoint`／`presented`／`model.heavy_reasoning` 審計、`decisionFacts` 欄位；`solverClosureTrackingConfigured` 與 state 顯示分離；pending record updates 序列化消化；`recordProcess` 與序列區外的 `checkReconTool()` 副作用收斂到序列區；`noteSettledExperiment`／`recordWorkbookEntry` 工作簿計數；`CallbackManager.onStaticStallSignal` 接線。 |
| `apps/launcher/src/launch.ts`、`apps/launcher/src/launch/config.ts` | `HARDENING_BUDGET_KEYS` 納入 8 鍵；`modelReasoningTimeoutMs` 隨模型逾時欄位透傳。 |
| `apps/launcher/src/progress/audit-projection.ts` | 新 op 的 `eventKind`、`safeDetail`、summary；closure reason／timeout source／closure detail 白名單；`DecisionFacts` 相關不變。 |
| `apps/launcher/src/progress/redaction.ts` | `summarizeToolArgs('callback.create')` 的 protocol 收斂為 `'http' \| 'tcp' \| 'unknown'`；缺省為 `'http'`，非法字串／型別／null 為 `'unknown'`，不影響 labelPresent 與其他工具摘要。 |
| `apps/launcher/src/callback/types.ts` | `MAX_TCP_EXCHANGES`、`TcpExchangeRecord`、`CallbackArgCode`、`CallbackServeOutcome`、`CallbackObservationState`、`CallbackCloseReason` 擴充；`RawCallbackEvent`／`CallbackEventView` 新選填欄位；`CallbackChannelStat` 新選填統計；`CallbackBackend.pollChannel` 新選填 `activeConnections`／`unreadEvents`／`staticTcpStallObserved`；`CallbackSnapshot` 新欄位；`CallbackRefused` 第三參數。 |
| `apps/launcher/src/callback/requests.ts` | 各校驗分支附固定 `CallbackArgCode`；維持 `code='argument'` 與既有 base64 寬鬆行為。 |
| `apps/launcher/src/callback/local-backend.ts` | TCP timeout `truncated=false`、totalBytesReceived、凍結 exchanges、active 計數與 `hadConnection`／`staticTcpStallObserved`；HTTP active entry、markClosed 一次性 `channel_closed`、closeAll 先 markClosed 後採樣、socket timeout finalize、bodyComplete、responseStatus／serveOutcome／closeReason、channel 級 httpServeOutcomes；channelObservations/revision；pollChannel 回傳新選填欄位。 |
| `apps/launcher/src/callback-tools.ts` | `observedReturnByChallenge` 即時同步（channelObservations/revision）、observationState 判定表、`httpServeOutcomes`／`staticTcpStallObserved` 合併、路線 A 統計與訊號、argCode 傳遞、create/poll 回傳新欄位；保留 availability() 形狀與 compactChannels 鍵集合。 |
| `apps/launcher/src/control/tools/solver-tools.ts` | `CallbackRefused.argCode` 轉固定 `ControlDenied('argument', detail, hint)`；不洩漏原始參數。 |
| `tests/manual/post-fix-verify.py` | `ALLOWED_CLOSURE_REASONS` 加 `checkpoint_grace_exhausted`；新 op 白名單與 timeout source；補 `--self-test` 案例。 |
| `product/opencode/agents/domain-solver.md`、`coordinator.md` | 精簡替換納入 checkpoint 軟交接與 staticProtocolStallSignal 行為契約；提供位元組差異並嚴守上限。 |
| `tests/contract/*` | 更新與新增 §2.4、§3.5、§4.7 所列測試，以及既有 release profile、callback、plugin、progress 測試的明確新期待。 |

---

## 6. 整體驗收與風險

### 6.1 驗收命令

```bash
npm run typecheck
npm run build
npm test
python3 -B -I tests/manual/post-fix-verify.py --self-test
```

不得跳過 `docs-lint.test.ts`、`repo-boundaries.test.ts`、`tool-contracts-and-budgets.test.ts`、`release-profiles-and-budgets.test.ts`；不得調高任何 lint 或文字容量基線。

### 6.2 既有測試影響（必須明確更新，不可削弱）

- `host-mechanical-hardening.test.ts`：T17 非空 `length` 拆成跨 synthetic 正向與同 trigger 負向；保留 T05–T19 其他防線。
- `callback-respond.test.ts`：TCP timeout `bodyTruncated:false`；HTTP 事件新增 `closeReason`／`responseStatus`／`serveOutcome`。
- `callback-deployment-and-reachability.test.ts`：初始靜態 `returnPath`／`return_path_unknown` 保留，新增 `observedReturnPath` 期待。
- `release-profiles-and-budgets.test.ts`：shipped profile 數 10→11，新增 `eval-long-checkpoint` 預期；舊 10 份不含 V4A／V20 欄位的斷言保留；新 profile 專屬預期含 `contextClosureMinOutputTokens`，全部 11 份不含 V4A 欄位。
- `model-reliability-tracker.test.ts` 等：既有 `stream_activity` 節流測試保留，新增 `stream_phase` 與推理逾時矩陣。
- `opencode-v2-plugin.test.ts`／`tool-contracts-and-budgets.test.ts`：plugin schema 既有接受／拒絕矩陣保留；只新增固定短碼訊息期待，不改既有接受範圍。

### 6.3 風險與未驗證項

1. 真實模型看到 `state.checkpoint.due` 是否在寬限內落盤交回、看到 `staticProtocolStallSignal` 是否停止盲試，均為 **UNKNOWN**，需另行授權真實 run 驗證。
2. Gateway 是否支援 `request.body` 的 `reasoning_effort`／`thinking.budget_tokens` 為 **UNKNOWN**；未驗證前不啟用。
3. 角色檔與插件描述餘裕極緊（`coordinator.md` 13 B、`domain-solver.md` 66 B、Domain Solver 描述 15 B）；必須精簡替換並以測試核對位元組。
4. 回呼路線 B 不在本規格範圍；若後續需要動態協議回應，另行立案。
5. 本規格只證明無模型契約與邊界；不證明解題率、成本或真實模型遵循度。
6. 重試期間若舊 attempt 的原始 delta 在 `session.retry.scheduled` 之後才抵達且不帶可辨識 seq，plugin 可能將其視為新 attempt 的 activity；pending timer 已清除，且 `modelRequestTimeoutMs` 仍為保底，此邊界待真實引擎事件序列驗證。
