# 設定

一次 run 由三個檔案組成：release profile（上限與部署範圍）、它引用的 Pi 設定（模型與供應商）、題目清單。範例中的數值不構成執行授權。

## release profile

載入器拒絕任何未知欄位；完整範圍見 [schema](release-profile.schema.json)。

| 欄位 | 說明 |
|---|---|
| `profileId` | 寫入紀錄的名稱 |
| `pi.configPath` | Pi 設定檔，相對於 profile |
| `challenges` | 題目清單，相對於 profile |
| `budget` | 見下表 |
| `experience.save` | `true` 時在收尾把去敏筆記存入跨 run 經驗檔；預設 `false` |
| `deployment` | `mode`（`local-docker`／`remote-competition`）與 callback 接收端；省略時為 `local-docker`、callback 關閉 |

`budget` 由整個 run 的所有會話共用（分支只另有時間上限，沒有自己的呼叫、token、job 或 hop 配額）。一個 run 只有一題；批次中這些值是整批總額，見[批次的靜態分配](#批次的靜態分配)：

| 欄位 | 說明 |
|---|---|
| `wallClockMs`、`maxSteps`、`maxToolJobs`、`maxObservableTokens` | 必填上限：時間、模型請求（含重試與壓縮）、job 是硬上限；`maxObservableTokens`（輸入加輸出 token，不計快取讀寫）是軟上限，見下段 |
| `maxHttpHops`、`httpRatePerSecond`、`httpBurst` | 對目標的 HTTP 總量與速率 |
| `modelRequestTimeoutMs`、`modelHeaderTimeoutMs`、`modelStreamIdleTimeoutMs` | 單次模型請求的三個時限 |
| `maxProviderRetries` | 供應商暫時性錯誤的重試次數 |
| `maxContinuations` | 模型自行停下但題目未結束時，最多再請它繼續幾次；送出分支回報後重新計數，實際續行次數可能因回報而增加 |
| `requireVerification` | `true` 時沒有獨立驗證就不能提交 |
| `allowHttpBatch`、`allowHttpBodyPacing`、`allowAsyncJobs`、`allowCallbackRespond`、`allowCallbackHttpStatic` | 預設關閉的能力；關閉時工具參數裡不會出現 |
| `callbackMaxActivePerSession` | 同時開啟的 callback 通道數 |
| `solverMaxBranches` | 同時在途的分支求解者上限（0–5，預設 0＝不提供 `ctf_solver_branch_run`／`ctf_solver_branch_cancel`，也不自動派發），自動與手動派發共用名額。分支在背景與 lead 同時跑，完成後以訊息把回報送給 lead；回報截止（run deadline 減去驗證保留與 lead 收斂時間）到了就中止 |
| `solverBranchHttpMode` | 分支對目標的 HTTP：`readonly`（預設，只有 `GET`／`HEAD`／`OPTIONS` 且無主體）或 `shared`（需 `solverMaxBranches > 0`）。`shared` 只是允許 lead 在派發時為個別分支要求全部方法：開場自動分支一律唯讀，lead 派出的分支省略 `http_mode` 也是唯讀，只有帶 `http_mode: 'shared'` 的分支能送非唯讀請求。`readonly` 時工具參數裡沒有 `http_mode` |
| `solverBranchAutoStart` | `true`（預設，只在 `solverMaxBranches > 0` 時有效）：每題開始時由宿主在背景派出快速偵察分支（Wave 1：思考關閉、唯讀、短時間盒，角度只做盤點與觀察），lead 不等它們；回報以訊息送達（每則含說明最多 16 KiB）。數量取 `solverBranchAutoMaxCount`、可用角度數、`solverMaxBranches` 減去保留名額（`solverMaxBranches ≥ 2` 時留 1 個給 lead）三者的最小值。`false`：只由 lead 自行呼叫 `ctf_solver_branch_run` |
| `solverBranchAutoTimeoutMs` | Wave 1 的時間盒（30000–180000 毫秒，預設 90000），仍受回報截止夾限 |
| `solverBranchAutoMaxCount` | Wave 1 最多派幾支（1–5，預設 2） |
| `maxConcurrentModelRequests` | 一個 run 同時在途的模型請求上限（1–16）；批次按並發名額均分。省略時：啟用分支以 `min(16, solverMaxBranches + 2)` 排隊（容得下一題的 lead、全部分支與 verifier），未啟用不限 |

`maxObservableTokens` 是軟上限：請求准入時只預留輸出上限，input（不含快取讀寫）在結算時才計入。超限後拒絕後續准入；超額上界是當時在途請求的未快取 input 總和，同時在途的會話越多，超額可能越大。供應商沒回報用量時，已計的 token 只是下界，實際超額可能更高。

啟用分支時的保留位與取捨：

- 每題同時在途的 job 上限 8，分支最多占 6，其餘 2 個由 lead 與 verifier 共用。分支占滿 6 個時：lead 沒有在途 job，verifier 可開 2 個；lead 占 1 個，verifier 只剩 1 個；lead 占 2 個，verifier 會被拒（`challenge job limit`）。每題在途的目標 HTTP 請求上限 8，分支最多占 6，其餘留給 lead。
- 分支沒有子上限，跑得久的分支持續消耗共用的模型請求、token、job 與 hop（lead 可用 `ctf_solver_branch_cancel` 提前停掉在途分支）。模型呼叫或 token 共用上限用盡會以 `budget_exceeded` 停止整個 run；job 用盡只拒絕新 job（其他工具仍可用），hop 用盡只拒絕新 HTTP hop，都不會停止 run。token 上限小時尤其要注意：每個在途請求先按輸出上限預留 token，多個會話同時在途時預留相加，可能提早以 `budget_exceeded` 停止。
- 模型名額由本 run 的 lead、分支與 verifier 共用。批次中每個 run 只用自己的份額，不跨題排隊。
- lead 與分支擷取的 HTTP 回應（每次最多 4 MiB）整題保留在宿主記憶體，供發布與提交來源紀錄使用。`maxHttpHops` 調得很大前，先估算宿主記憶體。
- 要以牆鐘作為唯一硬限制的評測，需把 `maxObservableTokens`、`maxSteps`、`maxToolJobs`、`maxHttpHops` 設得很大。這等於關閉 token 保護，真實 run 前須有使用者當次的明確授權。

供應商沒回報用量時記為 `unavailable`，此時 token 上限只能以已知部分計算；請求次數與時間上限仍然有效。

callback 與連線：

- 本機 callback 的 HTTP 與全部 TCP 通道合計最多同時接受 16 條連線，單題與批次都適用。
- 遠端接收端的建立請求送出後，回應非 2xx、逾時、斷線或無法解析，就記為結果未知：名額不退還，該 run 最後記 `failed`（`code: 1`），單題也一樣。關閉無法確認時相同。

## 批次的靜態分配

批次（`--batch`）在任何題目開始前，依題數 N、有效並發 C（`min(N, --concurrency)`，省略時為 N）算好每題的份額。均分時餘數給清單前面的題；分配不足就整批拒絕，被拒絕或提早結束的題目仍占原份額。

| 額度 | 分法 |
|---|---|
| `maxSteps`、`maxObservableTokens`、`maxToolJobs`、`maxHttpHops` | 按 N 均分，任一小於 N 就拒絕。程式介面可用 `allocations` 逐題指定：涵蓋全部題目、四項都是正整數、各項總和不超過原值 |
| 時間（`wallClockMs`，或不超過它的 `--deadline-ms`） | 波數 W = ⌈N／C⌉，每題窗口為 ⌊時間／W⌋ 毫秒，短於 1000 就拒絕。窗口固定，前面早結束不讓給後面 |
| 模型在途名額（`maxConcurrentModelRequests` 或啟用分支時的推導值） | 按並發名額均分，小於 C 就拒絕；原本不限就不限 |
| `httpRatePerSecond`、`httpBurst` | 每個 origin 按「任一波內共用它的最多題數」均分，`httpBurst` 小於該數就拒絕。後面波次沿用同一份名額時從 0 個 token 起算 |
| HTTP 在途 | 一般請求每題照舊（8，其中分支 6）。啟用 `allowHttpBodyPacing` 時 C 最多 2，整批合計仍是 2 |
| callback 的 active、created、連線數 | 按 N 均分（每題 active 最多 8、created 最多 64），任一份額為 0 就拒絕，所以啟用 callback 時最多 16 題。本機固定埠只能在 C=1 使用 |
| 預取累積上限（lockfile、crate、POM、文字掃描、Maven、runtime） | 按 N 均分；某類份額為 0 就略過該類（`batch_allocation_zero`）。單件上限不分 |

其他欄位（單次請求時限、重試次數、續行次數、分支數等）各題照原值。預取累積上限按接受的內容位元組計，下載失敗、校驗不符或重試已接收的部分不退還，單題也一樣。

範例：`release-profile.example.json`（預設，極小預算）與四個評估分檔 `eval-smoke`、`eval-standard`、`eval-current`、`eval-long`。

## Pi 設定

```json
{
  "model": "provider/model#off",
  "agents": { "verifier": { "model": "provider/other-model" } },
  "providers": {
    "provider": {
      "api": "openai-completions",
      "baseUrl": "$PROVIDER_BASE_URL",
      "apiKey": "$PROVIDER_API_KEY",
      "models": { "model": { "contextWindow": 128000, "maxTokens": 8000 } }
    }
  }
}
```

- `model` 是 `provider/model[#思考層級]`，省略層級等於 `off`；`agents` 只接受 `solver`、`branch`、`branchFast`、`branchDeep` 與 `verifier`，用來替該角色換模型。
- 分支依派發的 `mode` 取模型。`deep`：`branchDeep` → `branch` → `solver` → `model`，思考層級是引用的 `#` 層級（省略即 `off`）；進入回報保留時段會切到 `off`。`fast`：`branchFast` → `branch` → `solver` → `model`，宿主一律以 `off` 執行，引用的層級不採用。`branchFast` 只能寫 `#off` 或省略層級，且模型必須支援 `off`；啟用分支時，兩種 `mode` 實際取到的模型都必須支援 `off`（模型的 `thinkingLevelMap.off` 不得為 `null`），否則啟動前拒絕。
- `api` 可為 `openai-completions`、`openai-responses` 或 `anthropic-messages`。
- `contextWindow` 是輸入與輸出共用的視窗，`maxTokens` 是單次輸出上限；不可把兩者設成同一個值（例如都設 384000），否則沒有輸入空間。接近壓縮門檻時，Pi 會依剩餘視窗把實際要求的輸出上限收緊。
- 金鑰與憑證性質的標頭只能寫環境變數引用。啟動時從目前目錄的 `.env` 補上未設定的變數。
- 只有這裡宣告的 provider 能送出請求；Pi 內建 provider 與使用者自己的 Pi 設定都不會使用。用批次產生器建立評測設定時，contextWindow 與 maxTokens 分別由 `--context-limit`（或模板）與 `--output-limit` 決定；只改範例檔不會自動覆蓋 generator 的輸出上限預設，效果驗收須確認生成的 `modelLimits`。

## 題目清單

見 [challenges.example.json](challenges.example.json)。每題可有 `title`、`statement` 或 `statementFile`、`materials`、`target`、`extraTargets`。目標就是授權範圍：HTTP 工具只能連到這裡列出的來源。
