# V17：測試規模優化與壓縮設計

狀態（2026-12-18）：V17-P0～P8 已實作並通過無模型終驗；檔案數與版本檔整併達標，行數與重複量測未達原目標，已於 §8 如實記錄差額。

## 1. 背景、目標與非目標

V16 已解除角色文案鎖、精簡提示詞與 Skill 入口，但 `tests/contract/` 仍有 108 份測試檔、34,940 行，連同 3 份輔助檔為 111 檔／35,323 行；全倉 120 個測試檔、2,131 項測試。本設計承接 [V16 §3.3 增量治理](2026-12-18-design-v16-context-slimming-and-test-governance.md)，針對跨版本檔碎片化、重複 scaffold／fixture 與等價重複斷言做有證據的整併。

目標與硬性邊界：

- 契約測試檔由 108 檔降至 **≤ 55 檔（目標 49 檔）**，全倉測試檔由 120 檔降至約 61–67 檔。
- 契約測試總行數目標 **≤ 28,500 行**（硬上限 ≤ 30,000 行；含輔助檔硬上限 ≤ 30,500 行）；單一契約測試檔 **≤ 1,200 行**。
- 消除所有跨領域的 `vN-*`、`rNN-*`、`mvp*`、`stage1-*`、`capability-enhancement-v1` 測試檔，依功能領域歸檔。
- 重複 scaffold／helper 程式碼以固定規則量測（含新增 helper）降低 **≥ 60%**；preamble 行數只作觀察值，不作硬指標。
- 測試項數不是下壓指標：參數化維持展開項數，只有經逐條等價證明的重複案例才可移除，並在案例清冊記錄替代保障。
- 每單保留全部原始失敗條件、負向樣本、邊界值、權限、隔離、去敏、v2 遷移與反洩漏保障。

非目標：

- 不改 `apps/`、`packages/`、`config/`、`product/`、`docker/` 或任何產品行為、權限、預算、工具契約與預設值。
- 不調高 `docs-lint`、`repo-boundaries`、角色、Skill、工具描述或任何既有上限；不改 `docs-lint-baseline.json`。
- 不建立新的巨型綜合檔；不新增 `vN-*.test.ts`；不啟動容器、目標連線或真實模型 run。
- 不以 mock 取代真實 socket、PTY、SQLite 或 process 回歸換速度；不以移動程式碼、提前放置 `describe` 或改量測定義假造節省。

## 2. 冗餘來源與證據口徑

1. **版本／輪次檔碎片化**：依檔名規則 `^(v\d|r\d|mvp|stage1|capability-enhancement-v1)` 共 **34 份**（v* 18、r* 11、mvp* 3、stage1 1、capability-enhancement-v1 1），橫跨多個功能領域。
2. **重複 scaffold**：各測試檔 preamble 合計約 5,711 行，但包含 import、獨立期望值、lint 實作與原樣保留的五份治理測試（約 511 行），因此只作觀察值；另以「重複 `mkdtempSync`／`afterEach`、`ControlService` mock client、本地 HTTP／TCP listener、Skill 目錄、`prepare`／`parseBody`、fixture 建構」的固定規則量測重複程式碼，涵蓋新增 helper。
3. **等價重複斷言**：例如角色檔位元組上限在 V14 工具矩陣、V11、V12、V14.1 重複；29 工具描述預算在 MVP-2、V4、V14、V15 部分重複；`eval-primary`／`eval-baseline` 設定在 V8、V9、V10、V11、V12、V13、V14 重複讀取；`post-fix-verify.py --self-test` 在 V8 與 V13 重複執行（但斷言強度不同，見 §3.4）；Critic 唯讀權限在 V9、V10、V11、V14.1 重複查詢。所有刪除資格須逐條證明等價。
4. **微型單點檔**：**37 份** ≤150 行測試檔各自承擔 Vitest `pool: 'forks'` 的 worker 與模組載入成本。

量測口徑：行數採 `wc -l`；檔數含 `tests/contract/*.test.ts`；耗時固定 Node、Vitest、worker 設定及相同機器，基線與終驗各至少三次，報告中位數及範圍；不推算模型 token 或真實解題收益。

## 3. 目標結構與舊檔對應

原則：依功能領域歸檔；既有 4 份超過 1,250 行的巨檔拆分，且不製造新的巨型綜合檔。下列為 108 份舊測試檔的完整去向；拆分後行數若仍逼近 1,200 行，允許使用 55 檔硬上限的餘裕再分檔。

### 3.1 Closure / Critic / Warnings / Progress（6 檔）

