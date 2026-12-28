# 配置

產品 launcher 預設使用 `release-profile.volcano-plan.example.json`（自訂火山 plan 網關的 `deepseek-v4.1-flash`），可透過 `--profile` 覆寫。求解引擎是受管 Pi Worker，模型設置由 profile 的 `pi.configPath` 引用的 Pi 配置提供；題後學習使用同一份配置（見下文「題後學習」）。Provider 憑證僅通過配置的環境變量引用注入。加載配置不證明餘額或網絡可用。

- `release-profile.schema.json`：release profile 的 schema。
- `release-profile.volcano-plan.example.json`：自訂火山 plan，引用 `pi.volcano-plan.example.json`（launcher 預設）。
- `release-profile.eval-baseline.example.json`：local-docker 評估基線範例，smoke／standard／long 三檔分檔範例見下表（基線顯式開啟 M5 參數、`allowHttpBatch`、`allowCallbackRespond`、`allowCallbackHttpStatic`、`callbackMaxActivePerSession: 6` 並關閉題後學習 `learning.enabled: false`）；搭配 `--experience-db isolated` 可避免跨 run 歷史注入。`os` 是停用欄位（見下文「停用的相容欄位」），範例的 `os.platform: linux` 只為保留舊格式：launcher 不讀它，也不據此選擇執行平台。callback 範例值維持迴圈 `127.0.0.1`（安全預設），Linux 批次的可達設定由 `tests/manual/alibaba-batch-config.py` 依題目網段閘道產出。
- `release-profile.volcano-coding.example.json`：火山 Ark Coding Plan，引用 `pi.volcano-coding.example.json`。
- `release-profile.m1.example.json`：M1 開發用 profile（`m1-t1-dev`），引用 `pi.m1.example.json`。
- `release-profile.deepseek.example.json`：DeepSeek 官方 API，引用 `pi.deepseek.example.json`。

停用的相容欄位：`solverMode`、`solverProfile`、`reference`、`os` 在 schema 標記為 `deprecated`，沒有 runtime 效果。舊 profile 帶著它們仍可載入，新 profile 可全部省略；仍保留的只有格式檢查（`solverMode: m0` 拒絕、`m1` 須帶 `solverProfile`）。五份現行範例（`eval-current`、`volcano-plan`、`volcano-coding`、`deepseek`、`m1`）已省略這些停用欄位；歷史凍結基線範例與兩份退役拒絕範例（`release-profile.example.json`、`release-profile.m1-bailian-deepseek-v4-flash.example.json`）保留原欄位供跨批對照與相容／拒絕驗證；`alibaba-batch-config.py --eval-tier current` 也不再寫入 `os`。

三份分檔評估範例（smoke／standard／long）與 `eval-baseline` 共用其餘全部欄位（`pi`、`challenges`、`reference`、`learning`、`deployment`、`os`、M5／callback／batch 參數與 `solverClosureAfterModelCalls: 24`），只差 `profileId` 與四個預算數值；設計依據見[能力評估準備](../docs/superpowers/specs/2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md) §2.2。`tests/manual/alibaba-batch-config.py --eval-tier {baseline,smoke,standard,long}` 使用相同數值，另可明選 `long-soft`（見下文 `eval-long-soft`）與 `current`（用自己的範本，見下文 `eval-current`）：

| 範例 | `profileId` | 牆鐘 | `maxSteps` | `maxToolJobs` | `maxObservableTokens` | 用途 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `release-profile.eval-baseline.example.json` | `eval-baseline-local-docker` | 20 分 | 120 | 16 | 800,000 | 歷史基線對照 |
| `release-profile.eval-smoke.example.json` | `eval-smoke-local-docker` | 15 分 | 80 | 12 | 400,000 | 快速冒煙與鏈路回歸 |
| `release-profile.eval-standard.example.json` | `eval-standard-local-docker` | 30 分 | 200 | 32 | 2,000,000 | 中等難度能力評估 |
| `release-profile.eval-long.example.json` | `eval-long-local-docker` | 45 分 | 300 | 48 | 3,500,000 | 複雜長任務能力評估 |
| `release-profile.eval-primary.example.json` | `eval-primary-local-docker` | 30 分 | 300 | 64 | 3,000,000 | 主預算評估（僅為範本、非執行授權） |

