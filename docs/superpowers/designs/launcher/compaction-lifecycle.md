---
spec_schema_version: 1
id: compaction-lifecycle
title: "壓縮生命週期狀態機（384k／64k 工作窗口）"
domain: launcher
status: active
depends_on: []
code_refs:
  - apps/launcher/src/compaction.ts
  - apps/launcher/src/agent.ts
  - apps/launcher/src/solve.ts
  - apps/launcher/src/memory.ts
  - apps/launcher/src/tools.ts
  - apps/launcher/src/exploration.ts
  - config/pi.volcano-plan.example.json
  - config/README.md
  - scripts/trace.ts
test_refs:
  - tests/tools/compaction.test.ts
  - tests/tools/exploration.test.ts
  - tests/agent/compaction.test.ts
  - tests/agent/host-injection.test.ts
  - tests/agent/skill-routing.test.ts
  - tests/agent/exploration.test.ts
  - tests/agent/config.test.ts
implementation: integrated
verification: passed
verified_at: "2026-12-30T02:03:15+09:00"
created_at: "2026-12-29T21:49:16+09:00"
updated_at: "2026-12-30T02:03:15+09:00"
---

# 壓縮生命週期狀態機（384k／64k 工作窗口）

基準 `fe849b35`（已回退 `216fb6c5` 的五項實驗；保留 `306b25e1` 的方案 A、Skill 路由與 exploration 審計）。本設計採[刷新後策略分析](../../analysis/2026-12-29-context-compaction-strategies-and-options.md) §5 的方案二；是敏感 B 級功能契約變更，product prompt 另案派單。

## Step 0 結論與非目標

- 現象：多次同題 run 顯示壓縮循環的重讀與停滯；現行 `COMPACTION_POLICY` 在 384k 只有 32k reserve（8.3%）、15k keep（3.9%）；快照沒有狀態優先序與證據前置（N5）；壓縮生命週期沒有 cycle／耗時／摘要用量／首動作指標。見分析 §3。
- 引入來源與前提：`306b25e1` 的方案 A 與 `compaction.ts` 建立於 128k 視窗；`216fb6c5` 的回查索引與較頻繁壓縮未達效果已回退；現在工作窗口改 384k／64k，前提已變。
- 替代方案：只調參數（方案一）不能解決「壓縮後重讀／無下一步」；分層觀察折疊（方案三）成本高且需 provider cache 相容性驗證。選方案二：以既有 notes 加 `next` kind、生命週期事件與重注順序最小改動達成承前啟後；不恢復已回退五項。
- 非目標：不回查索引檔、不退休 exploration、不 Skill 替換、不改 sequential 邊界、不新增摘要欄名驗證、不新增背景 precompute／自訂並發／新工具、不改 `validateCompactionResponse` 與 `model-stream.ts` 請求流程、不改 verifier 的 Pi 預設摘要。
- 本次證據前置格式化是單獨重新採用的 N5 修正，不是恢復 `216fb6c5` 的其他快照／索引改動。

## 參數與設定

