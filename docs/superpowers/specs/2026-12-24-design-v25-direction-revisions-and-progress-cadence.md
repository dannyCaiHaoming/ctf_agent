# V25：方向修订史、进度节奏与 HTTP 呼叫后 job 间隔的宿主投影

**狀態（2026-12-24）：已實作並通過無模型驗收（83 檔／2,572 項、typecheck、build）；真實模型收益未驗證。**

## 0. 範圍、依據與 Non-Goals

- **依據：** [2026-12-24 流程設計診斷](../analysis/2026-12-24-v23-process-design-diagnosis.md) §4、§7.1 指出的三項宿主機械層缺口。本規格只寫通用工程事實，不含題名、解法、payload、端點或單題指紋。
- **本次做：** ① `domain-solver` 的 always-on 進度節奏投影（`state.cadence`）；② Coordinator 與 Recovery Critic 視圖的有界方向修訂史（`direction_revisions`）；③ 停滯訊號的唯讀統計（`jobsSinceLastHttpCall`）與其呈現。
- **Non-Goals：** 不改既有 opt-in 閘門（`solverClosure*`、`solverStagnationThreshold`、`solverCheckpoint*`、`heavyReasoning*`、`modelReasoningTimeoutMs`）的預設、行為與審計事件；不新增 budget 或 context 設定鍵；不改 `product/`、`config/` 既有鍵、`tests/manual/alibaba-batch-config.py`；不改 `state.checkpoint` 形狀；不改 V21 回合生命週期；不改停滯門檻、closure 或停止邏輯；不改 `tool.settled` 審計白名單與 `post-fix-verify.py`。

> 版本註記（V27）：上列檔案範圍、「不改既有 opt-in 閘門的預設」與「不改停滯門檻、closure 或停止邏輯」只界定 V25 這一輪的工作，不是後續設計案的永久禁令；已由 [V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) 改寫者以 V27 為準。審計白名單的擴充依 V27 §3.1 的協調演進規則。

## 1. Step 0 根源審查

### 1.1 C1 進度節奏事實只綁在 opt-in checkpoint — 設計方向錯誤

1. **現象：** `apps/launcher/src/control/context/shared.ts` 的 `contextState()` 無 `experiments_since_workbook`／`compactions`。二者只出現在 `state.checkpoint`（`control/solver-lifecycle.ts` `checkpointView()`）；`checkpointFor()` 在 `control-settings.ts` `solverCheckpointConfigured()` 為假時回 `undefined`，故未配置時 `noteSettledExperiment()` 與 `noteWorkbookWrite()` 連記憶體計數都不維護。`compactions` 與 primary 呼叫數原本即由 `ModelReliabilityTracker` 無條件記錄，但只被 `due && !closure` 的 checkpoint 投影帶出。
2. **引入來源：** V22 `df88427`（checkpoint 與重推理治理）；`df05908`（V23 抽為 `solver-lifecycle.ts`）。
3. **當時理由：** V22 §3.1「所有新設定鍵預設省略（關閉）；未配置時既有 profile、state／version hash、審計與摘要形狀不變」；checkpoint 是軟交接／停損觸發，屬 opt-in。
4. **前提現況：** 長跑 profile 可完全不含閘門鍵，導致節奏事實投影 0 次；這些事實無停損語義、每個微輪都有用。把可見性綁在停損設定上的前提已不成立。
5. **補丁史：** V22 新增 checkpoint；`2026-12-23-post-refactor-bottleneck-recheck.md` §3.2 已記 `shared.ts` 缺這些事實；無補丁改變可見性預設。
6. **替代方案：** (a) 把節奏事實拆出為 always-on 投影（採用）；(b) 改 checkpoint 預設開啟（改變所有 profile 的 state／version／行為且帶停損語義，違反 V22 §3.1，需另行授權，不採用）；(c) 只加提示詞（角色檔已有同義規則且實跑未遵守，依 AGENTS.md 不再原地疊加，不採用）。

