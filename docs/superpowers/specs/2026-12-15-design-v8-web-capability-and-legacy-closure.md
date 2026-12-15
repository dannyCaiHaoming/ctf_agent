# Web Capability & Legacy Closure V8：工具通訊診斷、Critic 閉環與歷史文件同步設計

狀態（2026-12-15）：V8-1 至 V8-4 已全部落地並通過 L1（106 檔／1,731 測）與 L2 OpenCode `1.19.3`（8/8）全量驗收；L3 實跑須另行授權。

## 1. 背景與目標

本規格延續 [V6](2026-12-14-design-v6-turn-wall-clock-closure-and-workbook-persistence.md)、[V6.1](2026-12-14-design-v6-1-bg-isolation-wake-and-critic-dispatch.md) 與 [V7](2026-12-14-design-v7-workflow-governance-and-state-consistency.md)，在不更換預設求解模型（`volcano-plan/volcengine/deepseek-v4.1-flash`）、不放寬任何宿主安全邊界或 lint 基線的前提下，系統性清除跨輪未解 Web 題暴露的工程與工作流瓶頸，並補齊歷史設計文件的狀態同步：

1. **V8-1（受管通訊與觀測升級）**：
   - `callback.create` 擴充宣告式 TCP 分幀（`tcp_framing`）與 HTTP 同源多路由靜態回應表（`http_routes`），維持既有 Tier-1 靜態被動安全邊界與資源上限。
   - `http.request`／`http.batch` 在傳輸層 `connection reset`（`ECONNRESET`／`EPIPE`）保留結構化階段診斷（`phase`、`durationMs`、`bytesReceived` 與可選 `statusCode`），不洩漏請求或憑證內容。
   - 修正 `apps/opencode-plugin/src/index.ts:176` 將超過 200 字元的宿主拒絕提示整條回退為 `denied: control reply` 的缺口（調升整條回退上限至 `400` 字元，零工具說明基線調高）。
2. **V8-2（Recovery Critic 閉環強化）**：
   - 閉合歷史 r18 A4／A5：將同 run 適用當前活躍題目的精簡 `critic_history`（每題最新 4 筆，最終 JSON UTF-8 硬上限 `1,536` bytes）自動投影進 Recovery Critic 上下文，零新增持久化狀態、獨立於既定 `12,000` 字元工作簿配額。
   - 授予 Recovery Critic 去敏唯讀 `artifact.read` 能力（run 範圍限定於 `this.options.challenges` 已發布工件；文字先全量去敏再依 UTF-8 字元邊界分頁、二進位僅返固定安全摘要與中繼資料），維持零執行、零寫入、零分派與零標記已解不變量。
   - 保留 `WORKBOOK_TEXT_MAX=300` 等既定契約不變，由外層 400 字元錯誤透傳修正與角色簡潔寫作紀律消除重複拒寫摩擦。
3. **V8-3（通用方法論、主預算評估模板與報表對齊）**：
   - 修正 `product/skills/web-session-diagnosis/SKILL.md`（允許於 `--network none` 隔離 `job.run` 容器執行附件做本機差異重現，仍禁宿主執行）與 `product/opencode/agents/recovery-critic.md`（區分靜態分幀／路由回連與動態狀態協議缺口）。
   - 於既有 Web 參考檔補充純通用方法論段落（嚴格低於 `10,240` bytes／檔、零題名、零單題解法、`method_index` 零變動）。
   - 新增主預算評估範本 `config/release-profile.eval-primary.example.json`（`wallClockMs: 1800000`／`maxObservableTokens: 3000000` 為主上限，`maxToolJobs: 64`／`maxSteps: 300` 為寬鬆安全閥，省略 `solverClosureAfterModelCalls`、`solverClosureAfterTurnMs: 360000`、`180s/90s/r=1`、`maxChildReliabilityStops: 4`），不改動既有 `eval-baseline` 等範本。
   - 依唯讀稽核建議更新 `tests/manual/post-fix-verify.py`，並列呈現 `status`、`stopReason`、`solved`、`usage`（`availability`/`observableTokens`/`lowerBound`）與 `revision`（`commit`/`productDirty`/`configSha256`），嚴格使用閉集白名單與十六進位校驗。
4. **V8-4（歷史設計文件審計與狀態同步）**：
   - 審計並更新 `docs/superpowers/specs/` 下受 V4–V8 影響的既有設計檔與 [文檔索引](../README.md)（包含 V6.1 `run_56879917` 與 V7 `run_4df8909d` 授權 L3 結果、角色現況、Critic 閉環與工具診斷契約），嚴格通過 `docs-lint.test.ts` 與 `repo-boundaries.test.ts` 且零基線調高。

### 非目標（Non-Goals）

- 不更換或微調求解模型；不以提示詞堆疊代替工程契約修正。
- 不開放容器聯網、不引入動態腳本化回連伺服器、不開放 HTTP 3xx 重導向或自訂回應標頭。
- 不調高 `docs-lint-baseline.json`、`repo-boundaries` 或 `mvp2-plugin-descriptions`（總計 `<= 11,264` B、`domain-solver <= 6,800` B，必填片語原封保留）基線。
- 不向 `product/` 寫入任何題名、單題解法或環境私密資訊。
- 本規格不包含真實模型呼叫、靶機連線或 `git commit`/`push` 授權。

---

## 2. 工程規格詳述

### 2.1 V8-1A：`callback.create` 宣告式 TCP 分幀與 HTTP 靜態多路由

涉及檔案：`apps/launcher/src/callback-tools.ts`、`apps/launcher/src/control-service.ts`、`apps/opencode-plugin/src/index.ts`。

#### 2.1.1 宿主資源登記與 CallbackManager 配額預留之拒絕優先序

