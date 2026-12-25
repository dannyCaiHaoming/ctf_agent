# V26：方向节奏事实、每題 live 方向计数与交回呈现

**狀態（2026-12-24）：已實作並通過無模型驗收（83 檔／2,607 項、typecheck、build）；真實模型收益未驗證。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 本輪工程決策（1b、B 180s、2b、3a、4a）與 [V25 規格](2026-12-24-design-v25-direction-revisions-and-progress-cadence.md)。本規格只寫通用工程事實，不含題名、解法、payload、端點或單題指紋。
- **本次做：** ① `domain-solver` 的 `state.cadence` 擴充（hypothesis 節奏與是否已寫過）；② Coordinator／Recovery Critic 的 `host_facts` 每題 live 方向計數；③ `decisionFacts` 與 `display.ts` 呈現。
- **Non-Goals：** 不新增停損、閘門、自動喚醒、權限、provider 或模型自述欄位；不改既有 opt-in 預設；不改 8K／12K 工作簿視圖、保護列或 `direction_revisions`；不改 `state.checkpoint`、`solver.checkpoint` 審計 detail、`audit-projection.ts`；不改 `product/`、`config/` 既有鍵、`tests/manual/` 與任何 lint 基線；不實作 2b 過半事實（下一包）。

> 版本註記（V27）：上列檔案範圍、「不改既有 opt-in 預設」與「不新增停損、閘門、自動喚醒」只界定 V26 這一輪的工作，不是後續設計案的永久禁令；已由 [V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) 改寫者以 V27 為準。

> 版本註記（V26.2）：上列留給下一包的「2b 過半事實」已由 [V26.2 規格](2026-12-24-design-v26-2-first-turn-half-elapsed-fact.md) 定義：以選填正向布林投影到 `state.cadence`、`decisionFacts` 與顯示行，不新增喚醒或停損。

## 1. Step 0 根源審查

1. **現象：** `control/solver-lifecycle.ts` `cadenceView()` 只有 `experiments_since_workbook`、`compactions`、`calls_since_compaction`；`noteWorkbookWrite(ref)` 不分 slot。`control/control-facts.ts` `hostFacts()` 每題只有 `challenge`、`phase`、`stop_readiness`、`channels`，沒有 live open hypotheses／questions／缺 test 或 prediction 的 open hypotheses 計數；`decisionFacts()` 沒有方向節奏欄位；`display.ts` 無對應 token。
2. **引入來源：** V25 加入 `state.cadence` 與 `direction_revisions`；`host_facts` 與 1024 B 上限來自 V18 WP-P4/P5b；live 謂詞 `isOpenHypothesis`／`isOpenQuestion` 在 `control/execution-facts.ts`，折疊在 `workbook.ts` `activeEntries`／`liveWorkbookEntries`。
3. **當時理由：** V25 只解耦節奏計數並補方向修訂史；`host_facts` 維持 1024 B 與既有裁切順序；工作簿視圖已有 8K／12K 壓力規則。
4. **前提現況：** 方向新鮮度（自上次 hypothesis 寫入後結算的有效實驗數）與 live 方向數，是監督者判斷是否原地打轉的機械線索；仍為唯讀、無停損語義。
5. **補丁史：** V25 已加 cadence／direction_revisions；無補丁加入 hypothesis 節奏或 live 方向計數。
6. **替代方案：** (a) 擴充 `state.cadence`、`host_facts`、`decisionFacts`、`display.ts`（採用）；(b) 模型自述欄位（後續契約包，本次不做）；(c) 只加提示詞（既有規則已多次失效，不採用）。**類別：設計方向錯誤（事實與投影位置不全）。**

## 2. 設計

### 2.1 Solver 端 `state.cadence` 擴充

> 版本註記（V26.2）：`cadenceView()` 在 5 欄之外另有選填的 `first_turn_half_elapsed_no_candidate: true`，僅成立時出現，version 與 bytes／hash 隨之改變；`cadenceFacts()`、`checkpointFacts()`、`state.checkpoint` 與 `solver.checkpoint` 審計 detail 不變。見 [V26.2 規格](2026-12-24-design-v26-2-first-turn-half-elapsed-fact.md) §2.3。本節以下保留 V26 當時的形狀。

