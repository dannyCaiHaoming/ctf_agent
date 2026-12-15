# design v1 C／H：角色復核閉環與協調流程優化

**狀態（2026-12-15）：一二批已落地；C5 與 r18 A4／A5 已由 V8 承接閉合。**

本文是[核心 design v1](2026-10-22-ctf-agent-design-v1.md) C／H 的詳細子文件，承接[主張升級、證據出處與終態復核](2026-12-04-design-v1-claim-escalation-and-review-closure.md)、[Coordinator 角色檔去重審閱](../analysis/2026-11-19-coordinator-role-audit.md)與[角色維度解題流程優化分析與開源對照](../analysis/2026-12-04-role-workflow-optimization-and-oss-benchmark.md)，聚焦解題實驗流程、角色協作與宿主機械訊號，不涉及任何滲透利用方法或單題邏輯。

## 1. 核心決定與分批範圍

跨輪紀錄（`r6–r17`、`a1–a4`）顯示，角色鏈路的主要摩擦集中在 `recovery-critic`（審查對象未綁定、結構化視野不足、跨輪無連續性、參數重複訊號失真）與 `coordinator`（Critic 建議未拆成可追蹤問題、前提推翻時仍續接舊會話、角色檔膨脹、背景長回合無機械收回機制）。

**決定按兩批漸進落地，嚴守薄宿主與原生多 Agent 原則**：宿主只記錄與計算結構化身份、序號、雜湊與門檻狀態，不做自然語言解析、不判斷前提真偽、不自建求解迴圈、不擴大 Critic／Coordinator 執行權限。

| 批次 | 編號 | 核心能力 | 驗收方式 |
| --- | --- | --- | --- |
| **第一批** | C1–C3、M1–M4 | Critic 審查綁定 `(challenge, reviewed_ids)`、Critic 結構化視圖與 `method_index` 補齊、`criticHistory`＋`required_checks`、Coordinator 拆寫 `questions`／前提翻轉新建會話／角色檔去重／終態宿主清單、`strategy` 暫置選用 | 無模型契約與 8K 壓力測試 |
| **第二批** | C4、M5 | 結果雜湊停滯訊號（`stagnation`）＋ Solver 可配置機械 `closure`（連續相同結果或尾段保留時間線觸發，強制交回 Coordinator） | 無模型契約與執行生命週期測試 |
| **已承接（V8）** | C5 | 運行期 Critic 對已發布 ref 的去敏唯讀 `artifact.read` 與上下文 `critic_history`（1,536 B）自動投影 | 已由 [V8 規格](2026-12-15-design-v8-web-capability-and-legacy-closure.md) §2.3 實作並通過無模型契約驗收 |

## 2. 第一批設計：審查可追溯與協調閉環

### 2.1 C1：審查對象綁定 `(challenge, reviewed_ids)`

現行 `lastCriticSeq` 取全 run 最新一筆 Critic `progress.note` 之 `seq`，造成同題審 A 誤清 B、多題審 A 題誤清 B 題。

- **`progress.note` 擴充（`progress-ledger.ts`、`control-service.ts`、`apps/opencode-plugin/src/index.ts`）**：新增三個選填欄位，全部向後相容：
  - `challenge?: string`（非空字串，上限 128 字元；若 run 有配置 `challenges` 清單則核對為本 run 題目 ID）；
  - `reviewed_ids?: number[]`（正整數陣列，上限 32 個，去重升序）；
  - `required_checks?: string[]`（非空短字串陣列，上限 3 項，每項上限 160 字元，進審計與摘要前一律去敏）。
- **按題目與 ID 計算 `unreviewed_refutations` 與 `pre_critic_refs`**：
  - Critic 的一筆 `progress.note` 僅套用於同 `challenge`（或未填 `challenge` 的舊格式筆記）；明寫 `challenge: A` 的筆記絕不影響題目 B。
  - 計算某題 `unreviewed_refutations` 時：現行否定條目 `e`（`refuted` 或 `hypotheses(status='refuted')`）若其 `id` 出現在某筆適用該題、且 `seq >= entrySeq(e.id)` 的 Critic 筆記之 `reviewed_ids` 中，即視為已復核；若適用的 Critic 筆記**未提供** `reviewed_ids`，則沿用 `entrySeq(e.id) <= legacyCriticSeq` 回退規則。若 Critic 筆記顯式列出 `reviewed_ids: [A]`，同題更早但未列出的條目 `B` 仍保留於 `unreviewed_refutations`。
  - `pre_critic_refs` 改用同題適用之最新 Critic 筆記序號（不再跨題互串）。
  - `progress-ledger.ts` 的 `unreviewedRefutations` 與 `workbookExits` 採用完全一致的演算法。

### 2.2 C2：Critic 結構化視野與 `method_index` 補齊

不開放 `workspace` 或任意 `artifact` 讀權，先把工作簿已有結構資訊無損送進 Critic 完整列（Critic 視圖自 r22 起有獨立的 12,000 字元上限，見下；Coordinator 視圖維持 8,000 字元且完全不增肥）：

