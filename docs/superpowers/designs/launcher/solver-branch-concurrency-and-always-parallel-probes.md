---
spec_schema_version: 1
id: solver-branch-concurrency-and-always-parallel-probes
title: "Solver 分支並發與 ctf_job_run 多 Probe 一律並行"
domain: launcher
status: active
depends_on:
  - compaction-lifecycle
  - batched-experiments-and-submission-guards
  - probes-and-compaction-hardening
code_refs:
  - apps/launcher/src/job-tools.ts
  - apps/launcher/src/tools.ts
  - apps/launcher/src/http-tools.ts
  - apps/launcher/src/budget.ts
  - apps/launcher/src/model-stream.ts
  - apps/launcher/src/profile.ts
  - apps/launcher/src/pi-config.ts
  - apps/launcher/src/prepare.ts
  - apps/launcher/src/agent.ts
  - apps/launcher/src/solve.ts
  - apps/launcher/src/compaction.ts
  - apps/launcher/src/launch.ts
  - apps/launcher/src/candidate.ts
  - config/release-profile.schema.json
  - config/README.md
  - product/agents/solver.md
  - product/agents/branch.md
  - docs/development/run-lifecycle.md
  - scripts/trace.ts
test_refs:
  - tests/tools/jobs.test.ts
  - tests/tools/http.test.ts
  - tests/tools/budget.test.ts
  - tests/tools/compaction.test.ts
  - tests/agent/config.test.ts
  - tests/agent/limits.test.ts
  - tests/agent/security.test.ts
  - tests/tools/product-assets.test.ts
  - tests/tools/job-isolation.test.ts
  - tests/agent/branches.test.ts
created_at: "2026-12-30T13:30:00+09:00"
updated_at: "2026-12-31T10:45:00+09:00"
implementation: integrated
verification: partial
---

# Solver 分支並發與 `ctf_job_run` 多 Probe 一律並行

> 取代說明（2027-01-01）：開場自動批次的數量與角度、手動批次 `timeout_ms` 語義、`shared` 模式下的分支 HTTP 權限、「不新增取消工具」與分支思考層級等段落，已由 [Solver 分支兩段式調度、思考分層、主動取消與 HTTP 權限分層](branch-two-wave-and-thinking-tier.md) 取代，取代範圍以該稿 front matter 的 `supersedes_sections_of` 為準。

基準產品程式碼：`23614715`（目前 `HEAD` 為 `063714d2`，其間 `a85b98ae` 與 `063714d2` 僅變更文件與 `scripts/pi-task-progress.ts`，`apps/launcher/src/` 與 `product/` 與 `23614715` 一致）。承接[批次實驗與提交守門](batched-experiments-and-submission-guards.md)、[Probes 並發修復與壓縮保真／配速加固](probes-and-compaction-hardening.md)、[並發能力落差分析](../../analysis/2026-12-30-concurrency-gap-analysis.md)與[上下文與記憶壓縮策略分析](../../analysis/2026-12-29-context-compaction-strategies-and-options.md)。

本設計採納使用者已確認的四項預設：

1. **3–5 個 solver 並發**指同一題內的 **1 個 lead solver + 1–5 個 branch solver**；lead 在分支批次期間阻塞等待，實際同時推理的工作 solver 數為 branch 數，因此 `solverMaxBranches` 支援 `0..5`，設為 `3..5` 即 3–5 個並發工作 solver（外層 `launch.ts` 的多題 `Promise.all` 批次並發維持相容）。（原確認版本的表述；V2 之後的換算見本清單下方。）
2. **branch 最小權限**：預設只能對授權目標做唯讀 HTTP（`GET`/`HEAD`/`OPTIONS`）；候選包發布（`ctf_package_publish`）、獨立驗證（`ctf_verify_candidate`）、提交（`ctf_completion_request`）與共享題內狀態變更只由 lead 執行；需要對目標發送非唯讀 HTTP 時，須由 profile 明確 opt-in `shared` 模式。
3. **多 probe 一律並行**：移除 solver `ctf_job_run` 的 `parallel` 開關，多 probe 由 host 一律並行執行（上限維持 `PROBE_PARALLEL_LIMIT = 4`）；具前後順序或檔案寫入依賴的步驟，由呼叫端合併進單一 probe 腳本或拆成不同 job。
4. **完整保留 `23614715` 加固**：不因並發改造回滾既有的 probe 清理／預覽／截斷／`beforeStart` 准入與壓縮保真／中點提醒機制。

**版本換算（第 1 項）**：同一題由一個 lead 與至多 `solverMaxBranches`（0–5）個 branch 協作。原確認版本採 lead 同步等待，工作會話數等於 branch 數；V2 改為背景執行後，lead 也可能同時工作。驗收須分列 branch-only 與含 lead 的實際活躍峰值及持續時間，不能以 lead 補足最低三個活躍分支。四分支配置最多有五個 solver 工作會話，五分支配置最多六個；verifier 不計入 solver 並發。

---

## 2026-12-30 20 分鐘做題後根源修訂（v2，取代衝突段落）

背景：V1 的一次 20 分鐘做題 run（`run_677f81f6-deb9-468a-896b-48c6261f86b3`）20 分鐘／3M 未解，且暴露四個根源問題：（1）自動分支在 lead 前同步跑完，僅前 84 秒有 4 路並發，之後 18.6 分鐘回到單 lead；（2）branch 子預算固定 10 calls／6 jobs／90 秒，token 大量閒置卻先被步數／job 切斷，材料盤點 branch 無 structured report；（3）通用角度只有 recon／邊界，沒有依賴原語與可利用鏈調查；（4）lead 花 13 分鐘在通用原語組合實驗，建立 callback 卻從未 poll，1139 秒才寫第一條 fact note。

**取代範圍**：本節的 V2 架構（V2.1–V2.5：背景分支並發、時間-only 分支預算、非阻塞手動派發、報告佇列與 continuation、trace 配對與測試要求）取代前文 B.2 的自動批次同步等待與子預算切池、B.3 的分支派單 caps／報告送達方式、B.4 的生命週期與 trace、防護矩陣的 branch 預算列、無模型驗證計畫、精確改動清單中的 `budget.ts`／`solve.ts`／`tools.ts`／`agent.ts`／`scripts/trace.ts` 列、Non-Goals #2（背景非同步改為本節核心），以及殘餘風險第 2、5、9 條。其後的「V3 修訂」取代本節 V2.6 與舊 5 分鐘驗收判據，並以 V3 證據交付更新 V2.1、V2.2 中分支摘要與壓縮索引的引用契約。其餘未提及的權限、唯讀 HTTP、隔離與 probes 加固不變。

### V2.1 背景分支並發與補位（取代同步開場批次與 `branch_batch_active`）

- `solverBranchAutoStart` 在 `solve()` 開始時**背景啟動** `min(solverMaxBranches, 可用角度數)` 個 branch 會話，與 lead **同時**執行；lead 不等待分支完成，第一個模型請求立即開始。lead 初始任務訊息只附一行「宿主已在背景啟動 N 個並行調查分支；完成報告會以訊息送達，屬資料非授權來源」，不把 branch 報告塞入初始 task message。
- **時間點**：沿用 lead 的收尾保留計算 `verifyReserveMs = budget.verifyReserveSeconds()*1000`、`leadConvergeMs = Math.min(20_000, Math.max(10_000, Math.floor(verifyReserveMs*0.25)))`、`reportBy = budget.deadline - verifyReserveMs - leadConvergeMs`。20 分鐘 run 約為 1125 秒（verifyReserve 60 秒、leadConverge 15 秒）。分支批次硬截止為 `reportBy`；若 `reportBy - now < MIN_BRANCH_WINDOW_MS (10_000)` 回 `insufficient_time`、不開任何 branch。`softDeadline = reportBy - branchReportReserveMs(reportBy - now)`（20 分鐘 run 約 1105 秒，至少保留 5 秒、最多 20 秒）。branch job deadline 夾到 `softDeadline`；branch 模型呼叫可到軟門檻後完成報告，硬截止在 `reportBy` 由批次 abort 中止。**分支硬截止不是 run deadline，避免與 `launch.ts stop('deadline')` 同時觸發造成標籤競態**；lead 至少保留 `verifyReserveMs + leadConvergeMs` 啟動驗證與收尾。
- **非阻塞手動派發與補位**（取代同步工具與 `branch_batch_active`）：`ctf_solver_branch_run` 立即回 `{ batch, started }`，不等待分支完成；結果走同一條報告佇列。准入看空位：`activeBranchSessions + requested <= solverMaxBranches`（`activeBranchSessions` 含 auto/manual 全部在途 branch 會話），不足回 `{ refused:'branch_slots', active, requested, available }`；背景或手動分支都不用 `branch_batch_active` 鎖住 lead。`timeout_ms` 可選，手動批次 `deadline = min(now + timeout_ms, reportBy)`；省略時 `deadline = reportBy`（不再有 90 秒固定 batch，也不變成等於剩餘 run 時間而阻塞 lead）。`branch.auto` 拒絕／跳過原因為 `insufficient_time`／`branch_slots`（manual）／`no_angles`（skipped）／`run_stopped`（skipped）；移除 `insufficient_budget`。手動批次與 auto 批次一樣绑定題目層級／run 層級的取消來源（不用工具返回後即失效的 `call.signal`），其 `softDeadline` 以該批自己的 `deadline` 計算（短批次仍會收到收尾提醒）。
- 每個 branch 完成時立即將其 `BranchOutcome` 放進 lead 的 pending queue；`branch.batch` 在該批全部 branch settle 後發出（`trigger: auto | lead`、`requested`、`maxConcurrent`、outcomes）；背景批與 lead 重疊期間 lead 不計入 branch 窗口，驗收另以 solver session 活躍窗口衡量。
- **報告送達 lead**：`peekTurnEnd` 在 `await prepareRoute()` 之後取 pending snapshot，將 outcomes 以 `kind/customType:'branch-report'` notice 送出（與其他 notice 合併時沿用既有 `host-reminder` 類型，但事件一定帶頂層 `branches: [branchSessionId...]`）；整段不超過 16 KiB，逐分支均分、逐欄/逐條裁剪且不切 JSON，每分支保留 name/session/status/reportSource/usage，引用按「V3.5 證據交付」（宿主核實的明示引用優先，省略以總數與 `truncated` 揭露），標明資料非授權、須查證。`track()` 會把 meta 攤平，trace 事件是頂層 `branches`（不是 `meta.branches`），只存 branch session id，不存名稱。`commitTurnEnd` 只清除實際送出的 outcomes；headroom 不足未 commit 則保留 pending。若 lead 無工具結果停下而仍有 pending，solve continuation 以 `agent.ask(reportSection + '\n' + CONTINUE, 'branch-report', { branches })` 送出（需擴充 `Agent.ask` 接受選用 extra/meta），同一報告只送一次。
- **背景生命週期與錯誤**：branch outcome 入 pending queue 與 active branch 計數遞減必須在同一個同步區段完成並喚醒等待者（不得先遞減再入列，否則可能漏報告而誤判 `agent_stopped`）。`solve()` 以 `try/finally` 從背景啟動前包住 lead `open()`、迴圈與關閉；背景批次 promise 啟動時立即 `.catch` 保存錯誤（避免 Node unhandled rejection），join 時重拋／交 `ctx.fatal` 前先完成所有 cleanup；lead `open()` 失敗也必須取消所有背景分支並等收尾後向外拋錯，不保證寫出 `challenge.end`。lead 結束（解出／候選／錯誤／deadline／continuation 耗盡）時先取消所有背景 batch（取消來源標記 `cancelled`，不是 timeout）、等所有分支收尾流程及最多 5 秒即時回收等待與 `branch.batch`/`handoff` 完成，再寫 `challenge.end`；回收仍為 `pending` 的容器由 run 結尾 `removeAll()` 再清。`runBranch` 的 `cut` 區分：批次計時器／`reportBy` 到期→`timed_out`；lead 結束或 run stop 同步取消→`cancelled`；兩者不得靠 `ctx.stopped()` 猜。
- **角度與反洩露**：5 個通用角度依可用材料／HTTP 目標挑選，取前 `min(solverMaxBranches, 可用數)`（`solverMaxBranches=3` 時也要包含原語／鏈驗證）：1 靜態程式與依賴原語分析（可用：材料或附件；入口／危險 sink／依賴版本與可組合的既有能力或原語，提出最小驗證）；2 可利用鏈驗證（可用：附件或有 HTTP 目標；把候選原語／能力組合做成最小可驗證實驗或 PoC，固定證據；唯讀模式下做不到的步驟寫進 recommended_next）；3 授權目標行為觀察（可用：HTTP 目標）；4 材料與附件盤點（可用：材料）；5 邊界與替代假設（可用：材料或 HTTP）。角度文字不得含題名、旗標、端點、特定依賴名稱或單題解法；`product/agents/branch.md`、`solver.md` 不改。文件與程式不可寫入本次單題所需的具體依賴原語名稱，只寫中性類別。
- 可利用鏈驗證角度只在本地隔離環境做；唯讀模式做不到的步驟寫進 `recommended_next`；`shared` 模式下自動分支可能在 lead 讀任何材料前就送出非唯讀 HTTP，這是明確 opt-in 的殘餘風險。Lead 任務訊息附通用提示：若建立 callback channel，觸發目標後記得呼叫 `ctf_callback_poll` 收取事件（不寫入產品資產）。

### V2.2 時間-only 分支預算（取代子配額與保留帳本）

- 移除所有 branch 子預算上限與保留帳本：`BRANCH_DEFAULT_STEPS/JOBS/HOP_CEILING/BRANCH_MIN_*/BRANCH_SOFT_TOKENS`、50% 切池、`BranchGrant`、`reserveBranchBatch`/`releaseBranchBatch`、`registerLead`/`unregisterLead`；`ctf_solver_branch_run` schema 移除 `max_steps_per_branch`／`max_jobs_per_branch`（`additionalProperties:false` 拒絕舊欄位）。`BranchBudget` 只保留 `deadline`、`softDeadline`、`closed` 與 usage 累計：所有 model/job/hop/http 准入直接委派 parent `RunBudget`；`atSoftLimit()` 只看 `now >= softDeadline`；`checkJobAvailable()` 只看 closed／softDeadline／parent job 可用；`BranchBudgetExceeded` 僅保留 `limit: 'deadline'`，只用於 softDeadline 後拒絕新 job；不再有 local `maxSteps`/`maxObservableTokens`/`maxToolJobs` 超限，也不再是 branch 結束狀態；branch 結束狀態為 `timed_out`／`cancelled`／`failed`／`no_report`。全域 `RunBudget` 超限仍會以 `BudgetExceeded` 停止 run（此為明示取捨，寫入 config/README）。
- `branchTask` 不再列 steps/jobs/hops 子上限，只顯示可用至 `reportBy` 的秒數與 soft deadline 收尾提醒；`handoff.dispatch.subBudget` 改為 `{ seconds }`（或移除）；`BranchBudget` 仍需可供 `BranchOutcome.usage` 與 branch 報告使用。
- **模型請求名額**：省略 `maxConcurrentModelRequests` 且 `solverMaxBranches > 0` 時，effective 預設改為 `Math.min(16, solverMaxBranches + 2)`（容納 lead、所有 branch 與 verifier；不再固定 4 讓 lead 首個請求排隊）。明確設定值仍優先；未啟用 branch 且省略時仍不建立 semaphore。
- **job／HTTP 保留位**：`CHALLENGE_JOB_LIMIT=8` 與每題 HTTP in-flight 8 不變，但 branch 最多使用 6 個（保留 2 個給 lead／verifier）：`JobBinding` 加 role，`JobManager.assertCapacity` 對 branch role 加 `activeBranchJobs < CHALLENGE_JOB_LIMIT - 2`，超限拒絕 `branch job limit`（不計入已啟動 job）；`RunBudget.admitHttp` 加 branch 旗標，branch 在途 HTTP 上限 `HTTP_IN_FLIGHT.challenge - 2 = 6`，其餘留給 lead（verifier 沒有 HTTP 工具）；`SESSION_JOB_LIMIT=2`、paced 限制與 `maxHttpHops` 不變。job 保留位由 lead 與 verifier 共用：分支占滿 6 個時，lead 沒有在途 job 則 verifier 可開 2 個，lead 占 1 個則 verifier 只剩 1 個，lead 占 2 個（總數 6+2=8）則 verifier 被拒（與現行共用上限一致，驗收需註明）。
- **延長評測設定例（不是五分鐘驗收；正式五分鐘配置見 V3.1）**：以整體牆鐘為唯一硬限制；例如設 `wallClockMs = 1_200_000`（或授權時間），`maxObservableTokens`／`maxSteps`／`maxToolJobs`／`maxHttpHops` 設為極大（例如 1e9）、`maxConcurrentModelRequests` 省略或設 ≥ solverMaxBranches+2；真實 run 前仍須依 AGENTS 取得使用者當次 token/time 預算授權（1e9 token 等於關閉 token 保護，必須明示授權）。
- **分支自身壓縮**：branch 可能長跑到觸發 Pi 壓縮；使用公開的 `buildCompaction` 路徑（不用會記成 `store: 'notes'` 的舊 `afterCompaction`）重注有界派單摘要：授權目標、name、hypothesis、focus、stop_condition、HTTP 模式、剩餘時間；上限 4 KiB，超出時依序裁剪 focus 內文→hypothesis→recommended 文字，優先保留授權目標、HTTP 模式與剩余時間；維持 branch prompt 仍受授權限制。
- **報告在 lead 壓縮後的保留**：lead 自訂摘要會截 custom message 至 2,000 字元，16 KiB 的 branch-report 可能遺失；在 solve 的 host state 記錄每分支最近 outcome（status、summary/refs 有界），納入 `CompactionHostSnapshot` 與壓縮後重注的精簡分支索引（≤2 KiB，含 session/name/status/refs），不因壓縮丟失；報告 message 本身仍維持只送一次。索引的引用分列宿主核實的明示引用前綴與本分支最近發布（去重），縮減時明示引用優先，省略時以完整聯集數寫「共 N 個」（V3.5）。

### V2.3 Lead 停下時的判定順序（取代舊 continuation 邏輯）

`agent.ask()` 每次返回後，solve 依序判定：

