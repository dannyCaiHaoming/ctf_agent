# V26.2：首輪剩餘牆鐘過半且無候選之唯讀事實投影

**狀態（2026-12-24）：已實作並通過無模型驗收（84 檔／2,692 項、typecheck、build）；真實模型收益未驗證。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 本輪工程決策（Astra 2b）與 [V26 第 1 包規格](2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md)、[V25 規格](2026-12-24-design-v25-direction-revisions-and-progress-cadence.md)。只寫通用工程事實，不含題名、解法、payload、端點或單題指紋。
- **本次做：** ① 純函式判斷「讀取時（now）為本題第一次 `domain-solver` 派發，且距派發已過派發時剩餘牆鐘的一半」；② 僅在可確認無 active proposed candidate 且無同題 `package` 發布物時，以選填正向布林投影到 `state.cadence`（執行中）、`decisionFacts`（交回）與插件顯示。
- **Non-Goals：** 不改 V21 回合生命週期（`launch/run-loop.ts`、`run-lifecycle.ts`、`control-service.ts` 回合邏輯）；不寫定時器、不呼叫 `promptAsync`、不發新訊息或主動喚醒 coordinator；不改任何停損／閘門預設、`minDispatchRemainingMs`、profile 鍵；不改 `product/`、`config/`、`tests/manual/`、審計白名單、8K／12K 工作簿視圖、`host_facts` 1024 B、lint 基線。

## 1. Step 0 根源審查

1. **現象：** `control/solver-lifecycle.ts` `contextSnapshot()` 只有 `now`、`localStop`、`turn`、`closure`、選填 `checkpoint` 與 `cadence`（5 欄）；`control/control-facts.ts` `decisionFacts()` 無「首輪過半」事實；`display.ts` 無對應 token。coordinator 角色檔的早期分流規則沒有宿主事實可依。
2. **引入來源：** V21 宿主回合只在 root 結算、無 outstanding work 且連續兩次穩定 idle 後才開新回合（`launch/run-loop.ts:127-145`）；`dispatch-state.ts` 以插入順序保存所有派發、`turnExecution` 只篩唯一 running；V25 引入 `state.cadence`，V26 第 1 包擴為 5 欄並加交回事實。
3. **當時理由：** V21 避免 mid-child 並發喚醒與預算／取消競態；V22 以子會話層 opt-in checkpoint 承接。
4. **前提現況：** 子 execution 長跑時 coordinator 不會被喚醒；在不改生命週期的前提下，提供讀取時的唯讀正向事實，供 solver 當下看到、coordinator 於正常交回看到。
5. **補丁史：** 無任何先前補丁投影過半事實。
6. **替代方案：** (a) 唯讀事實投影（採用）；(b) host 跨越一半時注入 host 回合訊息喚醒 coordinator（2a，需另定 busy/idle、去重、通知消費、取消競態、預算與失敗回收，暫緩）；(c) 只寫提示詞（不採用）。**類別：設計方向錯誤（事實與投影位置不全）。**

## 2. 設計

### 2.1 純函式 `isFirstSolverTurnPastHalfway`（`control/execution-facts.ts`）

- 簽章：`isFirstSolverTurnPastHalfway(executions, execution, now, expiresAt): boolean`（`executions` 為 `Iterable<Execution>`；不查候選／發布物；不新增 control 分層依賴）。
- 條件：`execution.role === 'domain-solver'`、`challengeId` 為非空字串、`dispatchedAt`／`now`／`expiresAt`／`expiresAt - dispatchedAt` 皆有限數、`expiresAt > dispatchedAt`、`now >= dispatchedAt`；在 `executions` 中取同 `(run, challengeId)` 且 `role === 'domain-solver'` 的第一筆（派發記錄順序，含已失敗／取消／結束者）作為首次；要求 `first.ref === execution.ref` 且 `first.dispatchedAt === dispatchedAt`（防同 ref 時間衝突的合成輸入，不一致即省略）；最後 `now - dispatchedAt >= expiresAt - now`。
- 邊界：偶數半程等號成立；奇數半程向上取整（如 `S=1001`：`500` 為 false、`501` 為 true）；`now >= expiresAt` 且 `expiresAt > dispatchedAt` 時成立（正式投影與交回仍受既有存活／到期檢查限制）；缺值／非有限／倒置時間／早於派發／非首輪／角色與 ref 錯配／多題與多 run 隔離。
- 不以分鐘取整、profile 總時限或 token 推算。