### 1.2 C2 被 supersedes 的方向修訂史不可見 — 前提過期

1. **現象：** `workbook.ts` `liveWorkbookEntries()` 由 live notes 建表並過濾任何被 `supersedes` 指向的 id；`coordinatorView()` 只用 live entries，`closed_questions` 與 `invalidated_refutations` 僅給 `recovery-critic`；被取代的 `questions`／`hypotheses` 對 Coordinator 與 Critic 均不可見。
2. **引入來源：** `51a8c03`（V19 引入 `liveWorkbookEntries` 折疊）；`supersedes` 契約見 team-decision 設計（2026-11-07）；`supersedes_id` 展現見 `63cee98`（2026-12-04）。
3. **當時理由：** 每個 id 只留有效條目，避免重複矛盾與視圖膨脹；修訂以 `supersedes_id` 追溯。
4. **前提現況：** 長 execution 與自動壓縮下，方向修訂史是監督角色判斷「框架是否被反覆改寫而方向未變」的機械線索；完全折疊使該前提落空。
5. **補丁史：** C2／C3／P11 補了 `supersedes_id` 與前提外顯；未暴露被取代方向條目。
6. **替代方案：** (a) 保留 fold，對 Coordinator／Recovery Critic 補有界方向修訂史（採用）；(b) 全面取消 fold（改動停止／複核語義與大量測試，不採用）；(c) 只寫審計（角色讀視圖不看審計，無效）。

### 1.3 C3 停滯訊號缺 HTTP 呼叫後 job 間隔 — 設計方向錯誤（新增唯讀事實）

1. **現象：** `progress/stagnation.ts` 的 `StagnationSignal` 只有 `consecutiveSameOutcome`、`lastRepeatedTool`、`toolsSinceWorkbookChange`、`closuresSinceReview`、`repeatedOutcomes`；`toolsSinceWorkbookChange` 會於 `workbook.entry` 或新 `artifact.published` 歸零，且不分 HTTP 與 `job.run`。
2. **引入來源：** `164ad37`／`7745b86`（2026-12-04 C4）。
3. **當時理由：** 純宿主機械、無語義判定，針對重複工具呼叫與結果指紋停滯。
4. **前提現況：** 長跑會出現不重複但缺乏目標端接觸的進度；缺一個可觀測的事實說明距上次 HTTP 呼叫已過多少 job 結算。經審計確認，既有事件不含 `http.batch` 子項與有效實驗資格，故本規格**只提供呼叫層級統計**，不宣稱等價有效實驗或已達目標（見 §3.3 與 §7 B4）。
5. **補丁史：** r23 `closuresSinceReview`、V18 `stagnationMode`；無 HTTP 呼叫後 job 間隔事實。
6. **替代方案：** (a) 新增唯讀呼叫層級統計並在 `progress.md`／`progress.read` 呈現（採用）；(b) 用它觸發停損（n=1 無校準證據、需另行授權，不採用）；(c) 要求精確有效實驗等價（需改審計白名單或新增宿主共享資格事實，另案，不採用）。

## 2. 不可破壞的架構不變條件

- 模型只做選擇、解釋與判斷；身分、hash、路徑、預算與狀態由宿主計算；模型自述不改成功狀態。
- 只走 OpenCode 公開 plugin／SDK／server 介面；不自建 provider 求解循環或私有 Agent 框架。
- 既有 V22 checkpoint 行為、形狀、原始審計 detail 與投影白名單不變；未配置時 `state` 不得出現 `checkpoint`。
- 視圖有界：Coordinator 8K／Recovery Critic 12K；既有 pressure／omission 順序不變，且不得新增受保護列（open hypotheses、open questions、proposed candidates）的損失；相同輸入下，新投影不得使既有保護列、折疊或 shortfall 比原基線差（`relieve()` 在容量不足時原本即可能記錄損失，不在此限）。
- 不改任何 lint 基線；新規格需狀態行與 README 連結、相對連結有效；不得出現題名、flag 樣式、真實端點或憑證。