`eval-primary` 不屬於上述只差四個數值的分檔，`alibaba-batch-config.py --eval-tier` 也不提供此檔：它另設單輪牆鐘軟關閉 `solverClosureAfterTurnMs`（11 分）與收束期准入上限 `solverClosureGraceCalls: 4`／`solverClosureGraceMs`（3 分），並省略 `solverClosureAfterModelCalls`，時間保留改為 5 分／無候選 2 分，且設定模型請求總時限 6 分、等待回應標頭與串流閒置各 1.5 分、`maxProviderRetries: 3` 與 `maxChildReliabilityStops: 6`；`allowHttpBodyPacing` 明列為 `false`，需要時由該批授權的 profile 自行開啟。其餘欄位與 `eval-baseline` 一致。設計依據見 [V8 規格](../docs/superpowers/specs/2026-12-15-design-v8-web-capability-and-legacy-closure.md) §2.4（單輪軟關閉、模型超時、重試與子會話隔離數值其後已調整，以本範例檔為準）。

`eval-long-checkpoint`（`release-profile.eval-long-checkpoint.example.json`，`profileId` 為 `eval-long-checkpoint-local-docker`）與 `eval-long` 的牆鐘、步數、工具作業、token 預算與部署設定相同，用於 V22 軟檢查點對照；`alibaba-batch-config.py --eval-tier` 不提供此檔。兩者差異：

- `eval-long` 保留為歷史對照：24 次模型呼叫即單向 closure（`solverClosureAfterModelCalls: 24`），不設請求逾時。
- `eval-long-checkpoint` 不設 `solverClosureAfterModelCalls`；改以 24 次 primary 呼叫、10 分牆鐘、壓縮後未寫工作簿或重推理（連續 2 步或合計 5 分）觸發軟檢查點，送達後再容許 6 次 primary 呼叫才升級 closure。時間保留為 4 分／無候選 1.5 分，另設收束期上限（4 次／3 分）、`contextClosureMinOutputTokens: 4096` 與模型請求逾時保底（總時限 8 分、標頭 1.5 分、串流閒置 2 分、純推理 4 分、重試 3 次、子會話隔離 6 次）。

`eval-long-soft`（`release-profile.eval-long-soft.example.json`，`profileId` 為 `eval-long-soft-local-docker`）是明選的長跑對照組，不是執行授權；在共用 `eval-baseline` 範本的分檔中，只有明示 `alibaba-batch-config.py --eval-tier long-soft` 才會寫入下列鍵；`current` 用自己的範本，其餘分檔與自訂批次不變。它與 `eval-long` 只差 `profileId` 與四個預算鍵：

- 軟檢查點提醒：12 次 primary 呼叫（`solverCheckpointAfterModelCalls: 12`）、10 分牆鐘（`solverCheckpointAfterTurnMs: 600000`）或壓縮後未寫工作簿（`solverCheckpointOnCompactionWithoutWorkbook: true`）。不設 `solverCheckpointGraceCalls`，所以提醒不會升級為 closure；原有 `solverClosureAfterModelCalls: 24` 與時間保留照舊，先進入 closure 時不再提醒。
- `minDispatchRemainingMs: 180000`：剩餘時間不足 3 分時拒絕新派與續接 `domain-solver`、`recovery-critic`、`static-analyst`（`verifier` 不受限），宿主回合也以 3 分為下限。有效時限（`--deadline-min` 換算後）必須大於 180000 ms，否則以 `invalid_budget` 拒絕且不建立批次目錄。
- 批次輸出上限大於 4096 時，產生器照例另寫 `contextClosureMinOutputTokens: 4096`；`--solver-closure-after-model-calls` 仍可獨立覆寫。設計依據見 [V26.4 規格](../docs/superpowers/specs/2026-12-24-design-v26-4-long-soft-eval-tier.md)。

`eval-current`（`release-profile.eval-current.example.json`，`profileId` 為 `eval-current-local-docker`）是當前建議範本，不是執行授權；批次須明選 `alibaba-batch-config.py --eval-tier current` 才會使用，四個限制與其餘預算鍵都取自本檔，設計依據見 [V28 規格](../docs/superpowers/specs/2026-12-25-design-v28-deterministic-eval-and-snapshot-fixes.md) §2.2。它沿用 `eval-primary` 的 30 分／300 步／64 個工具作業／3,000,000 token，並以既有欄位啟用已實作的能力。與歷史凍結基線的差異：