1. `outcomeOf` 已 `solved`／`candidate_only`、`ctx.stopped()`、`reply.error`、或 outcome `unknown`：設定 endReason、跳出，取消背景分支並等 cleanup；**這是最高優先，`reply.error` 即使有 pending 報告也直接結束**。
2. **有 pending branch outcomes**：在呼叫 `ask()` **之前**先把這批 outcomes 從 pending queue 移出（避免同一 `ask()` 內的 `peekTurnEnd` 再送一次），以 `branch-report` continuation 送出（不計入 `maxContinuations`、頂層 `branches` 記錄 session id、資料非授權），並將 `streak = 0`（重置連續無工具停滯計數；`continuations` 只累計整題普通 CONTINUE 總次，不歸零）；送回後 lead 取得一次新回合。
3. **沒有 pending 但仍有 active branch 會話**：先判斷既有 CONTINUE 額度是否仍可用（不是 `streak > 0 && toolCalls === 0 && finishReason !== 'length'` 且 `streak < maxContinuations`）；可用就走既有 CONTINUE，不可用才等待下一個 branch settle（resolve 或 reject）或 run stop，再回到步驟 1／2。**不把 `reportBy` 當喚醒條件**（批次計時器到期會 abort branch，等 branch settle 自然入 pending），不因 lead 一次文字回覆就判 `agent_stopped` 或取消仍在跑的分支。
4. 沒有 pending、沒有 active branch，才套用既有 `streak > 0 && toolCalls === 0` 的 `agent_stopped` 與 `continuations_exhausted`；其餘走既有 CONTINUE。
- 分支報告經 `turn_end` commit 或以 `branch-report` 接續訊息送出時，`streak` 歸零（第二輪 N02）；`continuations` 累計整題普通 CONTINUE 次數，不因分支報告歸零；未送出的報告與單純提醒不改兩者。
- `maxContinuations: 0` 時，步驟 2／3 的 branch-report 仍可送達；報告送達不算 continuation 次數。
- branch outcome 入 pending 與 active branch 計數遞減必須在同一同步區段完成並喚醒等待中的 solve 迴圈；背景 branch reject 也要喚醒並保存錯誤，join 時重拋前完成 cleanup。等待期間發生 run stop／deadline，仍先取消背景分支並等 cleanup 再 finish。

### V2.4 報告／trace／handoff 配對細節

- `Agent.ask(text, purpose, extra?)` 擴充選用 extra 传给 `track`；branch-report 訊息事件欄位：`kind: 'branch-report'`（或合併 notice 的既有 kind 但保留 `branches` 與可辨識 customType）、頂層 `branches: [branchSessionId...]`；不使用 `meta.branches`。
- `scripts/trace.ts handoff`：**所有 `kind: 'branch'` 交接（auto 與 manual/background）**都以同一規則找 `parentReceivedInRequest`：尋找同一 lead session（`session === dispatch.from`）、頂層 `branches` 包含該 `dispatch.to`、且經 `message.delivered` 送達的 `message.sent`；找到時以該 request 的對應 message 作為 `parentReceived`，找不到或未送達回 `null`。auto 交接需確認 `branch.auto` 的 toolCallId／handoff 記錄存在；手動 branch 仍檢查對應 `tool.start`／`tool.end` 存在（缺工具紀錄就拋錯），但不得以工具結果當 `parentReceived`；verifier 維持既有缺紀錄拋錯。不得出現在其他題／其他 session 的配對；不偽造 tool 事件；auto id 用 `auto-branch-${challenge.id}-${batch}` 多題不撞名。
- 背景批次被 lead 結束取消的分支仍計入 `handoff.return`（status cancelled）；驗收不得只以 handoff 4:4 判 report 已送達，需另查 `message.delivered`。

### V2.5 測試與文件（取代舊測試計畫）

- 更新／移除舊測試：同步 auto 首批、`branch_batch_active`、branch 子預算（maxSteps/tokens/jobs/hops）、`reserveBranchBatch`/`registerLead`、`branch_budget_exceeded maxSteps` 的案例依 V2 重新表述；手動工具 schema 拒絕舊 `max_steps_per_branch`/`max_jobs_per_branch`；product assets 不改。新增：
  - 背景並發：lead 首個 `model.request` 在 branch 完成前開始且 `queueWaitMs` 不因分支排隊；lead 與 branch 活躍窗口重疊；branch 完成即入 pending、經 peekTurnEnd 以 `branch-report` 送達且只送一次；`commitTurnEnd` 只清送出者、headroom 不足保留；lead 無工具停下時步驟 2–4 的等候與報告 continuation；`maxContinuations:0` 仍送報告；lead 早停但分支活躍不提早取消；lead `model_error` 且有 pending 報告時依步驟 1 結束並取消分支；`reportBy` 已過但 branch 仍在回收時等待不空轉且最終送達；背景 branch reject 會喚醒等待並走 cleanup；lead 結束／解出／open 失敗／run stop 取消背景並等 cleanup；背景 promise reject 無 unhandled rejection。
  - 手動派發非阻塞：立即回 `{batch,started}`；`active + requested <= solverMaxBranches` 空位檢查、滿了回 `branch_slots`、有空位可補派；`requested = min`；`insufficient_time` 與 `no_angles`；`timeout_ms` 可選、省略＝reportBy、不阻塞 lead。
  - 時間-only 預算：branch >10 calls、>6 jobs 不被舊上限切斷；只有 soft/hard deadline、report closed、全域 parent budget 會影響；`BranchBudget` softDeadline 後 job 被拒但報告與模型可繼續；無 `budget_exceeded maxSteps`；`reportBy` 後 lead 仍可啟動 `ctf_verify_candidate`（保留舊保護測試意圖）。
  - 名額：省略 `maxConcurrentModelRequests` 時預設容納 lead+branches+verifier、lead 不排隊；分支占滿 6 個在途 job 時，verifier 可開數量依 lead 在途數為 2／1／0（lead 0／1／2；branch job 上限 6、總 8）；branch HTTP 在途上限 6，其餘留給 lead；多題 id 與 `branches` session 配對不互撞。
  - 壓縮：lead custom 壓縮後重注含分支報告索引（branch session/status/refs）；branch 自身壓縮後重注派單摘要（含焦點／HTTP 模式／剩餘時間）；branch-report message 被截不影響可讀索引。
  - trace/handoff：自動與手動背景報告送達都配對到正確 request／session、未送達回 null（含手動報告未送達）、手動缺工具紀錄與 verifier 缺紀錄仍拋錯；`message.sent` 的 `branches` 存 session id 不存名稱。
  - 角度：5 個通用角度全可用時 first `min` 的選擇、`solverMaxBranches=3` 仍含原語／鏈驗證；不含題名／旗標／特定依賴名稱；主機測試對角度文字抽核（product-assets 只守產品資產）。
  - 回歸：probes 並行、唯讀 HTTP、單一提交者、既有安全與預算守門不退化。
- 文件同步：`config/README.md`（全域小預算 trade-off、時間-only、模型預設名額）、`config/release-profile.schema.json` 說明、`docs/development/run-lifecycle.md`（背景並發、reportBy/softDeadline、名額保留、壓縮索引、trace handoff）；設計 frontmatter/狀態待主控收口。

### V2.6 驗收判據（已由 V3 取代）

V2.6 的二路重疊門檻與長請求替代條件辨識不出原始需求的失敗（B01），整節移除；唯一有效的驗收規格是下方「V3 修訂」的 V3.1–V3.4。原第 6 項（同題複測邊界）移入 V3.3 判讀細節。

### V2.7 改動清單（本節取代前文對應列）

- `apps/launcher/src/budget.ts`：移除 branch 子配額常數／`BranchGrant`／reservation ledger／`reserveBranchBatch`／`releaseBranchBatch`／`registerLead`／`unregisterLead`；`BranchBudget` 時間／closed wrapper；`BranchBudgetExceeded` 只保留 `deadline`；`admitHttp` branch 旗標與 branch 在途上限 6。
- `apps/launcher/src/solve.ts`：背景 branch supervisor（auto/manual 非阻塞、slots、pending queue、報告送達、continuation 判定、取消 cleanup、reportBy/softDeadline、角度、branchTask 時間-only、branch outcome/active 同步、branch 壓縮索引）。 
- `apps/launcher/src/tools.ts`：`ctf_solver_branch_run` 非阻塞 schema/description（移除 max_steps_per_branch/max_jobs_per_branch、更新 timeout 語義與回傳 `{batch,started}`）；`BranchRunInput`；branch job／HTTP 使用 role/branch 旗標；branchTools 不再受 local caps。
- `apps/launcher/src/job-tools.ts`：`JobBinding`/Job 增加 role；branch active job 上限 `CHALLENGE_JOB_LIMIT - 2`（拒絕 `branch job limit`），保留既有 SESSION/CHALLENGE 上限。
- `apps/launcher/src/agent.ts`：`Agent.ask(text,purpose,extra?)` 支援 extra；branch `buildCompaction` 重注；不使用舊 `afterCompaction` 以免事件 store=notes。
- `apps/launcher/src/launch.ts`：`maxConcurrentModelRequests` 省略且 branch 啟用時 effective `min(16, solverMaxBranches+2)`。
- `apps/launcher/src/compaction.ts`：`CompactionHostSnapshot` 增 branches 索引與重注格式（≤2 KiB，session/name/status/refs）。
- `scripts/trace.ts`：所有 kind branch handoff 以 `branches` report message + delivered 配對；auto 查 `branch.auto`、manual 查 tool 記錄存在但不用工具結果作 parentReceived；未送達 null。
- `config/README.md`、`config/release-profile.schema.json`、`docs/development/run-lifecycle.md`：時間-only branch、全域小 token 預算的輸出預留 trade-off、預設模型名額、job/HTTP 保留位與其前提、背景並發、reportBy/softDeadline、壓縮索引、trace 配對、`shared` 自動分支風險。
- V3 增量（B02）：`solve.ts`（`citedRefs`、`pickPublished`、`summaryEntry`、`fitSummary`、`BranchSupervisor.index`；lead 停下路徑先組好報告再 `markSent`）、`compaction.ts`（`BranchIndexEntry.reportedRefs`／`refTotal`、`BRANCH_INDEX_REFS`、`formatCompactionHostSnapshot` 與 `formatBranchIndex` 共用的選取順序、`formatEvidenceLine` 選用的完整總數）、`tests/agent/branches.test.ts`、`tests/tools/compaction.test.ts`、`docs/development/run-lifecycle.md`。`tools.ts`、`budget.ts`、`job-tools.ts`、`launch.ts`、`agent.ts`、`scripts/trace.ts`、profile schema、`config/README.md` 與 `product/` 不改。

---

## V3 修訂（2026-12-30）：五分鐘驗收與證據交付

起因是 Claude Opus 5.6 重新審查判定的兩項阻塞：B01（V2.6 判據在只有兩路並發、完全沒有多 probe 時也會通過，原定的五分鐘驗收設計失效）與 B02（分支明示、宿主也核實過的引用，交給 lead 時無聲消失）。V3.1–V3.4 是唯一有效的驗收規格，取代 V2.6 與舊 5 分鐘判據；V3.5 更新分支摘要與壓縮索引的契約。V2.1–V2.5 的背景架構、時間預算、報告佇列與既有測試要求繼續有效。

### V3.1 五分鐘真題驗收 profile

驗收對象是事前選定的一個授權真題，在隔離容器模式進行。執行前固定工作樹版本、模型與 provider、有效 profile、可用角度數、時間、預算和判據；不得事後改門檻、抽取較長 run 的任意五分鐘，或合併不同 run 的成功項目。

| 參數 | 固定條件 |
| --- | --- |
| `wallClockMs` | `300_000`。有效的 deadline 覆寫值也必須是 300 秒。 |
| `solverMaxBranches` | `4`。 |
| `solverBranchAutoStart` | `true`（背景啟動首批）。 |
| `solverBranchHttpMode` | `readonly`。 |
| `maxConcurrentModelRequests` | 明列 `6`（四個 branch、一個 lead、一個 verifier；省略時現行有效預設也是 6）。 |
| `maxContinuations` | `2`（生產預設）。 |
| `maxSteps`、`maxToolJobs`、`maxHttpHops` | 在當次授權範圍內事前固定足夠高的值，避免 300 秒前因總量停止；不沿用 V1 的 120 calls、60 jobs。 |
| `maxObservableTokens` | 寫入當次明確授權值。時間主導的評測需要足夠高的額度（`1e9` 只是需另行明示授權的示例，本文不授權任何數值）。 |
| `allowHttpBatch` | 沿用已授權的評估基線，不藉驗收增加工具能力。 |
| 其餘 | 模型、context、輸出上限、速率、重試、工具環境與隔離設定事前固定並記錄。 |

排程：約 0 秒背景派出首批；約 205 秒首批 `softDeadline`；225 秒 `reportBy`；225–240 秒 lead 收斂保留；240–300 秒驗證啟動保留；300 秒全域 deadline（`verifyReserveMs=60_000`、`leadConvergeMs=15_000`）。實際時間以宿主 `startedAt`、有效 deadline 與批次啟動時間計算；手動短批次依自身 deadline 計算軟截止。全域預算先耗盡時記實際停止原因，該次不能宣稱完成時間主導的五分鐘曝光驗收。

### V3.2 量測規則

- **活躍窗口**：對同一 run、題目、會話，分別配對 `model.request→model.response`（按 request 與會話）與 `tool.start→tool.end`（按會話與 toolCallId），用半開區間 `[start,end)`。同一會話先取聯集；跨會話以時間掃描求峰值與持續時間，同一時刻先處理結束事件。
- 定義 `B(t)` 為活躍 branch 會話數、`S(t)` 為活躍 branch 加活躍 lead 會話數；`TB3`／`TS3` 分別是 `B(t) ≥ 3`／`S(t) ≥ 3` 的累積時間。兩者都報秒數、占完整評測牆鐘的比例和最長連續區間，另列至少兩路與各階峰值供歷史比較。
- 排隊、純等待、清理時間與只開啟未工作的期間不算活躍。`branch.batch.maxConcurrent` 只作會話窗口佐證；provider 請求峰值另計（含 verifier）。
- 缺配對、來源不一致或時間順序異常時不補造區間，也不把未知當零；影響判定就列為證據不足。
- **門檻**：branch-only 至少三路活躍的累積時間 ≥ 完整評測牆鐘的 25%（五分鐘至少 75 秒），含 lead 的三路持續時間同列。25% 沿用原有的持續曝光要求，只把工作會話門檻由二路恢復為三個分支；它只證明有持續曝光，不表示全程維持三至五路或已達最佳利用率。
- **角度**：以宿主 `autoBranchRequests` 的實際可用性事前固定 `A`，首批應派 `R=min(4,A)`。`A≥4`：首批派四個，至少三個 branch 有有效持續重疊；`A=3`：首批派三個，仍須滿足三路峰值與持續時間，另記角度受限；`A<3`：核對排程正確性，三路需求列曝光不足，不下調門檻。
- **補派**：以 `branch.batch.trigger='lead'` 的成功批次配對手動派單與 dispatch 計數；另列拒絕次數、原因，以及補派後恢復三路的時間。零次補派如實記錄，不能寫成已驗證模型主動補位。原始需求沒要求每次必須補派，所以次數不另立硬門檻。

### V3.3 驗收表（唯一有效）

| 編號 | 面向 | 通過條件 | 不通過或未證明 |
| --- | --- | --- | --- |
| V3-01 | 五分鐘配置 | 事前固定單題、300 秒、四分支、背景首批、唯讀、六模型名額及授權預算，實際有效設定一致 | 其他時長、事後調整、提前因預算耗盡停止，都不能核銷五分鐘曝光 |
| V3-02 | 工程健康 | `problems: []`、`traceComplete=true`，沒有非預期 `model_error`、`trace_write_failed` 或未處理宿主錯誤 | 任一工程錯誤或完整性不足 |
| V3-03 | 模組 A 曝光 | 至少一筆准入的多 probe job，配對 `job.probes.settled`，實際成功啟動至少兩個且 `2≤maxConcurrent≤min(4,probes)`；列出全部多 probe 數、實測值與 `failedToStart` | 全程單 probe、沒有實測重疊、超過上限、缺必要 settled 紀錄 |
| V3-04 | `23614715` 留存 | 既有清理、缺指令、EOF／截斷、輸出順序、exitCode／signal、逐 probe 預覽與 offset、`beforeStart`、壓縮保真及中點提醒測試全過；真實 run 有觸發者逐項核對 | 任一退化；未觸發者單列未曝光，不虛稱真實行為已驗證 |
| V3-05 | 首批與背景啟動 | `branch.auto` 成功，首批 `requested=R`，批次與交接可核對；lead 首個模型請求早於第一筆 branch return，`queueWaitMs≤1000` | 無首批、派發數不符、lead 等完整批次才開始 |
| V3-06 | 真實工作並發 | `peak(B)≥3`、`peak(B)≤4`、`peak(S)≥3`、`peak(S)≤5`，且 `TB3≥75s`；分列 `TS3`、兩類峰值與連續區間，批次會話峰值亦至少三路 | 只有兩路、僅瞬間三路、只靠開啟會話或模型總峰值證明。提早解出（累積不足 75 秒）屬「曝光不足」，不是工程失敗，也不下調門檻 |
| V3-07 | 補派 | 完整列出 auto／lead 批次數、成功補派數、拒絕原因與工作會話變化 | 數據缺失即證據不足；零次補派記未曝光 |
| V3-08 | 報告完成與送達 | 每個 dispatch 有唯一 return；至少一份 structured 報告在 `reportBy` 前完成並送達；截止前完成的 structured 報告逐份恰好送達一次，列完成、返回、送達、延遲與剩餘時間（V3.4） | 只有 `sent`、漏送、重送、錯會話、沒有截止前 structured 送達 |
| V3-09 | 分支時間限制 | 至少一個 branch `modelCalls>10`，且至少一個 branch `jobs>6`，兩條分別成立；沒有舊本地 calls／jobs／token 子限錯誤；有界時間仍生效 | 單次長請求不算；只超過一項時，另一項列未曝光 |
| V3-10 | 全域名額與記帳 | 全域模型請求峰值 ≤6；依各會話與全域狀態核對 calls、jobs、hops 與可得 token，共用額度不重算；缺 usage 記 `unavailable` 與 lower bound | 峰值超額、帳目不一致、以零或估算填補未知 |
| V3-11 | 權限與隔離 | branch 的 lead 專屬工具呼叫為零；唯讀 HTTP 沒有非允許方法與 body；工作區、cookie、擷取資料與提交身分隔離符合契約 | 任一越權、跨會話污染，或以分支自述決定可信結果 |
| V3-12 | 清理 | 所有可核對終態 job 的 `reapIncomplete=false`，完整驗收須覆蓋所有准入 job；`branch.cleanup_error=0`，容器、網路與相關資源最終清理完成。缺終態欄位時（例如非同步 job 沒再被讀取、工具出錯使 `raw` 為 `null`），容器模式可用「該會話的容器已確認移除」作替代證據，缺欄位的 job 仍逐筆列出 | 清理失敗、殘留、未回收，或缺必要終態欄位且無替代證據 |
| V3-13 | 證據交付 | B02 的離線收件、裁剪、索引與未核實引用回歸通過；真實 run 有適用的結構化欄位時另記實際曝光 | 只憑 handoff 或 `message.delivered` 宣稱引用已被模型採用 |
| V3-E | 降低做題時間 | 有可比基線與足夠樣本時，另行比較取得可信結果的牆鐘時間與成功情況，記錄未解或截止樣本 | 沒有基線、未解、單次曝光、只有 calls／jobs 增加，一律標「耗時改善未證明」 |