## 3. 設計

### 3.1 C1：always-on 進度節奏投影（`state.cadence`）

> 版本註記（V26）：`state.cadence` 另新增 `experiments_since_hypothesis` 與 `hypothesis_written`（共 5 欄），`noteWorkbookWrite` 改為必須傳入槽位；見 [V26 規格](2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md) §2.1。本節以下保留 V25 當時的形狀。
>
> 版本註記（V26.2）：`state.cadence` 另有選填正向布林 `first_turn_half_elapsed_no_candidate`，僅成立時出現，version 與 bytes／hash 隨之改變；`decisionFacts` 與顯示行有對應欄位。`state.checkpoint` 與審計事件契約不變；見 [V26.2 規格](2026-12-24-design-v26-2-first-turn-half-elapsed-fact.md) §2.3、§2.4。

- **型別（`apps/launcher/src/control/types.ts`）：**
  - 新增 `SolverCadence { hasWorkbookWrite: boolean; experimentsSinceWorkbook: number }`（僅內部）。
  - 新增 `SolverCadenceView { experiments_since_workbook: number; compactions: number; calls_since_compaction: number }`（對外投影）。
  - `SolverCheckpoint` 移除 `hasWorkbookWrite` 與 `experimentsSinceWorkbook`，只保留 `graceCallsUsed`、`presented`、`due`、`lastEvaluatedCompactions`。
  - `ContextSnapshot` 新增選填唯讀 `cadence?: Readonly<SolverCadenceView>`。
  - 不動 `SolverCheckpointView` 與任何審計事件形狀。
- **`SolverLifecycle`（`control/solver-lifecycle.ts`）：**
  - 新增 `solverCadences: Map<string, SolverCadence>`，以 `execution.ref` 為鍵。
  - `cadenceFor(ref)`：僅當 `dispatch().executionView.get(ref)?.role === 'domain-solver'` 時懶初始化並回傳；**不檢查** `solverCheckpointConfigured()`。
  - `checkpointFor(ref)` 維持原前置條件（`solverCheckpointConfigured()` 且角色為 `domain-solver`），初始化物件不含已移除的兩個欄位。
  - `noteSettledExperiment()`：保留既有實驗資格判斷與 V21 `settledExperiments` append；實驗成立時對 `resource.execution` 取 `cadenceFor` 並 `experimentsSinceWorkbook++`。
  - `noteWorkbookWrite(ref)`：改為 `const c = cadenceFor(ref); if (c) { c.hasWorkbookWrite = true; c.experimentsSinceWorkbook = 0; }`；呼叫點仍只有 `process-recorder.ts` 成功寫入 slotted entry 時。
  - `checkpointFacts(execution)` 維持**原欄位集合**（`primary`、`compactions`、`primaryCallsSinceCompaction`、`experimentsSinceWorkbook`、`heavyReasoningSteps`、`heavyReasoningTotalMs`），其中 `experimentsSinceWorkbook` 改讀 cadence；**不得**把 `hasWorkbookWrite` 加入回傳物件或審計 detail（防 B1：`{ primary, ...counts }` 會漏進 `solver.checkpoint` detail）。
  - `evaluateSolverCheckpoint()` 的 `post_compaction` 條件另讀 `cadenceFor(execution.ref)?.hasWorkbookWrite ?? false`，寫成 `!(cadence?.hasWorkbookWrite ?? false) || facts.experimentsSinceWorkbook >= 1`；行為與原 V22 等價，`{ primary, ...counts }` 保留。
  - `contextSnapshot(binding)`：在既有 closure/checkpoint 計算後，若 `binding.role === 'domain-solver'` 且 `turn = dispatch().turnExecution(binding)` 存在且 `turn.role === binding.role`，以同一次 facts 計算附上 `cadence`；否則省略（含 `turn === undefined` 或角色不符）。closure 期間仍附上（只要唯一 correct turn 存在）。
  - `compactions` 只計 `models().confirmedCompactions(execution.ref)`；`calls_since_compaction` = primary 呼叫 admitNo 大於最後一次 confirmed compaction admitNo 的數量。
  - resume／新派皆建立新 `execution.ref`，各 map 自動從 0 起算。