- `prepareSolver()`（`control-service.ts:2815`）負責登記宿主資源追蹤與建立既有目錄；`control-service.ts:3050–3055` 於 `execute()` 內先檢查 `allowCallbackRespond`（涵蓋 `responses` 與 `tcp_framing`）與 `allowCallbackHttpStatic`（涵蓋 `http_response` 與 `http_routes`），拒絕時直接拋出 `ControlDenied` 並由 `settleResource()` 結算，不進入 `CallbackManager.create()` 亦不消耗任何 manager 配額。
- `CallbackManager.create()` 內部固定拒絕優先序（皆在 `this.reserve()` 配額預留之前完成，失敗零配額消耗）：
  1. 服務狀態／政策／後端／`signal` 中止（`cancelled`、`callback unconfigured`、`callback prohibited`、`timeout`）。
  2. 頂層鍵閉集（僅 `protocol`、`label`、`responses`、`tcp_framing`、`http_response`、`http_routes`）與 `protocol`（`'http' | 'tcp'`）。
  3. HTTP 靜態設定：若出現 `http_response` 或 `http_routes`，先查 `this.httpStaticEnabled()`（否則 `callback http static disabled`），再查兩者互斥、`protocol === 'http'` 與各欄位／累計位元組校驗（違者 `argument`）。
  4. TCP 回應與分幀：若出現 `responses` 或 `tcp_framing`，確認 `protocol === 'tcp'`、`responses` 合法；`tcp_framing` 須與 `responses` 並存並通過閉集欄位校驗（違者 `argument`）。
  5. `label` 校驗與去敏。
  6. `this.reserve(binding)` 配額檢查與建立通道。

#### 2.1.2 TCP `tcp_framing`

- **啟用條件**：僅在 `protocol === 'tcp'`、同時提供 `responses`（1..8 段 base64、單段解碼 `<= 8,192` B、累計 `<= 32,768` B）且 `budget.allowCallbackRespond === true` 時接受。
  - 若 `allowCallbackRespond !== true` 而傳入 `responses` 或 `tcp_framing`，`control-service.ts` 一律拒絕 `ControlDenied('callback respond disabled')`。
  - 若 `tcp_framing` 用於 `protocol !== 'tcp'` 或未提供 `responses`，`CallbackManager.create()` 拋出 `CallbackRefused('argument')`。
  - 省略 `tcp_framing` 時行為與既有完全一致（每收到一次 TCP `data` 事件寫出下一段 `responses[replyIndex++]`）。
- **閉集欄位結構**：`tcp_framing` 須為普通物件（拒絕 `null`、陣列、非標準原型），僅接受以下五個可選鍵（未知鍵或型別錯誤一律 `CallbackRefused('argument')`，plugin `strictArgs['callback.create']` 巢狀同步封閉）：
  - `mode?: 'chunk' | 'delimiter' | 'byte_count'`（預設 `'chunk'`）。
  - `delimiter_base64?: string`：僅 `mode === 'delimiter'` 時允許且必填；嚴格比對 `CANONICAL_BASE64` 與往復編碼相等（`buf.toString('base64') === encoded`），解碼長度 `1..16` 位元組（編碼字串長度 `<= 24`）。其他 `mode` 出現此鍵即拒絕 `argument`。
  - `frame_bytes?: number`：僅 `mode === 'byte_count'` 時允許且必填；安全整數 `1..8192`。其他 `mode` 出現此鍵即拒絕 `argument`。
  - `send_first_on_connect?: boolean`（預設 `false`）：為 `true` 時，TCP 連線建立後立即呼叫 `socket.write(responses[0])` 並遞增 `replyIndex` 與 `responsesQueued`；後續收到客戶端分幀資料時再依序寫出 `responses[1..]`。
  - `close_after_last?: boolean`（預設 `false`）：為 `true` 時，一旦寫出最後一段回應（`replyIndex >= responses.length`，無論發生於 `send_first_on_connect` 或資料觸發後），立即呼叫 `socket.end()` 執行寫側半關閉，不呼叫 `socket.destroy()`，保留客戶端已送出的剩餘資料捕獲至對端結束或閒置逾時。
- **分幀、記憶體與逾時不變量**：
  - 既有 `CONNECTION_TIMEOUT_MS`（5,000 ms，`callback-tools.ts:481–500`）維持「單連線閒置逾時（`socket.setTimeout`）」語義（有收發活動會重設計時器，非總連線時間封頂），閒置觸發時以 `closeReason: 'timeout'` 結算並記錄已收位元組。
  - 接收位元組總量仍受既有 `MAX_EVENT_BYTES`（64 KiB）封頂：一旦 `totalReceived > MAX_EVENT_BYTES`，立即清空 `pending`、以 `closeReason: 'size_limit'` 結算並保存前 64 KiB（`bodyTruncated: true`），故連線私有 `pending` 緩衝區永不超過 `64 KiB`。
  - `delimiter` 模式於 `pending` 中掃描 `delimiter` 索引；每次命中即推進消費偏移並於 `replyIndex < responses.length` 時寫出 `responses[replyIndex++]`；一旦 `replyIndex >= responses.length`，立即釋放 `pending` 並停止掃描／寫出（單連線迴圈次數與送出段數皆受 `responses.length <= 8` 嚴格封頂）。
  - `byte_count` 模式每次未消費位元組達 `frame_bytes` 即扣除 `frame_bytes` 並寫出下一段回應，同樣於 `replyIndex >= responses.length` 立即停止。
  - `responsesQueued` 精準記錄實際呼叫 `socket.write()` 的次數；`RemoteHttpOastBackend` 不支援 TCP，維持 `CallbackRefused('argument')`。

#### 2.1.3 HTTP `http_routes`

