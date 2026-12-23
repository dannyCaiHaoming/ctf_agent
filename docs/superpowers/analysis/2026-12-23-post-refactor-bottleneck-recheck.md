# 重構後瓶頸復查：V19-A3、檢查點交接與回呼觀測模型

**狀態：** 現行（2026-12-23）。本文件重新核對前次診斷的三個阻塞瓶頸（V19-A3 漏判、長執行缺少檢查點交接與單步重推理失控、回呼能力邊界與觀測模型誤差），並記錄本次復查在現行重構後程式碼中發現的新問題與修正注意事項。三個瓶頸已由 [V22 設計](../specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md) 實作並通過無模型驗收；真實模型收益未驗證。本文只做工程分析，不修改產品行為，也不啟動真實模型 run。

## 0. 復查範圍與驗證方式

- **目前基準：** `HEAD = be13bae`（`cage_branch`）。工作區唯一未提交變更為使用者既有的 `docs/local-challenges.md`，本次不碰。
- **相對前次分析後的程式碼變動：** `2010950` 之後有一系列重構拆分（`callback-tools.ts` → `callback/*`、`model-reliability.ts` → `reliability/*`、`control-service.ts` → `control/*`、`launch.ts` → `launch/*` 等）與三個修正（`84bb75f`、`d05d09a`、`be13bae`）。這三個瓶頸所在的判定邏輯在重構中沒有被修改，但舊文件引用的單一檔案與行號已過時。
- **本次驗證：**
  - `npm run typecheck` 通過。
  - `npm test -- --run` 通過：**84 個測試檔、2,665 項測試全綠**。
  - 未呼叫真實模型、未連題目服務、未新增真實 run。`runs/` 目錄不在本 checkout；V19／V21 的結構化 run 事實沿用前次診斷與 [local-challenges.md](../../local-challenges.md) 的紀錄，本次不宣稱重新讀取原始 run 檔案。
- **結論邊界：** 本文件能證明程式碼路徑、契約測試與設定現況；不能證明修復後的真實解題率或模型行為。

## 1. 結論摘要

| 瓶頸 | 目前狀態 | 主要現行位置 | 本次新增發現 |
| --- | --- | --- | --- |
| **1. V19-A3 漏判** | **仍存在，未修復** | [child-result.ts](../../../apps/launcher/src/child-result.ts) `selectV18Terminal`（L206）、`expandSegment`（L145） | 契約測試明確把「早期非空 `length`」鎖成 `multiple_assistants`；修復時還要一併定義 `textChars`／`lengthSteps` 的合併口徑 |
| **2. 檢查點交接與重推理** | **仍存在，未修復** | [control-service.ts](../../../apps/launcher/src/control-service.ts) closure／stagnation；[model-reliability.ts](../../../apps/launcher/src/model-reliability.ts) 串流活動與逾時；[shared.ts](../../../apps/launcher/src/control/context/shared.ts) 狀態投影 | V20 壓縮與 V21 回合機制未覆蓋長時間子會話；長跑範例 profile 與 V21 實際 profile 不一致；`model.settled` 不帶 reasoning 量，重推理沒有即時宿主訊號 |
| **3. 回呼能力邊界與觀測模型** | **仍存在，未修復** | [local-backend.ts](../../../apps/launcher/src/callback/local-backend.ts)、[callback-tools.ts](../../../apps/launcher/src/callback-tools.ts)、[requests.ts](../../../apps/launcher/src/callback/requests.ts) | HTTP 端同樣沒有 active connection／closeReason；`observationState` 只看 `totalEventsSeen`，事件被丟棄時可能顯示 `event_observed` 但 `events` 為空；既有測試鎖住 timeout 的 `bodyTruncated: true` 與靜態 `return_path_unknown` |

**整體判斷：** 三個瓶頸的核心根因都還在。重構本身在本次檢查的三個區域沒有發現語義回歸；新問題主要是 **測試契約鎖住舊行為、V20／V21 與長跑設定的交互、觀測欄位不足，以及 HTTP 端的同類盲區**。

---

## 2. 瓶頸 1：V19-A3 漏判

### 2.1 仍存在的兩個程式碼缺陷

**（a）非空 `length` 經 `synthetic` 續寫完成仍被判為 `multiple_assistants`**

- [child-result.ts](../../../apps/launcher/src/child-result.ts) 的 `expandSegment` 成功把同一個 execution segment 內 `user → assistant(length, 非空正文) → synthetic → assistant(stop)` 串起來後，交給 `selectV18Terminal`。
- `selectV18Terminal` 在 L206 寫死：
  `ordered.slice(0,-1).some(m => m.finish !== 'length' || m.text.trim() !== '')` → 回傳 `undefined`。