- **型別（`apps/launcher/src/control/types.ts`，純型別）：**
  - `SolverCadence` 增 `hasHypothesisWrite: boolean`、`experimentsSinceHypothesis: number`。
  - `SolverCadenceView` 增 `experiments_since_hypothesis: number`、`hypothesis_written: boolean`（共 5 欄）。
  - `SolverCheckpoint`、`SolverCheckpointView`、`ContextSnapshot` 不變。
- **狀態轉移（`control/solver-lifecycle.ts`）：**
  - `cadenceFor(ref)` 僅在 execution 角色為 `domain-solver` 時懶建立 `{ hasWorkbookWrite:false, experimentsSinceWorkbook:0, hasHypothesisWrite:false, experimentsSinceHypothesis:0 }`，以 `execution.ref` 隔離（resume 新 ref 重新起算）。
  - `noteSettledExperiment()`：實驗資格沿用既有判定（`http.request` `completed|timeout`；`http.batch` 合格且一次批次只計 1 次；`job.run` 終態確認且非 `cancelled`/`failed_to_start`/`cleanup_unknown`；拒絕與 `cleanup_unknown` 遲到確認不計）。成立時同時遞增 `experimentsSinceWorkbook` 與 `experimentsSinceHypothesis`，並保留 V21 `settledExperiments` append。
  - `noteWorkbookWrite(ref, slot)`：**`slot` 為必填**（更新既有直接呼叫的單元測試改傳 `'facts'` 等合法 slot，免未來漏傳）。任何成功寫入（含重播已在呼叫端返回）先設 `hasWorkbookWrite=true`、`experimentsSinceWorkbook=0`；僅當 `slot === 'hypotheses'`（任何 status 或修訂）再設 `hasHypothesisWrite=true`、`experimentsSinceHypothesis=0`。其他 slot 不動 hypothesis 計數。
  - `process-recorder.ts` `recordWorkbookEntry()` 呼叫 `noteWorkbookWrite(execution, entry.slot)`。
  - 首寫前語義：`experiments_since_hypothesis` 累加且 `hypothesis_written=false`（區分「未寫過、0 實驗」`0/false` 與「剛寫過」`0/true`）；異序結算依實際結算時序更新。
  - `cadenceView()` 輸出 5 欄。**`cadenceFacts()` 維持原 4 鍵、`checkpointFacts()` 維持原 6 鍵，`solver.checkpoint` 審計 detail 與 `state.checkpoint` 不得多任何鍵**；`evaluateSolverCheckpoint` 的 `post_compaction` 不變。（V27：這是 V26 當時的形狀；未來新增 `cadence` 觀察欄位不必再維持另一套凍結鍵集。既有 `solver.checkpoint` 審計 detail 在 V27 不新增鍵，要擴充時依 V27 §3.1 的協調演進規則。）
  - 投影沿用 V25 守衛（`turn && binding.role === 'domain-solver' && turn.role === binding.role`）；closure、workbook 關閉、無 checkpoint 時仍投影；其他角色省略。`shared.ts`／`investigation.ts` 無須改碼（整包 cadence 已參與 state 雜湊與消失守衛）。

### 2.2 Coordinator／Recovery Critic `host_facts` 每題 live 方向計數

- **資料來源與口徑：** 僅當 `experienceStore` 存在且 `context.workbook === true` 時計算；缺 store 或 workbook 關閉時省略 `direction` 且不產生 `omitted.direction`。使用 `activeEntries(store.workbookRecords(run, id))`（與 `stopReadiness`、`challengePhase` 一致；對 open hypotheses／questions 與 `liveWorkbookEntries` 等價，因 `invalidated_by` 僅作用於 refutation）。
- **三項計數（`ChallengeDirectionCounts`，裁切前計算）：**
  - `open_hypotheses`：`active.filter(isOpenHypothesis).length`；
  - `open_questions`：`active.filter(isOpenQuestion).length`；
  - `open_hypotheses_missing_test_or_prediction`：open hypotheses 中 `test` 為非字串／空白或 `prediction` 缺失者（每列最多計 1；`prediction` 已經 `workbookPrediction` 非空白檢查；`test` 需 `typeof === 'string' && trim() !== ''`）。
  - 不新增 `workbookTest` 匯出；不呼叫 `workbookView`／`coordinatorView`；不計被 supersede、supported／refuted、closed 條目；0 仍輸出三欄 0。（[V32](2026-12-25-design-v32-direction-primitives-and-stagnation-signal.md) 於 `host_facts.challenges[].direction` 增選填 `open_hypotheses_with_missing_primitives`／`open_questions_with_missing_primitives`，為 0 時省略並沿用同一 1,024 B 保護規則。）