- **啟用條件**：僅在 `protocol === 'http'` 且滿足既有 `http_response` 相同條件（`budget.allowCallbackHttpStatic === true`、`explicitDeploymentMode === 'local-docker'`、`deployment.callback.policy === 'allowed'`、`deployment.callback.backend === 'local-listener'`）時接受。
  - 未滿足條件時，`control-service.ts` 與 `CallbackManager.create()` 均拒絕 `callback http static disabled`。
  - `http_response` 與 `http_routes` **互斥**：兩者同時提供一律拒絕 `CallbackRefused('argument')`。
  - `protocol !== 'http'` 傳入 `http_routes` 一律拒絕 `CallbackRefused('argument')`。
- **閉集欄位結構與上限**：
  - `http_routes` 為非空陣列，長度 `1..8`（`MAX_STATIC_HTTP_ROUTES = 8`）。
  - 每筆路由須為普通物件，僅允許四個鍵：`path`（必填）、`status`（可選 `200 | 404`，預設 `200`）、`content_type`（可選，**沿用 `callback-tools.ts:911` 既有預設 `'application/octet-stream'`** 與 `STATIC_CONTENT_TYPE` 校驗）、`body_base64`（必填，沿用 `CANONICAL_BASE64` 與往復相等校驗）。
  - `path` 校驗規則：字串長度 `1..128`，符合 `/^\/[A-Za-z0-9._~/-]{0,127}$/`，禁止含 `//`、禁止含 `.` 或 `..` 路徑段（以 `/` 切分檢查）、禁止重複 `path`。
  - **累計位元組上限**：單筆路由解碼 `<= 65,536` B 且全部路由累計解碼總和 `<= 65,536` B（共用 `MAX_STATIC_HTTP_BODY_BYTES = 64 KiB`），維持單通道常駐記憶體上限不變。
- **匹配與回應語義**：
  - 既有 URL 解析 `match = /^\/([A-Za-z0-9_-]{8,128})(?:\/.*)?$/.exec(pathname)` 後，計算 `subPath = pathname.slice(1 + token.length) || '/'`（忽略查詢字串，不做額外 URL 解碼正規化）。
  - 僅進行 `subPath` 精確匹配：命中且 `channel.staticServes < MAX_STATIC_HTTP_SERVES_PER_CHANNEL`（50）時，遞增 `channel.staticServes` 並以該路由的 `status`、`content-type`、`x-content-type-options: nosniff`、`connection: close` 與 `content-length` 回應（無 3xx 重導向、無自訂標頭）。
  - 未命中任何路由，或 `channel.staticServes >= 50` 時，回傳空主體 `404` 且不遞增 `channel.staticServes`；入站 HTTP 事件仍照常寫入 `pushEvent` 供 `callback.poll` 讀取。
  - `CallbackAvailability.httpStatic` 語義維持布林不變；`CallbackChannelStat.staticServes` 共用統計 `http_response` 與 `http_routes`。

#### 2.1.4 Plugin Schema 與說明位元組約束

- `apps/opencode-plugin/src/index.ts` 的 `schemas['callback.create']` 與 `strictArgs['callback.create']` 同步新增可選 `tcp_framing` 與 `http_routes` 巢狀閉集 schema（`.strict()`）。
- 派單 1 精簡 `descriptions['callback.create']` 以涵蓋 `tcp_framing` 與 `http_routes`；派單 2 同步微調 `descriptions['artifact.read']` 標明 Recovery Critic 為去敏 UTF-8（`<= 8,192` B）或二進位摘要模式。
- 兩單均須嚴格維持 `tests/contract/mvp2-plugin-descriptions.test.ts` 既定常數（`TOTAL_MAX_BYTES = 11,264`、`DOMAIN_SOLVER_MAX_BYTES = 6,800`）與全部必填片語（`http_response`、`no redirects`、`unconfigured/prohibited`、`ref-looking`、`refused`、`nextCursor` 等）原封不動。

---

### 2.2 V8-1B：受管 HTTP `connection reset` 階段診斷與 Plugin 錯誤透傳

涉及檔案：`apps/launcher/src/http-tools.ts`、`apps/launcher/src/control-service.ts`、`apps/opencode-plugin/src/index.ts`、`tests/contract/v5-web-knowledge-and-closure-critic.test.ts`。

1. **階段追蹤與每跳隔離（`http-tools.ts`）**：
   - 新增匯出型別：
     ```ts
     export type HttpTransportPhase = 'connect' | 'write' | 'response_head' | 'response_body';
     export interface HttpTransportDiagnostics {
       phase: HttpTransportPhase;
       durationMs: number;
       bytesReceived: number;
       statusCode?: number;
     }
     ```
   - `HttpRefused` 建構子擴充為 `constructor(readonly code: string, readonly diagnostics?: HttpTransportDiagnostics)`（第二參數可選，100% 向下相容）。
   - 於 `send(input)` 內為**每一跳重新初始化**單調遞進狀態機（重導向後下一跳完全重置，永不殘留前一跳的 `statusCode` 或 `bytesReceived`）：
     - 初始 `phase = 'connect'`、`hopStartedAt = Date.now()`、`bytesReceived = 0`、`statusCode: number | undefined`、`settled = false`。
     - Socket 連線完成時：明文 HTTP 於 `socket` `connect`（或 `!socket.connecting`）；HTTPS 於 `socket` `secureConnect`（若已授權連線則立即），僅在 `phase === 'connect'` 時轉為 `'write'`。
     - `req.once('finish', ...)` 觸發時，僅在 `phase === 'connect' || phase === 'write'` 時轉為 `'response_head'`。
     - 進入回應回呼 `res => { ... }` 時轉為 `'response_body'`，記錄 `statusCode = typeof res.statusCode === 'number' ? res.statusCode : undefined`，每次 `res.on('data', chunk)` 累加 `bytesReceived += chunk.length`。
     - 競態保護：`req` 與 `res` 的錯誤回呼透過共用 `fail(err)` 守衛（首次終態生效，後續遲到事件忽略），封裝當下快照 `{ phase, durationMs: Math.max(0, Date.now() - hopStartedAt), bytesReceived, ...(statusCode !== undefined ? { statusCode } : {}) }`。
   - **取消／超時優先**：`request()` 的 `catch` 維持 `if (reason) throw reason;` 優先序（`http-tools.ts:335`），故外部取消或超時永不轉成 `connection reset`、永不附加診斷物件。僅在非中止且 `transportCode(error) === 'connection reset'` 時拋出 `new HttpRefused('connection reset', diagnostics)`。
   - 診斷物件嚴格只含閉集列舉與非負整數，永不含 URL、path、header、主體或憑證。