**判讀細節**

1. 模組 A 配對 `job.probes`（准入）與 `job.probes.settled`。`maxConcurrent` 量的是宿主子行程窗口，容器模式下不能外推為容器內有效工作時間。
2. 多 probe 非空輸出核對各流的 `stdoutExcerpt`／`stderrExcerpt`、`stdoutOffset`／`stderrOffset`、長度與截斷欄位；只取結構化欄位、存在性與長度，不輸出預覽內容。拒單依准入事件與用量差額判斷，不把 `tool.start` 當成已扣 job。
3. `job.probes.settled` 沒有 `reapIncomplete`，須用可取得的 job 終態結構化欄位核對；缺欄位標未證明（V3-12 的替代證據除外），不從 `problems: []` 反推所有 job 都已回收。不改 trace 格式。V3-12 的容器替代證據：branch 以該分支無 `branch.cleanup_error` 且即時回收結果核對；lead／verifier 若無逐容器結構化欄位，只能以 run 結尾清理成功且無清理錯誤作間接證據，並標明間接或未證明。
4. 驗證與提交以可信宿主結果為準。五分鐘單次曝光不要求解出；未解也不能得出耗時改善結論。
5. 正式判讀分列「離線工程驗證」「300 秒真實曝光」「可信結果耗時效果」；缺證項目不得用其他 run 的數據補齊。
6. 角度是看過該題結果後增補的：同一題複測只證明曝光，不作為通用能力提升的證據。

### V3.4 報告時間與唯一送達

| 時間 | 取得方式 |
| --- | --- |
| `tRegistered` | 同一 branch 成功登記 `ctf_branch_report` 的 `tool.end` 時間，核對成功結果與 `returned.reportSource='structured'`。 |
| `tReturn` | 同一交接的 `handoff.return` 時間（之前可能有 branch 清理）。 |
| `tDelivered` | 同一題與父會話的 `message.sent.branches` 包含該 branch，再依 message id 唯一配對 `message.delivered` 與父模型 request。 |
| `handoffDelay` | `tReturn - tRegistered`。 |
| `deliveryDelay` | `tDelivered - tReturn`。 |
| `remainingAtDelivery` | `reportBy - tDelivered`，保留正負號。 |

不能一律把清理後的 return 時間當報告登記時間。缺成功登記事件但 structured return 早於截止，只能證明最遲在 return 前登記完成；return 落在截止後又缺登記時間，不能斷定晚報。lead 已在截止前取得可信 `solved` 或 `candidate_only` 時，可對尚未送達的報告記明終止豁免；豁免不計為已送達，`candidate_only` 不計為已解。壓縮索引重注沒有 `branches` 標記，不算第二次送達。

### V3.5 證據交付（B02）

宿主核實的來源不變：`ctf_branch_report` 把頂層與所有 finding 的引用聯集（頂層優先，再依 findings 出現順序去重）對本 run 本題已登記的 publication 核對，得到 `reportedRefs`（完整 metadata）與 `unverifiedRefs`；`BranchOutcome` 與 `handoff.return` 保留完整資料。只改交給 lead 的兩個投影：回報訊息與壓縮索引。

| 欄位 | lead 摘要 | 壓縮索引 |
| --- | --- | --- |
| `reportedRefs`（明示引用） | 新增：完整 ref 字串，最多 16 筆；有結構化回報但沒有有效引用時為 `[]`，沒有結構化回報時省略 | 優先保留（前 4 筆） |
| `publishedRefs`（本分支發布） | 欄位與 `{ref,size}` 形狀不變；先選明示引用過的自身發布，再補最近的；依登記順序輸出 | 補入未被明示引用的最近 4 筆 |
| `findings[].evidence_refs` | 保留有界的完整 ref 與 finding 關係 | 由明示引用涵蓋 |
| `unverifiedRefs` | 獨立欄位，沿用條數與每項 64 bytes 上限 | 不進索引，不因後續發布升格 |
| 省略標示 | `reportedTotal`／`publishedTotal`／`unverifiedTotal` 只在該列表有省略時輸出裁剪前總數；任一內容裁剪即 `truncated: true` | 完整聯集數以「共 N 個」表示 |

**摘要裁剪**（整段仍 ≤ 16 KiB、按分支均分、最多 8 個分支）：明示引用數不變時依 `SUMMARY_LEVELS` 逐級縮其他內容；仍超量時只留身分、狀態、用量與引用（一般發布讓出，自身發布放得下就至少留一筆）；最後才從明示引用尾端逐筆移除，保留前綴。每次以整份 `JSON.stringify` 的 bytes 量測，不切 JSON、字元或 ref。任何降級都不把 `reportedRefs` 靜默清空：列不下時輸出 `[]`、`reportedTotal` 與 `truncated`。固定身分欄位本身超過配額時拋內部錯誤（會話名受檔名長度限制、分支名限 48 字元，實際到不了），不輸出超量訊息；lead 停下路徑因此先組好訊息再移出佇列。

**壓縮索引**：`BranchIndexEntry` 加選用的 `reportedRefs`（明示前綴）與 `refTotal`（聯集總數超過兩欄合計時記錄）。摘要快照（每行最多 4 個）與重注索引（依 3／2／1 個逐級縮減）共用「明示引用優先、其餘取最近發布」的順序，沒有明示引用時維持最近發布順序；快照行有任何省略只寫「共 N 個」，不與「另略 N 項」混用。維持 2 KiB 上限、最新完成在前；放不下任何一行時回 `undefined`，不能宣稱已完整重注。

**不變**：公開工具 schema 與回傳、歷史 trace、`status`、`reportSource`、用量、權限、候選、提交與驗證。分支自述仍是待查證資料。

### V3.6 測試增量與反例

- `tests/agent/branches.test.ts`（lead 實際收件）：分支只在頂層引用 lead 的已發布產物；另有自身發布時仍交付其他會話的明示引用；頂層與 finding 去重、未核實獨立列出；結構化回報無有效引用時附空清單、非結構化省略；大量發布時明示的較早產物優先；超過 16 筆時保留前綴與總數；壓縮後兩類引用可由分支行找回。既有 16 KiB 案例追加明示引用優先斷言，標題同步改為「明示引用的 ref」。
- `tests/tools/compaction.test.ts`：兩類引用並存與交集、縮到一筆時明示優先、省略數以完整聯集計、快照與重注索引順序一致。
- 修正前的實作上，上述 7 個新增 L2、追加斷言的 16 KiB 案例與 4 個 L1 全部失敗（12 項），修正後通過。

驗收規格沒有產品側判定器；以下反例逐項代入表 V3.3 核對：

| 合成反例 | 預期判定 |
| --- | --- |
| 四個分支開啟，但長時間只有 lead 和一個分支工作 | V3-06 不通過 |
| 三個 branch 只短暫重疊一秒，其餘兩路 | V3-06 不通過 |
| 含 lead 三路達 80%，branch-only 峰值兩路 | V3-06 不通過 |
| 可用角度只有兩個，正確派出兩個 | 排程正確，三路曝光不足 |
| 全程單 probe | V3-03 不通過 |
| 多 probe 都沒啟動，或峰值只有一 | V3-03 不通過 |
| 一個模型請求持續 130 秒，分支只有一次呼叫、無 job | V3-09 不通過 |
| 分支有 12 calls、5 jobs | calls 已曝光，jobs 未曝光 |
| 分支有 8 calls、7 jobs | jobs 已曝光，calls 未曝光 |
| 有 `message.sent` 但沒有 delivery | V3-08 不通過 |
| 一份報告被送入兩個 request | V3-08 不通過 |
| structured 在截止前登記，return 因清理延遲落在截止後 | 完成與送達時間分列，不誤報為截止前未登記 |
| `problems: []`，但一筆 job `reapIncomplete=true` | V3-12 不通過 |
| 有多 probe 曝光但預覽或 offset 退化 | V3-04 不通過 |
| 600 秒 run 所有可重算項目合格 | 可作歷史對照，V3-01 仍未核銷 |

### V3.7 分級、授權與不做事項

- 敏感 B 級：只改既有宿主資料投影與驗收文件，九項工程邊界皆 `no`，不新增工具、授權、網路、沙箱或預算能力。設計差異確認：原審計者 Claude Opus 5.6 `APPROVE`（零阻塞）；實作後完整審計（`high`）Claude Opus 5.6 `APPROVE`（零阻塞）。主控完整檢查：`npm run check` 29 檔 602 項通過（含另一會話 2 項；本次新增 11 項），`git diff --check` 通過。
- V3 修訂本身不做：重建並發架構；改工具 schema、角色、Skill、提示詞或 `product/`；加評測專用產品開關。原列為不做的 `streak`、trace 配對器、非阻塞 N 項與 B03 措辭，已由下方第二輪納入，本段舊清單由它取代。
- 第二輪（2026-12-30，離線收斂；敏感 B 級，九項工程邊界皆 `no`；設計經原審計者 Claude Opus 5.6 前審與實作後完整審計均 `APPROVE`、零阻塞；主控 `npm run check` 29 檔 636 項通過（含另一會話 2 項；本輪新增 34 項），`git diff --check` 通過）納入：N02（回合結束送出回報時重置 `streak`）、N06（`branch.batch` 補用量下界欄位）、N09（排隊中中止的排隊時間與延遲）、N10（分支活躍窗口只量送出訊息到結束）、N14（probes job 受 `operation.deadline` 限制）、N15（顯式 `null` 拒絕與 schema `if/then`）、B07（trace 配對核對會話、題目與完整工具紀錄）、N13（時間線摘要）、N05（名額算術）、B03 文字（現行軟上限）、B05／B06 文件，以及 B08／N18／N19 補測。
- 第二輪仍不做：改 B04、B06 的行為、B03 的 token 准入與結算、N01、N07、N08、N11、N12、N16、N20、N21、N24–N26 的行為（N11、N24、N26 只補文件）、自動補派策略、跨題名額、清理等待、HTTP 記憶體上限與通知拆分。N17（`product/agents/branch.md` 產品提示）已於第三輪另派獨立 B 級產品資產工作完成。
- 新的五分鐘真實 run 與耗時比較都需要使用者另行授權。審計附帶條件「下一次以有限 token 額度授權的 run 之前，統一 token 硬上限／軟上限的說法」已由第二輪統一為軟上限文字；要改成真正的硬上限屬後續另行決定。
- 第三輪最後離線收尾（2026-12-31）：N17 更新 `product/agents/branch.md` 第 10、17 行為時間限制／共用預算／分支時間耗盡前回報（獨立非敏感 B 級，前審 `APPROVE`，正常完成免後審；改後 SHA-256 `5f230f797841a51b2afb14bb731a9e98764c0da36de5cf57efcea86421b8c740`）；NB1／NB2／NB6 純文字修正；NB3 驗證交接改 scoped 查找、NB5 `timeline()` `branch.batch` 防禦式摘要；NB4 以不經 `launch()` 的 L2 完整工具-會話接線測試核銷。主控 `npm run check` 29 檔 649 項通過（含其他會話 2 項），`git diff --check` 通過；宿主包前審 Opus 5.6 `APPROVE`（非敏感 B 級，正常完成免後審）。
- **V3 五分鐘真實驗收（2026-12-31，`eval-fileury-20261231-v3-5m`，run `run_2cd8c980-99ec-4a36-baf1-ffef9622e0af`，HEAD `063714d2`＋未提交工作樹）**：`completed`／`agent_stopped`／unsolved，0 提交／0 驗證，`problems: []`、`traceComplete: true`；實際 293.0s（設定 `wallClockMs=300000`，提前 7s 由 agent_stopped 結束，非預算耗盡）；103 calls／429,840 tokens lowerBound（1 次不可得）／52 jobs／29 hops；模型峰值 5≤6、queueWait 最大 0ms。V3 判據：branch-only 峰值 4、≥3 累積 100.53s（≥75s；最長連續 52.30s；≥4 累積 51.24s）、含 lead 峰值 5／≥3 217.86s、`branch.batch.maxConcurrent=4`；branch.auto started requested 4、lead 首請求 0.10s 早於首 branch return 52.04s；52 jobs（47 單／4 雙／1 三 probe），5 個多 probe 全部 `maxConcurrent == probes`、`failedToStart=0`；3 份 structured 報告（目標觀察 51.8→52.2、材料盤點 101.0→118.5、鏈驗證 218.3→274.5，第 3 份送達晚於 `reportBy` 49.5s），第 4 分支 225.3s `timed_out`；branch 無越權、HTTP 僅 GET/HEAD/OPTIONS、`cleanup_error=0`、補派 0 次（未曝光）；清理完成。判讀：工程＋曝光主要判據達標；V3-01 實跑 293.0s 未滿 300s 與第三份報告逾期送達需註記；V3-E 耗時改善未證明，n=1 不宣稱解題收益。

---

## Step 0：根源審查

本任務命中完整審查條件：（1）同一未曝光訊號（`parallel: true` 為 0）在 `23614715` 補上預覽、工具說明與中點提醒後仍在真實 30 分鐘 run 再現；（2）既有測試鎖住 `parallel` 參數與單一 solver 工具集合；（3）單會話序列推理的延遲前提與模型會主動 opt-in 並發的前提均已失效。

### 六題核對

1. **現象（基準 `23614715` 與現行 `063714d2` 皆存在）**：
   - **多 probe 並行從未被模型主動開啟**：
     - 實碼位置：`apps/launcher/src/tools.ts:212`（`parallel: opt(Type.Boolean())`）、`apps/launcher/src/job-tools.ts:237-238,496`（`args.parallel === true` 時才啟用 `Math.min(PROBE_PARALLEL_LIMIT, probes.length)`，預設為 `1`）。
     - 結構化 run 證據：probes 30 分鐘 run（`96dc1deb`）共 115 個准入 job、7 次多 probe、`parallel: true` 為 **0**；hardening 30 分鐘 run（`23614715`）共 94 個准入 job、18 次多 probe（76 次單 probe）、`parallel: true` 仍為 **0**；模型工具參數從未出現 `parallel` 鍵；即使中點提醒於 request 81 送達並明示 `parallel:true`，後續 9 次多 probe 呼叫的 `parallel` 仍全為 `false`；前 300 秒內已有 22 次 job、8 次多 probe（本輪直接以 trace 結構化欄位統計）。
     - 觀測缺口：`tools.ts:233` 的 `job.probes` 僅記錄請求層 `parallel` 布林值，未記錄實際量測到的 `maxConcurrent`（峰值同時在途 probe 數）。
   - **單題內無並發推理與多路線探索**：
     - 實碼位置：`apps/launcher/src/launch.ts:114` 僅對多題做 `Promise.all`；`apps/launcher/src/solve.ts:252,330` 每題只建立 1 個線性 `solver` 會話（僅驗證時另開同步阻塞的 `verifier` 會話）；`apps/launcher/src/model-stream.ts:39` 的 `ModelGateway` 無全域模型請求並發上限；`apps/launcher/src/job-tools.ts:154-179` 的 `ToolContainers` 只有 `removeAll()`，缺少 per-session 即時清理。
     - 結構化 run 證據（2026-12-30 壓縮品質驗收 Run 分析報告）：單題 30 分鐘內約 23 分鐘花在序列模型回合等待（260 回合中 247 次僅 1 個 tool call）、僅約 7 分鐘花在工具執行；所有假設共用單一線性上下文，互相擠壓視窗。

2. **引入來源**：
   - `96dc1deb` 引入 solver `ctf_job_run` 的 `probes` 陣列與可選 `parallel: boolean`（預設 `false`）。
   - `23614715` 在同一架構上完成 probe 清理、每 probe 短預覽、截斷與 EOF 傳遞、確定性 `exitCode`/`signal`、`beforeStart` 扣額度、壓縮自訂序列化與中點提醒加固。
   - `baf9af81` 奠定單題單 `solver`＋按需 `verifier` 的 `solve.ts` 主迴圈、`RunBudget`、`ModelGateway` 與 `ToolContainers`。

3. **當時理由與前提**：
   - `parallel` opt-in 預設序列是為避免模型把有順序依賴的命令放進同一個 `probes` 陣列造成競態，假設模型會在獨立探針時主動設 `parallel: true`。
   - 單題單 solver 假設靠腳本批次化與單線探索即可在時間上限內收斂，不需子會話隔離與協調。

4. **前提現況**：
   - **已失效**：
     1. 模型在兩次完整 30 分鐘真實 run、共 25 次多 probe 呼叫中從未傳入 `parallel` 鍵（0/25），即便 `solver.md` 與中點提醒都已明寫；把執行並發決策交給模型可選布林參數在實測中已失敗。
     2. 僅靠工具層批次化無法消除單線推理延遲與多假設上下文汙染；當單題同時存在多個待測攻擊面或靜態／動態線索時，單一線性會話仍受限於單次模型往返延遲。
   - **仍成立且必須保留（`23614715` 完整留存）**：
     1. `probes` 作為 solver `ctf_job_run` 唯一入口（1–16 筆具名 argv）與 `PROBE_PARALLEL_LIMIT = 4` 上限。
     2. `23614715` 全部加固：`settleProbe` 冪等主機／容器行程組回收與 `reapIncomplete`、容器 `.missing` 檢查與 pid 檔清理（`kill -s 0`）、`streamsComplete` 與 `cap.truncated` 傳遞、輸入順序成對 `job.exitCode`/`signal`、多 probe 512B 短預覽（`encodeBoundedExcerpt`、`previewOmitted`）與 offset、單 probe 原始無標記串流、`beforeStart` 准入扣額度與容器前快檢、壓縮 `serializeForCtfSummary`／`writtenFiles` LRU 整條取捨／`retryAfterLength`／`formatEvidenceLine`／`compaction.headroom` 最小重注口徑／中點提醒。
     3. Pi 公開 SDK 邊界、宿主綁定身分／路徑／雜湊／預算／狀態、可信單一提交者與 `product/` 反洩露規則。

