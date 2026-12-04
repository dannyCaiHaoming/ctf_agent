# design v1 C／H：角色復核閉環與協調流程優化

**狀態（2026-12-04）：已落地（第一批與第二批均通過無模型契約驗收，待另行授權真實 run 驗證行為收益）。**

本文是[核心 design v1](2026-10-22-ctf-agent-design-v1.md) C／H 的詳細子文件，承接[主張升級、證據出處與終態復核](2026-12-04-design-v1-claim-escalation-and-review-closure.md)、[Coordinator 角色檔去重審閱](../analysis/2026-11-19-coordinator-role-audit.md)與[角色維度解題流程優化分析與開源對照](../analysis/2026-12-04-role-workflow-optimization-and-oss-benchmark.md)，聚焦解題實驗流程、角色協作與宿主機械訊號，不涉及任何滲透利用方法或單題邏輯。

## 1. 核心決定與分批範圍

跨輪紀錄（`r6–r17`、`a1–a4`）顯示，角色鏈路的主要摩擦集中在 `recovery-critic`（審查對象未綁定、結構化視野不足、跨輪無連續性、參數重複訊號失真）與 `coordinator`（Critic 建議未拆成可追蹤問題、前提推翻時仍續接舊會話、角色檔膨脹、背景長回合無機械收回機制）。

**決定按兩批漸進落地，嚴守薄宿主與原生多 Agent 原則**：宿主只記錄與計算結構化身份、序號、雜湊與門檻狀態，不做自然語言解析、不判斷前提真偽、不自建求解迴圈、不擴大 Critic／Coordinator 執行權限。

| 批次 | 編號 | 核心能力 | 驗收方式 |
| --- | --- | --- | --- |
| **第一批** | C1–C3、M1–M4 | Critic 審查綁定 `(challenge, reviewed_ids)`、Critic 結構化視圖與 `method_index` 補齊、`criticHistory`＋`required_checks`、Coordinator 拆寫 `questions`／前提翻轉新建會話／角色檔去重／終態宿主清單、`strategy` 暫置選用 | 無模型契約與 8K 壓力測試 |
| **第二批** | C4、M5 | 結果雜湊停滯訊號（`stagnation`）＋ Solver 可配置機械 `closure`（連續相同結果或尾段保留時間線觸發，強制交回 Coordinator） | 無模型契約與執行生命週期測試 |
| **未定候選** | C5 | 運行期 Critic 對工作簿已引用 ref 的有界唯讀 `artifact.read` | 視第一、二批真實 run 觀察再決定是否立項對照 |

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

不開放 `workspace` 或任意 `artifact` 讀權，先把工作簿已有結構資訊無損送進 Critic 完整列（仍維持 8,000 字元上限，且 Coordinator 視圖完全不增肥）：

- **修訂來源外顯**：`WorkbookEntry`（`workbook.ts`）保留選填 `supersedes?: number`；Critic 完整列在條目存在 `supersedes` 時輸出 `supersedes_id`（特別讓 `facts → facts` 改口可被看見），短列與 Coordinator 視圖省略。
- **精簡 `tested` 前提摘要**：Critic 完整列對 `refuted`／`hypotheses(status='refuted')` 且含 `status === 'tested'` 前提者，輸出 `tested_premises`（最多 4 筆，每筆 `{ statement, ref_kinds }`，其中 `statement` 經雙重去敏並限 80 字元，`ref_kinds` 為該前提 `refs` 的機械分類）。此項取代[主張升級子設計 §3.3](2026-12-04-design-v1-claim-escalation-and-review-closure.md#33-gap-3tested-前提出處分類與-tested_non_exec_count)原「Critic 不含任何 `tested` 前提文字」之限制；短列與 Coordinator 視圖仍維持僅計數、不含原文。
- **放寬 Critic 完整列單欄上限**：Critic 完整列的 `facts`/`refuted` `text` 與 `scope` 上限由 120 字元放寬為 `CRITIC_LINE = 200` 字元（Coordinator 維持 120 字元）；`text`、`scope` 與 `closed_questions` 的截斷一律按 Unicode code point 經 `clip()` 計算，不切開 4-byte 字元的代理對；總容量壓縮與保護條目邏輯維持不變，8K 壓力測試須確保仍在 8,000 字元內且零 `capacity_shortfall`。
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
  - `challenge`、`consecutiveSameOutcome`（最近一次執行起算，同題連續相同 `(tool, outcomeFingerprint)` 的次數）、`lastRepeatedTool`、`toolsSinceWorkbookChange`（最近一次 `workbook.entry` 或 `artifact.published` 之後累計的 `http.request`／`job.run` 次數），以及出現 ≥ 2 次的前 5 組 `(tool, outcomeFingerprint)` 摘要。
  - `progress.md`「停滯／重複訊號」一節同步呈現 `stagnation` 事實；`ctf_progress_read` 工具說明列出該欄位並註明它只是機械雜湊訊號，`coordinator.md` 將其列入派 Critic 的評估訊號。

### 3.2 M5：推廣機械 `closure` 至 `domain-solver`

沿用 `control-service.ts` 已驗證的 Recon `closure` 機制（`ReconTurns` / `checkReconTool`），新增對 `domain-solver` 的可選機械 `closure` 控制（未配置門檻時預設不啟用，確保既有測試零破壞）：

- **配置欄位（`budget`）**：
  - `solverStagnationThreshold?: number`（正整數，例如 `>= 3`）：同一次 `domain-solver` execution 內，連續相同 `(tool, outcomeFingerprint)` 達到門檻時切入 `closure`；出現不同結果指紋、成功寫入工作簿條目或發布新 `artifact`（不同 `sha256`）時歸零。
  - `solverClosureReserveMs?: number`（正整數毫秒）：距 `expiresAt` 剩餘時間小於等於此保留量時，執行中 `domain-solver` 切入 `closure`，替 Coordinator 保留 Critic／Engineer／Verifier 的尾段處理時間。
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
- **待驗證邊界**：上述驗收僅證明宿主機械計算、權限隔離、設定檔接線與角色契約正確；實際解題率、Critic 審查準確度、Coordinator 拆寫問題與 `solver.closure` 的真實行為收益，須待另行授權的真實模型批次驗證。