2. **宿主透傳、審計與既有測試同步（`control-service.ts`、`v5-web-knowledge-and-closure-critic.test.ts`）**：
   - `ControlDenied` 擴充允許 `code === 'connection reset'` 時使用 `hint`，格式固定為：
     `denied: connection reset. phase=<p> durationMs=<ms> bytesReceived=<n>[ status=<code>]`
     - 數值上界證明：`phase` 最長 `response_head`（13）、`durationMs` 最多 16 位整數、`bytesReceived` 受 `MAX_SAVED_BODY`（`4,194,304` B）或對端串流大小上限（安全整數最多 16 位）、`status` 最多 3 位數，總長上界 `<= 115` 字元（遠小於 plugin 400 字元上限）。
     - `auditMessage` 維持 `denied: connection reset` 不變，確保 `post-fix-verify.py`、`httpLedger` 與 `noteWebConnectionReset` 語義完全不變。
   - `http.request` 捕獲 `HttpRefused('connection reset', diagnostics)` 時：
     - 審計 `detail` 寫入 `JSON.stringify(error.diagnostics)`；`hint` 傳入上述固定格式摘要字串。
   - `http.batch` 捕獲單項 `HttpRefused('connection reset', diagnostics)` 時：
     - 回傳 `{ ok: false, error: 'connection reset', ...(error.diagnostics ? { transport: error.diagnostics } : {}) }`。
     - **既有測試同步（M1）**：`tests/contract/v5-web-knowledge-and-closure-critic.test.ts:568–577` 使用真實本機伺服器 `q.socket.destroy()`，須於派單 1 同單將 L575 更新為同時驗證 `ok: false`、`error: 'connection reset'` 與 `transport` 結構（保留原始案例、計數 `1`/`3`、`http_connection_reset` 門檻與取消／超時負例不削弱），另於新測試驗證無 `diagnostics` 之 `HttpRefused('connection reset')` 仍維持舊形狀 `{ ok: false, error: 'connection reset' }`。
3. **Plugin 錯誤整條回退上限調整（`apps/opencode-plugin/src/index.ts:176`）**：
   - 將 `typeof payload.error === 'string' && payload.error.length <= 200 ? payload.error : 'denied: control reply'` 調整為 `<= 400`。
   - 語義維持「整條核可或整條回退為 `'denied: control reply'`」（非截斷）：`<= 400` 字元的宿主結構化拒絕（含 `read path` 205 字元、`artifact source` 211 字元、`recon.note` 缺 `premises` 217 字元與 `connection reset` 診斷）可完整送達模型；`> 400` 字元或非字串仍整條回退為 `'denied: control reply'`（不宣稱任意多項超長錯誤必全數透傳）。

---

### 2.3 V8-2：Recovery Critic 閉環強化（`critic_history` 自動投影與去敏唯讀 `artifact.read`）

涉及檔案：`apps/launcher/src/progress-ledger.ts`（僅匯出既有常數 `CRITIC_HISTORY_MAX`）、`apps/launcher/src/artifact-tools.ts`、`apps/launcher/src/control-service.ts`、`apps/opencode-plugin/src/index.ts`（微調 `descriptions['artifact.read']`）；角色開關與提示詞於派單 3 啟用。

#### 2.3.1 `critic_history` 自動投影至 Recovery Critic 上下文（閉合 r18 A4／A5）

- **退化與適用邊界**：
  - 當 `experienceStore` 缺席或 `contextSettings().workbook === false` 時，`prepareContext()`（`control-service.ts:1868`）維持原樣直接回傳 `{}`，不投遞 `critic_history`（與 V5 `criticWeb` 退化路徑一致）。
  - 僅於 `prepareCoordinatorContext()` 且 `binding.role === 'recovery-critic'` 時建構 `critic_history`；Coordinator 永不收到此欄位。
  - 從 `this.audit` 篩選 `allow === true && op === 'progress.note' && role === 'recovery-critic'` 且依 `criticReviewApplies` 適用於本次投影活躍題目集合（含無指定 `challenge` 的舊格式筆記）之紀錄；按題各自保留最新 `CRITIC_HISTORY_MAX`（4）筆（無 `challenge` 共用一桶最新 4 筆），合併後依 `seq` 遞增排序。若篩選結果為空則完全省略 `critic_history` 鍵。
- **條目形狀與雙重去敏**：
  - 每筆條目包含：
    ```ts
    interface CriticHistoryProjectionEntry {
      seq: number;
      challenge?: string;
      stage: string;
      route: string;
      summary: string;            // 呈現時再經 clean() 去敏並按 Unicode code point 截斷 <= 160 字元
      reviewed_ids?: number[];    // 既有正整數陣列
      required_checks?: string[]; // 呈現時逐條經 clean() 去敏並截斷 <= 120 字元（<= 3 條）
    }
    ```
  - 所有文字欄位均於呈現當下再通過 `clean()`（`store.clean` + `redactProgressText(..., this.options.redactions)`），確保後加入的 run secrets 必被遮罩。