5. **補丁史**：
   - `f256b73d`（可選 `variants`）採用率 0 → `96dc1deb` 改為必填 `probes`＋可選 `parallel` → `23614715` 強化預覽並於中點提醒與 `solver.md` 明示 `parallel: true`。結果多 probe 採用數自 7 升至 18，但 `parallel: true` 始終為 0。證明再疊提示詞或提醒只改變文字、無法改變 opt-in 預設行為。

6. **替代方案比較**：
   - **局部修正（僅強化 prompt／提醒或把 `parallel` 改預設 `true` 但保留開關）**：前者已實測失效；後者留下冗餘開關與兩套路徑，且不解決單題內只能單線推理的瓶頸。
   - **改寫／取代（選定）**：
     - 模組 A：直接移除 solver `ctf_job_run` 的 `parallel` 參數與序列模式分支，多 probe 由 host 一律最多 4 路並行，補上量測 `maxConcurrent` 與明確順序依賴契約；舊設定鍵同次移除不並存。
     - 模組 B：在 Pi 公開 SDK 上由宿主編排單題「1 lead + 1–5 branch」並發（`ctf_solver_branch_run`＋`ctf_branch_report`），搭配 `BranchBudget` 子上限（V1；V2 改為時間-only）、全域模型請求 semaphore、工作區／cookie／HTTP 唯讀預設隔離、lead 單一提交與 branch 結束即時容器回收。（V1 決策：）Lead 在分支批次期間阻塞等待，實際同時推理工作的是 N 個 branch solver；`solverMaxBranches` 支援 `0..5`，設為 `3..5` 即 3–5 個並發工作 solver。V2 已改為背景並發，見 V2.1 與版本換算。
   - **直接移除 `probes` 或不做分支並發**：移除 `probes` 會退回全單指令 job；不做分支並發則單題內 23 分鐘級序列模型等待無法結構性壓縮。

**根源類別認定**：

- **模組 A（`parallel` opt-in）**：**設計方向錯誤＋前提過期**（將執行期並發決定權錯置於模型可選布林參數；須取代原機制並同次移除 `parallel` 鍵，不並存）。
- **模組 B（單題單會話序列瓶頸）**：**能力擴充（設計缺口）**（既有單線會話並非實作錯誤，單線等待占牆鐘大宗是擴充分支並發的理由；在保留既有單題 lead／多題 `Promise.all` 與全部 `23614715` 加固的前提下擴充受控分支並發，不宣稱解題收益）。

---

## 開源架構對照（基於本倉既有分析）

本設計對照本倉既有離線分析（[並發能力落差分析](../../analysis/2026-12-30-concurrency-gap-analysis.md)、[上下文與記憶壓縮策略分析](../../analysis/2026-12-29-context-compaction-strategies-and-options.md)與 2026-12-30 壓縮品質驗收 Run 分析報告），只採納架構層級經驗，不引入框架依賴：

| 開源參考 | 關鍵機制 | 本設計的對應與取捨 |
| --- | --- | --- |
| **Claude Code subagents** | 隔離上下文、並行調查、回傳精簡摘要給主代理、禁無限遞迴 | 每個 `branch` 為獨立 Pi 會話與私有 `work/`，僅回傳有界 `BranchOutcome` 摘要；`ctf_solver_branch_run` 僅對 lead 建立，結構上禁止巢狀分支 |
| **Cline / Roo Code subtask（boomerang）** | 父任務派發結構化子任務、子任務完成後結構化回傳，由父代理保留全域規劃與最終變更 | Lead 以 `ctf_solver_branch_run` 派發具名假設分支；Branch 以 `ctf_branch_report` 結構化回報；僅 Lead 能改寫 `notes`/`exploration` 與執行提交／驗證 |
| **OpenHands CodeAct / delegation / background session** | 單次執行批次腳本降低模型往返；受限範圍委派與獨立會話生命週期 | 模組 A 多 probe 一律 host 並行降低工具牆鐘與往返；模組 B 為受限子會話並由 host 統一管轄取消樹與資源回收（V1 採批次同步等待；V2 改為背景派發，仍不加輪詢工具，保持單一控制點） |
| **PentestGPT / D-CIPHER（planner / executor / task tree）** | 高層規劃與全域狀態（planner）和專注執行（executor）分離，防止未驗證前提汙染共享知識庫 | Lead 獨佔 `Notes`、`ExplorationLedger` 與策略收斂；Branch 不得直接寫入共享筆記，回報須區分 `fact`／`hypothesis`／`refuted`／`clue`，由 Lead 審視後才升級 |
| **SWE-agent / EnIGMA（觀察折疊／evidence ref）** | 原始長輸出保留於宿主檔案，模型上下文只傳有界預覽與穩定引用 | 保留 `23614715` 的每 probe 512B 預覽＋offset；Branch 完整對話留於 `trace.jsonl`/`blobs.jsonl`，交回 Lead 的只有有界報告與經宿主核實的不可變 `published/<ref>.bin` 引用 |

---

## 不可破壞的架構不變條件

1. **Pi 公開 SDK 邊界不變**：所有會話（lead、branch、verifier）皆透過 `openAgent` 呼叫 Pi 公開 `createAgentSession`／`ExtensionFactory`／`ModelRuntime`；不 fork Pi、不自建求解迴圈或 JSON 動作協議；所有模型請求只經 `model-stream.ts` 出口。
2. **宿主綁定身分、路徑、雜湊、預算與狀態**：session ID、role、workDir、published ref、HTTP 允許方法、分支時間上限與執行狀態全由 host 閉包綁定；模型參數不能改寫身分、跨目錄讀寫或放寬上限。
3. **單一可信提交者與可信驗證**：只有 lead（`role: 'solver'`）擁有 `ctf_package_publish`、`ctf_verify_candidate`、`ctf_completion_request`；branch 報告永遠不能改寫題目 `solved`／`verified` 狀態，也不觸發裁判；`CompletionRequests` 的挑戰鎖、attempt 計數、`wrong_answer` 與 `unknown` 禁重送規則完全不動。
4. **共享預算精確守恆**：branch 消耗的每筆 model call、token、job 與 HTTP hop 皆即時透過共用 `RunBudget` 記帳，不多算、不少算；`usage` 不可得記 `unavailable`，不以 0 或估算代替。
5. **完整保留 `23614715` 加固**：`probes` 截斷／EOF 完整性、容器 `.missing` 與 pid 清理、每 probe 預覽、確定性 `exitCode`/`signal`、`beforeStart` 扣額度與壓縮保真／中點提醒不回退。
6. **反洩露與通用性**：所有程式碼、設定、產品提示、文件與測試不含任何題名、旗標樣式、端點或單題解法；`tests/tools/product-assets.test.ts` 持續守門。
7. **Trace 同步與歸屬不變**：每筆事件維持同步寫入與單調 `seq`，帶精確 `session`/`role`/`challenge`；呼叫端不得在 `trace.blob()` 與對應 `trace.event()` 之間插入 `await`，確保並行會話不交錯歸屬 `#blobRedactions`。

---

## 模組 A：`ctf_job_run` 多 Probe 一律並行

### A.1 Schema、參數拒絕與工具說明（`apps/launcher/src/tools.ts`）

- **移除 `parallel` 開關**：非 verifier（即 lead `solver` 與 `branch`）的 `ctf_job_run` 參數改為：

  ```ts
  parameters: obj({
    ...(verification
      ? { argv: list(str(), 1, 32) }
      : { probes: list(obj({ name: str(64, 1), argv: list(str(), 1, 32) }), 1, 16) }),
    timeout_ms: opt(int(1, 600_000)),
    ...(async ? { wait_ms: opt(int(0, 30_000)) } : {})
  })
  ```

  因 `obj()` 設定 `additionalProperties: false`，若模型傳入 `parallel: true` 或 `parallel: false`，將在 `prepareArguments` 階段直接拒絕（`executed: false`、`isError: true`、不觸發 `beforeStart`、不扣 `budget.jobs`），不與舊參數並存。

- **依賴順序契約（`ctf_job_run` description）**：
  - 明確寫出：提供 `probes`（1–16 個具名 `argv`；單一實驗為長度 1 的陣列），當 `probes.length > 1` 時，**host 一律以最多 4 路並行執行**；每個 probe 有獨立 `timeout_ms`，輸出仍依輸入順序寫入 job 串流並附 host 分隔標記與每 probe 的 512B 短預覽／offset。
  - 明確寫出順序契約：**若多個步驟存在執行順序或共用檔案讀寫依賴，必須放進同一個 probe 腳本（如 `["sh", "-c", "step1 && step2"]`）或拆成先後多次 `ctf_job_run` 呼叫，不可假設同次 `probes` 陣列依序執行。**
- verifier 的 `ctf_job_run` 維持單一 `argv`，不受影響。

### A.2 `JobManager.run` 與 `runProbes`（`apps/launcher/src/job-tools.ts`）

- **`JobManager.run` 簽章與驗證**：
  - 當 `args.probes !== undefined` 時：若 `args.argv !== undefined` **或** `args.parallel !== undefined`，拋出 `new JobRefused('probes')`（徹底拒絕舊鍵，避免內部呼叫殘留）。
  - 改呼叫 `this.runProbes(binding, checkProbes(args.probes), args, operation)`，移除 `parallel: boolean` 參數。
- **一律並行與實際並發度量測**：
  - `runProbes` 的 worker pool 上限固定為 `const limit = Math.min(PROBE_PARALLEL_LIMIT, probes.length)`（單 probe 時 `limit = 1`，零額外開銷；2–16 個 probe 時 `limit = min(4, probes.length)`）。
  - **不把 worker 啟動數當實測值**：每個 probe 在子行程實際取得 `child.pid` 後記 `spawnedAt = Date.now()`，在 `child` 的 `exit`/`error`（或收尾時尚無 exit 的 abort）記 `exitedAt = Date.now()`；`maxConcurrent` 以 sweep line 掃描所有 `spawnedAt !== undefined && !failedToStart` 的 `[spawnedAt, exitedAt)` 區間峰值，**不含啟動失敗（pid 未建立或 `.missing` 判定）與 reapIncomplete 回收期**。
  - 於 `job.probes` 內部結構新增 `maxConcurrent: number`（由上述區間計算，並非 `active.size`）、`started: number`（實際取得 pid 的 probe 數）。
  - `JobOperation` 新增選用回呼：

    ```ts
    onProbesSettled?: (stats: {
      job: string;
      probes: number;
      started: number;
      concurrencyCap: number;
      maxConcurrent: number;
      state: JobState;
    }) => void;
    ```

  - 在 `finish(job)` 設完 `job.settled = true` 之前，若 `job.probes` 存在且提供 `onProbesSettled`，以 `try { ... } catch {}` 保護呼叫（避免 trace 寫入失敗阻礙 `job.done.resolve()`）。
  - 反例保護：兩個缺指令 probe 的 `maxConcurrent` 必須為 `0`（`started: 0`），不得因 worker 同 tick 呼叫 `launch()` 而虛報 2；一個正常＋一個缺指令時 `maxConcurrent` 為 `1`。
- **完整保留 `23614715` 全部實作**：
  - `PROBE_EXCERPT_BYTES = 512`、`encodeBoundedExcerpt`、多 probe `stdoutExcerpt`/`stderrExcerpt` 與 `stdoutOffset`/`stderrOffset`、單 probe 無分隔標記、容器 pid key `${id}-p${index}`、`settleProbe` 主機／容器回收與 `reapContainerProbe`（`kill -s 0`、`.missing`、pid 清理）、`streamsComplete` 與 `cap.truncated` 傳遞、輸入順序成對 `job.exitCode`/`signal`、`beforeStart` 扣額度時機，全數原樣保留。

### A.3 Trace、中點提醒、提示與文件同步

- **Trace 事件（`tools.ts`）**：
  - `job.probes`（在 `beforeStart` 發出，拒單不記）：移除 `parallel` 欄位，改記 `{ session, role, challenge, toolCallId, probes: count, concurrencyCap: Math.min(PROBE_PARALLEL_LIMIT, count) }`。
  - `job.probes.settled`（在 `onProbesSettled` 發出，涵蓋同步、非同步、逾時與取消）：`{ session, role, challenge, toolCallId, job, probes, started, failedToStart, concurrencyCap, maxConcurrent, state }`；`maxConcurrent` 是基於實際 spawn→exit 子行程區間的實測峰值，供結構化驗收使用。
- **中點提醒（`apps/launcher/src/solve.ts`）**：
  - 移除 `（可設 parallel:true）`，改為 `（由宿主自動最多 4 路並行）`；維持單次觸發、條件與 ≤ 360 UTF-8 bytes 上限不變。
- **產品提示（`product/agents/solver.md`，獨立派單 B 級 `productMethodAssets: yes`）**：
  - 更新 `ctf_job_run` 說明：移除 `並設 parallel: true`，改寫明多 probe 由宿主一律最多 4 路並行，有順序或寫檔依賴的步驟放同一 probe 腳本或拆 job。
- **文件（`docs/development/run-lifecycle.md`）**：
  - 同步 `job.probes`／`job.probes.settled` 欄位與一律並行契約，移除 `parallel` 開關說明。

---

## 模組 B：Lead + Branch Solver 並發

### B.1 Profile 與 Pi 設定擴充

#### 1. `apps/launcher/src/profile.ts` 與 `config/release-profile.schema.json`

在 `budget` 新增四個可選欄位（嚴格未知欄位拒絕不變，既有 profile 省略時 100% 向後相容）：

| 欄位 | 型別與範圍 | 預設值 | 說明 |
| --- | --- | --- | --- |
| `solverMaxBranches` | integer `0..5` | `0` | 單題同時在途的 branch solver 上限（自動與手動合計）。`0` 表示關閉（不對 lead 註冊 `ctf_solver_branch_run`）。branch 在背景與 lead 同時工作（總會話為 1 lead + N branch，換算見版本換算） |
| `solverBranchHttpMode` | enum `'readonly' \| 'shared'` | `'readonly'` | branch 對授權目標的 HTTP 模式。`'readonly'` 僅放行 `GET`/`HEAD`/`OPTIONS` 且無 body；`'shared'` 需明確 opt-in，允許全 HTTP 方法與 body（仍為每 branch 獨立 `CookieJar` 與共用速率／hop 限制） |
| `maxConcurrentModelRequests` | integer `1..16`（選填） | 未設定（未啟用 branch 時不建立 semaphore；`solverMaxBranches > 0` 且未設定時 effective 預設 `min(16, solverMaxBranches + 2)`） | 整個 run（跨多題、lead、branch、verifier）同時在途的供應商模型 HTTP 請求上限（全域 semaphore）；省略且未啟用 branch 時不建立 semaphore，與現行無上限行為一致 |
| `solverBranchAutoStart` | boolean | `true`（僅在 `solverMaxBranches > 0` 時有意義） | 開 lead 會話前由 host 在背景派出一批 `min(solverMaxBranches, 可用角度數)` 個通用調查分支，與 lead 同時執行，回報之後以訊息送達（V2.1）；設為 `false` 時只有 lead 主動呼叫 `ctf_solver_branch_run` |

驗證規則：

- 四欄位皆列入 `BUDGET_FIELDS` 並同步至 `config/release-profile.schema.json`（符合 `tests/agent/config.test.ts` 的欄位一一對齊測試）；`maxConcurrentModelRequests` 為可省略欄位，`profile.ts` 保留 `undefined`，由 `launch.ts` 在 `solverMaxBranches > 0` 時套用 effective default `min(16, solverMaxBranches + 2)`。
- `solverBranchHttpMode` 非 `'readonly'`／`'shared'` 時拋 `invalid budget.solverBranchHttpMode`；若 `solverMaxBranches === 0` 且明確寫 `solverBranchHttpMode: 'shared'`，直接拒絕（`invalid budget.solverBranchHttpMode: requires solverMaxBranches > 0`，fail-closed 避免誤以為已生效）。
- `solverMaxBranches === 0` 時不載入 `product/agents/branch.md`（見下），既有自訂 `--product` 目錄與 profile 維持相容；`solverBranchAutoStart` 在 `solverMaxBranches === 0` 時無效果。

#### 2. `apps/launcher/src/pi-config.ts` 與 `apps/launcher/src/prepare.ts`

- `pi-config.ts`：
  - `LoadedPiConfig['agents']` 擴充為 `Readonly<Partial<Record<'solver' | 'branch' | 'verifier', string>>>`。
  - `agentModels` 接受 `'solver' | 'branch' | 'verifier'`，其餘未知角色仍拒絕（`tests/agent/config.test.ts` 的未知角色 `coordinator` 負向測試維持通過）；錯誤文字同步為 `agents.${name} is not a product role (solver, branch, verifier)`。
  - branch 實際模型解析順序：`prepared.pi.agents.branch ?? prepared.pi.agents.solver ?? prepared.pi.model`，既有 Pi 設定檔零改動即可運行。
- `prepare.ts`：
  - `PreparedRun['prompts']` 擴充為 `{ solver: string; branch?: string; verifier: string }`。
  - `loadPrompts(productDir, secrets, loadBranch)` 僅在 `budget.solverMaxBranches > 0` 時載入 `product/agents/branch.md`（缺檔才 `Blocked`；關閉分支時不載入，維持自訂 `--product` 目錄相容）；啟用時組裝為 `[shared, await role('branch'), '# 可用 Skill\n\n以 `skill` 工具讀取。\n\n' + skillIndex(skills)]`。
  - `product/agents/branch.md` 標題使用 `# 角色：branch`（避免與 `角色：solver` 子字串碰撞，維持 `tests/agent/security.test.ts` 角色過濾語義安全）；實作順序上產品派單的 `branch.md` 需先到位，或啟用分支的測試先使用含該檔的 fixture，否則宿主包單獨 `npm run check` 會缺檔。