- `config/pi.volcano-plan.example.json`：`contextWindow: 384000`、`maxTokens: 64000`。輸入與輸出共用視窗，因此不可同時把兩者設 384k；`config/README.md` 補一句提醒。
- `COMPACTION_POLICY`：`reserveRatio=0.15`、`maxReserveTokens=72_000`、`floorReserveRatio=0.25`、`floorReserveTokens=12_288`、`keepRecentRatio=0.10`、`minKeepRecentTokens=15_000`、`maxKeepRecentTokens=38_400`、`maxKeepRatio=0.25`、`summarySoftTargetTokens=6_000`（軟目標上限，實際取 `min(6000, floor(maxTokens×0.6))`）、`summaryMaxTokens=16_384`、`hostSnapshotMaxBytes=8*1024`、`notesReinjectMaxBytes=6*1024`、既有 task/custom 上限不變。摘要輸入上限改以 token 計（`minInputTokens=1024`，`estimateTextTokens`：ASCII 4 字元 1 token、非 ASCII 每字元 1 token），不再用 `bytesPerToken`。
- `reinjectBudget(contextWindow) = clamp(floor(window×0.08), 2048, 24576)`：壓縮後重注的總 bytes 上限，與 reserve／keep 分開算；`MINIMAL_REINJECT_BYTES=2048` 為 headroom 不足時的最小重注上限。
- `computeCompactionSettings(contextWindow)` 維持單一參數與原公式：`reserve = min(72000, max(ceil(window*0.15), min(ceil(window*0.25), 12288)))`；`keep = min(38400, max(15000, floor(window*.10)))`，再受 `maxKeep=min(floor(window*.25), window-reserve-1)` 限制。
- 關鍵值：`384000 → reserve=57600, keep=38400, threshold=326400`；`16k → 4000/4000`；`32k → 8000/8000`；`64k → 12288/15000`；`128k → 19200/15000`；`200k → 30000/20000`；`256k → 38400/25600`；`1M → 72000/38400`。
- **Pi 輸出動態收緊**：Pi `clampMaxTokensToContext` 的安全餘量是 `max(4096, 輸入×15%)`，門檻附近 `max_tokens` 會收緊（384k/64k 在門檻處為 32768、輸入約 250k 時可到 64000）。設計不新增 `modelMaxTokens` reserve 參數；輸出上限延續 Pi 的動態收緊，文件與測試使用獨立字面值檢查此行為。16k「不回歸」只指 reserve／keep；快照由 6 KiB 增至 8 KiB 可能減少 16k 視窗可用對話空間，列為已知取捨。
- 效果驗收批次必須顯式傳 `--context-limit 384000 --output-limit 64000` 並核對生成的 `configs/pi.*.json`／`modelLimits`；僅改範例檔不會自動覆蓋 generator 的輸出上限預設。

## SolverState／Notes

- `memory.ts`：`NOTE_KINDS` 新增 `'next'`；`Experience.save()` 排除 `'next'`／`'candidate'`，避免瞬時下一步進跨 run 經驗。`tools.ts` 的 `ctf_note_write` description 補 `next` 用途（schema 已動態引用 NOTE_KINDS）。
- `compaction.ts` 共用純函式：
  - `sortNotesByPriority(notes)`：只有**最新一筆有效 `next`** 排最前；較舊的 `next` 降入 other；其餘 `hypothesis → fact → refuted → other`；同級最新在前（依原順序反序）。
  - 證據前置格式化：note `- id [kind]（證據：...） 正文`、exploration `- id [status]（證據：...） 正文`。**全文在該段上限內時完全不裁**；超限才套單筆上限（保留行首 id、[kind]、完整證據），單筆上限為該段上限的 1/4（快照與 `formatNotesForCompaction` 同一比例）；證據最多佔單行上限的一半，讓正文至少保留另一半；證據以整個 ref 為單位省略並寫明「另略 N 項」，不切代號；正文超長只裁尾端並保留 UTF-8 邊界。省略提示可用 `ctf_note_read` 回查。
  - `formatCompactionHostSnapshot`：保留既有欄位（task、notes、explorations、writtenFiles、publications、loadedSkills），**不加**已讀檔案／job／HTTP 清單；Notes 按 priority，其他分區維持由新到舊；超限由各區最新／最高優先起輪流取，單行上限 `maxBytes/4`；Notes 的省略文案同步。
  - `formatNotesForCompaction(notes, maxBytes=6KiB)`：保留標頭 `先前的對話已壓縮。這是你自己寫的有效筆記：`；全文放得下不裁，超出才依 priority 放入並對單筆超長正文裁尾，完整保留證據與 id；回傳 `{text, includedIds, omittedCount}`，`includedIds` 只列實際寫入者。
- `formatExplorationContext` 同步證據前置，但只在超限時裁切正文；既有「最新 12 筆／6 KiB」與 includedIds 規則不變。

## 壓縮生命週期與事件