- `solver-closure-and-stagnation.test.ts` ← `solver-stagnation-closure` 全部＋`v14-concurrency-state-contracts` L108–208。
- `closure-cap-and-pacing.test.ts` ← `v11` L59–86＋`v12` L506–713（原檔拆分避免超過 1,200 行）。
- `critic-review-and-reads.test.ts` ← `v8-critic-closure-and-eval-primary` L69–415＋`v9` L96–211／L220–306（保留 L295–305 的正式 dispatch 建立 Critic、`allowCriticSettledOutputRead` 未設定與宿主准入／拒絕案例）＋`v14-1` L197–324＋`v14-critic-settled-read-and-salvage` L84–210＋`r35-critic-signals-and-deser-ref` 全部＋`v5` L602–637／L638–716（L602–637 為 Closure-to-Critic fixture，隨 Critic 搬移）。
- `review-closure-and-warnings.test.ts` ← `role-review-closure` 全部＋`r22` L229–319（保留空白 scope、supersedes、警告順序、161 字元拒絕、多作者、dropped、跨 challenge 與 audit detail 等獨立案例，先共用 fixture／集合整理，刪除資格待逐條等價證明）＋`r21` L158–188／L230–336（L158–188 為後兩組共用 fixture）＋`v12` L773–863＋`stage1-phase-optimizations` L82–124＋`mvp1-audit-fixes` L655–703。
- `critic-view-and-visibility.test.ts` ← `r22` L78–228＋`r32-time-reserve-and-redirect-warnings` 全部＋`v12` L714–772＋`v14-1` L96–196＋`r34` L55–126。
- `progress-ledger.test.ts`（保留原名）← 全部，改用共用暫存清理。

### 3.2 Callback / HTTP / Reachability（8 檔）

- `callback-deployment-and-reachability.test.ts` ← `dual-mode-callback` 全部＋`capability-enhancement-v1` L41–214（保留四種開關、各入口投影、角色隔離、delta 不重送與 read entry 檢查；重複的預設拒絕可共用 fixture，刪除資格待逐條等價證明）。
- `linux-callback-reachability.test.ts`（保留原名）← 全部（保留 advertiseScope、隱式部署模式與 Linux 回連檢查，避免與 deployment 檔合併後超過 1,200 行）。
- `callback-static-and-framing.test.ts` ← `r31-callback-http-static` 全部＋`v8-callback-and-http-diag` L98–485（`tcp_framing` 與 `http_routes`；L486–521 的 TLS／raw socket／adapter 輔助隨 HTTP 段搬移）。
- `callback-respond.test.ts` ← `r27-callback-respond` 全部（從 framing 檔拆出以控制行數）。
- `callback-hardening-and-reclaim.test.ts` ← `callback-hardening` 全部＋`r33-solver-callback-reclaim` 全部。
- `http-tools.test.ts`（保留原名）← `http-tools` 全部＋`mvp1` L273–443＋`v8-callback-and-http-diag` L486–521／L522–717（保留 TLS／raw socket／adapter 輔助與 V8-1B 連線重置 phase／插件錯誤透傳）。
- `http-batch-pacing-and-lifecycle.test.ts` ← `http-lifecycle` 全部＋`r26-http-batch` 全部＋`mvp1` L147–272＋`v12` L93–425。必須逐項保留 MVP-1 的 8 個實際並發到達／6+2 混用及恢復、V12 的 1／2／8／9／零請求／1+7／跨 challenge 隔離，以及 http-lifecycle 的 session／run 取消、DNS 前拒絕與回收；刪除資格待逐條等價證明。
- `http-ledger-and-reachability.test.ts` ← `http-ledger` 全部＋`target-reachability` 全部＋`target-unreachable` 全部；保留 `http-ledger` 的檔案層級 `vi.mock`（HTTP／DNS／fs）作用域，不能證明合併安全時維持專用檔。

### 3.3 Context / Workbook / Method-Index / Skills / Knowledge（7 檔）

- `workbook.test.ts`（保留原名）← 原檔 L1–1155，改用共用 fixture 與暫存清理；原 L1156–1244 的 Critic `closed_questions` 移往 provenance／review 檔。
- `workbook-provenance-and-evidence.test.ts` ← `workbook` L1156–1579＋`r36` L295–471。
- `method-index-and-prior-skills.test.ts`（保留原名）← 原檔 Suites A–D2（保留 `FORBIDDEN_REPO_CHALLENGES` 的可解析宣告形式與檔名）＋`r36` L472–638（含 L614–638 的 reference 結構、大小與反洩漏檢查）。
- `skill-references-delivery.test.ts` ← 原檔 Suites E–F＋`r36` L101–294＋`r24-undelivered-skill-refs-retrigger` 全部＋`r21` L189–229＋`r34` L127–160。
- `skill-delivery-lifecycle.test.ts` ← 原檔 Suites G–H＋`mvp1` L532–654（拆出避免超過 1,200 行；保留三階段送達與 redirect 重置）。
- `knowledge-guidance.test.ts` ← `offline-knowledge-guidance` 全部＋`v5` L72–601＋`v9` L308–353。
- `investigation-context-and-trace.test.ts` ← `investigation-context`＋`index-summary`＋`recon-complete-trace`＋`solve-roles-recording`＋`event-first-args` 全部。