- **投影與 delta：** `shared.ts` `contextState()` 增 `...(snapshot.cadence ? { cadence: snapshot.cadence } : {})`；`investigation.ts` 的消失降級守衛（現行約 L85-88）加 `&& !(visibleBase.state.cadence !== undefined && !snapshot.cadence)`，確保由有到無時強制 full。
- **相容性例外：** V22 §3.1 的「未配置時 state／version 形狀不變」對 running `domain-solver` 不再成立（首次 full state 與 version 必含 `cadence`）；其餘角色、審計、摘要形狀不變，於 §6 明列並在 V22 規格加一行註記。

### 3.2 C2：有界方向修訂史（`direction_revisions`，Coordinator 與 Recovery Critic）

- **常數與型別（`workbook.ts`）：**
  - `DIRECTION_REVISIONS_MAX = 8`；`COORDINATOR_DIRECTION_REVISION_LINE = 120`；`CRITIC_DIRECTION_REVISION_LINE = 200`；壓力縮短沿用既有 `SHORT_TEXT_CHARS = 80`。
  - `DirectionRevision { id: number; slot: 'questions' | 'hypotheses'; role: string; status?: string; text: string; superseded_by: number; truncated?: true }`。
- **來源與索引：** 以 `workbookRelationHistory(c.rows)` 取 `supersededBy`；合法 slotted 列索引沿用 `workbookRelationHistory` 的規則（`kind==='decision'`、有效 `note_json`、`slot` 在 `WORKBOOK_SLOTS`、`id` 為正安全整數、`sequence` 有限；依 `(sequence, id)` 排序後同 id 後者覆蓋）。遍歷每條 `[oldId, replacementId]` 邊，要求舊列與其直接取代列都在合法索引、舊列嚴格早於取代列、取代列 `note.supersedes === oldId` 且對舊列 `questions`／`hypotheses` 槽位相容（被 `refuted` 取代的 `hypotheses` 允許）；自指、指向未來 id、兩端衝突或重複 id 導致的關係不一致一律保守略過，不改共享 fold 與基準視圖。僅納入 `slot === 'questions' || slot === 'hypotheses'` 且被 `supersededBy` 指向的列；`facts`／`refuted`／`candidate` 一律排除；只因 `invalidates` 而失效的列不入史。
- **角色差異：** `recovery-critic` 納入全部符合條件的列；`coordinator` 額外略過自身 `status` 為 `answered`／`dropped` 的舊列（維持 Coordinator 目前看不到結案理由的資訊邊界，避免經歷史正文間接呈現）。`hypotheses` 被 `refuted` 取代時仍以其 `slot === 'hypotheses'` 納入。
- **清洗、裁切、排序、上限：** 只組白名單欄位；正文先 `clean(raw.text)` 再依角色行寬 `clip` 至 code point 上限；初裁不標 `truncated`、不寫入 `coverage.truncated_ids`、不進 slot `omitted_ids`；`role` 取 `row.role ?? 'recon'`、`status` 僅在字串時出現。同題排序鍵 `[supersededBySeq, entrySeq, id]`（`supersededBySeq` 為取代列的 `sequence`）升序，保留最新 8 筆，其餘計入 `direction_revisions_omitted`。組裝失敗或非法列直接跳過，**不**寫入 `failed_ids`（避免固定字元成本改變既有 coverage）。
- **輸出：**
  - 非折疊 challenge header 掛 `direction_revisions`（非空時）與 `direction_revisions_omitted`（> 0 時）；空時兩欄完全省略；折疊維持原 3 鍵 `{ challenge, collapsed, active }`。
  - `direction_revisions` 的 id 不列入 `included_ids`／`full_ids`／`short_ids`（仍只代表現行槽位）。
