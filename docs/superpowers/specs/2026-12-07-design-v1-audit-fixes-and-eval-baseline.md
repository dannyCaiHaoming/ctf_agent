# design v1 審計修復與可重現評估基線準備

**狀態（2026-12-08）：MVP-1 與 MVP-2 #1/#2 已完成確定性驗收（1,343 項）及 9 題凍結基線（5/9 SOLVED，1.99M tokens）；#3/#4 與 §4 暫不立項。**

總設計依據：[核心設計 v1](2026-10-22-ctf-agent-design-v1.md)、[G 最小版](2026-10-23-design-v1-g-solver-minimal.md)、[角色復核閉環與協調流程優化](2026-12-04-design-v1-role-review-and-coordination-closure.md)、[Skill 參考檔隨載入送達](2026-11-29-design-v1-skill-reference-delivery.md)、[團隊決策上下文](2026-11-07-design-v1-team-decision-context.md)
設計：MVP-1 與 MVP-2 #1／#2 已定並實施；實現：已完成 §2.2.1–§2.2.7 與 §3 #1–#2（`482be000`、`a30b94ab`、`9434169c`）；驗收：無模型確定性全套通過（91 檔／1,343 項）、3 次單題驗收與 9 題凍結基線（`f1ce8390`，5/9 SOLVED）完成並通過 Step 5 核對；交付：已推遠端，MVP-2 #3／#4 與 §4 依數據暫不立項，跨角色模型實切待後續需要時另行授權

本文依 `fucxxx-codex-spec` 方法撰寫，複用專案既有 `docs/superpowers/specs/` 規格體系與索引，不另建第二套設計權威。

---

## 1. 背景、目的與限制

### 1.1 背景與外部診斷實碼核驗

外部針對 `ee4800ff` 的雙模型（Gemini＋ChatGPT）匯總診斷列出 6 項結構性瓶頸、8 項程式碼缺陷／契約漂移與多項隱藏 token／維護債。經逐項回對目前工作區基線 `53511ef6`（含 `ee4800ff` 之後新增的 `acdb7457`、`4faa0860`、`53511ef6` 三筆提交）並請 Codex `gpt-6.2-astra` 做只讀覆核後，核實結果分為四類：