### 3.4 Tool Contracts / Workspace / Jobs / Isolation / Prefetch / Runtime（8 檔）

- `tool-contracts-and-budgets.test.ts` ← `v14-tool-contract-matrix`＋`mvp2-plugin-descriptions`＋`v4` L35–65＋`v14-async-jobs-and-tail` L286–310＋`v15` L891–911。必須逐項保留：
  - V15 L891–900：插件匯出的 `MANAGED_TOOL_NAMES` 完整集合與數量、`STRICT_TOOLS` 精確集合與實際註冊工具、`MANAGED_TOOL_DESCRIPTIONS` 精確鍵集合；L909–911 另外四個通用描述的 fallback 規則。
  - V14 L115–125 宿主 `MANAGED_TOOLS` 與手工 schema 表比對、L136–141 部分描述大小與語義；V14 async L291–308 的 452／414／608 B 精確值。
  - MVP-2 L40–85 的有效工具非空、安全措辭與欄位限制；`challenge.assign` = 608 B、`http.batch` ≤ 294 B、29 工具 6,000–11,264 B、Solver ≤ 6,800 B。
  - V4 L35–39 可合併；L40–44 的額外工具預算預演須明示依賴 `opencode-config` L33–59 的 Solver 精確權限集合才成立，或保留原案例。
  - 移除已由本檔完整覆蓋的角色位元組上限重複（`v11` L127–130、`v12` L871–878、`v14-1` L325–332）；V15 L890–912 只可移除已證明由上述保留斷言覆蓋的部分。
- `workspace-and-intake-tools.test.ts` ← `workspace-tools`＋`workspace-view`＋`intake-tools`＋`capability-enhancement-v1` L215–274＋`mvp1` L486–531。
- `job-tools-and-async.test.ts` ← `job-tools`＋`v14-async-jobs-and-tail` L71–285。
- `job-start-cleanup.test.ts`（保留原名）← 原檔全部，保留檔案層級 `node:fs` mock 作用域。
- `slow-tools.test.ts`（保留原名）← 全部，補共用 fixture 與 `describe` 分組。
- `tool-isolation-and-images.test.ts` ← `tool-isolation`＋`tool-containers-cleanup`＋`tool-image-option`。
- `dep-prefetch.test.ts`（保留原名）← 全部＋`crate-prefetch` 全部，抽出重複 mock HTTP／DNS 輔助。
- `runtime-sessions.test.ts` ← `runtime`＋`runtime-batch-output`＋`runtime-interactive-sessions`。

### 3.5 OpenCode v2 / Config / Roles / ControlService / Lifecycle（10 檔）

- `opencode-config.test.ts`（保留原名）← 原檔＋`mvp2-agent-models`＋`v9` L212–218（權限案例只由此檔承接）＋`v10` L258–261＋`v11` L101–125／L133–138（保留靜態權限與宿主拒絕的區別）＋`v14-1` L333–348（移除重複靜態權限查詢，保留背景強制與執行句柄權限）。
- `opencode.test.ts`（保留原名）← 原檔全部。
- `opencode-v2-config-and-client.test.ts` ← `v15` Groups 1–5、Group 12、Group 13 的 L1974／L2044／L2068；另保留 Group 13 L1997 的 timeout 分類於 tracker 檔。
- `opencode-v2-plugin-and-dispatch.test.ts` ← `v15` Groups 6–11、Group 13 的 L1969／L2086；保留 L1610–1617 的短時限 `TOOL_CALL_DELTA` 案例（與 V10 的 90,000 ms 插件路徑案例並存或參數化，不刪除短時限邊界）。若加入 Group 13 後超過 1,200 行，允許再拆為 plugin 與 dispatch 兩檔。
- `parallel-static-analyst.test.ts` ← `v14-parallel-static-analyst` 全部，改用共用 fixture。
- `control-service.test.ts`（保留原名）← 原檔＋`c-denial-detail`＋`r21` L30–156＋`mvp1` L444–485＋`v14-concurrency-state-contracts` L77–107／L209–307。
- `role-compression-and-dispatch.test.ts` ← `role-compression-deterministic`＋`g-coordinator-stop`＋`g-team-integration`＋`v14-critic-settled-read-and-salvage` L211–342。
- `async-dispatch-lifecycle.test.ts` ← `g-async-lifecycle` 全部，補 `describe` 分組與共用 fixture。
- `launch-and-run-prep.test.ts` ← `launch-evidence`＋`run-prep`＋`launcher-default`＋`mvp1` L704–812；保留 `launch-evidence` 的檔案層級 bridge／檔案寫入 mock，不能證明合併安全時維持專用檔。

### 3.6 Model Reliability / Profiles / Diagnostics（4 檔）