- **空間壓力（B2 修訂）：**
  1. 先以既有邏輯建立**不含方向修訂史**的基準視圖：完整跑完既有 `invalidated_refutations` 降壓與唯一一次 `relieve()`／折疊，於裝飾前保存基準快照（保留其 coverage、included_ids、short_ids、容量短缺與折疊狀態）；與 HEAD 對相同輸入逐字節一致。有效上限沿用 `maxChars ?? 角色預設值`（含 `0`）。
  2. 若基準序列化長度大於有效上限，原樣回傳基準。否則嘗試附加修訂史，且每次改列、計數或刪鍵後重新指定結果並量實際序列化長度（`truncated` 可能使字串變長，以有限巡訪與實際大小決定停止）：
     - 先放入完整文字與省略計數；若超限，先對所有可見題逐筆把正文壓成單行並 `clip` 至 `SHORT_TEXT_CHARS`，僅在實際變更時標 `truncated: true`；
     - 仍超限時，依各題尚待處理的第一筆之取代列全域遞增 `id`（`superseded_by` 列 id）比較，由全域最舊逐筆移除並累加 `direction_revisions_omitted`（該題清空時省略 `direction_revisions`）；
     - 仍超限時移除所有 `direction_revisions_omitted`；再不行則移除所有題目的兩個方向修訂鍵。此時序列化內容必須與同輸入基準完全一致；若仍超限則原樣回傳基準。
  3. 當基準未超限時，最終長度不得超過有效上限；新投影不得擠壓保護列或增加 shortfall。
- **Delta：** `coordinatorBase`／`coordinatorDelta`／`applyViewDelta` 對 header 整包雜湊，新增欄位自動隨 header 重建；`PresentedView` 型別如需可選註記。不改 `coordinator.ts` 的 version 計算。

### 3.3 C3：HTTP 呼叫後 job 結算統計（`jobsSinceLastHttpCall`，呼叫層級）

- **型別（`progress/stagnation.ts`）：** 匯出 `StagnationSignal`，新增選填 `jobsSinceLastHttpCall?: number`。
- **語義（僅事件層可觀測事實，不代表有效實驗或已達目標）：**
  - 合格 HTTP 呼叫＝同題 `tool.settled` 且事件 `status` 非 `denied`／`unknown`、`tool` 為 `http.request` 或 `http.batch`、`result` 為 `completed` 或 `timeout`；出現時標記 `hasHttpCall = true` 並把計數歸 0。
  - 計數對象＝同題 `tool.settled` 且非上述被跳過狀態、`tool === 'job.run'`、`result` 為 `exited` 或 `timed_out`（含非零 exit；不含 `failed_to_start`、`cancelled`、`cleanup_unknown`）；`hasHttpCall === true` 時每筆加 1，不要求 `outcomeFingerprint` 存在。
  - `workbook.entry`、`artifact.published`、`progress.note`、`solver.closure` 皆不重置；`cleanup_unknown` 之後的遲到 `exited`／`timed_out` 事件各依事件流計一次，`cleanup_unknown` 本身不計。
  - `hasHttpCall === false` 時完全省略欄位；`true` 時輸出整數（含 0）。獨立 Map 保存新計數，不改變 `byChallenge` 插入順序、既有欄位定義、`STAGNATION_TOOLS` 過濾或 `repeatedOutcomes` 分組。挑戰出現條件沿用 `.filter(([, s]) => s.counts.size > 0 || s.closures > 0)`。
  - 已知缺口（明列）：`http.batch` 整批 `completed`／`timeout` 但所有子項皆失敗時仍會歸零；事件不含子項狀態。文案一律稱「HTTP 呼叫」，不得稱「實測成功」或「有效實驗」。