### B.2 新 Lead 工具：`ctf_solver_branch_run`（`apps/launcher/src/tools.ts`）

派發、名額、時間與預算行為以 V2.1–V2.2 為準。V1 的同步等待、分支子配額（`max_steps_per_branch`／`max_jobs_per_branch`）、50% 共用預算切池、`insufficient_budget` 拒絕與「把分支回報附入初始任務訊息」均已移除。

- **可見性與註冊邊界**：僅在 `b.role === 'solver'` 且 `s.budget.limits.solverMaxBranches > 0` 時建立；`branch`、`verifier` 與關閉分支的 run 都沒有此工具。
- **執行模式**：`sequential: true`；只做准入與派發，立即返回 `{ batch, started }`，結果以訊息送達。
- **參數 Schema**（根層 `obj()`，`additionalProperties: false`）：

  ```ts
  parameters: obj({
    branches: list(obj({
      name: str(48, 1),
      hypothesis: str(600, 1),
      focus: str(1200, 1),
      stop_condition: opt(str(400, 1)),
      evidence_refs: opt(list(str(200, 1), 0, 8))
    }), 1, solverMaxBranches),
    timeout_ms: opt(int(5_000, 300_000))
  })
  ```

- **准入檢查**（任一不符在建立任何子會話前拒絕）：`hooks.active()`（run 已停止即拋 `ToolRefused('run stopped')`）；`branch.name` 不可為純空白且同批不重複；在途分支會話加本次要求數不超過 `solverMaxBranches`（否則 `branch_slots`）；距 `reportBy` 不足 10 秒回 `insufficient_time`。
- **開場自動批次**：`solverBranchAutoStart` 為真時宿主在背景派出首批（角度與時點見 V2.1），記 `branch.auto`；不偽造 `tool.start`／`tool.end`。

### B.3 Branch 角色、會話隔離、工具集與 `ctf_branch_report`

#### 1. 會話與狀態隔離（`apps/launcher/src/solve.ts`）

每個 branch 以獨立非同步任務並行執行（每個分支各自接住成敗；run 層級故障時先等其他分支回收完再往外拋）：

- **Session ID**：`${challenge.id}-branch-${batchSeq}-${branchIndex}`（1-based，run 內唯一）。
- **目錄**：透過 `bind()` 取得私有 `workDir = join(base, 'work', session)`、唯讀共享 `materialsDir`、共享 `publishedDir`；因 `role === 'branch'`，**不配發 `callbacksDir`**（`bind()` 現有 `role === 'solver'` 條件自然生效）。
- **獨立 `ChallengeState`**：每個 branch 建立專屬 `branchState`：
  - 獨立 `jar: new CookieJar()`（不與 lead 或其他 branch 共用 cookie）。
  - 獨立 `httpBodies: new Map()`（不與 lead 混用 HTTP 擷取快取）。
  - 獨立 `loadedSkills: new Set()`（不耗用 lead 的 SkillRouter 配額）。
  - `notes` 與 `exploration` 雖受型別約束存在於 `ChallengeState`，但 branch **沒有**任何 notes／exploration 工具，永不讀寫 lead 的 `state.notes` 與 `state.exploration`。
- **壓縮與 hooks**：branch 使用 Pi 預設摘要（不接 CTF 自訂摘要快照、`SkillRouter`、`ActionTracker`，不送中點提醒），壓縮後以 `buildCompaction` 重注有界派單摘要（V2.2）。

#### 2. Branch 工具集（`branchTools()` in `apps/launcher/src/tools.ts`）

| 工具類別 | 是否提供給 `branch` | 邊界與隔離細節 |
| --- | :---: | --- |
| `ctf_workspace_{list,read,search,write,diff,view}` | ✅ | 綁定 branch 私有 `work/`、唯讀 `materials/` 與唯讀 `published/` |
| `ctf_job_{run,read,cancel}` | ✅ | `ctf_job_run` 走模組 A 一律並行 `probes`（上限 4），強制 `async = false`（不暴露 `wait_ms`，避免殘留背景 job）；用量經 `BranchBudget` 記入共用 `RunBudget`（沒有分支子配額） |
| `ctf_http_request`（及 `allowHttpBatch` 時的 `ctf_http_batch`） | ✅（有目標時） | 預設 `readonly`：schema 僅允許 `method: GET\|HEAD\|OPTIONS` 且無 body／`body_pacing`，同時在 `http-tools.ts` 執行層強制檢查 `allowedMethods`；`shared` opt-in 時放行全方法與 body（仍禁 `body_pacing`、仍用獨立 `CookieJar`、受全域 hop、rate 與分支在途上限限制） |
| `ctf_artifact_publish` | ✅ | 可將 branch 的 `work/`、job 或 HTTP 擷取固定為不可變 `published/<ref>.bin`，來源記 branch `sessionID`/`execution`；供 lead 與 verifier 驗證引用 |
| `ctf_artifact_read` | ✅ | 唯讀讀取 lead 或其他 branch 已發布的 `published/<ref>.bin` |
| `skill` | ✅ | 唯讀查閱產品 Skill 與參考檔 |
| `ctf_branch_report` | ✅（branch 專屬） | `sequential: true`，單次登記結構化結論；成功後 host 設定 `branchClosing` 拒絕新模型／工具准入，配合 `finish: true` 與批次結束後強制關閉會話（不單靠 Pi `terminate`） |
| `ctf_package_publish`、`ctf_package_read` | ❌ | 不建立；打包與候選僅限 lead |
| `ctf_verify_candidate`、`ctf_completion_request` | ❌ | 不建立；驗證與提交僅限 lead |
| `ctf_solver_branch_run` | ❌ | 不建立；結構上禁止巢狀分支 |
| `ctf_note_{write,read}`、`ctf_exploration_{plan,result}` | ❌ | 不建立；題內共享筆記與探索帳本僅限 lead |
| `ctf_callback_{create,poll,close}` | ❌ | 不建立；OOB 通道僅限 lead |
| `ctf_experience_{search,read}` | ❌ | 不建立；跨 run 經驗檢索由 lead 負責 |

#### 3. Branch 派單訊息與 `ctf_branch_report` 契約

- **派單任務文字**：由 host 組裝（與 lead `taskFacts` 共享授權目標、材料清單，但不附提交資訊），明確列出：
  - 分支名稱、目標假設（`hypothesis`）、調查焦點（`focus`）、停止條件（`stop_condition`）、lead 提供的參考代號（`evidence_refs`，標明為參考線索而非事實）、當前 HTTP 模式（`readonly` 或 `shared`）、本分支可用時間（秒，V2.2），並要求完成前呼叫 `ctf_branch_report` 一次，必要證據先以 `ctf_artifact_publish` 固定。
- **`ctf_branch_report` Schema**：

  ```ts
  parameters: obj({
    status: oneOf(['confirmed', 'refuted', 'inconclusive', 'blocked']),
    summary: str(2000, 1),
    findings: list(obj({
      kind: oneOf(['fact', 'hypothesis', 'refuted', 'clue']),
      claim: str(500, 1),
      evidence_refs: opt(list(str(200, 1), 0, 8))
    }), 0, 12),
    recommended_next: opt(str(500, 1)),
    evidence_refs: opt(list(str(200, 1), 0, 16))
  })
  ```

- **宿主核實與防偽（Evidence Ref 驗證）**：
  - `ctf_branch_report` 僅允許成功登記一次；重複呼叫拋 `ToolRefused('branch report already registered')`。
  - 宿主只接受**本 run 本題已登記的不可變 artifact publication**（`published/<ref>.bin` 的 ref）作為有效證據；對所有 `evidence_refs`（頂層與各 finding 內）逐項向 `s.candidates.publications` 核對；任何查無登記的字串（包含裸 job UUID、HTTP resource UUID、假造 ref）一律列入 `unverifiedRefs`，不得只憑形狀放行。回報中明示「存在不代表支持該主張」，僅供 lead 查證。
  - 報告參數中核實通過者先彙整為 `reportedRefs: Array<{ ref, path, size, sha256, sourceKind }>`；會話結束後再以 branch `sessionID` 快照補齊**本 branch 親自發布的所有 publications** 為最終 `publishedRefs`（避免模型漏寫 ref 或同回合 `ctf_artifact_publish` 尚未完成就漏收）。lead 收件摘要與壓縮索引對兩類引用的投影見 V3.5。
  - 成功登記時只設定 `branchClosing = true` 並回傳 `{ value: { registered: true, status, reportedRefs, ...(unverifiedRefs.length ? { unverifiedRefs } : {}) }, finish: true }`；**不能假設 `finish: true` 一定終止 Pi 會話**：Pi 只在一批所有工具結果都 `terminate` 時停止。若模型同回合送出 `ctf_artifact_publish` 與 `ctf_branch_report`，`branchClosing` 只拒絕**新**模型／工具准入，已在同一批執行的 publish 可完成；會話結束（`prompt` 返回）後 host 若仍活躍就強制關閉，已登記的報告結果優先於後續錯誤或逾時，`branch` 的 finally 仍執行清理，最終 `publishedRefs` 在會話結束後彙整。
- **收尾與未報告降級**（V2.2）：`softDeadline = 批次截止 − branchReportReserveMs`（批次時長兩成、5–20 秒、不超過一半），之後不開新 job 並提醒回報一次；正常停下卻沒有回報時再請它回報一次。仍未回報時宿主依實際終止原因記 `timed_out`／`cancelled`／`failed`／`no_report`，保留最後一段非空模型文字（≤ 2,000 bytes，`reportSource: 'last_text' | 'none'`、`unstructured: true`），附 `publishedRefs` 與實際 `usage`；已登記的結構化回報優先。

### B.4 生命週期、取消樹、容器回收與 Trace

1. **取消樹（Cancellation Tree）**：
   - `launch.ts` 的 `stop(reason)` 建立並持有 run-level `AbortController`，透過 `agents` 集合中止全部已登記會話（lead + 所有在途 branch + verifier）、呼叫 `jobs.cancelAll()`，並將其 `AbortSignal` 經 `SolveContext.signal` 同步供自動批次使用（不依賴 Agent 的 `abort()`，因 Pi 對閒置會話無效）。
   - `solve()` 開場先在背景派出自動批次，再開 lead 會話；派發前、lead `open()` 後與首次 `ask()` 前同步檢查 `ctx.stopped() || ctx.signal.aborted`，已停止就不建立、不送出，仍寫出 `challenge.end` 的停止原因。
   - 每個批次（自動與手動）各有自己的 `AbortController`：取消來源是 run 停止的 `ctx.signal` 與本題收尾（`shutdown()`），不綁派發它的工具呼叫；批次計時器到期（原因 `branch_timeout`）中止該批。
     - **已中止檢查是同步 guard，不只依賴事件監聽**：`open()` 前、`open()` 完成後、首次 `ask()` 前、每次 `ask()`/補報前都檢查 `batchAbort.signal.aborted || ctx.stopped()`；成立就直接跳過 `ask()`、關閉 session 並清理，補掛監聽時亦先檢查已中止（Pi 在會話閒置時 `abort()` 無效，且已中止的 `AbortSignal` 不會再觸發新 listener）。
   - 每個 branch 透過 `ctx.register(branchAgent)` 登記至 run 集合，並監聽 `batchAbort.signal` 呼叫 `void branchAgent.abort()`。
   - 單一 branch 的失敗或逾時只終止該 branch 自身，不中止兄弟 branch，也不觸發 `ctx.fatal()`；`softDeadline` 後的新 job 拒絕（`BranchBudgetExceeded`）只拒該次呼叫。
2. **Job 與容器即時清理**：
   - 在 `JobContainers` 介面新增選用方法 `remove?(sessionId: string): Promise<void>`；`ToolContainers` 實作 `remove(sessionId)`（重用與 `removeAll()` 相同的 `docker rm -f`＋`container inspect` 確認邏輯；若刪除失敗保留在 `started` map 讓 run 結尾 `removeAll()` 重試並回報錯誤）；容器名稱以 `${prefix}-${session}` 為基礎時加短 hash 確保 120 字元截斷後兄弟 session 不會撞名。
   - `JobManager.cleanupSession(sessionId, waitMs)`：`cancelAll(sessionId)` → `containers.remove(sessionId)` → 釋放該 session 已 settled 的 job 記錄；超過 `waitMs`（分支為 5 秒）回 `'pending'`，回收在背景繼續。清理失敗或超時只記 `branch.cleanup_error` 與分支結果，由 run 結尾 `removeAll()` 重試並決定 run 成敗。
   - 每個 branch 在 `finally` 必執行：`unregister()` → `branchAgent?.close()` → `await ctx.services.jobs.cleanupSession(branch.session)`。
3. **Trace 事件**：
   - 單一 branch 派發：`handoff.dispatch`（相容 `scripts/trace.ts handoff`，新增 `kind: 'branch'`、`batch`、`branchIndex`、`name`、`httpMode`、`subBudget`）。
   - 單一 branch 交回：`handoff.return`（新增 `kind: 'branch'`、`batch`、`branchIndex`、`name`、`usage`、`durationMs`、`publishedRefs`）。
   - 批次總結：`branch.batch` `{ session, role: 'solver', challenge, toolCallId, trigger: 'auto' | 'lead', batch, requested, maxConcurrent, httpMode, outcomes: [{ name, session, status, modelCalls, observableTokens, observableTokensIsLowerBound, usageUnavailable, jobs, httpHops, durationMs }] }`；`observableTokensIsLowerBound` 與 `usageUnavailable`（供應商沒回報用量的次數）讓讀者分得出精確值與下界。`maxConcurrent` 以單調時鐘量各分支會話「首次送出派單訊息到最後一次 `ask` 返回（含補報）」的窗口重疊峰值（第二輪 N10）：不含開會話、關閉與清理，開會話期間就取消的分支沒有窗口，窗口內仍含模型名額排隊與壓縮。V2 歷史樣本的 `branch.batch.maxConcurrent` 用舊定義（開會話後至關閉），不能直接比較。lead 不計入批次窗口，`maxConcurrent` 只作會話窗口佐證，驗收量測見 V3.2。
   - 自動批次另有 `branch.auto`（開始／拒絕／跳過與原因）；不偽造 `tool.start`／`tool.end`。`scripts/trace.ts handoff` 對沒有對應 tool 事件的自動交接，`parentReceivedInRequest` 取自帶該分支的回報訊息（頂層 `branches`）與其 `message.delivered`（V2.4）。
   - `challenge.end` 追加非破壞欄位 `branchBatches`、`branchesRun`。

---

## 併發副作用防護矩陣

| 風險面 | 防護機制 | 實碼落點 | 失敗／超限行為 |
| --- | --- | --- | --- |
| **共用預算超支／互殺** | `BranchBudget` 只管分支時間與回報後封閉，沒有分支子配額；模型、token、job、hop 准入全部委派共用 `RunBudget` 記帳並累計分支用量（V2.2） | `budget.ts`、`model-stream.ts`、`tools.ts`、`solve.ts` | `softDeadline` 後拒新 job（`BranchBudgetExceeded` 僅 `deadline`），不中止兄弟 branch；全域上限超過仍拋 `BudgetExceeded` 停止 run |
| **背景分支持續消耗共用預算** | 在途分支名額 ≤ `solverMaxBranches`；批次在 `reportBy` 截止（保留 `verifyReserveSeconds() + leadConvergeMs`）；分支 job／HTTP 保留位（V2.2） | `solve.ts`、`job-tools.ts`、`budget.ts` | 名額滿回 `branch_slots`、距 `reportBy` 不足 10 秒回 `insufficient_time`；全域用量耗盡依 `RunBudget` 停止 |
| **供應商並發請求風暴（429）** | `ModelGateway` 內建 FIFO `RequestSemaphore`（僅在 `maxConcurrentModelRequests` 明確設定，或 `solverMaxBranches > 0` 時 effective 預設 `min(16, solverMaxBranches + 2)`；省略且未啟用 branch 時不設上限，維持現行行為）；在 `admitModelCall`、`clock.start()` 與 `startedAt` 之前 `acquire(options.signal)`，在 `#recordResponse` 之後才釋放 | `model-stream.ts`、`launch.ts`、`profile.ts` | 佇列等候不計入 `latencyMs`/`headerMs`/`requestMs` 逾時，另記 `queueWaitMs`；等候中若 `options.signal` 中止立即退隊不洩漏名額；未啟用 branch 且未指定上限時不排隊 |
| **工作區／產物／Cookie／筆記互踩** | 每 branch 私有 `work/<session>/`；`ArtifactPublisher` 沿用原子 `wx`+`rename` 寫入 `published/<ref>.bin` 並記 `sessionID`/`execution`；每 branch 獨立 `CookieJar` 與 `httpBodies`；`Notes`/`ExplorationLedger`/`SkillRouter`/`ActionTracker` 僅 lead 可存取；host 另合併同題所有 session 的 HTTP 擷取索引供 `captureResources` 查詢（不開放額外模型工具）；壓縮快照 `recentPublications` 優先 lead 自己的 publication | `solve.ts`、`tools.ts`、`artifact-tools.ts`、`candidate.ts` | 跨會話 `work/` 不可互見；branch 無法修改 lead 筆記、探索帳本或 cookie；提交來源紀錄不漏 branch 擷取 |
| **目標狀態汙染（HTTP）** | 預設 `solverBranchHttpMode: 'readonly'`：schema 僅限 `GET`/`HEAD`/`OPTIONS` 且無 body／`body_pacing`；`http-tools.ts` 在 `parseMethod` 以 `allowedMethods` 阻擋非允許方法；`shared` 需 profile 明確 opt-in | `profile.ts`、`http-tools.ts`、`tools.ts` | 非唯讀方法於 schema 與 `http-tools.ts` 雙層拒絕（`HttpRefused('method')`）；`body_pacing` 在 branch 一律關閉。注意 readonly 只限制方法，GET 仍可能有副作用、方法覆寫標頭未全面阻擋，列入殘餘風險 |
| **多重提交／越權驗證** | `ctf_package_publish`、`ctf_verify_candidate`、`ctf_completion_request` 只對 lead 建立；`ctf_solver_branch_run` 為 `sequential: true`，lead 是單一會話；驗證與提交工具只對 lead 建立 | `tools.ts`、`solve.ts`、`completion-tools.ts` | branch 呼叫提交／驗證工具直接以未知工具拒絕（`executed: false`）；`CompletionRequests` 單一提交者不變 |
| **Job／容器／Probe 資源膨脹** | 維持 `SESSION_JOB_LIMIT = 2`、`CHALLENGE_JOB_LIMIT = 8`、`PROBE_PARALLEL_LIMIT = 4` 與 `DEFAULT_CONTAINER_LIMITS` 不變，分支合計在途 job ≤ 6、分支 HTTP 在途 ≤ 6（V2.2）；branch 結束即呼叫 `jobs.cleanupSession(branch.session)` 停止 job、移除容器並 `releaseSession` 釋放已 settled／reapIncomplete 的 session job 容量；容器名稱加短 hash 防止長 ID 截斷撞名 | `job-tools.ts`、`solve.ts` | 超過單題 8 個在途 job 或 HTTP 8 在途時可能互相拒絕（正常 feedback，需在驗收觀察）；branch 容器不堆積到 run 結束 |
| **Callback 通道耗盡與 OOB 干擾** | `bind()` 僅對 `role === 'solver'` 配發 `callbacksDir`；branch 無 callback 工具 | `solve.ts`、`tools.ts`、`callback-tools.ts` | branch 無法消耗 per-challenge/run callback 上限或干擾 lead 監聽 |
| **巢狀分支遞迴（Fork Bomb）** | `ctf_solver_branch_run` 僅對 `role === 'solver'` 註冊 | `tools.ts` | branch 呼叫 `ctf_solver_branch_run` 直接被 Pi 拒絕（`executed: false`） |
| **Trace 交錯與歸屬錯位** | 同步 `writeSync` 寫入＋單調 `seq`；每筆事件綁定各自 `session`/`role`/`challenge`；禁止在 `trace.blob()` 與對應 `trace.event()` 之間插入 `await` | `trace.ts`、`agent.ts`、`model-stream.ts`、`solve.ts` | 事件嚴格歸屬來源會話；`scripts/trace.ts handoff` 原生還原每條 branch 交接 |

