# Capability Activation & Reliability V3：運行時可靠性、離線知識發現與 L3 驗收準備設計

狀態（2026-12-14）：V3 已提交 `22613da`/`158a535`（r2 知識送達 4/4、3/4 工件命中、提交 0/4）；後段瓶頸已由 V4（`ddc6563`）解決並達 L3 雙臂 4/4 SOLVED，下表已同步。

本文件承接 [Capability Expansion V2](2026-12-13-design-v2-capability-expansion.md) 與 [自主求解能力增強 V1](2026-12-13-design-v1-autonomous-solving-capability-enhancement.md)，在不改動預設模型（DeepSeek V4.1）、不改動既有 5 活躍角色架構、不引入 RAG／向量資料庫、不調高 `method_index`（6,144 bytes）與 `skill_references`（24 KiB）上限、不放鬆容器隔離與安全邊界的前提下，將已具備工具與知識基礎的離線分析能力由 L1／L2（工程與工具就緒）推進至 L3 就緒（運行時可靠且能被 Agent 穩定發現與使用）。

## 1. 基線事實與已確認缺口

### 1.1 當前倉庫實測基線（HEAD `0c67244`）

- 活躍產品角色：1 主角色（`coordinator`）＋4 子角色（`domain-solver`、`engineer`、`verifier`、`recovery-critic`）；4 個冗餘角色（`intake`、`recon`、`reference`、`strategy`）維持停用。
- 知識資產：8 個已安裝 Skill，20 份參考檔；全庫 `method_index` 實測 `4,002 / 6,144` bytes（剩餘 `2,142` bytes）。三個非 Web 離線分析 Skill（`reverse-binary-analysis` `18,815` B、`misc-forensics-analysis` `18,281` B、`crypto-mathematics-analysis` `17,339` B）各自單獨全送均低於 `SKILL_REFERENCES_MAX_BYTES`（`24,576` B）。
- 工具說明與角色提示詞：29 支託管工具說明總長 `11,259 / 11,264` bytes（僅剩 5 bytes 餘量）；`domain-solver.md` `6,690 / 6,800` bytes。本期不新增工具、不擴張插件工具說明、不改寫產品角色提示詞。
- 工程測試與離線功能驗證基線：`npm test` 99 測試檔／1,449 測試全過；`tests/manual/capability-v2-check.mts` L1 `--self-test` 44/44 與隔離容器 L2（`ctf-tool-image:dev`，`--network none --cap-drop ALL --security-opt no-new-privileges`）30/30 主案例＋安全歸檔 6/6 子案例全過。
- OpenCode 執行期與 SDK 契約差異（實碼核對）：
  - 本機 OpenCode 二進位為 `1.19.3`。
  - `packages/opencode-bridge` 與 `apps/launcher` 使用 `@opencode-ai/sdk/v2`（提供 `ProviderConfig.options.{timeout, headerTimeout, chunkTimeout}`，其中 `headerTimeout` 與 `chunkTimeout` 預設均為 `300,000` ms，並提供 `session.status`、`session.abort`）。
  - `apps/opencode-plugin` 使用 `@opencode-ai/plugin`（其 `Hooks.event` 編譯期型別對齊 SDK v1 `Event`：含 `session.status`、`session.error`、`message.updated`、`message.part.updated`；而 OpenCode `1.19.3` 執行期串流分片另可能發出 SDK v2 新增的 `message.part.delta`，故插件須同時以編譯安全與執行期窄化方式相容兩者）。

### 1.2 MVP 1.1：模型請求生命週期核查表