- 這是 V18 針對「同一 parent 下 reasoning 吃光額度、正文為空的 `length`」所定的規則；跨 `synthetic` 擴展後直接復用，會把合法的「正文寫一半撞 `length`，引擎注入 `synthetic` 續寫，最後 `stop`」判成 `unknown / multiple_assistants / textChars=0`。
- 目前 `finalize`（L220–L233）只取最後一個 terminal 的 `text` 長度；`lengthSteps` 只計入被忽略的中間步驟。即使放寬 L206，若沒有另外定義，先前非空 `length` 的正文不會反映在 `textChars`，Coordinator 仍可能看到偏小的正文量。

**（b）工具步驟與 `synthetic` 建立時間相差數毫秒仍被判失敗**

- [child-result.ts](../../../apps/launcher/src/child-result.ts) L145：
  `if (next !== undefined && !(a.completed < next)) return refuse('multiple_assistants');`
- 對於舊 trigger 底下**已結算且帶工具**的 assistant（`finish=tool-calls`，`a.tools.length > 0`），引擎可能在工具收尾當下就建立下一個 `synthetic` trigger，導致 `a.completed` 比 `next.created` 晚幾毫秒（前次 V21 實測為 8 ms）。這不是資料衝突，而是引擎事件順序；目前嚴格不等式會把整段結果退回 `unknown`。
- L151 另有跨 parent assistant 的 `prev.completed <= cur.created` 嚴格排序檢查，修復時要確認新的時間規則不會放寬到真正的重疊或亂序。

### 2.2 本次新增發現

1. **契約測試目前鎖住舊行為。**
   - [host-mechanical-hardening.test.ts](../../../tests/contract/host-mechanical-hardening.test.ts) L340 的 T17 明確把 `early non-empty length` 列入「stays ambiguous」，L357–L358 期待 `multiple_assistants`。
   - 這表示修復不能只改 `child-result.ts`；必須同步把這條測試改成新的正向／負向邊界，並補上 V19 `5faa5705` 與 V21 `e727259a` 的脫敏事件序列。若直接改程式而不更新測試，會看起來像回歸。
2. **`textChars`／`lengthSteps` 口徑是未決規格。**
   - 若允許較早的非空 `length` 成為合法中間步驟，需要決定：`textChars` 是最終 `stop` 正文長度，還是整條續寫鏈的正文總長；`lengthSteps` 是否把非空 `length` 也算入；以及 `childTruncationFacts`（`childLengthTruncations`、`emptyChildResult`）要如何呈現。這些欄位會進 Coordinator 的 `decisionFacts`，不能只改分類器而不定義。
3. **V20 壓縮降低了 `length` 出現頻率，但沒有關閉這個缺陷。**
   - V20 在 [opencode.json](../../../product/opencode/opencode.json) L10–L15 開啟 `compaction.auto: true`；前次紀錄顯示 V21 run 的 `length` 已降為 0，但 V21 的 L145 工具步驟時間案例仍然發生。且未來任何模型輸出截斷後由引擎注入 `synthetic` 續寫，都會再踩到 L206。

### 2.3 建議修復方向（不變，補充規格點）

- 將「同 parent 的 V18 終態規則」與「跨 `synthetic` 的擴展鏈」分開：
  - 在 `expanded` 路徑中，允許**位於較早 trigger 之下、無工具、無錯誤、`finish==='length'` 且後面有 `synthetic` 接續**的步驟帶非空正文；最後 terminal 仍須合法且屬於 `lastTriggerID`。
  - 同一 trigger 下多個非空終態、較早步驟是 `stop`、終態不屬於最後 trigger、工具錯誤或未結算工具，一律維持 fail-closed。
  - `textChars` 與 `lengthSteps` 採固定規則並寫進測試；建議另以 `lengthSteps` 標示續寫步數，並讓 Coordinator 可見的正文量與最終交付一致。
- 對帶工具且已結算的舊 trigger assistant，時間檢查改為：`a.created >= trigger.created`、`a.created <= a.completed`，且 `a.completed <= 下一個 trigger 所屬 assistant 的 created`（若存在）；不要再要求它早於 `nextTrigger.created`。無工具的中間終態維持原嚴格規則。
- 補正向測試：非空 `length` + `synthetic` + `stop`、工具步驟 `completed` 晚於 `synthetic.created` 但早於新 assistant、`textChars` 合計；補負向測試：同 trigger 兩個非空終態、早期 `stop`、缺少最後 trigger 終態、重疊或亂序。