- **嚴格 JSON UTF-8 位元組上限（獨立於 12K 工作簿）**：
  - `CRITIC_HISTORY_MAX_BYTES = 1_536`，一律以**最終 JSON 序列化後之 UTF-8 位元組長度** `Buffer.byteLength(JSON.stringify(entries), 'utf8')` 衡量（涵蓋多位元組字元與 JSON 跳脫膨脹）。
  - 超限時之確定性裁剪順序：
    1. 當 `entries.length > 1` 時自最舊條目（索引 0）依序移除，直至 `<= 1,536` B 或僅餘最新 1 筆。
    2. 若單筆仍超過 `1,536` B，先自 `required_checks` 尾端逐條移除（移除後為空則省略該鍵）；再若仍超限，自 `reviewed_ids` 尾端逐項移除（為空則省略該鍵）；最後按 Unicode code point 逐步縮短 `summary`（加 `…`，不拆分代理對）直至嚴格 `<= 1,536` B。
  - 此欄位與 `workbook` 並列為頂層欄位，獨立不佔 `CRITIC_MAX_CHARS = 12,000` 配額；壓力測試須分別驗證 `JSON.stringify(payload.workbook).length <= 12000` 與 `Buffer.byteLength(JSON.stringify(payload.critic_history), 'utf8') <= 1536`。
- **版本雜湊、Delta 與 Compaction 語義**（完全對齊 V5 `criticWeb` 模式）：
  - `criticHistoryHash = criticHistory ? digest(criticHistory) : undefined`。
  - 僅在 `criticHistoryHash` 非空時納入 `version` 雜湊與 `coordinatorBases` 紀錄（既有 0 Critic 筆記測試之 `version` 零變動）。
  - 全部投影分支明訂：
    - 僅 `critic_history` 變更且有已知 `base`（非 `compacting`）→ `mode: 'delta'` 附帶 `critic_history`（不重複未變動的 `workbook`）。
    - `critic_history` 由有變無（`criticHistoryChanged && !criticHistory`）→ 退回 `mode: 'full'`（避免 delta 無法表達鍵消失）。
    - 未知 `visibleVersion` 或 `placement === 'compacting'` → `mode: 'full'` 附帶完整 `workbook` 與現行 `critic_history`（若非空）。
    - 無變更且非 `compacting` → `{ version, unchanged: true }`。
  - `context.presented` 審計 `detail` 僅於送出時附加純計數 `critic_history_count: criticHistory.length`（零原文進審計）。

#### 2.3.2 Recovery Critic 去敏唯讀 `artifact.read`

- **角色授權與型別收窄（M4、M5）**：
  - `checkSolver(binding, name)` 僅放行 `name === 'artifact.read' && binding.role === 'recovery-critic'`（免 `binding.challengeId`）；其餘全部 `SOLVER_TOOLS`（含 `http.request`、`http.batch`、`job.*`、`workspace.*`、`callback.*`、`artifact.publish`、`package.*`、`verification.report`）維持嚴格要求 `CHALLENGE_ROLES` 與非空 `binding.challengeId`。
  - `Resource.challengeId` 型別改為 `string | undefined`（僅 `recovery-critic` 的 `artifact.read` 為 `undefined`）；`prepareSolver()` 對該分支跳過 `this.roots(binding)` 與工作區目錄建立；`settleResource()`（`control-service.ts:3112`）於呼叫 `this.httpLedger.settled(...)` 前明確收窄 `&& resource.challengeId`（HTTP 資源仍保證綁題），並以 `npm run typecheck` 與無題 Critic 結算測試雙重驗證。
- **可信跨題授權集合（M4）**：
  - `recovery-critic` 為 run scope 角色（無單一 `binding.challengeId`），其可信題目白名單定義為當前 run 由宿主載入的題目集合 `allowedChallenges = new Set((this.options.challenges ?? []).map(c => c.id))`。
  - 於 `ArtifactPublisher`（`apps/launcher/src/artifact-tools.ts`）新增 `bytesForRun(run: string, ref: unknown, allowedChallenges: ReadonlySet<string>)`：
    - 若 `allowedChallenges.size === 0` 或 `ref` 不存在、或 `record.source.run !== run`、或 `!allowedChallenges.has(record.source.challenge)`，一律拋出 `WorkspaceRefused('artifact source')`（fail closed）。
    - 經既有 `snapshotFile(dir, ['<ref>.bin'])` 完整檢驗 `O_NOFOLLOW`、祖先目錄身分、檔案長度與 `sha256` 後回傳 `{ bytes, record: this.public(record), challenge: record.source.challenge }`。
  - Critic 可讀取同一 run 下 `this.options.challenges` 任一題之已發布工件（與其 run scope 工作簿一致），回傳載荷附帶 `challenge` 欄位；其他 run 或未列入 `this.options.challenges` 的題目工件一律拒絕 `artifact source`。
