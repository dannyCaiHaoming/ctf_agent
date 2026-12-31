# 2026-12-31 Fileury 缺口補齊 10 分鐘 Run 分析

**狀態：** 現行（2026-12-31）。本檔為離線結構化分析，僅記錄可追溯之事件、版本記帳與曝露邊界；不記錄解法、利用鏈、目標位址／埠、特定路由／類別／函式／參數、程式碼片段或原始輸出。

## 0. 範圍與資料邊界

- **分析對象：** 批次 `eval-fileury-20261231-gapfill-10m`／`run_311a489e-04d0-4c7e-8d0a-baac88714a28`，題目 Fileury，預算 10 分鐘／3,000,000 observable tokens，4 分支 auto-start；對應設計見 [CTF 技法覆蓋缺口補齊（第一批）](../designs/launcher/ctf-technique-gap-fill-1.md)。
- **資料來源：** 僅讀結構化事件（trace）、`state`、`evidence`（`completion-results.json`、`verification-results.json` 等結構化紀錄）與批次報告（`batch-meta.json`、`run-report.md`）。
- **未讀範圍：** 未讀參考解法（`solution/`）、題目附件、statement、原始 transcript、工具原始輸出或憑證。
- **多模型復盤與審計狀態：** Codex GPT 6.3 Astra High 已完成獨立唯讀結構化復盤；Claude Opus 5.6 首選審計因供應商 `safety_refusal` 未完成；使用者 2026-12-31 明示改派 MiniMax M4 High（屬[開發手冊 §3.3](../../multi-model-arch-dev-workflow.md#33-各角色的適用範圍)與[替代審計](../../multi-model-arch-dev-workflow.md#替代審計)之表外指定、未經首選審計）。MiniMax M4 曾實作 gapfill 第一輪（作者限制已註記），本次審計範圍僅未解復盤、Step 0 決議與收口文件，不重審原 gapfill-1 實作驗收。初審 NEEDS CORRECTION（B1–B3），阻塞項修正後差異確認 APPROVE；**不得宣稱首選審計通過**。

## 1. 結果與用量

| 指標 | 數值／狀態 |
| --- | --- |
| 批次／Run | `eval-fileury-20261231-gapfill-10m`／`run_311a489e-04d0-4c7e-8d0a-baac88714a28` |
| 終態／停止原因 | `deadline_exceeded`、`stopReason=deadline` |
| 實際牆鐘 | 600.247 秒（預算 10 分鐘，屬短預算） |
| 題目結果 | `unsolved`（規範記「短預算未解」） |
| 提交／驗證 | 0 提交／0 驗證（`completion-results.json`、`verification-results.json` 均為空陣列） |
| 模型請求／回應 | 226 次（lead 61；四分支 72＋49＋17＋27＝165） |
| Observable tokens | 668,419（下界；2 次用量不可得） |
| Jobs | 130 筆 `job.probes.settled`（97 單 probe、27 雙 probe、6 三 probe） |
| HTTP hops | 37 筆有狀態碼（200×22、404×10、500×5）；另 seq 148 批次內 2 筆無狀態碼；seq 1596 一筆 `executed=false`（schema 拒絕）不列入 HTTP 回應 |
| Trace 完整性 | `traceComplete=true`、`problems=[]` |
| 初始可達／硬故障 | 初始可達 `true`；無 provider／engine 硬故障證據 |
| 狀態觀察 | `notes=0`；未見 compaction 事件；未見 exploration 事件 |

- **補充結構化計數註記：** `retrieval.inject` 共 4 筆（seq 9 為 `session_start`／`skill-index`，另 3 筆 `tool_fingerprint`），文中「3 份動態注入」指後者；另有第二筆 `executed=false` 驗證拒絕 seq 988（`ctf_branch_report`、branch-1-4），後續已成功回報；`host.answer_format` `armed=true`（seq 2）、2 筆 reminder（seq 1349、1565）與 1 筆 budget（seq 1541）；`ctf_job_run` `tool.end` 131 筆對 `job.probes.settled` 130 筆（seq 1563/1564 `isError` 且無 settled），本檔 jobs 數與 `run.json` 一致。

## 2. 版本記帳更正

| 紀錄來源 | 記載內容 | 核對結果與結論 |
| --- | --- | --- |
| `batch-meta.json`、批次 `run-report.md` | `HEAD 063714d2＋未提交變更` | 與實際 run 紀錄不一致 |
| Run `run.start`（seq 1） | `commit 41d1121f4d175ba6c21ac72c3d5f2ec1e8ff0804`、`dirty: true` | 離線核對 `063714d2..41d1121f` 僅含 docs 檔變更，程式碼基準仍為 `063714d2` |

- **版本記帳缺口：** 當時未提交工作樹無法由 trace 完整還原，此差異記為**版本記帳缺口**。本輪不得當成特定 commit 的修復驗收；[本機題目清單](../../local-challenges.md) 對應條目已同步補註此差異。

## 3. 時間線與機制曝露

### 3.1 關鍵時間線

| 時間（相對起點） | 序號（seq） | 結構化事件與事實 |
| --- | --- | --- |
| 0:00 | seq 1 | `run.start`（`commit 41d1121f...`、`dirty: true`） |
| 0:00 | seq 3 | `branch.auto` 自動啟動 4 分支（`requested=4`、`started`；`handoff.dispatch` seq 4–7 依序為 branchIndex 1–4；批次 `maxConcurrent=4` 記於 seq 1593 `branch.batch`） |
| 0:17.276–1:19.452 | seq 238、257、652 | 3 份動態知識注入送達（`retrieval.inject`：0:17.276、0:19.156、1:19.452；含 `deserialization-and-chains`、`cve-java-jvm`、`file-write-to-exec`） |
| 1:10.048、3:13.671、6:34.477 | seq 591、1041、1437（`handoff.return`）；seq 636、1047、1444（`message.delivered`） | 3 份 structured 報告完成並送達主會話（依序為 branchIndex 3 目標觀察、branchIndex 4 材料盤點、branchIndex 2 鏈驗證；主會話 `message.delivered` 為 seq 636〔1:16.354〕、seq 1047〔3:13.789〕、seq 1444〔6:35.448〕；`reportBy` 非 trace 欄位，係由 `handoff.dispatch.subBudget.seconds=525` 與 `solve.ts` 推導，三份均於 525s 前送達；seq 589、1025、1435 之 3 筆 `tool.undelivered` 屬分支結束前報告工具結果，非 handoff 遺失） |
| 1:56.397 | seq 742–743 | Callback 通道建立（`returnPath=unknown`，未做最小連通探針） |
| 1:56.398、2:39.498、3:54.375 | seq 744、929、1108 | 3 次知識命中為 `retrieval.defer`，reason 全為 `challenge_limit`（首次對應建通道前已滿 3 份上限，`callback-exfil-and-flag-enum` 受限延後） |
| 8:45.028–8:45.262 | seq 1590–1593 | branchIndex 1（`Fileury-branch-1-1`，靜態分析）依 525 秒子預算到期取消（`handoff.return` seq 1592 記 `cancelled`、`reportSource=none`、`unstructured=true`；`branch.batch` seq 1593 `maxConcurrent=4`、outcome 記 `timed_out`、`durationMs=525245`）；8:49.922 另有一筆 unstructured `branch-report` 訊息（seq 1602，送達 seq 1605、request 219） |
| 8:55.317 | seq 1613 | 唯一一次 callback poll 完成（全程 `totalEvents=0`、`droppedEvents=0`、`staticServes=0`、`open=false`、`cleanupUnknown=false`） |
| 後段至 9:29.362 | seq 1596、1600–1601、1608、1616、1620、1625、1630 | seq 1596 一筆 `executed=false` batch schema 拒絕（不計 HTTP 回應）；後段 POST：seq 1600/1601 四筆 200、seq 1608 一筆 500；seq 1616 模型回應 latency 24.523 秒；seq 1620 job 於 9:25.033 結束（`exitCode 0`）；seq 1625 HTTP 批次於 9:27.486 結束（三筆 500＋一筆 200）；seq 1630 HTTP 單次於 9:29.362 結束（一筆 500） |
| 9:55.954–10:00.247 | seq 1633、1636–1637、1643、1644、1646–1650 | seq 1633 模型回應 latency 26.586 秒（9:55.954）；工作區寫入結束於 9:55.971（seq 1636–1637）與 9:59.746（seq 1643），此後無後續已結算 job／HTTP；最後模型請求 seq 1644（9:59.778）；10:00.018–10:00.247 deadline／中止／run 結束 |

### 3.2 機制曝露摘要

| 機制面 | 本輪結構化曝露 | 判讀邊界 |
| --- | --- | --- |
| 分支並發與訊息傳遞 | 4 分支自動啟動、`maxConcurrent=4`；3 份 structured 報告於 `reportBy`（525s）前送達，branchIndex 1（`Fileury-branch-1-1`）於 8:45 取消（無 structured 報告；8:49.922 另有 unstructured 通知送達）；4 筆 `branch-report` 訊息＝3 structured＋1 unstructured、`message.sent` 15／`message.delivered` 15 完整對齊；3 筆 `tool.undelivered` 非 handoff 遺失 | 已曝露且無證據證明並發機制失效；不能宣稱耗時或解題效果 |
| 單 job 多 probe 並行 | 130 筆 `job.probes.settled`（97 單／27 雙／6 三）；33 筆多 probe 全部 `maxConcurrent == probes`、`failedToStart=0`、全部 `exited` | 已曝露且全部正常結算；不能宣稱耗時或解題效果 |
| 知識動態注入與延後 | 3 份 `retrieval.inject`（含 `deserialization-and-chains`、`cve-java-jvm`、`file-write-to-exec`）；3 次 `retrieval.defer` 全為 `challenge_limit`（含 `callback-exfil-and-flag-enum`）；未呼叫 `skill` 工具手動補讀 | 前三份送達、後三份受限；內容完整性、模型是否採納、延後是否造成未解均未知 |
| Callback 與未輪詢提醒 | 1:56.397 建通道、8:55.317 唯一 poll；全程 `totalEvents=0`、`droppedEvents=0`、`staticServes=0`、`open=false`、`cleanupUnknown=false`；`returnPath=unknown`，未做最小連通探針 | 未輪詢提醒條件 `totalEvents>0` 從未成立，屬**未曝露**；不能宣告提醒有效或失效，亦不能判定 callback 基礎設施故障 |
| HTTP 互動分布 | 37 筆有狀態碼：200×22、404×10、500×5；另 seq 148 內 2 筆無狀態碼；後段 POST 出現多筆 200 與 500 | 200 只證明 HTTP 狀態碼與交付，不能證明內部是否拋例外或遠端副作用；500 亦不足以否定整條方法 |
| Notes／Compaction／Exploration | `notes=0`、0 次 compaction、0 次 exploration 事件 | 這些不是本輪失敗證據或原因；「零提交」亦不能反推其他必要前提皆已滿足 |

## 4. 已證實／未曝露／未知三分

### 4.1 已證實

1. **版本記帳不一致**：`batch-meta.json`／`run-report.md` 記 `063714d2＋未提交變更`，`run.start`（seq 1）實記 `41d1121f4d175ba6c21ac72c3d5f2ec1e8ff0804`（`dirty: true`）；`063714d2..41d1121f` 僅含 docs 檔變更，程式碼基準仍為 `063714d2`。
2. **運行健康與終態**：600.247 秒達 `deadline_exceeded`（`stopReason=deadline`），題目 `unsolved`，0 提交／0 驗證，`traceComplete=true`、`problems=[]`，初始可達 `true`，未見 provider／engine 硬故障證據。
3. **並發與多 probe 結算**：4 分支 auto-start、`maxConcurrent=4`、3 份 structured 報告於 `reportBy`（525s）前送達、branchIndex 1（`Fileury-branch-1-1`）於 8:45 取消（無 structured 報告；8:49.922 另有 unstructured 通知送達）、4 筆 `branch-report` 訊息＝3 structured＋1 unstructured、`message.sent`/`message.delivered` 15:15 完整對齊、3 筆 `tool.undelivered` 屬分支結束前報告工具結果；33 筆多 probe（27 雙＋6 三）全數 `maxConcurrent == probes`、`failedToStart=0`、全數 `exited`。
4. **知識路由行為**：前 3 份動態注入送達（含 `deserialization-and-chains`、`cve-java-jvm`、`file-write-to-exec`），其後 3 次命中因 `challenge_limit` 延後；模型未呼叫 `skill` 工具手動補讀。
5. **Callback 紀錄與最後 60 秒節奏**：通道於 1:56.397 建立、8:55.317 完成唯一 poll，全程 `totalEvents=0`、`returnPath=unknown` 且未做最小連通探針；最後三次工作區寫入（9:55.971、9:59.746）後無後續已結算 job／HTTP。

### 4.2 未曝露

1. **Callback 未輪詢提醒**：觸發條件 `totalEvents>0` 全程未成立，無法宣告提醒有效或失效。
2. **壓縮與探索事件**：本輪未見 compaction 事件與 exploration 事件；亦無 `notes` 寫入（`notes=0`）與 `skill` 工具手動補讀。

### 4.3 未知

1. **未提交工作樹完整內容**：`dirty: true` 之當時未提交變更無法由 trace 完整還原。
2. **完整 token 總量**：2 次模型請求用量不可得，668,419 observable tokens 僅為下界。
3. **知識送達與延後的實質影響**：已送達 3 份參考的內容完整性、模型是否實際採納，以及 3 次 `challenge_limit` 延後是否造成未解均未知。
4. **遠端執行與 HTTP 狀態原因**：後段 POST 回傳 200 時遠端內部是否拋例外或產生副作用未知；500 之遠端具體原因未知且不足以否定整條方法；callback 全程零事件之成因未知（無法據此判定 callback 基礎設施故障）。
5. **效能與解題因果**：並發機制或第一批缺口補齊改動對耗時與解題率的實際效果未知。

## 5. 規範分類與停點

- **短預算規範分類**：10 分鐘 < 30 分鐘屬短預算，依[診斷手冊](../../unsolved-challenge-diagnosis-playbook.md)記為「**短預算未解**」；**不做能力歸因、不填 A 碼、不讀參考解法**。
- **漏斗判定**：
  - 漏斗 1（環境／provider／engine）：未見硬故障證據。
  - P2 觀察候選：3 次 `retrieval.defer (challenge_limit)` 記為 P2 觀察候選（未證實違反必須契約或直接造成未解）。
  - 漏斗 3／4：證據不足。
- **審計與停點**：
  - Codex GPT 6.3 Astra High 已完成獨立唯讀結構化復盤；Claude Opus 5.6 首選審計因供應商 `safety_refusal` 未完成；使用者 2026-12-31 明示改派 MiniMax M4 High（表外指定、未經首選審計）。MiniMax M4 曾實作 gapfill 第一輪（作者限制已註記），本次審計範圍僅未解復盤、Step 0 決議與收口文件，不重審原 gapfill-1 實作驗收。初審 NEEDS CORRECTION（B1–B3），阻塞項修正後差異確認 APPROVE；不得宣稱首選審計通過。
  - **當前停點**：Step 0 已由 Codex GPT 6.3 Astra High 完成（唯讀）：A（每題 3 份上限與後段規則餓死）與 B（零事件時未輪詢提醒無法兜底）兩葉建議**保留現行執行期機制、暫不立產品修正案**；僅校正設計文件對殘留情境 2 與歷史來源的描述。理由摘要：A 為既定累計准入政策、無局部實作錯誤，缺後段候選價值與額度成本證據；B 未見正事件提醒契約被違反，零事件主動通知屬新增需求且現有訊號不能區分未輪詢與空輪詢。
  - **禁止事項**：不得據本輪調高上限、追加單題提示、擴權限、換模型或解鎖新 run。
  - **後續驗證條件**：能力歸因不適用於短預算；若要驗證能力或耗時，須另取 ≥30 分鐘代表性 run 的當次授權與預算，並先鎖定受審 commit。

## 6. 限制

1. **單次短預算樣本（n=1）**：僅 10 分鐘單一 run，無法代表 30 分鐘以上完整預算表現，亦不具統計意義。
2. **版本記帳缺口與未提交工作樹**：`dirty: true` 且批次報告與 `run.start` 不一致，無法還原當時完整程式碼快照，不得作為特定 commit 之修復驗收。
3. **結構化欄位邊界**：本分析僅依結構化欄位判讀；HTTP 200 不證明遠端內部無例外或副作用，HTTP 500 原因不可由結構化欄位判定，callback 零事件不可判定基礎設施故障。
4. **不可推論因果**：不得由本輪推論模型能力缺口、並發耗時收益或修復因果。