| 分類 | 項目 | `53511ef6` 實碼證據與校正 |
| --- | --- | --- |
| **已於近期落地／部分緩解** | HTTP callback 固定空 200 | `acdb7457` 已於 [callback-tools.ts](../../../apps/launcher/src/callback-tools.ts) 實作 opt-in 靜態 HTTP 回應（`http_response: { status: 200\|404, content_type, body_base64 <=64 KiB }`，單通道上限 50 次，限顯式 `local-docker`＋`local-listener`），並補齊 `callbackMaxActivePerSession`（1..6）與 TCP `closeReason`／`responsesQueued`。仍缺 `callback.update`、`body_path` 與 302。 |
| **已於近期落地／部分緩解** | `time_reserve` 可見性與未執行 redirect 停止提醒 | `4faa0860` 已將即時 `time_reserve` 事實暴露至標頭與 `progress.read`，並在 `stop_and_report` 補齊最新 Critic `redirect` 含 `required_checks` 卻無後續 `domain-solver` 派單的提醒。 |
| **已於近期落地／部分緩解** | 舊 Solver 殘留 callback 佔用槽位 | `53511ef6` 已於 [control-service.ts](../../../apps/launcher/src/control-service.ts) 實作同題新建 `domain-solver` 派單時自動回收已結束舊 Solver 的開啟 callback；但屬 **best-effort**（最長等 4 秒且不拋錯），新派單成功不代表舊槽位保證已釋放。 |
| **確認成立（進 MVP-1）** | `http.batch` 逾時失效與並行配額漏算 | `control-service.ts`（L2073、L2131）將批次外層 `timeout_ms` 寫進 `operation.deadline`，但逐項呼叫 `adapter.request(item, ...)` 未透傳 `timeout_ms`，`http-tools.ts`（L176–L178）一律退回 `DEFAULT_TIMEOUT_MS = 15000`；L2056–L2058 以 `.length` 將在途 8 請求 batch 計為 1，與新 batch 按 `batchSize` 計費單位不一，可並行超額。 |
| **確認成立（進 MVP-1）** | `CookieJar` 過期／路徑／跳轉標頭缺陷 | [http-tools.ts](../../../apps/launcher/src/http-tools.ts)（L66–L94、L278–L281、L500–L505）忽略 `Max-Age=0`／`Expires`、每 origin 僅按 `name` 索引（同名不同 path 互蓋）、缺省 path 一律取 `/`、`POST -> 301/302/303 -> GET` 保留原 `Content-Type`、`303` 將 `HEAD` 改為 `GET`、跨 origin 跳轉沿用呼叫方顯式 `Cookie` 等敏感標頭，且無法單次停用共享 jar。 |
| **確認成立（進 MVP-1）** | RPC 1 MiB 上限與 `workspace.write` 1 MiB 衝突 | [control-rpc.ts](../../../apps/launcher/src/control-rpc.ts)（L9、L48）限制整包序列化 JSON `<= 1 MiB`，而 `workspace.write` 允許 1 MiB 原始資料（base64 編碼達 1,398,104 bytes；合法 1 MiB UTF-8 控制字元經 `JSON.stringify` 可達 6 MiB）；超限回純文字 HTTP 413，被 [apps/opencode-plugin/src/index.ts](../../../apps/opencode-plugin/src/index.ts)（L158–L159）吞成 `denied: control reply`。 |
| **確認成立（進 MVP-1）** | Skill References 作用域混用與提前標記 | `skillRefsHintState`（`control-service.ts` L723–L753）按題累積 `context.presented`；`takeSkillReferences`（L1049–L1111）的 `skillReferencesDelivered` 與 `dispatchTexts` 按 session 管理，且 `peerLoads` 僅繼承原生 `skill` 載入，不含 `trigger: 'dispatch'`，導致 `redirect` 後新建 Solver B 漏收點名參考檔。此外 L1107–L1109 在 `context.prepare` 即標記已送達，早於 `model.call` 准入與 `context.presented`（且須注意 `compacting` 分支 L1231–L1232 會重置並略過 `takeSkillReferences`，不具送達確認效力）。 |
| **確認成立（進 MVP-1）** | `redirect` 建卡順序與告警口徑矛盾 | [coordinator.md](../../../product/opencode/agents/coordinator.md)（L27）要求先呼叫 `progress.note(route="redirect")` 再寫 `questions` 卡，但 `control-service.ts`（L823–L833）在寫 note 當下即檢查 `!carded` 並告警；且現行 `carded` 只要找到最近 Critic 之後任意 1 筆 Coordinator `questions` 即過關，未核對 `required_checks` 數量。 |
| **確認成立（進 MVP-1）** | `preview()` 整包嚴格解碼誤退 hex | `http-tools.ts`（L561–L567）與 `callback-tools.ts`（L156–L162）對整包（最高 4 MiB）執行 `fatal: true` UTF-8 解碼再取前 2 KiB，尾部單一非 UTF-8 位元組或 4 MiB 截斷半字即退回 8 bytes hex。 |
| **確認成立（進 MVP-1）** | 文案、停用角色殘留與配置漂移 | [README.md](../../../README.md)（L6）仍誤寫 `docs/superpowers/` 已移出工作樹；[domain-solver.md](../../../product/opencode/agents/domain-solver.md)（L45）仍寫宿主不依 `remaining_min`／`turn_model_calls` 強制處理（與 M5 closure 衝突）；`opencode-plugin/src/index.ts`（L106）仍寫 `oracle_first` 需候選出現在宿主 HTTP 捕獲中（[completion-tools.ts](../../../apps/launcher/src/completion-tools.ts) L135–L146 已放寬）；`index.ts` 與 `control-service.ts`（L2461）仍殘留已停用 `recon` 措辭；`config/release-profile.example.json` 與 `m1-bailian-*` 為 [releaseProfile.ts](../../../apps/cli/src/composition/releaseProfile.ts) L136 會拒絕的舊格式，且現有範例 profile 皆未開啟 M5／`http.batch`／callback 回應旗標。 |
| **確認成立（進 MVP-2 或延後）** | Token 稅、Critic 盲區、模型覆寫與維護債 | `product/`（`AGENTS.md`＋9 角色檔）現為 27,345 bytes（較 `ee4800ff` 再增 567 bytes）；plugin `descriptions` 原始定義達 24,652 bytes；`method_index` 現佔 2,456／3,072 bytes（裕度 616 bytes）；[launch.ts](../../../apps/launcher/src/launch.ts)（L155–L156）的 `mergeAgentOptions` 禁止為個別角色設 `model`；`control-service.ts` 達 2,728 行；`docs/gates/` 佔 413 MB（其中 `d-artifact-handoff-20261024` 佔 362 MB）；`packages/*` 除 `@ctf/opencode-bridge`、`@ctf/policy`、`@ctf/supervisor`（僅 `resume.ts`）外其餘未由 `apps/launcher` 匯入。 |
| **診斷需校正（不照原建議改）** | `autocompact` 雙層關閉、`experience.sqlite` 預設共用、`http.batch` 盲加停滯 | （1）`OPENCODE_DISABLE_AUTOCOMPACT`（[server.ts](../../../packages/opencode-bridge/src/server.ts) L69）、[opencode.json](../../../product/opencode/opencode.json)（L10–L13、L43–L45）三處關閉是[空正文恢復設計](2026-10-26-design-v1-c-empty-result-recovery.md#3-结果分类规则)的明確前提，非無意重複配置，不得單獨打開；（2）`experience.sqlite` 放於 `runsRoot` 是既定跨 run 契約，[團隊決策設計 §7.2](2026-11-07-design-v1-team-decision-context.md#72-真實能力驗收)已規定評估隔離改採獨立 `runsRoot` 或複製凍結庫（本輪僅增選填隔離旗標，不破壞預設）；（3）`http.batch` 已有 `operation.outcome`（`control-service.ts` L2153），但僅含 status／error、不含 body hash，盲目納入停滯會在盲注等 200 異文批次誤觸 closure，須先補雜湊並在離線重放後決定。 |

### 1.2 目的

1. **MVP-1（可重現的新基線準備）**：一次修正全部已確認的確定性工程缺陷、契約漂移與評估隔離便利性，形成可凍結、無已知工程污染的新版本基線，讓後續經授權的重複基線評估（例如 9 題 × 3 次）測到真實系統能力而非已知 Bug。
2. **MVP-2（基線凍結後的高槓桿優化）**：在固定基線量化後，逐項單變量驗證 token 瘦身、Critic 強模型覆寫、Critic 有界原件讀取（C5）與 Callback 增量能力，確保每項能力調整都有前後可比證據。

### 1.3 限制與不可破壞的不變條件

- **架構不變條件（`AGENTS.md`）**：模型呼叫、會話、工具與多 Agent 僅走 OpenCode 公開 plugin／SDK／server 介面；身分、路徑、hash、引用、預算與運行狀態由宿主計算或綁定；模型自述不能改變成功狀態。
- **語義定位**：MVP-1 屬於**確定性缺陷修正**，而非「零行為漂移」承諾——修正 Cookie 過期／路徑、批次逾時／並行配額、前綴預覽與建卡順序，對相同輸入本就會產生更正確的新結果，因此應在 MVP-1 落地並通過全部確定性測試後再**凍結為新基線**。
- **可信來源隔離**：`work/` 為容器可寫掛載，絕不可回讀 `work/http/` 作為 `completion.request` 可信捕獲或 `artifact.publish(source="http")` 的原件來源。
- **授權邊界**：本設計不授予任何真實模型運行、連線目標題目或 commit／push 權限；所有真實評估批次與對照實驗均須由使用者另行明確對象、環境、模型與預算。

---

## 2. MVP-1：確定性缺陷修復、契約對齊與可重現評估基線準備

### 2.1 當前核心目標

- **服務總設計目標**：消除宿主控制面、HTTP 工具層、RPC 傳輸層與 Skill 送達生命週期中已確認的確定性缺陷與文件漂移，確保評估基線不受已知工程 Bug 扭曲。
- **本 MVP 交付的明確結果**：一組全部可由無模型確定性契約測試覆蓋的宿主／plugin／文件／設定修正，以及開齊現行功能旗標的評估範例 profile 與單次隔離經驗庫選項。
- **最小驗收鏈路**：啟動控制服務／RPC／HTTP／Callback／Launcher 契約測試套件 → 逐一重現各原始失敗反例並確認新行為成立 → `npm run typecheck`、`npm run build`、`npm test`（含 `docs-lint` 與 `repo-boundaries`）全綠。
- **必須保留的職責與邊界**：
  - 維持 5 個活躍角色（`coordinator`、`domain-solver`、`engineer`、`verifier`、`recovery-critic`）與 9 角色 `ROLES` 歷史解析相容。
  - 保留 `experience.sqlite` 預設路徑（`join(runsRoot, 'experience.sqlite')`），不破壞一般使用者的跨 run 記憶契約。
  - 保留 `autocompact` 關閉前提、`outputSources` 記憶體可信捕獲契約（重啟後失效）、`work/` 不可回讀作可信原件的隔離邊界。
- **本次不做**：
  - 不改動停滯啟發式規則（不改 2-step 交替、去 nonce、`recordWorkbookEntry` 歸零策略、不將 `http.batch` 納入 `STAGNATION_TOOLS`、不加 closure 後硬停止上限）。
  - 不改動 plugin 工具描述長文結構（僅修正錯誤事實與殘留文案；大規模瘦身留待 MVP-2）。
  - 不放開 `mergeAgentOptions` 的角色 `model` 覆寫，不開放 Critic `artifact.read`（C5），不新增 `callback.update`／302，不調整 `job.run --network none`。
  - 不拆分 `control-service.ts`，不刪除 `packages/*` 或 `docs/gates/`。

### 2.2 設計與接口（本輪已定實施部分）

#### 2.2.1 `http.batch` 逾時透傳與並行配額單位對齊

- **修改點**：[apps/launcher/src/control-service.ts](../../../apps/launcher/src/control-service.ts)
- **逾時透傳**：
  - `prepareSolver` 計算批次有效 `batchTimeoutMs = Math.min(typeof args.timeout_ms === 'number' ? args.timeout_ms : 15000, 60000)` 並設為 `operation.deadline`；
  - 執行 `http.batch` 時，對每個 `item` 呼叫 `adapter.request({ ...item, timeout_ms: batchTimeoutMs }, ...)`，使 `http-tools.ts`（L176–L178）的單項逾時計算不再靜默退回 15,000 ms，同時維持 `operation.deadline` 為全批次共用硬上限。
- **並行配額單位對齊**：
  - 在 `Resource` 介面新增選填欄位 `httpSlots?: number`：`http.request` 記 `1`，`http.batch` 記 `items.length`（2..8）；
  - 檢查併發上限時，將 `activeHttp` 改為對所有未 `settled` 的同題 `http.request`／`http.batch` 資源加總 `r.httpSlots ?? 1`，判定 `activeHttp + batchSize > 8` 即以 `http limit` 拒絕並記錄 `httpLedger.denied`。
- **錯誤語義**：不變更既定拒絕碼（`http limit`、`http batch disabled`、`tool timeout`、`timeout`）；`http.batch` 的單項失敗維持回傳 `{ ok: false, error }` 且不取消同批其他請求。

#### 2.2.2 `CookieJar` 過期刪除、路徑隔離與跳轉標頭淨化

- **修改點**：[apps/launcher/src/http-tools.ts](../../../apps/launcher/src/http-tools.ts)、[apps/opencode-plugin/src/index.ts](../../../apps/opencode-plugin/src/index.ts)
- **儲存鍵與路徑規則**：
  - 維持每題共用一個 `CookieJar`、按 `url.origin` 分隔，**不新增共享 `clear_cookies` 工具**（避免並發會話互相清空在途狀態）。
  - 每個 origin 內改以複合鍵 `${name}\0${path}` 索引 `{ name, value, path, expiresAt?: number }`，使同名不同 `Path` 的 Cookie 共存不互蓋。
  - 缺省 `Path`（或未以 `/` 開頭）依 RFC 6265 §5.1.4 從請求 `url.pathname` 推導預設路徑（最後一個 `/` 之前的部分，根或無第二個 `/` 時為 `/`），不再一律硬寫 `/`。
  - `header(url, now)` 僅輸出未過期且路徑相符的 Cookie，並依 `path.length` 降序排列（最長路徑優先，同長維持既有順序）。
- **過期與刪除**：
  - `store(url, setCookies, now)` 解析 `Max-Age`（整數秒；優先於 `Expires`）與 `Expires`（有效 HTTP 日期）：
    - `Max-Age <= 0` 或 `Expires <= now` 立即自對應 `(origin, name, path)` 刪除該條目，不寫入；
    - `Max-Age > 0` 設 `expiresAt = now + maxAge * 1000`；有效未來 `Expires` 設 `expiresAt = parsedMs`；皆無時為會話 Cookie（`expiresAt = undefined`）。
  - `header(url, now)` 讀取前先剔除 `expiresAt !== undefined && expiresAt <= now` 的過期條目。
- **跳轉方法與標頭淨化**：
  - `303` 僅在 `currentMethod !== 'GET' && currentMethod !== 'HEAD'` 時改為 `GET`（保留 `HEAD` 不誤轉 `GET`）；`POST` 遇 `301`／`302` 維持改為 `GET`。
  - 只要因跳轉清空 `currentBody`，同步從該次跳轉後續請求的標頭副本中不分大小寫移除 `Content-Type`（`Content-Length` 已依 `input.body` 重算）。
  - 當跳轉目標 `next.origin !== current.origin`（即使兩個 origin 皆在 `authorizedByOrigin` 白名單內），從後續跳轉標頭副本中不分大小寫移除呼叫方顯式傳入的 `Cookie`、`Authorization` 與 `Proxy-Authorization`，防止跨 origin 洩漏憑據；共享 jar 則依 `next.origin` 獨立查詢。
- **單次停用 Cookie**：
  - `http.request` 與 `http.batch` 的 `requests[]` 項目新增選填參數 `use_cookies?: boolean`（預設 `true`，非布林值以既有 `argument` 拒絕）。
  - 當 `use_cookies === false` 時，整條跳轉鏈（含起始跳與所有後續跳）既不從共享 `CookieJar` 讀取，也不將回應 `Set-Cookie` 寫入共享 `CookieJar`；呼叫方顯式傳入的 `Cookie` 標頭仍依同 origin 規則送出。

#### 2.2.3 Loopback Control RPC 請求上限與 413 結構化錯誤

- **修改點**：[apps/launcher/src/control-rpc.ts](../../../apps/launcher/src/control-rpc.ts)
- **上限調整**：將單次 RPC 請求序列化上限 `MAX_BODY_BYTES` 由 `1 MiB` 調高至 **`8 MiB`（`8 * 1024 * 1024`）**，完整覆蓋 `workspace.write` 1 MiB 原始內容在 `base64`（1,398,104 bytes）與最壞 `utf8` 控制字元 `JSON.stringify` 膨脹（6 MiB）下的合法封包，同時保留各工具自己的解碼後上限（`workspace.write` 1 MiB、`http.request` inline body 64 KiB、`package.publish` 1 MiB）。註明此上限僅約束單請求序列化體積，非整個服務的總記憶體上限。
- **413 錯誤格式**：超限時維持 HTTP `413`，並回傳 `content-type: application/json` 與 JSON 正文 `{"error":"denied: request too large"}`，使 `apps/opencode-plugin/src/index.ts`（L157–L159）能直接向模型呈現明確拒絕理由，而非吞成 `denied: control reply`。

#### 2.2.4 Skill References 送達生命週期修正與 `redirect` 後提示作用域對齊

- **修改點**：[apps/launcher/src/control-service.ts](../../../apps/launcher/src/control-service.ts)
- **三段送達狀態（修正提前標記與並發重複組裝）**：
  - 明確區分三個狀態：
    1. **已組裝待回報（pending）**：`takeSkillReferences` 在 `context.prepare` 組裝出參考檔區塊時，**不立即寫入**已確認送達集合 `skillReferencesCommitted`，而是記錄於該會話的 `skillReferencesPending`（以 `deliveryKey` 索引，記錄 `{ files, seq }`）。
    2. **重複抑制**：同會話若於下一次 `model.call` 前多次觸發 `context.prepare`（例如同回合多個並行工具的 `tool.execute.after`），`takeSkillReferences` 檢查 `committed ∪ pending` 避免重複組裝同一份 ≤24 KiB 區塊。
    3. **宿主已准入確認（committed）**：僅當 `model.call` 通過 `contextDeliveries` 核對與 `admit()` 並寫入 `context.presented`（`delivery: 'model_request'`）時，將該批 `deliveryKey` 對應的參考檔由 `pending` 晉升至 `committed`；若 `model.call` 被拒或放棄，清除未確認的 `pending`（或於新準備時淘汰未確認項），讓後續成功請求可重新送達。
  - 明確約束：`compacting` 路徑（`control-service.ts` L1231–L1232）呼叫 `resetSkillReferences` 同時清空 `committed` 與 `pending`，且該次投影略過 `takeSkillReferences`，因此 `delivery: 'compaction_context'` 的 `context.presented` 絕不標記參考檔已送達；而 `delivery: 'model_request'` 也只證明宿主已准入送出，不證明模型實際採用。
- **`redirect` 後重設 `skillRefsHintState` 提示起點**：
  - 計算 `challenge.assign(role="domain-solver")` 的 `undelivered_skill_refs` 時，先找出該題最新一筆適用的 Coordinator `progress.note(route="redirect")` 序號 `lastRedirectSeq`（沿用既定 `coordinatorRedirectApplies` 規則）。
  - 若存在 `lastRedirectSeq`，`deliveredFiles` **僅累計 `seq > lastRedirectSeq` 的 `context.presented` 參考檔紀錄**；否則維持自 run 開始累計。
  - **方案取捨**：不採用「跨會話自動繼承舊 Solver A 的 `trigger: 'dispatch'` 參考檔」，因為 `redirect` 代表已切換路線，把廢棄路線的參考檔自動灌入新 Solver B 會佔用 24 KiB 額度並引入錨定雜訊；改由 `undelivered_skill_refs` 在 `redirect` 後重新完整呈現未送達清單，讓 Coordinator 依新路線顯式點名。

#### 2.2.5 `redirect` 建卡順序與提醒口徑對齊

- **修改點**：[product/opencode/agents/coordinator.md](../../../product/opencode/agents/coordinator.md)、[apps/launcher/src/control-service.ts](../../../apps/launcher/src/control-service.ts)
- **問題定位**：現行 `coordinator.md` L27 要求「先 `progress.note(route="redirect")` 再寫 `questions` 卡」，但宿主在 `progress.note` 當下檢查 `!carded` 並發出告警，導致依規操作必中誤報；且現行 `carded` 僅檢查是否至少有 1 筆卡，未對照 `required_checks` 筆數。
- **方案取捨與已定契約**：
  - 定義 `progress.note(route="redirect")` 的 `warnings` 為**遺漏告警**而非事後提醒，並同步修正兩處：
    1. 更新 `coordinator.md` L27 順序為：**先將每條 `required_checks` 用 `ctf_recon_note({ challenge, slot: "questions", text })` 寫成問題卡，再呼叫 `ctf_progress_note(route="redirect")` 並引用卡號新建 Solver 會話**；
    2. 調整 `control-service.ts`（L823–L833）統計 `seq > criticSeq` 之後該題由 Coordinator 寫入的 `questions` 條目數 `cardedCount`（不含 `supersedes` 關閉動作），當 `cardedCount < note.required_checks.length` 時發出非阻斷告警，並於告警文字註明為依筆數之機械檢查（宿主不判定語義一一對應）。
  - 此做法保留既有 `progress.note` 告警契約測試，同時消除依規操作必觸告警的矛盾。

#### 2.2.6 `preview()` 前綴可顯示判別修復

- **修改點**：[apps/launcher/src/preview.ts](../../../apps/launcher/src/preview.ts)、[apps/launcher/src/http-tools.ts](../../../apps/launcher/src/http-tools.ts)、[apps/launcher/src/callback-tools.ts](../../../apps/launcher/src/callback-tools.ts)
- **新規則**：抽共用純函式 `previewTextOrHex(body, options)` 僅針對前 `PREVIEW_BYTES`（2,048 bytes）檢查**前綴可顯示性**：
  1. 若 `body.length === 0`，預設回傳 `'empty'`（`callback-tools.ts` 維持 `'empty'`；`http-tools.ts` 傳入 `{ empty: '' }` 維持空字串 `''` 以保留既有 HTTP 工具契約）。
  2. 取 `slice = body.subarray(0, PREVIEW_BYTES)`；**僅在 `body.length > PREVIEW_BYTES`（人為切點）** 時，自 `slice` 尾端最多回退 1–3 bytes 剝除被截斷的不完整 UTF-8 多位元組起始／續接序列；若 `body.length <= PREVIEW_BYTES`（實際 EOF），不剝除尾端殘缺序列，讓非法尾碼如實判定為二進位。
  3. 對處理後的 `slice` 執行 `new TextDecoder('utf-8', { fatal: true }).decode(...)`；解碼成功且不含 `\0` 時回傳文字，否則回傳 `body.subarray(0, 8).toString('hex')`。
- **語義明定**：此檢查判定「前 2 KiB 前綴為有效 UTF-8 且無 NUL」，不再掃描超過 2 KiB 的尾端位元組（避免 4 MiB 回應尾端截斷半字或單一二進位位元組導致整頁預覽退化為 8 bytes hex）。

#### 2.2.7 過時文案、殘留角色措辭、Schema 與評估配置對齊

- **[README.md](../../../README.md)**（L5–L8）：更正過時聲明，指向 [docs/superpowers/README.md](../README.md) 與 [config/README.md](../../../config/README.md)，同時保留消融記錄連結。
- **[product/opencode/agents/domain-solver.md](../../../product/opencode/agents/domain-solver.md)**（L45）：將「宿主不據此強制停止」更正為準確描述——`remaining_min`、`turn_elapsed_min`、`turn_model_calls` 為宿主提供的進度事實；當本 run 配置 M5 時間保留量（`solverClosureReserveMs`／`solverClosureNoCandidateReserveMs`）或呼叫上限（`solverClosureAfterModelCalls`）時，達門檻將切入 `solver closure` 停用新探索工具（仍不直接強制中止會話）。
- **[apps/opencode-plugin/src/index.ts](../../../apps/opencode-plugin/src/index.ts) 與 [control-service.ts](../../../apps/launcher/src/control-service.ts)**：
  - 更新 `completion.request` 工具說明（L106），移除「候選位元組須出現於宿主 HTTP 捕獲」的過時限制，對齊 [completion-tools.ts](../../../apps/launcher/src/completion-tools.ts)（L135–L146）現行規則（`captureResources` 僅記錄出處、不阻斷 `oracle_first`）。
  - 更新 `http.request` 說明（L122）補述 `use_cookies` 語義；更新 `challenge.assign` 說明（L110）標明預設調查角色為 `domain-solver` 且 `recon` 預設停用（保留 `schemas['challenge.assign'].role` 與 `ROLES` 中的 `recon` 列舉值以維持停用角色拒絕測試相容），並在 `control-service.ts` L2575 依 `this.disabledRoles.has('recon')` 動態生成 `engineer` 拒絕訊息。
- **評估設定檔與 `experience.sqlite` 隔離選項**：
  - 舊格式範例 `config/release-profile.example.json`、`config/release-profile.m1-bailian-deepseek-v4-flash.example.json` 已於 `config/README.md` L65–L68 明確標記為拒絕測試樣本，且因 `tests/bootstrap/test-harness.test.ts` L18／L22 顯式斷言 `loadReleaseProfile` 拒絕它們而刻意保留不刪；
  - 新增符合 [config/release-profile.schema.json](../../../config/release-profile.schema.json) 的評估基線範例 [config/release-profile.eval-baseline.example.json](../../../config/release-profile.eval-baseline.example.json)（顯式開啟 M5 參數、`allowHttpBatch`、`allowCallbackRespond`、`allowCallbackHttpStatic`、`callbackMaxActivePerSession: 6`、`deployment.mode: "local-docker"` 與 `learning.enabled: false`），並登記於 `config/README.md`；
  - 於 [apps/launcher/src/launch.ts](../../../apps/launcher/src/launch.ts) 的 `LaunchOptions` 與 `parseLaunchArgs` 新增選填 `--experience-db <isolated|path>`：未指定時維持預設 `join(runsRoot, 'experience.sqlite')`（`shared`）；設為 `isolated` 時建於 `join(real.state, 'experience.sqlite')`；自訂路徑檢查位於倉庫、`product/` 與 git 工作樹之外；於 `state/run.json` 記錄 `experienceDbMode`。

### 2.3 普通實現細節（留給執行者決定）

- `preview()` 共用輔助函式的擺放檔案位置（獨立小模組或由 `http-tools.ts` 匯出）。
- `CookieJar` 內部時間注入點（`now?: () => number`）與單測輔助寫法。
- `skillReferencesPending` 超過上限時的淘汰順序與結構名稱。

---

## 3. MVP-2：凍結基線後的高槓桿優化（候選規劃，待基線數據後逐項啟動）

本節項目**不併入 MVP-1**，須在 MVP-1 凍結並完成授權基線評估後，逐項以單變量對照驗證：

1. **Plugin 工具描述瘦身（目標 24.6 KB → 約 9–11 KB）**：重寫 `apps/opencode-plugin/src/index.ts` 中 `descriptions`，移除與 `product/AGENTS.md` 重複的流程長文與已停用 `Recon only:` 條款，僅保留各工具的參數約束、不可繞過的安全／拒絕語義與回傳結構；須以契約測試鎖定關鍵拒絕提示不流失，並在真實對照中驗證每輪輸入 token 降幅與工具誤用率不惡化。
   - **進度（2026-12-08，已提交 `a30b94ab`，完成確定性測試與單題配對驗收）**：29 個受管工具描述總量 24,067 → 11,090 bytes（上限 11,264）；`domain-solver` 18 個顯式描述 13,509 → 6,521 bytes（上限 6,800）。依 `product/opencode/opencode.json` 啟用角色的 `ctf_*` 工具描述合計：`coordinator` 8,345 → 3,751、`domain-solver`（20 工具，含 2 個預設描述）13,747 → 6,759、`engineer` 9,817 → 4,607、`verifier` 8,456 → 3,755、`recovery-critic` 3,116 → 1,152 bytes。未改 `schemas`、`strictArgs`、`managedToolId`、RPC 邏輯、`apps/launcher/` 或 `product/`；既有描述斷言原樣通過。新增 [mvp2-plugin-descriptions.test.ts](../../../tests/contract/tool-contracts-and-budgets.test.ts) 鎖定總量區間 `[6000, 11264]`、`domain-solver` 上限、無 `Recon only:`、`job.run` 基礎描述不含 `inventory`，以及 12 個工具的拒絕／安全／邊界字眼。單題配對 run（`eval-mvp2-1-plugin-desc-20261208-speed-web-easy3`，對照 `482be000`）解出（SOLVED），平均 input／call 由 2,445 降至 2,071（−15.3%）、路徑 deny 2→1（首筆 44 B 被拒後走入 `verifier` 路徑，共 81 calls／237,999 tokens）。**待驗證**：多題批次中的平均 input tokens 降幅與工具誤用拒絕率穩定性。
2. **按角色覆寫模型（`mergeAgentOptions` 擴充，首選 `recovery-critic` 單變量 A/B）**：於 [launch.ts](../../../apps/launcher/src/launch.ts)（L145–L165）放行選填 `agent.<role>.model`（嚴格校驗為 `loaded.config` 已定義的 `provider/model`、寫入 `evidence/inventory.json` 與 run metadata、共用全 run token／呼叫預算）。僅於基線完成後對 `recovery-critic`（每 run 僅呼叫 1–3 次）做單變量驗證，不全面替換模型。
   - **進度（2026-12-08，已提交 `9434169c`，完成確定性測試與預設單模型路徑端到端驗收）**：`mergeAgentOptions` 放行選填 `agent.<role>.model`，每項只接受 `options`／`model`（至少一個），按第一個 `/` 切分並要求 provider 與 model 在運行設定中宣告為物件，拒保留名稱；依 OpenCode 1.19.3 語義核對 `disabled_providers`（優先）、`enabled_providers`（`[]` 全拒）、`whitelist`（`[]` 全拒）與 `blacklist`。[server.ts](../../../packages/opencode-bridge/src/server.ts) 的 `loadOpenCodeConfig` 於引擎啟動前檢核 provider 層與模型層 `provider.npm` 的預裝 adapter 白名單、清單型別與 `null` 模型項；`disabled_providers` 同步轉送求解與題後學習設定（學習仍只用頂層模型）。模型證據分三層落盤：`configuredAgentModels`（`state/run.json`、`evidence/inventory.json`、timeline `inventory` 事件）、原樣保留的 `agents[].model`、`admissions.json` 每筆准入的 `observedProvider`／`observedModel`（缺失記 `null`，回傳給 plugin 的值不變）。說明見 [config/README.md](../../../config/README.md)；新增 [mvp2-agent-models.test.ts](../../../tests/contract/opencode-config.test.ts) 70 項。預設單模型路徑端到端驗收（`eval-mvp2-2-verify-20261208-speed-web-easy4`，未啟用角色模型切換）一次解出（`speed-web-easy4`，2m14s，107,459 tokens，29 calls，0 拒絕），三層證據落盤完整一致。**待驗證**：跨角色模型實切分支與 `recovery-critic` 單變量 A/B run（依使用者指示暫不啟用模型切換）。
3. **C5 候選：`recovery-critic` 對工作簿已引用 `evidence_refs` 的有界唯讀存取**：延續[角色復核閉環設計 §1](2026-12-04-design-v1-role-review-and-coordination-closure.md#1-核心決定與分批範圍)的未定候選，由宿主嚴格限定 Critic 僅可讀取本題現行工作簿 `evidence_refs` 白名單內的 `artifact`（含總位元組與次數上限，仍禁 `workspace.*` 與任意 `recon.read`）；是否立項取決於基線批次中「Solver 誤讀原件導致 Critic 繼承錯誤」的實際佔比。
   - **2026-12-08 9 題基線判定（暫不立項）**：`eval-baseline-20261208-9web` 共 5 份 Critic 筆記、`P6 tested_non_exec = 0`，未解 4 題均非因 Critic 繼承 Solver 誤讀原件導致（0/9），未達觸發條件。
4. **Callback 增量能力（以 `acdb7457`／`53511ef6` 為起點）**：基線若仍顯示需要頻繁輪換回應或超大靜態檔，再評估新增 `callback.update`（不扣累計建立額度）、靜態回應 `body_path` 支援，以及經獨立 SSRF／scope 風險審查後的 opt-in HTTP `302` 重定向。
   - **2026-12-08 9 題基線判定（暫不立項）**：僅 2 題使用 callback（`MHGA` 7 create／0 deny、`speed-web2` 1 create／0 deny），其餘 7 題 0 次，現行 6 活躍槽位與累計建立額度均未觸頂。

---

## 4. 重要未知與候選

| 問題及其對目標的影響 | 候選與代價 | 最小驗證 | 成立／不成立／證據不足後的去向（含 2026-12-08 9 題基線結論） |
| --- | --- | --- | --- |
| `http.batch` 停滯納入、2-step 交替（`job.run ↔ http.request`）、動態 nonce 去雜訊與 `recordWorkbookEntry` 無條件清零 streak：現行停滯偵測是否真的存在高頻漏報或誤報？ | 候選 A：維持現狀不動；候選 B：補 `http.batch` 每項 `bodySha256` 後納入停滯，並視誤報／漏報比例調整清零與周期規則（代價：啟發式過敏會提早中斷有效盲注或收窄探索）。 | 凍結 MVP-1 跑完授權基線後，使用 `tests/manual/closure-trigger-replay.py`（已移除，原檔見 commit `6a6c214`） 離線統計 5 項 closure 指標與 workbook 重置頻率。 | **9 題基線結論：維持現狀**（8/8 次 `solver.closure` 全由 `turn_model_calls = 24` 觸發，0 次由停滯觸發；`http.batch` 55/1 正常；成功回合 8–23 calls）。 |
| 進入 `solver.closure` 後因 `doom_loop: "allow"` 缺乏硬停止上限，模型是否實際會反覆呼叫被拒工具空燒 token？ | 候選 A：不加硬停，維持現有拒絕提示；候選 B：同次 execution 進 closure 後累計 N 次探索被拒或 M 次模型呼叫自動 `stopChild`（代價：可能打斷正要交回的最後一輪）。 | 離線統計基線 run 中 `solver.closure` 之後的 `tool.before` 被拒次數與消耗 token。 | **9 題基線結論：不成立，不加硬停**（8 次 closure 後到該次 execution 交回平均 5.25 calls，探索被拒僅 0–1 次／closure，總計 4 次，無空燒）。 |
| `recovery-critic` 與同題活躍 `domain-solver` 並發目前僅靠 `coordinator.md` L26 約束，是否需要宿主強制互斥？ | 候選 A：維持提示詞約束；候選 B：宿主於 `registerDispatch` 按**同題**強制互斥（須等 Solver 執行真正 settled，不可只看 `task.stop` 已發出，絕不全域鎖他題）。 | 查核基線 run 審計紀錄中同題 Critic 與 Solver 重疊執行的發生次數。 | **9 題基線結論：維持提示詞約束**（依 `task-executions.json` 精確執行區間，9 題 Critic 與同題 Solver 重疊次數 = 0）。 |
| `workspace.read` 全檔讀入記憶體與 `outputSources`／`job.stream.chunks` 常駐堆記憶體，在多題長 run 下是否造成 OOM 風險？ | 候選 A：維持記憶體來源並設定每 run 總保留額與額滿語義；候選 B：`workspace.read` 改為分區間讀取，可信捕獲溢寫至宿主私有 `state/`（非容器可寫的 `work/`，並維持重啟不自動恢復可信捕獲契約）。 | 壓測單 run 高頻 4 MiB HTTP 回應與大檔分頁讀取的 RSS 峰值。 | **9 題基線結論：暫不改架構**（9/9 均正常完成 `hasError=false`，未見 OOM；4 MiB 高頻壓測按需另計）。 |
| `method_index` 僅剩 616 bytes（2,456／3,072），新增 Crypto／Misc／Reverse Skill 時將觸頂；且 `matchDispatchReferenceNames` 不辨否定語氣。 | 候選 A：收緊單檔說明字數先撐過現有 5 Skill；候選 B：將 `method_index` 依題型／兩層索引拆分，並對否定語境（如「不要用 X」）做最小詞法過濾。 | 新增第一個非 Web Skill 前量測 `method_index` 位元組數；離線掃描歷史派單檢視否定語氣誤觸次數。 | **9 題基線結論：按原條件延後**（5 Skill 正常運作，Refs 送達 10 次分散於 6 題；待實際新增第 6 個 Skill 前再處理）。 |

---

## 5. 驗收

### 5.1 MVP-1 核心成功場景與原始失敗反例（全數以無模型確定性契約測試覆蓋）

| 項目 | 必須通過的正向場景與原始失敗反例 |
| --- | --- |
| `http.batch` 逾時與併發 | （1）批次 `timeout_ms: 25000` 請求慢速本地 stub（延遲 16–18 秒，或以注入逾時上限測試）不再在 15 秒被截斷；（2）在途 1 組 8 項 batch 執行中，同題第二個 `http.request` 或 `http.batch` 必遭 `http limit` 拒絕；前批結束後恢復放行。 |
| `CookieJar` | （1）`Max-Age=0` 與過去 `Expires` 立即刪除既有 Cookie，不再帶出；（2）同 origin 下 `/a` 與 `/b` 的同名 Cookie 共存且依最長路徑優先排序；缺省 `Path` 按請求路徑推導；（3）`POST -> 302 -> GET` 移除 `Content-Type`，`HEAD -> 303` 保持 `HEAD`；（4）授權內跨 origin 跳轉不轉發顯式 `Cookie`／`Authorization`；（5）`use_cookies: false` 在整條跳轉鏈不讀不寫共享 jar。 |
| `control-rpc` 上限與 413 | （1）1 MiB `base64` 與 1 MiB 含控制字元 `utf8` 的 `workspace.write` 成功通過 RPC 寫入並仍執行解碼後 1 MiB 上限；（2）超過 8 MiB 的序列化請求回傳 HTTP `413` 與 JSON `{"error":"denied: request too large"}`，plugin 向上拋出 `denied: request too large`。 |
| Skill References 生命週期與 `redirect` | （1）`context.prepare` 後若 `model.call` 被拒，下一次正常 `model.call` 仍能送達該參考檔；（2）兩次連續 `tool.execute.after` 在下一次 `model.call` 前不重複組裝同一份 24 KiB 區塊；（3）`compacting` 不誤將參考檔標記為已送達；（4）Solver A 經 `trigger: 'dispatch'` 收到參考檔後，Coordinator 發出 `redirect` 再指派 Solver B 時，`challenge.assign` 的 `undelivered_skill_refs` 重新包含該參考檔。 |
| `redirect` 建卡告警 | （1）依新順序先寫足與 `required_checks.length` 相符筆數的 Coordinator `questions` 卡再呼叫 `progress.note(route="redirect")` 時無告警；（2）少寫卡（例如 2 條檢查僅寫 1 張卡）時仍發出非阻斷告警。 |
| `preview()` 前綴解碼 | （1）>2 KiB 有效 UTF-8 正文即使在 2 KiB 切點剛好切開多位元組字元、或第 3,000 byte 出現非法位元組，仍正確回傳前綴文字；（2）`<= 2 KiB` 且真實 EOF 含殘缺 UTF-8 或前綴含 `\0` 時回傳 8 bytes hex；（3）空緩衝預設回傳 `'empty'`（`callback.poll` 為 `'empty'`，`http.request` 為 `''`）。 |
| 評估隔離與文案／設定 | （1）`--experience-db isolated` 將 `experience.sqlite` 建於 `runDir/state/` 且不讀寫 `runsRoot/experience.sqlite`，省略旗標則維持原預設；（2）新評估範例 profile 通過 `loadReleaseProfile` 與 JSON Schema 驗證；（3）`docs-lint.test.ts` 與 `repo-boundaries.test.ts` 全綠。 |

### 5.2 局部與整合驗收要求

- 執行 `npm run typecheck`、`npm run build`、`npm test` 全套確定性測試通過，不得調高任何 lint 基線或削弱既有契約斷言。
- 若調整了 `challenge.assign` 或 `redirect` 告警相關文字，確認既有 `r20`–`r33` 契約測試全數通過並對照語義更新。

### 5.3 本輪不證明什麼

- MVP-1 確定性測試只證明**工程契約與邊界修復成立**，不證明真實模型解出率提升、token 節省或停滯誤報率下降。
- 真實模型行為與基線穩定度（例如 9 題 × 3 次）須在 MVP-1 凍結後，依使用者另行授權的目標、模型與 token 預算獨立驗證。

---

## 6. 延後項與明確不做

| 能力 | 當前為何不需要／不納入 | 重新考慮的具體觸發條件 | 延後後仍須遵守的限制 |
| --- | --- | --- | --- |
| 重新啟用 `autocompact`／`prune` | [空正文恢復設計 §3](2026-10-26-design-v1-c-empty-result-recovery.md#3-结果分类规则) 明確依賴關閉 auto compaction／prune，且 `OPENCODE_DISABLE_AUTOCOMPACT`、`opencode.json` 與內建 compaction agent 三處連動，單獨開啟會破壞終態分類契約。 | 授權基線出現顯著 128K 視窗溢位失敗，且已同步重設空正文完成鏈分類與 compaction 重送測試。 | 維持三處一致關閉，不得零星刪除其中單一開關。 |
| 容器內受控 loopback 代理／原始 HTTP／WebSocket／受管 TCP client／瀏覽器介面 | 涉及容器網路隔離（`--network none`）、SSRF scope 強制與新工具安全面，遠超基線修復範圍。 | 凍結基線顯示多題穩定受阻於自適應盲注逐跳延遲或協議拒絕，而非既有工具可解。 | 任何擴張仍須由宿主強制白名單 scope、速率上限與審計，不放開容器直連外網。 |
| `control-service.ts` 模組拆分與 `prepareContext` 增量快取 | 屬純結構重構，在凍結評估基線前大改易引入非預期回歸。 | MVP-1 基線凍結並完成首輪 27-run 評估，或新增功能前需要降低單檔維護風險。 | 拆分須保持 RPC／審計／狀態機契約 100% 等價。 |
| 清理閒置 `packages/*` 與壓縮 `docs/gates/`（413 MB） | 需先核對所有歷史契約／整合測試與 gate 證據引用，不影響運行時基線。 | 另立專屬倉庫維護任務並確認測試與文件連結完整遷出或歸檔。 | 不得刪除現行 `docs/superpowers/` 仍引用的最小原始證據。 |
| 再壓縮為 4 角色（下放 `package.publish` 給 Solver）、引入 RAG／向量庫、全面換貴模型、自動改寫產品提示詞 | 破壞最小權限邊界或過早複雜化，與既有設計原則相悖。 | 明確放棄獨立打包／驗證隔離模型，或單一題庫規模遠超扁平檔案結構。 | 維持 5 活躍角色與最小權限邊界。 |

---

## 7. 驗證和實施結論

| 結論 | 基線／條件 | 驗證層次與結果 | 證據位置 | 未覆蓋或限制 |
| --- | --- | --- | --- | --- |
| 外部診斷核驗與設計定案 | `53511ef6`（對照 `ee4800ff` 外部診斷＋Codex `gpt-6.2-astra` 獨立只讀覆核） | 靜態實碼核驗完成；未執行程式碼修改或真實模型 run | 本設計 §1.1 | 僅為靜態實碼核驗，待授權後進入 MVP-1 實施與確定性驗收 |
| MVP-1 實施與無模型確定性驗收 | `482be000`（基於 `53511ef6` 實施 §2.2.1–§2.2.7；本地 HTTP stub、fake `@ctf/opencode-bridge` 與合成 Skill／工作簿；保留 2 份供 `test-harness.test.ts` 拒絕驗證的舊格式範例） | `npm run typecheck`、`npm run build`、`npm test` 全數通過：**89 檔／1,266 項通過，0 失敗，0 unhandled errors**（含新增 [mvp1-audit-fixes.test.ts](../../../tests/contract/workspace-and-intake-tools.test.ts) 11 項、更新 [r24-undelivered-skill-refs-retrigger.test.ts](../../../tests/contract/skill-references-delivery.test.ts) 與 [workbook.test.ts](../../../tests/contract/workbook.test.ts)，以及 `docs-lint.test.ts` 9 項／`repo-boundaries.test.ts` 10 項） | §2.2、§5.1；實作檔案 [control-service.ts](../../../apps/launcher/src/control-service.ts)、[http-tools.ts](../../../apps/launcher/src/http-tools.ts)、[control-rpc.ts](../../../apps/launcher/src/control-rpc.ts)、[preview.ts](../../../apps/launcher/src/preview.ts)、[callback-tools.ts](../../../apps/launcher/src/callback-tools.ts)、[launch.ts](../../../apps/launcher/src/launch.ts)、[apps/opencode-plugin/src/index.ts](../../../apps/opencode-plugin/src/index.ts)、[coordinator.md](../../../product/opencode/agents/coordinator.md)、[domain-solver.md](../../../product/opencode/agents/domain-solver.md)、[release-profile.eval-baseline.example.json](../../../config/release-profile.eval-baseline.example.json) | 僅證明確定性工程契約與邊界修復；真實模型端到端表現見下方單題驗收與待授權多題基線 |
| MVP-1 單題端到端驗收 | `482be000`；`speed-web-easy3`（`local-docker`、`--experience-db isolated`、`volcano-plan/volcengine/deepseek-v4.1-flash`、`thinking=enabled`、800k tokens／20m、0 retry） | **SOLVED**（1 次 `accepted`／`oracle_first`），牆鐘 168.2 s、93,174 observable tokens（input 70,917）、29 calls／3 sessions、`allow:false` 2 筆（均為路徑邊界回饋）、`experienceDbMode=isolated` 獨立寫入 `state/experience.sqlite`、`http.batch` 1/0、Skill ref 送達 1 次（`trigger: dispatch`） | run-data `eval-mvp1-baseline-20261208-speed-web-easy3`（`report.md`、`summary.json`） | 單題 n=1 樣本，只證實 MVP-1 端到端求解與隔離鏈路成立，不代表多題解出率或停滯統計 |
| MVP-2 #1 Plugin 工具描述瘦身與無模型確定性驗收 | `a30b94ab`（基於 `482be000`，只改 [apps/opencode-plugin/src/index.ts](../../../apps/opencode-plugin/src/index.ts) 的 `descriptions`；未改 schema、RPC、`apps/launcher/` 或 `product/`） | `npm run typecheck`、`npm run build`、`npm run test:deterministic`（79 檔／1,230 項）與 `npm test` 全數通過：**90 檔／1,272 項通過，0 失敗**（含新增 [mvp2-plugin-descriptions.test.ts](../../../tests/contract/tool-contracts-and-budgets.test.ts) 6 項，`docs-lint.test.ts` 9 項／`repo-boundaries.test.ts` 10 項）；描述總量 24,067 → 11,090 bytes，`domain-solver` 18 個顯式描述 13,509 → 6,521 bytes | §3 #1 | 只證明描述體積與鎖定字眼成立；真實配對觀察見下一列 |
| MVP-2 #1 單題配對驗收 | `a30b94ab`；`speed-web-easy3`（同 `482be000` 條件配對、0 retry） | **SOLVED**（2 次提交：首筆 44 B `rejected` 後由 `verifier` 收斂、最終 43 B `accepted`），牆鐘 538.3 s、237,999 tokens（input 167,721）、81 calls／5 sessions；平均 input／call 2,445 → **2,071（−15.3%）**；路徑 deny 2→1（其餘 5 筆為既有契約護欄）；`post-fix-verify.py` PASS | run-data `eval-mvp2-1-plugin-desc-20261208-speed-web-easy3`（`run-report.md`、`summary.json`、`audit-manifest.json`） | 單題 n=1 樣本受模型輸出隨機性影響，不可單獨歸因總 token 變化；多題穩定性待授權批次 |
| MVP-2 #2 按角色覆寫模型與載入／證據加固（無模型驗收） | `9434169c`（基於 `a30b94ab`，改 [launch.ts](../../../apps/launcher/src/launch.ts)、[episode-learning.ts](../../../apps/launcher/src/episode-learning.ts)、[control-service.ts](../../../apps/launcher/src/control-service.ts)、[server.ts](../../../packages/opencode-bridge/src/server.ts)；未改 `product/`） | `npm run typecheck`、`npm run build`、`npm run test:deterministic`（80 檔／1,301 項）與 `npm test` 全數通過：**91 檔／1,343 項通過，0 失敗**（含新增 [mvp2-agent-models.test.ts](../../../tests/contract/opencode-config.test.ts) 70 項、[opencode-config.test.ts](../../../tests/contract/opencode-config.test.ts) 產品資產無角色 `model` 1 項；[control-service.test.ts](../../../tests/contract/control-service.test.ts) 補上兩個 `null` 觀測欄位） | §3 #2；[config/README.md](../../../config/README.md) | 只證明配置校驗、轉送與證據分層；fake `@ctf/opencode-bridge` 不證明 OpenCode 實際按角色切換模型 |
| MVP-2 #2 預設單模型路徑端到端驗收 | `9434169c`；`speed-web-easy4`（同配置、**未啟用**任何 `agent.<role>.model`、0 retry） | **SOLVED**（1 次 `accepted`／`oracle_first`），牆鐘 134.1 s（2m14s）、107,459 observable tokens、29 calls／3 sessions、`allow:false` **0** 筆、`http.batch` 2/0、`post-fix-verify.py` PASS；三層模型證據落盤完整：`state/run.json` 與 `inventory.json` 記 `configuredAgentModels={}`、引擎 5 角色 `model` 0 虛構、`admissions.json` 29/29 皆記 `observedProvider` 與 `observedModel` | run-data `eval-mvp2-2-verify-20261208-speed-web-easy4`（`run-report.md`、`summary.json`、`audit-manifest.json`） | 依指示未啟用角色模型切換，跨角色實切分支與 `recovery-critic` 單變量 A/B 均未曝露 |
| 9 題中等／速度 Web 凍結基線批次 | `f1ce8390`（與 `9434169c` 相同 `dist/`）；9 題 × 1 次、2 題並行、`local-docker`、`--experience-db isolated`、`volcano-plan/volcengine/deepseek-v4.1-flash`（`thinking=enabled`、無角色模型覆寫）、單題 800k tokens／20m／120 calls／16 jobs、0 retry | **5/9 SOLVED**（`Jtools`、`speed-web-easy1`、`speed-web-easy2`〔由 12/05 未解翻正〕、`speed-web-easy3`、`speed-web-easy4`）；4/9 未解（`MHGA`、`cutter`、`speed-web2`、`speed-web4`，均 0 提交正常結束）。總消耗 **1,994,006 observable tokens**（總預算 27.7%）、546 calls、平均 2,474.1 input／call；`post-fix-verify.py verify/check` PASS、9/9 三層模型證據與隔離全過、Critic 5 筆記／9 視圖 0 截斷、`P6 tested_non_exec = 0`；依本批實測暫不立項 MVP-2 #3／#4 與 §4 五項。新觀察：全批 65 筆拒絕中 `workspace path`（19）與 `recon.note`（16）佔 53.8%；`MHGA`／`speed-web4` 撞 `maxToolJobs=16`；已解題 `speed-web-easy3`／`easy4` 在 `stop_and_report` 仍觸發非阻斷 Critic／候選提醒 | run-data `eval-baseline-20261208-9web`（`batch-report.md`、`audit-manifest.json`、`closure-replay.json` 及各題 `run-report.md`） | 每題 n=1（非 ×3 波動度批次）；與 12/05 基線預算上限不同不可作單變量歸因；跨角色模型實切仍未曝露 |

---

## 8. 總設計與文件入口同步

- **涉及的整體決策與相鄰設計**：不變更[核心設計 v1](2026-10-22-ctf-agent-design-v1.md)架構不變條件；已同步更新 [G 最小版](2026-10-23-design-v1-g-solver-minimal.md#101-當前要接入的部分)（`http.batch`、`CookieJar`、`preview()`）、[Skill 參考檔隨載入送達](2026-11-29-design-v1-skill-reference-delivery.md#5-工程驗收無模型契約測試已通過)（三段送達狀態與 `redirect` 後重設）與[角色復核閉環與協調流程優化](2026-12-04-design-v1-role-review-and-coordination-closure.md#5-驗收結果與待驗證邊界)（`redirect` 建卡順序、筆數檢查與 `deliveredFiles` 重設）。
- **文件入口同步**：本設計已登記並更新於 [docs/superpowers/README.md](../README.md)。
- **後續可選推進方向（待使用者決定）**：
  1. 針對本批基線浮現的高頻低成本問題立項微調（已解題 `stop_and_report` 免重複觸發 Critic／候選提醒、評估中等題 `maxToolJobs`/`maxSteps` 預設、`workspace path`／`recon.note` 摩擦）；
  2. 後續需要時另行授權 MVP-2 #2 跨角色實切驗證（`recovery-critic` 單變量 A/B）或 6 題困難／5-role 基線批次。