- **全量去敏、二進位安全摘要與 UTF-8 邊界分頁（M3）**：
  - 參數閉集僅接受 `{ ref, cursor? }`（未知鍵或非法 `cursor` 正則 `/^\d{1,15}$/` 一律拒絕 `artifact source`）。
  - **二進位判別與零原始位元組摘要（M3）**：
    - 若 `bytes` 含 NUL 位元組（`0x00`），或經 `new TextDecoder('utf-8', { fatal: true }).decode(bytes)` 失敗，或（`bytes.length > 0` 且非列印控制字元比例 `> 30%`，排除 `\t`/`\n`/`\r`）即判為二進位：
    - 嚴禁呼叫 `previewTextOrHex` 或輸出任何原始位元組／前綴 hex（避免憑證或旗標前綴逃逸遮罩）。
    - 若 `cursor` 非缺省且非 `'0'`，拒絕 `WorkspaceRefused('artifact source')`。
    - 僅回傳固定安全摘要與中繼資料：
      `{ ...record, challenge, encoding: 'summary', sanitized: true, binary: true, summary: 'binary artifact omitted for recovery-critic (read-only sanitized view)', offset: 0, nextCursor: null, done: true }`。
  - **文字工件（先全量去敏、再 UTF-8 邊界對齊分頁）**：
    1. 對完整 `bytes`（`snapshotFile` 已保證 `<= 1 MiB`）執行 `utf8` 解碼，再通過獨立純函式 `sanitizeCriticArtifactText(text, store, this.options.redactions)`：
       - 若 `store` 存在，先執行 `String(store.clean(text))`。
       - 無論 `store` 是否存在，必執行 `redactProgressText(..., redactions)` 並強制正規遮罩 `(?:flag|ctf)\{[^}\r\n]*\}` → `<redacted-flag>`、`Bearer`/`Basic` 憑證 → `<redacted-auth>` 與常見憑證鍵值對（`cookie`/`password`/`secret`/`api_key`/`access_token`）→ `<redacted>`。
    2. 轉為 `cleanedBuf = Buffer.from(cleaned, 'utf8')` 後執行分頁（單頁上限 `CRITIC_ARTIFACT_PAGE_BYTES = 8_192`）：
       - `offset = Number(cursor ?? '0')`；若 `offset > cleanedBuf.length` 或（`offset < cleanedBuf.length && (cleanedBuf[offset]! & 0xc0) === 0x80`，即落於多位元組 UTF-8 續接位元組中段），一律拒絕 `WorkspaceRefused('artifact source')`。
       - 若 `offset === cleanedBuf.length`，回傳 `data: ''`, `nextCursor: null`, `done: true`（空檔或 EOF）。
       - 否則令 `end = Math.min(offset + 8192, cleanedBuf.length)`；若 `end < cleanedBuf.length`，向前微調 `while (end > offset && (cleanedBuf[end]! & 0xc0) === 0x80) end--;`（因 UTF-8 單字元最長 4 位元組且頁寬 `8192 >= 4`，必滿足 `end > offset` 且 `end` 必位於完整 code point 邊界）。
       - 回傳 `{ ...record, challenge, encoding: 'utf8', sanitized: true, binary: false, data: cleanedBuf.subarray(offset, end).toString('utf8'), cleanedBytes: cleanedBuf.length, offset, nextCursor: end < cleanedBuf.length ? String(end) : null, done: end === cleanedBuf.length }`。
    3. 因全量去敏先於分頁，任何橫跨 8 KiB 分頁邊界的密鑰或 `flag{...}` 皆無法切開繞過。

---

### 2.4 V8-3：產品規則修正、通用方法論、主預算範本與報表對齊

1. **產品規則與角色提示詞對齊（派單 3，含對應設定契約測試）**：
   - `product/opencode/opencode.json` 與 `tests/contract/opencode-config.test.ts:36` 同步將 `recovery-critic` 授權清單更新為 `['ctf_progress_read', 'ctf_progress_note', 'ctf_artifact_read']`（其餘角色與禁止規則不變）。
   - `product/opencode/agents/recovery-critic.md`：
     - 補充可使用 `ctf_artifact_read` 抽查工作簿 `evidence_refs` 對應的去敏工件正文，核對 Solver 摘要與實際輸出是否一致。
     - 補充上下文已自動附帶 `critic_history`，避免重複提出同一建議。
     - 修正 L27：區分受管靜態回連能力（含 `tcp_framing` 靜態分幀與 `http_routes` 靜態多路由）與超出靜態回連能力的動態／有狀態協議互動（後者屬實質 `harness_contract` 缺口，不可壓制）。
   - `product/opencode/agents/domain-solver.md`：
     - 補充 `callback.create` 宣告式 `tcp_framing` 與 `http_routes` 用法提示。
     - 補充 `http.request`／`http.batch` 遇 `connection reset` 時善用 `phase`／`durationMs`／`bytesReceived` 做差異判別，並可於 `--network none` 隔離 `job.run` 容器重現附件服務行為。
     - 強化工作簿簡潔紀律（`text <= 300`、`scope <= 160`、`test <= 200`、`premises[].statement <= 80`，長輸出放 `work/` 並 `artifact.publish`）。
   - `product/skills/web-session-diagnosis/SKILL.md:21`：
     - 將過度寬泛的「不要執行附件」改為「禁止在宿主執行未信任附件；允許在 `--network none` 隔離的 `job.run` 容器內執行題目附件以進行本機差異重現與行為比對」。
2. **通用 Web 參考檔補強（嚴格 `<= 10,240` B／檔、零題名、零單題解法）**：
   - `product/skills/web-session-diagnosis/references/source-version-and-behavior-comparison.md`（現 `3,790` B，增補後須 `<= 8,500` B）：新增「受管 HTTP `connection reset` 階段判別與本機隔離重現」與「磁碟寫入與執行期重載／快取生效判別」兩節通用方法。
   - `product/skills/web-exploitation/references/ssrf-and-http-parsing.md`（現 `7,497` B，增補後須 `<= 9,600` B）：新增「受管靜態分幀（`tcp_framing`）與多路由回連（`http_routes`）邊界」一節通用方法。
   - 不新增檔案、不更動任何 Skill 檔名與 `method_index`（維持 `4,002 / 6,144` B）。