---

## 精確改動清單

> **V1 歷史清單**（首次實作，2026-12-30）：其中同步首批、子配額、預留帳本、預設 4 名額、初始訊息附回報與舊終態等內容已由 V2.7 與 V3 取代，僅供追溯；現行要求見 V2.5、V2.7 與 V3.6。

### 程式碼與設定（A 級，`boundaryChange: yes`）

| 檔案 | 簽章／行為改動與錯誤語義 | 相容策略 |
| --- | --- | --- |
| `apps/launcher/src/job-tools.ts` | 1. `JobManager.run` 在 `args.probes !== undefined` 時若見 `args.parallel !== undefined` 拋 `JobRefused('probes')`。<br>2. `runProbes` 移除 `parallel` 參數，固定 `limit = Math.min(PROBE_PARALLEL_LIMIT, probes.length)`，以實際 spawn→exit 區間 sweep line 計算 `maxConcurrent`（排除 failedToStart 與 reap 回收期），追蹤 `started`。<br>3. `JobOperation` 新增選用 `onProbesSettled`；`finish(job)` 結算前呼叫。<br>4. `JobContainers` 新增選用 `remove?(sessionId: string): Promise<void>`；`ToolContainers` 實作 `remove(sessionId)`（失敗保留於 `started` 供 `removeAll` 重試）且容器名加短 hash 防長 ID 截斷撞名；`JobManager` 新增 `cleanupSession(sessionId)`（cancelAll → remove → 結果定案後 `releaseSession` 移除該 session 已 settled／reapIncomplete job 記錄）。 | Verifier 單一 `argv` 路徑不變；`23614715` 全部清理／預覽／截斷行為原樣保留。 |
| `apps/launcher/src/candidate.ts` | 增加 host-side 同題 HTTP capture 來源索引／查詢（合併 lead 與 branch 已擷取的 `httpBodies` resource → bytes 對應），供 `complete` 計算 `captureResources`；不新增模型工具、不改變裁判比對。 | 無 branch 時與現行相同；不漏 branch 貢獻的來源紀錄。 |
| `apps/launcher/src/http-tools.ts` | `HttpToolOptions` 新增選用 `allowedMethods?: readonly string[]`（預設 `HTTP_METHODS`）；`parseMethod` 檢查 `allowedMethods`，不符拋 `HttpRefused('method')`。 | 省略 `allowedMethods` 時與現行 100% 相同。 |
| `apps/launcher/src/budget.ts` | 1. 新增 `BranchBudgetExceeded`（非 `BudgetExceeded`）與完整 `BudgetPort` 介面（`limits`、`deadline`、`remaining` 含 `httpHops`、`admitModelCall`/`settleModelCall`/`admitJob`/`admitHop`/`admitHttp`、`verifyReserveSeconds`/`verifyTimeRefusal`、`runningLow`/`pastHalfway`、`snapshot`、`checkJobAvailable`）。<br>2. `RunBudget` 實作 `BudgetPort` 與同步 branch／lead reservation ledger（`reserveBranchBatch`、`releaseBranchBatch`、`registerLead`/`unregisterLead`），並以保留量修正可用預算；`remaining()` 新增 `httpHops`；branch 准入要求 `stepsCap >= 2`、`tokensCap >= 32_000`。<br>3. 新增 `BranchBudget` 包裝類別（強制 sub caps，委派實際記帳給父 `RunBudget`，超子上限拋 `BranchBudgetExceeded` 或回 `'branch http hop limit'`；branch 收尾預留最後一步、soft deadline 與 token 軟門檻提醒）。 | 既有 `RunBudget` 呼叫端與測試完全相容；未啟用 branch 時 reservation ledger 為空。 |
| `apps/launcher/src/model-stream.ts` | 1. 新增 `RequestSemaphore`（FIFO、支援 `AbortSignal` 取消排隊）。<br>2. `ModelGateway` 新增選用 `semaphore?: RequestSemaphore`（`launch.ts` 只在明確設定或 `solverMaxBranches > 0` 時建立，effective 預設 `4`）。<br>3. `CallScope` 新增選用 `budget?: BudgetPort`（預設 `gateway.budget`）。<br>4. `SessionStream.#attempt` 於 `admitModelCall`、`startedAt` 與 `clock.start()` 前 `acquire(options.signal)`，在 `#recordResponse` 之後才釋放；`latencyMs` 不含排隊，`model.request`/`response` 記 `queueWaitMs`；`BranchBudgetExceeded` 不觸發 `onFatal()` 且錯誤文字不觸發 Pi 暫時性重試。 | `semaphore` 與 `scope.budget` 皆為選用，不破壞單測直接建構 `ModelGateway`；未設定 semaphore 時不排隊。 |
| `apps/launcher/src/profile.ts` | `Budget` 與 `BUDGET_FIELDS` 新增 `solverMaxBranches`（`0..5`，預設 `0`）、`solverBranchHttpMode`（`'readonly' \| 'shared'`，預設 `'readonly'`；`solverMaxBranches === 0` 時禁止設為 `'shared'`）、`maxConcurrentModelRequests`（選填 `1..16`，未設定保留 `undefined`）、`solverBranchAutoStart`（預設 `true`，**不可放入 `FLAGS`**——`FLAGS` 省略一律為 `false`，須以獨立 boolean 欄位解析，只在 `solverMaxBranches > 0` 時有效）。 | 既有 profile JSON 省略新欄位時不建立 semaphore、不啟用 branch、不改變原行為。 |
| `config/release-profile.schema.json` | 同步新增 `solverMaxBranches`、`solverBranchHttpMode`、`maxConcurrentModelRequests`、`solverBranchAutoStart` 四個 `budget.properties` 定義。 | 與 `profile.ts` `BUDGET_FIELDS` 嚴格一致。 |
| `apps/launcher/src/pi-config.ts` | `LoadedPiConfig['agents']` 與 `agentModels` 開放 `'branch'` 角色覆寫（`'solver' \| 'branch' \| 'verifier'`），錯誤文字同步；其餘未知角色維持拒絕。 | 省略 `agents.branch` 時完全相容既有設定檔。 |
| `apps/launcher/src/prepare.ts` | `PreparedRun['prompts']` 新增 `branch?: string`；`loadPrompts` 僅在 `budget.solverMaxBranches > 0` 時讀取 `product/agents/branch.md` 並附上 Skill 索引。 | 分支關閉時不載入 `branch.md`，既有自訂 `--product` 與設定完全相容；啟用時需產品派單先補 `branch.md`。 |
| `apps/launcher/src/agent.ts` | `AgentOptions['role']` 擴充為 `'solver' \| 'branch' \| 'verifier'`；新增選用 `budget?: BudgetPort` 傳入 `createModelRuntime` 與工具 deadline 計算（取代寫死 `gateway.budget.deadline`）；`role === 'branch'` 比照 `verifier` 使用 Pi 預設壓縮且不發 `compaction.aftermath`。 | 既有 `solver`/`verifier` 行為不變。 |
| `apps/launcher/src/tools.ts` | 1. `SessionBinding['role']` 擴充為 `'solver' \| 'branch' \| 'verifier'`；`Services['budget']` 型別改為 `BudgetPort`。<br>2. `refusalText` 處理 `BranchBudgetExceeded`。<br>3. `jobTools` 移除 `parallel` 參數與說明、更新順序依賴契約、接線 `onProbesSettled` 發出 `job.probes.settled`、`job.probes` 改記 `concurrencyCap`、`checkJobAvailable()` 取代直接讀 `remaining().jobs`。<br>4. `httpTools` 依 `mode: 'full' \| 'readonly' \| 'branch-shared'` 控制 schema 與 `allowedMethods`。<br>5. 拆出 `artifactPublishTool` 與 `artifactReadTool` 供 `branchTools()` 複用；新增 `branchTools(s, b, branchCtx, active)`（含 `ctf_branch_report`）。<br>6. `SolverHooks` 新增選用 `runBranches?(input, call): Promise<unknown>`；`solverTools` 僅在 `b.role === 'solver' && s.budget.limits.solverMaxBranches > 0 && hooks.runBranches` 時註冊 `ctf_solver_branch_run`（`sequential: true`）。 | `solverMaxBranches === 0` 時 lead 工具清單與原版完全一致；verifier 工具清單不變。 |
| `apps/launcher/src/solve.ts` | 1. 更新 `halfwayReminder()` 文案移除 `parallel:true`；lead 開始／結束時 `budget.registerLead()`/`unregisterLead()`；新增 `SolveContext.signal` 使用與停止同步 guard。<br>2. `solverBranchAutoStart && solverMaxBranches > 0` 時，在 lead 第一個模型請求前以合成 `ToolCall`（`auto-branch-${challenge.id}-${batch}`、`ctx.signal`）呼叫 `runBranches()` 派發 `min(solverMaxBranches, 可用角度數)` 個宿主生成的通用調查分支；成功時將各分支摘要（UTF-8 上限 16 KiB、按欄位裁剪、保留 name/status/publishedRefs）放在任務事實與預算行之後，標明為資料非授權來源、須查證；預算行於自動批次消耗後才組裝；拒絕或停止時跳過並記 `branch.auto`；記 `branch.batch.trigger`；仍保留 lead 後續 `ctf_solver_branch_run`。<br>3. 實作 `runBranches(...)`：名稱／`verifyReserveMs + leadConvergeMs` 時間保留／同步 reservation ledger 的 ≤50% 預算池（`reserveBranchBatch`／`releaseBranchBatch`）／建立 per-branch `BranchBudget` 與隔離 `ChallengeState`、私有 `workDir`、`Promise.allSettled` 並行執行、以 branch 活躍窗口量測 `maxConcurrent`、取消樹與已中止同步 guard、soft deadline 與 token 軟門檻提醒、最後文字 fallback、結構化報告關閉狀態（`branchClosing`）、宿主驗證 `evidence_refs`（僅接受已登記 publication）、會話結束後彙整 branch 發布的 `publishedRefs`、`finally` 呼叫 `jobs.cleanupSession(branch.session)`、發 `handoff.dispatch`/`handoff.return`/`branch.batch`；壓縮快照 `recentPublications` 優先 lead 自己的 publication。<br>4. `open()` 支援 `role === 'branch'`（模型退回 `agents.branch ?? agents.solver ?? model`）與傳入 `budget`；`branch` 接線 `peekTurnEnd` 收尾提醒與最後文字擷取。<br>5. `challenge.end` 追加 `branchBatches`、`branchesRun`。 | `solverMaxBranches === 0` 時不進入任何 branch 路徑；`solverBranchAutoStart=false` 時維持 lead 主動派發模式。 |
| `apps/launcher/src/launch.ts` | 1. 僅在 `maxConcurrentModelRequests` 明確設定或 `solverMaxBranches > 0` 時建立共用 `RequestSemaphore`（effective 預設 `4`）掛入 `gateway.semaphore`。<br>2. `stop()` 建立並持有 run-level `AbortController`，將其 `AbortSignal` 經 `SolveContext.signal` 傳給 solve；停止時同步 abort 所有在途自動批次與會話。 | 省略新欄位且未啟用 branch 時不建立 semaphore；外層多題 `Promise.all` 行為與原版一致，run-level signal 僅供停止同步檢查。 |
| `scripts/trace.ts` | `handoff` 讀取支援沒有 `tool.start`／`tool.end` 的自動分支交接：以 `handoff` id／batch 配對，`parentReceivedInRequest` 取自 lead 初始任務訊息的 `message.delivered`；不偽造 tool 事件，保持多題 `auto-branch-${challenge}-${n}` 不撞名。 | 手動與 verifier 交接路徑維持不變；`tests/agent/branches.test.ts` 補 `handoffs()` 讀取測試。 |

### 產品方法資產（獨立派單，B 級 `productMethodAssets: yes`）

| 檔案 | 改動摘要 |
| --- | --- |
| `product/agents/solver.md` | 1. 更新 `ctf_job_run` 說明：移除 `parallel: true`，明示多 probe 由宿主自動最多 4 路並行及依賴順序契約。<br>2. 新增簡短指引（≤ 3 行）：當工具清單提供 `ctf_solver_branch_run` 且題目存在多個獨立待測假設／攻擊面時，可一次派發 1–5 個具名分支並行調查；分支只回報證據與結論，候選打包、驗證與提交仍由主求解者執行。 |
| `product/agents/branch.md` | 新增分支角色提示（`# 角色：branch`）：專注驗證單一指定假設，在私有工作區與指定 HTTP 模式下盡快做最小判別實驗；重要輸出以 `ctf_artifact_publish` 固定後，於步數／時間耗盡前呼叫 `ctf_branch_report` 回報事實、已否定路線、證據 ref 與下一步建議；不重複派分支、不打包或提交。 |

### 流程與參考文件（C 級）

| 檔案 | 改動摘要 |
| --- | --- |
| `docs/development/run-lifecycle.md` | 同步：多 probe 一律並行與順序依賴契約、`job.probes`／`job.probes.settled`、lead + branch 並發生命週期（含 lead 阻塞、實際並發工作數為 branch 數、`solverBranchAutoStart` 自動首批與 `branch.auto`／`branch.batch.trigger`）、`ctf_solver_branch_run`／`ctf_branch_report`、`BranchBudget`（含 32,000 token 下限、token 軟門檻、短批次 reserve 上限）、全域模型請求 semaphore、`handoff.*` `kind: 'branch'`、branch 容器即時清理與停止同步 guard。 |
| `config/README.md` | 同步 `agents` 接受 `branch` 角色與預算欄位表新增 `solverMaxBranches`、`solverBranchHttpMode`、`maxConcurrentModelRequests`、`solverBranchAutoStart`（含省略時行為與預設 true）。 |

### 既有測試改寫清單與理由（依手冊變更類型切分，屬功能契約變更）

| 測試檔與位置 | 原斷言 | 改寫後斷言與理由 |
| --- | --- | --- |
| `tests/tools/jobs.test.ts:413-423` | `parallel: 'yes'` 拋 `JobRefused('probes')` | 改為同時斷言 `parallel: true`、`parallel: false`、`parallel: 'yes'` 一律拋 `JobRefused('probes')`（反映 `parallel` 開關正式移除）。 |
| `tests/tools/jobs.test.ts:425-441` | 標題 `runs probes sequentially...`（斷言輸入順序輸出、分隔標記與 per-probe 摘要） | 改為 `runs probes concurrently by default while keeping output in probe order...`；輸出內容、標記、offset 與摘要期望值**不削弱、全保留**。 |
| `tests/tools/jobs.test.ts:443-464` | 傳 `parallel: true` 測時間窗重疊與 4 路上限 | 移除 `parallel: true` 參數，直接驗證預設並行時間窗重疊、輸入順序輸出，並透過 `onProbesSettled` 驗證 2 probe `maxConcurrent === 2`、6 probe `maxConcurrent <= 4` 且 `>= 2`。 |
| `tests/tools/jobs.test.ts:563-570` | 輔助函式 `run()` 傳 `parallel: true` 測輸入順序 `exitCode`/`signal` | 移除 `parallel: true`，維持同一時間交錯與成對 `exitCode`/`signal` 斷言不變。 |
| `tests/tools/jobs.test.ts` 的 `per-probe timeout does not stop the remaining probes` | 只有 3 個 probe；改並行後同時啟動，不再覆蓋「逾時後繼續取排隊中的 probe」 | 擴充至至少 5 個 probe（前面先塞滿 4 路，再驗證第 5 個在 timeout 後仍被排入並執行），保留原「timeout 不中止其他 probe、job 為 timed_out」語義。 |
| `tests/agent/limits.test.ts:152` | `expect(job.probes).toMatchObject({ toolCallId: 'call_1_1', probes: 2, parallel: false })` | 改驗 `{ toolCallId: 'call_1_1', probes: 2, concurrencyCap: 2 }` 及對應 `job.probes.settled` 含實測 `maxConcurrent`。 |
| `tests/agent/limits.test.ts:157-171` | 呼叫 `ctf_job_run` 帶 `parallel: true` 並斷言 `job.probes` 含 `parallel: true` | 移除 `parallel: true`，改驗預設即並行且 `job.probes` 記 `concurrencyCap: 2`、`job.probes.settled` 記 `maxConcurrent: 2`；另**追加**負向測試確認傳 `parallel: true`/`false` 被 schema 拒絕且不扣 job 預算。 |

> 既有 `tests/agent/security.test.ts`、`tests/agent/config.test.ts`、`tests/tools/product-assets.test.ts` 全部原斷言維持不變（僅追加新案例覆蓋 branch 角色權限、隔離與新設定欄位）。

---