### 2.2 候選與打包保守判斷（`control-facts.ts`）

- 新增唯讀方法 `firstTurnHalfElapsedNoCandidate(e, now, expiresAt = this.options.expiresAt): boolean`：先以 `dispatch().executionView.values()` 呼叫純函式；成立才查 `!hasCandidateOrPackageForChallenge(e.run, e.challengeId)`（沿用既有語義：缺題號／無 `experienceStore`／`workbook` 關閉／已存在 `kind === 'package'`／有 active proposed candidate 皆視為「不可確認無候選」而回 false；非 package 發布物不抑制；withdrawn 且無其他有效候選／package 時可恢復）。
- 完整流程一律使用 `this.options.expiresAt`；不改 `dispatch-state.ts`、`control-service.ts` 的存活與到期檢查。

### 2.3 執行中投影：`state.cadence` 選填正向布林

- `control/types.ts` `SolverCadenceView` 增選填 `first_turn_half_elapsed_no_candidate?: true`（非正向完全省略）。
- `SolverLifecycleDeps` 增選填查詢 `firstTurnHalfElapsedNoCandidate?(execution, now, expiresAt): boolean`；`control-service.ts` 在 `new SolverLifecycle({ ... })` 以箭頭函式延遲接線到 `this.controlFacts.firstTurnHalfElapsedNoCandidate`（`solver-lifecycle` 不直接匯入 `control-facts`；`ControlFacts` 保持同步、無可變欄位）；未注入時保守省略。
- `contextSnapshot()` 以同一 `now` 傳入 `cadenceView(turn, now)`，僅在查詢為 `true` 時附加該鍵；不加入 `cadenceFacts()`／`checkpointFacts()`，不外洩 `state.checkpoint` 與 `solver.checkpoint` 審計 detail。closure 期間只要仍有唯一 running `domain-solver` 仍投影；其他角色不出現。
- Delta：`state.cadence` 整包雜湊；跨過半程時 delta 帶含新鍵的完整 cadence；提案／打包後若清除，delta 帶回不含新鍵的 5 欄 cadence（合併即清除）；execution 結束由既有 `investigation.ts` 消失守衛強制 full。`shared.ts`／`investigation.ts` 無須改碼。

### 2.4 交回與顯示

- `ControlFacts.decisionFacts(e)` 於同一 `now` 計算 `firstTurnHalfElapsedNoCandidate(e, now)`，僅為 `true` 時展開選填 `firstTurnHalfElapsedNoCandidate?: true`；純讀（不建 cadence、不寫審計／Map／timer、不呼叫 `promptAsync`、不改回合或停止狀態）。語義為「讀取當下距首次派發已過半且當下無候選」；同 `messageID` 背景通知重播沿用首份快取快照；同步轉背景沿用當下 `running` 快照。
- `display.ts`：`DecisionFacts` 增選填 `firstTurnHalfElapsedNoCandidate?: boolean`；`firstTurnHalfElapsedToken` 僅接受嚴格 `=== true`，輸出 `, first_turn_half_elapsed_no_candidate=true`，置於 `directionCadenceToken` 之後、`contextPressureToken` 之前；同步／背景／合成三路徑共用 `decisionLine`；JSON 區段不含 `decisionFacts`；非法值與缺值整組省略且不回顯輸入。

### 2.5 文件同步

- 新增本規格（`2026-12-24-design-v26-2-first-turn-half-elapsed-fact.md`）與 README 索引列。
- [V22 規格](2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md) §3 版本註記、[V25 規格](2026-12-24-design-v25-direction-revisions-and-progress-cadence.md) §3.1 註記、[V26 第 1 包規格](2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md) §0／§2.1 加簡短互連：`state.cadence` 增選填正向布林，並涵蓋 `decisionFacts`、顯示與衍生 bytes／hash 例外；checkpoint 設定鍵、`state.checkpoint` 與審計事件契約不變。

## 3. 精確改動清單