- `model-reliability-tracker.test.ts` ← `model-reliability` L127–138（tracker 輔助）／L140–497／L664–749＋`v10` L17–240＋`v15` L1997（timeout 分類）。保留 V10 與 V15 兩種 `TOOL_CALL_DELTA` 輸入與時限（V10 經插件轉送、90,000 ms 與 legacy 行為；V15 直接注入、1,000 ms 的 999／1,000 ms 邊界）；保留 tracker 的 `SECRET` 測試常數與 `vi.restoreAllMocks()`；本檔需要暫存時自行建立與清理。
- `model-reliability-isolation.test.ts` ← `model-reliability` L10–11（`fake.start` bridge mock 與 `mockReset` 生命週期，由本檔持有）／L25–28（`SECRET`、暫存與清理，供 isolation 使用）／L97–126／L498–636／L750–1282；保留 isolation 所需的 `baseBudget`，由本檔自行定義或從共用 helper 取得。
- `release-profiles-and-budgets.test.ts` ← `eval-prep-and-decision-cases`（保留其 L139–144／L184–190 對 `LOCAL_CHALLENGE_NAMES` 的讀取）＋`v14-budget-config-validation`（保留 L7–31 的 RPC 啟動計數 mock）＋`model-reliability` L30–36（`baseBudget`／`profileWith`，由本檔自建暫存與清理）／L38–96／L637–663＋合併 `v8` L416–443、`v9` L75–94、`v10` L241–257、`v11` L36–58、`v12` L426–505、`v13` L220–229 的重複設定讀取與比對，保留所有算術不變量、README 核對、零匯入凍結自檢與 schema 驗證；各目的檔獨立建立所需暫存與清理，不共用 mutable `dir`。
- `eval-diagnostics.test.ts` ← `v8` L445–463（JSON／Markdown 報告）＋`v13` L69–219（移除重複的 `--self-test` 子進程，但只執行一次且沿用 V13 較嚴的 `.trim() === 'self-test ok'` 斷言）＋`v14-concurrency-diagnostics` 全部。

### 3.7 Delivery / Verification / Completion（2 檔）

- `delivery-artifacts-and-packages.test.ts` ← `artifacts`＋`d-artifact-handoff`＋`d-candidate-package`＋`v4` L69–143／L376–398＋`stage1` L125–187。
- `verification-and-completion.test.ts` ← `d-verifier-handoff`＋`d-verification-result`＋`d-trusted-completion`＋`d-h7-rpc-stop`＋`verifier-conditional`＋`v4` L144–375（含 `verifierReady`／`ECHO`）。

### 3.8 Learning & Experience（2 檔）

- `episode-learning.test.ts`（保留原名）← 原檔＋`learning-parse-output-cap`。
- `experience-store-and-tools.test.ts` ← `experience-store`＋`experience-tools`。

### 3.9 Supervisor / Hypothesis / Core Packages（3 檔）

- `hypothesis-manager.test.ts` ← `hypothesis-lifecycle`＋`hypothesis-progress`＋`hypothesis-routes`；保留 `hypothesis-fixtures.ts` 原路徑與 `experiment`／`ref`／`setup` 匯出供 integration 測試使用。
- `supervisor-responsibilities.test.ts` ← `responsibility-sessions`＋`responsibility-handoff`＋`responsibility-artifacts`＋`model.test.ts`。
- `core-packages.test.ts` ← `contracts`＋`state`＋`policy`＋`platform`。

### 3.10 Governance & Capability Benchmarks（5 檔，原樣保留）

- `docs-lint.test.ts`、`repo-boundaries.test.ts`、`root-instructions.test.ts`、`capability-v2-check.test.ts`、`capability-v3-l3-tasks.test.ts` 不改名、不合併。`capability-v2-check` 以正規表示式解析 `const NAME = [` 與單引號字串，`repo-boundaries` 的 `LOCAL_CHALLENGE_NAMES` 與 `method-index-and-prior-skills` 的 `FORBIDDEN_REPO_CHALLENGES` 必須保留可解析宣告形式，不得改為 `Object.freeze([...])`。

## 4. 共用 Fixture、Helper 與隔離硬條件

既有 `tests/contract/helpers/v2-plugin-test-harness.ts`、`eval-profile-expectations.ts`、`hypothesis-fixtures.ts` 維持原路徑與既有匯出；新增下列不含 `expect` 隱藏斷言的輔助檔：