---

## 3. 瓶頸 2：缺少非停擺式檢查點交接與單步重推理失控

### 3.1 目前程式碼仍沒有的能力

- **沒有 checkpoint handoff 機制。**
  - [releaseProfile.ts](../../../apps/cli/src/composition/releaseProfile.ts) 與 [release-profile.schema.json](../../../config/release-profile.schema.json) L65–L71 只有既有 `solverStagnationThreshold`、`solverClosureReserveMs`、`solverClosureAfterModelCalls`、`solverClosureAfterTurnMs`、`solverClosureGraceCalls`、`solverClosureGraceMs` 等欄位；沒有任何 `checkpointAfter*`、`checkpointGrace*` 或等價的軟交接開關。
  - [control-service.ts](../../../apps/launcher/src/control-service.ts) 的 `solverClosureConfigured()`（L1836–L1840）、`enterSolverClosure()`（L1846–L1851）、`evaluateTimedClosure()`（L1853–L1866）、`refreshSolverClosure()`（L1872–L1878）仍只有既有單向 closure；`admit()`（L1674–L1690）只檢查時間保留、單輪牆鐘、呼叫次數與 `context_pressure`；`admitClosureCall()`（L1709–L1732）在寬限用完後直接停止子會話。
  - 停滯判定（L1912–L1951）仍只針對 `http.request`／`job.run` 的連續相同 `(tool, outcomeFingerprint)`，且只在已配置 `solverStagnationThreshold` 時生效。Solver 在單一方向微調腳本、反覆建新通道或做不同 URL 請求時，不會觸發停滯。
- **沒有單步重推理的即時觀測或控制。**
  - [model-reliability.ts](../../../apps/launcher/src/model-reliability.ts) L224–L237 的 `stream_activity` 會把 reasoning delta 當作一般活動，更新 `lastActivityAt`；因此 `modelStreamIdleTimeoutMs` 在模型持續思考時不會觸發。L321–L328 只有 `modelRequestTimeoutMs` 能在整體請求超時時介入，但長跑 profile 目前沒有設定它（見下）。
  - [control-service.ts](../../../apps/launcher/src/control-service.ts) L327–L329 的 `model.settled` 只記錄 `outcome`、`durationMs`、`usage` 的可用性，沒有即時 `reasoning` token 數或重推理分類；`recordModelUsage()`（L720–L728）要到 run 結束才把 `reasoning` 寫進 `model.usage`。沒有 `model.heavy_reasoning` 之類的事件，也沒有把上一步耗時／推理量投影給角色。
  - [shared.ts](../../../apps/launcher/src/control/context/shared.ts) L26–L36 的 state 只提供整數分鐘的 `turn_elapsed_min`、`turn_model_calls` 與 closure 狀態；沒有 `checkpoint_due`、`compactions`、`experiments_since_workbook` 或每步推理事實。

### 3.2 本次新增發現

1. **V20 壓縮與 V21 回合機制沒有覆蓋長時間子會話。**
   - V20 的 `compaction.auto: true` 可以減少上下文膨脹與 `length`，但不會縮短單次 execution 的牆鐘時間，也不會限制單步 reasoning 量。
   - V21 的宿主回合（[run-loop.ts](../../../apps/launcher/src/launch/run-loop.ts) 與 [run-lifecycle.ts](../../../apps/launcher/src/run-lifecycle.ts)）只在根會話連續穩定閒置時才呼叫 `hostRoundEnd()`；若 `domain-solver` 子會話長時間不交回，根會話只是在等子會話，V21 回合不會啟動。前次 V21 run 的 `hostRounds: 0` 正是這個情境：第一次 Solver 執行跑了 175 次模型呼叫、約 39.9 分鐘，直到剩約 5 分鐘才交回。**檢查點必須在子 execution 層觸發，不能只依賴根回合。**