- **修訂來源外顯**：`WorkbookEntry`（`workbook.ts`）保留選填 `supersedes?: number`；Critic 完整列在條目存在 `supersedes` 時輸出 `supersedes_id`（特別讓 `facts → facts` 改口可被看見），短列與 Coordinator 視圖省略。
- **精簡 `tested` 前提摘要**：Critic 完整列對 `refuted`／`hypotheses(status='refuted')` 且含 `status === 'tested'` 前提者，輸出 `tested_premises`（最多 4 筆，每筆 `{ statement, ref_kinds }`，其中 `statement` 經雙重去敏並限 80 字元，`ref_kinds` 為該前提 `refs` 的機械分類）。此項取代[主張升級子設計 §3.3](2026-12-04-design-v1-claim-escalation-and-review-closure.md#33-gap-3tested-前提出處分類與-tested_non_exec_count)原「Critic 不含任何 `tested` 前提文字」之限制；短列與 Coordinator 視圖仍維持僅計數、不含原文。
- **Critic 視圖容量與單欄上限（r22 修訂）**：`coordinatorView` 的 `maxChars` 未顯式傳入時按角色取預設：Critic `CRITIC_MAX_CHARS = 12000`、Coordinator `COORDINATOR_MAX_CHARS = 8000`；呼叫端顯式數值優先，`coverage.max_chars` 回報實際上限。Critic 完整列的 `facts`/`refuted` `text` 與 `scope` 上限為 `CRITIC_LINE = 300`（等於入庫 `WORKBOOK_TEXT_MAX`；r22 前為 200），`closed_questions` 正文為 `CRITIC_CLOSED_QUESTION_LINE = 200`（原沿用 120）；Coordinator 維持 `COORDINATOR_LINE = 120`。截斷一律按 Unicode code point 經 `clip()` 計算，不切開 4-byte 字元的代理對；入庫後去敏佔位符可使正文超過 300 code points，此時仍截斷並記進 `truncated_ids`。總容量壓縮與保護條目邏輯不變。
- **Critic 短列（r22）**：Critic 的短列在 Coordinator 短列欄位（`id`、`role`、`status`、`has_test`、`evidence_refs`、前提計數、`tested_non_exec_count`、`pre_critic_refs`）之外，對非 `candidate` 條目附單行化後最多 80 code points 的 `text` 前綴（超長為 79 + `…`）與 `truncated: true`，原有 `scope` 時附 `scope_truncated: true`；`candidate` 在完整列、短列與 delta 中一律無原文。Coordinator 短列仍無 `text`。同 id 由完整列壓為短列時，delta 以 `upserted` 整列取代（舊 `scope`、`tested_premises` 不殘留）；`closed_questions` 屬題目標頭，題目折疊時原展開條目 id 進入 `removed`。
- **注入 `method_index`**：`control-service.ts` 的 `prepareCoordinatorContext` 同步為 `recovery-critic` 注入既有 `method_index`（與 Coordinator 同口徑），讓 Critic 診斷 `capabilityGap: skill/reference` 時能對照本 run 實際安裝的方法清單。

### 2.3 C3：跨次審查歷史與禁止條件式預准停止

- **`progress.read` 新增 `criticHistory`**：`progressDigest` 保留既有 `latestCritic`／`latestDecision`，另增 `criticHistory`（每題最近 4 筆 Critic `progress.note` 精簡紀錄，含 `seq`、`at`、`challenge`、`stage`、`route`、`summary`、`blocker`、`nextAction`、`reviewed_ids`、`required_checks`）。每題各自保留，無 `challenge` 的舊格式筆記另成一組，合併後按 `seq` 升序；多題並跑時一題的筆記不擠掉另一題。
- **`recovery-critic.md` 契約更新**：
  - 每次審查先讀 `criticHistory`，核對前次 `required_checks` 是否已被關閉或被漏做；檢查 `supersedes_id`（特別是 `facts` 改口）與 `tested_premises`；
  - 呼叫 `ctf_progress_note` 時填入 `challenge` 與本次實際審核的 `reviewed_ids`，建議 `redirect` 時以 `required_checks`（最多 3 條）寫明具體可驗證動作；
  - 禁止在 `redirect` 內預先批准「若下一步無結果即可停止」，任何新寫出的否定條目須依新證據獨立審核。

### 2.4 M1–M4：Coordinator 流程與終態口徑

- **M1（`redirect` 轉工作簿問題）**：`coordinator.md` 明定採納 Critic `redirect`（含 `required_checks`）時，逐條以 `ctf_recon_note({ challenge, slot: "questions", text })` 建卡再派單，避免多子項在散文派單中被下游做一漏一。
- **M2（續接 vs 新建分流）**：`coordinator.md` 明定前提未翻或局部腳本修錯時預設續接 `task_id`；當 Critic 推翻核心前提或要求換軸驗證時，強制新建 Solver 會話從更新後工作簿冷啟動，避免舊上下文錨定。
- **M3（去重瘦身與停止規則校正）**：落地[Coordinator 角色檔去重審閱](../analysis/2026-11-19-coordinator-role-audit.md) A1–A5（合併 `capabilityGap`、ref 不重抄、收攏停止規則、精簡 oracle-first 條件描述）與 B1–B2（以「下一個具體判別步驟能否在 `remaining_min` 內完成」替代歷史整輪耗時估計；派單直接引用過時條目 ID 要求取代）；明禁以先前 Critic 的條件式語句繞過非空 `unreviewed_refutations`。
- **M4（終態事實交由宿主呈現）**：`progress-ledger.ts` 的 `progress.md` 終態證據增列機械摘要——現行 open `questions`／open `hypotheses`／`proposed` 候選條目 ID、歷史 `hypotheses.test` 寫入總數（與現行數並陳，防止被取代後誤計為 0），以及 Critic／Coordinator 筆記呈現 `challenge`、`reviewed_ids`、`required_checks`。`coordinator.md` 同步明確最終報告聚焦停止理由與未知項，不手抄或覆寫宿主工作簿終態。
- **其他角色對齊**：`domain-solver.md` 補記「以 `supersedes` 收窄先前 `facts` 不等同證明反向全量成立」；`recon.md` 重申 `facts` 僅寫直接觀察到的局部事實與 `scope`；`strategy` 維持 9 角色配置契約不動、定位為「暫置選用、預設不派發」（未來若啟用須先補唯讀工作簿注入）。

## 3. 第二批設計：機械停滯訊號與 Solver 階段交回

借鑑 BreachWeave 旁路狀態約束與 VulnClaw `same_as` 輸出去重思路，在不引入第二套 LLM 迴圈的前提下，於宿主層補上純機械的「無進展偵測」與「可配置交回」：

### 3.1 C4：結果導向的停滯訊號（`stagnation`）

- **機械結果指紋（`outcomeFingerprint`）**：`control-service.ts` 在 `tool.settled` 寫入審計時，依已捕獲的去敏結構化欄位計算短雜湊 `outcomeFingerprint`（不保存原文或秘密）：
  - `http.request`：`result` + HTTP `status` + `bodySha256`（或錯誤類別）；
  - `job.run`：`result` + `state` + `exitCode` + `signal` + stdout/stderr 已保存位元組長度與預覽雜湊（若有）；
  - 其他工具：`result` + 拒絕／錯誤類別。
- **`progressDigest.stagnation`（`progress-ledger.ts`）**：保留既有 `repeated`（向後相容），新增按題目計算的 `stagnation` 陣列，每題包含：
  - `challenge`、`consecutiveSameOutcome`（最近一次執行起算，同題連續相同 `(tool, outcomeFingerprint)` 的次數）、`lastRepeatedTool`、`toolsSinceWorkbookChange`（最近一次 `workbook.entry` 或 `artifact.published` 之後累計的 `http.request`／`job.run` 次數）、`closuresSinceReview`（r23 新增：自最近一次適用該題的 `recovery-critic` `progress.note`〔先於 `event.challenge` 過濾處理，支援省略 `challenge` 的舊格式與跨題隔離〕或登記新候選〔`workbook.entry` 且 `facts.slot === 'candidate'`、`facts.status` 為 `undefined` 或 `'proposed'`，`withdrawn` 不歸零〕以來，該題累計的探索中斷型 `solver.closure` 次數，排除 `time_reserve`），以及出現 ≥ 2 次的前 5 組 `(tool, outcomeFingerprint)` 摘要。
  - `progress.md`「停滯／重複訊號」一節同步呈現 `stagnation` 事實（純 closure 無工具結果指紋時明確寫「無工具結果指紋」，不印「最近連續相同結果 0 次」）；`ctf_progress_read` 工具說明列出該欄位並註明它只是機械訊號，`coordinator.md` 將其列入派 Critic 的評估訊號。

### 3.2 M5：推廣機械 `closure` 至 `domain-solver`

沿用 `control-service.ts` 已驗證的 Recon `closure` 機制（`ReconTurns` / `checkReconTool`），新增對 `domain-solver` 的可選機械 `closure` 控制（未配置門檻時預設不啟用，確保既有測試零破壞）：

- **配置欄位（`budget`）**：
  - `solverStagnationThreshold?: number`（正整數，例如 `>= 3`）：同一次 `domain-solver` execution 內，連續相同 `(tool, outcomeFingerprint)` 達到門檻時切入 `closure`；出現不同結果指紋、成功寫入工作簿條目或發布新 `artifact`（不同 `sha256`）時歸零。
  - `solverClosureReserveMs?: number`（正整數毫秒）：距 `expiresAt` 剩餘時間小於等於此保留量時，執行中 `domain-solver` 切入 `closure`，替 Coordinator 保留 Critic／Engineer／Verifier 的尾段處理時間。
  - `solverClosureNoCandidateReserveMs?: number`（r27，正整數毫秒，必須同時設定 `solverClosureReserveMs` 且不大於它）：只在 execution 仍為 `exploration` 時評估。該題本 run 已發布 `package`，或工作簿有現行 `proposed`（含省略 `status`）`candidate` 時沿用完整 `solverClosureReserveMs`；兩者皆無時改用此較小保留量，觸發條件為 `remainingMs <= effectiveReserve`，`solver.closure` 的 `reserveMs` 記錄實際採用值。普通 `artifact`、其他 run 或其他題的 `package`、`withdrawn` 候選都不計入；缺 `challengeId`、無 `experienceStore` 或 `context.workbook` 關閉時資料來源未知，保守沿用完整保留量。進入 `closure` 後不因撤回候選重開同一 execution，新 execution 按當下狀態重新判定。未設定此欄位時行為與 M5 原契約一致。`loadReleaseProfile`、`ControlService` 建構子與 `config/release-profile.schema.json`（`dependentRequired`）三個入口同步校驗；「不大於完整保留量」是跨欄位規則，只由前兩者檢查。
- **行為契約**：
  - 進入 `closure` 時記錄一筆審計事件 `solver.closure`（歸入帳本 `budget` 類，含 `trigger`、`challengeId` 與觸發數值）；
  - `closure` 狀態下拒絕新探索呼叫（`http.request`、`job.run`、`callback.create`），返回明確拒絕訊息指示發布必要材料、更新工作簿並交回 Coordinator；其餘唯讀／收尾與交回工具照常可用；`closure` 狀態按 execution 獨立表保存，不改動 `executionSnapshot` 結構，新一次 dispatch 重置為 `exploration`；
  - 僅在配置任一門檻時透過既有 `state.closure` 向 Solver 呈現 `{ state: 'exploration' | 'closure', reason, stop: null, run_stop }`（未配置門檻時維持原 `{ state: null, stop: null, run_stop }`，不影響關閉時的上下文）；兩欄位同步接入 `releaseProfile.ts` 與 `launch.ts` 以便從設定檔啟用。
  - `coordinator.md`「有界回合」：Solver 因 `solver closure` 交回時，`stagnation` 觸發先評估 Recovery Critic 或換路，不原樣續派；`time_reserve` 觸發優先收尾打包／送驗或評估收束。

### 3.3 r18 實測暴露的護欄與角色對齊

一次真實 run 暴露四處角色契約與實際用法不一致，均以小修對齊，不新增工具或權限：

- **無候選不派 Engineer**：Engineer 只在工作簿已有 `proposed` 候選時整理打包；解包、掃描、讀碼與調查派 Recon 或 Domain Solver。工作簿啟用時宿主拒絕無候選的 Engineer 宣告；Engineer 被分派卻沒有候選時立即交回缺口，不自行探索（`coordinator.md`、`engineer.md`）。
- **Solver 可接手 Recon 假設**：Domain Solver 可用新的 `hypotheses` 或 `refuted` 條目以 `supersedes` 取代 Recon 的現行 `hypotheses`，Coordinator 不必為關閉假設重派 Recon；其他跨角色取代規則不變（`product/AGENTS.md`、`domain-solver.md`、`coordinator.md`）。
- **實驗前提直接引用執行捕獲**：實驗得出的 `tested` 前提直接發布並引用對應 `job`（stdout／stderr）或 `http` 的 ref，不把結果抄成 `work/` 筆記再以 `file` 發布，避免稀釋 `tested_non_exec_count`；`file` 只用於原始靜態檔案、導出的反組譯或無法由單一執行捕獲表達的衍生資料（`product/AGENTS.md`、`domain-solver.md`）。
- **Critic 區分 API 層與執行期驗證實作**：約束來源審計中，讀到 API 或封裝庫層源碼不等於核對了實際執行檢查並拋出拒絕例外的驗證實作；單點修改被拒只證明該點受檢，不證明多層或非頭部結構全量覆蓋（`recovery-critic.md`）。

這四項只改角色契約與宿主宣告檢查，行為效果待授權真實 run 觀察。

### 3.4 r20 收口：模型呼叫 closure、redirect 後新會話與停止前非阻斷提醒

結論：M5 增加按模型呼叫次數的觸發；M2 的「redirect 後新建 Solver」由宿主強制；M1／M3 的停止前復核改為宿主非阻斷 `warnings` 加可審計的 `skip_review_reason`，仍不阻斷 `stop_and_report`（§4）。

- **`solverClosureAfterModelCalls`（M5 第三觸發）**：`budget` 選填安全整數 `>= 1`，未配置為 OFF；`releaseProfile.ts` 白名單與驗證、`launch.ts` 透傳。`admit()` 在同一 execution 的 `modelCalls` 累加後達到 N 即記 `solver.closure`（`trigger: 'turn_model_calls'`、`modelCalls`、`closureAfterModelCalls`，帳本白名單同步）。第 N 次呼叫本身已獲准入，之後新探索工具以既有 `solver closure` 訊息拒絕，發布、工作簿、讀取與交回照常；新 execution（新派單或續接）重置為 `exploration`。`state.closure` 顯示條件納入此欄位。
- **redirect 後拒絕續接舊 Solver（M2 宿主化）**：`registerDispatch` 續接 `domain-solver` 時，以審計序號比較該題最新 Coordinator `redirect` note 與子會話建立序號（優先其 `dispatch.register`，無則其 `bind`；皆無不擋）。無 `challenge` 的舊格式 redirect 只在單題 run 適用；Critic 的 `redirect` 只是建議，不鎖。拒絕訊息 `denied: dispatch: domain-solver session predates latest redirect. dispatch a fresh domain-solver without task_id`（111 字元，低於 plugin 200 字元透傳上限）。`continue` 與 redirect 後新建的會話照常續接。
- **`skip_review_reason` 與非阻斷 `warnings`（M1／M3）**：`progress.note` 選填 `skip_review_reason`（trim 後 1–300 字元，否則 `denied: invalid skip_review_reason`），寫入審計前去敏，`progress.md` 的 Coordinator 決策行呈現「跳過復核理由」。僅 Coordinator 且工作簿啟用時計算 `warnings`，note 永遠照收：
  - `stop_and_report` 未填理由：指定題（未填 `challenge` 則逐題）的 `target_unreachable` 非 active 時列出 `unreviewed_refutations`；有 `proposed` 候選時列出候選 id。
  - `redirect` 帶 `challenge` 與 `required_checks`：該題最新適用 Critic note 之後沒有 Coordinator `questions` 條目時，提醒逐條以 `ctf_recon_note` 建卡。
- **角色對齊**：`coordinator.md` 補 `method_index` 的 `[refs: ...]` 點名、`ctf_recon_note` 建卡、redirect 後新會話、Critic 不與活躍 Solver 並行、停止前 `skip_review_reason`／`warnings` 處置；`domain-solver.md` 補空工作簿首輪先沉澱、多層約束 `scope` 寫明實測位置、批量工具超時改輕量解析；`recovery-critic.md` 補「`ref_kinds` 含 `job` 不足以支持全量約束，單點負向外推全量判過度外推」。

### 3.5 r21 補充：長 RPC 保活、assign 時的 reference 提示與停止前提醒擴充

結論：只補傳輸保活、決策點提示與非阻斷提醒；`context.prepare` 的 `delta` 結構、M2 只綁 Coordinator `redirect`、`proposed` 候選檢查不受 `target_unreachable` 抑制均不變。

- **長 RPC keepalive**：`startControlRpc(handler, {heartbeatIntervalMs})`（預設 30,000 ms，正整數）。只在請求帶 `x-ctf-heartbeat: 1` 時啟用：handler 超過一個間隔未完成即先回 HTTP 200 並每間隔寫 `\n`（JSON 前導空白），結束時以 `{ result }` 或 `{ error }` 收尾；首個間隔內完成維持原 200／403。`finally`、`close`、`aborted` 與 `close()` 都清除計時器，終結後不再寫入。plugin 在有效逾時 `> 60,000` ms 時附此標頭；讀 body 失敗且 `signal`／逾時已中止時回 `denied: control unavailable`，其餘仍是 `denied: control reply`。Node `requestTimeout`／`headersTimeout` 不動。
- **`challenge.assign` 回傳 `undelivered_skill_refs`**：僅 `role: "domain-solver"`、`methodIndex`、`skillReferences`、`workbook` 皆啟用、該題已有現行工作簿條目，且審計中該題尚無帶 `skill_references` 的 `context.presented` 時，列出已安裝 reference（`名稱 — 用途說明`，無說明只列名稱）。宣告提交仍在佇列內同步完成，只有讀已安裝 Skill 移到佇列外；任一工作角色送達過一次即不再附帶，按題隔離（r24 起改為差集與階段重觸發，見 §3.7）。
- **停止前提醒擴充（M1／M3）**：`stop_and_report` 未填 `skip_review_reason` 且該題 `target_unreachable` 非 active 時，另列 open `hypotheses` id，以及該題最新適用 Critic note 之後由 `recon`／`domain-solver` 寫入的現行 `facts`／`hypotheses` id；仍不拒收 note。
- **角色對齊**：`coordinator.md` 的 `## 分派` 核對 `undelivered_skill_refs` 並於 `task`（含續接）點名 reference 檔名，採納 redirect 時先記 `route="redirect"` note 再建卡並新建 Solver；`domain-solver.md` 補「單一元素／位置被拒不排除整類路線、定期最小目標端驗證」；`recovery-critic.md` 補對應的 `redirect` 判斷。

### 3.6 r22 補充：Critic 視圖放寬與兩條非阻斷提醒（r28 補無 Critic 停止提醒）

結論：只放寬 Critic 視圖投影、補兩條非阻斷 `warnings` 與一條通用判斷原則；`stop_and_report` 仍不被拒，`undelivered_skill_refs`（r22 當時；r24 擴充見 §3.7）、`coordinator.md` 與 Skill 參考檔不變。

- **Critic 視圖放寬**：見 §2.2（`CRITIC_MAX_CHARS = 12000`、`CRITIC_LINE = 300`、`CRITIC_CLOSED_QUESTION_LINE = 200`、短列 80 字元前綴與候選無原文）。動機是 Critic 原 200 字元單欄與 8,000 字元總量會截斷否定條目的範圍說明；投影截斷與後續停止決策之間的關係屬投影觀察，歸因待真實 run 驗證。
- **`refuted` 缺 `scope` 提醒**：`recordWorkbookEntry` 回傳 `{ warnings }`。否定條目（`refuted`，或 `hypotheses` 的 `status: "refuted"`，含經 `supersedes` 寫入者）自身無非空白 `scope` 時，`recon.note` 回覆附 `MISSING_REFUTATION_SCOPE_WARNING`；與既有 `FILE_LAUNDERING_WARNING` 並存時後者在前。新列不繼承被取代列的 `scope`；無提醒時回覆不帶 `warnings` 鍵。非字串或超長 `scope` 仍由入庫檢查拒絕。
- **`stop_and_report` open `questions` 提醒**：未填 `skip_review_reason` 且該題 `target_unreachable` 非 active 時，另列任一作者的 open `questions` id（`status` 缺省視為 open）；只有以 `supersedes` 改為 `answered`／`dropped` 才消除，Critic 審查不關閉問題。`proposed` 候選提醒不受 `target_unreachable` 抑制；Critic 後新條目提醒仍只掃 `recon`／`domain-solver` 的 `facts`／`hypotheses`。
- **r28 無 Critic 停止提醒（補齊對稱分支）**：同一停止條件下（未填 `skip_review_reason`、該題 `target_unreachable` 非 active），該題找不到適用的 Critic note（`auditProvenance` 的 `lastCriticSeq` 為空；適用口徑同 `criticReviewApplies`：具名只對該題、無 `challenge` 舊格式對全部題）時，`coordinatorNoteWarnings` 列出該題 `recon`／`domain-solver` 寫入的現行 `facts`／`hypotheses`（含經 `supersedes` 改為 `supported` 者），訊息為 `<challenge>: no applicable recovery-critic note yet for workbook entries [ids] — dispatch recovery-critic before stopping, or set skip_review_reason`。此前此情形只有 Critic 後新條目分支，`lastCriticSeq` 為空時不提醒。空工作簿、只有 Coordinator `questions` 或只有獨立 `refuted` 不觸發；同一 id 可同時出現在 open 假設或 `unreviewed_refutations` 提醒中，代表兩個獨立條件，不可相加計數。`coordinator.md` 的 `## 停止前` 補一句：Critic 復核只讀工作簿與帳本、不做題內實驗，目標未標記不可達、本題尚無 Critic 復核且剩餘時間夠一次復核時不以「時間不足」填 `skip_review_reason`，未經復核的 `capabilityGap` 不單獨作為提前停止理由；`recovery-critic.md` 不動。「結束前至少完成一次 Critic 復核」屬待授權真實 run 驗證的假設（觀察分母：目標未標記不可達、進入收束考慮時 `remaining_min >= 5` 的 run）。
- **角色對齊**：`domain-solver.md` 的 `## 判別實驗優先` 補「區分驗證器實測條件與推論附加前提；本地動態測試超時或缺少可核對輸出時以獨立副作用觀測區分阻塞與已觸發，未區分前記為未確定」，`## 工作簿` 補 `refuted` 填 `scope` 與 `warnings` 的處置（已寫入，補齊或記錄缺口，不重送）；`recovery-critic.md` 的 `## 判斷方法` 補對應審計原則，`required_checks` 只納入有證據支撐的篩選條件。

### 3.7 r24 擴充：`undelivered_skill_refs` 差集與階段重觸發

結論：擴充 §3.5 的 `undelivered_skill_refs` 契約——由「該題任一投影送達過即永不再附帶、列出全部已安裝 reference」改為「按題計算已呈現檔案的差集，並在工作簿形成後與每次轉向後重新判斷」。仍是純宿主審計序號計算，不改角色檔與 Skill 檔，宣告提交與回覆形狀不變。

- **前置條件不變**：僅 `role: "domain-solver"`、`methodIndex`／`skillReferences`／`workbook` 皆啟用、存在 `experienceStore`，且該題已有現行工作簿條目。
- **已送達檔案鍵**：只掃該題 `allow` 的 `context.presented`；`skill_references.files` 中的字串鍵（`skill/ref.md`）累入集合，出現新鍵才推進「最近新檔送達序號」。`files: []`（首檔即超 `SKILL_REFERENCES_MAX_BYTES`，僅列 `remaining`）與重複鍵不推進；缺 `files` 陣列的舊紀錄視為檔名未知的送達，推進「最近未知區塊序號」但不入集合。兩者取較大者為實質送達序號。`context.prepare` 未呈現不計。
- **觸發判據（任一成立即附帶）**：(a) 從無實質送達；(b) 首筆可見 `workbook.entry`（`allow` 且 `detail.challenge` 為該題）存在，且實質送達全早於它——直接寫 `ExperienceStore` 不產生審計紀錄，此時首筆序號為空、(b) 不成立，絕不以 0 代替；(c) 最近一次適用的 Critic `progress.note` 或 Coordinator `route: "redirect"` 之後沒有新檔送達。
- **適用口徑**：Critic note 沿用 `criticReviewApplies`（具名只對該題、無 `challenge` 對全部題）；Coordinator `redirect` 與 M2（§3.4 redirect 後拒絕續接舊 Solver）共用 `coordinatorRedirectApplies`：具名只對該題，無 `challenge` 只在單題 run 適用。`challenge: null` 等非法歷史值對兩者都不匹配，不當通配。
- **差集與容錯**：以完整鍵 `skill/ref.md` 過濾已安裝 reference（同基名、不同 Skill 分開計），格式仍為 `名稱 — 用途說明`／`名稱`。差集為空、或讀已安裝 Skill 失敗（折成空清單）時不帶 `undelivered_skill_refs` 鍵；已提交的宣告照常回傳 `{ challenge, version? }`。
- **證據等級邊界**：上述只保證宿主按審計序號機械計算；「工作簿形成後或轉向後重新點名 reference 能改善 Solver 取用」屬待真實 run 驗證的假設，`files` 只代表投影已呈現，不代表模型已採用。

## 4. 不做的事與待決候選

- **不做**：不新增自由文字關鍵字解析；不因 `unreviewed_refutations` 或 `stagnation` 在宿主強行阻斷 `stop_and_report`；不給 Critic／Coordinator 新增網路、job 或工作區寫入權限；不刪除 `strategy` 角色定義檔（避免破壞既有 9 角色權限測試）；不引入任何題目專屬規則或滲透利用指引。
- **未定候選（C5）**：運行期 Critic 對工作簿已引用 ref 的有界唯讀 `ctf_artifact_read`。待第一、二批在授權真實 run 觀察效果後，若仍出現「摘要失真導致誤判」，再單獨立項做單變量對照。

## 5. 驗收結果與待驗證邊界

- **實作落點**：
  - 第一批（C1–C3、M1–M4）：`apps/launcher/src/progress-ledger.ts`（`validateProgressNote`、`isRefutationReviewed` 共用判斷、`criticHistory`、`open_ids` 與歷史 `hypotheses_test_writes` 終態統計）、`apps/launcher/src/control-service.ts`（`challenge` 核對、按題 `auditProvenance`、Critic `method_index` 注入）、`apps/launcher/src/workbook.ts`（`supersedes_id`、精簡 `tested_premises`、`CRITIC_LINE = 200`）、`apps/opencode-plugin/src/index.ts`（`progress.note` schema 與說明）、`product/opencode/agents/{coordinator,recovery-critic,domain-solver,recon}.md`；其中顯式傳入 `reviewed_ids: []` 視為「未審任何條目」，不回退舊序號清空規則。
  - 第二批（C4、M5）：`apps/launcher/src/job-tools.ts`（`streamDigests` 僅回傳輸出雜湊）、`apps/launcher/src/control-service.ts`（`tool.settled` 的 `outcomeFingerprint`、可選 `solverStagnationThreshold`／`solverClosureReserveMs` 與按 execution 維護的 `solver.closure`）、`apps/launcher/src/progress-ledger.ts`（`progressDigest.stagnation`、`solver.closure` 投影與 `progress.md` 渲染）、`apps/cli/src/composition/releaseProfile.ts` 與 `apps/launcher/src/launch.ts`（設定檔白名單與傳遞）。
- **無模型契約驗收（2026-12-04 全部通過）**：
  - `npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**63 檔／1,032 項通過，0 失敗**），含新增 `tests/contract/role-review-closure.test.ts`（7 項，含多題 `criticHistory` 互不擠出與 4-byte 字元截斷邊界）與 `tests/contract/solver-stagnation-closure.test.ts`（8 項，含 `loadReleaseProfile` 欄位驗證）。
  - **8K 最壞壓力實測**：雙題滿載下 Critic 視圖 **7,956 字元**、Coordinator 視圖 **7,619 字元**，均 ≤ 8,000 字元且零 `capacity_shortfall`。
  - 既有 `opencode.json` 權限與既有 61 份契約測試（除 4 處配合 C2 新契約同步調整的舊斷言）全數維持綠燈。
- **r20 收口（§3.4）無模型契約驗收（2026-12-05 全部通過）**：`npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**64 檔／1,065 項通過，0 失敗**）；`solver-stagnation-closure.test.ts` 增至 10 項（`solverClosureAfterModelCalls` N=1／N=2、新 execution 重置、`progress.jsonl` 欄位、建構與 `loadReleaseProfile` 無效值拒絕），`role-review-closure.test.ts` 增至 17 項（`skip_review_reason` 邊界與去敏、停止前／redirect 建卡 `warnings` 與 `target_unreachable` 抑制、多題逐題提示、redirect 後續接拒絕的單題／多題隔離、先登記後 redirect 再綁定、`continue` 與 Critic 單獨 redirect 不鎖）。
- **r21 補充（§3.5）無模型契約驗收（2026-12-05）**：新增 `tests/contract/r21-rpc-keepalive-and-decision-hints.test.ts`（15 項：heartbeat 長成功／長拒絕／首間隔內原行為／無標頭 403／plugin 標頭門檻與前導換行解析／plugin 中止回 `control unavailable`／client 中止與 `close()` 無殘留計時器；`undelivered_skill_refs` 空工作簿、非 solver、送達後停止、跨題隔離與設定關閉；open 假設、Critic 後新條目、`skip_review_reason` 與 `target_unreachable` 抑制）。`coordinator.md` 5,280 bytes。
- **r22 補充（§3.6）無模型契約驗收（2026-12-05）**：`npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**66 檔／1,087 項通過，0 失敗**）。新增 `tests/contract/r22-critic-view-and-warnings.test.ts`（7 項：單題槽位上限內零短列、顯式 `maxChars` 優先、Critic 短列前綴／`has_test`／`scope_truncated` 與候選無原文（含 delta）、完整列→短列與 `closed_questions` 標頭變更及題目折疊的 delta 重建、`refuted` 缺 `scope` 提醒（含 `supersedes` 與洗白提醒先後）、open `questions` 提醒（各作者、Critic 審查不消除、`target_unreachable` 與 `skip_review_reason` 抑制、多題隔離））；`role-review-closure`、`workbook`、`role-compression-deterministic`、`r21-rpc-keepalive-and-decision-hints` 的既有斷言按新上限與新提醒遷移，原 fixture 保留。`coordinator.md` 仍為 5,280 bytes。
  - **r22 壓力實測**（工作簿 JSON 字元數）：雙題滿載 Critic **11,845**（≤ 12,000；X 折疊、短列 35、省略 38、零 `capacity_shortfall`）、Coordinator **7,771**（≤ 8,000；X 折疊、短列 73、省略 0、截斷 96）；單題滿載 Critic **11,834**（未折疊、短列 21、省略 0）、Coordinator **7,842**（短列 7、省略 0）；單題槽位上限內（14 筆 280 字 `facts`、3 筆否定、6 筆 180 字關閉問題）Critic **9,263**，零短列、零截斷。上方 7,956／7,619 為 r22 前 8,000 字元上限下的歷史量測。
- **r23 補充（§3.1 `closuresSinceReview` 與通用構建參考檔）無模型契約驗收（2026-12-05）**：`npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**66 檔／1,088 項通過，0 失敗**）。`solver-stagnation-closure.test.ts` 增至 11 項（覆蓋 `closuresSinceReview` 累加、`time_reserve` 排除、指定題與無 `challenge` 舊格式 Critic 歸零、候選 `proposed`/省略歸零與 `withdrawn` 不歸零、純 closure 無結果指紋之 `progress.md` 分支與 JSONL 頂層 `challenge`）；`coordinator.md` 5,311 bytes，`domain-solver.md`／`recovery-critic.md` 不動。
- **r24 擴充（§3.7 `undelivered_skill_refs` 差集與階段重觸發）無模型契約驗收（2026-12-05）**：`npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**67 檔／1,101 項通過，0 失敗**）。落點 `apps/launcher/src/control-service.ts`（`skillRefsHintState` 取代 `skillRefsUndelivered`、`undeliveredSkillRefs(deliveredFiles)` 差集、`coordinatorRedirectApplies` 由 M2 `solverPredatesRedirect` 共用）。新增 `tests/contract/r24-undelivered-skill-refs-retrigger.test.ts`（13 項：同基名跨 Skill 鍵、`files: []` 與重複鍵不推進、缺 `files` 舊紀錄、真實呈現路徑與 prepare 未呈現；宿主 `recon.note`／直寫 store／混合三種工作簿來源；Critic 具名／無名與 `redirect` 路線、Coordinator 具名／單題無名／雙題無名 `redirect`、`challenge: null` 不通配；讀已安裝 Skill 失敗仍提交、差集為空不帶鍵）。既有 r21／M2 斷言未改動即通過；移除判據 (c) 的變異使 7 項失敗。角色檔與 Skill 檔不動。
- **r27 補充（§3.2 `solverClosureNoCandidateReserveMs`）無模型契約驗收（2026-12-06）**：落點 `apps/launcher/src/control-service.ts`（`refreshSolverClosure` 的 `effectiveReserve` 與 `hasCandidateOrPackage`、建構子校驗）、`apps/cli/src/composition/releaseProfile.ts`（白名單與校驗）、`apps/launcher/src/launch.ts`（透傳）、`config/release-profile.schema.json`（補齊此前只在 `releaseProfile.ts` 落地的 `allowHttpBatch`、`allowCallbackRespond`、`solverStagnationThreshold`、`solverClosureReserveMs`、`solverClosureAfterModelCalls`，新增本欄位與其 `dependentRequired`）。`solver-stagnation-closure.test.ts` 增至 19 項（固定 `Date.now` 下 300000／120001／120000 邊界與單筆事件、`remainingMs <= 0` 走既有 `binding lapsed`、探索中撤回候選與另一現行候選、closure 後撤回不重開與新 execution 重新判定、普通 artifact／他 run／他題 `package` 不計、本 run 本題 `package` 恢復完整保留量、多題隔離、工作簿關閉或無 store 保守退回、未設定時原行為、三入口合法值與非法值一致）。`npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**69 檔／1,120 項通過，0 失敗**，含同批 G §4.1 標頭大小寫修復的 `http-tools.test.ts`／`r26-http-batch.test.ts` 新增項）；真實 run 中 `(120s, 480s]` 區間的探索收益待授權批次觀察。
- **待驗證邊界**：上述驗收僅證明宿主機械計算、權限隔離、設定檔接線與角色契約正確；實際解題率、Critic 審查準確度、Coordinator 拆寫問題與 `solver.closure` 的真實行為收益，須待另行授權的真實模型批次驗證。
- **r28 補充（§3.6 無 Critic 停止提醒）無模型契約驗收（2026-12-06）**：落點 `apps/launcher/src/control-service.ts`（`coordinatorNoteWarnings` 的 `lastCritic == null` 分支）與 `product/opencode/agents/coordinator.md`（`## 停止前` 補一句，5,311 → 5,583 bytes；`recovery-critic.md` 4,449 bytes 不動）。`tests/contract/r21-rpc-keepalive-and-decision-hints.test.ts` 最小遷移無 Critic 時的停止斷言（open 假設、`supported` 取代後與問題關閉後、Y 題單獨停止與 X 題停止各附新提醒；`skip_review_reason` 靜音與 Critic note 後不再觸發不變），新增 4 項（空工作簿與只有 Coordinator `questions` 不觸發、`target_unreachable` 抑制、X 具名 Critic 不覆蓋 Y 的跨題隔離、無 `challenge` 舊格式 Critic note 適用全部題），增至 19 項；`role-review-closure.test.ts`、`r22-critic-view-and-warnings.test.ts`、`role-compression-deterministic.test.ts` 未改動即通過。`npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**69 檔／1,124 項通過，0 失敗**）。
- **MVP-1 對齊補充（2026-12-08 已通過無模型確定性驗收）**：對齊 `coordinator.md` 採納 `redirect` 先寫 `questions` 卡再記 `progress.note(route="redirect")` 的順序，並將宿主非阻斷檢查升級為依新卡筆數（排除 `supersedes`）對照 `required_checks.length`；同步將 `skillRefsHintState` 的 `deliveredFiles` 於 Coordinator `redirect` 後重設為僅計後續呈現紀錄。詳見[審計修復與可重現評估基線準備 §2.2](2026-12-07-design-v1-audit-fixes-and-eval-baseline.md#22-設計與接口本輪已定實施部分)。