- **呈現：** `progress/markdown.ts` 停滯段（約 L169-175）於既有關閉備註之後、`!== undefined` 時附加 `；距上次 HTTP 呼叫完成或逾時以來，結束或逾時的 job.run 共 N 次`（兩個分支皆適用；未定義時字串完全不變）；`progressDigest()` 與 `progress.read` 自動帶出欄位。（[V32](2026-12-25-design-v32-direction-primitives-and-stagnation-signal.md) 沿用同一事件層呼叫級口徑，在 `StagnationSignal` 與 `progress.md` 補充 `callsSinceLastHypothesis`／`hypothesisWritten`。）

## 4. 精確改動清單

| 檔案 | 對應 | 改動摘要 |
| --- | --- | --- |
| `apps/launcher/src/control/types.ts` | C1 | 新增 `SolverCadence`、`SolverCadenceView`、`ContextSnapshot.cadence?`；`SolverCheckpoint` 移除兩個重複欄位。 |
| `apps/launcher/src/control/solver-lifecycle.ts` | C1 | 新增 `solverCadences`、`cadenceFor()`、`cadenceFacts()`；settle／workbook 寫入更新 cadence（不受 checkpoint 設定限制）；`checkpointFacts` 欄位集合不變且不含 `hasWorkbookWrite`；`contextSnapshot` 依角色與 `turn.role` 附 `cadence`。 |
| `apps/launcher/src/control/context/shared.ts` | C1 | `contextState()` 增選填 `cadence`。 |
| `apps/launcher/src/control/context/investigation.ts` | C1 | 消失降級守衛加 `cadence`。 |
| `apps/launcher/src/workbook.ts` | C2 | 常數與 `DirectionRevision`；`coordinatorView()` 收集方向修訂史、白名單欄位、角色差異、上限與排序、基準後附加的壓力降級（含移除計數與退回基準）、跨題以取代列 id 排序。 |
| `apps/launcher/src/progress/stagnation.ts` | C3 | 匯出 `StagnationSignal`；新增 `jobsSinceLastHttpCall` 與獨立 Map 統計；不改既有欄位與順序。 |
| `apps/launcher/src/progress/markdown.ts` | C3 | 停滯段行尾附加 `jobsSinceLastHttpCall` 文案。 |
| `docs/superpowers/specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md` | 相容性 | §3 開頭加版本註記：V25 起唯一正確 running `domain-solver` 的 snapshot、state、version 及衍生 bytes／hash 含 always-on `cadence`；checkpoint 設定鍵、`state.checkpoint` 與審計事件契約不變。 |
| `docs/superpowers/README.md` | 文件 | 新增本規格索引列。 |
| `tests/contract/*` | 三項 | 新增合成契約測試（見 §5）；不改或削弱既有斷言。 |

**不改動：** `control-settings.ts`、`control/context/coordinator.ts`、`control/context/static-analyst.ts`、`progress/audit-projection.ts`、`control/resource-ledger.ts`、`progress-ledger.ts`、`product/`、`config/`、`tests/manual/`、`tests/contract/docs-lint.test.ts`、`tests/contract/repo-boundaries.test.ts`。

## 5. 無模型契約測試清單（全合成 Fixture）