3. **主預算評估範本（`config/release-profile.eval-primary.example.json` + `config/README.md`，M2）**：
   - 不修改既有的 `eval-baseline`、`eval-smoke`、`eval-standard`、`eval-long`。
   - 新增 `config/release-profile.eval-primary.example.json`（鍵名嚴格符合 `config/release-profile.schema.json` 與 `apps/cli/src/composition/releaseProfile.ts`）：
     - `profileId`: `"eval-primary-local-docker"`
     - `budget`: `wallClockMs: 1800000`, `maxObservableTokens: 3000000`, `maxSteps: 300`, `maxToolJobs: 64`, `solverClosureAfterTurnMs: 360000`, `solverClosureReserveMs: 300000`, `solverClosureNoCandidateReserveMs: 120000`, `modelRequestTimeoutMs: 180000`, `modelHeaderTimeoutMs: 90000`, `modelStreamIdleTimeoutMs: 90000`, `maxProviderRetries: 1`, `maxChildReliabilityStops: 4`, `allowHttpBatch: true`, `allowCallbackRespond: true`, `allowCallbackHttpStatic: true`, `callbackMaxActivePerSession: 6`, `requireVerification: false`（省略 `solverClosureAfterModelCalls`）。
     - 其餘欄位與 `eval-baseline` 一致（`learning.enabled: false`、`127.0.0.1` 安全預設回連位址）。
   - 於契約測試驗證該範本通過 `release-profile.schema.json` 與 `loadReleaseProfile()` 載入。
   - 同步更新 `config/README.md` 表格並註明僅為預算範本、非執行授權。
4. **`tests/manual/post-fix-verify.py` 報表欄位對齊（回應 Codex 稽核 P0／P1）**：
   - 依 `apps/launcher/src/launch.ts:370–373, 718–719, 737–739` 實際落盤欄位映射，保留 `analyze_run()` 既有全部 JSON 鍵向下相容，並新增／收斂：
     - `status`：讀取 `run_state.get("status")`，經閉集白名單 `ALLOWED_RUN_STATUSES = {"completed", "failed", "budget_exceeded", "deadline_exceeded", "cancelled", "stopped", "blocked_configuration"}` 映射（對齊 `launch.ts:83–89` 與 `progress-ledger.ts:61`；未知非空字串 → `"other"`，缺失或非字串 → `None`）。
     - `stopReason`：優先讀取 `run_state.get("stopReason")`，缺席時依既有回退讀取 `run_state.get("status")`；**兩條路徑均必經閉集白名單** `ALLOWED_STOP_REASONS = {"completed", "budget", "deadline", "error", "user_cancelled", "model_request_timeout", "model_stream_stalled", "provider_error"} | ALLOWED_RUN_STATUSES` 映射（對齊 `model-reliability.ts:22`、`progress-ledger.ts:60` 與舊版 `status` 回退值；未知非空字串 → `"other"`，永不原樣透傳動態文字）。
     - `usage`：讀取 `run_state.get("usageTotal")` → `{ availability: "reported" | "unavailable" | "unknown", observableTokens: int | None, lowerBound: bool | None }`。僅當 `availability == "reported"` 且 `input_tokens`、`output_tokens`、`reasoning_tokens` 皆為非負整數（排除 `bool`）時加總；否則 `observableTokens` 必為 `None`（絕不以 `0` 替代）。`lowerBound` 僅接受 `bool`，否則 `None`。
     - `revision`：讀取 `run_state.get("productRevision")` 與頂層 `run_state.get("configSha256")` → `{ commit: str | None, productDirty: bool | None, configSha256: str | None }`。`commit` 嚴格校驗 `^[0-9a-f]{7,40}$`（如 `'unavailable'` 或動態字串均記 `None`）、`productDirty` 僅接受 `bool`（否則 `None`）、`configSha256` 嚴格校驗 `^[0-9a-f]{64}$`（否則 `None`）。
   - `render_markdown()` 表格緊鄰 `Solved` 新增 `Status / Stop`、`Usage`（`lowerBound=True` 顯示 `>=<n> (lb)`，`unavailable` 顯示 `unavailable`）與 `Commit`（前 7–12 碼 hex，若 `productDirty is True` 加 `*`）三欄，防止混淆 `status=completed` 與 `solved=True`。
   - 擴充 `--self-test` 覆蓋上述全部正負例（含 `status=completed`＋`solved=False`、`deadline_exceeded`／`budget_exceeded` 與 `model_request_timeout`／`model_stream_stalled`／`error` 及舊版 `status` 回退正例、`availability=unavailable`、`lowerBound=True`、`bool` 偽裝整數、非白名單 `status`/`stopReason` 與舊版 fallback 動態字串去敏、非法 hex `commit`/`configSha256` 過濾）。

---

### 2.5 V8-4：歷史設計文件審計與狀態同步清單

主控於派單 1–3 全數驗收通過後，獨立執行以下歷史文件更新並跑過 `docs-lint.test.ts` 與 `repo-boundaries.test.ts`：

| 目標文件 | 同步內容 |
| --- | --- |
| [V6.1 規格](2026-12-14-design-v6-1-bg-isolation-wake-and-critic-dispatch.md) | 更新頂部狀態行（`<= 160` 字元）並補記 `eval-v6-1-web-20261214-espresso`（`7a7499c`、`run_56879917`）與 `eval-v7-web-20261215-espresso-30m`（`dac263f`、`run_4df8909d`）授權 L3 結果（`model.child_isolated.wake(sent)` 實場挽救、`challenge.assign` 零誤調） |
| [V7 規格](2026-12-14-design-v7-workflow-governance-and-state-consistency.md) | 補齊合規頂部狀態行（`<= 160` 字元），補記 `run_4df8909d` 實測摘要與 Codex 稽核報表缺口移交 V8-3 閉合 |
| [角色複核閉環設計](2026-12-04-design-v1-role-review-and-coordination-closure.md) | 於狀態行／備註標明 r18 A4／A5 已由 V8 `critic_history` 自動投影與 Critic 去敏唯讀 `artifact.read` 閉合 |
| [G 最小版](2026-10-23-design-v1-g-solver-minimal.md) | 於 §4.7 與 §5.5 狀態備註補記 V8 `connection reset` 階段診斷與 `tcp_framing`／`http_routes` 靜態擴充 |
| [C 控制服務](2026-10-23-design-v1-c-control-service.md) | 同步現況為 4 活躍角色（`engineer` 由 V4 停用）、V8 Critic 去敏唯讀 `artifact.read` 與 plugin 400 字元錯誤透傳 |
| [文檔索引](../README.md) | 更新日期為 `2026-12-15`，登錄 V8 列並同步上述 5 份設計檔索引摘要 |