- `eval-baseline`、`eval-smoke`、`eval-standard`、`eval-long`、`eval-primary` 維持原值供跨批對照，不加入後來的欄位；`eval-long-checkpoint` 維持 V22 對照值。日後調整建議值只改 `eval-current`。
- 啟用：派發最小剩餘時間、非同步 job、並行 static-analyst（12 次）、Critic 讀取已結算輸出、隔離搶救摘要、`stagnationMode: family_and_outcome`、Verifier 作業保留、單次執行作業上限、root 續接上限、context 壓力警告、`contextClosureMinOutputTokens: 4096` 與 V22 軟檢查點、推理逾時（含 `recovery-critic` 專用上限）、檢查點牆鐘寬限。
- 不設 `solverClosureAfterModelCalls`／`solverClosureAfterTurnMs`，改由軟檢查點提醒交接；也不設 `roleMaxOutputTokens`。`pi.volcano-plan.example.json` 宣告的輸出上限（`maxTokens` 8000）高於 4096 可啟動，但仍會出現既有的 `model_output_limit_low` 警告。
- 校準（2026-12-27）：依 Pi 真實 run 的 checkpoint closure 訊號，`eval-current` 的 `solverCheckpointGraceCalls` 由 6 調為 12。當時的原始統計範圍未完整留存，現有 2026-12-27 六批紀錄無法重算，因此不列次數，也不把它當收益證據。調高主要是延後 closure，未必減少次數。`post_compaction` 檢查點在未進 closure 時因成功寫入工作簿而解除，不再消耗寬限（見下文「軟檢查點交接」）；其餘原因寫入工作簿不會重置寬限。歷史凍結基線不變；解題率影響尚未驗證。
- 校準（2026-12-28）：依一批 Web 四題 25 分鐘 run 的觀察（檢查點送達後呼叫寬限未用完卻又耗去約 10 分鐘；Critic 單次呼叫推理超過 3 分鐘而無輸出），`eval-current` 加設 `solverCheckpointGraceMs: 240000`（檢查點呈現後 4 分鐘，與 12 次呼叫寬限先到者生效）與 `roleReasoningTimeoutMs: {"recovery-critic": 120000}`（其餘角色沿用 `modelReasoningTimeoutMs: 240000`）。歷史凍結基線不變；真實模型下的收束與解題率影響尚未驗證。

調整前的組合（寬限 6 次、35 分）已有初步真實 Pi run 觀察；現行組合在真實模型上的 token、收束與解題率影響仍未完整驗證。

範例數值只是預算模板，不構成題目、模型、provider 或 token 預算的執行授權；每批仍須按該批授權調整。

## 自訂火山 plan（AI Gateway）

在倉庫根目錄的 `.env` 設置 `VOLCANO_PLAN_BASE_URL` 與 `VOLCANO_PLAN_API_KEY`。Pi 配置宣告 `api: openai-completions`，`baseUrl` 與 `apiKey` 只寫 `$變量名` 引用，因此網關地址和憑證都不入庫。模型為 `volcano-plan/deepseek-v4.1-flash`，`baseUrl` 不寫結尾斜線。思考層級寫在模型引用的 `#level`（`#off`、`#high` 等；求解角色省略即 `off`，題後學習的規則見下文「題後學習」）；配合 `compat.thinkingFormat: deepseek` 與 `supportsReasoningEffort: false`，請求只帶 `thinking: {type: enabled|disabled}`、不帶 `reasoning_effort`（僅在 loopback 測試核對過）。

目前只完成配置改動，未對該網關發起真實請求，因此不證明端點可達、`deepseek-v4.1-flash` 這個模型名被接受或計費可用。`contextWindow`／`maxTokens` 沿用同族的保守值（128000／8000），如網關另有上限需按實測調整。

## 各角色 model 與 samplingParams（Pi 運行設定的 `agents` 欄位）

launcher 讀取 profile 引用的 Pi 配置：頂層 `model`、`providers`、`enabled_providers`／`disabled_providers`／`policies`，以及 `agents.<角色>`。`model` 為該角色指定另一個已宣告的模型與思考層級，`samplingParams` 只放純取樣參數。限制：