- `helpers/temp-cleanup.ts`：每案例獨立清理 registry（`tempDir`、`register`、`cleanupAll`），逆序 `await`；個別清理失敗仍繼續回收並回報，不共用暫存根目錄。
- `helpers/control-service-harness.ts`：`ControlService`＋`ExperienceStore`＋腳本化 client 的具型別 fixture，提供綁定、dispatch、工具呼叫、context prepare／parse、`messageOf`、`jsonBytes`；保留所有 `RunBudget`、deployment、context、redactions、judges、challenges 選項，以及「未提供選項／顯式 false／無 store／未綁定」差異；直接注入 bindings 與正式 dispatch 分開，避免 fixture 自動授予測試原本要驗證的權限。
- `helpers/http-and-callback-harness.ts`：HTTP／TCP listener 與 cleanup、`LocalPassiveCallbackBackend` fixture；一般只綁 `127.0.0.1`，但 `http-lifecycle` 的 `127.0.0.1`＋`::1` 同 port 雙棧回歸須保留例外或專用 listener。
- `helpers/skill-fixtures.ts`：真實 Skill 複製、合成 Skill 建立、`context.presented` 記錄輔助。
- `helpers/contract-expectations.ts`：集中且凍結的手工期望值（角色體積上限、工具清單與描述預算、關鍵固定大小），與受測實作獨立；以靜態自檢禁止 `import`、`require`、`readFile`、`JSON.parse`。此自檢由 V17-P1 的 `tool-contracts-and-budgets.test.ts` 執行，不留在 P0 無人執行。

隔離硬條件：

1. 不共用 mutable client、store、bindings、計數器、假時鐘或暫存根目錄；每個案例獨立建立。
2. `vi.mock` 保留檔案層級所有權：`http-ledger`（HTTP／DNS／fs）、`job-start-cleanup`（fs 開檔故障）、`launch-evidence`（bridge／檔案寫入）、`v14-budget-config-validation`（RPC 啟動次數）不能證明合併安全時維持專用檔或專用隔離區塊。
3. helper 不吞例外、不做隱藏斷言、不提供可使負向案例空過的預設結果；所有核心斷言留在 `it(...)` 內清晰可見。
4. 期望值不得由受測實作匯出或跨檔複製；參數化須保留原失敗條件、負向樣本與邊界值。

## 5. 外部引用與不可破壞契約

- `docs-lint`、`repo-boundaries`、`root-instructions`、`capability-v2-check`、`capability-v3-l3-tasks` 全部保留原名與行為；`capability-v2-check` 與 `eval-prep-and-decision-cases` 對 `LOCAL_CHALLENGE_NAMES` 的讀取、`FORBIDDEN_REPO_CHALLENGES` 的可解析宣告形式不得消失；`hypothesis-fixtures.ts` 保留 `experiment`／`ref`／`setup` 匯出。
- 歷史 spec 相對連結須在移除舊檔的同一派單更新，實際需替換者為 6 份 11 處：MVP 歷史 spec（P1／P4／P6 依最後移除時點）、Linux callback（P3，原檔名保留故連結不變）、Capability eval（P1）、V9（P4）、V10（P5）、V11（P2）、V12（P3）。保留歷史提交與驗收事實，只更新連結目標。
- Manual `sourceFiles` 同步：P5b 更新 `d-trusted-completion`、`d-verification-result`、`d-verifier-handoff` 的兩個 `g-*` 引用為新目的檔；P7 更新上述三份及 `d-artifact-handoff`、`d-candidate-package` 的 `d-*` 引用。以靜態檢查確認路徑存在、清單無重複、搬出的必要 helper 仍在指紋範圍。
- 保留全部行為與安全契約：角色權限與預設停用、四層／V14 開關隔離、Critic 唯讀、Closure 單向與寬限、時間保留、Callback 拒絕順序、HTTP body pacing、v2 嚴格 Schema 與未知鍵、分頁安全、交付去重、未知結果不盲目重發、反洩漏與去敏。
- 負向樣本、精確邊界值（如 180,000／179,999 ms、160／161 字元、80／81 surrogate pair、24,576 B、嚴格 ASCII 空白、symlink／FIFO／`..`）不得在合併時遺失。

## 6. 串行派單、案例清冊與驗收

開工前先建立 HEAD 的完整案例清冊：以「原檔、完整 suite 名、展開案例名、關鍵失敗條件」為識別，記錄所有 `it`／`test`／`it.each` 展開項與 skip 狀態。每單核對新增、搬移、刪除、skip 差額；只記錄刪除的 `it` 不足以防止保留名稱卻減少內部迴圈、負向樣本或斷言。

每單只改測試、測試輔助與必要連結；每單完成後獨立通過：

```bash
npm run typecheck && npm run build && npm test
```

