# 執行與紀錄

## 控制流

一個 run 只解一題；多題由批次入口建立多個 run（見[單題與批次](#單題與批次)）。以下是一個 run 的流程。

1. `launch.ts` 解析參數、讀 profile。`prepare.ts` 建立 run 目錄、固定所選那一題的材料、檢查部署護欄與可達性、載入提示、預取依賴。任何一項不符就拒絕啟動，原因寫入 `evidence/run-prep-rejection.json`。
2. `run.ts` 開始計時、寫 `run.start`（`challenges` 只有一筆），`solve.ts` 開一個求解會話（lead）；啟用分支且 `solverBranchAutoStart` 時，同時在背景派出快速偵察分支（Wave 1），lead 不等它們。
3. `agent.ts` 建立 Pi 會話。工具迴圈、暫時性錯誤的重試與上下文壓縮都用 Pi 內建的；宿主只提供工具並訂閱事件。壓縮只有一處接手：solver 的摘要內容由 hook 提供（見[上下文壓縮](#上下文壓縮)）。
4. 每次模型請求都經過 `model-stream.ts`：預算准入 → 記錄實際送出的主體 → 送出並計時 → 記錄輸出與用量。
5. profile 啟用分支時，lead 可用 `ctf_solver_branch_run` 在背景派出分支（Wave 2），用 `ctf_solver_branch_cancel` 提前停止；分支回報以訊息送給 lead（見[分支調查](#分支調查lead--branch)）。
6. 求解者以 `ctf_package_publish` 固定候選。`ctf_verify_candidate` 會開一個獨立會話，它只看得到候選包，看不到求解者的推理；`ctf_completion_request` 把原始 bytes 交給裁判。
7. 會話停下但題目未結束時，先送出尚未送達的分支回報；沒有回報時由 `maxContinuations` 限制續行次數（預設 2 次），不能再續行但分支仍在跑就等它們結束。解出、預算用完、逾時、使用者停止或模型錯誤都會結束。
8. 收尾：停止 job、容器、callback 與模型連線，寫出結果。清理無法確認或最終狀態檔寫不出去時狀態為 `failed`。

run 狀態只有 `completed`、`deadline_exceeded`、`budget_exceeded`、`cancelled`、`failed`；題目結果只有 `solved`、`candidate_only`、`unknown`、`unsolved`。`completed` 只表示流程正常結束。

步驟 2 之後到 run 返回前，`progress.ts` 每 5 分鐘 best-effort 向 stderr 寫一行 `[progress]`：runId、已用／剩餘時間、模型呼叫、tokens、job 與本題的粗略狀態（`running`、題目結果或 `error`）。批次中每個 run 各寫各的行。stdout 仍只輸出最終結果 JSON，進展行不進紀錄與狀態檔。`prepare` 階段與不滿 5 分鐘的 run 沒有進展行；預設 profile 的 `wallClockMs` 是 300000，最多在截止瞬間寫一行。stderr 為管道且讀端停滯時，在途寫入可能延後行程退出，但不阻塞 run 返回、不影響結果；終端機輸出被暫停（如 Ctrl-S）時，寫入會同步阻塞整個行程（含 deadline 與逾時），直到恢復輸出。

## run 目錄

| 路徑 | 內容 |
|---|---|
| `trace.jsonl` | 依序的事件，一行一個 |
| `blobs.jsonl` | 以雜湊去重的內容；事件中的 `{"$blob": "…"}` 指向這裡 |
| `state/run.json` | 狀態、停止原因、用量、本題結果（`challenges` 陣列只有一筆） |
| `state/jobs/` | 每個 job 的 stdout／stderr 原始 bytes（各最多 1 MiB） |
| `state/completion/` | 提交請求紀錄 |
| `state/experience.jsonl` | `--experience isolated`（批次固定如此）時的經驗檔；單題預設用 `<runs root>/experience.jsonl` |
| `state/prefetch/` | 批次中本題私有的 Cargo 與依賴快取 |
| `evidence/` | 材料雜湊、提交紀錄、驗證紀錄、工具映像、callback；批次另有 `allocation.json`（每個 origin 的速率份額，不記網址） |
| `workspace/<題目>/` | `materials/`、`work/`、`published/`、`callbacks/` |

run 目錄以排他方式建立（`0700`）：已存在就拒絕（`run directory already exists`），空目錄也不接手。`batches` 是保留名稱，不能當 run id。

## 單題與批次

`launch()` 只解一題：清單有多題時要用 `--challenge <id>` 指定，否則拒絕。`launch.ts --batch`／`launchBatch()` 是唯一的批次入口，每題建立一個獨立 run，目錄如下：

```text
<runs root>/batches/<batch id>/
  batch.json          結果索引：題目 → run 目錄、狀態、份額
  runs/run_<uuid>/    與單題相同的 run 目錄
```

**准入與準備**（`batch.ts`）：profile、清單結構與唯一 ID、靜態分配（`allocation.ts`，見 [config](../../config/README.md#批次的靜態分配)）、部署模式、經驗設定與工具映像任一不符就整批拒絕，不開始任何題目。之後依清單順序逐題準備，一題失敗只記在那一題：材料或可達性拒絕記 `blocked`／`preparation_rejected`（證據在該 run 目錄），其他錯誤記 `failed`／`preparation_failed`，目錄衝突記 `directory_conflict`。

**時間與波次**：全部題目準備完成或個別拒絕後才開始計時。第 `wave` 波的窗口固定是 `[t0 + wave×L, t0 + (wave+1)×L)`，前一波提早結束不會讓下一波提前或延長。開始時窗口已過記 `deadline_exceeded`／`deadline_before_start`。

**跨波交接**：同一並發位置（slot）的下一題會重用的只有模型在途名額、paced HTTP 名額與本機固定 callback 埠。前一題收尾時沒能確認這些已釋放，或到本題窗口結束仍未收尾，本題記 `failed`／`slot_release_unconfirmed`，不開會話；其他 slot 不受影響。

**截止准入**：模型請求（排隊前、取得名額後、送出前）、工具啟動、HTTP 與每個 redirect hop 都同步檢查本 run 的截止。先發現者停止本 run（`deadline`），不算 `budget_exceeded`，不重試也不退回預設摘要；尚未送出的模型請求撤銷預留。

**停止**：每個 run 有自己的停止開關，第一個原因生效，不影響其他 run。批次的 `signal`（CLI 的 `SIGINT`／`SIGTERM`）取消全部；`challengeSignals[id]` 只取消一題。尚未開始求解的記 `cancelled`／`cancelled_before_start`，已開始的走一般的使用者停止，已完成的保留原結果。

**清理**：job、容器、callback、模型連線逐項回收，一項失敗不跳過下一項。job 或容器未確認停止、callback 建立或關閉結果未知、模型請求未確認終止、HTTP 清理在 1 秒內未確認，都讓該 run 記 `failed`（`issue: cleanup_failed`）；未確認的在途名額不歸還。遠端 callback 建立回應非 2xx 或逾時屬於結果未知，單題也記 `failed`。

**結果與狀態**：`state/run.json` 先寫暫存檔，寫完 `run.end`、關閉紀錄後才發布，不覆寫既有檔案；發布失敗時回傳 `failed`（`persistence_failed`）。狀態判定順序：清理、落盤或紀錄失敗 → `failed`；否則依停止原因（`deadline_exceeded`、`budget_exceeded`、`cancelled`、其他記 `failed`）；否則有問題或模型錯誤記 `failed`；否則 `completed`。`batch.json` 在全部題目結束後寫一次，寫不出去時批次回傳 `failed`（`batch_report_failed`），各 run 目錄保持原狀。批次狀態依序為：報告寫入失敗、整批取消（`cancelled`）、全部準備拒絕（`blocked`）、全部 `completed`、部分完成（`partial`）、其餘 `failed`。

**判讀紀錄**：`scripts/trace.ts <run 目錄> stop` 只讀 trace：`status`、`usage`、`problems` 取自 `run.end`，`stopReason` 可回查 `run.stop`，題目結果取自 `challenge.end`。它不讀 `state/run.json`，看不到 `run.end` 之後的發布失敗。已開始求解的 run 以成功發布的 `state/run.json` 為最終狀態，並核對 `traceComplete`；狀態檔缺失時不能只憑 `stop` 認定正常完成。批次另核對 `batch.json` 的對應項目。

## 事件

| 事件 | 內容 |
|---|---|
| `run.start`、`run.stop`、`challenge.end`、`run.end` | 設定、版本、停止原因、結果與用量；`challenge.end` 另有 `branchBatches`、`branchesRun` |
| `session.start`、`session.end` | 角色、模型、system prompt、工具定義 |
| `message.sent`、`message.delivered`、`message.undelivered` | 宿主送進會話的訊息，以及它第一次出現在哪次請求；帶分支回報的訊息 `kind: branch-report`，頂層 `branches` 列出分支會話 id |
| `model.request` | 序號、完整請求主體、與上一次相比新增及移除的訊息、是否重試；有全域在途上限時另有 `queueWaitMs` |
| `model.response` | 公開文字、供應商公開的推理內容、工具呼叫、結束原因、用量、延遲（不含排隊）、錯誤、逾時、取消、`queueWaitMs` |
| `tool.start`、`tool.end` | 觸發的請求、參數；原始結果 `raw`、處理後結果 `result`、離開碼、逾時、是否截斷 |
| `job.probes`、`job.probes.settled` | `job.probes`：solver 與 branch 每次通過准入的 `ctf_job_run` 的 `toolCallId`、`probes` 數量、`concurrencyCap`（拒單不記）。`job.probes.settled`：job 落定時（同步、非同步、逾時、取消都記）的 `job`、`probes`、`started`、`failedToStart`、`concurrencyCap`、`maxConcurrent`、`state`；`maxConcurrent` 由各 probe 子行程的 spawn→exit 區間實測，不含啟動失敗與回收期；容器模式量的是宿主端 `docker exec` client 的區間，不等於容器內的工作時間 |
| `host.answer_format` | 題面格式抽取是否武裝（`armed`、`prefix`），不記題面內容 |
| `tool.delivered`、`tool.undelivered` | 結果出現在哪次請求的第幾則訊息；後者表示模型沒收到 |
| `memory.write`、`memory.read`、`memory.inject` | 筆記與經驗；`memory.inject` 只在有筆記實際寫進訊息時記，`items` 是寫入的 note id 陣列；`next` 與 `candidate` 筆記不寫入跨 run 經驗 |
| `retrieval.search`、`retrieval.read`、`retrieval.inject` | 經驗關鍵詞搜尋、模型用 `skill` 讀取與宿主自動注入（`trigger: tool_fingerprint`、`source: skill`）：`item`、`ruleId`、`score`、`matchedTags`、`sourceToolCalls`、`bytes`、`message`；不記原始匹配片段。沒有向量檢索 |
| `retrieval.defer` | 指紋匹配未注入：每題上限或會話結束仍有 pending；含 `reason` 與 `item` 等摘要。規則讀取／匹配失敗記 `retrieval.error` 並降級 |
| `exploration.plan`、`exploration.result` | 探索計畫（`id`、`goal`、候選數、`chosenIndex`、成本／風險／可逆、前提、`activeCount`）與結果（`outcome`、`superseded`、有效摘要） |
| `exploration.duplicate` | 重複操作偵測：遞增 `id`／`actionId`、安全 `label`、`ref`、`occurrence`、`threshold`、`reminded`、`compaction`；不含內部參數 key、查詢字串、header 值、body 或 argv 其餘參數 |
| `exploration.inject` | 壓縮後重新注入有效探索條目；`items` 是 exp id 陣列，沒有探索條目時不記 |
| `compaction.start`、`compaction.end` | 被摘要與保留的訊息、摘要、`cycle`；`compaction.end` 另有 `status`、`source`（`custom`／`fallback`／`default`），退回時有 `fallbackReason`，取消時有 `cancelReason`，以及生命週期欄位 `durationMs`、`tokensBefore`、`summaryRequests`、`summaryUsage`、`sincePrevCompactionMs`（舊紀錄沒有這些欄） |
| `compaction.aftermath` | solver 壓縮後第一批工具結果：`cycle`、`tokensBefore`、`observedTokens`、`firstTools`、`actionCategory`、`crossedCompactionDuplicates`、`sinceCompactionMs`、`sincePrevCompactionMs`（見[上下文壓縮](#上下文壓縮)） |
| `handoff.dispatch`、`handoff.return` | 派出的任務、子會話的最終文字、父會話收到的結果。分支另有 `kind: branch`、`batch`、`branchIndex`、`name`；派出時有 `httpMode`（該分支的有效值）、`mode`、`thinking`、`thinkingSource`（`config`／`forced_off`）、`wave`、`subBudget`（`seconds`），交回時有 `usage`、`durationMs`、`publishedRefs`，`returned` 另帶 `mode`、`thinking`、`thinkingFinal`、`httpMode`、`cancelReason`、`cleanupState`。交回只表示分支結束；回報是否送到父會話看 `message.sent` 的 `branches` 與 `message.delivered` |
| `branch.auto` | 開場自動批次的結果，每題一筆：`toolCallId`（`auto-branch-<題目>-<批次>`）、`trigger: auto`、`status`（`started`：准入後、派發前；`refused`：`insufficient_time`；`skipped`：`run_stopped` 或 `no_angles`）、`reason`（`started` 為 `null`）、`requested`、`wave: 1`、`mode: fast`、`timeoutMs`（夾限後的時間盒）、`reserved`（沒派出、保留給 lead 的名額數）。自動批次沒有 `tool.start`／`tool.end` |
| `branch.batch`、`branch.cleanup_error` | 一批分支結束：`toolCallId`、`trigger`（`auto`／`lead`）、`batch`、`wave`、`mode`、`requested`、`maxConcurrent`（各分支送出訊息到結束的單調時鐘區間重疊峰值，不含開會話、關閉與回收；開會話期間就取消的分支沒有區間；仍含模型排隊與壓縮，只能當會話佐證）、`httpMode`（各分支相同時為該值，否則 `mixed`）、各分支 `status`、`cleanupState`、`cancelReason`、`mode`、`thinking`、`thinkingFinal`、`httpMode` 與用量（`observableTokensIsLowerBound` 為 `true` 時 `observableTokens` 只是下界，`usageUnavailable` 是沒回報用量的次數）。舊紀錄的 `maxConcurrent` 量的是開會話後到關閉（牆鐘），不能和現行值直接比較。`branch.cleanup_error`：分支的 job／容器回收失敗或超過等待上限 |
| `branch.thinking` | 思考層級非 `off` 的分支在軟截止切到 `off`：`from`、`to`、`effective`、`reason: soft_deadline`、`inflightAborted`、`abortedTurn`（`task`／`report`／`null`），失敗另有 `error`。有中止在途回合時，等中止落定後才寫；被中止的模型請求通常收不到用量，該分支與整個 run 的 `observableTokens` 只是下界 |
| `branch.cancel` | lead 呼叫 `ctf_solver_branch_cancel`（參數或選擇器形狀錯誤除外）：`toolCallId`、`selector`、`cancelled`、`cancelling`、`already_finished`（各為會話 id 清單）；拒單時另有 `refused: unknown_branch`，三個清單為空 |

## 上下文壓縮

壓縮時機與切點由 Pi 決定；數值與摘要內容在 `compaction.ts`，退回與取消在 `agent.ts`。

- **保留量**（三個角色相同）：估計用量超過 `contextWindow - reserveTokens` 時壓縮。`reserveTokens = min(72000, max(ceil(視窗×15%), min(ceil(視窗×25%), 12288)))`，`keepRecentTokens = min(38400, max(15000, floor(視窗×10%)), floor(視窗×25%), 視窗-reserveTokens-1)`。

  | 視窗 | reserve | keep |
  |---|---|---|
  | 16000 | 4000 | 4000 |
  | 32000 | 8000 | 8000 |
  | 64000 | 12288 | 15000 |
  | 128000 | 19200 | 15000 |
  | 200000 | 30000 | 20000 |
  | 256000 | 38400 | 25600 |
  | 384000 | 57600 | 38400 |
  | 1000000 | 72000 | 38400 |

  `config/pi.volcano-plan.example.json` 使用 384000 視窗與 64000 輸出上限，壓縮門檻是 326400。兩者共用視窗：Pi 送出前依估算輸入留 `max(4096, 輸入×15%)` 的餘量（扣掉後不足 32768 時改留 4096、輸出至多 32768）收緊單次輸出上限，所以輸入約 250000 時仍可要求 64000，門檻附近是 32768。保留量不另按模型輸出上限增加。16k 視窗的 reserve／keep 與舊值相同，但宿主快照上限由 6 KiB 放寬到 8 KiB，可能多占一些對話空間。

- **摘要來源**：solver 在 `session_before_compact` 以單次請求（`kind: compaction`、思考關閉、無工具）產生固定欄名的 CTF 摘要，Pi 收下後不再自行摘要。branch 與 verifier 一律用 Pi 預設摘要，不帶 CTF 模板與宿主快照；branch 壓縮後另重注派單摘要（見[分支調查](#分支調查lead--branch)）。
- **摘要輸入**：`<task>`（授權目標、材料、callback、提交與驗證限制、題面原文；不含預算行）、`<host-state>`（有效筆記、探索條目、寫過的檔案、已發布 artifact（最近 5 筆，lead 自己的優先）、已載入 Skill 參考、分支回報（會話、名稱、狀態、ref 與摘要）；上限 8 KiB，放得下就不裁，超過時各分區輪流取、單行上限四分之一並寫明省略筆數：筆記依最新一筆 `next` → `hypothesis` → `fact` → `refuted` → 其他（含較舊的 `next`，同級最新在前），其他分區由新到舊；筆記與探索的證據代號排在正文前，只整個保留或整個省略）、有才帶的 `<previous-summary>`，以及 `<conversation>`（較早對話與本輪前段，由 `serializeForCtfSummary` 序列化：不含系統提示、思考與圖片；工具結果帶工具名與 `toolCallId`，超過 4000 字元時保留前 40% 與後 60% 並標明省略字數；宿主注入的訊息截到 2000 字元）。題面超過 8 KiB 只附開頭與回查路徑，沒有題面檔就省略。
- **輸入上限**：摘要輸出上限 `min(模型 maxTokens, 16384)`，軟目標 `min(6000, floor(maxTokens×0.6))`。輸入上限以 token 計：`floor((視窗-輸出預留)×85%)`，輸出預留 `min(輸出上限, max(1024, 視窗×25%))`；文字估算為 ASCII 4 字元 1 token、非 ASCII 每字元 1 token（`estimateTextTokens`）。只有對話部分會裁（保留前 20%、後 80% 的 token 預算）；其餘部分本身就放不下時退回預設摘要。
- **退回**：回應 `error`／`tool_call`／`incomplete`／`empty`、呼叫拋錯（`exception`）、沒有可摘要內容（`empty_input`）或放不下（`input_budget`）時改用 Pi 預設摘要（`source: fallback`）；請求失敗另記 `agent.hook_error`（`hook: compaction.custom`）。`length` 失敗當次重試一次自訂摘要（輸出上限與輸入預算不變，軟目標降半：至少 512、不高於原目標；prompt 加一句限額提示），仍失敗才退回，且不計入失敗次數。同一 solver 會話的自訂請求連續非 `length` 失敗 2 次（成功即歸零，`empty_input`／`input_budget` 不計）後，之後每隔 2 個 `cycle`（偶數 cycle）再試一次自訂摘要，不再永久關閉。
- **取消**：共用預算拒絕、紀錄寫入失敗、使用者停止或逾時時取消壓縮（`cancelReason`），不退回、不再送請求。
- **請求數**：自訂請求失敗而退回時，那次壓縮比只用預設摘要多一次請求；`length` 失敗會多一次自訂重試（最多 2 次自訂請求）；`empty_input`／`input_budget` 不送自訂請求。預設摘要本身是 1 次，切在一輪中間且有較早歷史時 2 次，並各自套用 provider 重試。全部照共用預算計。
- **生命週期紀錄**：每次壓縮有會話內遞增的 `cycle`。`compaction.end` 記 `durationMs`、`tokensBefore`、`summaryRequests`（實際送出的摘要請求數，含退回後的預設摘要與重試）、`summaryUsage`（每個請求都回報用量才是合計；任一缺用量為 `unavailable`；沒有送出請求為 `null`）與 `sincePrevCompactionMs`（本次開始距上一次完成；首次為 `null`）。Pi 在 hook 之前就放棄的失敗（例如第二次 overflow 恢復）沒有開始事件，這些欄位全是 `null`，不占序號。
- **壓縮後首批行動**：solver 壓縮完成且本題未 finish 時，在第一個有工具結果的 `turn_end` 記一次 `compaction.aftermath`（全無效呼叫與 finish 批次也記；其間再次壓縮，前一個 `cycle` 就沒有）。`observedTokens` 是當時的 `ctx.getContextUsage().tokens`，未知記 `unavailable`；`firstTools` 取自本批工具結果的名稱，含沒有執行的呼叫；`actionCategory` 依 `submit` → `experiment` → `read` → `state_update` → `other` 取第一個命中（工具清單見 `compaction.ts` 的 `classifyCompactionAction`）；`crossedCompactionDuplicates` 是本批偵測到的跨壓縮重複數，finish 與全無效批次沒有觀察，記 `null`。verifier 不記。

## 宿主注入與探索審計

- **Skill 指紋路由**：只有 solver（lead）接上 `SkillRouter`，branch 與 verifier 不建立 router、不自動注入。宿主只掃描 solver 工具結果的欄位白名單（`ctf_workspace_read.value.text`、`ctf_workspace_search.matches[].snippet`、`ctf_workspace_list.entries[].name`、`ctf_job_run` 的摘要與 tail、`ctf_job_read` 解碼內容、`ctf_http_request`／`ctf_http_batch` 的去敏 headers 與 `preview`、`ctf_callback_create` 的宿主固定欄位（`channel` 存在、`protocol`、`returnPath`；不取 url／host／port／token）），每筆／頁最多 32,768 字元；不掃 `ctf_callback_poll`、參數回聲、失敗結果或模型自己用 `ctf_workspace_write` 寫過的檔案。規則只從產品 Skill 路由表的通用技術類別推出，英文數字符號使用詞界比對，必要 tag 必須在同一次觀察內共現，不跨工具、檔案或回合累積；`prepare` 會驗證所有規則目標存在且單檔不超過 20,480 bytes（fail-fast）。
- **注入額度與 pending**：每回合最多注入 1 份 reference、每題最多 3 份；與 `skill` 工具共用 `ChallengeState.loadedSkills`（key 為 `${skill}/${file}`）。模型先讀過的 reference 不自動注入，讀 `SKILL.md` 不等於讀過所有 reference；宿主注入後模型仍可手動用 `skill` 重讀。未注入的匹配留 pending，下一個有工具結果且 context 有餘量的回合再試；規則讀取／匹配失敗記 `retrieval.error` 並降級，超過上限或會話結束仍有 pending 時記 `retrieval.defer`。壓縮後不重注已載入 reference 全文，只在合併訊息附一行「已載入 Skill 參考（內容可能已不在上下文，需要時用 skill 重讀）：…」。
- **回合結束合併出口**：`turn_end` 先讀 `ctx.getContextUsage()`；token 未知或合併訊息（budget reminder、中點收斂提醒、未輪詢 callback 提醒、pending Skill route、重複操作提醒、分支回報）放不進 `contextWindow - reserveTokens` 時不回傳 entries，所有 pending 保留且不 mark loaded／reminded。有餘量時才以 Pi `BoundaryResult.entries` 的 `custom_message` 送出並記 `message.sent`，由 `message.delivered` 確認進入下一次請求。本批若已有 `ctf_completion_request` finish，不注入任何訊息、不 mark loaded、不送重複提醒；解題完成後觸發壓縮也不額外重注。併成一則後整則一起放不下就一起延後，所以大的分支回報（≤ 16 KiB）可能讓小提醒跟著晚到。
- **中點收斂提醒**：牆鐘或模型呼叫已用掉一半（`RunBudget.pastHalfway()`）、尚未達低預算（`runningLow()`）、低預算提醒未送過且沒有有效 `next` 筆記時，每題送一次（剩餘秒數與呼叫數、建議把獨立實驗併入單次 `probes` 並寫 `next`）。單獨送出時 `customType: budget`、`kind: reminder`；headroom 不足不消耗。只走 `turn_end`，壓縮重注不重複。
- **未輪詢 callback 提醒**：`CallbackManager.unpolledChannels` 顯示該題該會話有通道已收到入站事件（`totalEvents > 0`）而模型從未輪詢讀到事件時，每題於 `turn_end` 送一次。本地後端以同步唯讀的 `peekChannelStat` 讀即時值，不發起輪詢也不合併計數，`snapshot()` 仍只在 poll／close 合併；遠端後端不實作該介面，只沿用已合併的計數，不發起隱藏查詢。文字只含宿主計算的通道代號、協定與事件數（最多列 6 個，其餘以「等共 N 個通道」表示），並重申外部 callback 內容屬不可信資料；`meta.callbackChannels` 只含通道代號。單獨送出時 `customType: host-reminder`、`kind: reminder`；headroom 不足不消耗；只走 `turn_end`，壓縮重注不重複；已輪詢讀過事件後，即使又有新事件也不再重送。
- **壓縮合併訊息**：solver 每次壓縮完成後，`buildCompaction(contextWindow)` 依固定順序合併成一則 `custom_message`（以 steer 送出，空段省略）：原任務與授權範圍（與摘要的 `<task>` 共用資料來源，提交次數取當下值，題面最多 8 KiB）→ 有效 notes（排序同上，最新 `next` 置頂；預設 6 KiB，放得下就不裁）→ 有效 exploration 條目（最新 12 筆、6 KiB，證據在正文前）→ 固定的續做原則（`COMPACTION_CONTINUATION_RULE`）→ 宿主狀態（已發布 ref 最多 5 筆、執行中 job id 最多 8 個、結果未知或進行中的提交、最近寫入的檔案最多 10 個（最新在前，以整條路徑取捨到 512 bytes，不截半）；各段獨立上限，合計 ≤ 2 KiB；不列內容）→ 在途分支（會話 id、名稱、批次、`mode`；不含假設、焦點或分支自述）→ 分支回報索引（見[分支調查](#分支調查lead--branch)；獨立段、≤ 2 KiB，不與宿主狀態爭上限）→ 仍 pending 的 Skill route → 重複操作提醒 → budget reminder → 已載入 Skill 索引。不附已讀檔案或 job 輸出。
- **重注預算**以實際 UTF-8 位元組數計算，包含段落分隔符。上限為 `reinjectBudget(視窗) = clamp(floor(視窗×8%), 2048, 24576)` bytes。超量時先延後整份待送的 Skill 參考，再精簡材料清單與標題，之後才縮短探索紀錄、筆記、題面、分支索引（先縮每行，其他段落都讓位後才整段省略）等內容，在途分支清單最後才整段拿掉。只有整份參考送出才標記已載入。沒送出的參考與重複提醒留待有空間的回合。
- **一般與最小重注**都優先保留授權目標、callback、提交與驗證限制、續做原則。授權資訊本身過長時明示省略，避免截出不完整的目標。`session_compact` 送出前以 `sessionManager.buildSessionProjection()` 的訊息加 `estimateTokens` 估算，再加 `bytes/3` 的重注估算；超過 `視窗 - reserveTokens` 時記 `agent.hook_error`（`hook: compaction.headroom`），改送 ≤ 2 KiB 的最小重注（任務＋續做原則，有空間時先附在途分支、再附分支回報索引；`kind: reminder`、`customType: host-reminder`），且不呼叫 `commit`、不記 `memory.inject`／`exploration.inject`。任務段落與續做原則一定存在，所以每次壓縮都會送出這一則，摘要失敗退回時也一樣；壓縮若發生在模型最後一則回覆之後，會因此多一次請求。某一段讀取或組裝失敗只缺那一段（記 `retrieval.error`，`stage` 為 `compaction.<段落>`）。`memory.inject`／`exploration.inject` 只列實際寫進訊息的代號，沒有就不記。verifier 沒有這一步。
- **探索計畫與重複操作**：每題 `ExplorationLedger` 的 plan 上限 8 次；`active` 定義為未被 `supersede`（包含 `refuted`／`inconclusive`／`planned`）。`ActionTracker` 只追蹤成功的 workspace read／search／list、job run、HTTP request／batch（逐子請求）；不追蹤 write、`callback_poll`、notes、exploration、artifact／package／verify／completion／skill。重複必須同時符合正規化參數與完整結果摘要（job 用 exitCode＋stdout／stderr 完整內容雜湊，HTTP 用 status＋完整 captured body 雜湊，workspace 用該頁／搜尋結果內容雜湊）；job 指紋另含模型已寫檔案的內容雜湊集合，改寫腳本後指紋改變。HTTP 第 3 次起、job／workspace 第 2 次起才提醒，同一（動作、結果）只提醒一次，每題最多 5 次提醒，其餘只記 `exploration.duplicate`；同一回合多項合併為最多 3 項、600 字元。跨壓縮時若同動作＋結果上次在壓縮前，提醒改成「先寫 ctf_note_write 記錄結論，再決定是否重讀」。
- **已知限制**：`turn_end` 餘量檢查只看 `ctx.getContextUsage()` 的估算，不涵蓋供應商回報超限後才觸發的 overflow 壓縮（此時 pending 仍會留到壓縮合併訊息或 deferred trace，但可能多一次請求）。非同步尚未結束的 job 不記入重複追蹤（避免不完整輸出造成誤報）。原先「單筆過長時先丟失行尾證據代號」（N5）已關閉：證據改排在正文前。重注的位元組上限和 headroom 估算降低了小視窗立即再壓縮的風險，供應商實際 token 數仍可能與估算不同（N1）；32k 以下視窗的摘要請求在極端資料下仍可能超窗，供應商拒絕後退回預設摘要（N2）；對話可用空間僅剩極小值時仍會送出自訂摘要（N3）。摘要只驗 stop＋文字（不驗七欄與代號）、`previousSummary` 無上限、`next` 筆記由模型決定是否寫；`crossedCompactionDuplicates` 是下界（HTTP 第 3 次才算重複，`ctf_job_read`／`ctf_workspace_view`／`ctf_workspace_diff` 不追蹤）；真實模型效果尚未驗證。`scripts/trace.ts` 可用 `retrieval`／`exploration`／`compaction`／`cycles` 檢視注入、送達、摘要來源與每個完成週期的統計。

## 工具與提交守門

- **批次 probes（`ctf_job_run`）**：solver 與 branch 的 `ctf_job_run` 唯一入口是 required `probes` 陣列（1–16 筆 `{name, argv}`，名稱不可重複或空白；schema 拒絕缺少或超量）；verifier 只接受單一 `argv`。probes 在同一個 job id、同一組 stdout／stderr 串流內執行，共用 binding、deadline 與 `timeout_ms`；`maxToolJobs` 仍只計 1 個 job。多於一個 probe 時 host 一律以最多 `PROBE_PARALLEL_LIMIT = 4` 路並行（沒有開關；傳 `parallel` 會被 schema 拒絕且不扣 job），所以 probe 之間不保證任何先後：有順序或共用寫檔依賴的步驟要放進同一個 probe 腳本（如 `["sh","-c","step1 && step2"]`）或拆成先後多次呼叫。每個 probe 各自捕獲 stdout／stderr 與獨立 timeout；`timeout_ms` 是每個 probe 的上限，某 probe 逾時只中止該 probe 並繼續其他 probe，deadline／取消才中止所有在途 probe 並停止排隊。單一 probe job 的 stdout／stderr 就是原始輸出（不寫分隔標記）；多 probe 時依輸入順序輸出並在各 probe 後寫 `\n=== probe <name> exit=<code> ===\n`，摘要另含 `stdoutOffset`／`stderrOffset` 供 `ctf_artifact_publish` 的 `start`／`end` 或（串流未截斷時）`ctf_job_read` cursor 精確選取，非空串流另附 `stdoutExcerpt`／`stderrExcerpt`（`encoding`、`data` 最多 512 bytes、`previewOmitted`）。回傳的 `probes` 陣列只有已開始執行的 probe（`name`、`exitCode`、`timedOut`、`stdoutBytes`、`stderrBytes`、`stdoutSha256`、`stderrSha256`、`stdoutOffset`／`stderrOffset`，啟動失敗另有 `failedToStart`）；job 最終狀態依序為 cancelled、timed_out（任一 probe 逾時）、failed_to_start（任一啟動失敗）、exited；job 層 `exitCode`／`signal` 成對取自輸入順序最後一個實際啟動的 probe（可為 `null`），與完成先後無關。每個 probe 不論自然結束、逾時或中止都回收行程群組（群組清不掉記 `reapIncomplete`），自然結束不會因殘留子行程等到逾時。任一 probe 捕獲超過 1 MiB 或管線未讀到 EOF（脫離行程組的子行程仍持有），job 串流就不標 `complete`。`audit.actions` 每個 probe 一筆（label 帶 probe 名），重複操作追蹤以各 probe 的 argv 與摘要為準。容器模式下每個 probe 使用唯一 pid key `${jobId}-p${index}`，結束時刪除其 pid 檔；缺指令（exit 127 且有 `.missing` 標記）記 `failedToStart`。
- **同回合平行呼叫**：非 sequential 工具（`ctf_job_run`、`ctf_http_*`、`ctf_workspace_*` 等）沿用 Pi 的 `executionMode: parallel`；`ctf_verify_candidate`、`ctf_completion_request`、`ctf_solver_branch_run`、`ctf_solver_branch_cancel`、`ctf_branch_report` 是 sequential（同批有任一個時整批依序執行）。job 併發受 `SESSION_JOB_LIMIT = 2`、`CHALLENGE_JOB_LIMIT = 8`、分支合計 `BRANCH_JOB_LIMIT = 6` 與 `maxToolJobs` 限制。`maxToolJobs` 只在參數、workdir、容器與容量檢查全部通過、即將啟動時扣（`JobManager.run` 的 `beforeStart`）；拒單不扣，額度已滿時在啟動容器前就拒絕。每次通過准入的 solver／branch `ctf_job_run` 記 `job.probes`，落定時記 `job.probes.settled`；`solve.ts` 開場記 `host.answer_format`（`armed`、`prefix`）。
- **提交前格式預檢**：`prepareRun` 從 `statement.md` 抽第一個關鍵詞（格式／format／flag／答案）附近、形如 `prefix{...}` 的樣式存為 `PreparedChallenge.answerFormat`（抽不到為 null，不猜測）。`ctf_completion_request` 在送裁判前以已釘選候選 bytes 比對；不符回傳 `{ refused: 'answer_format', expected, actualPrefix }`，不呼叫裁判、不佔提交次數、不寫 completion-results、不觸發 wrong_answer；host 不改寫候選。
- **驗證時間保護**：`RunBudget.verifyReserveSeconds() = min(max(60, ceil(牆鐘×5%)), max(1, floor(牆鐘×25%)))`（30 分鐘＝90 秒、5 分鐘＝60 秒、短批次封頂到 25%）。`ctf_verify_candidate` 先檢查 run 已停止，再在剩餘時間低於門檻時回傳 `{ refused: 'insufficient_time', leftSeconds, requiredSeconds, hint }`，不啟動 verifier 會話。

## 分支調查（lead + branch）

profile 的 `solverMaxBranches > 0` 時，宿主開分支會話在背景與 lead 同時跑。lead 另有 `ctf_solver_branch_run`（1 到上限個具名分支，各帶假設、焦點、停止條件與參考 ref，可選 `mode`、`timeout_ms`；只做准入與派發，立即回 `{ batch, started, branches: [{ session, name }] }`，不等分支完成）與 `ctf_solver_branch_cancel`。分支沒有這兩個工具，不能再派分支。名額與回報佇列屬於本 run。

- **名額**：在途分支會話數（自動與手動合計）加上本次要求數不得超過 `solverMaxBranches`，否則回 `branch_slots`（附 `active`、`requested`、`available`）；分支結束即空出名額。
- **兩段式調度**：開場由宿主派 Wave 1（快速偵察），之後由 lead 派 Wave 2（`mode` 省略為 `deep`）。屬哪一波由派發來源決定，模型不能指定。
- **時間**：`leadConvergeMs = clamp(verifyReserve×25%, 10, 20 秒)`，回報截止 `reportBy = deadline - verifyReserve - leadConvergeMs`，早於 run deadline。距 `reportBy` 不足 10 秒回 `insufficient_time`。批次截止是 `min(現在 + 時間盒, reportBy)`；時間盒取 `timeout_ms`（5–600 秒），省略時 `fast` 150 秒、`deep` 480 秒，Wave 1 用 `solverBranchAutoTimeoutMs`（預設 90 秒）。
- **Wave 1（開場自動批次）**（`solverBranchAutoStart`，預設 `true`）：開 lead 會話前在背景派出，代號 `auto-branch-<題目>-<批次>`。固定 `mode: fast`（思考關閉）與唯讀 HTTP，只做盤點與觀察。角度依序為材料盤點（有材料）、目標觀察（有 HTTP(S) 目標；分支沒有 TCP 工具）、靜態入口盤點（有 `statement.md` 以外的附件）。派發數是 `solverBranchAutoMaxCount`（預設 2）、可用角度數、`solverMaxBranches - 保留名額` 三者的最小值，`solverMaxBranches ≥ 2` 時保留 1 個給 lead。沒有可用角度、時間不足或 run 已停止就不開會話。批次序號與手動批次共用。lead 的開場任務訊息列出每支的名稱、會話 id 與焦點（單行、≤ 600 bytes；超量先省焦點、再省名稱，會話 id 不截斷；id 超過取消工具接受的 128 字元時改列批次號）；callback 可用時另提醒用 `ctf_callback_poll` 收取事件。
- **分支思考分層**：`deep` 取 `agents.branchDeep` → `branch` → `solver` → `model`，層級是引用的 `#` 層級（省略即 `off`）；`fast` 取 `agents.branchFast` → `branch` → `solver` → `model`，宿主固定 `off`。啟用分支時兩者實際取到的模型都必須支援 `off`，否則在準備階段就拒絕啟動。思考層級非 `off` 的分支到 `softDeadline` 切到 `off`：Pi 的 `setThinkingLevel` 只影響下一次請求、不改在途請求，所以此時若有回合在途且尚未回報，宿主用 `agent.abort()` 中止目前這一回合（不關分支預算、不動分支的取消訊號），再以 `off` 請它回報；中止的若正是回報補問，再補一次。
- **回報送達**：分支一結束，結果就排入該題的佇列（`branch.batch` 則在整批結束後寫）。lead 有工具結果的 `turn_end` 把佇列裡的回報併入通知；lead 停下而佇列仍有回報時，以接續訊息送出（不計 `maxContinuations`，並重置停滯判定）。每則最多 8 個分支、含說明最多 16 KiB，按分支均分，逐欄位、逐條目裁剪後才序列化；每分支保留 `name`、`session`、`status`、`reportSource` 與用量，並標明分支自述是資料、不是授權來源。引用分兩欄：`reportedRefs` 是宿主核實過的明示引用（頂層與 findings 的聯集，頂層優先，完整 ref 字串，最多 16 筆；有結構化回報但沒有有效引用時為 `[]`，沒有結構化回報時省略），`publishedRefs`（`{ref,size}`）是本分支親自發布的產物，先選明示引用過的、再補最近的，依登記順序。任何裁剪都標 `truncated`，`reportedRefs`／`publishedRefs`／`unverifiedRefs` 有省略時另記 `reportedTotal`／`publishedTotal`／`unverifiedTotal`。超量時先縮摘要等文字、再讓出一般發布，最後才從明示引用尾端移除，不切 JSON 或 ref。每份只送一次；`turn_end` 放不下就留在佇列。
- **lead 停下時的判定順序**：已解出或已記候選、run 停止、模型錯誤、提交結果不明就直接結束（即使有未送的回報）；否則先送佇列裡的回報；否則還能續行就送接續請求；否則分支仍在跑時等任一分支結束或 run 停止後再判定；都沒有才記 `agent_stopped`／`continuations_exhausted`。
- **壓縮後保留**：lead 壓縮後重注在途分支清單（會話、名稱、批次、`mode`；是精準取消的依據）與分支回報索引（最新在前：會話、名稱、狀態、ref、摘要；≤ 2 KiB），摘要輸入的宿主快照也列出分支回報。兩處的 ref 都先選明示引用，其餘由本分支最近的發布補滿（去重；快照每行最多 4 個，重注依 3／2／1 個逐級縮減），有省略時以完整聯集數寫「共 N 個」；索引不含未核實代號。分支會話壓縮後重注派單摘要（授權目標、名稱、HTTP 模式、剩餘時間、假設、焦點、停止條件；≤ 4 KiB，超量先裁焦點、再裁假設）。
- **停止與收尾**：lead 結束（任何原因）時取消在途分支，等分支收尾流程（含最多 5 秒即時回收等待）與 `branch.batch` 寫完才寫 `challenge.end`；回收仍 pending 的容器由 run 結尾 `removeAll()` 再清。lead 會話開不起來時取消背景分支、等收尾後向外拋錯，不保證寫出 `challenge.end`。run 停止同步取消。被取消的分支狀態是 `cancelled`，批次時限到是 `timed_out`。背景分支拋出的 run 級錯誤（例如紀錄寫入失敗）在清理後才往外拋。
- **取消**：`ctf_solver_branch_cancel` 的 `sessions`、`batch`、`all: true` 三者恰好給一個，只作用於本題派發過的分支。有任何目標不是本題分支就整筆回 `{ refused: 'unknown_branch', unknown }`，不中止任何分支；選中的已結束分支列在 `already_finished`。工具中止在途目標後最多等 10 秒，逾時的列在 `cancelling`，之後照常送回報。每個分支有自己的取消控制器，取消一個不影響兄弟分支，名額在分支結束時空出。結束原因在回收前定案：`cancelReason` 是 `lead_cancel`、`lead_finished`（lead 收尾）或 `run_stopped`，批次時限到是 `timed_out`（`cancelReason` 為 `null`）。已登記的回報優先，取消不覆寫它的 `status`。
- **隔離**：session `<題目>-branch-<批次>-<序號>`、私有 `work/`、獨立 cookie 與 HTTP 擷取快取、沒有 callback 目錄；看得到授權目標、材料與 `published/`，看不到 lead 的對話、筆記、探索帳本與 `work/`。派單訊息不含提交資訊。模型依 `mode` 選取（見上「分支思考分層」）；提示是 `product/agents/branch.md`（只在啟用時載入）。
- **工具**：workspace、`ctf_job_run`（不提供背景 job）／`read`／`cancel`、HTTP（有目標時）、`ctf_artifact_publish`／`read`、`skill`、`ctf_branch_report`。沒有打包、驗證、提交、派分支、取消分支、筆記、探索、callback、經驗檢索。
- **HTTP 權限**：每個分支的有效模式由宿主依波次與 `http_mode` 計算。`readonly` 只放行 `GET`／`HEAD`／`OPTIONS` 且無請求主體，工具 schema 與 HTTP adapter 兩層都擋；`shared` 放行全部方法與主體。分支永遠沒有分段寫入。

  | `solverBranchHttpMode` | Wave 1 | Wave 2 省略 `http_mode` | Wave 2 帶 `shared` |
  |---|---|---|---|
  | `readonly`（預設） | `readonly` | `readonly` | 工具 schema 沒有此欄，整個呼叫被拒 |
  | `shared` | `readonly` | `readonly` | `shared` |

- **預算**：分支只有時間上限，沒有自己的呼叫、token、job 或 hop 配額。`BranchBudget` 只管時間與回報後的封閉，准入全部委派給 `RunBudget` 記帳並累計本分支用量。模型呼叫或 token 共用上限用盡會以 `budget_exceeded` 停止整個 run；job 用盡只拒單、hop 用盡只拒 HTTP，均不停止 run。token 上限是軟上限：准入只預留輸出上限，input（不含快取讀寫）在結算時才計入，超限後拒絕後續准入；超額上界是當時在途請求的未快取 input 總和，供應商沒回報用量時 `tokens` 只是下界，實際超額可能更高。
- **保留位**：分支在途 job 合計最多 6（每題 8），超過回 `branch job limit` 且不扣用量；其餘 2 個由 lead 與 verifier 共用。分支占滿 6 個時，lead 沒有在途 job 則 verifier 可開 2 個，lead 占 1 個則 verifier 只剩 1 個，lead 占 2 個則 verifier 回 `challenge job limit`。分支在途目標 HTTP 請求最多 6（每題 8），超過回 `branch http limit`，其餘留給 lead。
- **job 時限**：probes job 除了每個 probe 自己的 `timeout_ms`，整個 job 另受操作截止（lead 為 run 截止，分支為 `softDeadline`）限制。job 截止先觸發時以 `timed_out` 收尾，全域停止／取消先觸發時維持 `cancelled`；先確定的終態不覆寫。lead 用 `wait_ms` 先拿到 running 回傳後也一樣。同步呼叫另受工具本身的 604 秒上限與 agent 計時器約束，先到者亦以 `timed_out` 收尾。
- **收尾**：`softDeadline = 批次截止 − min(clamp(批次時長×20%, 5, 20 秒), 批次時長÷2)`。分支的 job 時限夾到 `softDeadline`，之後不開新 job，模型呼叫與回報照常；過了 `softDeadline` 後在下一批工具結果後提醒回報一次（附剩餘秒數）。正常停下卻沒回報時再請它回報一次。思考層級非 `off` 的分支在 `softDeadline` 另切到 `off`（見「分支思考分層」）；此後的提醒附註思考已關閉。
- **回報**：`ctf_branch_report` 只能登記一次。`evidence_refs` 只認本 run 本題已發布的 artifact ref（打包版本、job／resource 代號、虛構值都列入 `unverifiedRefs`）；ref 存在不代表支持該主張。登記後分支不再准入模型與工具呼叫：同批排在回報之前的呼叫（例如 publish）照常完成，排在之後的回 `denied: branch_closed`。`publishedRefs` 在會話結束後收集本分支發布的全部產物。完整的 `reportedRefs`（含路徑、大小、sha256、來源類別）與 `publishedRefs` 記在 `handoff.return` 的 `returned`；lead 收件只帶上面「回報送達」的有界投影。
- **結果**：每分支一筆。有回報時 `status` 是回報值；否則依序為 `cancelled`、`timed_out`、`failed`、`no_report`，附最後一段非空模型文字（`lastText` ≤ 2,000 bytes，`reportSource: last_text`／`none`、`unstructured`）。每筆另帶宿主決定的 `mode`、`thinking`、`thinkingFinal`、`httpMode`、`cancelReason`、`cleanupState`。
- **回收**：每個分支結束就停 job、移除容器並釋放它的 job 記錄。即時回收最多等 5 秒，`cleanupState` 記 `not_started`（沒開過會話）、`confirmed`、`pending`（超過 5 秒，背景續清）或 `failed`（回收拋錯）；後兩者另記 `branch.cleanup_error`，容器由 run 結尾的 `removeAll` 再清一次。Docker 指令本身沒有單次逾時；逾時的回收仍在背景進行，容器確認移除前不釋放未回收的 job 記錄，這些記錄繼續占名額。每次驗證都開新的 verifier 會話，它的容器閒置到 run 結尾才移除，閒置容器數隨驗證次數增加。
- **全域在途上限**：設定 `maxConcurrentModelRequests`，或啟用分支而省略時（`min(16, solverMaxBranches + 2)`），所有會話的模型請求 FIFO 排隊；排隊不計入請求逾時與 `latencyMs`（排隊中被中止也一樣，`queueWaitMs` 照記），中止就退隊。名額由本 run 的所有會話共用；批次中每個 run 只用自己的份額，不跨 run 排隊。

**已知限制**：`--allow-host-jobs` 的 job 直接在宿主執行，沒有網路與檔案隔離，分支的 `readonly` HTTP 與私有 `work/` 只有容器模式（`--tool-image`）能保證。`readonly` 只限制 HTTP 方法，GET 仍可能有副作用。分支只有時間上限，跑得久時持續消耗共用預算；多個在途請求的輸出預留相加，token 上限小時可能提早以 `budget_exceeded` 停止。通用角度可能與 lead 的調查重複。分支占滿時，lead 的在途 job 會直接減少 verifier 可用的名額。多分支並行時容器數量與宿主記憶體用量隨分支數增加，閒置的 verifier 容器與尚未完成的回收還會再疊加。HTTP 擷取（每次回應最多 4 MiB）整題保留在宿主記憶體，`maxHttpHops` 調得很大前要先估算。背景分支目前只有一次十分鐘的真實模型曝光紀錄（背景首批、分支峰值四路、含 lead 五路、雙 probe 並行、舊分支子限移除）；模型主動補派、五分鐘條件下的驗收、解題效果與可信結果耗時是否改善都尚未證明。兩段式調度、思考分層、取消工具與 HTTP 分層只有無模型的離線測試：真實端點對中途關閉思考的反應、模型是否用得上取消工具，以及解題效果與耗時都尚未驗證。

讀紀錄時注意：

- 「已注入」只表示內容出現在請求裡，不表示模型理解或採用。`scripts/trace.ts memory` 只有在後續輸出逐字提到筆記代號時，才列為明確引用。
- `scripts/trace.ts handoff` 對所有分支交接（自動與手動）用同一規則找父端收件：父會話第一則 `branches` 列出該分支且已送達的訊息，訊息、送達紀錄與請求都要屬於同一父會話與題目；沒送出或沒送達是 `null`。手動分支要有同一工具呼叫代號、父會話與題目的 `tool.start` 與 `tool.end`；自動分支要有相符且 `status: started` 的 `branch.auto`。驗證交接缺工具紀錄仍報錯。舊版同步格式的紀錄沒有 `branches`，父端收件讀成 `null`。
- 中途結束而截斷的紀錄，只要有一個手動分支缺 `tool.end`，整個 `handoff` 檢視就拋錯；其他檢視不受影響。
- 供應商未公開的思考不會出現，也不推測。用量沒回報時是 `unavailable`。
- 秘密在寫入前換成 `[redacted:…]`，事件的 `redactions` 是處數；這時保存的內容不是逐字原文。
- 紀錄寫入失敗會停止 run。

## 修改時要守住的邊界

- 模型請求只能從 `model-stream.ts` 出去。
- 工具以閉包綁定會話與題目；模型提供的參數不能決定身分、路徑根目錄或授權範圍。
- 角色拿不到的工具不建立，不靠提示禁止。
- `solved` 只來自裁判回執；送出後結果不明記為 `unknown`，不重送。