- 每個角色項只接受 `model`、`samplingParams`，且至少要有一個；空物件 `{}`、其他鍵或產品未定義的角色名一律以 `blocked_configuration` 拒絕。停用角色的設定只記錄、不交給引擎。
- `model` 寫成 `provider/model[#level]`，只按第一個 `/` 切分，model ID 本身可以含 `/`（例如 `volcano-plan/volcengine/deepseek-v4.1-flash`）；provider 與 model 都必須在同一份配置的 `providers.<id>.models` 宣告；`__proto__`、`constructor`、`prototype` 一律拒絕。
- `disabled_providers` 優先於 `enabled_providers`；`policies` 只能用 `provider.use`，最後匹配者為準；`providers.<id>.whitelist` 必須含該模型（`[]` 全拒），`blacklist` 不可含該模型。
- 每個 provider 只宣告一種 `api`（`openai-completions`、`openai-responses`、`anthropic-messages`）；`apiKey`、`headers` 等憑據只能寫整值環境變量引用。模型要接收圖片（例如 `workspace.view` 的圖片結果）須明寫 `input: ["text","image"]`，預設只有文字。
- 角色模型與頂層模型共用同一份求解階段准入次數（`maxModelCalls`）與已觀測 token 停止門檻（`maxObservableTokens`）。題後學習使用同一份配置的頂層 `model`，不讀 `agents`，預算也獨立（見下文「題後學習」）。
- 生效的各角色參數寫入 `state/run.json` 的 `agentOptions`，思考層級寫入 `thinkingLevels`（`configSha256` 也已涵蓋），可據此區分批次的兩組 run。
- 模型證據分三層，口徑不同、不互相回填：`configuredAgentModels`（`state/run.json`、`evidence/inventory.json`、timeline 的 `inventory` 事件）只表示運行設定宣告了哪些覆寫；`evidence/inventory.json` 的 `agents[].model` 原樣保留引擎列出的值；`evidence/admissions.json` 每筆准入的 `observedProvider`／`observedModel` 是准入當下 extension 回報的值（缺失記 `null`），不代表上游完成或計費。`progress.md` 的 `Model` 仍是頂層模型。

只對 `domain-solver` 關閉思考的範例片段（加在運行設定的頂層，不新增範例設定檔）。r20 對比後，使用 `volcano-plan/deepseek-v4.1-flash` 的批次建議關閉 `domain-solver` 思考；依據與未驗證範圍見[解題延遲與上下文成本](../docs/superpowers/specs/2026-11-04-design-v1-run-latency-and-context-cost.md) §3.2：

```json
"agents": {
  "domain-solver": { "model": "volcano-plan/deepseek-v4.1-flash#off" }
}
```

## 題後學習（profile 的 `learning` 欄位）

run 以 `completed`、`deadline`、`budget` 或 `error` 停止後，launcher 另啟一個不帶任何工具的受管 Pi Worker 整理經驗：每個待處理的 episode 最多兩次請求（整理、提煉）。它讀同一份 `pi.configPath` 配置的頂層 `model`，不套用 release profile 的模型逾時，也不讀 `agents`。預算由 profile 的 `learning.maxObservableTokens`／`wallClockMs` 獨立控制，`learning.enabled: false` 停用。

- 思考層級：頂層 `model` 寫了 `#level` 就照用；沒寫時，`reasoning: true` 的模型用 `high`，其他模型用 `off`。模型以 `thinkingLevelMap` 停用 `high`（`{"high": null}`）時必須明寫 `#level`，否則學習直接失敗、不送請求。實際使用的層級寫入 `evidence/learning.json` 的 `thinkingLevel`。
- 輸出上限：取模型的 `maxTokens`；未宣告時 Pi 登記預設值 16384（查不到已登記模型時才退回 8000）。上限低於 6000 時不送請求；剩餘學習預算不足時本次上限再收緊。
- 取樣參數：模型層的 `samplingParams`／`samplingParamsByThinkingLevel` 照常套用（例如 `pi.m1.example.json` 的 `temperature: 0.2`），`agents.<角色>.samplingParams` 不套用。
- 計量：學習預算只累計 input、output、reasoning tokens，快取讀寫 tokens 不計入。

## 投影內容（運行設定的 `context` 欄位）

release profile 可選的 `context` 欄位決定 host 注入給角色的上下文內容，依據見 [Recon 重設計](../docs/superpowers/specs/2026-10-29-design-v1-recon-redesign.md) §4「索引按需讀取」與 [V3 可靠性與知識發現](../docs/superpowers/specs/2026-12-13-design-v3-capability-activation-and-reliability.md) §2.2：