| 派單 | 範圍 | 主要異動與連動 |
| --- | --- | --- |
| V17-P0 | 案例清冊、量測口徑與最小清理 helper | 建立案例清冊與固定重複程式碼量測；新增 `temp-cleanup`／最小 helper；不改既有測試，零匯入自檢留到 P1 |
| V17-P1 | 工具契約、角色預算、設定與診斷 | `tool-contracts-and-budgets`（含 V15 獨立契約、自檢與 B1/B2 保留項）、`opencode-config`、`release-profiles-and-budgets`、`eval-diagnostics`；同步 Capability eval／MVP spec 連結 |
| V17-P2 | Closure / Critic / Warnings / Progress | 建立領域檔與拆分 closure cap；同步 V11 spec 連結 |
| V17-P3 | Callback / HTTP / Reachability | 建立領域檔，保留雙棧 loopback 與 B3 獨立案例；同步 Linux／V12 spec 連結 |
| V17-P4 | Context / Workbook / Method-Index / Skills / Knowledge | 拆分 workbook／method-index，建立 4 份領域檔；同步 V9／MVP spec 連結 |
| V17-P5a | OpenCode v2 遷移 | 拆解 `v15` 為 config/client 與 plugin/dispatch（必要時再拆）；同步 V10 spec 連結 |
| V17-P5b | ControlService / Dispatch / Launch / Model | 整併 control／role／launch／model；同步 manual `g-*` sourceFiles |
| V17-P6 | Workspace / Jobs / Isolation / Prefetch / Runtime | 建立領域檔，清理 workspace／jobs／isolation／prefetch／runtime 舊檔；同步 MVP spec 連結 |
| V17-P7 | Delivery / Verification / Learning / Supervisor / Core＋終驗 | 建立其餘領域檔，移除所有殘留舊檔，更新 manual `d-*` sourceFiles 與最終連結，輸出前後量測與案例差額表 |

每單驗收另須：

1. `docs-lint`、`repo-boundaries`、`root-instructions` 全綠，`docs-lint-baseline.json` 未變。
2. 案例清冊差額（新增／搬移／刪除／skip）與關鍵負向樣本核對；若移除任何案例，逐條列出「舊檔:行號 → 新檔:行號（等價覆蓋證明）」，參數化不得讓展開項數下降。
3. `git diff` 不觸及 `product/`、`apps/`、`packages/`、`config/`。
4. 每單有獨立可驗收提交，自身不留懸空引用；多次修改同一舊檔或共用 helper 時，依相反依賴次序回退；不得依賴下一單修復本單失敗。

## 7. 量測目標

| 指標 | V16 基線 | V17 目標 |
| --- | ---: | ---: |
| `tests/contract/*.test.ts` 檔數 | 108 | ≤ 55（目標 49） |
| `tests/contract/*.test.ts` 總行數 | 34,940 | 目標 ≤ 28,500；硬上限 ≤ 30,000（含輔助 ≤ 30,500） |
| 單一契約測試檔行數 | 2,166（4 檔 >1,250） | ≤ 1,200 |
| 跨領域 `vN-*`／`rNN-*`／`mvp*` 等檔 | 34 | 0 |
| 重複 scaffold／helper 程式碼 | 固定規則量測基線 | 降低 ≥ 60%（含新增 helper） |
| `npm test` 耗時 | 三次量測中位數／範圍 | 預期 33–40 秒；不作硬性門檻 |
| 測試項數 | 2,131 | 非下壓指標；僅移除經證實等價重複項 |

本設計只宣稱靜態結構、行數、檔數與無模型測試結果；不宣稱真實模型解題率、token 或延遲收益。

## 8. 實作與驗收紀錄

### 8.1 執行與回退

- 依 `multi-model-arch-dev-workflow.md`：方案由 Gemini 4 Neon 盤點；設計經 Codex GPT 6.3 Astra 三輪審計（r1、r2 需修訂，r3 APPROVED）；V17-P0～P4、P6、P7、P8 由 Claude Opus 5.5 High 實作；V17-P5a、P5b 因 Claude Opus 5.5 High 觸及 5 小時 API 額度上限（服務中斷、工作區無半成品殘留），依 §3.2 回退由 OpenCode DeepSeek V4.1 Flash Max 接手；額度恢復後 P8 由 Claude Opus 5.5 High 執行。
- 實作後送 Codex GPT 6.3 Astra 唯讀覆核，依其阻塞項修正：背景喚醒 `promptAsync` 條件、重複去敏來源、`allowHttpBatch` 顯式 `false` 透傳、共用暫存／listener／可變計數器隔離、launch fixture 作用域與 `fake.start` 未呼叫斷言、`temp-cleanup` 例外聚合、檔尾空行；另補齊 5 份 manual `sourceFiles` 的遞迴 helper 依賴閉包。
- 本輪未逐單建立 git commit（與 §6 獨立提交要求不同）；所有 V17 變更目前仍在未提交工作區，並與既有 `AGENTS.md`、`CLAUDE.md`、`docs/local-challenges.md` 修改分離。
- 未啟動容器、目標連線或真實模型 run；所有驗收均為無模型。

### 8.2 案例與指標實測