- `agent.ts` 分離保存會話級生命週期狀態（`cycle`、`startedAt`、`tokensBefore`、摘要用量累加）與每次 source／fallbackReason／cancelReason，不再因 `compactionAttempt = ...` 覆蓋生命週期；`compactionCycle`、`lastCompletedCompactionAt`、`pendingAftermath` 為會話級變數。
- 摘要用量：於 `onResponse`（`compacting===true`）以既有 `reportedUsage` 累加 `summaryRequests` 與用量；**任一已送出請求缺 usage，`summaryUsage` 記 `'unavailable'`**，不將部分值寫成完整值；沒有送出請求（如 budget 在 admit 前拒絕）記 `null`；有完整值才回傳 TokenUsage 合計。fallback 時保留原 cycle／startedAt／requests／accumulator，不重置。
- `compaction.start` 加 `cycle`；`compaction.end`（完成／失敗）加 `cycle`、`durationMs`、`tokensBefore`、`summaryRequests`、`summaryUsage`、`sincePrevCompactionMs`；若 `session_compact_failed` 沒有對應開始事件（例如 Pi 第二次 overflow 恢復失敗），新欄位記 `null` 且不遞增 cycle。舊紀錄缺欄相容。
- `compaction.aftermath`：solver 壓縮完成且未 finish 後，於第一個有工具結果的 `turn_end` 批次發一次（包含 finish 批次與全無效呼叫批次；必須在現行 `if (!batch.length) return` 與 finish 提前返回之前處理）；欄位：`cycle`、`tokensBefore`、`observedTokens`（在該 `turn_end` 的 `ctx.getContextUsage().tokens`，已含壓縮後首個回覆與工具結果，`null`／不可得記 `'unavailable'`）、`firstTools`（**取自 `event.toolResults`**，含無效呼叫；優先用其 toolName，缺失由 outcomes 對應）、`actionCategory`、`crossedCompactionDuplicates`（非 finish 批次由 `onToolBatch` 回傳；finish 批次列為 `null`（未知）、未觀察亦 `null`；此欄是下界，HTTP 第 3 次才計，`job_read`／view／diff 不追蹤）、`sinceCompactionMs`（含首個工具批次耗時）、`sincePrevCompactionMs`。verifier 不發。
- 連續壓縮覆蓋未發出 aftermath 時，事件投影保留 `null`；`scripts/trace.ts` 以 session+cycle 配對。
- `AgentOptions.onToolBatch` 可回傳 `{ crossedCompactionDuplicates?: number }`（向後相容）；`solve.ts` 回傳本次 `exploration.duplicate` 中 `compaction===true` 的數量；finish 批次不呼叫 `onToolBatch`，因此 aftermath 的計數為 `null`。
- `classifyCompactionAction(tools)`（不讀參數、無重複數分支，依下列順序取第一個命中）：完整工具名清單：
  - `submit`：`ctf_completion_request`、`ctf_verify_candidate`、`ctf_package_publish`、`ctf_artifact_publish`
  - `experiment`：含任一 `ctf_job_run`／`ctf_job_cancel`／`ctf_http_request`／`ctf_http_batch`／`ctf_workspace_write`／`ctf_workspace_diff`／`ctf_callback_*` 即 `experiment`（有新實驗優先記 experiment，不再因同批重讀降級）
  - `read`：含任一 `ctf_workspace_read`／`ctf_workspace_search`／`ctf_workspace_list`／`ctf_workspace_view`／`ctf_job_read`／`ctf_note_read`／`ctf_artifact_read`／`ctf_package_read`／`ctf_experience_search`／`ctf_experience_read`／`skill` 即 `read`
  - `state_update`：含 `ctf_note_write`／`ctf_exploration_plan`／`ctf_exploration_result`
  - `other`：其餘