- **C1：** 無任何 checkpoint 鍵時，`domain-solver` 投影即含 `state.cadence: { experiments_since_workbook: 0, compactions: 0, calls_since_compaction: 0 }` 且無 `state.checkpoint`、無 `solver.checkpoint` 審計；合格實驗（含逾時與非零退出）計數，僅 V21 不合格終態（取消、`failed_to_start`、`cleanup_unknown`）與他角色不計；成功 slotted workbook 寫入歸零、被拒寫入／重放寫入／他角色不歸零；已寫入後觸發的 `solver.checkpoint` 原始 detail 不含任何內部鍵（如 `hasWorkbookWrite`）；確認 compaction 後 `compactions=1` 且 `calls_since_compaction` 正確（含成功確認在 ended 與下一次 primary 兩種時序）；resume 新 ref 歸零、舊 ref 遲到結算不污染新 ref；closure 期間仍有 `cadence` 而無 `checkpoint`；無唯一 turn 或角色不符時省略；`recon`／`engineer`／`static-analyst` 形狀不變；delta 只隨變動欄位送出、無變動不重送；由有到無強制 full（即使只有 `cadence` 消失）；`compacting` 強制 full；workbook 關閉但 store 與 challenge 存在時仍投影；跨 ref 測試使用按 ref 查詢的真實 tracker fixture。
- **C2：** 無被取代方向條目時兩角色皆省略兩欄；`facts`／`refuted`／`candidate` 不入歷史、candidate 正文不外洩；`questions` 與 `hypotheses`（含 hypotheses→refuted）鏈、直接後繼 `superseded_by`、`answered/dropped` 舊列在 Coordinator 略過／Critic 保留、open→answered→reopened；重複 id（含跨槽與衝突關係）、非法 id、缺任一端、兩條邊取第一條、自指／指向未來 id、缺正文、亂序、僅 `invalidates`、跨題；上限 8 與 omitted、120／200 code point 裁切（含代理對與跳脫字元）、清洗（store + run redactions + 中性遮蔽詞）；壓力：先縮 80 標 `truncated:true`、再由全域最舊（以各題第一筆待處理項之取代列 id 比較，兩階段都測反序）移除、再移除 omitted 計數、最後退回基準；驗證（a）有餘裕時確實輸出完整歷史（避免永遠回基準），（b）基準恰滿與基準自身超限時原樣回傳，（c）移除兩個新鍵後序列化結果與同輸入基準完全相等，（d）保護條目、既有 shortfall、與 `invalidated_refutations` 並存、多題折疊皆不劣於基準，（e）組裝失敗／清洗拋錯不寫 `failed_ids`、不改變 coverage；折疊 3 鍵與 delta 重建等價（新增、僅剩計數、計數消失、折疊再展開）；既有 `critic-view-and-visibility`／`workbook.test`／`workbook-provenance-and-evidence` 斷言不改而通過。
- **C3：** 同題 1 次合格 HTTP 呼叫後跨 workbook 寫入、新 artifact、Critic note 執行多次 `job.run`：`toolsSinceWorkbookChange` 會歸零而 `jobsSinceLastHttpCall` 累加，Critic note 只影響既有 closure 計數、不單獨重置 `toolsSinceWorkbookChange`，`progress.md` 與 digest 及 `progress.read`（小 limit 不截短統計）一致；`timeout`、`http.batch` 呼叫層級、非零 exit、`timed_out` 計入；`failed_to_start`／`cancelled`／`cleanup_unknown` 不計；非合格 HTTP（connection refused／reset／cancelled）不歸零也不啟動；`cleanup_unknown` 後遲到 `exited`／`timed_out` 依事件各計一次；缺指紋的合格 HTTP／job 事件仍依 §3.3 歸零或累加新計數，既有指紋統計不變；`denied`／`unknown` 事件不計；歸零值保留 0；全失敗 `http.batch` 與無有效子項 `timeout` 仍歸零；無 HTTP 歷史時完全省略鍵並維持既有完整 `toEqual` 斷言；跨題隔離且事件穿插（如 X batch、Y job、X job）不改變原列順序；只有 `http.batch` 不成列、配非 `time_reserve` closure 時走 `!hasOutcomes` 分支文案；不新增 closure 或改變既有欄位順序。

## 6. 既有測試影響與相容性