| 指標 | V16 基線 | V17 目標 | 實測 | 判定 |
| --- | ---: | ---: | ---: | --- |
| `tests/contract/*.test.ts` 檔數 | 108 | ≤ 55（目標 49） | **55** | 達成 |
| `tests/contract/*.test.ts` 總行數 | 34,940 | 目標 ≤ 28,500；硬上限 ≤ 30,000 | **33,361** | 未達硬上限（差 3,361） |
| 含 helper 總行數 | 35,323 | 硬上限 ≤ 30,500 | **35,312** | 未達硬上限（差 4,812） |
| 單一契約測試檔行數 | 2,166 | ≤ 1,200 | **1,133** | 達成 |
| 跨領域版本／輪次檔 | 34 | 0 | **0** | 達成 |
| 重複量測 `v17-dup-rules-1` | 3,791 | ≤ 1,516（降低 ≥60%） | **3,192**（降低 15.8%） | 未達目標（差 1,676） |
| 全倉測試檔 | 120 | 約 61–67 | **67** | 達成 |
| 全倉測試項數 | 2,131 | 非下壓指標 | **2,116** | 淨減 15 項（P1 等價去重） |

案例清冊核對：展開案例由 2,131 降至 2,116（契約 2,085→2,070、integration 42、bootstrap 4），收集時 skip 為 0；25 個舊名稱移除、10 個新名稱加入，淨減 15 項，全部集中於 P1；P2–P8 未再刪除任何案例。共用源碼位置的展開案例由 522 降至 520，差額為 V14.1 角色體積重複檢查。25 項移除案例的逐條承接對照見 §8.4。

### 8.3 終驗與未達標邊界

- `npm run typecheck`、`npm run build`、`npm test` 通過：**67 檔／2,116 項**（連續多次全綠）。同環境（Node v24.23.0、vitest 2.1.8、14 vCPU QEMU）V16 基線三次耗時為 48.16／48.37／47.71 秒，中位數 **48.16 秒**、範圍 47.71–48.37 秒；V17 終驗三次為 50.56／52.27／53.09 秒，中位數 **52.27 秒**、範圍 50.56–53.09 秒。
- `docs-lint`（9 項）、`repo-boundaries`（13 項）、`root-instructions`（6 項）、`capability-v2-check`（11 項）全綠；`docs-lint-baseline.json` 未變；`git diff` 不觸及 `product/`、`apps/`、`packages/`、`config/`、`docker/`。
- 歷史 spec 連結 6 份 11 處已更新；5 份 manual `sourceFiles` 靜態核對無重複、無不存在路徑，且涵蓋被引用測試的遞迴 helper 依賴。
- P8 安全去重後契約測試由 34,223 降至 33,359 行（後續隔離修正 +2 行為 33,361）、helper 由 1,542 增至 1,949 行（後續 +2 為 1,951），重複量測由 3,633 降至 3,192；保留全部 2,116 項案例與隔離條件下，未達行數與重複量測硬目標。未以刪除案例、削弱斷言、隱藏 expect 或壓縮排版湊數；若後續要再降低行數，須另案對案例層級等價性與覆蓋取捨做明確授權。

### 8.4 25 項等價去重承接對照