| 檔案 | 改動摘要 |
| --- | --- |
| `apps/launcher/src/control/types.ts` | `SolverCadenceView` 新增選填 `first_turn_half_elapsed_no_candidate?: true`。 |
| `apps/launcher/src/control/execution-facts.ts` | 新增 `isFirstSolverTurnPastHalfway`（含同 ref 時間一致性守衛）。 |
| `apps/launcher/src/control/control-facts.ts` | 新增 `firstTurnHalfElapsedNoCandidate()`；`decisionFacts` 附選填正向欄位。 |
| `apps/launcher/src/control/solver-lifecycle.ts` | `SolverLifecycleDeps` 選填查詢；`contextSnapshot` 傳 `now`；`cadenceView(execution, now)` 附選填鍵。 |
| `apps/launcher/src/control-service.ts` | `new SolverLifecycle` 增 1 行延遲接線（不改回合邏輯與私有欄位）。 |
| `apps/opencode-plugin/src/display.ts` | `DecisionFacts` 新欄；`firstTurnHalfElapsedToken` 接入 `decisionLine`。 |
| 文件 | 新本規格、README 索引、V22／V25／V26 註記。 |
| 測試 | 合成契約測試（§4）。 |

**不改動：** `launch/run-loop.ts`、`run-lifecycle.ts`、`control/dispatch-state.ts`、`control/child-flows.ts`、`control/context/shared.ts`、`control/context/investigation.ts`、`control/context/coordinator.ts`、`control/context/static-analyst.ts`、`control/control-settings.ts`、`control/process-recorder.ts`、`control/resource-ledger.ts`、`progress/audit-projection.ts`、`workbook.ts`、`apps/opencode-plugin/src/controller.ts`、`product/`、`config/`、`tests/manual/`、lint 基線。

## 4. 無模型契約測試清單（全合成 Fixture）

- **半程與時間邊界：** 偶數（半程前 1 ms 省略／等號 true／後 1 ms true／到期與過期 true）、奇數（`1001`：500 省略、501 true；`1`：0 省略、1 true）、缺 `dispatchedAt`／`NaN`／`Infinity`、`expiresAt <= dispatchedAt`、`now < dispatchedAt`、非有限 `now`／`expiresAt`；反分鐘取整（3 分鐘期限在 `89_999` 與 `90_000` 兩時刻 `remaining_min`／`turn_elapsed_min` 相同但前者省略、後者 true）。
- **首次與隔離：** 先派他角色不搶首輪；第二次新派／`task_id` 實際續接（新 ref，保留 childID）／首次啟動失敗後次派皆非首輪；同 ref 時間不一致（宿主首筆缺 `dispatchedAt`、傳入副本帶有效時間）省略；角色與 ref 雙向錯配；多題與多 run 隔離（含同題異 run package）。
- **候選與打包：** 僅非 package 發布物（file/http/job/recon）不抑制；active proposed candidate（含缺 status 舊列，用 rawEntry）省略；雙提案只撤一筆仍省略、撤盡後恢復 true；同 `(run, challenge)` package 省略；缺 `experienceStore`／workbook 關閉／缺 challengeId省略。
- **執行中投影：** 凍結時間於建立 service 前（`T0`），派發後分別在 `T0+89_999` 與 `T0+90_000` 投影：後者 `version` 改變、`mode: 'delta'`、`payload.state` 精確為含新鍵的 6 欄 cadence；同時間重送 unchanged；`compacting` 回 full；提案／打包後 delta 精確回到 5 欄 cadence；execution 結束強制 full 且無 cadence；closure 期間仍為 true；`state.checkpoint` 與原始 `solver.checkpoint` detail 不含新欄；非 Solver 角色無 cadence；run 開始後延遲派發以派發時剩餘時間為分母。另納入 `solver-closure-and-stagnation.test.ts` 既有長時限／回填派發時間案例（只斷言 closure 不變，新鍵出現不影響）。
- **交回、背景與顯示：** 完整 service fixture（含 store、假時鐘、可監聽 `promptAsync`）：背景通知在半程前／後送達的讀取時值；同 `messageID` 重播沿用首份快照（半程前送達後在半程後重播仍省略；半程後送達後補寫候選再重播仍 true）；同步與升背景一致；三路徑（同步／背景／合成 fixture）輸出 `, first_turn_half_elapsed_no_candidate=true` 且位置正確、JSON 區段不含欄位、缺值逐字元不變、非法值（false／null／0／1／'true'／NaN／Infinity／物件／自由文字標記）省略且不回顯（NaN／Infinity 直接測 formatter）；純讀：連續查 `decisionFacts` 前後 `solverCadences`／`solverCheckpoints`／`solverClosures` 內容與審計不變；正反案例先斷言兩個投影均為 true，再檢查無新 `promptAsync`、無新 timer（監聽 setTimeout／setInterval）、`hostRoundEnd`／`lifecycleSnapshot`／`hasOutstandingWork`／`stopReason`／closure／checkpoint 不變。