2. **長跑設定檔與實際 V21 設定不一致，且兩種設定都沒有中間層。**
   - [release-profile.eval-long.example.json](../../../config/release-profile.eval-long.example.json) L15–L18 仍設定 `solverStagnationThreshold: 4`、`solverClosureReserveMs: 180000`、`solverClosureNoCandidateReserveMs: 60000`、`solverClosureAfterModelCalls: 24`，且沒有 `modelRequestTimeoutMs`／`modelHeaderTimeoutMs`／`modelStreamIdleTimeoutMs`。
   - [local-challenges.md](../../local-challenges.md) L95–L96 記錄的 V19／V21 45 分鐘 ezbean run 則是「其餘限制關閉」、context-limit 262144。也就是說：用範例 long profile 會在 24 次呼叫時進入**單向 closure**（封鎖探索，不是軟交接）；把限制全關掉則完全沒有交接觸發或請求逾時保底。目前缺的是兩者之間的 opt-in 檢查點層。
   - 另外，V20 壓縮呼叫仍會增加 execution 的 `turn.modelCalls`（`admit()` 在 closure 判定前計數），因此若啟用 `solverClosureAfterModelCalls`，壓縮後仍可能很快撞到單向 closure；這和「壓縮後重新獲得上下文空間」的直覺不一致，設計檢查點時要把「自上次壓縮後的步數」與「整個 execution 的呼叫數」分開。
3. **重推理觀測缺少即時欄位，且 `roleMaxOutputTokens` 不能分離 reasoning 與 output。**
   - 目前模型設定（批次產生器預設 `output_limit=32000`，`domain-solver` 的 thinking 由 `--solver-thinking` 決定，其他非 coordinator 角色預設 enabled）把 `maxTokens` 作為 reasoning + output 共用上限；[facts.ts](../../../apps/opencode-plugin/src/facts.ts) 的 `clampRequestMaxTokens` 只夾總 `maxTokens`。單純調低 `roleMaxOutputTokens` 會讓 reasoning 吃掉 output 額度，重演空正文／`length`，不能當作重推理控制方案。
   - 需要先確認目前 Volcano/DeepSeek gateway 是否支援 `reasoning_effort` 或 `thinking.budget_tokens`；在未證實前，宿主層至少應記錄單步重推理事件並用它觸發檢查點，而不是猜測 gateway 參數。

### 3.3 建議修復方向（延續前次方案，新增兩點）

- **新增 opt-in 檢查點交接**：子 execution 達 `checkpointAfterModelCalls`／`checkpointAfterTurnMs`、剛完成壓縮且距上次工作簿更新過久、或累計單步重推理超標時，在 state 投影送出 `checkpoint: {due, reason, ...}`；第一階段只軟提醒、不封鎖工具；逾 `checkpointGraceCalls` 仍未交回才進入既有單向 closure，原因與停滯區分。
- **分層重推理控制**：
  - 請求層先做 gateway 能力探針，再決定是否設定 reasoning effort／budget；不支援時記錄接口缺口，不以壓低 `roleMaxOutputTokens` 代替。
  - 宿主層在 `model.settled` 或新事件中記錄每步 `durationMs`、`reasoning`、`output`（或至少超標事件），在單次 execution 連續 2 步或累計重推理時長超標時提前觸發 `checkpoint_due`，並把事實投影給角色。
  - 長跑 profile 恢復寬鬆的 `modelRequestTimeoutMs` 作為掛死保底；`modelStreamIdleTimeoutMs` 單獨存在時仍會被 reasoning delta 刷新，不能取代總請求逾時。
- **新增設定鍵與測試**：為 checkpoint 欄位補 schema、驗證與 profile 範例；在 `eval-long` 範例與實際長跑 profile 間明確定義差異，避免「範例有 closure、實跑全關」的漂移。

---

## 4. 瓶頸 3：回呼能力邊界與觀測模型誤差

### 4.1 仍存在的觀測模型誤差

重構後 backend 移至 [local-backend.ts](../../../apps/launcher/src/callback/local-backend.ts)，manager 仍在 [callback-tools.ts](../../../apps/launcher/src/callback-tools.ts)，語義與前次分析相同：

1. **`timeout` 仍被標成 `bodyTruncated: true`。**
   - [local-backend.ts](../../../apps/launcher/src/callback/local-backend.ts) L341–L356：`recordAndClose(truncated, closeReason)` 把 `bodyTruncated: truncated || total > MAX_EVENT_BYTES`；L356 的 `socket.setTimeout(CONNECTION_TIMEOUT_MS, () => recordAndClose(true, 'timeout'))` 直接傳 `true`。閒置逾時因此被模型讀成「封包沒收全」，而不是「對端等回應超時」。
   - 既有測試 [callback-respond.test.ts](../../../tests/contract/callback-respond.test.ts) L102 明確期待 `closeReason: 'timeout', bodyTruncated: true`，修復時要一起改成正向期待（`bodyTruncated: false` 並另附 `totalBytesReceived`）。