- `index`：`summary`（預設）只帶索引摘要與重複提示（`repeat_of`），完整步驟由 `ctf_recon_read` 讀取；`full` 帶完整步驟索引，與之前的行為相同。
- `workbook`：`true`（預設）注入題目工作簿；`false` 不注入，帶 `slot` 的 `ctf_recon_note` 一律拒絕，Recon 的普通 decision／handoff 不受影響。角色檔不隨設定切換。
- `methodIndex`／`priorSkills`／`skillReferences`／`offlineKnowledgeGuidance`：控制 Skill 目錄、參考檔送達與離線材料候選引導（皆預設 `true`；`methodIndex: false` 時同步停用候選引導）。

生效值寫入 `state/run.json` 的 `context`，可據此區分配對對照的兩組 run。省略整個欄位等於 `{"index": "summary", "workbook": true}`：

```json
"context": { "index": "full", "workbook": false }
```

## 模型可靠性與驗證策略（`budget` 欄位擴充）

`release-profile.schema.json` 的 `budget` 另支援以下 V3／V4 可選欄位（詳見 [V3 規格](../docs/superpowers/specs/2026-12-13-design-v3-capability-activation-and-reliability.md) §2.1 與 [V4 規格](../docs/superpowers/specs/2026-12-14-design-v4-delivery-and-empirical-verification.md) §2.4–2.5）：

- `modelRequestTimeoutMs`／`modelHeaderTimeoutMs`／`modelStreamIdleTimeoutMs`：單次模型請求總超時、首活動等待上限與串流靜默上限（毫秒）。
- `modelReasoningTimeoutMs`（`10000..2147483647`）：單次請求自首次推理活動起，只收到推理而沒有正文或工具輸出的上限；達到時記為 `model_stream_stalled`（`timeoutSource: reasoning_timeout`）。與 `modelRequestTimeoutMs` 同時設定時不得大於它。可單獨設定。
- `roleReasoningTimeoutMs`（角色名 → `10000..2147483647`）：按角色覆寫 `modelReasoningTimeoutMs`（可更高或更低），未列角色沿用它、未設定就不限；同樣的推理判定、`reasoning_timeout` 結算與子會話隔離。各值與 `modelRequestTimeoutMs` 同時設定時不得大於它；省略或 `{}` 等同未設定；單獨設定也會啟用模型可靠性護欄（`maxProviderRetries` 預設 `0`、`maxChildReliabilityStops` 預設 `2`）。
- `maxProviderRetries`（`0..10`）：單次請求容許的 provider 重試次數（設定任一模型超時而省略時預設 `0`）。
- `maxChildReliabilityStops`（`0..10`）：非 root 子會話遇模型超時／斷流／`provider_error` 時容許隔離中止並保留已落盤工件的次數上限（啟用任一模型可靠性欄位而省略時預設 `2`；設 `0` 停用隔離直接停全 run）。
- `requireVerification`（布林，預設 `false`）：設為 `true` 時一律拒絕 `oracle-first`，強制每題必經獨立 Verifier 實證檢驗後方可提交。

### 單輪牆鐘軟關閉（`budget.solverClosureAfterTurnMs`）