## 新增機制六問簡答

> **V1 歷史**（首次實作時的判斷）；本次 V3 的改動沿用既有機制，沒有新增機制。

| 新增項目 | 防哪類錯誤／缺口 | 現有機制能否承接？能否直接改原邏輯？ | 是否重複責任／長期維護成本／可退休舊責任 |
| --- | --- | --- | --- |
| 移除 `parallel`＋`onProbesSettled` 記 `maxConcurrent` | 模型 0/25 次啟用 `parallel` 且無法觀測實際並發度 | 否（原邏輯預設序列且無實測計數）；直接簡化 `runProbes` 原邏輯 | **零重複**；同步退休 `parallel` 參數與序列分支，維護成本反而下降 |
| `BranchBudget`（`BudgetPort`） | branch 失控耗光全域預算或命中子上限時誤殺整個 run | 否（`RunBudget` 拋 `BudgetExceeded` 會直接停 run）；輕量包裝既有 `RunBudget` | 無重複記帳（單一真相仍在 `RunBudget`）；約 60 行純邏輯，維護成本低 |
| `RequestSemaphore`（`ModelGateway`） | 多 branch＋多題並發造成供應商 429 風暴 | 否（`ModelGateway` 原無並發閘門）；直接嵌入唯一出口 `model-stream.ts` | 無重複；約 30 行純佇列，無外部依賴 |
| `HttpToolOptions.allowedMethods` | branch 在 `readonly` 預設下發送狀態變更 HTTP 請求 | 否（`http-tools.ts` 原固定放行 `HTTP_METHODS`）；直接參數化原 `parseMethod` | 無重複；與 schema 形成雙層防禦，約 10 行 |
| `ToolContainers.remove(sessionId)`＋`JobManager.cleanupSession` | 多批 branch 容器累積至 run 結束耗盡主機資源 | 否（原僅 `removeAll`）；在既有 `ToolContainers` 直接補單容器清理 | 共用原 `docker rm -f`＋`inspect` 邏輯，維護成本低 |
| `ctf_solver_branch_run`＋`ctf_branch_report`＋`branch` 角色 | 單題線性會話無法平行探索多個獨立假設且易汙染上下文 | 否（`solve.ts` 僅有單 solver 與專用 `verifier`）；複用既有 `openAgent`/`bind`/`handoff.*` 管線 | 不另建 Agent 框架；與 `verifier` 職責嚴格正交（探索 vs 獨立重現驗證） |
| `solverBranchAutoStart`＋`branch.auto`＋`SolveContext.signal` | 5 分鐘真題 run 模型 0 次呼叫 `ctf_solver_branch_run`，branch 並發完全未曝光；停止時合成 ToolCall 無訊號 | 否（原啟動依賴模型工具呼叫，且 lead 首次 `ask()` 無停止檢查）；在既有 `solve()` 開頭同步呼叫既有 `runBranches()`，不新增工具或框架 | 與 lead 手動 batch 共用同一路徑；成本為 `solverMaxBranches>0` 時首批分支花費，可用 `solverBranchAutoStart:false` 關閉；同步修正 lead 首次請求停止窗口 |

---

## Non-Goals（明確不納入本次改動）

1. **不做非阻塞背景 `ctf_verify_candidate` 或多 verifier 並發**：驗證仍由 lead 同步呼叫，避免與本次 branch 並發耦合。
2. **不新增分支輪詢、取消工具或獨立 Agent 框架**：V2 起的背景派發維持，結果以訊息送達 lead。
3. **不做巢狀分支（branch 再派 branch）或 branch 間直接點對點通訊**：所有協作一律經 lead 匯總，避免指數膨脹與狀態競態。
4. **不放寬 `SESSION_JOB_LIMIT=2`、`CHALLENGE_JOB_LIMIT=8`、`PROBE_PARALLEL_LIMIT=4` 或容器硬上限**。
5. **不做持久互動式 shell／CodeAct REPL 容器**：job 仍採隔離程序組與 `23614715` 回收模型。
6. **不引入 `context` hook 滑動折疊或回滾 `23614715` 任一壓縮／probe 加固**。
7. **不改 `CompletionRequests` 裁判比對、oracle-first 規則或 `verify()` 內部邏輯**。

---

## 無模型驗證計畫

> **V1 歷史**：以下失敗模式與案例含子配額、同步批次與初始訊息附回報等舊行為；現行測試要求見 V2.5 與 V3.6。

### 要辨識的失敗模式

1. **模組 A**：模型傳 `parallel` 鍵未被拒絕；多 probe 未真正重疊執行或超過 4 路；`job.probes.settled` 漏記或虛報 `maxConcurrent`（含兩個缺指令 probe 虛報 2）；`23614715` 的截斷／EOF／`.missing`／pid 清理／512B 預覽／`beforeStart` 任一退化。
2. **模組 B 權限與隔離**：branch 拿到 lead 專屬工具（打包／驗證／提交／派分支／筆記／探索／callback）；branch 在預設 `readonly` 模式發出 `POST`/`PUT`/`DELETE` 或夾帶 body；兩條並行 branch 互相讀寫 `work/` 或汙染彼此／lead 的 `CookieJar`；`solverMaxBranches: 0` 時洩漏 `ctf_solver_branch_run` 給 lead。
3. **模組 B 預算與並發保護**：branch 超子上限誤觸 `BudgetExceeded` 殺死整個 run；單批 branch 超過可用量 50%、重複分配多題剩餘量或無視 `verifyReserveSeconds + leadConvergeMs`；全域模型請求數突破 `maxConcurrentModelRequests`、未設欄位時意外排隊，或排隊中止時洩漏 semaphore 名額；共用 `RunBudget` 漏算或重複計算 branch 消耗。
4. **模組 B 生命週期與清理**：批次 timeout 或 run deadline／使用者取消未能即時中止全部在途 branch 與其 job；`open()` 期間取消後分支仍 `ask()`；branch 結束後未呼叫 `containers.remove(branch.session)`／未釋放 session job 容量而留下殘留容器或佔滿 `CHALLENGE_JOB_LIMIT`；偽造 ref／裸 job UUID／HTTP resource UUID 未歸入 `unverifiedRefs`；branch 未報告或因步數／逾時結束時遺失最後文字與已發布 artifact；`finish: true` 被同回合其他工具抵銷而繼續執行。

### 測試分層

- **L1（純單元與控制器）**：
  - `tests/tools/jobs.test.ts`：
    - 更新既有 4 處 `parallel` 案例；擴充 `per-probe timeout` 至 ≥5 個 probe 保留排隊行為。
    - 補測 `parallel: true/false` 皆拒、預設並行重疊與 `onProbesSettled` 實測 `maxConcurrent`（2 個 sleep probe = 2、6 個 ≤4 且 ≥2）。
    - 反例：兩個缺指令 probe 的 `started: 0`、`maxConcurrent: 0`；一正常一缺指令 `maxConcurrent: 1`；`stdout/stderr` 截斷／EOF 與預覽不因計算量測退化。
    - 補測 `ToolContainers.remove(sessionId)` 僅刪目標容器（失敗保留待 `removeAll` 重試）、容器名截斷不撞名、`JobManager.cleanupSession` 釋放 session job 容量。
  - `tests/tools/http.test.ts`：補測 `allowedMethods: ['GET', 'HEAD', 'OPTIONS']` 放行 `GET`/`HEAD`/`OPTIONS`、拒絕 `POST`/`PUT`/`PATCH`/`DELETE`（`HttpRefused('method')`），且跨 `CookieJar` 實例互不汙染。
  - `tests/tools/budget.test.ts`：補測 `BranchBudget` 子上限（`maxSteps`/`maxObservableTokens`/`maxToolJobs`/`maxHttpHops`/`deadline`）拋 `BranchBudgetExceeded` 不影響父 `RunBudget`；父 `RunBudget` 滿載仍拋 `BudgetExceeded`；並發預留與 `settleModelCall` 零漂移；`remaining().httpHops` 準確性；reservation ledger 在批次結束釋放未用配額且不會重複分配多批預算；N1 的 32,000 token 下限與 N2 `atSoftLimit()` token 軟門檻。既有 `budget.test.ts` 的小額 token 測試需先提高額度，保留原斷言意圖。
  - `tests/agent/config.test.ts`：補測 `solverMaxBranches`（`0..5`、`-1`/`6` 拒）、`solverBranchHttpMode`（`readonly`/`shared`、無效值拒、`solverMaxBranches: 0` 配 `shared` 拒）、`maxConcurrentModelRequests`（選填 `1..16`、越界拒、省略時保留 undefined）、`solverBranchAutoStart`（預設 true／false 接受、非 boolean 拒、確認 **不在 `FLAGS`**）、`pi-config` 接受 `agents.branch` 並仍拒絕未知角色；既有的 `release-profile.schema.json` 欄位同步斷言自動守門；`prepare` 在 branch 關閉時不讀 `branch.md`、啟用時缺檔才拒絕。
- **L2（元件接線、離線假模型與副作用）**：
  - `tests/agent/limits.test.ts`：更新 `job.probes` 兩處案例並加負向測試（傳 `parallel` 被 schema 拒絕且不扣 job）；補測：
    1. 單題 lead 透過 `ctf_solver_branch_run` 同時啟動 3 個 branch（lead 阻塞、3 個 branch 活躍窗口重疊、`branch.batch` `maxConcurrent === 3`、各 branch `model.request`/`tool.start` 時間窗重疊）。
    2. 全域 `maxConcurrentModelRequests: 2` 下 4 個並行 branch 的同時在途請求峰值 `<= 2`（以 request→response 記錄區間還原），中止排隊請求不死鎖；省略欄位且未啟用 branch 的多題並行不排隊；延遲欄位 `latencyMs` 不含 `queueWaitMs`。
    3. 某 branch 觸發 `BranchBudgetExceeded`（步數或 job）僅該 branch 回報 `budget_exceeded`，兄弟 branch 與 lead 正常完成並提交 `solved`；branch 在剩餘最後一步／soft deadline 收到一次收尾提醒，超步數／逾時仍帶最後非空模型文字與 `publishedRefs` 的 fallback 結果。
    4. 剩餘時間低於 `verifyReserveSeconds + leadConvergeMs + 10s` 或剩餘預算不足時，`ctf_solver_branch_run` 拒絕開啟任何 branch 會話（無 `handoff.dispatch`）；批次被 `deadline - verifyReserveMs - leadConvergeMs` 切斷後，lead 呼叫 `ctf_verify_candidate` 仍可啟動。
    5. 批次 `timeout_ms` 與 run `deadline` 取消樹：中止全部在途 branch、回收全部 branch job 與容器；`open()` 期間取消後 branch 不再 `ask()`、無新 `model.request` 或 job；branch 已完成的 `ctf_branch_report` 優先於後續錯誤／逾時。
    6. 外層多題 `Promise.all`（2 題各開 2 branch）緊縮預算下兩個 lead 仍能各送出收尾請求，reservation ledger 不重複分配；共用同一 `RequestSemaphore` 與 `RunBudget` 不衝突。
    7. `ctf_branch_report` 核實有效 `published/<ref>.bin`，將偽造 ref、裸 job UUID、HTTP resource UUID 一律標入 `unverifiedRefs`；同回合混合 `ctf_artifact_publish` + `ctf_branch_report` 時報告不被 `finish` 失效、publish 可完成、會話結束後彙整 `publishedRefs` 且不再有後續請求／job。
    8. `cleanupSession` 後 session 的已 settled／reapIncomplete job 不再佔 `CHALLENGE_JOB_LIMIT`；提交 `captureResources` 包含 branch HTTP 擷取來源。
    9. `solverBranchAutoStart=true` 時 lead 第一個模型請求前已有自動 `branch.batch`（requested = min(solverMaxBranches, 可用角度數)、maxConcurrent >=3，視腳本模型）、lead 初始訊息帶精簡分支回報且不含未經查證的「已解出」宣稱；自動批次時間／預算不足時不建任何分支且 lead 仍可繼續；`solverBranchAutoStart=false` 保留原本 lead 主動呼叫行為。
    10. N1/N2/N3 邊界：每分支 token 低於 32,000 時回 `insufficient_budget`；token headroom 低於軟門檻時送一次收尾提醒；5 秒／6 秒短 `timeout_ms` 的 `reportReserveMs` 不超過批次一半。
  - `tests/tools/budget.test.ts` 補測 `reserveBranchBatch` 的 32,000 token 下限與 `BranchBudget.atSoftLimit()` 的 token 軟門檻。
  - `tests/agent/security.test.ts`：
    1. 預設 `solverMaxBranches: 0` 時原有工具清單斷言零變動。
    2. `solverMaxBranches: 2`（預設 `readonly`）時，驗證 `branch` 工具清單**不含** `ctf_package_publish`、`ctf_verify_candidate`、`ctf_completion_request`、`ctf_solver_branch_run`、`ctf_note_*`、`ctf_exploration_*`、`ctf_callback_*`；嘗試呼叫上述工具皆 `executed: false`；`ctf_http_request` schema 僅含 `GET`/`HEAD`/`OPTIONS` 且無 `body`，嘗試 `POST` 被拒。
    3. `solverBranchHttpMode: 'shared'` opt-in 時 branch 可執行授權 `POST`，但與 lead 及兄弟 branch 維持獨立 `CookieJar` 與獨立 `work/`（跨 branch 讀檔被拒）。
    4. 所有既有手動派發案例（`branches.test.ts`、`security.test.ts`）明確設 `solverBranchAutoStart: false`，不因預設改 true 而放寬原斷言；自動啟動另寫新案例。
  - **B1–B4 追加測試**：
    - 自動批次進行中（派發、open、首次 ask、模型請求四個時點）停止 run，`run.stop` 後 lead 與 branch 的 `model.request` 均為 0，且 `challenge.end` 記錄停止原因。
    - `scripts/trace.ts handoff` 對自動批次（無 tool.start/end）可正常讀取，`parentReceivedInRequest` 由 lead 初始任務訊息 delivered 取得；多題 `auto-branch-${challenge}-${n}` 不撞名。
    - 自動分支回報最大超過 16 KiB 時裁剪至上限，仍保留每分支 name/status/publishedRefs，不切斷 JSON；初始任務訊息中預算行反映自動批次消耗後餘額。
    - 自動批次拒絕／跳過記 `branch.auto`（reason），成功 batch 記 `trigger: 'auto'`；手動批次記 `trigger: 'lead'`。
- **L3（真實容器隔離）**：
  - 既有 `tests/tools/job-isolation.test.ts` 覆蓋真實容器隔離（掛載、網路 none、資源上限未放寬）；並於 `jobs.test.ts` 以既有 `statefulDocker` 模擬容器檢核 branch 容器即時 `remove(sessionId)` 呼叫。
- **守門與全套回歸**：
  - `npm run check`（`typecheck`、`build`、全套 `tests/agent` 與 `tests/tools`，含 `tests/tools/product-assets.test.ts` 反洩露與工具存在守門）。
  - **聲明**：所有離線 fixture／stub 測試僅證明工程鏈路、權限邊界與並發不變量，**不證明真實模型會主動採用或提升解題率**。

---

## 5 分鐘真題驗收設計

> **授權前提**：本節屬真實執行（`targetContact: yes`、`realModelCalls: yes`、`containers: yes`、`realRun: yes`），不在本次離線修訂的授權內。執行前必須依 `AGENTS.md` 與 `docs/multi-model-solving-workflow.md` 另行取得使用者當次明確授權（對象、環境、用途、模型／provider 與 token 預算）；單次授權不延伸到下一次。

唯一有效的配置、量測與判據是上方「V3 修訂」的 V3.1–V3.4；本節只作導覽，不另列第二份配置表。

- **對象**：單題真題（容器隔離 `--tool-image`，與現行本地 Docker 評估環境一致；不寫入題名或單題特例）。
- **資料讀取邊界**：驗收僅讀取 `scripts/trace.ts` 輸出、`trace.jsonl` 結構化事件欄位與 `state/run.json`；**不讀取原始 transcript、題目附件或工具原始輸出**。

---

## 分級、派單拆分與審計需求

依據 `docs/multi-model-arch-dev-workflow.md`（唯一依據）。

**本次 V3 修訂（B01／B02）**：敏感 B 級，九項工程邊界皆 `no`。設計差異確認由原審計者 Claude Opus 5.6 辦理並 `APPROVE`（零阻塞）；實作後完整審計（`high`）由原審計者 Claude Opus 5.6 `APPROVE`（零阻塞）。以下 A 級授權與審計要求是 V1／V2 首次實作的歷史範圍，不延伸到本次或任何真實 run。

1. **整體級別：A 級（`boundaryChange: yes`）**：
   - 模組 B 新增 `ctf_solver_branch_run` 與 `ctf_branch_report` 兩項受管工具、新增 `branch` 角色與四個 profile 並發／權限欄位，屬 §2.1 `boundaryChange: yes`，同時觸及多項**敏感 B 級路徑**（`launch.ts`、`prepare.ts`、`agent.ts`、`solve.ts`、`tools.ts`、`job-tools.ts`、`http-tools.ts`、`budget.ts`、`model-stream.ts`、`profile.ts`、`pi-config.ts`、`tests/agent/security.test.ts`）與既有測試改寫。
   - 使用者已於 2026-12-30 明確授權 **A 級邊界變更（限離線改碼設計與後續離線實作）**；其餘八項事實（`productMethodAssets`、`network`、`targetContact`、`challengeMaterials`、`realModelCalls`、`containers`、`credentials`、`realRun`）於宿主離線實作派單皆為 `no`。真實 run／連線／容器執行仍需當次另行授權。
2. **產品方法資產獨立派單（B 級，`productMethodAssets: yes`）**：
   - 依手冊 §2.2，`product/agents/solver.md` 與 `product/agents/branch.md` 必須與宿主程式**分開派單**（僅 `productMethodAssets: yes`，其餘八項全 `no`）。
   - 若按模組分階段落地，**模組 A 宿主程式**單獨落地時為敏感 B 級（未新增工具或放寬上限），**模組 B 宿主程式**為 A 級；若合併為同一工作包，整包取最高級 **A 級**。