2. **TCP 事件仍要等到斷線／逾時才 push，連線進行中不可見。**
   - [local-backend.ts](../../../apps/launcher/src/callback/local-backend.ts) 的 `pushEvent` 只在 `recordAndClose`（L345）與 HTTP `finalize`（L230）呼叫；TCP 在 `data` 階段只累積 buffer，不產生事件。
   - `pollChannel`（L468–L503）回傳沒有 `activeConnections`；manager 的 `observationState`（[callback-tools.ts](../../../apps/launcher/src/callback-tools.ts) L513–L516）只看 `record.totalEvents > 0`，否則依靜態 `returnPath` 回 `return_path_unknown` 或 `no_events_yet`。因此連線已建立但尚未結束時，poll 回 0 事件且顯示 `return_path_unknown`，模型容易誤判回連不通而重複輪詢。
3. **收發時序與封包邊界仍被壓扁。**
   - TCP 事件只有 `body`、`bodyTruncated`、`responsesQueued`、`closeReason`（L345–L353）；沒有每個 `data` chunk 的到達時間、offset、`responses[i]` 寫出時間、`socket.write()` flush／error 狀態。`responsesQueued` 只證明交給本機 `socket.write()`，不證明對端收到或解析。
   - 現有 `tcp_framing` 只有 `chunk`、`delimiter`、`byte_count`（[types.ts](../../../apps/launcher/src/callback/types.ts) L59–L65、L141–L145）；沒有長度前綴或依請求欄位動態回應。
4. **`returnPath` 仍是啟動前靜態配置。**
   - [callback-tools.ts](../../../apps/launcher/src/callback-tools.ts) `availability()`（L185–L203）直接回 `config.returnPath ?? 'unknown'`；`poll`（L513–L516）也用它決定 `observationState`。即使同一題前面 channel 已收過回連，後續新 channel 首輪仍回 `return_path_unknown`；沒有 `observedReturnPath` 或 per-challenge 實測狀態。
   - 測試 [callback-deployment-and-reachability.test.ts](../../../tests/contract/callback-deployment-and-reachability.test.ts) L548 鎖住初始 `return_path_unknown`；若新增 `observedReturnPath`，應保留靜態 `returnPath` 並新增獨立欄位，避免破壞既有契約。
5. **HTTP 404 成因不可區分、參數錯誤仍是籠統 `argument`。**
   - [local-backend.ts](../../../apps/launcher/src/callback/local-backend.ts) L204–L215 的未知 channel、L248–L260 的 route miss／static serve 超限／channel 關閉都回空 404；事件沒有 `responseStatus` 或 `serveOutcome`。
   - [requests.ts](../../../apps/launcher/src/callback/requests.ts) L19–L32 的 `closedObject`、L28–L32 的 base64 驗證、L45–L89 的各 parser 全部丟 `CallbackRefused('argument')`；`callback.create` 的參數錯誤（例如缺 `responses` 的 `tcp_framing`）只得到 `denied: argument`，無法區分是哪個欄位／契約錯誤。

### 4.2 本次新增發現

1. **HTTP 端也有「進行中不可見」與缺少 close 原因的問題。**
   - `LocalPassiveCallbackBackend` 只統計 channel 的 `events`，沒有 HTTP active connection 數；HTTP `finalize` 只在 `end`／`aborted`／`error` 時 push（L226–L290）。`ensureHttpServer` 的 socket timeout（L168）只 `socket.destroy()`，HTTP 事件沒有像 TCP 的 `closeReason` 欄位。若之後補 `activeConnections`，要同時涵蓋 HTTP 與 TCP，不能只補 TCP。
2. **`observationState` 與 dropped events 可能不一致。**
   - `pushEvent`（L97–L109）先遞增 `totalEventsSeen`，再判斷事件陣列上限與總 bytes；被丟棄的事件仍會讓 `totalEvents` 增加。`poll` 以 `record.totalEvents > 0` 判斷 `event_observed`（[callback-tools.ts](../../../apps/launcher/src/callback-tools.ts) L514），因此在事件已滿／超量時可能回 `observationState: 'event_observed'` 但 `events: []`、`droppedEvents > 0`。建議把 dropped 狀態納入 observation 語義（例如區分 `events_dropped`），或至少讓 state 與 `events.length` 一致。