## 5. 既有測試影響

- 既有 5 欄 `cadence` 精確斷言（`checkpoint-and-heavy-reasoning.test.ts`、`solver-lifecycle.test.ts`）：未注入／未過半時省略新鍵，原斷言維持；新增案例測 6 欄。
- `critic-review-and-reads.test.ts` 等 `decisionFacts` 精確斷言：缺新欄或非首輪／未過半時逐字不變。
- `solver-closure-and-stagnation.test.ts` 的 30 分鐘期限配 20 分鐘推進／回填 24 小時案例只斷言 closure，新鍵可能出現但不影響既有斷言；納入聚焦測試。
- `host-mechanical-hardening.test.ts` 背景／同步／升背景重播與 `async-dispatch-lifecycle.test.ts` 的 recon 既有場景改用新 fixture 另測，不改原斷言。
- `docs-lint`／`repo-boundaries` 基線不變。

## 6. 審計意見處置（Codex GPT 6.3 Astra，0 BLOCKER）

| 項目 | 處置 |
| --- | --- |
| 防禦同 ref 時間衝突（宿主首筆缺 `dispatchedAt`、傳入副本帶有效時間） | 已採納：純函式要求 `first.dispatchedAt === dispatchedAt`，不一致省略；§4 加反例。 |
| 測試須在建 service 前凍結 `T0` 再派發；另測 run 開始後延遲派發；用完整 service fixture 驗背景延遲、重播與純讀；負向檢查前先斷言正向 true；timer 監聽 setTimeout／setInterval | 已採納：§4 明確要求。 |
| 純讀範圍：比較 Map 內容與審計，不要求整條 `context.prepare` 流程零寫入（facade 會 drainRecordUpdates／刷新 closure） | 已採納：§4 限 `decisionFacts` 純讀與正向投影後的生命週期不變。 |
| 既有 `solver-closure-and-stagnation.test.ts` 長時限案例可能出現新鍵 | 已採納：§5 納入聚焦測試；不改其斷言。 |
| 文件註記須涵蓋 `state.cadence`、`decisionFacts`、顯示與 bytes／hash，保留舊驗收 | 已採納：§2.5。 |
| 定位勘誤與分層說明（`solver-lifecycle` 不匯入 `control-facts`；延遲箭頭注入） | 已採納：§2.3。 |

## 7. 驗收與未驗證

- 實作後執行 `npm run typecheck`、`npm run build`、`npm test`（含 docs-lint、repo-boundaries）；全綠且不調高任何基線。
- 本次只做無模型契約驗證；真實模型解題收益未驗證；不改 `product/` 或任何題目執行資料。
- 實作端驗證（2026-12-24）：`npm run typecheck` exit 0、`npm run build` exit 0、`npm test` 84 檔／2,692 項全過（實作前基線 83 檔／2,658 項，新增 34 項；既有斷言與基線檔未改）。先前整跑曾出現 `eval-diagnostics.test.ts` 比較兩個不同來源真實時間戳差 2 ms 的偶發失敗（該檔單獨連跑 3 次全過）與 `role-compression-and-dispatch.test.ts` 在外部負載下的偶發失敗（單獨 41/41 全過）；主控最終整跑 84 檔／2,692 項全過，兩者均未修改。
- 主控獨立驗收（2026-12-24）：`npm run typecheck` exit 0、`npm run build` exit 0、`npm test` exit 0（84 檔／2,692 項，含 docs-lint／repo-boundaries）；基線檔未改。