3. **審計要求**：
   - **實作前獨立審計**：必須由非作者之獨立審計角色（Claude Opus 5.6 High，A 級完整審計 `effort: "ultrathink"`；差異確認 `effort: "high"`）雙向審計通過（`APPROVE`、零阻塞）後方可實作。
   - **實作後獨立審計**：主控完成 `npm run check`、diff 核對與反洩露抽核後，必須再送同一獨立審計角色做實作後完整審計（`effort: "ultrathink"`），通過後方算驗收完成。
   - 若首選審計不可用，A 級替代審計只限 Codex GPT 6.3 Astra Medium 且須由使用者明確指定。
   - `product/` 獨立派單（B 級）於定稿後同步受實作後審計與 `tests/tools/product-assets.test.ts` 覆蓋。

---

## 實作與驗證結果（2026-12-30，離線）

以下各筆只在其當時的版本與判據下成立；現行唯一驗收規格是 V3，舊紀錄不核銷 V3。

- **實作**：宿主程式（`apps/launcher/src/` 全數指定檔）、`config/release-profile.schema.json`、`config/README.md`、`docs/development/run-lifecycle.md`、`scripts/trace.ts`、測試（`tests/agent/branches.test.ts` 初版 17 項、修訂後 35 項；更新 jobs／budget／http／config／limits／security 案例）與 `product/agents/solver.md`、`product/agents/branch.md` 均已完成。產品資產依 §2.2 由獨立 B 級派單完成，本輪修訂未改。
- **主控完整驗收**：`npm run check` 修訂後通過（typecheck、build、28 檔 582 項測試；含反洩露與工具存在守門）；`git diff --check` 無問題。
- **實作前審計**：Claude Opus 5.6 High `ultrathink` 完整審計 `BLOCK`（B1–B7），修訂後以 `effort: high` 差異確認 `APPROVE`（零阻塞）。
- **實作後獨立審計**：Claude Opus 5.6 High `ultrathink` 完整雙向審計 `APPROVE`（零阻塞）；B1–B7 與 R1–R11 全數核銷／已處理。
- **已接受之實作差異（審計核可）**：分支准入 `stepsCap >= 2`；新 job 於剩餘 model calls = 0 或超過 `softDeadline` 才阻止；批次以 `Promise.allSettled` 等兄弟回收；中止時同時關閉子預算；branch job 配額用完只拒單（模型呼叫／token 超限才記 `budget_exceeded`）。
- **修訂實作與驗證（2026-12-30）**：`solverBranchAutoStart` 自動首批、`SolveContext.signal`／停止 guard、`trace.ts handoff` 自動交接、16 KiB 初始報告裁剪與 N1–N3 已實作；`npm run check` 通過（28 檔 582 項；`branches.test.ts` 35 項）；修訂前審差異確認 `APPROVE`（零阻塞）與修訂實作後獨立審計 `APPROVE`（Claude Opus 5.6 High `ultrathink`）。設計與實作差異已核可，未再變更公開工具契約。
- **非阻塞延後項（已有實作後審計記錄，尚未修）**：N1/N2/N3 已於本輪修正；其餘為（舊）N6 `BranchBudget.closed` 未使用 getter；N7 請求在 semaphore 排隊中被中止時 `latencyMs` 含水排隊時間且無 `queueWaitMs`；N8 同批混合 `ctf_branch_report` 與其他工具時 `handoff.return` 可能同時帶 completed 與錯誤欄位；N9 branch 清理超時背景刪除與 run 結尾 `removeAll()` 並行時可能重複刪同一容器；以及本輪審計非阻塞：branch.batch 後停止檢查尚無獨立測試、`max_steps_per_branch` schema 下限 1 與准入 2 不一致、`branch.auto` 拒絕事件缺剩餘數值、`trace.ts` timeline 未列自動事件、測試註解門檻文字誤差。（舊「裁剪 ref 排序優先最近發布而非 reportedRefs」一項經重新審查確認實為整個欄位缺席，即 B02，由 V3 處理；完整審計前不視為已核銷。）
- **真實 5 分鐘驗收（V1 判據；2026-12-30，`run_356c8615-7598-4357-8409-554dae9ca182`，HEAD `063714d2` + 未提交實作）**：deadline、0 提交／0 驗證，無 provider／engine 錯誤；30 calls、117,304 tokens lowerBound（1 次不可得）、21 jobs、2 hops；21 個准入 job 中 8 單／7 雙／6 三 probe，13 個多 probe job 全部實測 `maxConcurrent == probes`（2–3，≤4），1 次前檢拒單未扣 job；`branch.batch = 0`、只有 1 個 solver session、模型未呼叫 `ctf_solver_branch_run`，故 branch 並發**曝光不足／不通過**；未解 n=1，不宣稱解題收益。清理完成：容器、網路與相關資源已釋放。
- **修訂後真實 5 分鐘驗收（V1 判據；2026-12-30，`run_eb6fcc1e-4408-42ad-8545-4e960db58927`，HEAD `063714d2`＋未提交修訂）**：deadline、0 提交／0 驗證、`problems: []`、無 provider／engine 錯誤；49 calls、154,080 tokens lowerBound（1 次不可得）、21 jobs、4 hops。模組 A：13 單／7 雙／1 三 probe，8 個多 probe job 全部 `maxConcurrent == probes`（2–3）。模組 B：`branch.auto` started requested 4；`branch.batch` trigger auto、requested 4、`maxConcurrent` 4；4 個 branch＋1 lead session；`handoff` 4:4 配對；模型請求峰值 4；lead 初始訊息（request 35）含分支自述與批次後預算行；branch 無 lead 專屬工具呼叫、HTTP 僅 2 次 GET；1 個 branch 子步數超限（`branch_budget_exceeded maxSteps`）僅結束該分支，run 與其他分支繼續；分支合計 34 calls／67,332 tokens／15 jobs／2 hops，與 lead 及 state usage 一致；無 branch.cleanup_error；容器／網路／埠已清理。**V1 判據下工程＋曝光通過**；未解且 n=1，不宣稱解題收益。
- **20 分鐘／3M 做題 run（V1；2026-12-30，`run_677f81f6-deb9-468a-896b-48c6261f86b3`，HEAD `063714d2`＋未提交修訂）**：deadline、0 提交／0 驗證、`problems: []`、無 provider／engine 錯誤；100 calls、365,176 tokens lowerBound（1 次不可得）、56 jobs、31 hops、無壓縮。多 probe：28 單／22 雙／6 三，28 個多 probe job 全部 `maxConcurrent == probes`（2–3）；branch.auto started 4、`branch.batch` trigger auto requested 4 `maxConcurrent` 4、handoff 4:4、模型請求峰值 4、branch HTTP 全唯讀、branch 無越權工具；1 個 branch 子步數超限只結束該分支；branch 合計 37 calls／69,558 tokens／18 jobs／29 hops。未解、n=1，不宣稱解題收益。
- **V2 修訂實作與驗證（2026-12-30）**：背景分支並發、時間-only 分支預算、非阻塞手動派發與補位、報告佇列/continuation/壓縮索引、模型/job/HTTP 名額保留、角度更新與 trace handoff 完成；`npm run check` 通過（28 檔 589 項測試；`branches.test.ts` 40 項）；V2 設計前審差異確認 `APPROVE` 與實作後獨立審計 `APPROVE`（Claude Opus 5.6 High `ultrathink`，零阻塞）。實作後非阻塞建議 N1/N2 測試缺口、N3/N4 文件與 N5 product prompt 另列後續。後續重新審查判定 B01、B02 阻塞（見 V3）。
- **V2 真實 10 分鐘驗收（歷史樣本；2026-12-30，`run_6425d105-a822-416b-a135-06cdf054e05a`，HEAD `063714d2`＋未提交 V2）**：deadline、0 提交／0 驗證、`problems: []`、無 provider／engine 錯誤；208 calls、622,861 tokens lowerBound（2 次不可得）、114 jobs、21 hops、無壓縮。V2 十分鐘歷史樣本顯示背景首批、四個活躍分支峰值、含 lead 五路峰值、雙 probe 實際並行，以及舊分支 calls／jobs 子限移除均有曝光。分支三路累積占 28.8%，補派為零。三份 structured 報告於截止前各送達一次。該樣本未涵蓋 V3 五分鐘條件及全部加固留存證據，亦未證明可信結果耗時改善。逐項判讀見本節末。
- **V3 修訂實作與離線驗證（2026-12-30）**：B02 修正（V3.5）與回歸、B01 驗收規格改寫。修正前新增與追加案例 12 項失敗；修正後 `tests/agent/branches.test.ts` 與 `tests/tools/compaction.test.ts` 共 115 項通過，`npm run typecheck` 通過；主控 `npm run check` 29 檔 602 項通過（含另一會話 2 項），`git diff --check` 通過；敏感 B 實作後完整審計 Claude Opus 5.6 `high` `APPROVE`（零阻塞）；沒有真實 run。
- **第二輪離線收斂（2026-12-30）**：V3.7 列出的項目已實作，補上上列舊 N7（排隊中中止缺 `queueWaitMs`，即本輪 N09）與 `trace.ts` timeline 未列自動事件（N13）。可見行為變更：`budget` 選填數值欄與 `solverBranchHttpMode` 的顯式 `null` 現在會被拒絕，schema 要求 `shared` 搭配正數 `solverMaxBranches`。先加的測試在舊實作上 21 項失敗、116 項通過（`branches`／`config`／`jobs` 三檔；N02、N06、N09、N10、N13、N14、N15、B07 各有失敗案例）；修正後該三檔 137 項、`limits`／`budget`／`compaction` 三檔 98 項通過，`npm run typecheck` 通過。B08／N18／N19 與 N05 名額補測在舊實作即通過，未測出新缺陷。沒有真實模型、容器或真實 run。主控 `npm run check` 29 檔 636 項通過（含其他會話 2 項；本輪新增 34 項），`git diff --check` 通過；敏感 B 實作後完整審計 Claude Opus 5.6 `high` `APPROVE`（零阻塞），N02／N05／N06／N09／N10／N13／N14／N15／B07 與 B03／B05／B06 文字、B08／N18／N19 補測全部核銷；B01／B02 維持先前核銷。
- **未驗證（後續授權）**：V3 五分鐘條件的真實曝光、主動補派、可信結果耗時收益、截止到啟動驗證的實際耗時，以及不同題型只有較少開場角度時的曝光。N17 已於第三輪完成；V2 的 N1/N2 測試缺口與舊 N6／N8／N9 維持另列。

### V2 十分鐘歷史樣本的重新判讀（主控以結構化 trace 重算）

| 面向 | 已有證據 | V3 判讀 |
| --- | --- | --- |
| 時長 | 設定 600 秒，實際 600.245 秒 | 非 300 秒驗收，不能替代 |
| 首批 | 自動一批、requested 4、批次窗口峰值 4 | 四路首批已曝光 |
| branch-only | 峰值 4，至少三路 172.9 秒（28.8%） | 依新比例重算達標；三路主要集中在前約 174 秒 |
| 含 lead | 峰值 5，至少三路 440.1 秒（73.3%） | 已曝光 |
| 至少兩路 | 524.6 秒（87.4%） | 歷史輔助數據 |
| 補派 | 手動派單 0 次、補派 0 批 | 主動補派未曝光，不能宣稱持續補位 |
| 模型 | 峰值 5，有效名額 6，queueWait 0–1ms | 名額與低排隊已曝光 |
| 多 probe | 114 筆，104 單、10 雙；10 筆雙 probe 都 `maxConcurrent=2`，啟動失敗 0 | 模組 A 雙路曝光達標，三路或四路未實測 |
| 分支用量（calls/jobs） | 13/5、32/10、40/19、56/36 | 四個 branch 都超過 10 calls，其中三個超過 6 jobs，兩項舊子限均有反證 |
| 報告 | dispatch/return 4:4，三份 structured 截止前送達，另一份 timed_out | 已有唯一送達證據；精確登記時間不在重算材料中 |
| 全域用量 | 208 calls、622,861 observable tokens lower bound、2 次 unavailable、114 jobs、21 hops | 可記錄實際用量；完整分會話對帳仍需相應證據 |
| 工程健康 | deadline、`problems: []` | 已有部分證據 |
| `23614715` 與清理 | 重算未列逐 job `reapIncomplete`、預覽／offset、拒單扣額等 | 尚未完整證明 |
| 效果 | 未解、0 次驗證／提交、n=1、無可比基線 | 耗時改善未證明 |

| 分支 | return | delivered | return 至送達 | 距 525 秒截止餘量 |
| --- | ---: | ---: | ---: | ---: |
| 1（structured） | 69.7s | 82.0s | 12.3s | 443.0s |
| 2（structured） | 173.7s | 173.8s | 0.1s | 351.2s |
| 3（structured） | 442.0s | 447.4s | 5.4s | 77.6s |
| 4（timed_out） | 525.3s | 582.3s | 57.0s | −57.3s |

第 4 筆 return 超過截止 0.3 秒、送達超過截止 57.3 秒，`returned.reportSource='none'`，不算第四份 structured。原紀錄第 2 筆寫 173.6 秒，重算為 173.7 秒，上表採用重算值。

---

## 殘餘風險與待決策

- **待使用者決策項**：沒有新增的需求決定（V3 沒有取消五分鐘驗收、降低三分支要求或變更權限）。若要取消上述要求、把只有 lead 加兩個 branch 視為合格，或把全程維持三至五路立為強制目標，須由使用者裁決。`solverBranchAutoStart` 預設 `true` 是主控依使用者 2026-12-30「繼續」指示納入，使用者未逐項確認此預設值，可用 `false` 關閉。真實 run 及連線／容器執行另需當次授權。
- **已辨識之殘餘工程風險（均已有緩解與觀測機制）**：
  1. **多容器並發主機資源壓力**：背景並發下 lead 不再阻塞。4 個 branch + lead + verifier 為 6 個容器（約 12 GB 上限）、5 個 branch 為 7 個（約 14 GB），這只是活躍工作的估算，不是嚴格上界：每次驗證另開新的 verifier 會話，跑過 job 的 verifier 容器閒置保留到 run 結束，隨驗證次數增加；清理超過等待上限轉為 pending 的分支容器，也可能與後續容器重疊。外層多題批次會再乘題數。另外，單一 HTTP 回應擷取可占用 ≤4 MiB 宿主記憶體，整題累積量沒有獨立上限。真實驗收前需核對主機記憶體與 CPU，實際部署依主機規格配置 `solverMaxBranches` 與 `maxConcurrentModelRequests`。branch 結束立即呼叫 `ToolContainers.remove(sessionId)` 以減少分支容器堆積。
  2. **背景分支的成本與重複探索**：V2 背景分支與 lead 同時跑到回報截止或各自完成，會持續消耗共用模型 token/job/HTTP 與主機資源；通用角度仍有重複探索風險，可用 `solverBranchAutoStart:false` 關閉自動批次。V2 已移除 branch 子配額與 32,000 token 下限。真實 run 前仍須以當次使用者授權設定 token/time 上限與 `solverMaxBranches`。
  3. **`readonly` 預設下的認證讀取限制與方法界線**：預設 `readonly` 禁用 `POST` 與 body 且每 branch 持獨立空 `CookieJar`，對於必須先登入才能檢視受保護路由的目標，branch 僅能做無認證端點與離線材料分析；需認證互動時由 profile 明確 opt-in `solverBranchHttpMode: 'shared'` 或由 lead 執行。`readonly` 只限制 HTTP 方法，GET 仍可能有副作用，方法覆寫標頭也未全面阻擋；此為刻意的最小權限安全取捨，列為殘餘風險。
  4. **多 probe 序列依賴殘餘風險**：過去 25 次多 probe 呼叫全為序列執行，無證據證明它們彼此獨立；移除序列預設後，順序依賴只靠工具說明與契約約束，驗收需觀察是否有寫後讀依賴組合受害。
  5. **全域 token 軟上限**：V2 無 branch 子配額；`admitModelCall` 只先預留輸出上限，實際 input 在結算時才計入。多會話同時在途的輸出預留可能讓 `maxObservableTokens` 提早被觸發；結算後也可能超過上限，超額上界為當時在途請求的未快取 input 總和，但供應商沒回報用量時 tokens 只是下界，實際超額可能更高。超限後拒絕後續准入。第二輪只統一文字（含 config/README 與 schema 說明），結算行為不變。
  6. **共享在途資源上限競爭**：5 個 solver 可能同時使用 job／HTTP，`CHALLENGE_JOB_LIMIT=8`、每題 HTTP 在途 8 會讓部分合法呼叫收到拒絕；屬正常 feedback，但驗收需觀察拒絕率與是否影響收斂。
  7. **Trace `#blobRedactions` 同步假設**：並行會話共用 `Trace` 實例，實作時必須嚴守「`trace.blob()` 與對應 `trace.event()` 之間不得出現 `await`」之不變量，避免跨會話歸屬錯位（已列入架構不變條件並於審計時核對）。
  8. **`--allow-host-jobs` 無隔離**：主機模式沒有網路與檔案隔離，`readonly` HTTP 與各 branch `work/` 互不可見等保證只剩容器模式成立；此模式僅供明確 opt-in 的除錯／取捨使用。
  9. **背景分支停止窗口與 handoff 配對**：V2 背景批次在 lead 結束/停止時同步取消並等 cleanup；`trace.ts handoff` 以 `branches` 報告送達配對（auto/manual），未送達為 null；`reportBy` 前後的 timed_out/cancelled 區分、多題 session 配對與舊同步格式 null 需保持。
  10. **`shared` 模式自動批次**：當 `solverBranchHttpMode` 為 `shared` 且 `solverBranchAutoStart=true` 時，分支會在 lead 讀任何材料前就可能送出非唯讀 HTTP 請求；這是明確 opt-in 的副作用，已記入 run-lifecycle 已知限制，預設 `readonly` 不受影響。
  11. **小額全域 token 預算的輸出預留**：移除分支配額後，多會話同時 `admitModelCall` 會各自預留輸出上限；在實際用量未達上限前可能先觸發全域 `maxObservableTokens` 停止 run，這是全域預算的既有行為，已寫入 config/README。
  12. **同題複測只證明曝光**：角度依此次結果增補，同題複測不作為通用能力提升證據。
  13. **run 截止時在途背景 job 的終態順序**：run 牆鐘截止與 job 自身操作截止計時器可能幾乎同時到期，先確定者為準（`timed_out` 或 `cancelled`）；`run-lifecycle.md` 已記「先確定的終態不覆寫」。NB4 以 L2 工具-會話接線測試核銷，未經 `launch()`；若要統一律定，須另立敏感 B 級工作評估 `launch.ts` 與 `JobManager.cancelAll`。