- **投影與 1024 B 壓力（`control-facts.ts` `hostFacts()`）：**
  1. 先按 V18 原順序（`channels`→`blockers`→`challenges`）完成既有裁切並凍結，得 V18 基準 `omitted = { channels, blockers, challenges }`。移除所有新鍵後，既有欄位與既有 `omitted` 結構須與同輸入的 V18 基準相同、不得劣化，總長不超過 1,024 B（[V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.1 改寫；原要求為逐位元組相等）。
  2. 僅當基準 `<= 1,024` UTF-8 B、store 與 workbook 可用且存活題目非空時，對存活題目附加完整 `direction` 物件；若超限由尾端往前逐題整塊刪除 `direction` 並累加 `omitted.direction`；`omitted` 僅在至少一項 > 0 時出現。若連計數本身仍放不下，退回精確 V18 基準（不輸出 `direction`／`omitted.direction`）。
  3. 不改 `coordinator.ts`（`context.presented` 摘要會自動帶出 `omitted.direction`）、不改 1024 B 常數、不改既有欄位順序或 `omitted` 語義。
- **可見角色：** Coordinator 與 Recovery Critic 共用 `prepareCoordinatorContext` 路徑；首次／compacting 送 full，內容變動送 delta，未變回 unchanged；direction 消失但 host_facts 仍在時送完整新區塊。

### 2.3 交回事實與顯示

- **`handoverFacts(ref)`：** 純讀 `solverCadences.get(ref)`（不呼叫 `cadenceFor`，不插入 Map）。`domain-solver` execution 回傳 `experimentsSinceHypothesis`（缺省 0）與 `hypothesisWritten`（缺省 false）；非 `domain-solver` 或未知 ref 同時省略兩欄。
- **`decisionFacts(e)`：** 僅當 `e.role === 'domain-solver'` **且**兩欄皆有定義時一起展開 `{ experimentsSinceHypothesis, hypothesisWritten }`（防角色與 ref 不一致的輸入夾帶 Solver 專屬欄位；合法零值與 false 保留）。非 `domain-solver`（含 recovery-critic、verifier、static-analyst、recon、engineer）省略。同步與背景交回共用既有 `decisionFacts(e)`。
- **`display.ts`：** `DecisionFacts` 增兩選填欄；新增 `directionCadenceToken`：僅當 `experimentsSinceHypothesis` 為非負安全整數且 `hypothesisWritten` 為 boolean 時輸出 `, experiments_since_hypothesis=<n>, hypothesis_written=<true|false>`；缺任一或非法值整組省略。插入於 `checkpointToken` 之後、`contextPressureToken` 之前；同步／背景／合成三路徑共用 `decisionLine`；不輸出建議或自由文字，`withoutDecisionFacts` 不變。

### 2.4 文件同步

- 新增本規格並於 `docs/superpowers/README.md` 加索引列。
- [V25 規格](2026-12-24-design-v25-direction-revisions-and-progress-cadence.md) §3.1 加 V26 註記：`state.cadence` 新增 `experiments_since_hypothesis`、`hypothesis_written`，並連到本規格。
- [V22 規格](2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md) §3 版本註記同步：cadence 5 欄，並涵蓋 Solver cadence、交回 `decisionFacts`、Coordinator／Critic `host_facts`、衍生版本與原始摘要的例外；checkpoint 設定鍵、`state.checkpoint` 與審計事件契約不變。

## 3. 精確改動清單

| 檔案 | 改動摘要 |
| --- | --- |
| `apps/launcher/src/control/types.ts` | `SolverCadence`／`SolverCadenceView` 新欄位；純型別 `ChallengeDirectionCounts`。 |
| `apps/launcher/src/control/solver-lifecycle.ts` | cadence 新計數；`noteSettledExperiment` 遞增；`noteWorkbookWrite(ref, slot)`（slot 必填）；`cadenceView` 5 欄；`handoverFacts` 純讀附兩欄；`cadenceFacts`／`checkpointFacts` 不變。 |
| `apps/launcher/src/control/process-recorder.ts` | `noteWorkbookWrite(execution, entry.slot)`。 |
| `apps/launcher/src/control/control-facts.ts` | `decisionFacts` 角色＋欄位雙重檢查後附兩欄；`hostFacts` 兩階段附加 `direction` 與 `omitted.direction`。 |
| `apps/opencode-plugin/src/display.ts` | `DecisionFacts` 新欄；`directionCadenceToken` 接入 `decisionLine`。 |
| 文件 | 新 V26 spec、V25／V22 註記、README 索引。 |
| 測試 | 新增／更新合成契約測試（§4）。 |

**不改動：** `control-service.ts`、`control/context/shared.ts`、`control/context/investigation.ts`、`control/context/coordinator.ts`、`control/context/static-analyst.ts`、`progress/audit-projection.ts`、`workbook.ts`（`workbookView`／`coordinatorView`／折疊）、`product/`、`config/`、`tests/manual/`、lint 基線。

## 4. 無模型契約測試清單（全合成 Fixture）

- **C1 cadence：** 初始 `0/0/false`；2 次有效實驗未寫 hypothesis → `experiments_since_hypothesis:2, hypothesis_written:false`；寫非 hypothesis slot 只清 workbook 計數；寫 hypotheses（open／supported／refuted／帶 supersedes）→ `0/true`；`slot:'refuted'` 取代舊 hypothesis 不歸零 hypothesis 計數。有效實驗含 timeout／非零 exit、`http.batch` 計一次；拒絕／全失敗批次／cancelled／failed_to_start／cleanup_unknown／遲到確認不計；resource-ledger 清理重報測試覆蓋。異序結算依實際結算時序；resume 新 ref 歸零；多題與他角色（含 Critic 誤用 Solver ref 的既有測試輸入）隔離。checkpoint 觸發後原始 `solver.checkpoint` detail 不得含任何新鍵。delta／version／unchanged／compacting／消失（只新欄位變動也要 delta；用合成生命週期固定時間與索引驅動）。`ProcessRecorder` 傳遞第二參數 `'hypotheses'`；hypotheses 重播前先結算一次確認重播不清計數。
- **C2 host_facts direction：** open（含缺省 status）、supported、refuted（依寫入驗證給 scope／premises）；answered／dropped／被 supersede 不計；缺 test、缺 prediction、兩者皆缺只計 1、空白／非字串視為缺（合成歷史列）；與 `stopReadiness` 的 `open_hypotheses`／`open_questions` 一致；12 條 open hypotheses／10 條 open questions 回報未裁切總數且 8K／12K 視圖不變；無 store 或 workbook 關閉省略且無 `omitted.direction`；三題方向統計壓力（固定具體形狀，含既有 blockers、`omitted.direction` 計數、基準恰好 1024 B、有／無舊 omitted、溢位退回 V18 基準；移除新鍵後與獨立固定的 V18 基準結構相等，V27 起不比鍵順序）；既有 `channels`／`blockers`／`challenges` 與 `omitted` 不變；Coordinator 與 Critic 兩角色、delta／unchanged／compacting；`context.presented` 摘要精確比對含 `omitted.direction` 與 bytes。
- **C3 decisionFacts／display：** `domain-solver` 首寫前（0 與 N）、寫非 hypothesis、寫 hypothesis、再做實驗、resume 皆正確；`decisionFacts` 純讀（Map 大小與審計不變）；非 `domain-solver`（含 critic 測試中複製 Solver ref 的 execution）與未知 ref 兩欄皆省略；Solver 指向非 Solver ref 反向案例。`syncText` 與 `completionText`（含 canonical synthetic fixture）輸出一致 token，位置正確、不進 JSON 區段；同步轉背景通知沿用首份快照（running 與最終值、重播快照）。缺任一欄、負數、小數、NaN、Infinity、超 MAX_SAFE_INTEGER、字串、自由文字標記 → 整組省略；保留原缺值輸出逐字元不變。

## 5. 既有測試影響

- `tests/contract/checkpoint-and-heavy-reasoning.test.ts` 的 V25 `cadence(...)` 精確 helper 補為 5 欄（原三欄三元組更新為預期的新五鍵值，不削弱）；另保留完全未配置時的行為。
- `tests/contract/solver-lifecycle.test.ts` 四處直接呼叫 `noteWorkbookWrite(ref)` 改傳 `'facts'`；其餘 `toMatchObject` 不受影響。
- `tests/contract/critic-review-and-reads.test.ts` 保留原 Critic 交回精確斷言，另斷言新兩鍵不存在。
- `tests/contract/context-and-output-bounds.test.ts`、`host-fact-visibility.test.ts` 既有形狀與 1024 B 斷言不改；新增案例另立。
- `tests/contract/process-recorder.test.ts` spy 另驗第二參數；`tests/contract/resource-ledger.test.ts` 已有清理重報覆蓋。
- `tests/contract/opencode-v2-plugin.test.ts` 新增 display token 測；`direction-revisions.test.ts`、`workbook-provenance-and-evidence.test.ts`、`critic-review-and-reads.test.ts` 等不受工作簿視圖影響。
- docs-lint／repo-boundaries 基線不變；新 spec 有狀態行、README 連結與有效相對連結。

## 6. 審計意見處置（Codex GPT 6.3 Astra）

| 項目 | 處置 |
| --- | --- |
| **B1** `decisionFacts(e)` 會對角色與 ref 不一致的輸入（如既有 Critic 測試複製 Solver ref）回傳 Solver 專屬欄位 | 已採納：展開兩欄前要求 `e.role === 'domain-solver'` 且兩欄皆有定義；保留 `handoverFacts` 宿主查核與純讀；§4 加入該 Critic 測試輸入與 Solver→非 Solver ref 反向案例。 |
| 非阻塞 1：不新增 `workbookTest` 匯出，直接以既有折疊後 `test`／`prediction` 檢查 | 已採納：§2.2 改直接檢查 `test`（字串且非空白）與 `prediction`（已由折疊正規化）。 |
| 非阻塞 2：`noteWorkbookWrite` slot 必填、更新舊呼叫、重播測試 | 已採納：§2.1／§4／§5。 |
| 非阻塞 4：容量測試固定具體形狀、補 1024 B 與舊 omitted 退回 | 已採納：§4 C2。 |
| 非阻塞 5：V22／V25 註記涵蓋 cadence、交回、host_facts、衍生版本與摘要；`context.presented` 摘要新增 `omitted.direction` | 已採納：§2.4／§4 C2。 |
| 非阻塞 6：交回 0/false 為當下快照、同步轉背景與重播沿用首份快照 | 已採納：§2.3／§4 C3。 |
| 非阻塞 7：納入 control-facts／process-recorder／resource-ledger／插件測試與合法配對、NaN/Infinity 直接測 formatter | 已採納：§4。 |

## 7. 驗收與未驗證

- 主控獨立驗收（2026-12-24）：`npm run typecheck` exit 0、`npm run build` exit 0、`npm test` 83 檔／2,607 項全過（V25 基線 2,572 項，新增 35 項；既有斷言僅依規格等值更新，無削弱，基線檔未改）。
- 驗收期間一次整跑在外部機器負載（load average 約 5–19，另有工作階段在同一倉庫執行測試）下出現 `job-tools-and-async.test.ts` 的時序偶發（`kills the grandchild with the process group on timeout`）；該檔單獨連跑 3 次全過，負載回落後整跑全過，與本規格改動無關，未修改該測試。
- 本次只做無模型契約驗證；真實模型解題收益未驗證；不改 `product/` 或任何題目執行資料。