- `scripts/trace.ts`：`compactions()` 投影新欄位（舊紀錄缺欄為 `null`）與 session+cycle 配對的 `aftermath`；時間線顯示 cycle/duration/aftermath 摘要。新增只讀 `compactionCycles()`（CLI `cycles`）：每個完成週期一列 `turnRequests`、`retries`、`firstBatchCrossed`、`cycleCrossed`、`activeBefore`、`included`、`deliveredNotes`、`reminderDelivered`、`firstInput`、`observedAfterFirstBatch`、`reportedUsage`（`已回報/總數`）與 `turnUsage`（input／output／cacheRead／cacheWrite 合計）；失敗／取消與缺配對另列且標 `incomplete: true`，不當成新週期邊界；缺用量記 `unavailable`、不補零；跨週期送達按原訊息歸屬。

## 壓縮後重注

`buildCompaction(contextWindow)` 固定順序（空段省略）：**task → notes（`formatNotesForCompaction`，最新 next 優先）→ exploration → `COMPACTION_CONTINUATION_RULE`（固定短文字，不超過約 400 bytes：先看最近工具結果；最新 `[next]` 尚未完成才執行，已完成或不適用則用 `ctf_note_write`＋`supersedes` 更新；不要無新假設重讀舊材料或重跑相同操作；只有需要精確位元組、行號或未記錄數值才回查；更新結論可用 `kind:"next"`）→ 宿主狀態 → pending Skill route（`solve.ts` 舊註釋同步改）→ duplicates → budget → 已載入 Skill**。

- **宿主狀態**（`formatReinjectHostState`，在續做原則之後、Skill route 之前）：最近 5 筆已發布 ref（ref、path、size）、執行中 job id（最多 8 個，`JobManager.running(sessionId)` 唯讀）、結果未知或進行中的提交（不得重發）、已寫檔最多 10 個路徑；各段獨立上限（768／256／256／512 bytes），合計 ≤ 2 KiB；只列代號與狀態，不列內容、不列已讀清單。
- **重注預算**按實際 UTF-8 位元組數計算，包含分隔符。超過 `reinjectBudget(視窗)` 時先延後整份 Skill 參考，精簡材料清單與標題，再依序縮減 exploration、notes、題面、宿主狀態、索引與預算提醒。重複提醒放不下就保留待送。
- **任務資訊**在一般與最小重注共用同一套裁切。優先保留完整授權目標、callback、提交與獨立驗證限制、續做原則。過長的目標無法完整放入時明示省略，不留下半條目標。
- **headroom 檢查**：`session_compact` 送出前以 `sessionManager.buildSessionProjection()` 的訊息加 `estimateTokens`，再加 `bytes/3` 的重注估算；超過 `視窗 - reserveTokens` 時記 `agent.hook_error`（`hook: compaction.headroom`），改送 ≤ 2 KiB 的最小重注（任務＋續做原則），不呼叫 `commit`、不記 `memory.inject`／`exploration.inject`。

- `hasMemory = Boolean(notes || exploration)` 維持（以裁切後實際保留的段落為準）：有則 `memory`／`memory`，無則 `host-reminder`／`reminder`；`memory.inject` 僅在 notes 有實際 includedIds 時記；`exploration.inject` 同理；只有實際放入的提醒才會被消耗。Skill 參考放不下就保持 pending，不記 `retrieval.inject`，也不標記已載入。
- `SUMMARY_SYSTEM_PROMPT`／`SUMMARY_TEMPLATE` 保留 7 欄不變，只對齊 notes kind、`[next]` 優先語意與 `Next Discriminating Experiment`；軟目標依模型輸出上限調整；`length` 失敗當次重試一次（輸出上限不變，prompt 加限額提示），非 `length` 失敗累計 2 次後每隔 2 個 cycle 再試自訂摘要；不新增欄名驗證。
- 壓縮後重注不含已讀檔案／job／HTTP 清單；不新增 `exploration.inject` 類型。

## 驗證與測試

重注修正以離線假模型核對。16k 視窗下，2,000 字元題面與 55 份材料兩例分別重注 2,048 和 801 bytes。最小重注在長清單與長標題下都保留授權、callback 和提交限制；超長授權目標整行明示省略，兩種重注都不超過 2 KiB。相同的 13,649 bytes Skill 參考在 128k 視窗延後一個工具回合送達，在 384k 視窗隨重注送達，兩次各完整送出一份。