---

## 3. 串行派單拆分與獨立驗收契約

因派單 1 與派單 2 共用 `apps/launcher/src/control-service.ts` 與 `apps/opencode-plugin/src/index.ts`，三單嚴格串行（派單 1 → 主控全量驗收 → 派單 2 → 主控全量驗收 → 派單 3 → 主控全量驗收 → V8-4 歷史文件同步與全量 L1／L2 終驗）；**每張派單落地後皆須維持 `npm run typecheck && npm run build && npm test` 全綠，零紅燈窗口**。所有實作子 Agent 一律不 commit、不呼叫真實模型、不接觸靶機。

| 派單 | 代碼 | 負責範圍（嚴格檔案邊界） | 必過驗收（主控獨立複核） |
| --- | --- | --- | --- |
| 派單 1 | `V8-P1-CALLBACK-AND-HTTP-DIAG` | 零 `product/` 改動：`apps/launcher/src/callback-tools.ts`、`apps/launcher/src/http-tools.ts`、`apps/launcher/src/control-service.ts`、`apps/opencode-plugin/src/index.ts`、`tests/contract/v5-web-knowledge-and-closure-critic.test.ts`（僅同步 L575 `transport` 斷言，保留原案例與負例）與新增 V8-1 契約測試 | 全量 `npm run typecheck && npm run build && npm test` 全綠，含 `mvp2-plugin-descriptions.test.ts`（`<= 11,264` B 與 `<= 6,800` B，必填片語原封保留）、`tcp_framing` 全矩陣（含分片／合併／64 KiB `size_limit`／`send_first_on_connect`／`close_after_last`／權限拒絕／巢狀未知鍵）、`http_routes` 全矩陣（含預設 `application/octet-stream`、互斥、路徑安全、累計 64 KiB、共用 50 次、`nosniff`、禁重導向）、`http` 診斷（每跳重置、TLS、取消優先、競態、無診斷舊形狀）與 plugin 錯誤透傳（200／201／400／401／非字串） |
| 派單 2 | `V8-P2-CRITIC-WORKBOOK-AND-REPORTING` | 零 `product/` 改動：`apps/launcher/src/progress-ledger.ts`（僅匯出 `CRITIC_HISTORY_MAX`）、`apps/launcher/src/artifact-tools.ts`、`apps/launcher/src/control-service.ts`、`apps/opencode-plugin/src/index.ts`（微調 `descriptions['artifact.read']`）、`config/release-profile.eval-primary.example.json`、`config/README.md`、`tests/manual/post-fix-verify.py` 與新增 V8-2／V8-3 契約測試 | 全量 `npm run typecheck && npm run build && npm test` 全綠（含 `mvp2-plugin-descriptions.test.ts` 與 `role-review-closure.test.ts` 12K 測試）、`python3 -B -I tests/manual/post-fix-verify.py --self-test` 全綠；專項覆蓋 `critic_history`（僅歷史變更 delta、消失回 full、未知 base／compacting、無 workbook／store 退化、Unicode＋JSON 跳脫後 `<= 1,536` B、雙題最壞 12K＋1,536 B 並測）、Critic `artifact.read`（run 範圍 `allowedChallenges`／空集合／跨題／跨 run 拒絕、無題資源結算、二進位固定摘要零 hex 洩漏、跨頁密鑰遮罩、無 store 去敏、UTF-8 續接位元組 `cursor` 拒絕／EOF／越界）與 `eval-primary` schema 載入 |
| 派單 3 | `V8-P3-PRODUCT-ASSETS-AND-REFS` | `product/opencode/opencode.json`、`tests/contract/opencode-config.test.ts`、`product/opencode/agents/recovery-critic.md`、`product/opencode/agents/domain-solver.md`、`product/skills/web-session-diagnosis/SKILL.md`、`product/skills/web-session-diagnosis/references/source-version-and-behavior-comparison.md`、`product/skills/web-exploitation/references/ssrf-and-http-parsing.md` | 全量 `npm run typecheck && npm run build && npm test` 全綠，含 `opencode-config.test.ts`、`repo-boundaries.test.ts`、`method-index`／`skill-references` 契約測試、參考檔大小均 `<= 10,240` B、零題名與零基線調高 |
| 終驗 | `V8-4`（主控） | 歷史設計文件與 `docs/superpowers/README.md` 同步＋全量 L1／L2 獨立回歸 | `npm run typecheck && npm run build && npm test`、`python3 -B -I tests/manual/post-fix-verify.py --self-test`、`npx tsx tests/manual/model-reliability-check.mts --json`（8/8）、`docs-lint.test.ts`、`repo-boundaries.test.ts`、`mvp2-plugin-descriptions.test.ts` 全綠 |

### L1／L2 與 L3 驗證邊界

- 本次實作僅執行 L1 單元／契約測試與 L2 真實 OpenCode `1.19.3` Mock 可靠性驗證（8/8），證明所有工程契約、安全隔離、位元組上限與文件 lint 全數成立。
- 任何真實模型 L3 驗證（如未解 Web 題重跑或歷史已解題回歸）均屬額外授權事項，須由用戶另行指定題目、環境、用途、模型／provider 與 token 預算後方可執行；不以 L1／L2 通過宣稱真實模型解出率提升。