- 既有原始審計斷言（`solver.checkpoint` detail 精確比對）保持不變：`checkpointFacts` 不新增鍵。
- 既有完整 `toEqual` 的 `StagnationSignal`（無 HTTP 歷史案例）保持不變：新欄位選填且未觀察到合格 HTTP 呼叫時省略。
- 既有 `progress.md` 停滯行 `toContain` 片段保持不變：新文字只附加在行尾。
- `coordinatorView` 基準視圖與 HEAD 對相同輸入一致；有修訂史時 Cap 壓力不得令保護列、折疊或 shortfall 變差（以相同輸入對照基準斷言）。
- V22 §3 開頭的形狀不變承諾在 C1 有例外：唯一正確 running `domain-solver` 的 snapshot、`state`、version 及衍生 bytes／hash 會新增 always-on `cadence`；V22 規格已同步加註，checkpoint 與審計事件契約不變。C2、C3 只增加各自角色視圖或摘要欄位，不改 state。

## 7. 審計意見處置（Codex GPT 6.3 Astra 唯讀審計）

| 審計項 | 處置 |
| --- | --- |
| **B1** C1 會把 `hasWorkbookWrite` 帶入 `solver.checkpoint` detail，且缺 `turn.role` 核對 | 已採納：`checkpointFacts` 欄位集合不變、不輸出 `hasWorkbookWrite`；`evaluateSolverCheckpoint` 另讀 cadence；`contextSnapshot` 要求 `binding.role === 'domain-solver' && turn.role === binding.role`。 |
| **B2** C2 清空歷史後保留省略計數仍會擠掉保護列 | 已採納：先建 HEAD 等價基準視圖，僅在基準未超限時附加；超限依序縮 80、由全域最舊移除、移除 omitted 計數、移除全部新鍵並與基準逐位元組一致。不再以新增欄位觸發 `relieve()`。 |
| **重審 B2** 初稿「最終不得大於基準」與保留新欄位互斥 | 已採納重審修法：基準自身超限時原樣回傳；否則最終不得超過有效上限，且移除所有新鍵後須與基準完全相等；§5 增列「有餘裕時確實輸出歷史」反例防always-return-baseline。 |
| **B3** C2 跨題排序不能使用逐題 `sequence` | 已採納：跨題移除與比較用取代列全域遞增 `id`（`superseded_by` 列 id），同題沿用 `[supersededBySeq, entrySeq, id]`；補兩題時序相反測試。 |
| **B4** C3 無法以現有事件保證有效實驗等價，且會多計取消／失敗／遲到事件 | 已採納折衷：C3 降為呼叫層級唯讀統計，更名 `jobsSinceLastHttpCall`（只計 `http.request`／`http.batch` 的 `completed` 或 `timeout` 與 `job.run` 的 `exited` 或 `timed_out`，排除 cancelled／failed_to_start／cleanup_unknown），文案改稱「HTTP 呼叫」並在規格明列 `http.batch` 子項缺口；不觸碰白名單。 |
| 非阻塞：兩角色都提供有界修訂史、Coordinator 結案理由邊界、正規化重複 id、清洗與裁切、`http.batch` 判定前置、獨立 Map 維持順序、移除本機路徑與旗標樣式、V22 規格註記 | 已全部納入 §3–§6 與本節。 |

## 8. 驗收與未驗證

- 主控獨立驗收（2026-12-24）：`npm run typecheck` exit 0、`npm run build` exit 0、`npm test` 83 檔／2,572 項全過（基線由 81 檔／2,519 項新增 53 項，無削弱既有斷言，基線檔未改）。
- 實作期間與主控驗收期間，`launch-and-run-prep.test.ts` 的「root final report provenance」時序案例（`does not settle uncertain historical provenance`、`does not settle uncertain new-user provenance`）在整跑負載下各曾偶發 1 次 `failed`（20 ms 期限下的 `AbortError`）；單檔連跑 5 次全過，乾淨 HEAD 副本加壓 160 次重現 2 次，與本規格改動無關，未修改該測試。
- 本次只做無模型契約驗證；真實模型解題收益未驗證。未修改 `product/` 角色提示詞與任何題目執行資料。