| 舊案例（原檔:行號／標題摘要） | 承接位置（新檔:行號）與替代保障 |
| --- | --- |
| `mvp2-plugin-descriptions.test.ts:26`：registers all 29 described managed tools… | `tool-contracts-and-budgets.test.ts:65`：registers the exact 33 managed tools and keeps the 29 description budgets（同一描述表；保留非空與 29 項數量斷言） |
| `mvp2-plugin-descriptions.test.ts:34`：keeps the total description size within the trimmed band | `tool-contracts-and-budgets.test.ts:65`（6,000–11,264 B 上下界原樣保留） |
| `mvp2-plugin-descriptions.test.ts:40`：keeps the domain-solver active tool descriptions within budget | `tool-contracts-and-budgets.test.ts:65`（Solver 子集 ≤6,800 B 原樣保留） |
| `v4-delivery-and-verification.test.ts:35`：keeps the 29-tool total and the current domain-solver set within the unchanged limits | `tool-contracts-and-budgets.test.ts:65`（同一工具描述表，總量與 Solver 上限不變） |
| `v4-delivery-and-verification.test.ts:40`：previews dispatch 2…stays <= 6,800 B | `tool-contracts-and-budgets.test.ts:65`（預演 ≤6,800 B 保留，並註明依賴 `opencode-config` 的精確 Solver 權限集合） |
| `v14-async-jobs-and-tail.test.ts:300`：artifact.read offers challenge and stream; challenge.assign documents opt-in static-analyst within budget | `tool-contracts-and-budgets.test.ts:174`：artifact.read offers challenge and stream within budget＋`:259`：both assignment tools know static-analyst; the assign text is fixed at 608 bytes（拆為兩個明確案例） |
| `v4-delivery-and-verification.test.ts:45`：describes the new delivery contract on the five changed tools | `tool-contracts-and-budgets.test.ts:136`：describes the V4 delivery contract on the five changed tools（斷言原樣，僅標題改名） |
| `v11-turn-pacing-and-critic-batching.test.ts:127`：stays concise: the role document fits its 3,500-byte ceiling | `tool-contracts-and-budgets.test.ts:387`：V14-1C role files `%s is more than 0 and at most %i bytes`（同一檔案、同一上限，改為六檔 it.each） |
| `v12-body-pacing-closure-cap-and-visibility.test.ts:874`：recovery-critic.md stays within its 3,500-byte ceiling | `tool-contracts-and-budgets.test.ts:387`（同一檔案、同一 3,500 B 上限） |
| `v14-1-visibility-and-critic-reminder.test.ts:328`：coordinator.md stays within 4000 bytes | `tool-contracts-and-budgets.test.ts:387`（同一檔案、同一 4,000 B 上限） |
| `v14-1-visibility-and-critic-reminder.test.ts:328`：domain-solver.md stays within 4500 bytes | `tool-contracts-and-budgets.test.ts:387`（同一檔案、同一 4,500 B 上限） |
| `v9-reliability-critic-and-guidance.test.ts:212`：the Coordinator alone may dispatch a new recovery-critic, which is an enabled role | `opencode-config.test.ts:122`：only the Coordinator may dispatch, recovery-critic is an enabled role, and native subagent dispatch always runs in the background |
| `v14-1-visibility-and-critic-reminder.test.ts:333`：only the Coordinator may dispatch, and its native subagent dispatch always runs in the background | `opencode-config.test.ts:122`（合併後保留背景強制與 `normalizeNativeToolArgs` 拒絕） |
| `v10-stream-retry-and-tool-activity.test.ts:258`：the solver may call the hand-back tools it needs in closure: publish and workbook write | `opencode-config.test.ts:131`：the Domain Solver may call its closure hand-back, live-test and running-handle tools…（保留 `artifact.publish`／`recon.note` 有效權限） |
| `v11-turn-pacing-and-critic-batching.test.ts:134`：job.run and http.request are allowed to the Domain Solver | `opencode-config.test.ts:131`（保留 `job.run`／`http.request` 權限） |
| `v14-1-visibility-and-critic-reminder.test.ts:341`：the running-handle tools are the Solver's own: allowed to it, not to the Coordinator | `opencode-config.test.ts:131`（保留 Solver 與 Coordinator 的執行句柄權限對照） |
| `v11-turn-pacing-and-critic-batching.test.ts:101`：its effective managed tools are exactly the three read/note tools; execution and dispatch stay denied | `opencode-config.test.ts:38`：既有 product-role 精確工具集合＋`:154`：execution tools and the built-in editors stay denied to it＋`:164`：the host refuses every execution tool…（精確集合、拒絕與宿主行為均保留） |
| `v9-reliability-critic-and-guidance.test.ts:79`：carries exactly the authorized values next to the unchanged budget, and loads | `release-profiles-and-budgets.test.ts:335`：raw and loaded budgets equal the frozen expectation and every authorized V9–V12 value |
| `v9-reliability-critic-and-guidance.test.ts:89`：leaves eval-baseline without any of these settings, and the README describes the new values | `release-profiles-and-budgets.test.ts:361`：leaves eval-baseline without…＋`:369`：config/README.md documents the eval-primary values |
| `v10-stream-retry-and-tool-activity.test.ts:245`：loads with the authorized bounds, keeps the turn closure, and leaves eval-baseline without them | `release-profiles-and-budgets.test.ts:335`（raw／loaded 比對、V10 reliability bounds 與 closure 欄位保留；eval-baseline 缺席與 README 另見 `:361`／`:369`） |
| `v11-turn-pacing-and-critic-batching.test.ts:37`：loads with the 11-minute turn wall clock, the V10 reliability limits and every other budget value unchanged | `release-profiles-and-budgets.test.ts:335`（30 分鐘／11 分鐘與 reliability bounds 精確比對保留） |
| `v11-turn-pacing-and-critic-batching.test.ts:48`：leaves eval-baseline alone: it carries neither the turn wall clock nor the V10 reliability limits | `release-profiles-and-budgets.test.ts:361`（eval-baseline 缺席檢查保留） |
| `v11-turn-pacing-and-critic-batching.test.ts:54`：documents the new turn wall clock in config/README.md | `release-profiles-and-budgets.test.ts:369`：config/README.md documents the eval-primary values（11 分、6 分、1.5 分等字面值保留） |
| `v12-body-pacing-closure-cap-and-visibility.test.ts:495`：eval-primary sets the closure limits and keeps pacing off; eval-baseline carries none of the fields; the README documents them | `release-profiles-and-budgets.test.ts:335`／`:361`／`:369`（closure cap、pacing 關閉、eval-baseline 缺席與 README 列保留） |
| `v8-critic-closure-and-eval-primary.test.ts:447`：passes its own self-test | `eval-diagnostics.test.ts:111`：the built-in self-test passes（只執行一次，沿用 V13 `.trim() === 'self-test ok'` 較嚴斷言） |
