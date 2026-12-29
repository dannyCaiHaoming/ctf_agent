# 執行與紀錄

## 控制流

1. `launch.ts` 讀 profile，`prepare.ts` 固定材料、檢查部署護欄與可達性、載入提示、預取依賴。任何一項不符就拒絕啟動，原因寫入 `evidence/run-prep-rejection.json`。
2. 開始計時，寫 `run.start`。各題並行，每題由 `solve.ts` 開一個求解會話。
3. `agent.ts` 建立 Pi 會話。工具迴圈、暫時性錯誤的重試與上下文壓縮都用 Pi 內建的；宿主只提供工具並訂閱事件。壓縮只有一處接手：solver 的摘要內容由 hook 提供（見[上下文壓縮](#上下文壓縮)）。
4. 每次模型請求都經過 `model-stream.ts`：預算准入 → 記錄實際送出的主體 → 送出並計時 → 記錄輸出與用量。
5. 求解者以 `ctf_package_publish` 固定候選。`ctf_verify_candidate` 會開一個獨立會話，它只看得到候選包，看不到求解者的推理；`ctf_completion_request` 把原始 bytes 交給裁判。
6. 會話停下但題目未結束時，由 `maxContinuations` 限制續行次數（預設 2 次）。解出、預算用完、逾時、使用者停止或模型錯誤都會結束。
7. 收尾：停止 job、容器與 callback，寫出結果。清理失敗時狀態為 `failed`。

run 狀態只有 `completed`、`deadline_exceeded`、`budget_exceeded`、`cancelled`、`failed`；題目結果只有 `solved`、`candidate_only`、`unknown`、`unsolved`。`completed` 只表示流程正常結束。

步驟 2 之後到 `run()` 返回前，`progress.ts` 每 5 分鐘 best-effort 向 stderr 寫一行 `[progress]`：runId、已用／剩餘時間、模型呼叫、tokens、job 與每題的粗略狀態（`running`、題目結果或 `error`）。stdout 仍只輸出最終結果 JSON，進展行不進紀錄與狀態檔。`prepare` 階段與不滿 5 分鐘的 run 沒有進展行；預設 profile 的 `wallClockMs` 是 300000，最多在截止瞬間寫一行。stderr 為管道且讀端停滯時，在途寫入可能延後行程退出，但不阻塞 `run()` 返回、不影響結果；終端機輸出被暫停（如 Ctrl-S）時，寫入會同步阻塞整個行程（含 deadline 與逾時），直到恢復輸出。

## run 目錄

| 路徑 | 內容 |
|---|---|
| `trace.jsonl` | 依序的事件，一行一個 |
| `blobs.jsonl` | 以雜湊去重的內容；事件中的 `{"$blob": "…"}` 指向這裡 |
| `state/run.json` | 狀態、停止原因、用量、每題結果 |
| `state/jobs/` | 每個 job 的 stdout／stderr 原始 bytes（各最多 1 MiB） |
| `evidence/` | 材料雜湊、提交紀錄、驗證紀錄、工具映像、callback |
| `workspace/<題目>/` | `materials/`、`work/`、`published/`、`callbacks/` |
| `workspace/<題目>/work/<solver 會話>/.ctf-context.json` | solver 的[回查索引](#回查索引)快取；verifier 沒有 |

## 事件

| 事件 | 內容 |
|---|---|
| `run.start`、`run.stop`、`challenge.end`、`run.end` | 設定、版本、停止原因、結果與用量 |
| `session.start`、`session.end` | 角色、模型、system prompt、工具定義 |
| `message.sent`、`message.delivered`、`message.undelivered` | 宿主送進會話的訊息，以及它第一次出現在哪次請求 |
| `model.request` | 序號、完整請求主體、與上一次相比新增及移除的訊息、是否重試 |
| `model.response` | 公開文字、供應商公開的推理內容、工具呼叫、結束原因、用量、延遲、錯誤、逾時、取消 |
| `tool.start`、`tool.end` | 觸發的請求、參數；原始結果 `raw`、處理後結果 `result`、離開碼、逾時、是否截斷 |
| `tool.delivered`、`tool.undelivered` | 結果出現在哪次請求的第幾則訊息；後者表示模型沒收到 |
| `memory.write`、`memory.read`、`memory.inject` | 筆記與經驗；`memory.inject` 只在有有效 notes 時記，`items` 是 note id 陣列 |
| `retrieval.search`、`retrieval.read`、`retrieval.inject` | 經驗關鍵詞搜尋、模型用 `skill` 讀取與宿主自動注入（`trigger: tool_fingerprint`、`source: skill`）：`item`、`ruleId`、`score`、`matchedTags`、`sourceToolCalls`、`bytes`、`message`；名額汰換時另有 `replaced`（被汰換的 reference）。不記原始匹配片段。沒有向量檢索 |
| `retrieval.defer` | 指紋匹配未注入：名額已滿且不能汰換（`reason: challenge_limit`），或會話結束仍有 pending（`session_end`）；含 `item` 等摘要 |
| `retrieval.error` | 宿主輔助步驟失敗並降級，不中止 run。`stage`：`statement`、`route`、`read`（reference 讀取）、`duplicate`、`scan`、`context_index.flush`（只記第一次）、`compaction.<段落>`（`task`、`notes`、`index`、`files`、`publications`、`skills`、`route`、`duplicate`、`budget`）；單一規則匹配失敗沒有 `stage`，只有 `ruleId` |
| `exploration.duplicate` | 重複操作偵測：遞增 `id`／`actionId`、安全 `label`、`ref`、`occurrence`、`threshold`、`reminded`、`compaction`；不含內部參數 key、查詢字串、header 值、body 或 argv 其餘參數 |
| `compaction.start`、`compaction.end` | 被摘要與保留的訊息、摘要；`compaction.end` 另有 `status`、`source`（`custom`／`fallback`／`default`），退回時有 `fallbackReason`，取消時有 `cancelReason`（舊紀錄沒有這三欄） |
| `handoff.dispatch`、`handoff.return` | 派出的任務、子會話的最終文字、父會話收到的結果 |

舊 run 另有 `exploration.plan`、`exploration.result`、`exploration.inject`（已退休的探索計畫工具）；`scripts/trace.ts exploration` 仍可讀取，新 run 不再產生。

## 工具排程

同一回應的多個工具呼叫預設並行。`ctf_workspace_write`、`ctf_job_run`、`ctf_job_cancel`、`ctf_http_request`、`ctf_http_batch`、`ctf_callback_create`、`ctf_callback_close`、`ctf_artifact_publish`、`ctf_package_publish`、`ctf_verify_candidate`、`ctf_completion_request`、`ctf_verification_report` 標為 sequential：整批只要含一個，就全部依宣告順序執行（Pi 語意）。因此同批的多個 job 或單發 HTTP 請求會依序執行，混在其中的 `ctf_callback_poll` 等待也會擋住排在後面的呼叫；需要並行送出 HTTP 時用 `ctf_http_batch`。

## 上下文壓縮

壓縮時機與切點由 Pi 決定；數值與摘要內容在 `compaction.ts`，退回與取消在 `agent.ts`。

- **保留量**（solver 與 verifier 相同）：估計用量超過 `contextWindow - reserveTokens` 時壓縮。`reserveTokens = min(32000, max(ceil(視窗×15%), min(ceil(視窗×25%), 12288)))`，`keepRecentTokens = min(15000, floor(視窗×25%), 視窗-reserveTokens-1)`。

  | 視窗 | reserve | keep |
  |---|---|---|
  | 16000 | 4000 | 4000 |
  | 32000 | 8000 | 8000 |
  | 64000 | 12288 | 15000 |
  | 128000 | 19200 | 15000 |

- **摘要來源**：solver 在 `session_before_compact` 以單次請求（`kind: compaction`、思考關閉、無工具）產生固定欄名的 CTF 摘要，Pi 收下後不再自行摘要。verifier 一律用 Pi 預設摘要，不帶 CTF 模板與宿主快照。
- **摘要輸入**：`<task>`（授權目標、材料、callback、提交與驗證限制、題面原文；不含預算行）、`<host-state>`（有效筆記、讀過的檔案、寫過的檔案、job、HTTP 回應、最近 5 個已發布 artifact、已載入與未注入的 Skill 參考；上限 6 KiB，超過時各類由新到舊輪流保留並寫明省略筆數；job 的 state／exit 是最後觀察值；筆記的代號、類別、證據排在正文前，證據最多占單行上限的三分之一）、有才帶的 `<previous-summary>`，以及 `<conversation>`（較早對話與本輪前段；工具結果前標 `[tool=<名稱> id=<呼叫 ID>]`，錯誤另加 `error`，正文由 Pi 截到 2000 字元，宿主注入的訊息也截到 2000 字元）。題面超過 8 KiB 只附開頭與回查路徑，沒有題面檔就省略。
- **輸入上限**：摘要輸出上限 `min(模型 maxTokens, 16384)`；輸入上限（bytes）為 `floor((視窗-輸出預留)×85%)×2`，輸出預留 `min(輸出上限, max(1024, 視窗×25%))`。只有對話部分會裁（保留前 20%、後 80%）；其餘部分本身就放不下時退回預設摘要。
- **退回**：回應 `error`／`length`／`tool_call`／`incomplete`／`empty`、呼叫拋錯（`exception`）、沒有可摘要內容（`empty_input`）或放不下（`input_budget`）時改用 Pi 預設摘要（`source: fallback`）；請求失敗另記 `agent.hook_error`（`hook: compaction.custom`）。同一 solver 會話的自訂請求連續失敗 2 次（成功即歸零，`empty_input`／`input_budget` 不計）後，之後直接用預設摘要（`source: default`）。
- **取消**：共用預算拒絕、紀錄寫入失敗、使用者停止或逾時時取消壓縮（`cancelReason`），不退回、不再送請求。
- **請求數**：自訂請求失敗而退回時，那次壓縮比只用預設摘要多一次請求（`empty_input`／`input_budget` 不送自訂請求）；預設摘要本身是 1 次，切在一輪中間且有較早歷史時 2 次，並各自套用 provider 重試。自訂請求不重試。全部照共用預算計。

## 宿主注入與重複偵測

- **Skill 指紋路由**：只有 solver 接上 `SkillRouter`，verifier 不建立 router、不自動注入。宿主只掃描 solver 工具結果的欄位白名單（`ctf_workspace_read.value.text`、`ctf_workspace_search.matches[].snippet`、`ctf_workspace_list.entries[].name`、`ctf_job_run` 的摘要與 tail、`ctf_job_read` 解碼內容、`ctf_http_request`／`ctf_http_batch` 的去敏 headers 與 `preview`），每筆／頁最多 32,768 字元；不掃 `callback_poll`、參數回聲、失敗結果、模型自己用 `ctf_workspace_write` 寫過的檔案或回查索引檔。規則只從產品 Skill 路由表的通用技術類別推出，英文數字符號使用詞界比對，必要 tag 必須在同一次觀察內共現，不跨工具、檔案或回合累積；`prepare` 會驗證所有規則目標存在且單檔不超過 20,480 bytes（fail-fast）。
- **注入名額與 pending**：每回合最多注入 1 份 reference，每題同時佔用最多 3 個名額。名額滿後，priority 嚴格高於名額內最低者的匹配可汰換它（每題最多 2 次，同為最低時汰換最早注入者）；同 priority 不汰換。與 `skill` 工具共用 `ChallengeState.loadedSkills`（key 為 `${skill}/${file}`）：模型讀過或曾注入的 reference（含被汰換的）不再自動注入，讀 `SKILL.md` 不等於讀過所有 reference；模型仍可手動用 `skill` 重讀，手動讀取不佔名額。合格但未注入的匹配留 pending，下一個有工具結果且 context 有餘量的回合再試；不能汰換時記 `retrieval.defer`。壓縮後不重注 reference 全文，只在回查索引列出已載入的 key，以及最多 5 個曾暫緩、仍未載入的候選。
- **回合結束合併出口**：`turn_end` 先讀 `ctx.getContextUsage()`；token 未知或合併訊息（budget reminder、pending Skill route、重複操作提醒）放不進 `contextWindow - reserveTokens` 時不回傳 entries，所有 pending 保留且不 mark loaded／reminded。有餘量時才以 Pi `BoundaryResult.entries` 的 `custom_message` 送出並記 `message.sent`，由 `message.delivered` 確認進入下一次請求。本批若已有 `ctf_completion_request` finish，不注入任何訊息、不 mark loaded、不送重複提醒；解題完成後觸發壓縮也不額外重注。
- **壓縮合併訊息**：solver 每次壓縮完成後，`buildCompaction` 把仍 pending 的 Skill route（放最前）、原任務與授權範圍（與摘要的 `<task>` 同一內容，提交次數取當下值）、有效 notes、回查索引投影（`<host-state>` 中筆記以外的分區，上限 6 KiB，有索引記錄時附完整索引路徑 `work/.ctf-context.json`）、重複操作提醒與 budget reminder 合併成一則 `custom_message`（以 steer 送出）。任務段落一定存在，所以每次壓縮都會送出這一則，摘要失敗退回時也一樣；壓縮若發生在模型最後一則回覆之後，會因此多一次請求。某一段讀取或組裝失敗只缺那一段（記 `retrieval.error`，`stage` 為 `compaction.<段落>`）。有 notes 才以 `memory` 訊息送出並記 `memory.inject`，否則是 `host-reminder`。verifier 沒有這一步。
- **重複操作**：`ActionTracker` 依同批呼叫的原始順序逐筆處理，只追蹤成功的 workspace read／search／list、job run、HTTP request／batch（逐子請求）；不追蹤 write、`callback_poll`、notes、artifact／package／verify／completion／skill。重複必須同時符合正規化參數與完整結果摘要（job 用 exitCode＋stdout／stderr 完整內容雜湊，HTTP 用 status＋完整 captured body 雜湊，workspace 用該頁／搜尋結果內容雜湊）；job 指紋另含模型在它之前已寫檔案的內容雜湊集合，改寫腳本後指紋改變。HTTP 第 3 次起、job／workspace 第 2 次起才提醒，同一（動作、結果）只提醒一次，每題最多 5 次提醒，其餘只記 `exploration.duplicate`；同一回合多項合併為最多 3 項、600 字元。跨壓縮時若同動作＋結果上次在壓縮前，提醒改成「先寫 ctf_note_write 記錄結論，再決定是否重讀」。
- **已知限制**：`turn_end` 餘量檢查只看 `ctx.getContextUsage()` 的估算，不涵蓋供應商回報超限後才觸發的 overflow 壓縮（此時 pending 仍會留到壓縮合併訊息或 deferred trace，但可能多一次請求）。非同步尚未結束的 job 不記入重複追蹤（避免不完整輸出造成誤報）。壓縮方案 A 的已知邊界：極小視窗（如 16k）加長題面且壓縮發生在模型最終回覆之後時，每次重注任務可能再次觸發壓縮（N1），回查索引投影每次最多再多注入 6 KiB，可能加重此情況；32k 以下視窗的摘要請求在極端資料下可能超窗，供應商拒絕後退回預設摘要（N2）；對話可用空間僅剩極小值時仍會送出自訂摘要（N3）。容器與宿主同 uid，job 的 `grep` 等輸出仍可能帶回索引內容並進入 Skill 掃描而誤注入（受每題名額與汰換次數限制）。索引檔更新也會改變列出 `work/` 或遞迴搜尋 `work/` 的輸出，可能讓這類 job／搜尋的結果指紋改變而少一次重複提醒。`scripts/trace.ts` 可用 `retrieval`／`exploration`／`compaction` 檢視注入、送達與摘要來源。

## 回查索引

壓縮後 solver 依索引裡的精確 handle 找回資料，不必靠摘要轉述。只有 solver 建立 `RunContextIndex`。

- **內容**：讀過的檔案（`path`、`size`、`nextCursor`，最多 100 筆）、job（`job`、`label`、`state`、`exitCode`，最多 200 筆；`state` 是最後一次 run／read／cancel 的觀察值）、HTTP 回應（`resource`、`label`、`status`、`bodyPath`，最多 100 筆）。整份 JSON 上限 64 KiB，超限跨類淘汰最舊記錄，`omitted` 記省略數。
- **去敏**：job 的 `label` 只取程式名，HTTP 的 `label` 只取方法加 origin 與 path（不含 query string、header 值、body、其餘 argv），先去敏再截到 200 字元；`path`、`bodyPath` 只去敏不截斷。
- **落盤**：宿主是唯一寫入者，記憶體內容是權威。整批工具結束後以暫存檔加 rename 覆寫 solver 的 `work/.ctf-context.json`（權限 `0600`），模型改寫它不影響宿主投影。寫入失敗只記一次 `retrieval.error`（`stage: context_index.flush`），run 照常進行。
- **讀取與隔離**：模型可用 `ctf_workspace_read` 直接讀 `work/.ctf-context.json`。列出 `work/` 與遞迴搜尋略過它（子目錄同名檔不受影響）；讀它不觸發 Skill 路由，也不記進索引。

讀紀錄時注意：

- 「已注入」只表示內容出現在請求裡，不表示模型理解或採用。`scripts/trace.ts memory` 只有在後續輸出逐字提到筆記代號時，才列為明確引用。
- 供應商未公開的思考不會出現，也不推測。用量沒回報時是 `unavailable`。
- 秘密在寫入前換成 `[redacted:…]`，事件的 `redactions` 是處數；這時保存的內容不是逐字原文。
- 紀錄寫入失敗會停止 run。

## 修改時要守住的邊界

- 模型請求只能從 `model-stream.ts` 出去。
- 工具以閉包綁定會話與題目；模型提供的參數不能決定身分、路徑根目錄或授權範圍。
- 角色拿不到的工具不建立，不靠提示禁止。
- `solved` 只來自裁判回執；送出後結果不明記為 `unknown`，不重送。