- L1（`tests/tools/compaction.test.ts`、`tests/tools/exploration.test.ts`）：`computeCompactionSettings` 更新 200k keep20k、256k reserve38400 keep25600、1M reserve72000 keep38400，並加 384k（57600/38400）、16k 不回歸；Notes priority（最新 next 優先、舊 next 降 other）、證據前置僅超限裁切、完整 ref 不切、includedIds、`formatNotesForCompaction` 全文不裁與上限、`formatExplorationContext` 證據保留、`classifyCompactionAction` 六類、`Notes` next kind、`Experience.save` 排除 next/candidate。既有測試更新：`tests/agent/exploration.test.ts` 的證據前置字串、`tests/tools/compaction.test.ts` 的 6KiB→8KiB、公式表、notes 格式；既有 32k／64k／128k 三個視窗門檻斷言保留，新增 384k/64k 獨立字面值（含輸入約 250k 時 max_tokens 64000、門檻前 32768）並視需要提高 `maxObservableTokens` 至 2M；全無效工具批次仍發 aftermath；混合批次依 submit→experiment→read→state_update→other 分類。壓縮品質調整追加：`estimateTextTokens` 與 token 輸入預算（100 KiB 英文不裁、120k 中文字被裁）、軟目標 4k→2457、`length` 重試提示、`reinjectBudget` 邊界、`formatReinjectHostState` 各段上限與總量 2 KiB。
- L2（`tests/agent/compaction.test.ts`、`tests/agent/config.test.ts`）：壓縮 threshold 獨立字面值表（32k→24000、64k→51712、128k→108800、384k→326400），輸出上限依 Pi `clampMaxTokensToContext` 調整為獨立字面值（含 384k/輸入約 250k 可到 64000、門檻前 32768）；壓縮後順序／next 置頂／固定續做原則／無已讀清單；cycle/duration/summaryRequests/summaryUsage/sincePrevCompactionMs；fallback 保留生命週期、混合缺 usage→`unavailable`、budget_exceeded→0/null、無開始事件的 failed→新欄位 null；`aftermath`（experiment/read/submit/state_update、finish 時 crossed 為 null、首次工具取自 toolResults、只發一次）；`usage:null` → `observedTokens: 'unavailable'`；verifier 不發 aftermath、不帶續做原則；`tests/agent/config.test.ts` 驗證 `pi.volcano-plan.example.json` 384k/64k。壓縮品質調整追加：16k 重注 ≤ 2 KiB 且放不下的 Skill 留待後續回合、128k 保留已載入 Skill 索引與全部筆記、headroom 不足改送最小重注並記 `compaction.headroom`、重注帶 publications／執行中 job／已寫檔、`length` 當次重試一次、連續非 length 失敗後偶數 cycle 再試自訂摘要、`compactionCycles()` 週期統計與失敗／缺配對列。
- 更新／新增測試保留原有保障，不削弱斷言；跑 `npm run check`（typecheck、build、tests）與實作後獨立審計。2026-12-30 重注修正後 `npm run check` 27 檔 487 項通過；真實模型效果需另取授權（驗收批次明確傳 `--context-limit 384000 --output-limit 64000`，並注意 3M token 在無快取時可能很快用完）。

## 實作順序與風險

1. memory/tools：`next` kind、description、Experience 過濾。
2. compaction/exploration：政策與 compute settings、排序、證據前置、`formatNotesForCompaction`、續做常數、classify。
3. agent/solve：生命週期欄位、摘要用量、aftermath、onToolBatch 回傳、重注順序。
4. config/README、scripts/trace、run-lifecycle、測試；`product/agents/solver.md` 另派；`run-lifecycle.md` 同步公式表、快照 8KiB、重注順序、「Skill route 放最前」舊描述、N5 關閉與新事件。
5. 風險：模型未必寫 `next`（退化為 hypothesis→fact→refuted + 續做原則）；Pi 在門檻附近動態收緊 64k 輸出（32,768），已在文件與測試明示；8KiB 快照對 16k 視窗的空間取捨已知；真實收益未驗證。不增加防禦性驗證器或新工具。