3. **能力邊界仍是 Tier-1 靜態序列，沒有宿主防盲試訊號。**
   - `capabilitySnapshot()`（[callback-tools.ts](../../../apps/launcher/src/callback-tools.ts) L210–L251）仍固定 `dynamicProtocol: false`、`dynamicHandler: false`；`tcp.availableModes` 只有 `receive_only`／`static_prefilled_sequence`。
   - 角色檔（[domain-solver.md](../../../product/opencode/agents/domain-solver.md) L18、[recovery-critic.md](../../../product/opencode/agents/recovery-critic.md) L17）已要求動態／有狀態協議記 `harness_contract` 缺口，但宿主目前沒有在連續多個靜態 TCP 回應通道都於末段回應後 `timeout` 且無新進事件時，給出機械訊號阻止模型重複建通道。前次的路線 A（維持靜態邊界＋防盲試訊號）與路線 B（受控宣告式分幀／欄位回填）仍待決定；本次程式碼沒有新增任一路線。

---

## 5. 本輪新問題彙整（相對於前次分析）

1. **測試契約鎖住舊行為**：`child-result` 的非空 `length`、TCP timeout 的 `bodyTruncated: true`、初始 `return_path_unknown` 都有既有測試期待；修復要同步更新測試，且不能用放寬斷言的方式讓新舊行為同時通過。
2. **V20／V21 的覆蓋範圍缺口**：V20 自動壓縮不等於檢查點；V21 宿主回合只在根會話閒置時啟動，長時間子會話（如 V21 的 39.9 分鐘 Solver）完全不會經過回合機制。
3. **長跑 profile 與實際 run 設定漂移**：`eval-long` 範例仍帶 `solverClosureAfterModelCalls: 24` 等單向 closure 與 stagnation 設定、沒有模型請求逾時；V19／V21 45 分鐘 run 則是「其餘限制關閉」。兩者都沒有非停擺式檢查點。
4. **重推理缺少即時可觀測欄位**：`model.settled` 不記錄 reasoning token，`model.usage` 只在結束時輸出；reasoning delta 又會刷新 stream idle 活動時間，長跑 profile 沒有 `modelRequestTimeoutMs` 時沒有單步時間保底。
5. **HTTP 回呼的同類觀測盲區**：沒有 HTTP active connection 數與 HTTP closeReason；事件被丟棄時 `observationState` 可能與 `events` 不一致。
6. **重構後的程式碼位置已變更**：後續設計、實作與文件引用要用現行模組路徑；`control-service.ts` 不再是所有控制邏輯的單一檔案。

## 6. 建議修復順序（更新版）

1. **第一批（純宿主確定性修正，不改角色職責）**
   - 瓶頸 1：拆開同 parent 與 `synthetic` 擴展規則、修正工具步驟時間檢查、定義 `textChars`／`lengthSteps` 並更新契約測試。
   - 瓶頸 3 P0：分離 `bodyTruncated` 與 `closeReason`；補 TCP `exchanges` 時序元數據；補 `activeConnections` 與 `connection_in_progress`；分離靜態 `returnPath` 與 `observedReturnPath`；HTTP 補 `responseStatus`／`serveOutcome`；`callback.create` 參數錯誤給固定短碼；同時處理 HTTP 與 dropped events 的觀測一致性。
2. **第二批（瓶頸 2）**
   - 先做 gateway 對 reasoning effort／thinking budget 的能力探針（無真實模型呼叫時可用既有探針或文件核對；若要真實請求需另行授權）。
   - 新增子 execution 層的 opt-in 檢查點交接、重推理事件與狀態投影、長跑 profile 的請求逾時保底；同步更新 Coordinator／Solver 角色檔與 schema。
3. **第三批（瓶頸 3 P1，需產品邊界決定）**
   - 路線 A：維持靜態邊界，新增「連續靜態 TCP 回應未獲對端推進」的宿主機械訊號與 `harness_contract` 提示。
   - 路線 B：僅在明確 opt-in 的 `local-docker` 評估受控宣告式分幀／欄位回填，不開放任意 socket 或 `job.run` 網路。

## 7. 限制與未驗證

- 本輪沒有真實模型、沒有題目服務、沒有新增 run；所有解題率與模型行為收益仍為 **UNKNOWN**。
- V19／V21 run 的原始結構化檔案不在本 checkout；本文引用的是前次診斷已核對的數字與 [local-challenges.md](../../local-challenges.md) 摘要，未重新計算原始 JSON。
- 重構後的測試全綠只證明既有契約未回歸，不證明瓶頸已消失；相反地，部分既有契約正是把舊缺陷鎖住。