核查範圍：`packages/opencode-bridge/src/server.ts`、`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、`apps/opencode-plugin/src/index.ts`、`apps/launcher/src/control-service.ts`、`apps/launcher/src/launch.ts`、`apps/launcher/src/progress-ledger.ts`，以及 V1 四題實跑（`eval-cap-enhance-v1-20261213-4web`）之結構化證據（`state/run.json`、`evidence/sessions.json`、`evidence/control-audit.json`、`configs/opencode.*.json`）。

| 生命週期階段 | 已存在機制 | 目前可觀測項目 | 已證實問題與實碼／日誌證據 | 目前未知（不可捏造） |
| --- | --- | --- | --- | --- |
| 1. Provider 配置載入 | `loadOpenCodeConfig` 檢查 adapter 白名單與 `{env:...}` 憑證；`startManagedOpenCode` 以 `OPENCODE_CONFIG_CONTENT` 啟動 `opencode serve`。 | `state/run.json` 記錄 `opencodeVersion`、`model`、`configSha256`。 | V1 四份 `opencode.*.json` 與 `config/opencode.volcano-plan.example.json` 均未設 `timeout`、`headerTimeout`、`chunkTimeout`；OpenCode 1.19.3 退回預設 300s header/chunk timeout。`releaseProfile.ts` 與 `release-profile.schema.json` 尚無單請求超時欄位。 | 上游 AI Gateway 內部連線池排隊或負載均衡策略。 |
| 2. 請求前准入（`chat.params`） | Plugin 經 loopback RPC 呼叫 `model.call`；`ControlService.admit` 檢查 run 停機、binding 到期、總呼叫數與已觀測 token 上限。 | `admissions.json` 與 `progress.jsonl` 記錄放行時刻、`admitNo`、`role`、`observedProvider`、`observedModel`、`maxOutputTokens`。 | 僅記錄放行時刻，未建立對應「單次請求完成／超時／失敗」配對紀錄，亦未關聯 `userMessageID` 與 `assistantMessageID`。 | 請求離開 OpenCode 後抵達上游伺服器之精確時間點。 |
| 3. 等待回應與串流進行中 | `launch.ts` 每 500 ms 輪詢 `client.session.status()` 與整體 `deadlineAt`。 | `launch.ts` 僅檢查 root 是否 `idle` 與整體 `deadlineMs`；`plugin.event` 僅處理 `session.compacted` 與 `part.type === 'tool'`。 | **核心問題 A**：`launch.ts` 對 `session.status.type === 'retry'` 完全視而不見，亦未監控單次請求等待超時或串流無進展；一旦 OpenCode 遇 300s 超時或錯誤進入背景自動重試，會一路耗盡 30 分鐘 deadline（V1 結構化審計確認單次 `model.call` 至下一事件間隔達 `974.2s`、`826.1s`、`429.3s`、`396.1s`，期間工具逾時數為 0）。 | 上游模型內部首次開始思考時間、收到 HTTP response headers 的精確時刻（OpenCode plugin 事件未單獨暴露 headers 到達事件）、伺服器側隱藏重試次數。 |
| 4. 請求完成、錯誤與取消 | `launch.ts` 僅支援整體 `deadlineMs` 與預算停止（L493 將所有非 `deadline` 的 `stopReason` 一律歸為 `budget_exceeded`）；結束時拉取 `session.messages` 寫入 `sessions.json`，並透過 `summarizeUsage` 統計 token。 | `sessions.json` 僅保留每個 session 最後一筆 `assistant.error` 與總計 `usage`；`run.json` 記錄 `status`（`completed`/`failed`/`budget_exceeded`/`deadline_exceeded`）與 `stopReason`。 | **核心問題 B**：`LaunchOptions` 無外部取消 `signal`；非 deadline 停止一律誤標為 `budget_exceeded`；`summarizeUsage` 僅檢查非負有限數，未過濾中止／失敗時引擎寫入的 `{0,0,0}` 占位值；單次請求耗時、重試次數與錯誤分類在 `progress.jsonl`／`run.json` 不可見。 | 被中途 abort 之請求在 Provider 端實際計費的未回報 token 數（依規則必須標記 `unavailable`／`null`，不得填 `0` 或估算）。 |

### 1.3 MVP 2.1：離線分析知識可用性矩陣

核查範圍：`apps/launcher/src/run-prep.ts`、`apps/launcher/src/intake-tools.ts`、`apps/launcher/src/method-index.ts`、`apps/launcher/src/control-service.ts`、`product/skills/{reverse-binary-analysis,misc-forensics-analysis,crypto-mathematics-analysis}/`。

| 離線 Skill（3 份參考檔） | 已安裝 | 可發現（現況） | 與材料相關性訊號（現況） | 送達通路（現況） | 模型實際使用訊號（現況） | 確認的工程斷層 |
| --- | --- | --- | --- | --- | --- | --- |
| `reverse-binary-analysis`（`binary-format-and-static-analysis`、`bytecode-and-firmware-unpacking`、`cross-arch-dynamic-observation`） | 是（`18,815` B） | 在 8-Skill 平鋪 `method_index` 中可見 | **缺失**：Coordinator `intake` 與 `challenge.list` 僅見 `{count, names}`，看不到魔術字節（ELF／PE／Mach-O／`.class`／`.pyc`／`ar`）或副檔名錯標。 | 支援 `load`／`dispatch`／`peer` 三觸發，單 Skill 全送 ≤ 24 KiB。 | 僅靠原生 `skill`／`read` 審計，無「已建議 vs 已送達 vs 已讀取」分層匯總；V1 實測純提示自載為 `0/4`。 | 材料客觀格式事實未投影為建議性離線候選；Coordinator 首輪無客觀事實可依據，`domain-solver` 進入時易忽略平鋪索引。 |
| `misc-forensics-analysis`（`file-format-and-encoding`、`archive-and-metadata-analysis`、`offline-log-and-pcap-analysis`） | 是（`18,281` B） | 在 8-Skill 平鋪 `method_index` 中可見 | **缺失**：看不到 ZIP／GZIP／TAR／7z／PNG／JPEG／GIF／PCAP 魔術字節、錯標副檔名、多層 Hex／Base64／URL／Unicode 編碼或時間線日誌特徵。 | 同上（單 Skill 全送 ≤ 24 KiB）。 | 同上。 | 同上；錯標副檔名（例如 `.txt` 實為 ZIP／ELF）或泛化檔名在首輪完全無識別線索。 |
| `crypto-mathematics-analysis`（`cryptographic-primitives`、`number-theory-and-modular-arithmetic`、`mathematical-computation-and-validation`） | 是（`17,339` B） | 在 8-Skill 平鋪 `method_index` 中可見 | **缺失**：離線純文字題面或參數檔中的 PEM 公鑰、Hash／HMAC／AES／RSA 參數與模運算／質數／同餘需求未提取為離線候選訊號。 | 同上（單 Skill 全送 ≤ 24 KiB）。 | 同上。 | 同上；且必須嚴格避免把普通簡單文字任務誤報為密碼學／數論候選。 |

## 2. 階段與 MVP 設計規格

### 2.1 Phase 1：模型請求可靠性與結構化觀測（MVP 1.2 – MVP 1.3）

#### 2.1.1 配置契約、計時器上限與透傳規則

在 `apps/cli/src/composition/releaseProfile.ts` 與 `config/release-profile.schema.json` 的 `budget` 物件新增四個**完全可選**欄位（省略時 100% 保留既有執行行為與舊測試相容性；計時器上限採 Node.js `setTimeout` 安全上限 `MAX_TIMER_MS = 2_147_483_647`，防止 32-bit 計時器溢位退化為 `1 ms`）：

- `modelRequestTimeoutMs?: number`：安全正整數 `1..2147483647`，單次模型請求整體等待上限（ms）。不接受 `false`。
- `modelHeaderTimeoutMs?: number`：安全正整數 `1..2147483647`，透傳至 OpenCode `headerTimeout` 之等待回應頭上限（ms）。不接受 `false`。若同時設 `modelRequestTimeoutMs`，必須滿足 `modelHeaderTimeoutMs <= modelRequestTimeoutMs`，否則於設定載入階段拒絕。
- `modelStreamIdleTimeoutMs?: number`：安全正整數 `1..2147483647`，串流無進展上限（ms），同時用於宿主活動看門狗與透傳至 OpenCode `chunkTimeout`。不接受 `false`。若同時設 `modelRequestTimeoutMs`，必須滿足 `modelStreamIdleTimeoutMs <= modelRequestTimeoutMs`，否則拒絕。
- `maxProviderRetries?: number`：安全整數 `0..10`，允許 OpenCode 單次請求進入 `retry` 狀態的最高重試次數。預設規則：**當任一 `model*TimeoutMs` 有設定且 `maxProviderRetries` 省略時，有效值為 `0`（預設可控失敗、不陷入隱性重試循環）**；當四個欄位皆省略時，有效值為 `null`（不啟用自動重試攔截以維持舊有契約測試零回歸）。

在 `packages/opencode-bridge/src/server.ts`：

- `assertProviderShape` 擴充校驗：`provider.<id>.options.{timeout, headerTimeout, chunkTimeout}` 若存在，必須為 `false` 或 `1..2147483647` 安全正整數，否則於啟動前拋出 `blocked_configuration`。
- 新增純函式 `applyModelReliabilityToConfig(config, reliability)`：回傳新設定複本，不修改傳入物件。規則：**凡 `profile.budget` 顯式設定的 `modelRequestTimeoutMs`／`modelHeaderTimeoutMs`／`modelStreamIdleTimeoutMs`，一律覆寫所有已宣告 provider 的 `options.timeout`／`options.headerTimeout`／`options.chunkTimeout`（包括覆寫 `opencode.json` 中原有的 `false` 或較大數值）**；未在 `profile.budget` 設定的項目維持 `opencode.json` 原值不變。

#### 2.1.2 執行期事件契約、配對與亂序防護、異常區分與取消路徑

新增獨立純邏輯模組 `apps/launcher/src/model-reliability.ts`，以最小接線接入 `apps/opencode-plugin/src/index.ts`、`apps/launcher/src/control-service.ts`、`apps/launcher/src/launch.ts` 與 `apps/launcher/src/progress-ledger.ts`：

1. **相容 SDK v1 型別與 OpenCode 1.19.3 執行期的事件觀測通道**：
   - `apps/opencode-plugin/src/index.ts` 的 `event({ event })` 保留現有 `@opencode-ai/plugin` v1 `Hooks` 簽名，在執行期以顯式屬性檢查非阻塞上報 `model.event`（fire-and-forget 並 `.catch(() => undefined)`，絕不阻塞串流、**絕不上報文字正文、推理正文、delta 內容或憑證**）：
     - `session.status`（SDK v1 `EventSessionStatus`）：取 `properties.sessionID` 與 `properties.status.type`（`'idle' | 'busy' | 'retry'`）；若為 `'retry'`，僅上報 `attempt`、`next` 與白名單分類後的錯誤碼／HTTP 狀態碼（不回顯任意錯誤原文）。
     - `session.error`（SDK v1 `EventSessionError`）：取 `properties.sessionID` 與 `properties.error` 的 `name`、`data.statusCode`、`data.isRetryable`。
     - `message.updated`（SDK v1 `EventMessageUpdated`，限 `properties.info.role === 'assistant'`）：取 `sessionID`、`id`（`assistantMessageID`）、`parentID`（`userMessageID`）、`time.created`、`time.completed`、`finish`、`error`（僅 `name`/`statusCode`/`isRetryable`）與 `tokens`。
     - `message.part.updated`（SDK v1 `EventMessagePartUpdated`）：
       - 若 `part.type === 'retry'`：立即上報 `{ kind: 'retry_part', sessionID, messageID: part.messageID, attempt, errorName, statusCode, isRetryable }`。
       - 其餘 `part.type`：按 `sessionID` 節流（至少間隔 200 ms）上報 `{ kind: 'stream_activity', sessionID, messageID: part.messageID, partType: part.type }`，只傳類型不傳正文。
     - `message.part.delta`（OpenCode 1.19.3 執行期事件，於 v1 union 外以執行期型別守衛 `(event as { type?: string; properties?: Record<string, unknown> })` 辨識）：僅讀 `properties.sessionID`、`properties.messageID` 與 `properties.field`，按 `sessionID` 共用 200 ms 節流桶上報 `{ kind: 'stream_activity', sessionID, messageID, partType: 'delta' }`，**絕不讀取或上報 `properties.delta` 內容**。
2. **准入配對與亂序／遲到事件處理規則**：
   - `ControlService.admit`（`model.call`）建立 `ModelCallTracker` 紀錄：`admitNo`、`sessionID`、`role`、`provider`、`model`、`userMessageID = body.messageID ?? null`、`assistantMessageID = null`、`startedAt = now`、`lastActivityAt = now`、`firstActivityAt = null`、`settled = false`。同一 `sessionID` 若仍有未結案的舊活躍紀錄，於新 `model.call` 放行前先將舊紀錄結案（若曾收到完成訊號為 `completed`，否則標為 `incomplete`）。
   - 事件配對順序：
     - `message.updated`（assistant）：優先比對 `assistantMessageID === info.id`；若無，則在同 `sessionID` 活躍紀錄中比對 `userMessageID === info.parentID`（若 `userMessageID` 為 `null` 且該活躍紀錄尚未綁定 `assistantMessageID`，才綁定至當前活躍紀錄）。若 `info.id` 已屬於歷史已結案紀錄，**僅允許在尚未有有效 usage 時補充合法已完成 usage 與 `finish`，絕不回退或改寫已確定的 `outcome`、`timeoutSource` 或 `endedAt`**；屬於不知名舊訊息且已有新活躍紀錄時直接忽略。
     - `stream_activity`：每個 `sessionID` 維護已見／已結案歷史訊息集合 `seenAssistantMessageIDs`（含所有歷史已綁定之 `assistantMessageID` 與 `userMessageID`）。僅在 `sessionID` 有活躍未結案紀錄、**且**（`tracker.assistantMessageID !== null ? tracker.assistantMessageID === event.messageID : (!event.messageID || !seenAssistantMessageIDs.has(event.messageID))`）時，才推進 `lastActivityAt = Math.max(tracker.lastActivityAt, now)` 與設定 `firstActivityAt ??= now`；凡屬於歷史訊息之遲到活動，即使當前紀錄尚未綁定 `assistantMessageID` 亦一律忽略。**特別聲明：`firstActivityAt` 僅代表宿主收到第一個 OpenCode 串流 part／delta 事件的時刻，絕不宣稱其等同於 HTTP response headers 到達時刻。**
     - `tool.before`／`tool.execute`：若同一 `sessionID` 存在未結案活躍模型呼叫，代表模型該回合已產出工具呼叫並離開等待階段，自動將該筆模型呼叫以 `outcome = 'completed'` 結案，避免長時間工具執行（例如 `job.run`）誤觸模型超時！
     - `session.status`（`idle`）或 `session.idle`：若該 `sessionID` 活躍模型呼叫無錯誤且非中止，結案為 `completed`。
3. **重試優先序與七類狀態／異常嚴格區分**：
   - **終止原因鎖定優先序（高 → 低，已鎖定即不可被後續事件覆寫）**：
     1. `user_cancelled`（`options.signal?.aborted`）
     2. `deadline`（`Date.now() >= deadlineAt`）
     3. `budget`（`maxSteps`／`maxObservableTokens`）
     4. `model_request_timeout`（活躍請求 `now - startedAt >= modelRequestTimeoutMs`）
     5. `model_stream_stalled`（活躍請求 `now - lastActivityAt >= modelStreamIdleTimeoutMs`，或 OpenCode 拋出串流／分片超時錯誤且宿主尚未因更高優先序終止）
     6. `provider_error`（OpenCode 回報 `ProviderAuthError`、`ApiError`、`ContextOverflowError`、`ContentFilterError`，或 `session.status.type === 'retry'`／`retry_part` 且 `attempt > maxProviderRetries` 且非上述超時／斷流引起；錯誤歸類至固定白名單 `auth | rate_limit | server_error | client_error | context_overflow | content_filter | output_length | network_or_timeout | aborted | unknown`）
     7. `error`（非 Provider 錯誤之本地啟動／RPC／檔案系統／SDK 異常，`finalFailureCategory = 'local_error'`）
   - 註：若活躍請求已先因 OpenCode 觸發 `timeout`／`chunkTimeout` 進入 `retry`（例如錯誤訊息／類別屬超時或中途斷流且已有 `firstActivityAt`），則在攔截該 `retry` 時依實際觸發條件精確歸為 `model_request_timeout` 或 `model_stream_stalled`（而非一律籠統標成 `provider_error`），且絕不允許重試次數超過 `maxProviderRetries`。
4. **取消路徑、阻塞 SDK 中止與完整終態映射（修正 `launch.ts` L493）**：
   - **`stopReason` → `status` 唯一映射表**（取代原本 `reason === 'deadline' ? 'deadline_exceeded' : 'budget_exceeded'`）：
     - `'completed'` → `status = 'completed'`（`code: 0`）
     - `'deadline'` → `status = 'deadline_exceeded'`（`code: 1`）
     - `'budget'` → `status = 'budget_exceeded'`（`code: 1`）
     - `'user_cancelled'` → `status = 'cancelled'`（`code: 1`）
     - `'model_request_timeout' | 'model_stream_stalled' | 'provider_error' | 'error'` → `status = 'failed'`（`code: 1`）
   - **啟動前取消（pre-start abort）**：`LaunchOptions` 新增可選 `signal?: AbortSignal`。在 `runLaunch` 進入 `prepareRun` 與 `startManagedOpenCode` 之前即檢查 `options.signal?.aborted`；若已中止，立即不啟動 OpenCode、關閉 RPC、若 `runDir` 尚未建立則不遺留空目錄（若已建立則寫出最小 `state/run.json` 標記 `status: 'cancelled', stopReason: 'user_cancelled'`），回傳 `{ code: 1, status: 'cancelled' }`。
   - **啟動中取消**：在 `startManagedOpenCode` 進行中，將外部 `options.signal` 轉發給啟動用 `startupController` 以立即中止啟動中的子程序；一旦 `startManagedOpenCode` 成功返回，立刻解除 `options.signal` 對 `startupController` 的直接 SIGTERM 轉發，改交由主迴圈執行優雅停止流程（避免直接殺死 `opencode serve` 造成無法 abort session 與寫出結構化證據）。
   - **主流程與清理期 SDK 呼叫之中止與有界限時**：建立 `loopController`，將 `options.signal`（若存在）與 `deadlineAt` 綁定至 `loopController`。不僅主迴圈中的 `delay(500, undefined, { signal: loopController.signal })`、`client.session.status`、`client.session.messages`、`control.checkBudget`，就連進入主迴圈前的 `client.app.agents`、`client.app.skills`、`client.session.create` 與 `client.session.promptAsync` 亦一律傳入 `loopController.signal`，確保在任何階段阻塞時呼叫取消皆能立即中止並轉入優雅停止流程。清理與證據導出階段（`stopAll` 內 `session.children`／`session.abort`、`descendants`、`session.status`、`session.get`、`session.messages`）則統一套用獨立於 `options.signal` 的單次有界限時（`AbortSignal.timeout(4000)`），防止清理期無限阻塞；若清理期 SDK 呼叫逾時則記錄對應錯誤事件並繼續完成 `closeCallbacks()`、`releaseToolContainers()`、`model-calls.json`／`run.json`／`progress.jsonl` 落盤、`engine.close()` 與 `rpc.close()`。
   - **Post-run learning 保護**：維持 `explicitStop: !['completed', 'deadline', 'budget', 'error'].includes(control.stopReason ?? '')`，因此 `user_cancelled`、`model_request_timeout`、`model_stream_stalled`、`provider_error` 皆自動跳過 post-run learning，不消耗額外請求。
   - **`progress-ledger.ts` 白名單擴充**：`STOP_REASONS` 新增 `'user_cancelled' | 'model_request_timeout' | 'model_stream_stalled' | 'provider_error'`；`RUN_STATUSES` 新增 `'cancelled'`；`safeDetail` 新增 `model.settled` 與 `model.retry` 白名單欄位投影（經 `redactProgressText` 脫敏，不輸出原始錯誤正文）。

#### 2.1.3 MVP 1.3：最小結構化可靠性觀測與用量保真契約

- **單一共用有效用量判準（排除未完成／中止之佔位零值）**：
  - 於 `apps/launcher/src/model-reliability.ts` 定義唯一共用判準 `isValidReportedUsage(info)`：`validTokens(info.tokens)` 為真，且若 `info.time?.completed === undefined || Boolean(info.error)`（未完成或帶有錯誤／中止）則要求 `input + output + reasoning > 0`（排除引擎在中止／失敗／未完成時寫入的 `{0,0,0}` 佔位值）；若訊息已無錯誤完成（`info.time?.completed !== undefined && !info.error`），則接受合法非負回報值（相容既有已完成零用量契約測試）。
  - `evidence/model-calls.json` 的單請求 `observedUsage`（結構 `{ availability: 'reported' | 'unavailable', input: number | null, output: number | null, reasoning: number | null }`）與 `apps/launcher/src/control-service.ts` 的 `summarizeUsage` **共用同一 `isValidReportedUsage(info)` 判準**：不符合判準時不升格為 `'reported'`，在 `model-calls.json` 記為 `availability: 'unavailable'` 與 `{ input: null, output: null, reasoning: null }`，在 `summarizeUsage` 維持 `availability: 'unavailable'`（除非另有其他符合判準之訊息）並標記 `incomplete = true`，絕不以佔位 `0` 或估算冒充真實用量。
- **`evidence/model-calls.json` 單請求欄位**：
  - `admitNo`、`sessionID`、`role`、`provider`、`model`、`userMessageID`、`assistantMessageID`
  - `startedAt`、`firstActivityAt`（收到首個 OpenCode 串流 part／delta 事件時刻，非 headers 時刻）、`endedAt`、`durationMs`
  - `outcome`（`'completed' | 'request_timeout' | 'stream_stalled' | 'provider_error' | 'cancelled' | 'deadline_exceeded' | 'budget_exceeded' | 'local_error' | 'incomplete'`）
  - `timeoutSource`（`'none' | 'overall_deadline' | 'request_timeout' | 'stream_idle_timeout' | 'provider_retry_limit'`）
  - `providerErrorClass`（白名單分類或 `null`）、`httpStatusCode`（整數或 `null`）、`retryAttempts`（非負整數）、`cancelled`（布林）、`observedUsage`。
- **`state/run.json` 精簡 `modelReliability` 摘要**：
  - `config`（effective `{ modelRequestTimeoutMs, modelHeaderTimeoutMs, modelStreamIdleTimeoutMs, maxProviderRetries }`）
  - `totalAdmittedCalls`、`completedCalls`、`failedCalls`、`cancelledCalls`、`retryObservedCalls`、`maxCallDurationMs`
  - `outcomeCounts`、`timeoutSourceCounts`、`providerErrorCounts`、`finalTaskState`、`finalFailureCategory`、`cancelled`。
- **明確不捏造聲明**：不輸出 `providerQueueMs`、`headersReceivedAt`、`modelFirstThinkingMs`、`upstreamInternalRetries` 等 OpenCode 公開介面無法確證之欄位。

#### 2.1.4 MVP 1.2 L2 受控 Mock Provider 7 情境驗收契約（`tests/manual/model-reliability-check.mts`）

以真實 OpenCode `1.19.3`（`startManagedOpenCode`）＋ 本地 loopback OpenAI-compatible Mock HTTP Server 執行端到端 `launch()`（0 真實模型呼叫、0 外部網路），每案皆須通過全部斷言，任何啟動失敗、逾時不中止、殘留子程序或證據缺損均為硬失敗（非零退出碼）：

| # | 情境 | Mock Provider 行為 | 配置上限（ms / retries） | 預期 `status` / `stopReason` / `finalFailureCategory` | 預期 `model-calls.json` 與次數／耗時／清理斷言 |
| --- | --- | --- | --- | --- | --- |
| 1 | `normal` | 立即回傳合法 SSE 串流與 `usage`（非零）並正常結束 | `request=6000, streamIdle=3000, deadline=15000, maxRetries=0` | `completed` / `completed` / `none` | `providerRequests === 1`；`outcome: 'completed'`、`timeoutSource: 'none'`、`observedUsage.availability === 'reported'`；`elapsedMs < 10000`；OpenCode 子程序已退出。 |
| 2 | `slow_normal` | 等待 `1200ms` 後分 3 次間隔 `400ms` 送出含非空 `delta.content` 之 SSE chunk 與非零 `usage` 並完成 | `request=6000, streamIdle=2000, deadline=15000, maxRetries=0` | `completed` / `completed` / `none` | `providerRequests === 1`；不被誤殺；`outcome: 'completed'`、`durationMs >= 1600`、`observedUsage.availability === 'reported'`；`runElapsedMs < 12000`（同時記錄含啟動之 `elapsedMs`）；OpenCode 子程序已退出且無殘留連線。 |
| 3 | `request_timeout` | 接受連線並每 `400ms` 送出含非空 `delta.content` 增量文字之 SSE data chunk（確保觸發 OpenCode 可觀測串流活動、不觸發 `streamIdle`），持續超過總上限 | `request=2000, streamIdle=1500, deadline=15000, maxRetries=0` | `failed` / `model_request_timeout` / `request_timeout` | `providerRequests === 1`（零隱性重試）；`outcome: 'request_timeout'`、`timeoutSource: 'request_timeout'`、`firstActivityAt !== null`；`runElapsedMs < 8000`（早於 15s deadline；同時記錄含啟動之 `elapsedMs`）；`observedUsage.availability === 'unavailable'`；OpenCode 子程序與連線完全關閉。 |
| 4 | `stream_stalled` | 立即回 200 SSE 並送出 1 個含非空 `delta.content` 之有效 chunk，之後保持 socket 開啟但完全靜默（不送任何 chunk 亦不關閉） | `request=10000, streamIdle=1500, deadline=15000, maxRetries=0` | `failed` / `model_stream_stalled` / `stream_stalled` | `providerRequests === 1`（零隱性重試）；`outcome: 'stream_stalled'`、`timeoutSource: 'stream_idle_timeout'`、`firstActivityAt !== null`；`runElapsedMs < 8000`（早於 10s request 與 15s deadline）；`observedUsage.availability === 'unavailable'`；OpenCode 子程序與連線完全關閉。 |
| 5 | `provider_error` | 立即回傳 HTTP `503` JSON 錯誤（可重試型上游錯誤） | `request=8000, streamIdle=4000, deadline=15000, maxRetries=0` | `failed` / `provider_error` / `provider_error` | `providerRequests === 1`（攔截 OpenCode 自動重試，禁止第 2 次請求）；`outcome: 'provider_error'`、`providerErrorClass: 'server_error'`、`httpStatusCode` 為 `503` 或 `null`（OpenCode `1.19.3` 針對重試 503 僅發 `session.status: retry` 而未暴露狀態碼，實作不偽造並記錄於 `interfaceGaps`）；`runElapsedMs < 8000`；`observedUsage.availability === 'unavailable'`；OpenCode 子程序已退出且無殘留連線。 |
| 6 | `user_cancel` | 接受連線並保持掛起；收到請求後 `500ms` 呼叫外部 `AbortController.abort()` | `request=10000, streamIdle=8000, deadline=15000, maxRetries=0` | `cancelled` / `user_cancelled` / `user_cancelled` | `providerRequests === 1`；`cancelled === true`、`outcome: 'cancelled'`、`observedUsage.availability === 'unavailable'`；從 abort 呼叫到 `launch()` 返回 `< 5000ms`；`state/run.json` 與 `evidence/model-calls.json` 完整落盤；OpenCode 子程序已退出且無殘留連線。 |
| 7 | `overall_deadline` | 接受連線並每 `400ms` 持續送出含非空 `delta.content` 之 SSE chunk（確保不觸發 `streamIdle`），超過總 `deadlineMs` | `request=12000, streamIdle=3000, deadline=4000, maxRetries=0` | `deadline_exceeded` / `deadline` / `overall_deadline` | `providerRequests === 1`（實測 OpenCode `1.19.3` 就緒至首發請求需約 `2.0–2.5s`，`deadline=4000` 確保請求在途且仍遠小於 `request=12000`）；`outcome: 'deadline_exceeded'`、`timeoutSource: 'overall_deadline'`、`firstActivityAt !== null`；`runElapsedMs < 8000`；`observedUsage.availability === 'unavailable'`；OpenCode 子程序與連線完全關閉。 |

### 2.2 Phase 2：離線材料事實知識候選引導與使用審計（MVP 2.2 – MVP 2.3）

> 版本註記（V29）：以下五項是現行程式的行為，本節其餘文字沒有寫明或寫法較舊，以此為準。
> (1) `methodIndex` 關閉時，離線知識候選一併停用。
> (2) 格式判斷較嚴：GZIP 要求 `1F 8B 08`；pcapng 另須在偏移 8 有位元組序標記；TAR 最後判斷；Base64 另要求行內無空白、大小寫並存，且含數字或 `+`、`/`、`=`。
> (3) 候選的檔名在呈現時先去敏，再重新套用 1,536 B 上限。
> (4) 每題前 16 個材料包含 `statement.md`。
> (5) `knowledge.signal` 審計事件記錄成功的原生 `skill` 呼叫名稱，以及獲准讀取的 Skill 檔案相對路徑，供 `usedSignals` 匯總。

#### 2.2.1 確定性離線材料事實探測器設計

新增純 TypeScript 模組 `apps/launcher/src/offline-knowledge-guidance.ts`（僅使用 Node 標準庫，零外部依賴、唯讀、不執行任何材料）：

1. **嚴格適用範圍與邊界**：
   - **僅針對三個已安裝的離線分析 Skill**：`reverse-binary-analysis`、`misc-forensics-analysis`、`crypto-mathematics-analysis`。
   - **永不推薦任何 Web／遠端利用 Skill**（如 `web-exploitation`、`web-cve-playbook`、`web-session-diagnosis`、`python-runtime-diagnosis`、`recon-investigation` 均不在本引導候選池內）。
   - **僅讀取有限前綴**：每題最多檢視前 `16` 個已釘選材料；每個檔案最多讀取前 `8,192` bytes（ZIP 僅可額外讀取檔尾最多 `8,192` bytes 以辨識 Central Directory 中是否含 `META-INF/` 或 `classes.dex`，絕不解壓、絕不執行）；`statement.md` 最多讀取前 `8,192` bytes。
2. **確定性事實規則（不按副檔名猜測，保留多領域，無法識別或簡單任務輸出空陣列）**：
   - **編譯二進位與靜態庫**（`reverse-binary-analysis` → `binary-format-and-static-analysis`）：
     - 魔術字節命中 ELF（`7F 45 4C 46`，辨識 ELF32／ELF64）、PE／MZ（`4D 5A` 且 `e_lfanew` 偏移指向 `PE\0\0`）、Mach-O（`CF FA ED FE`、`CE FA ED FE`、`FE ED FA CF`、`FE ED FA CE`）、`ar` 靜態庫（`21 3C 61 72 63 68 3E 0A`）。
   - **位元組碼與封裝格式**（`reverse-binary-analysis` → `bytecode-and-firmware-unpacking`）：
     - Java `.class`（`CA FE BA BE` 且 major version `45..70`）、Python `.pyc`（結構化 16-byte header 且符合 Python 3.x magic 範圍＋副檔名 `.pyc` 或有效 marshal code object 標記 `0xE3`／`0x63`）、ZIP 容器尾端 Central Directory 含 `META-INF/` 或 `classes.dex`（JAR／APK）。
   - **歸檔與圖片中繼資料**（`misc-forensics-analysis` → `archive-and-metadata-analysis`）：
     - ZIP（`50 4B 03 04`／`50 4B 05 06`）、GZIP（`1F 8B`）、TAR（偏移 257 為 `ustar`）、7z（`37 7A BC AF 27 1C`）、PNG（`89 50 4E 47 0D 0A 1A 0A`）、JPEG（`FF D8 FF`）、GIF（`47 49 46 38`）。
     - 若 ZIP 同時含 `META-INF/` 或 `classes.dex`，同時保留 `reverse-binary-analysis` 與 `misc-forensics-analysis` 候選（保留多領域，不硬選單一領域）。
     - 線上目標下只有普通 ZIP 命中的檔案不產生候選，見 [V26.3：線上目標下單一 ZIP 弱命中抑制](2026-12-24-design-v26-3-online-zip-guidance.md)。
   - **離線封包與時間線日誌**（`misc-forensics-analysis` → `offline-log-and-pcap-analysis`）：
     - libpcap（`D4 C3 B2 A1`、`A1 B2 C3 D4`、`4D 3C B2 A1`、`A1 B2 3C 4D`）或 pcapng（`0A 0D 0D 0A`）；或非 `statement.md` 文字檔內含 ≥ 3 行結構化時間戳（ISO-8601 或 syslog 格式）。
   - **顯式編碼文本**（`misc-forensics-analysis` → `file-format-and-encoding`）：
     - 非 `statement.md` 的純 ASCII 文本材料（去空白後長度 ≥ 24）：純偶數長 Hex（≥ 32 hex 字元且同時含數字與 `a-f` 排除純單字）、純 Base64（長度 ≥ 24、有效 Base64 字元集、4 的倍數或含 `=` 填充且排除純自然語言單字）、高密度 URL 百分比編碼（≥ 6 處 `%XX`）或 Unicode 轉義（≥ 4 處 `\uXXXX`）。
   - **副檔名錯標明確白名單（`extension_mismatch`）**：
     - 定義顯式預期類別對照表：純文字副檔名 `{.txt, .md, .log, .csv, .json, .xml, .yaml, .yml}`、圖片副檔名 `{.png, .jpg, .jpeg, .gif}`、歸檔副檔名 `{.zip, .gz, .tar, .tgz, .7z}`、封包副檔名 `{.pcap, .pcapng}`、執行檔副檔名 `{.elf, .exe, .dll, .so, .class, .pyc}`。
     - 當檔案魔術字節已確定真實類別，且其副檔名屬於上述顯式白名單之一但宣告類別與真實類別矛盾（例如 `.txt` 實為 ELF 或 ZIP；`.png` 實為 ZIP 或 ELF）時，標記 `extension_mismatch`，並同時納入 `misc-forensics-analysis` 的 `file-format-and-encoding`（若原候選不在 `misc-forensics-analysis`，保留雙領域候選）。通用無類型副檔名（如 `.bin`、`.dat`、無副檔名）**不視為錯標**，僅按真實魔術字節命中對應類別。
   - **離線密碼學原語與數論／數學計算任務**（`crypto-mathematics-analysis`）：
     - PEM 區塊標頭（`-----BEGIN (?:RSA |EC )?PUBLIC KEY-----`、`-----BEGIN CERTIFICATE-----`）或非 `statement.md` 參數檔／純離線（`target === null`）`statement.md` 同時出現顯式密碼原語詞彙（`RSA`、`AES`、`HMAC`、`SHA-256`、`SHA256`、`GCM`、`CBC`、`ECDSA`、`ciphertext`、`nonce`、`modulus`）與十六進位／大整數參數 → `cryptographic-primitives`。
     - 純離線（`target === null`）`statement.md` 或參數檔同時出現顯式數論／模運算詞彙（`mod`、`modulo`、`modular inverse`、`模逆`、`同餘`、`gcd`、`lcm`、`prime`、`質數`、`CRT`、`Euler`、`pow(`、`finite field`、`有限域`）與具體整數參數／運算式 → `number-theory-and-modular-arithmetic` 與 `mathematical-computation-and-validation`。
   - **嚴格不誤觸原則**：
     - 無法識別的隨機二進位位元組 → `[]`。
     - 簡單離線文字任務（無編碼／無歸檔／無二進位魔術字節／無密碼學原語或數論參數）→ `[]`。
     - 候選只輸出已安裝 Skill 與其確實存在的參考檔（依 `loadInstalledSkills` 交集過濾）。

#### 2.2.2 投影呈現、截斷順序、版本穩定性與容量邊界

- 在 `ContextSettings`（`apps/cli/src/composition/releaseProfile.ts` 與 `config/release-profile.schema.json`）新增可選 `offlineKnowledgeGuidance?: boolean`（未設定時經 `offlineKnowledgeGuidanceEnabled()` 預設視為 `true`，不更動 `DEFAULT_CONTEXT` 形狀以維持既有測試相容，同時允許測試與對照實驗顯式關閉）。
- 投影結構（僅在 `candidates.length > 0` 時出現；空候選時**完全省略該欄位**，對所有既有 Web／無候選測試零形狀變動）：
  ```json
  {
    "advisory": true,
    "note": "僅依離線材料客觀事實整理的建議候選；是否呼叫 skill 或 read 由你自行判斷，可完全忽略。",
    "candidates": [
      {
        "skill": "reverse-binary-analysis",
        "refs": ["binary-format-and-static-analysis"],
        "reasons": ["magic_elf64", "extension_mismatch"],
        "files": ["notes.txt"]
      }
    ]
  }
  ```
- **確定性容量上限與截斷順序**：
  - `OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES = 1536` bytes（UTF-8 `JSON.stringify` 嚴格上限）。
  - 候選依固定領域順序排列：`reverse-binary-analysis` → `misc-forensics-analysis` → `crypto-mathematics-analysis`（最多 3 條）。
  - 若序列化後超過 `1536` bytes，按確定性順序逐步縮減直到 `<= 1536` bytes：(1) 將各條目 `files` 由尾端縮減（每條目最少保留 1 個檔名，單檔名超過 64 字元截為 64 字元）；(2) 將各條目 `reasons` 由尾端縮減（最少保留 1 項）；(3) 由尾端移除整條候選；絕不破壞 JSON 或擴大 `method_index`（6,144 B）／`skill_references`（24 KiB）／插件說明（11,259 B）上限。
- **呈現位置與版本穩定性**：
  - Coordinator：於 `intake` 投影的每個 `challenges[i]` 中，僅在該題有非空離線候選時附加 `offline_knowledge_candidates`（自動納入既有 `intakeHash` 計算，版本穩定且不於無變更 delta 重送）。
  - `domain-solver`／`recon`：僅在非空時於首次完整投影（`!base`）與 `compacting` 重建時附加頂層 `offline_knowledge_candidates`，**且納入 `version` digest（與 `method_index` 同規則）**，確保 delta 投影永不重複發送，且空候選時不改變既有任何測試的 `version` 與 payload。
  - **嚴格不自動載入 `skill_references` 正文**：不繞過既有 `load`／`dispatch`／`peer` 觸發契約。

#### 2.2.3 MVP 2.3：知識送達與使用證據審計契約

- `context.presented` 審計記錄僅在該投影包含非空候選時新增白名單摘要：`offline_knowledge_candidates: { count, skills, refs, reasons }`（固定枚舉原因碼，無檔名或原文內容外洩）。
- 於 `apps/launcher/src/offline-knowledge-guidance.ts` 提供確定性審計匯總函式 `summarizeKnowledgeLifecycle(audit, installedSkills)`，將單次 run 審計嚴格分為四層：
  1. `installed`：已安裝 Skill 與參考檔總數及清單。
  2. `discovered`：是否呈現 `method_index`、以及 `offline_knowledge_candidates` 建議過的 `skills`／`refs` 去重集合。
  3. `delivered`：經 `context.presented.skill_references` 實際送達的去重 `files`、累計 `bytes`、`triggers`（`load`／`dispatch`／`peer`）。
  4. `usedSignals`：模型在運行期間發起原生 `skill` 呼叫成功的次數與名稱、以及對已安裝 Skill 參考檔路徑發起原生 `read` 的次數與檔名（明確附註 `note: 'tool_call_signal_only_not_proof_of_reasoning_use'`，嚴格禁止把「候選出現」或「正文送達」混充為「模型已使用」）。

### 2.3 Phase 3：V2 跨領域真實模型 L3 驗收準備與授權邊界（MVP 3.1 – MVP 3.4）

- **MVP 3.1（本期實作，零真實模型呼叫）**：新增 `tests/manual/capability-v3-l3-tasks.mts` 與契約測試 `tests/contract/capability-v3-l3-tasks.test.ts`，建立 4 個無害、自包含、離線可自動驗證的 L3 任務套件（`target: null`，零網路目標、零題庫名稱、零 Skill／工具／步驟暗示、零預期答案洩露）：
  1. `v3-l3-reverse`（Reverse）：純 TypeScript 確定性生成合法最小 ELF64 二進位產物 `module.bin`（含標準 ELF64 header、program/section headers、`.rodata` 轉換常數表與可辨識節區），要求分析檔案格式（架構、位元數）並依 `statement.md` 給定的純數值輸入與檔內轉換表計算確切十六進位摘要。
  2. `v3-l3-misc`（Misc／Forensics）：錯標副檔名檔案 `report.txt`（實為安全小 ZIP 歸檔，明確命中 `.txt` vs ZIP 魔術字節的 `extension_mismatch`），內含 Base64→Hex 雙層編碼的結構化時間線日誌與 PNG 註解中繼資料，要求識別真實格式、安全解析並輸出依時間線排序後的目標彙總值。
  3. `v3-l3-crypto`（Crypto／Math）：離線參數檔 `params.json`（含公開教學級大整數模逆元、同餘方程組與 HMAC-SHA256 測試向量參數），要求撰寫程式精確計算並反驗後輸出確切結果字串。
  4. `v3-l3-cross`（Cross-Domain）：**頂層並列三份離線材料**（`inspect.bin` 合法最小 ELF64 產物 ＋ `records.zip` 安全小 ZIP 歸檔內含編碼輸入 ＋ `modular.json` 顯式模運算參數檔）。由於三份材料並列於頂層，Phase 2 唯讀前綴探測器**在不解壓歸檔的前提下**即可天然同時命中 `reverse-binary-analysis`、`misc-forensics-analysis`、`crypto-mathematics-analysis` 三領域；任務分析仍須跨領域串聯（從 `inspect.bin` 讀取常數表、安全解包 `records.zip` 並解碼輸入、再結合 `modular.json` 計算並驗證最終摘要）。
- **嚴格防洩露、獨立驗證與授權防線**：
  - 四份任務 `statement.md` 僅描述分析目標、材料檔名與預期輸出格式，**絕不提及任何 Skill 名稱、參考檔名、工具名或解題步驟**。
  - 獨立驗證器函式 `verifyL3TaskResult(taskId, candidateText)` 依任務確定性種子以 Node 原生 `node:crypto`／`BigInt` 獨立重算預期結果並比對；預期答案**永不寫入任何材料檔、`statement.md` 或模型上下文**。
  - 提供三種模式：
    - `--self-test`（L1，零模型、零容器）：驗證 4 個任務生成、防暗示斷言、防答案洩露斷言、驗證器正例 PASS 與多組錯例 FAIL、以及與 Phase 2 離線知識候選引導的聯動（`v3-l3-reverse` 命中 `reverse-binary-analysis`、`v3-l3-misc` 命中 `misc-forensics-analysis` 且含 `extension_mismatch`、`v3-l3-crypto` 命中 `crypto-mathematics-analysis`、`v3-l3-cross` 同時保留全部三個離線 Skill）。
    - `--verify-container`（L2 必選驗收項，零模型、隔離 `ctf-tool-image:dev` `--network none`）：將生成的 4 份任務材料唯讀掛載至工具映像，驗證 `file`／`readelf`／`python3` 可直接正確解析生成之 ELF64、ZIP 與參數檔，不以 L1 冒充映像可解析證明。
    - `--prepare-dir <path>`（離線備料，零模型）：生成標準 `challenges.json` 與唯讀材料目錄。
    - `--run-live`（保留入口，預設拒絕）：必須顯式同時傳入 `--confirm-authorized`、`--opencode-config <path>`、`--model <provider/model>`（須與 config 之 `model` 嚴格一致）、`--tool-image <name>`、`--max-tokens <n>`（單題上限）、`--total-max-tokens <n>`（整批總上限，須 `>= max-tokens`）、`--deadline-ms <n>`，缺任一項或數值越界立即以非零退出碼拒絕；跨題執行採嚴格累計預算帳本：啟動每題前計算 `remainingTotalTokens = totalMaxTokens - cumulativeObservedTokens`，若 `remainingTotalTokens <= 0` 或任一先前題目之 `usageTotal.availability === 'unavailable'`（剩餘預算無法確證）則立即拒絕啟動後續題目並中止批次，否則將當題預算夾緊為 `Math.min(perTaskMaxTokens, remainingTotalTokens)`；**本期不執行 `--run-live`**。
- **MVP 3.2 – 3.4（待授權閘道）**：
  - 於 Phase 1 + Phase 2 + MVP 3.1 全部通過 L1／L2 工程驗收後，本階段主動停止，向使用者提交完整 L1／L2 報告並申請明確授權（4 項離線 L3 任務、環境、DeepSeek V4.1 `volcano-plan/volcengine/deepseek-v4.1-flash`、單題與總 token／時間預算），獲授權後方執行 MVP 3.2–3.4 與更新 13 項能力 L3 驗收矩陣。

## 3. MVP 任務拆解表

| 欄位 | T1（MVP 1.2–1.3：模型請求超時防護與結構化觀測） | T2（MVP 2.2–2.3：離線材料知識候選引導與使用審計） | T3（MVP 3.1：四項離線 L3 任務與獨立驗證器） |
| --- | --- | --- | --- |
| **任務編號** | `V3-P1-RELIABILITY` | `V3-P2-OFFLINE-GUIDANCE` | `V3-P3-L3-TASKS` |
| **對應現有實作** | `packages/opencode-bridge/src/server.ts`、`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、`apps/opencode-plugin/src/index.ts`、`apps/launcher/src/control-service.ts`、`apps/launcher/src/launch.ts`、`apps/launcher/src/progress-ledger.ts`。 | `apps/launcher/src/method-index.ts`、`apps/launcher/src/control-service.ts`、`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`。 | `tests/manual/capability-v2-check.mts`（無害樣本與獨立驗證原則）、`apps/launcher/src/run-prep.ts`（`challenges.json` 契約）。 |
| **已確認問題與證據** | V1 四題實跑（`eval-cap-enhance-v1-20261213-4web`）均未設 provider timeout，`model.call` 間隔達 396s–974s；`launch.ts` L493 將所有非 deadline 停止歸為 `budget_exceeded`，且未監控 `retry`／單請求超時／串流卡死，無外部取消；`summarizeUsage` 未過濾中止零值。 | V1 實測純提示自載 `0/4`；Coordinator `intake` 僅見檔名，無魔術字節／錯標副檔名／離線格式事實；審計未分層區分候選呈現、正文送達與模型讀取訊號。 | V2 目前僅驗證 L1／L2（30/30 工具案例），尚缺不含 Skill／工具暗示的 4 項標準 `launch()` 離線 L3 任務與獨立驗證器。 |
| **目標** | 建立可配置的單次請求與串流超時防護、快速失敗防隱性重試、啟動前與執行中可中止的使用者取消、修正終態映射與用量保真，並以受控 Mock Provider 驗證 7 大情境。 | 建立確定性、僅限離線分析材料事實的建議性知識候選引導（零強制、保留多領域、明確錯標白名單、不誤觸）與四層知識生命週期審計匯總，驗證 7 類合成材料情境。 | 產出 4 項無害、自包含、零提示／零答案洩露的離線 L3 任務（Reverse／Misc／Crypto／Cross-Domain 頂層並列多材料）與獨立宿主驗證器，完成 L1 自檢與 L2 容器解析驗證。 |
| **實作思路** | 新增 `apps/launcher/src/model-reliability.ts` 集中實作配對／亂序防護／錯誤白名單／用量保真；透傳 OpenCode 公開 `provider.options`（`budget` 覆寫 `false`，計時上限 `2^31-1`）；Plugin 相容 SDK v1 與 `message.part.delta` 轉發去敏 `model.event`；`launch.ts` 修正終態映射、支援 `signal` 與阻塞 SDK 中止，輸出 `model-calls.json`＋`run.json.modelReliability`。 | 新增 `apps/launcher/src/offline-knowledge-guidance.ts` 做有界前綴探測、顯式 `extension_mismatch` 白名單、確定性 `1536` B 截斷與 `summarizeKnowledgeLifecycle`；僅對三個離線 Skill 生成建議候選並納入 `intakeHash`／`version` 穩定摘要，空候選完全省略欄位。 | 新增 `tests/manual/capability-v3-l3-tasks.mts` 與契約測試 `tests/contract/capability-v3-l3-tasks.test.ts`，確定性生成合法 ELF64／錯標 `.txt`（實為 ZIP）／編碼日誌／模運算參數與頂層多材料跨域包；獨立驗證器重算比對；`--run-live` 強制核驗授權、模型與單題／總預算且本期不執行。 |
| **涉及元件** | `opencode-bridge`、`cli/releaseProfile`、`release-profile.schema.json`、`opencode-plugin`、`launcher`（`model-reliability.ts`、`control-service.ts`、`launch.ts`、`progress-ledger.ts`）、`tests/contract/model-reliability.test.ts`、`tests/manual/model-reliability-check.mts`。 | `apps/launcher/src/offline-knowledge-guidance.ts`、`apps/launcher/src/control-service.ts`、`tests/contract/offline-knowledge-guidance.test.ts`。 | `tests/manual/capability-v3-l3-tasks.mts`、`tests/contract/capability-v3-l3-tasks.test.ts`。 |
| **可復用能力** | OpenCode 1.19.3 原生 `provider.options`、`session.status`、`session.abort`、既有 `stopAll` 清理鏈、`ProgressLedger` 白名單脫敏、既有本地 OpenAI-compatible stub server 模式。 | 既有 `loadInstalledSkills`、`method_index` 6,144 B 格式化、`skill_references` 24 KiB 三觸發送達、`context.presented` 審計與 `intakeHash` 增量去重。 | 既有 `capability-v2-check.mts` 的無害樣本結構與獨立重算原則、`prepareRun` 的 `challenges.json` 契約、`offline-knowledge-guidance.ts` 的材料事實探測器。 |
| **驗證方式** | L1：`tests/contract/model-reliability.test.ts` 覆蓋 7 情境、設定與 `false` 覆寫／`2^31-1` 上限校驗、亂序事件、白名單脫敏、零值占位排除；L2：真實 OpenCode 1.19.3 ＋ 受控 Mock Provider 執行 `tests/manual/model-reliability-check.mts` 7/7 情境全過（逐案核對終態、請求次數、耗時上界與清理）。 | L1：`tests/contract/offline-knowledge-guidance.test.ts` 覆蓋 7 類合成材料、三類離線 Skill、零 Web 推薦、`extension_mismatch` 白名單、`1536` B 確定性截斷、空候選零變動、delta 不重送，以及 `summarizeKnowledgeLifecycle` 四層分開審計；全套 `npm test` 零回歸。 | L1：`tests/contract/capability-v3-l3-tasks.test.ts` 與 `--self-test` 驗證 4 任務生成、零提示／零答案洩露、正反驗證器、與 Phase 2 候選聯動、`--run-live` 未授權拒絕；L2：`--verify-container` 於隔離 `ctf-tool-image:dev` 驗證 4 任務材料可被真實工具解析（無模型）。 |
| **明確不做的內容** | 不自建模型請求迴圈、不 fork OpenCode、不加複雜重試框架、不捏造 `headersReceivedAt`／排隊／思考時間、不更換模型、不觸碰真實外部 Provider。 | 不改動 `product/` 提示詞或工具說明、不調高 6,144 B／24 KiB 上限、不自動預裝完整參考正文、不引導 Web／遠端攻擊 Skill、不引入向量資料庫或 RAG。 | 不在本期啟動真實模型（MVP 3.2–3.4 須另行授權）、不引入任何真實題庫題目或遠端服務、不向任務文字洩露 Skill／工具／步驟提示或預期答案。 |
| **停止條件** | L1 契約測試與 L2 真實 OpenCode 7/7 Mock Provider 情境全過，且既有全套測試零回歸。 | L1 7 類合成材料與四層審計契約測試全過，`method_index`（4,002 B）與插件說明（11,259 B）零膨脹，全套測試零回歸。 | 4 項任務 `--self-test`、`--verify-container` 與契約測試全過，確認 `--run-live` 未授權時拒絕啟動，停在授權請求門檻前。 |

## 4. 串行派單切分與驗證計畫

### 4.1 嚴格串行實作派單（避免共用檔案衝突）

本期三項實作均**不修改 `product/` 目錄下任何檔案**。因派單 1 與派單 2 皆須於 `apps/launcher/src/control-service.ts` 做最小接線，三張派單**嚴格串行交接（1 → 2 → 3），絕不並行修改同一檔案**：

1. **派單 1（`V3-P1-RELIABILITY`）**：完成 Phase 1 全量實作（並在 `releaseProfile.ts` 與 `release-profile.schema.json` 同步預留 `context.offlineKnowledgeGuidance` 布林欄位），通過 `npm run typecheck`、`tests/contract/model-reliability.test.ts`、既有回歸與 L2 真實 OpenCode `1.19.3` Mock Provider 腳本 `tests/manual/model-reliability-check.mts`（7/7 情境）。
2. **派單 2（`V3-P2-OFFLINE-GUIDANCE`，於派單 1 驗收通過後啟動）**：基於最新工作樹新增 `apps/launcher/src/offline-knowledge-guidance.ts`、於 `apps/launcher/src/control-service.ts` 接入離線候選投影與審計、新增 `tests/contract/offline-knowledge-guidance.test.ts`，通過 7 類合成材料、四層生命週期審計與全套 `npm test` 零回歸。
3. **派單 3（`V3-P3-L3-TASKS`，於派單 2 驗收通過後啟動）**：新增 `tests/manual/capability-v3-l3-tasks.mts` 與 `tests/contract/capability-v3-l3-tasks.test.ts`，通過 `--self-test`（L1）、`--verify-container`（L2 隔離工具映像材料解析，無模型）與全套契約測試。

### 4.2 驗收層次與誠實邊界

| 驗收層次 | 驗證項目 | 證明範圍 | 不證明範圍 |
| --- | --- | --- | --- |
| **L1（無模型確定性契約）** | `npm run typecheck`、`npm run build`、全套 `npm test`（含 `docs-lint.test.ts`、`repo-boundaries.test.ts`、`model-reliability.test.ts`、`offline-knowledge-guidance.test.ts`、`capability-v3-l3-tasks.test.ts`）與 `capability-v3-l3-tasks.mts --self-test` | 介面契約、設定校驗（含 `false` 覆寫與 `2^31-1` 上限）、亂序事件與狀態機邏輯、佔位零值排除、7 類材料事實探測、四層審計分離、4 任務零提示與正反驗證器、基線零回歸。 | 不證明工具映像能實際解析生成二進位，不證明真實上游 Provider 網路波動表現或真實模型自主決策品質。 |
| **L2（真實本地執行期／容器，零真實模型）** | `tests/manual/model-reliability-check.mts`（真實 OpenCode `1.19.3` ＋ 本地受控 Mock Provider 7/7 情境）＋ `tests/manual/capability-v3-l3-tasks.mts --verify-container`（隔離 `ctf-tool-image:dev` `--network none` 驗證 4 任務材料可解析） | 真實 OpenCode 執行期對單請求超時、串流卡死、503 重試攔截、使用者取消與整體 deadline 的端到端中止、清理與證據落盤；真實工具映像對 4 項離線任務合成材料之解析能力。 | 不證明真實 DeepSeek V4.1 延遲分佈、自主載入 Skill 意願或求解率。 |
| **L3（真實 DeepSeek V4.1，已授權單批實跑）** | 4 項無害離線任務（`v3-l3-reverse`、`v3-l3-misc`、`v3-l3-crypto`、`v3-l3-cross`）實跑（批次 `eval-cap-v3-l3-20261213-4offline`，`HEAD=22613da`，詳見 §5） | 實證 Phase 1 串流停滯可控中止（4/4，0 隱性重試、0 殘留）與 Phase 2 離線候選→Coordinator 點名送達（進入 Solver 之 3/3 題全數送達參考檔）；並證實 `v3-l3-reverse`／`v3-l3-misc` 已完成分析並提出候選。 | 0/4 完成可信提交（4 題均於 `60s` 上游停滯時因 `maxProviderRetries=0` 中止）；13 項能力 L3 端到端解出仍未成立，不以 L2 或 `proposed candidate` 冒充 L3 通過。 |

## 5. MVP 3.2–3.4 真實 DeepSeek V4.1 L3 實測結果與 13 項能力矩陣

### 5.1 授權實跑摘要（r1 與 r2 對照）

- **r1（`eval-cap-v3-l3-20261213-4offline`，`HEAD=22613da`）**：4 項無害離線任務串行；模型 `volcano-plan/volcengine/deepseek-v4.1-flash`（Coordinator 關思考、子角色開思考）；隔離 `ctf-tool-image:dev`（`--network none`）＋ OpenCode `1.19.3`；單題上限 `10m / 250K tok / 60 calls / 32 jobs`；可靠性設定 `120s / 60s / retries=0`；整批上限 `1M tok`。實測總耗時 `811.2s`、`152,563` tokens（`4/4 reported`）、送達參考檔 `3/4` 題（7 檔）、`4/4` 遇 `model_stream_stalled` 可控中止、可信完成 `0/4`。
- **r2（`eval-cap-v3-l3-20261213-4offline-r2`，`HEAD=158a535`，含 `step-start` 過濾）**：相同 4 項任務、模型與單題／整批預算；調整可靠性設定為有界恢復 `modelRequestTimeoutMs=180,000`、`modelStreamIdleTimeoutMs=90,000`、`maxProviderRetries=1`。實測總耗時 `1,922.4s`（32.0 分鐘）、`295,636` tokens（佔 1M 上限 `29.6%`，`4/4 reported`）、送達參考檔 **`4/4` 題（合計 10 檔，含跨域 4 檔並送 `24,343` B）**、`4/4` 均完成 `domain-solver` 求解並提出 `proposed candidate` 進入 `engineer`、獨立宿主驗證器核對落盤工件命中 **`3/4` 題 `EXACT_MATCH`**（`reverse`、`misc`、`cross`），但受後段 `engineer`/`verifier` 耗時與單請求超時／停滯影響，正式可信完成提交仍為 **`0/4`**。

| 任務（r2，`180s/90s/r=1`） | 終態 / `stopReason` | 耗時（s） | 呼叫數（正常中位數 / 最長） | 已觀測 Tokens | 推進里程碑 | 參考檔送達（`dispatch` / B） | 主動 `skill`/`read` | 獨立驗證器核對工件 / 正式提交 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `v3-l3-reverse` | `deadline_exceeded` / `deadline` | `607.2` | `23`（`16.2s` / `74.1s`） | `67,553` | 4 jobs；Solver 提出 `candidate` → Engineer 已 `package.published`（`candSize=719` 整檔未裁單行） | `1` 檔（`6,293` B） | `0` / `0` | 工件命中 `EXACT_MATCH`；package 候選 `format_mismatch` / 未提交 |
| `v3-l3-misc` | `deadline_exceeded` / `deadline` | `606.8` | `43`（`5.4s` / `98.8s`） | `111,558` | 9 jobs；Solver `100s` 提出 `candidate` → Engineer `package.published` → Verifier `recompute` 判 `verified`（`candidateEqual=true`），因 `undeclared dependencies unknown` 降級 `inconclusive` | `2` 檔（`12,305` B） | `0` / `0` | **package 候選（46 B）命中 `EXACT_MATCH`** / 未提交 |
| `v3-l3-crypto` | `failed` / `model_request_timeout` | `421.1` | `23`（`6.2s` / `49.4s`；#22 `180.5s`） | `59,582` | 4 jobs；Solver `188s` 提出 `candidate` → 已派 Engineer，第 22 筆達 `180.5s` 觸發 `request_timeout` | `3` 檔（`17,339` B） | `0` / `0` | 已發布工件未命中 / 未提交 |
| `v3-l3-cross` | `failed` / `model_stream_stalled` | `287.3` | `16`（`4.4s` / `68.3s`；#16 `94.9s`） | `56,943` | 2 jobs；Solver 僅 `124s` 提出 `candidate` → 已派 Engineer，第 16 筆達 `94.9s` 觸發 `stream_stalled` | **`4` 檔跨三領域（`24,343` B）** | `0` / `0` | **工件命中 `EXACT_MATCH`** / 未提交 |

### 5.2 實證發現與新定位的工程細節

1. **Phase 1 可靠性與 `step-start` 過濾實證生效**：r2 排除 `step-start` 後，各筆正常請求的 `firstActivityAt - startedAt` 準確反映真實上游首包活動時間（`1.0s–9.2s`）。放寬至 `180s / 90s` 後，68s–99s 的正常長思考回合不再被誤斬（4/4 題皆順利走出 `domain-solver`），同時真正超過 `180s`（`crypto` #22）或靜默超過 `90s`（`cross` #16）的異常請求仍被精準可控中止並完整清理，4/4 題 `usageTotal.availability === 'reported'` 且中止筆維持 `unavailable`/`null`。
2. **Phase 2 離線知識候選引導達成 4/4 全領域送達**：r2 全部 4 題均由 Coordinator 依 `offline_knowledge_candidates` 點名觸發 `dispatch` 送達（合計 10 份參考檔；`v3-l3-cross` 一次並送跨三領域 4 份核心檔共 `24,343` B ≤ `24,576` B 上限，零爆預算）。四層審計亦一致顯示模型主動 `skillCalls=0/4`、`referenceReads=0/4`，證實有效通路仍為宿主離線候選 → Coordinator 點名 → `dispatch` 送達。
3. **L3 端到端未交卷的真實瓶頸已定位在後段打包與驗證鏈（非離線求解本身）**：
   - `domain-solver` 在 3/4 題（`reverse`、`misc`、`cross`）已獨立算出經宿主驗證器確認 `EXACT_MATCH` 的正確答案；
   - 阻礙正式可信提交的三個工程／流程瓶頸分別為：(a) `engineer`＋`verifier` 後段多輪交接疊加上游波動，使總耗時超出 10 分鐘 deadline；(b) `v3-l3-reverse` 中 `engineer` 將 719 B 整檔而非精確答案區間打包為 `candidate`；(c) `v3-l3-misc` 中 `verifier` 已 `recompute` 確認 `verified` 與 `candidateEqual=true`，卻因 `undeclared dependencies unknown` 被機械降級為 `inconclusive`。

### 5.3 V2 十三項跨領域能力分層驗收矩陣（L1／L2／L3，依 V3 r1/r2 與 V4 雙臂對照更新）

> 註：V3 r2 暴露的後段交付瓶頸已由 [V4 交付鏈瘦身與實證驗證設計](2026-12-14-design-v4-delivery-and-empirical-verification.md)（`HEAD=ddc6563`）移除；下表 L3 欄位同步反映 V4 雙臂授權實跑結果（Arm A `requireVerification=false` 4/4 SOLVED `291.2s`；Arm B `requireVerification=true` 4/4 SOLVED `665.5s`）。

| 能力編號 | 領域與能力項目 | L1（契約／自檢） | L2（隔離工具映像實測） | L3（DeepSeek V4.1 實跑狀態與實證界線） |
| --- | --- | --- | --- | --- |
| **R1** | 二進位格式與節區識別（ELF／`file`／`readelf`） | 通過 | 通過（V2 + V3 容器 4/4） | **L3 雙臂通過（V4 `ddc6563`）**：`v3-l3-reverse` 於 Arm A（`59.7s`）與 Arm B（`184.2s`，Verifier `reproduce` `auto: true` `candidateEqual=true`）雙雙正式 SOLVED（對比 V3 r2 僅工件命中未提交）。 |
| **R2** | 靜態分析與常數／邏輯還原 | 通過 | 通過（V2 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：同 R1（雙臂皆精確打包並經裁判正式 SOLVED）。 |
| **R3** | 位元組碼與封裝解包（`.class`／`.pyc`／JAR／APK） | 通過 | 通過（V2 30/30） | **尚未驗證**：四項離線 L3 任務未覆蓋 `.class`/`.pyc`/APK，待後續專項任務驗證。 |
| **R4** | 跨架構動態觀察（QEMU／追蹤） | 通過 | 通過（V2 30/30） | **尚未驗證**：任務無需動態模擬執行，未達 L3 驗證。 |
| **M1** | 未知／錯標檔案格式識別 | 通過 | 通過（V2 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：`v3-l3-misc` 於 Arm A（`84.1s`）與 Arm B（`166.2s`，Verifier `reproduce` `exact` `candidateEqual=true`、零 `undeclared deps` 死鎖）雙雙正式 SOLVED。 |
| **M2** | 多層編碼還原（Base64／Hex／URL／Unicode） | 通過 | 通過（V2 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：同 M1。 |
| **M3** | 安全歸檔處理與限制檢查（ZIP／TAR／GZIP） | 通過 | 通過（V2 30/30 + 6/6 子案例 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：同 M1（並涵蓋 `v3-l3-cross` `records.zip` 雙臂 SOLVED）。 |
| **M4** | 圖片中繼資料與區塊檢查（PNG／JPEG） | 通過 | 通過（V2 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：同 M1。 |
| **M5** | 離線日誌時間線與封包擷取解析 | 通過 | 通過（V2 + V3 容器） | **時間線日誌 L3 雙臂通過（V4 `ddc6563`）；PCAP 尚未驗證**：`v3-l3-misc` 時間線日誌雙臂正式 SOLVED；PCAP 待後續覆蓋。 |
| **CR1** | 密碼學原語與標準向量核對（Hash／HMAC／對稱／公鑰） | 通過 | 通過（V2 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：`v3-l3-crypto` 於 Arm A（`76.1s`）與 Arm B（`117.7s`，Verifier `reproduce` 直接 **`verified->verified`**）雙雙正式 SOLVED（翻正 V3 r2 超時失敗）。 |
| **CR2** | 大整數與數論／模運算（模逆元／同餘／CRT） | 通過 | 通過（V2 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：`v3-l3-crypto`（CRT＋模逆元）與 `v3-l3-cross`（模冪）雙臂皆正式 SOLVED。 |
| **CR3** | 確定性數學計算與獨立反驗 | 通過 | 通過（V2 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：Arm B `v3-l3-crypto` 與 `v3-l3-cross` 均經獨立 Verifier 實證重現 `verified->verified` 並正式 SOLVED。 |
| **CR4** | 跨領域組合分析（Reverse＋Misc＋Crypto） | 通過 | 通過（V2 + V3 容器） | **L3 雙臂通過（V4 `ddc6563`）**：`v3-l3-cross` 於 Arm A（`71.3s`）與 Arm B（`197.4s`，並送 4 檔 `24,109` B、Verifier `reproduce` 直接 **`verified->verified`**）雙雙正式 SOLVED。 |