可選安全正整數毫秒（`1..9007199254740991`），省略即停用；詳見 [V6 規格](../docs/superpowers/specs/2026-12-14-design-v6-turn-wall-clock-closure-and-workbook-persistence.md) §2.1。domain-solver 單次執行自派發（或 `task_id` 續接）起算的牆鐘時間達門檻時進入 closure（觸發原因 `turn_wall_clock`），停止接納 `http.request`、`http.batch`、`job.run`、`callback.create` 等新探索工具，工作簿、發布與讀取類工具保持可用。判定順序為 `time_reserve` → `turn_wall_clock` → `turn_model_calls`，以首次實際觀測進入者為準，不論是否設定本欄位，准入與工具檢查都用同一順序（[V27 規格](../docs/superpowers/specs/2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3）；屬軟關閉，不中斷在途模型請求或工具，也不保證硬牆鐘封頂。進入當下即寫入 `solver.closure` 審計並計入 `closuresSinceReview`；`progress.jsonl` 只輸出有限數值的 `turnElapsedMs`／`closureAfterTurnMs`。`eval-*` 範例檔中只有 `eval-primary` 設定此欄位。

### 收束期准入上限（`budget.solverClosureGraceCalls`／`budget.solverClosureGraceMs`）

兩個可選整數，範圍分別為 `1..20` 次與 `1000..600000` 毫秒，各自省略即停用該項；沒有任何收束觸發條件時不起作用。domain-solver 進入 closure 後，host 在每次 `model.call` 准入時檢查，先達到任一上限者生效：該次准入被拒、子會話停止、父會話的等待釋放（背景派發另喚醒父會話一次）。首次觸發 closure 的那次呼叫照常准入且不計次；壓縮請求不消耗也不觸發次數上限，但仍受毫秒上限約束；只在准入時判斷，不中斷在途模型請求。已發布的工件與工作簿保留，審計為 `solver.closure.cap` 與 `solver.closure.cap.wake`，不計入 `maxChildReliabilityStops`。

### 軟檢查點交接（`budget.solverCheckpoint*`）

九個可選欄位，全部省略即停用；詳見 [V22 規格](../docs/superpowers/specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md) §3。以單次 domain-solver 執行（派發或 `task_id` 續接）為單位，任一觸發條件成立時，host 在狀態投影加入 `state.checkpoint`，提示角色寫工作簿後交回；不拒絕任何工具。多個條件同時成立時依下表順序固定第一個原因。

| 欄位 | 範圍 | 觸發原因／用途 |
| --- | --- | --- |
| `solverCheckpointAfterTurnMs` | `10000..3600000` | `turn_wall_clock`：自派發起的牆鐘毫秒 |
| `solverCheckpointAfterModelCalls` | `2..200` | `turn_model_calls`：primary 模型呼叫數，不含壓縮 |
| `solverCheckpointOnCompactionWithoutWorkbook` | 布林 | `post_compaction`：壓縮確認成功後，尚未寫工作簿或寫入後又有新實驗；成功寫入工作簿即解除（見下文）；`context.workbook: false` 時不生效 |
| `solverCheckpointHeavyReasoningStreak` | `1..20` | `heavy_reasoning_streak`：最近連續重推理步數 |
| `solverCheckpointHeavyReasoningTotalMs` | `30000..3600000` | `heavy_reasoning_total_ms`：重推理步的呼叫時長合計 |
| `heavyReasoningStepMs` | `10000..600000` | 單步推理時長門檻，達到即算重推理步 |
| `heavyReasoningStepTokens` | `1000..131072` | 單步推理 token 門檻，只採 provider 實際回報的用量 |
| `solverCheckpointGraceCalls` | `1..20` | 檢查點附於獲准入的 primary 請求後仍容許的 primary 呼叫數，超過即進入 closure（`checkpoint_grace_exhausted`） |
| `solverCheckpointGraceMs` | `10000..3600000` | 同上，改以呈現後的牆鐘毫秒計；與呼叫數寬限先到者生效 |

`solverCheckpointGraceCalls`／`solverCheckpointGraceMs` 需要呼叫數、牆鐘或壓縮觸發之一（壓縮觸發須為 `true`）；兩者都省略時只提醒、不升級。兩個重推理觸發都需要 `heavyReasoningStepMs` 或 `heavyReasoningStepTokens`。

`solverCheckpointGraceMs` 自檢查點首次附於獲准入的 primary 請求起算，尚未呈現不計時。到期在 `model.call` 准入、工具入口與投影判定；`post_compaction` 例外，只在 `model.call` 准入判定，讓同批工具（可能含解除它的 `recon.note`）先完成，代價是到期後最多多放行一批工具。跨越到期的那次 `model.call`（含壓縮）照常准入，不計入收束期次數。投影的 `state.checkpoint` 另帶取整分鐘的 `grace_remaining_min`；審計 `solver.closure` 由牆鐘觸發時帶 `graceMs`／`graceElapsedMs`，由呼叫數觸發時帶 `graceCalls`。

只有 `post_compaction` 可由落盤解除：同一 `domain-solver` 執行仍在進行、未進 closure 時成功寫入工作簿（任一槽位；拒寫、重播與其他角色的寫入不算），host 清除該檢查點與寬限計數並記 `solver.checkpoint.satisfied`，下一次投影不再帶 `state.checkpoint`。解除後照常依上表重新判定（例如已達呼叫數或牆鐘門檻會改以該原因重新成立），同一次壓縮不再觸發；之後沒有新實驗且未進 closure 就交回時，事實行仍帶 `checkpoint=post_compaction`。其餘原因不可逆，寬限用盡進入 closure。

審計事件為 `solver.checkpoint`、`solver.checkpoint.presented`、`solver.checkpoint.satisfied` 與 `model.heavy_reasoning`；`presented` 只表示投影已附於獲准入的請求，不代表模型已讀取。

`heavyReasoningStepTokens` 必須低於運行設定宣告的單次輸出上限才可能達到：`pi.volcano-plan.example.json` 宣告 `contextWindow` 128000、`maxTokens` 8000，門檻 6000 可達；批次以 `--context-limit 262144 --output-limit 32000` 覆寫時可沿用同一份 profile。

### 請求 body 分段寫入（`budget.allowHttpBodyPacing`）

可選布林，預設 `false`。設為 `true` 時 `http.request` 才接受 `body_pacing {chunk_bytes, interval_ms}`，且必須明寫 `deployment.mode: local-docker`，否則 launcher 拒絕啟動。限制由 host 執行：須有非空 body、`follow_redirects` 關閉、`chunk_bytes` 為 `1..65536`、`interval_ms` 為 `100..30000`、分成 2–60 段、預計時長不超過 45 秒且小於 `timeout_ms`；請求期限不因此延長。未結束的分段請求每題最多 1 個、每 run 最多 2 個，`http.batch` 一律不接受。進度帳本只記兩個整數。

## DeepSeek 官方 API

在倉庫根目錄的 `.env` 設置 `DEEPSEEK_API_KEY`（欄位範例見 `.env.example`）。launcher 從當前目錄讀取 `.env`，已有進程環境變量優先；密鑰只注入受管 Pi Worker 進程（求解與題後學習各啟一個），不寫入產品資產或 JSON 配置。`.env` 已被 Git 忽略。

Pi 配置以 `openai-completions` 連接 `https://api.deepseek.com`。該配置檔預設為 `deepseek/deepseek-flash`；切換 Pro 時將頂層 `model` 與 `agents.<角色>.model` 一併改為 `deepseek/deepseek-v4-pro`。思考內容透過 `reasoning_content` 在工具循環中傳遞（`requiresReasoningContentOnAssistantMessages`）。範例將單次輸出上限設為 8000 tokens，這是本地保守設定，不是服務商最大輸出能力；不填固定價格以免將時段價格誤記為實測成本。

launcher 預設已切到自訂火山 plan，使用 DeepSeek 要顯式傳 profile。取得題目、provider/model、批次與 token 預算的明確授權後，從倉庫根目錄執行：

```bash
npx tsx apps/launcher/src/launch.ts --profile config/release-profile.deepseek.example.json
npx tsx apps/launcher/src/launch.ts --profile config/release-profile.volcano-coding.example.json  # 火山 Ark Coding Plan
```

執行前按本批授權調整 profile 的題目與預算。範例數值不構成模型運行授權。

歷史紀錄：2026-10-29 以舊引擎做過最小真實驗證，結果只適用於舊引擎，不代表現行 Pi 引擎的行為已驗證。當時的鏈路是 OpenCode 1.19.3 → 產品 plugin → ControlService 的 `ctf_progress_read` → 工具結果回傳 → 模型準確返回僅存在於工具結果的 runId。兩次正常 API 請求共 1250 tokens（輸入 1203、輸出 47，包含 384 個快取輸入 tokens），總預算 5000，無重試。驗證使用隔離的精簡診斷提示、關閉思考模式、每次輸出上限 256，以及本地出站請求／預算限制；未改寫 OpenCode 的模型或工具循環。此結果不代表完整九角色求解、思考模式或解題能力驗收。

官方依據（2026-10-29 核對）：[首次調用 API](https://api-docs.deepseek.com/zh-cn/)、[模型細節](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。當前 API 名稱以首次調用與模型細節頁為準。

以下兩份是舊格式樣例，當前 loader 已拒絕其直連模型格式，保留作為拒絕用例（見 `tests/bootstrap/test-harness.test.ts`）：

- `release-profile.example.json`
- `release-profile.m1-bailian-deepseek-v4-flash.example.json`

模型配置一律使用 Pi 格式（求解與題後學習共用）；舊的 OpenCode 格式不再支援。不要重新啟用 JSON 動作協議。
