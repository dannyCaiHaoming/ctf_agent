# 執行與紀錄

## 控制流

1. `launch.ts` 讀 profile，`prepare.ts` 固定材料、檢查部署護欄與可達性、載入提示、預取依賴。任何一項不符就拒絕啟動，原因寫入 `evidence/run-prep-rejection.json`。
2. 開始計時，寫 `run.start`。各題並行，每題由 `solve.ts` 開一個求解會話。
3. `agent.ts` 建立 Pi 會話。工具迴圈、暫時性錯誤的重試與上下文壓縮都用 Pi 內建的；宿主只提供工具並訂閱事件。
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
| `memory.write`、`memory.read`、`memory.inject` | 筆記與經驗 |
| `retrieval.search`、`retrieval.read`、`retrieval.inject` | 經驗關鍵詞搜尋與 Skill 讀取；沒有向量檢索 |
| `compaction.start`、`compaction.end` | 被摘要與保留的訊息、摘要 |
| `handoff.dispatch`、`handoff.return` | 派出的任務、子會話的最終文字、父會話收到的結果 |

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
