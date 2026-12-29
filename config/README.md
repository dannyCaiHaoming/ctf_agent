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

`budget` 由整個 run 的所有會話共用：

| 欄位 | 說明 |
|---|---|
| `wallClockMs`、`maxSteps`、`maxToolJobs`、`maxObservableTokens` | 必填硬上限：時間、模型請求（含重試與壓縮）、job、輸入加輸出 token |
| `maxHttpHops`、`httpRatePerSecond`、`httpBurst` | 對目標的 HTTP 總量與速率 |
| `modelRequestTimeoutMs`、`modelHeaderTimeoutMs`、`modelStreamIdleTimeoutMs` | 單次模型請求的三個時限 |
| `maxProviderRetries` | 供應商暫時性錯誤的重試次數 |
| `maxContinuations` | 模型自行停下但題目未結束時，最多再請它繼續幾次 |
| `requireVerification` | `true` 時沒有獨立驗證就不能提交 |
| `allowHttpBatch`、`allowHttpBodyPacing`、`allowAsyncJobs`、`allowCallbackRespond`、`allowCallbackHttpStatic` | 預設關閉的能力；關閉時工具參數裡不會出現 |
| `callbackMaxActivePerSession` | 同時開啟的 callback 通道數 |

供應商沒回報用量時記為 `unavailable`，此時 token 上限只能以已知部分計算；請求次數與時間上限仍然有效。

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

- `model` 是 `provider/model[#思考層級]`，省略層級等於 `off`；`agents` 只接受 `solver` 與 `verifier`，用來替該角色換模型。
- `api` 可為 `openai-completions`、`openai-responses` 或 `anthropic-messages`。
- `contextWindow` 是輸入與輸出共用的視窗，`maxTokens` 是單次輸出上限；不可把兩者設成同一個值（例如都設 384000），否則沒有輸入空間。接近壓縮門檻時，Pi 會依剩餘視窗把實際要求的輸出上限收緊。
- 金鑰與憑證性質的標頭只能寫環境變數引用。啟動時從目前目錄的 `.env` 補上未設定的變數。
- 只有這裡宣告的 provider 能送出請求；Pi 內建 provider 與使用者自己的 Pi 設定都不會使用。用批次產生器建立評測設定時，contextWindow 與 maxTokens 分別由 `--context-limit`（或模板）與 `--output-limit` 決定；只改範例檔不會自動覆蓋 generator 的輸出上限預設，效果驗收須確認生成的 `modelLimits`。

## 題目清單

見 [challenges.example.json](challenges.example.json)。每題可有 `title`、`statement` 或 `statementFile`、`materials`、`target`、`extraTargets`。目標就是授權範圍：HTTP 工具只能連到這裡列出的來源。