2026-12-29T22:31:45+09:00 驗收：前置與實作後獨立審計（Opus 5.6 High）皆 APPROVE；`npm run check` 27 檔 473 項通過；僅離線工程驗證，模型是否採用 `next` 或降低重讀仍待真實 run 驗收。

## 已知限制（2026-12-30）

- 摘要器看不到 `toolCallId`，長正文尾端可能被截；合成測試已證明加 ID 救不回正文，CTF 模板要求的代號來自宿主欄位。
- 摘要只驗 stop＋文字，不驗七欄與代號；模型可能以不同欄名輸出正確內容，現有 fallback 接住空摘要。
- `previousSummary` 無上限；多輪壓縮後可能擠壓對話輸入，極端時退回預設摘要。
- 模型不寫 notes／`next` 時只有其餘類型的排序與續做原則；這是 prompt 層問題，需真實 run 驗證。
- 單筆工具結果上限仍為 256 KiB（`MAX_RESULT_BYTES`），尚無 observation masking；等真實 run 出現 `processing=truncated` 再量測。

## 效果驗收（2026-12-29，Fileury）

- 版本 `5efc3f15`，`contextWindow=384000`、`maxTokens=64000`，30 分鐘／5,000,000 observable tokens、單題 1 次；結果未解（deadline、0 提交），無 provider／engine 錯誤。
- 結構化觀察：201 model calls、603,804 tokens（lowerBound，1 次用量不可得）、110 jobs、60 http hops；僅 1 次 custom 壓縮（觸發於 332,775 tokens、耗時 28,230ms、摘要 1 request、usage input 74,158／output 4,527）；`compaction.aftermath` 為 `experiment`（首工具 `ctf_job_run`）、`observedTokens=56,511`、`crossedCompactionDuplicates=0`；4 條 notes 皆 `fact`、0 條 `next`；讀檔 39、重複事件 5。
- 解讀：生命週期欄位與 aftermath 在真實 run 生效，壓縮頻率符合 384k 視窗預期；模型未採用 `next`，且本次未解，不能宣稱解題收益。離線驗收仍為 `npm run check` 27 檔 473 項通過。


## 效果驗收（2026-12-30，Fileury）

- 版本 `ef3cd2fb`，`contextWindow=384000`、`maxTokens=64000`，30 分鐘／5,000,000 observable tokens、單題 1 次；結果未解（deadline、1 提交 rejected wrong_answer），無 provider／engine 錯誤；verifier 會話在時限前被取消，未登記報告。
- 結構化觀察：261 model calls、592,442 tokens（lowerBound，2 次用量不可得）、196 jobs、48 http hops；1 次 custom 壓縮（觸發於 330,831 tokens、耗時 32,602ms、摘要 1 request、usage input 123,686／output 5,597）；`compaction.aftermath` 為 `experiment`（首工具 `ctf_job_run`）、`observedTokens=59,626`、`crossedCompactionDuplicates=0`；1 條 notes（`fact`）入選並送達，重注訊息 2,522 bytes 含任務、筆記、宿主狀態與續做原則；讀檔 11、重複事件 0；無 `compaction.headroom`、無退回；`compactionCycles()` 顯示 cycle 1 有 30 次一般請求、`activeBefore=1`、`included=1`、`deliveredNotes=1`、`reminderDelivered=true`、`firstInput=53,802`、`reportedUsage=29/30`。
- 解讀：token 輸入預算讓摘要請求實際輸入由 74,158 增至 123,686 tokens、輸出 5,597 tokens 仍在 6,000 軟目標內；重注預算與宿主狀態段在真實 run 生效；本次讀檔與重複事件較前次少，但 model calls／jobs 較高、多出 1 次被拒提交且同樣未解，n=1 不能宣稱因果或解題收益。`length` 重試與 headroom 最小重注未曝露；獨立審計未執行（本次工作階段無多模型委派工具），由主控完成 `npm run check` 27 檔 482 項與反洩露掃描。
