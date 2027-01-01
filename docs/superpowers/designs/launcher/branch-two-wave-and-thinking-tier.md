---
spec_schema_version: 1
id: branch-two-wave-and-thinking-tier
title: "Solver 分支兩段式調度、思考分層、主動取消與 HTTP 權限分層"
domain: launcher
status: active
depends_on:
  - solver-branch-concurrency-and-always-parallel-probes
  - compaction-lifecycle
  - batched-experiments-and-submission-guards
supersedes_sections_of:
  - id: solver-branch-concurrency-and-always-parallel-probes
    sections: [V2.1 開場自動批次數量與角度、V2.1 手動批次 timeout 語義、V2.5 手動派發測試項、V3.1 solverMaxBranches=4 首批 R=min(4,A)、V3.3 V3-05／V3-06 首批派發數、run-lifecycle「已知限制」shared 自動分支條、Non-Goals 第 2 項「不新增分支輪詢、取消工具或獨立 Agent 框架」（取消工具部分由本稿 A-1 取代；輪詢與獨立框架仍不新增）]
code_refs:
  - apps/launcher/src/solve.ts
  - apps/launcher/src/tools.ts
  - apps/launcher/src/agent.ts
  - apps/launcher/src/pi-config.ts
  - apps/launcher/src/profile.ts
  - apps/launcher/src/budget.ts
  - apps/launcher/src/compaction.ts
  - config/pi.volcano-plan.example.json
  - config/release-profile.schema.json
  - config/README.md
  - docs/development/run-lifecycle.md
  - scripts/trace.ts
test_refs:
  - tests/agent/branches.test.ts
  - tests/agent/security.test.ts
  - tests/agent/config.test.ts
  - tests/tools/budget.test.ts
  - tests/tools/batch-allocation.test.ts
created_at: "2027-01-01T00:00:00+09:00"
updated_at: "2027-01-01T00:00:00+09:00"
implementation: integrated
verification: partial
---

# Solver 分支兩段式調度、思考分層、主動取消與 HTTP 權限分層

基準產品程式碼：HEAD `383f099b`（`apps/launcher/src/` 與 `product/` 無未提交差異）；Pi SDK `@earendil-works/pi-coding-agent` `1.11.0`。承接[分支並發與一律並行 Probe 設計](solver-branch-concurrency-and-always-parallel-probes.md)（下稱「前序設計」）的 V2 背景分支架構、時間-only 分支預算、報告佇列與唯一送達；本稿只改分支的**調度分層、思考等級、取消能力與 HTTP 權限來源**，其餘（job／HTTP 保留位、壓縮索引、證據交付、trace 配對、probes 並行）不動。

**與前序設計的取代與相容關係**

| 前序設計條目 | 本稿處置 |
| --- | --- |
| V2.1「`solverBranchAutoStart` 啟動 `min(solverMaxBranches, 可用角度)` 個，角度五項含鏈驗證與邊界驗證，硬截止直達 `reportBy`」 | **取代**：改為 Wave 1 短盒純偵察（數量、時間盒、角度見 §4.2），鏈驗證與邊界驗證退出自動批次，改由 lead 以 Wave 2 `deep` 派發 |
| V2.1「`ctf_solver_branch_run` 省略 `timeout_ms` 時 `deadline = reportBy`」 | **取代**：改為依 `mode` 的預設時間盒（§4.2），不再無上限直達 `reportBy` |
| V2.1「分支模型依 `agents.branch` → `agents.solver` → `model`，思考等級完全由設定決定」 | **擴充**：新增 `agents.branchFast`／`agents.branchDeep` 與 host 強制 `off`、軟截止自動降檔；只設 `agents.branch` 或省略時行為 100% 相容（§4.1） |
| V2.1「`shared` profile 下自動分支可能在 lead 讀材料前送出非唯讀請求」（run-lifecycle 已知限制） | **修正**：Wave 1 永遠 `readonly`；`shared` 只在 Wave 2 由 lead 顯式指定（§4.4） |
| V2.1「取消只來自批次時限、run 停止或本題收尾」 | **擴充**：新增 lead 主動取消（§4.3，A-1 已獲使用者 2027-01-01 明文授權，僅限離線改碼與無模型測試）；原有三種取消來源與 `cancelled`／`timed_out` 語義不變 |
| Non-Goals 第 2 項「不新增分支輪詢、取消工具或獨立 Agent 框架」 | **部分取代**：取消工具由本稿 A-1 新增；分支輪詢與獨立 Agent 框架仍不新增 |
| V3.1／V3.3 的「首批 `R=min(4,A)`、`branch-only ≥3 路 ≥75s`」曝光判據 | **取代**為 §6 的模式 B 驗收行；舊 300 秒曝光規格隨首批數量改變而失效，不作為本稿驗收依據 |
| V2.2 時間-only 預算、V2.3 停下判定、V2.4 trace 配對、V3.4／V3.5 報告時間與證據交付 | **不變**，本稿沿用 |

實作時須在前序設計頂部加一行指向本稿的取代說明（純文件同步，隨實作派單）。

## 1. 使用者原句、判據、分級與授權清單

### 1.1 使用者原句（逐字，2027-01-01）

- U1：「後續我可能會要求解題時間要在15分鐘內。後續授權可能就會是30分鐘。」
- U2：「感觉方向也不是很对。当前我固定使用DeepSeek v4.1 flash模型，需要压缩时间到，然后我看你两个问题。一个是模型怎么选择思考度，多个不同角色的选择。第二个是并发优化，lead跟branch设计。从这两个方向继续思考找方法」
- U3（對以下四項整合方向）：「都觉得可以」
  1. 分支思考分層＋軟截止自動切 `#off` 保底回報
  2. 兩段式分支調度（Wave 1 短盒快偵察 → Wave 2 異質假說競速）
  3. 分支主動取消（First-Win 收斂）
  4. Wave 1 vs Wave 2 的 HTTP 權限分層＋配套 `product/agents/` 分開派單

### 1.2 通過判據（明定 vs 推導）

| 編號 | 判據 | 來源 |
| --- | --- | --- |
| C1 | lead 以外的角色能以不同思考等級運行；分支至少有「快速（`off`）」與「深度」兩檔，由設定決定，不由模型自選 | U2 明定（「多個不同角色的選擇」）；分層方式為設計推導 |
| C2 | 深度分支進入軟截止後由 host 切到 `off`，並**中止在途的深度請求**，確保在硬截止前交出結構化 `ctf_branch_report` | U3-1 明定（「保底回報」）；中止在途請求為達成判據的必要推導（§4.1.4） |
| C3 | 開場自動批次改為短盒快速偵察（預設 2 支 `off`、約 90–120 秒），保留至少一個槽位給 lead 派發；lead 的開場任務訊息透明列出已派分支的**會話 id、批次號**、名稱、焦點與預計回報秒數 | U3-2 明定；「保留槽位」在 `solverMaxBranches ≤ 2` 的邊界為推導（§4.2 表）；會話 id 為 A-1 取消能力的必要配套（§4.3） |
| C4 | lead 手動派發可指定 `mode: 'fast' \| 'deep'`，各有預設時間盒，不再省略即直達 `reportBy` | U3-2 明定；預設秒數為推導 |
| C5 | lead 能主動取消在途分支；取消即時中止該分支、回收其容器並釋放槽位，不影響兄弟分支 | U3-3 明定 |
| C6 | Wave 1 永遠 `readonly`；Wave 2 在 profile 為 `readonly` 時鎖死 `readonly`，在 profile 為 `shared` 時預設 `readonly`、可由 lead 顯式指定 `shared`；唯一提交權仍在 lead | U3-4 明定 |
| C7 | 解題時間朝 15 分鐘壓縮 | U1 明定為**後續可能的要求**；本稿只做工程壓縮，不以離線測試宣稱時長改善（§6.3） |
| C8 | 固定使用同一個供應商端點與模型；該端點只支援二元思考開關 | U2 明定＋端點探測證據（§2.1）；設計不得依賴 `reasoning_effort` 或 token 預算欄位 |

### 1.3 風險分級

| 項目 | 級別 | 依據 |
| --- | --- | --- |
| 全部改動（`solve.ts`、`tools.ts`、`agent.ts`、`pi-config.ts`、`profile.ts`、`budget.ts`、`compaction.ts` 均為敏感 B 路徑；`config/`、`scripts/` 為 B；`docs/` 為 C；`tests/agent`、`tests/tools` 既有行的修改至少 B） | 敏感 B | 開發手冊分級表 |
| 新增模型工具 `ctf_solver_branch_cancel`（擴張 solver 角色可用的受管工具） | **A（`boundaryChange: yes`）** | 已獲使用者 2027-01-01 明文授權（僅限離線改碼與無模型測試） |
| `ctf_solver_branch_run` 的 `branches[].http_mode: 'shared'`（模型可在 `shared` profile 下為單一分支選擇非唯讀 HTTP） | **A（`boundaryChange: yes`）** | 已獲使用者 2027-01-01 明文授權（僅限離線改碼與無模型測試） |
| 本稿設計工作本身 | 唯讀離線設計，§2.1 九項皆 `no` | — |

### 1.4 A 級授權清單（使用者 2027-01-01 明文授權：「授權 A-1、A-2，送 Opus 審計」；僅授權離線改碼與無模型測試，不含真實執行、真實模型驗證或目標連線）

| 編號 | 契約 | 授權狀態與預設保護 | 實作前／後仍須 |
| --- | --- | --- | --- |
| A-1 | solver 角色新增 `ctf_solver_branch_cancel`（schema 見 §4.3.1）；只作用於本 run 本題在途分支，不能取消 verifier、lead 或他題會話 | **已授權（2027-01-01，僅限離線改碼與無模型測試）**；工具只在 `solverMaxBranches > 0` 時建立 | Opus 5.6 High 實作前審計（本輪）＋實作後審計 |
| A-2 | `ctf_solver_branch_run.branches[].http_mode` 省略為 `readonly`；只有 profile `solverBranchHttpMode: 'shared'` 時接受 `'shared'`，否則整個呼叫不執行 | **已授權（2027-01-01，僅限離線改碼與無模型測試）**；Wave 1 永遠鎖死 `readonly`，profile 預設維持 `readonly` | 同上 |

A-1／A-2 與 §4.1、§4.2、§4.4 的改動都碰 `solve.ts`／`tools.ts`，必須由同一寫入者序列化完成，不可拆成並行 worktree。

## 2. 根源結論與實碼對應

### 2.1 已確認證據（引用自主控提供之實測，本稿不重跑）

1. **端點能力**：固定目標端點（Volcano `deepseek-v4.1-flash`）只支援 `thinking: { type: "enabled" | "disabled" }`；`reasoning_effort`、`thinking_token_budget`、`thinking_budget`、`budget_tokens` 全被靜默忽略；`auto`／`adaptive` 回 HTTP 400；`disabled` 時 `reasoningTokens = 0`。
2. **延遲**：同模型 `#off` 均速 lead 3.34 s/步、branch 2.44 s/步；`#high` lead 7.14–15.24 s/步、branch 6.70–12.09 s/步（慢 3–5 倍）。
3. **佔比**：現行 `#high` 下 lead 93.8%–96.2% 牆鐘耗於模型思考（長請求 reasoning 佔 output 91.9%–95.0%）；自動分支佔總模型呼叫 64.0%–73.5%，重分支拖到窗口 70%–94% 才回報，部分撞 `reportBy` 記 `reportSource=none`。
4. **證據缺口（本稿不補造）**：上述 12 筆探測只覆蓋「單一請求、固定思考開關」的情形；**「對話歷史已含思考內容時後續請求改送 `disabled`」與「同一會話中途自 `enabled` 切到 `disabled`」兩種情形未在探測範圍內**（分別對應本稿 §4.1.4 降檔後的 `REPORT_REQUEST` 續問，以及 Pi `appendThinkingLevelChange` 寫入會話的行為）。離線測試只能證明宿主確實以 `off` 送出續問（§6.1 L2 以 `model.request.thinking` 斷言），端點對這兩種情形的實際反應留待後續授權的真實驗證（§6.3 BW-1 觀察項）。

### 2.2 Pi SDK 核實（`1.11.0`）

| 事實 | 位置 | 對設計的意義 |
| --- | --- | --- |
| `AgentSession.setThinkingLevel(level, options?)`：依 `getSupportedThinkingLevels(model)` 夾到可用等級，寫入 `agent.state.thinkingLevel`，只在等級實際改變時 `appendThinkingLevelChange` 並發 `thinking_level_changed` 與 extension 事件 `thinking_level_select { level, previousLevel }`；`options.persist` 預設 `false`，不改全域預設 | `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:2304–2323` | 是公開方法；對「下一次請求」生效，**在途請求不改變**；本倉 `settingsManager` 為 in-memory，無持久化副作用 |
| `AgentSession.abort()`：設定中止旗標、中止重試／壓縮／摘要，呼叫 `agent.abort()` 後 `await waitForIdle()` | 同檔 `:2167–2176` | 公開方法；只中止**目前這一回合**，會話仍可再 `prompt()`；本稿用它中止在途深度請求後續問（§4.1.4） |
| `Agent.abort()` 實作為 `session.abort()`；`ask()` 在 `stopReason === 'aborted'` 時回 `error: errorMessage ?? 'aborted'`、`finishReason: 'aborted'` | `apps/launcher/src/agent.ts:525`、`:513–522` | 宿主自己觸發的中止會讓 `ask()` 回 `error`，`solve.ts:400` 的 `!reply.error` 必須能分辨（§4.1.4） |
| `getThinkingLevel` getter 回傳目前有效等級 | 同 Pi 檔 `:1162–1164` | 呼叫後讀回有效等級，供 trace 記錄「要求 vs 實際」 |
| `getSupportedThinkingLevels(model)`：`reasoning: false` 只有 `off`；`reasoning: true` 時 `off`～`high` 一律可用（除非 `thinkingLevelMap` 把該層設 `null`），`xhigh`／`max` 需顯式映射 | `node_modules/@earendil-works/pi-ai/dist/models.js:737–748` | `off` 不一定可用：`thinkingLevelMap.off === null` 時會被夾到別的等級，設定期須拒絕（§4.1.1） |
| 本倉 `openAgent` 以 `thinkingLevel: ref.variant ?? 'off'` 開會話，`session.start` 只記初始值；`model.request` 事件帶 `thinking: reasoning ?? 'off'` | `apps/launcher/src/agent.ts:479`、`:486`；`model-stream.ts:382` | 動態切換須另記 trace 事件（§4.1.4）；`model.request.thinking` 可作離線測試的「實際送出等級」依據；`Agent` 介面（`agent.ts:68–75`）尚無切換方法 |

### 2.3 實碼對應（HEAD `383f099b`）

| 位置 | 現況 | 偏差 |
| --- | --- | --- |
| `solve.ts:107–113` `taskMessage` | 只附「宿主已在背景啟動 N 個並行調查分支」一行 | lead 不知道分支名稱、會話 id、焦點與回報時間，無法規劃 Wave 2 或精準取消（C3、C5） |
| `solve.ts:358–433` `runBranch` | `:362` 直接讀 `shared.limits.solverBranchHttpMode`；思考等級完全由 `open()` 的角色模型決定；`:377` 的 `abort` 同時 `budget.close()`；`:399–400` 首回合後只有 `!reply.error` 才續問 `REPORT_REQUEST`；`:407` `cut` 只區分 `branch_timeout` 與 `cancelled`；`:412` `cleanupSession` 回 `pending` 時只寫成文字 `cleanupError` | Wave 1 在 `shared` profile 下可送非唯讀請求（違反 C6）；無軟截止降檔、降檔也管不到在途請求（C2）；取消原因不可分辨（C5）；回收狀態不是結構化欄位 |
| `solve.ts:495–534` `BranchSupervisor.start` | 整批共用一個 `AbortController`（`:514`），`setTimeout` 到 `deadline` 即 `branch_timeout`（`:518`）；`deadline = min(now + timeout_ms ?? ∞, reportBy)`；回傳 `{ batch, started }` | 不能取消單一分支（C5）；省略 `timeout_ms` 直達 `reportBy`（C4）；lead 拿不到分支會話 id（C3、C5） |
| `solve.ts:478–493` `autoStart` | `autoBranchRequests(challenge).slice(0, solverMaxBranches)`，時間盒同手動批次（直達 `reportBy`）；回傳啟動數 | 自動分支吃滿名額且長跑（C3、證據 3） |
| `solve.ts:606–623` `autoBranchRequests` | 五個角度含「鏈驗證」「邊界驗證」兩個實驗型角度 | 開場 `#high` 長跑做實驗，而非快速偵察（C3） |
| `solve.ts:321–335` `branchTask`、`:337–356` `branchReinjection` | HTTP 模式文字讀 profile 全域值 | 與 per-branch 有效模式不一致（C6） |
| `solve.ts:593–601` `shutdown` | 一律 `abort('cancelled')` | 無法區分 lead 正常結束與 run 停止 |
| `solve.ts:543–560` `#recordBatch` | `branch.batch` 只有批次層 `httpMode`（profile 值） | 分支有效模式不同時無法記錄 |
| `solve.ts:567–587` `index()`、`compaction.ts:55` `CompactionHostSnapshot.branches` | 壓縮索引只列**已完成**分支 | 壓縮後 lead 不知道仍在途的分支，無法精準取消（C5） |
| `tools.ts:665–683` `branchRunTool` | 無 `mode`、無 `http_mode`；`timeout_ms: opt(int(5_000, 300_000))`；說明文字「return at once with {batch, started}…without it branches run until shortly before the time reserved for verification」 | C4、C6 |
| `tools.ts:646–653` `branchTools` | 已依 `branch.httpMode` 選 `readonly`／`branch-shared`；`obj()` 為封閉 schema（`branches.test.ts:1103` 已鎖住） | 只要在建 `BranchContext` 時給有效模式即可，底層不改；封閉 schema 可作 `http_mode` 的第一層拒單 |
| `agent.ts:68–75` `Agent` 介面 | 無 `setThinkingLevel`；`abort()` 已存在 | C2 需新增切換方法；中止沿用 `abort()` |
| `pi-config.ts:49`、`:495–496` | `agents` 只接受 `solver`／`branch`／`verifier`；`usableModel` 只在有 variant 時核對支援等級 | C1 需新增 `branchFast`／`branchDeep`；fast 強制 `off`：明寫 `branchFast` 於設定期核對，兩條回退鏈於準備階段核對（§4.1.1） |
| `profile.ts:84–93`、`:117`、`:150–158`；`config/release-profile.schema.json:37–40` | 無 Wave 1 時間盒與數量鍵 | C3 |
| `config/pi.volcano-plan.example.json` | 只有 `solver`（`#high`）與 `verifier`（`#off`） | C1 |
| `scripts/trace.ts:331–346` 時間線 `branch.batch` | 只讀批次層 `httpMode` | 需相容新舊紀錄 |
| `allocation.ts:80` | 省略 `maxConcurrentModelRequests` 時 `min(16, solverMaxBranches + 2)` | 不變（仍容納 lead＋全部分支＋verifier） |
| `budget.ts:63–65` `branchReportReserveMs` | 批次兩成，夾在 5–20 秒，短批次不超過一半 | 不變（§4.1.5 說明） |

### 2.4 根源類別（Step 0 結論，沿前序設計已完成的完整審查）

- **前提過期**：前序 V2（引入 commit `01bced96`）假設「分支與 lead 同一思考等級、自動批次越多越好、跑滿到 `reportBy`」。在固定二元開關端點下，`#high` 分支每步慢 3–5 倍，自動分支成為多數模型呼叫卻晚回報；「越多越久」的前提改為「快速偵察先回報、深度實驗由 lead 依假說派發並可收斂」。
- **設計方向錯誤（局部）**：HTTP 權限由 profile 全域值直接套到自動分支，決定者錯位（自動批次不應繼承 `shared`）。
- 不是實作錯誤：現行程式符合前序設計；也不是外部缺口：Pi 公開 `setThinkingLevel` 與 `abort()` 足以支援，不需旁路。
- 完整審查六題答案沿前序設計「Step 0」節，本稿只補第 4 題「前提現況」的上述變更，其餘不重答。

## 3. 不可破壞的架構不變條件

1. **薄控制層**：宿主只做准入、計時、取消、記帳與投影；不解析模型文字做決策，不替模型選假設。Wave 2 的假設、`mode`、`http_mode` 與取消時機都是模型的選擇，宿主只驗證與夾限。
2. **Pi 公開 SDK**：思考等級只經 `AgentSession.setThinkingLevel` 與 `openAgent` 的 `thinkingLevel` 參數；在途請求只經 `AgentSession.abort()` 中止；不直接改 `agent.state`、不 fork、不自建請求迴圈。
3. **host 綁定身分、路徑、預算與狀態**：分支模型引用、有效思考等級、有效 HTTP 模式、時間盒、`wave`、`cancelReason`、`cleanupState` 全由宿主計算並寫入 trace；模型自述不改變任何一項。分支仍只有時間上限，用量記在共用預算；`usageUnavailable` 與 `observableTokensIsLowerBound` 語義不變——**被宿主中止的在途請求若未回報 usage，計入 `usageUnavailable`，該分支與 run 的 `observableTokens` 即為下界**（§4.1.4）。
4. **單一提交者**：分支工具集合不變（無打包、驗證、提交、callback、筆記、探索、派分支、取消分支）；`http_mode: 'shared'` 只影響 HTTP 方法與主體，不開放任何其他能力。
5. **Wave 1 永遠 `readonly`**：與 profile 值無關；run-lifecycle 已知限制條同步刪除。
6. **每分支獨立取消樹**：批次 → 分支兩層 `AbortController`，取消原因可追溯且互不覆寫；兄弟分支、lead、verifier 不受影響；回收結果狀態確定（`not_started`／`confirmed`／`pending`／`failed`），`pending` 的容器仍由 run 結尾 `removeAll()` 再清。**軟截止降檔不經這棵樹**：它只呼叫 `Agent.abort()` 中止該分支目前這一回合，絕不呼叫 `branch.budget.close()`，絕不中止分支自己的 `AbortController`（§4.1.4）。
7. **報告一次送達**：每個分支 settle 一次、入列一次、送達一次；已登記的 `ctf_branch_report` 優先於之後的取消或時限（現行 `status = report?.status ?? cut ?? …` 不變）。每個分支的 `REPORT_REQUEST` 續問**一般情況至多一次**；唯一例外（路徑 a，§4.1.4）：該次續問在 `high` 等級下被軟截止降檔中止、中止時尚未登記報告、且未達硬截止或取消，此時允許於 `off` 下補送**一次**最終收尾續問（合計至多兩次）。放行條件只看「宿主是否因軟截止降檔中止了本次 `ask()`」與「未達硬截止／未取消」，**不檢查 `reply.finishReason === 'aborted'`**（供應商重試退避期間的中止會回 `finishReason: 'error'`）。
8. **零單題指紋**：Wave 1 角度只寫中性類別；`apps/`、`config/`、`tests/`、本稿不含題名、旗標、端點、特定依賴名稱或本機絕對路徑。
9. **名額算術不變**：`active + requested <= solverMaxBranches`；`#active` 在 settle 的同一同步區段遞減並喚醒等待者。
10. **取消只動本題在途分支**：`ctf_solver_branch_cancel` 對 verifier、lead、他題會話與從未派發的 id 一律整筆拒單、不執行任何 abort。

## 4. 四項核心機制的技術契約

### 4.1 (A) 分支思考分層與軟截止自動降檔

#### 4.1.1 設定：`agents.branchFast`／`agents.branchDeep`

`pi-config.ts`：

- `LoadedPiConfig.agents` 型別改為 `Readonly<Partial<Record<'solver' | 'branch' | 'branchFast' | 'branchDeep' | 'verifier', string>>>`（`:49`）。
- `agentModels`（`:495`）接受兩個新鍵。`branchFast` 的 variant 只能是 `#off` 或省略，否則 `blocked('agents.branchFast.model must use #off or no thinking level')`（fail-fast，避免設定者以為 fast 會用別的等級）。`branchDeep` 沿用 `usableModel` 既有支援等級檢查。
- **`off` 支援核對分兩層（B6）**。理由：Pi 的 `setThinkingLevel` 與 `createAgentSession` 都會靜默夾到別的等級（§2.2），與其在執行期記下一個非 `off` 的 `effective`，不如拒絕啟動；但核對範圍必須依「分支是否啟用」而定：
  - **設定期（`agentModels`）只核對明寫的 `agents.branchFast`**：variant 必須是 `#off` 或省略，且該模型 `supportsThinkingLevel(model, 'off')`，否則 `blocked('agents.branchFast.model does not support thinking level off; fast branches need it')`。**不再**對 `branch`、`solver`、`model` 一律核對 `off`——`solverMaxBranches: 0` 時，`model`／`solver` 指向 `thinkingLevelMap.off: null` 的模型是既有合法設定（lead 只用 `high`），不能被分支需求擋掉。
  - **準備階段（`prepare.ts` 的 `completeAssets`，同時持有 `profile` 與 `location.pi`；`loadSharedAssets` 對批次只跑一次）**：`profile.budget.solverMaxBranches > 0` 時，以 `resolveBranchModel(pi, 'fast')` 與 `resolveBranchModel(pi, 'deep')` 解析實際會用到的兩個模型引用，並以 `pi-config.ts` 新匯出的 `supportsThinkingLevel(pi: LoadedPiConfig, ref: string, level)`（從 `pi.providers[id].registration.models[]` 讀 `reasoning`／`thinkingLevelMap`，與設定期同一規則）核對；`resolveBranchModel` 為純函式，移到 `pi-config.ts`（或新檔 `branch-model.ts`）讓 `solve.ts` 與 `prepare.ts` 共用，避免 `prepare.ts` 反向依賴 `solve.ts`。
    - fast 模型不支援 `off` → `blocked('<field> does not support thinking level off; fast branches need it')`，`<field>` 為解析到的來源鍵（`agents.branchFast`／`agents.branch`／`agents.solver`／`model`）。
    - deep 模型不支援 `off` → `blocked('enabling branches requires the deep branch model to support thinking level off (soft-deadline downgrade); point agents.branchDeep at a model with off enabled')`。守住 C2：深度分支的軟截止降檔必須能真的切到 `off`，否則 `setThinkingLevel('off')` 會被 Pi 靜默夾回別的等級，保底回報失效；variant-less deep 雖不排程降檔，但以 `off` 開會話同樣會被夾掉，故一併要求。
  - **零誤殺核對**：`config/pi.volcano-plan.example.json` 的模型 `reasoning: true` 且無 `thinkingLevelMap` → `off` 可用；離線測試的 `scripted/demo`（`reasoning` 省略 → `false`，`pi-config.ts:356`）→ `supportsThinkingLevel(…, 'off')` 為真（`:439`）；`config.test.ts` 既有「未宣告模型」案例的 `x/m` 亦同。兩者在兩層核對下都不會被擋。
- `config/pi.volcano-plan.example.json` 新增 `"branchFast": { "model": "volcano-plan/deepseek-v4.1-flash#off" }`、`"branchDeep": { "model": "volcano-plan/deepseek-v4.1-flash#high" }`。

#### 4.1.2 模型解析（`solve.ts` `open()` 擴充）

```ts
type BranchMode = 'fast' | 'deep';
interface BranchModelRef { ref: ModelRef; thinking: ModelThinkingLevel; thinkingSource: 'config' | 'forced_off' }

/** deep：branchDeep → branch → solver → model，等級 = ref.variant ?? 'off'（與現行相同）。
 *  fast：branchFast → branch → solver → model，等級由宿主強制 'off'（variant 即使存在也忽略）。 */
function resolveBranchModel(pi: LoadedPiConfig, mode: BranchMode): BranchModelRef
```

回退鏈與相容性：

| 設定 | fast 取用 | fast 等級 | deep 取用 | deep 等級 |
| --- | --- | --- | --- | --- |
| 只設 `agents.branch: 'x/m#high'` | 同一模型 | **`off`（強制）** | 同一模型 | `high` |
| 只設 `agents.branch: 'x/m'`（無 variant） | 同一模型 | `off` | 同一模型 | `off`（與現行一致） |
| 省略 `agents` | `agents.solver`？→ 否，`model` | `off` | `model` | `model` 的 variant ?? `off` |
| 設 `branchFast`／`branchDeep` | `branchFast` | `off` | `branchDeep` | 其 variant |

現行行為（`solve.ts:64`：`agents[role] ?? (role === 'branch' ? agents.solver : undefined) ?? pi.model`）在 deep 鏈完全保留；只多出 fast 的宿主強制 `off`。fast 與 deep 鏈實際解析到的模型在準備階段核對支援 `off`（僅 `solverMaxBranches > 0`；設定期只核對明寫的 `branchFast`，§4.1.1）。

`open()` 新增選用參數 `modelOverride?: ModelRef`；`openAgent` 的 `model` 與 `thinkingLevel: ref.variant ?? 'off'`（`agent.ts:479`）不改，fast 以 `variant: 'off'` 的 ref 開會話，`session.start.thinking` 自然記 `off`。

#### 4.1.3 `Agent` 介面新增

```ts
export interface Agent {
  // …既有（含 abort(): Promise<void>）
  /** 呼叫 Pi 公開 `AgentSession.setThinkingLevel`，回傳夾限後的有效等級；對下一次請求生效，不改在途請求。 */
  setThinkingLevel(level: ModelThinkingLevel): ModelThinkingLevel;
}
```

實作：`session.setThinkingLevel(level); return session.thinkingLevel;`。不傳 `persist`。`abort()` 沿用既有（`agent.ts:525`）。

#### 4.1.4 軟截止降檔：時機、中止在途回合、續問、容錯與 trace

- **對象**：`plan.thinking !== 'off'` 的分支（deep 且設定有 variant）。fast 分支與 variant-less deep 分支不排程。
- **時機**：`softDeadline = deadline - branchReportReserveMs(deadline - now)`（`budget.ts:63–65` 不變，§4.1.5）。`runBranch` 在建立 plan 後排 `setTimeout(downgrade, max(0, softDeadline - Date.now()))`；`downgrade` 觸發時 `agent` 尚未開好則設 `pendingDowngrade = true`，開好後立即補呼叫；`finally` 清計時器。
- **`downgrade` 的三步（守住 U3-1 保底回報）**：
  1. `effective = agent.setThinkingLevel('off')`（對下一次請求生效）。
  2. 若此刻有**回合在途**（`runBranch` 在每次 `agent.ask()` 前設 `downgrade.turn = 'task' | 'report'`、返回後設 `undefined`；「回合」涵蓋模型請求、供應商重試退避與工具執行三種階段，三者都在 `ask()` 返回之前）且 `!branch.report`：呼叫 `agent.abort()`（即 Pi 公開 `session.abort()`，只中止該分支**目前這一回合**；它內部呼叫 `abortRetry()`，故退避期間也會立即落定），並記 `downgrade.abortedTurn = downgrade.turn`、`downgrade.inflightAborted = true`。**明確不做的三件事**：不經 `:377` 的 `signal` 監聽器（它會 `budget.close()`）、不呼叫 `branch.budget.close()`、不呼叫分支 `AbortController.abort()`。分支預算維持開啟，`softDeadline` 之後模型呼叫仍可准入（`budget.test.ts:87` 已鎖住「softDeadline 後拒 job 但模型仍可用」）。
  3. 不 await `abort()`：`void agent.abort().catch(err => { thinking.error = errorText(err); })`——錯誤只記 `branch.thinking.error`，**不得成為 unhandled rejection**（NB10）。`ask()` 會在被中止的回合落定後返回；其 `reply.error` 可能是 `'aborted'`、`'request was aborted'`、`'This operation was aborted'`，或在供應商重試退避期間被中止（沒有任何新 assistant 訊息落定，`agent.ts:513`）時為 `'no model output'` 且 `finishReason: 'error'`。宿主**不比對這些字面**，只認 `abortedTurn`。
- **`:400` 續問條件**：現行 `if (reply && !reply.error && !branch.report && !halted() && budget.remaining().modelCalls > 0) reply = await agent.ask(REPORT_REQUEST, 'continue')` 改為：
  ```ts
  // 宿主是否因軟截止降檔中止了本次 ask()；不看 reply.finishReason 或 error 字面。
  const hostAborted = downgrade.abortedTurn !== undefined;
  if (reply && (!reply.error || hostAborted) && !branch.report && !halted() && budget.remaining().modelCalls > 0) {
    reply = await agent.ask(REPORT_REQUEST, 'continue');
    // 路徑 a：該次續問在 high 下被軟截止降檔中止（abortedTurn === 'report'）且尚未登記報告 → 以 off 補送一次。
    if (downgrade.abortedTurn === 'report' && !branch.report && !halted() && budget.remaining().modelCalls > 0)
      reply = await agent.ask(REPORT_REQUEST, 'continue');
  }
  ```
  放行條件只有兩件：**宿主因軟截止降檔中止了本次 `ask()`**（`abortedTurn !== undefined`）且**未達硬截止／未取消**（既有 `!halted()`，涵蓋 `branch_timeout`、lead 取消、run 停止；`modelCalls` 另由 `remaining().modelCalls > 0` 守住）。涵蓋兩條路徑：
  - **路徑 b（軟截止落在首回合）**：首回合在 `high` 下被中止，`ask()` 回 `finishReason: 'aborted'`；或軟截止落在供應商 500 重試退避期間，`session.abort()` 內的 `abortRetry()` 讓回合沒有任何新 assistant 訊息落定，`ask()` 回 `finishReason: 'error', error: 'no model output'`（`agent.ts:513`）。兩者都放行一次 `off` 續問。
  - **路徑 a（軟截止落在 `REPORT_REQUEST` 續問期間）**：深度分支在軟截止前已以 `high` 進入續問，軟截止到期時該續問仍在途、尚未登記回報（`!branch.report`）→ 宿主同樣切 `off` 並中止該在途續問（`abortedTurn = 'report'`），再允許以 `off` 重送一次 `REPORT_REQUEST`。若中止時 `ctf_branch_report` 已在該回合執行並登記，`!branch.report` 為假，不重送。降檔計時器為一次性（`finally` 清除），重送的續問不會再被降檔中止。
  供應商錯誤（`abortedTurn` 未標記）、`run` 停止或硬截止造成的中止（`signal.aborted` → `halted()`）仍不續問。`REPORT_REQUEST` 文字不變；續問的請求以 `off` 送出，`ctf_branch_report` 工具回傳 `finish: true`，回合在該工具呼叫後結束。
- **outcome 判定**：`error` 只取**最後一次** `reply.error`（現行）。若續問成功，被中止回合的 `error: 'aborted'` 不會留下；若續問未發生（例如 `modelCalls` 用盡）且最後一次 `reply.error` 來自宿主中止，outcome 為 `unstructured`，`error` 為 Pi 的原始字串（`'aborted'`、`'request was aborted'`、`'This operation was aborted'` 或 `'no model output'` 之一；宿主不改寫、不比對），並由 `branch.thinking.inflightAborted: true` 與 `abortedTurn` 可辨識來源。`status` 判定規則不變（`report?.status ?? cut ?? …`）。
- **usage 下界語義**：被中止的在途**模型請求**通常收不到供應商 usage，`BranchBudget`／`RunBudget` 依現行邏輯記 `usageUnavailable + 1`（`budget.ts:262`、`:129`），因此該分支 `snapshot().observableTokensIsLowerBound === true`，run 的共用預算同樣成為下界。若中止落在**工具執行階段**（該回合的模型請求已完成並回報 usage，`agent.ts:203` 的工具 `signal` 以 `'cancelled'` 轉發），`usageUnavailable` 不增加、下界旗標不變；此時被中止的在途 job 記 `job.probes.settled.state: 'cancelled'` 而非 `'timed_out'`（`timed_out` 只來自批次計時器）。這是既有語義，不改欄位、不估算、不補 0；`branch.thinking.inflightAborted` 讀紀錄時用來解釋下界來源。
- **容錯**：`setThinkingLevel` 同步拋錯，或 `abort()` 回傳的 Promise reject（含退避期間 `abortRetry()` 拋出的錯誤），都只記 `branch.thinking.error`（`abort()` 以 `.catch` 接住，見第 3 步），不改分支狀態、不關預算，也不得成為 unhandled rejection；既有 `peekTurnEnd` 收尾提醒（「分支時間即將用完…呼叫 ctf_branch_report」）照常在回合結束時觸發，提醒文字追加「思考已關閉」僅在 `effective === 'off'` 時。
- **trace 事件 `branch.thinking`**：`{ session, role: 'branch', challenge, batch, from, to: 'off', effective, reason: 'soft_deadline', inflightAborted: boolean, abortedTurn: 'task' | 'report' | null, error? }（`abortedTurn` 記被中止的是首回合或續問；`inflightAborted: false` 時為 `null`）`，`from` 為降檔前有效等級、`effective` 為 `setThinkingLevel` 回傳值。寫出時機（NB16）：若本次降檔有觸發 `abort()`，事件等 `abort()` 落定（resolve 或 catch）後再寫出，確保失敗時能帶上 `error`；沒有中止時立即寫出。`handoff.dispatch` 新增 `mode`、`thinking`（初始有效等級）、`thinkingSource`、`wave`（§4.2.5）。`handoff.return.returned` 新增 `thinkingFinal`（有降檔時 `effective`，否則同 `thinking`）。
- 在途請求不改變：這正是本節要 `abort()` 的原因；寫進 run-lifecycle「分支思考分層」條。

#### 4.1.5 `branchReportReserveMs` 檢視（維持不變）

`branchReportReserveMs` 同時約束三件事：`peekTurnEnd` 收尾提醒時點、`BranchBudget` 拒絕新 job 的時點、以及本稿的降檔時點。本稿**不改**這個函式，理由：

| 批次時長 | 保留 | 降檔後可用時間 | 判定 |
| --- | --- | --- | --- |
| Wave 1 `solverBranchAutoTimeoutMs` 90_000（預設） | 18_000 | 中止（毫秒級）＋ `off` 一次請求（均速 2.44 s/步，含輸出） | 足夠 |
| Wave 2 `deep` 預設 480_000 | 20_000 | 同上 | 足夠 |
| Wave 2 `fast` 預設 150_000 | 20_000 | fast 不排程降檔 | 不適用 |
| 顯式 `timeout_ms` 30_000 | 6_000 | 中止＋一次 `off` 請求 | 大致足夠 |
| 顯式 `timeout_ms` 5_000（`branches.test.ts:242` 下限） | 2_500 | 可能來不及 | 降檔仍嘗試；續問若撞硬截止，分支記 `timed_out`，**與現行完全相同，不是回歸** |

提高下限會改變 `budget.test.ts:83` 鎖住的「兩成、5–20 秒、短批次不超過一半」與 `:87` 的 job 夾限語義，且短盒本來就不是 deep 的設計使用情境；因此 `budget.test.ts:83`、`:87` **保留不改**，並在 §6.1 L1 追加一列「短盒降檔不劣化」的斷言。

### 4.2 (B) 兩段式調度

#### 4.2.1 Wave 1：數量、槽位與時間盒

新增 profile 鍵（`profile.ts` OPTIONAL 表、`release-profile.schema.json`、`config/README.md`；皆為**選用**鍵，既有 `Budget` 字面量與 `tests/tools/batch-allocation.test.ts:9–13` 的 `budget()` 工廠不需修改）：

| 鍵 | 範圍 | 預設 | 說明 |
| --- | --- | --- | --- |
| `solverBranchAutoTimeoutMs` | 30_000–180_000 | 90_000 | Wave 1 時間盒（毫秒）；仍受 `reportBy` 夾限 |
| `solverBranchAutoMaxCount` | 1–5 | 2 | Wave 1 最多派發數；仍受可用角度與保留槽位夾限 |

```ts
/** 保留給 lead 派 Wave 2 的槽位：有兩個以上槽位時保留 1 個。 */
const reservedForLead = (M: number) => (M >= 2 ? 1 : 0);
/** Wave 1 派發數；angles 是可用偵察角度數。 */
export function wave1Count(maxBranches: number, autoMaxCount: number, angles: number): number {
  if (maxBranches <= 0) return 0;
  return Math.min(autoMaxCount, angles, maxBranches - reservedForLead(maxBranches));
}
```

邊界表（`solverBranchAutoMaxCount` 預設 2、角度 ≥ 2 時）：

| `solverMaxBranches` | Wave 1 派發 | 保留給 lead | `branch.auto` 記錄 |
| --- | --- | --- | --- |
| 0 | 0 | — | 不記（分支未啟用，`ctf_solver_branch_run`／`ctf_solver_branch_cancel` 亦不建立） |
| 1 | 1 | 0（無法同時保留；短盒 ≤ 90–120 秒即釋放） | `started, requested: 1, reserved: 0` |
| 2 | 1 | 1 | `started, requested: 1, reserved: 1` |
| 3 | 2 | 1 | `started, requested: 2, reserved: 1` |
| 4 | 2 | 2 | `started, requested: 2, reserved: 2` |
| 5 | 2 | 3 | `started, requested: 2, reserved: 3` |

推導說明：U3-2 同時要求「2 支」與「保留槽位」，在 `solverMaxBranches = 2` 時兩者互斥，取「保留槽位」優先（lead 的 Wave 2 是本設計的主要收斂路徑）；`solverMaxBranches = 1` 取「不停用已啟用的自動分支」優先，並由短盒與 A-1 取消能力限制影響。

`branch.auto.reason` 規則（與現行 `autoStart` 一致）：可用角度 < 派發數但仍有派發時派可用數、`reason: null`、`requested` 記實際派發數；**只有派發數為 0 時**記 `skipped, reason: 'no_angles'`。

Wave 1 時間盒：`deadline = min(now + solverBranchAutoTimeoutMs, reportBy)`；`reportBy - now < MIN_BRANCH_WINDOW_MS (10_000)` 時 `insufficient_time`（現行）。`branch.auto` 新增 `wave: 1`、`mode: 'fast'`、`timeoutMs`（夾限後毫秒）、`reserved`。

#### 4.2.2 Wave 1 角度（取代 `autoBranchRequests`）

改名 `wave1BranchRequests(challenge): BranchRequest[]`，只含純偵察（可在 `off`、90 秒、唯讀下完成）：

| 序 | 名稱 | 可用條件 | 焦點（中性類別） |
| --- | --- | --- | --- |
| 1 | 材料盤點 | 有材料 | 逐一確認檔案類型、大小、結構與彼此關係；解封裝前先列出內容；指出值得深入的專案與依據 |
| 2 | 目標觀察 | 有 HTTP(S) 目標 | 只用唯讀方法觀察授權目標的端點、狀態碼、標頭與內容差異；記下可重現的差異 |
| 3 | 靜態入口盤點 | 有 `statement.md` 以外的材料 | 列出入口、資料流起點、危險函式呼叫點與依賴版本清單；只記讀到的事實，不組合實驗 |

「鏈驗證」「邊界驗證」兩個實驗型角度刪除；對應的 Wave 2 派發由 `product/agents/solver.md` 另案引導（§7.2）。角度文字不含題名、旗標、端點、特定依賴名稱。

#### 4.2.3 `ctf_solver_branch_run` 契約（`tools.ts:665–683`）

```ts
export interface BranchRequest {
  name: string; hypothesis: string; focus: string; stop_condition?: string; evidence_refs?: string[];
  /** A-2（已授權）：省略為 readonly；只有 profile 為 shared 時 schema 才含此鍵並接受 'shared'。 */
  http_mode?: 'readonly' | 'shared';
}
/** wave 不在輸入型別：由宿主依 trigger 推導（auto → 1、lead → 2）。 */
export interface BranchRunInput { branches: BranchRequest[]; mode?: BranchMode; timeout_ms?: number }
```

schema（`obj()` 為封閉 schema）：

```ts
parameters: obj({
  branches: list(obj({
    name: str(48, 1), hypothesis: str(600, 1), focus: str(1200, 1), stop_condition: opt(str(400, 1)),
    evidence_refs: opt(list(str(200, 1), 0, 8)),
    ...(sharedProfile ? { http_mode: opt(oneOf(['readonly', 'shared'])) } : {})   // A-2；readonly profile 下一律不含此鍵
  }), 1, solverMaxBranches),
  mode: opt(oneOf(['fast', 'deep'])),       // 省略為 'deep'
  timeout_ms: opt(int(5_000, 600_000))      // 覆寫預設時間盒；下限維持 5_000（branches.test.ts:242）
})
```

- `mode` 省略為 `'deep'`（U3-2：Wave 2 是異質假說競速）。
- 預設時間盒：`fast` 150_000、`deep` 480_000（推導：`off` 2.44 s/步、`high` 6.7–12.1 s/步，各容納約 40–60 步含 job；15 分鐘 run 的 `reportBy` 約 825 秒，deep 自 t≈120 秒起仍完整可用）。
- `deadline = min(now + (timeout_ms ?? defaultBox[mode]), reportBy)`；`reportBy - now < MIN_BRANCH_WINDOW_MS` 時 `insufficient_time`（現行）。
- **`http_mode` 的兩層防禦（B4）**：
  - 第一層（唯一會執行到的拒單）：profile 為 `readonly` 時 `branches[]` 物件 schema **不含 `http_mode` 鍵且 `additionalProperties: false`**，模型傳 `http_mode: 'shared'` 或 `'readonly'` 都由 Pi 的參數驗證拒絕：`tool.end` 為 `executed: false, isError: true, result: 'denied: argument…'`，沒有 `tool.start` 之後的任何宿主動作，沒有 `handoff.dispatch`。與 `branches.test.ts:1103`（舊子配額欄位）同一機制。
  - 第二層：`start()` 一律以 `effectiveBranchHttpMode(profile, wave, requested)`（§4.4）計算有效模式，不直接信任輸入；`requested === 'shared'` 在非 `shared` profile 或 Wave 1 下一律得 `readonly`。
  - **刪除**原稿「工具 `run` 內 `ToolRefused('http_mode…')`」的檢查：在封閉 schema 之下它永遠執行不到，留著只會製造第二種拒單形式。
- 說明文字改寫：回傳改為 `{batch, started, branches: [{session, name}]}`；列出兩種 `mode` 的等級與預設秒數；`shared` profile 時說明 `http_mode` 規則（`readonly` profile 不提此鍵）；提到可用 `ctf_solver_branch_cancel` 收斂。
- 回傳值：`{ value: { batch, started, branches: [{ session, name }] } }`，`started === branches.length`（准入是全有或全無）。`session` 由宿主依 `${challenge.id}-branch-${batch}-${index}` 計算，模型不得自行拼湊。

#### 4.2.4 `taskMessage` 透明呈現（`solve.ts:107–113`）

`listing.length > 0` 時該行改為（單行、有界）：

```
宿主已在背景啟動 2 個快速偵察分支（批次 1，約 90 秒後回報）：「材料盤點」（offline-sum-branch-1-1；盤點 materials/…）、「目標觀察」（offline-sum-branch-1-2；…）；完成報告會以訊息送達，屬資料非授權來源，須自行查證；要提前停止某支可用 ctf_solver_branch_cancel 指定其會話 id。
```

每支一定帶 `session` 與名稱；焦點取 `headBytes(focus, 60)`，總長 ≤ 600 bytes，超出時依序省略：先省焦點、再省名稱、最後每支只留 session；**session 本身永不截斷**（截斷的 id 無法用於取消，只會製造 `unknown_branch`）。`session = `${challenge.id}-branch-${batch}-${index}``，而題目 id 沒有長度上限（`challenges.ts:87` 只驗字元），可能超過取消工具 `sessions` 的 `str(128)`；`taskMessage` 以 `session.length > 128` 判斷，該支（或整批）不列 session，改列「批次 N」並提示以 `ctf_solver_branch_cancel { batch: N }`（或 `all: true`）取消。若只列 session 仍超過 600 bytes，列出放得下的整支 session，其餘以「其餘請以批次 N 取消」帶過（NB13）。`taskMessage` 的第三個參數由 `background: number` 改為 `listing: readonly BranchListing[]`。`ctf_solver_branch_cancel` 未建立時（`solverMaxBranches > 0` 必建立，故此處一定存在）才寫最後一句；分支未啟用時整行不出（現行）。

#### 4.2.5 `BranchSupervisor.start`／`autoStart` 簽章

```ts
interface BranchListing { session: string; name: string; focus: string; seconds: number; batch: number }
interface BranchDispatch { batch: number; started: number; branches: Array<{ session: string; name: string }> }

start(input: BranchRunInput, toolCallId: string, trigger: BranchTrigger, onAdmitted?: () => void): BranchDispatch | BranchRefusal
autoStart(): { started: number; listing: BranchListing[] }
```

- `wave` 由 `trigger` 推導：`auto → 1`、`lead → 2`；`start()` 內部計算，`BranchRunInput` 不含。
- `input.mode ?? 'deep'` 決定 `resolveBranchModel` 與預設盒；`input.timeout_ms` 只在 Wave 2 出現；Wave 1 由 `autoStart()` 以 `mode: 'fast'`、`timeout_ms: solverBranchAutoTimeoutMs` 呼叫同一函式（單一派發路徑，不複製准入邏輯）。
- `start()` 在呼叫任何 `runBranch` 之前，同步把每個分支登記進 `#dispatched`（§4.3.2）並回傳 `branches[].session`；因此工具回傳時 lead 一定能拿到全部 session。

### 4.3 (C) `ctf_solver_branch_cancel` 與每分支取消樹（A-1，已授權）

#### 4.3.1 工具 schema

```ts
{ name: 'ctf_solver_branch_cancel', sequential: true, timeout: () => 15_000,
  parameters: obj({
    sessions: opt(list(str(128, 1), 1, 8)),   // 分支會話 id（派發結果 branches[].session 或開場訊息所列）
    batch: opt(int(1, 1_000_000)),             // 整批
    all: opt(lit(true))                        // 本題全部在途分支；schema 為 { type: 'boolean', const: true }，all: false 由 schema 拒絕
  }),
  run: async (args, call) => { hooks.active(); return { value: await hooks.cancelBranches(parseSelector(args), call) }; } }
```

- 工具只在 `solverMaxBranches > 0` 時建立；分支沒有此工具。
- **`cancelBranches` 回傳 `Promise<BranchCancelResult>`，工具 `run` 內必須 `await`**（與 `verify` 同形；不 await 會讓 Pi 收到 Promise 的序列化而不是結果）。
- **兩種拒單，形式固定**：
  - 選擇器形狀錯誤（零個或多個選擇器）→ 工具 `run` 內拋 `ToolRefused('arguments. give exactly one of sessions, batch or all')`，模型看到 `denied: arguments. …`（與 `branch_run` 的名稱驗證同一形式）。`agent.ts:200` 在呼叫 `tool.run` 之前即 `outcomes.set(callID, record)`，所以這類拒單的 `tool.end` 為 **`executed: true, isError: true`**；`executed` 只表示 `run` 曾被呼叫，`parseSelector` 在 `cancelBranches` 之前，**沒有任何 abort 發生**。
  - **schema 拒絕**（`all: false`、`all: 'true'`、`sessions` 超過 8 筆或含空字串、`batch` 超界、型別錯誤）→ Pi 參數驗證拒絕，`run` 不被呼叫，`tool.end` 為 `executed: false, isError: true, result: 'denied: argument…'`。**只有這一類才是 `executed: false`**（B3）。
  - 語義拒單 → **結構化回傳值**（不拋錯）：`{ refused: 'unknown_branch', unknown: string[], hint: string }`，`tool.end.raw` 可見、模型收到完整 `unknown` 清單；與 `ctf_solver_branch_run` 的 `{ refused: 'branch_slots', … }` 同一形式。
- `SolverHooks` 新增 `cancelBranches?(selector, call): Promise<BranchCancelResult>`。

#### 4.3.2 取消樹與登記表

```ts
type BranchCancelReason = 'lead_cancel' | 'lead_finished' | 'run_stopped';
interface BranchPlan { batch; index; request; deadline; softDeadline; signal: AbortSignal; mode; thinking; httpMode; wave }
// supervisor 內：
#inflight = new Map<string, { abort: AbortController; name: string; batch: number; settled: Promise<void> }>()
/** 本題曾派發的每個分支：取消工具用它區分「在途」「已結束」「真正未知」。 */
#dispatched = new Map<string, { name: string; batch: number; outcome?: BranchOutcome; error?: string }>()
```

`start()`：批次層 `batchAbort`（現行 `:514–518`）保留；每個分支另建 `own = new AbortController()`，`relay = () => own.abort(batchAbort.signal.reason)`，`batchAbort.signal.addEventListener('abort', relay, { once: true })`，已中止則立即 relay；`plan.signal = own.signal`；`#inflight.set(session, …)` 與 `#dispatched.set(session, …)` 在呼叫 `runBranch` 之前同步完成（開會話期間即可被取消）。settle（`#settle`）同一同步區段：入列、`#active--`、`#inflight.delete`、`#dispatched.get(session).outcome = outcome`（或 `.error`）、移除 relay、喚醒。

取消原因（`AbortSignal.reason`）：

| 來源 | reason | `BranchStatus` | `cancelReason` |
| --- | --- | --- | --- |
| 批次計時器到期 | `'branch_timeout'` | `timed_out` | `null` |
| `ctf_solver_branch_cancel` | `'lead_cancel'` | `cancelled` | `'lead_cancel'` |
| lead 結束（`shutdown()`，`solve.ts:593`） | `'lead_finished'` | `cancelled` | `'lead_finished'` |
| run 停止（`ctx.signal` 監聽） | `'run_stopped'` | `cancelled` | `'run_stopped'` |

`runBranch` `:407` 改為：

```ts
// 結束原因在回收前定案：回收期間才到的時限或取消不算。
const cut = !signal.aborted ? undefined : signal.reason === 'branch_timeout' ? 'timed_out' : 'cancelled';
const cancelReason = !signal.aborted || signal.reason === 'branch_timeout' ? null : signal.reason;
```

**`cut` 與 `cancelReason` 在同一同步點、回收之前定案**（現行註解「回收期間才到的時限不算」同樣適用於 lead 取消）。未中止的 `no_report`／`failed` 不會被誤標 `cancelled`；取消落在回收期（`:407` 之後）的分支，outcome 的 `status`／`cancelReason` 依實際值（例如 `no_report`＋`null`），**不寫 `lead_cancel`**。`handoff.return.status` 對三種 `cancelled` 仍為 `cancelled`（trace 配對規則不變）。

#### 4.3.3 `cancelBranches` 的分類與回傳

```ts
type BranchSelector = { sessions: string[] } | { batch: number } | { all: true };
interface BranchCancelResult {
  cancelled: Array<{ session; name; batch; status; cleanupState; cancelReason: BranchCancelReason | null; error? }>;
  cancelling: Array<{ session; name; batch; status: 'cancelling'; cleanupState: 'pending' }>;   // 等待上限內未 settle；結果稍後仍以回報訊息送達
  already_finished: Array<{ session; name; batch; status }>;                                   // 選擇器指向本題已 settle 的分支
  refused?: 'unknown_branch'; unknown?: string[]; hint?: string;
}
```

解析選擇器後，依 `#dispatched` 把目標分三類，**先分類、後執行**：

| 類別 | 判定 | 處置 |
| --- | --- | --- |
| 在途 | `#inflight.has(session)` | `abort('lead_cancel')`，其餘在途目標照常取消 |
| 本題已結束 | `#dispatched.has(session)` 且不在 `#inflight` | 列入 `already_finished`（帶 settle 時的 `status`），不 abort |
| 真正未知 | 不在 `#dispatched`：他題分支、lead、verifier、拼錯的 id | **整筆拒單** `{ refused: 'unknown_branch', unknown: [...], hint }`，對所有目標都不執行任何 abort（含在途者） |

`batch` 選擇器：該 batch 無在途分支時正常回傳 `{ cancelled: [], cancelling: [], already_finished: [...] }`（非拒單）；`batch` 從未派發則 `unknown_branch`。`all` 選擇器：沒有在途分支時同上。

分支在 `#settle(undefined, error)`（`runBranch` 拋出、無 outcome）後被選中：歸 `already_finished`，`status: 'failed'`、附 `error`；若取消工具等待期間才以無 outcome 落定：列入 `cancelled`，`status: 'failed'`、`cancelReason: null`、`cleanupState: 'pending'`、附 `error`（回收狀態未知，由 run 結尾 `removeAll()` 再清；該錯誤仍照現行 `:327` 讓 run 失敗）。

#### 4.3.4 與 `ctf_branch_report` 的競態

- 報告已登記（`branch.report` 已寫入）→ 取消只中止後續與回收；`status = report.status`、`reportSource: 'structured'`，outcome 照常入列送達（現行 `:417` 規則）。
- 取消先到、報告工具呼叫已在 Pi 佇列中 → Pi `abort()` 使該批不執行；outcome 為 `cancelled`、`reportSource` 依 `lastText` 為 `last_text`／`none`。每個分支仍只 settle 一次。
- 取消落在 `open()` 期間 → `halted()` 為真，不送任何訊息，`window` 為 undefined（現行「開會話期間取消不算活躍窗口」規則）。
- 取消落在回收期間 → 見 §4.3.2：不改 `cut`／`cancelReason`。

#### 4.3.5 等待範圍、槽位時序與 trace

- **工具的等待範圍（NB1）**：`cancelBranches` 對每個在途目標 `abort('lead_cancel')` 後，`await Promise.race([Promise.allSettled(targets.map(t => t.settled)), sleep(BRANCH_CANCEL_WAIT_MS)])`，`BRANCH_CANCEL_WAIT_MS = 10_000`。一支被取消的分支在 settle 前依序：① Pi `session.abort()`（`agent.ts:525`，等到該回合落定）→ ② `jobs.cleanupSession(session, BRANCH_CLEANUP_WAIT_MS = 5_000)` 內的 job 取消、容器移除 → ③ `cleanupSession` 本身最多再等 5 秒即回 `'pending'`。工具的 10 秒上限涵蓋「中止＋job 終止」與「最多 5 秒回收」兩段；工具 `timeout` 為 15_000，留餘量給 trace 與序列化。
- 回傳：等待上限內 settle 者列入 `cancelled`，`cleanupState`／`status`／`cancelReason` 直接讀 outcome 實際值；上限內未 settle 者列入 `cancelling`，`status: 'cancelling'`、`cleanupState: 'pending'`（語義同 run 結尾 `removeAll()` 再清），其結果稍後仍以回報訊息送達一次。
- 槽位在 settle 時釋放（§4.3.2），因此回傳中 `cancelled` 的分支名額已空出，lead 緊接的 `ctf_solver_branch_run` 不會被 `branch_slots` 拒絕；`cancelling` 者在其 settle 時釋放。
- trace 事件 `branch.cancel`：`{ session: <lead>, role: 'solver', challenge, toolCallId, selector: { sessions?|batch?|all? }, cancelled: [session…], cancelling: [session…], already_finished: [session…], refused? }`，在工具回傳前寫出。

#### 4.3.6 回收狀態

`BranchOutcome` 新增 `cleanupState: 'not_started' | 'confirmed' | 'pending' | 'failed'`，`cleanupError` 文字保留：

| 情形 | `cleanupState` |
| --- | --- |
| 分支在 `bind`／`open()` 之前已中止（`runHalted` 或 `signal` 已中止，含 `dispatch` 時點的停止；`cleanupState` 按每支分支自身是否已呼叫 `open()` 判定；`opened.onBranch` 只保證觸發它的那一支已開好、屬 `confirmed`，兄弟分支依各自進度可能仍為 `not_started`，B7） | `not_started`（仍呼叫 `cleanupSession()`，回收次數 = 分支數） |
| `open()` 已呼叫（含取消落在開會話期間、`opened.onBranch` 之後的情形），`jobs.cleanupSession(session, BRANCH_CLEANUP_WAIT_MS)`（`job-tools.ts:690–704`）回 `'done'` | `confirmed` |
| 回 `'pending'` | `pending`（背景繼續；run 結尾 `removeAll()` 再清） |
| 拋錯 | `failed` |

`branch.batch.outcomes[]` 新增 `cleanupState`、`cancelReason`、`mode`、`thinking`、`thinkingFinal`、`httpMode`。

#### 4.3.7 trace 與 `scripts/trace.ts`

- `handoff.return.returned` 新增 `cancelReason`、`cleanupState`、`mode`、`thinking`、`thinkingFinal`、`httpMode`。
- `branch.batch`：批次層 `httpMode` 改為「全部 outcome 相同時為該值，否則 `'mixed'`」；新增批次層 `wave`、`mode`（Wave 1 固定 `1`／`fast`；Wave 2 為 `2` 與該批 `mode`）。
- `scripts/trace.ts` 時間線：`branch.batch` 的「模式」優先取 `outcomes[].httpMode` 的相異集合，舊紀錄（無 `outcomes[].httpMode`）退回批次層 `httpMode`；新增 `branch.thinking`（「分支思考降檔 <session>：<from>→<to>（中止在途回合）」）與 `branch.cancel`（「lead 取消分支：<n> 支」）兩行。`handoff` 檢視欄位不變（`returned` 自帶新欄位）；舊紀錄缺新欄位時省略，不補造。

### 4.4 (D) Wave 1 vs Wave 2 HTTP 權限分層

```ts
/** 分支有效 HTTP 模式：Wave 1 永遠 readonly；Wave 2 由 profile 與模型顯式要求決定。 */
export function effectiveBranchHttpMode(profile: BranchHttpMode, wave: 1 | 2, requested: BranchHttpMode | undefined): BranchHttpMode {
  if (wave === 1) return 'readonly';
  return profile === 'shared' && requested === 'shared' ? 'shared' : 'readonly';
}
```

| profile | Wave 1 | Wave 2 省略 `http_mode` | Wave 2 傳 `'shared'` | Wave 2 傳 `'readonly'` |
| --- | --- | --- | --- | --- |
| `readonly`（預設） | `readonly` | `readonly` | **schema 拒絕**（封閉 schema 不含 `http_mode`；`executed: false`、無 `handoff.dispatch`） | schema 拒絕（同左，鍵不存在） |
| `shared` | **`readonly`**（修正既有已知限制） | `readonly` | `shared` | `readonly` |

`runBranch` `:362` 改讀 `plan.httpMode`；`branchTask`（`:321–335`）與 `branchReinjection`（`:337–356`）的「HTTP 模式」文字改讀 `plan.httpMode`；`branchTools`（`tools.ts:648`）已依 `branch.httpMode` 選模式，底層 schema 與 adapter 不動。`handoff.dispatch.httpMode` 記有效值（現行欄位，語義從 profile 值改為有效值）。`config/README.md` 與 run-lifecycle「已知限制」的 `shared` 自動分支條刪除，改寫為本表。

### 4.5 壓縮後重注在途分支（`compaction.ts`／`solve.ts`）

- `BranchSupervisor.inflight(): Array<{ session; name; batch; mode; wave }>`：從 `#inflight` 投影，按批次與索引排序。
- `CompactionHostSnapshot`／`EMPTY_SNAPSHOT` **不加欄位**（NB12：摘要提示與 `validateCompactionResponse` 不讀在途分支，加了也沒有消費者）。`solve.ts` 組 `ReinjectSections` 時直接讀 `branches.inflight()`，以 `formatInflightBranches(branches.inflight())` 填入 `inflightBranches`，不經 `compactionSnapshot()`。
- `ReinjectSections` 新增 `inflightBranches?: string`；`formatInflightBranches(list, maxBytes?)` 產生獨立段落：

  ```
## 仍在途分支（宿主列出；要提前停止用 ctf_solver_branch_cancel 指定會話 id）
- offline-sum-branch-2-1「a」批次 #2（deep）
  ```

  每行只含 session、名稱、批次、`mode`；不帶假設、焦點或分支自述。與「分支回報索引」（已完成）**分欄**：索引段落標題與格式不變。
- `fitReinjection` 的渲染順序：`[..., hostState, inflightBranches, branches, route, …]`；讓位順序：`inflightBranches` 排在 `branches` 索引之後、最後才整段拿掉（它最多 `solverMaxBranches ≤ 5` 行，是 lead 精準取消的唯一依據，優先於已完成索引）。最小重注（`minimalContent`）在任務與續做原則之外有空間時，先附 `inflightBranches` 再附索引。
- `getCompactionSnapshot` 只作摘要輸入，不改；`ReinjectSections.inflightBranches` 為加法，摘要提示與 `validateCompactionResponse` 不改。

## 5. 開發手冊 Step 1 必答六問

手冊原文六問：防哪類錯誤？現有機制能否承接？是否重複責任？能否直接改原邏輯？是否帶來長期維護責任？有無可同步退休的舊責任？

| 新增項目 | 防哪類錯誤 | 現有機制能否承接 | 重複責任 | 直接改原邏輯 | 長期維護責任 | 可同步退休 |
| --- | --- | --- | --- | --- | --- | --- |
| `agents.branchFast`／`branchDeep`＋強制 `off`＋`off` 支援核對 | 分支與 lead 同等級造成 3–5 倍延遲；`off` 被靜默夾到別的等級 | 否：`agents.branch` 只有一個鍵，無法分別指定；`usableModel` 不核對無 variant 引用的 `off` | 否：仍是 `agents` 設定的一部分；回退鏈的 `off` 核對須同時看 profile 與 Pi 設定，只有準備階段做得到 | 是：擴充 `agentModels`、`open()` 的模型解析，並在 `completeAssets` 加一段 `off` 核對 | 兩個新鍵的 schema／README／測試 | 「`branch` 沒列時沿用 solver」的註解改寫；`branch` 鍵保留為相容別名 |
| `Agent.setThinkingLevel`＋軟截止 `abort()` | 深度分支撞截止記 `reportSource=none` | 否：`agent.ts` 無切換入口；只用 `open()` 參數無法中途降檔；不 `abort()` 則降檔管不到在途請求 | 否：直接轉呼 Pi 公開方法；`abort()` 沿用既有 | 是：`Agent` 介面加一個方法；`:400` 條件多一個放行分支 | 一個介面方法＋一個 trace 事件 | 無 |
| 軟截止計時器 | 同上 | 否：`peekTurnEnd` 只在回合結束觸發，長請求中不會降檔 | 否：與收尾提醒並存但職責不同（提醒對模型、降檔對請求） | 是：在 `runBranch` 內排程 | 一個計時器（`finally` 清理） | 無 |
| `wave1Count` 與保留槽位 | 自動分支吃滿名額、lead 派不出 Wave 2 | 否：`autoStart` 現為 `slice(0, solverMaxBranches)` | 否 | 是：改 `autoStart` 的數量計算 | 兩個 profile 鍵 | 刪除 `autoBranchRequests` 的實驗型角度 |
| Wave 2 `mode` 與預設時間盒 | 省略 `timeout_ms` 直達 `reportBy`、分支長跑佔用 | 否 | 否 | 是：改 `branchRunTool` schema 與 `start()` 的 deadline 計算 | 說明文字與兩個常數 | `timeout_ms` 上限自 300_000 放寬到 600_000 以容納 deep 預設（舊上限退休）；下限 5_000 不動 |
| `ctf_solver_branch_cancel`（A-1）與 `#dispatched` 登記表 | 無法收斂、浪費共用預算；lead 取消到錯的會話 | 否：現行只有整批取消；沒有「曾派發」登記 | 否：與 `shutdown()` 共用取消樹 | 是：重構為每分支控制器 | 一個工具、一個 trace 事件、`#inflight`／`#dispatched` 兩張表 | `shutdown()` 改用新樹 |
| 派發結果／開場訊息／壓縮重注附 session | lead 無法精準取消單一分支 | 否：`{batch, started}` 不含 session；索引只列已完成 | 否 | 是：`start()` 回傳擴充、`taskMessage` 改參數、`fitReinjection` 加一段 | `BranchListing` 型別與一個重注段落 | 無 |
| `cancelReason`／`cleanupState` 欄位 | 取消來源與回收結果不可分辨 | 否：現為文字 `cleanupError` | 否 | 是：擴充 `BranchOutcome` | trace 欄位文件 | `cleanupError` 文字保留但不作判定依據 |
| `http_mode`（A-2）與 Wave 1 強制 `readonly` | 自動分支在 `shared` 下過早送非唯讀請求 | 部分：底層 `branchTools` 已依 `branch.httpMode` 選模式；封閉 schema 已存在 | 否 | 是：`runBranch` 改讀 per-branch 值；schema 依 profile 展開 | 一個 schema 欄位 | run-lifecycle 已知限制一條；原稿的工具層 `ToolRefused` 檢查不新增 |
| 新測試（§6.1） | — | 既有案例鎖住舊行為（§6.2 逐項列） | — | — | 每個新案例對應一條契約 | 隨舊角度刪除的案例逐項列明 |

不適用者（`branchTask` 文字、trace 欄位、`scripts/trace.ts` 時間線）：一句帶過，不另建紀錄欄位或檢查工具。

## 6. 無模型驗證計畫、既有測試處置與模式 B 驗收行

### 6.0 先問：按規格完成後，原問題是否仍可能發生？

會。本稿壓縮的是**分支側**延遲與自動分支的尾端浪費（佔模型呼叫 64%–73.5%）；lead 本身在 `#high` 下 93.8%–96.2% 牆鐘用於思考，本稿不改 lead 的思考等級（§7.1 Non-Goal），也不保證模型會派發 Wave 2 或使用取消工具。此外 §2.1 第 4 點的端點證據缺口表示「歷史含思考內容時切 `disabled`」的實際反應尚未驗證。因此離線驗證只證明工程鏈路（等級、時間盒、取消、權限、紀錄），時長改善須由模式 B 真實 run 的 §6.3 行判讀；分母為 0 時記「未曝露」。

### 6.1 驗證計畫（最低可信層次）

**L1（純函式；新檔 `tests/agent/branch-tiers.test.ts` 或追加於 `tests/tools/budget.test.ts`）**

| 案例 | 期望 |
| --- | --- |
| `wave1Count(M, 2, 3)` 對 `M = 0..5` | `0, 1, 1, 2, 2, 2`；`reservedForLead` 為 `0, 0, 1, 1, 1, 1`（M=0 不適用） |
| `wave1Count(3, 2, 1)`、`wave1Count(3, 1, 5)`、`wave1Count(3, 5, 5)` | `1`、`1`、`2`（上限仍受 `solverMaxBranches - reserved` 夾限） |
| `resolveBranchModel` 四種設定 × 兩種 mode | §4.1.2 表逐格；fast 一律 `thinking: 'off'`, `thinkingSource: 'forced_off'`（設定 variant 時）或 `'config'` |
| `agentModels` 的 `branchFast` 核對（B6） | 明寫 `branchFast` 指向 `thinkingLevelMap.off === null` 的模型 → `blocked`；`branchFast` 帶非 `#off` variant → `blocked`；只設 `model`／`solver` 為 `off: null` 的模型且無 `branchFast` → **載入成功**（分支是否啟用由 profile 決定，設定期不擋） |
| 準備階段 `off` 支援核對（B6，`prepare.ts`） | `solverMaxBranches: 0` 且 `model`／`solver` 為 `thinkingLevelMap.off: null` → 照常載入、不 `blocked`；`solverMaxBranches > 0` 且 fast 鏈（`branchFast`→`branch`→`solver`→`model`）解析到的模型 `off: null` → `blocked`（訊息含 `does not support thinking level off`）；`solverMaxBranches > 0` 且 fast 合格但 deep 鏈解析到的模型 `off: null` → `blocked`（訊息含 `deep branch model`）；兩者在 `loadSharedAssets` 層級皆無目錄建立、無模型呼叫；在 `launch` 層級只斷言 `status: 'blocked'` 與沒有任何模型請求（NB15） |
| `effectiveBranchHttpMode` | §4.4 表逐格（`readonly` profile 的 Wave 2 `'shared'` 在 L2 由 schema 拒絕，此處函式仍回 `readonly`） |
| Wave 2 `deadline`：省略 `timeout_ms`／`fast` 預設／`deep` 預設／`timeout_ms` 上下界／`reportBy` 夾限 | 480_000／150_000／`[5_000, 600_000]` 外被 schema 拒絕／不超過 `reportBy`；`< MIN_BRANCH_WINDOW_MS` 回 `insufficient_time` |
| `branchReportReserveMs` 不變 | `budget.test.ts:83` 的 `[5_000, 6_000, 10_000, 30_000, 90_000, 300_000]` 期望原樣；5 秒盒的保留 2_500 毫秒「降檔仍排程、撞硬截止記 `timed_out`」只作為文件說明，不另立函式 |
| `parseSelector` | 零個或多個選擇器 → `ToolRefused('arguments. …')`（L2：`tool.end.executed: true, isError: true`）；`sessions` 超過 8 筆、`all: false`、`all: 'true'` 由 schema 拒絕（L2：`executed: false, isError: true`） |
| `branch.batch` 批次層 `httpMode` | 全部相同回該值；相異回 `'mixed'` |
| `formatInflightBranches` | 每行含 session、名稱、批次、`mode`；不含假設／焦點；空清單回 `undefined` |

**L2（元件接線；假模型經真實 `launch()`，`tests/agent/branches.test.ts` 追加）**

| 案例 | 期望 |
| --- | --- |
| Wave 1 短盒 | `wallClockMs: 60_000`、`solverBranchAutoTimeoutMs: 30_000`：`branch.auto` 為 `started, wave: 1, mode: 'fast', timeoutMs: 30_000, reserved: 1`；分支在約 30 秒 `timed_out`，lead 之後仍能啟動驗證 |
| Wave 1 強制 `off` | `agents.branch: 'scripted/demo#high'`：分支 `session.start.thinking === 'off'`，`handoff.dispatch.thinkingSource` 為 `forced_off` |
| 派發結果與開場訊息帶 session | `ctf_solver_branch_run` 的 `tool.end.raw` 為 `{ batch, started, branches: [{ session, name }] }` 且 `session` 與 `handoff.dispatch.to` 一致；開場 `taskMessage` 含每支的 session 與「批次 N」 |
| **深度分支在途回合掛過軟截止（B1 路徑 b）** | `agents.branch: 'scripted/demo#high'`、`mode: 'deep'`、`timeout_ms` 使 `softDeadline` 落在測試期間；假分支模型對首回合回 `{ hang: true }`（請求從軟截止前一直掛到被中止）。期望：`branch.thinking` 事件 `from: 'high'`、`to: 'off'`、`effective: 'off'`、`reason: 'soft_deadline'`、`inflightAborted: true`、`abortedTurn: 'task'`，時間 ≥ `softDeadline` 且 < `deadline`；該分支 `model.request` 首筆 `thinking: 'high'`、**末筆 `thinking: 'off'`**；`message.sent` kind 為 `['task', 'continue']`（續問一次）；假模型在續問時回 `ctf_branch_report` → outcome `status` 為報告狀態、`reportSource: 'structured'`、`thinkingFinal: 'off'`；`handoff.return.status` 為 `completed`；分支 `budget` 未被關閉（續問的模型呼叫 `tool.end.isError === false`）。**斷言不比對錯誤字面 `'aborted'`**（NB11：實際可能是 `request was aborted` 或 `This operation was aborted`）；只斷言 `abortedTurn`／`inflightAborted` 與 `finishReason` 類別 |
| **軟截止落在 `high` 的續問期間（B1 路徑 a）** | 承上設定；假分支模型首回合正常回 `{ text: '尚無結論' }`（不呼叫報告工具）、對第一次續問回 `{ hang: true }`，使 `softDeadline` 落在 `REPORT_REQUEST` 續問期間。期望：`branch.thinking` 事件 `inflightAborted: true`、`abortedTurn: 'report'`；`message.sent` kind 為 `['task', 'continue', 'continue']`（`off` 下補送一次）；`model.request` 的 `thinking` 依序為 `['high', 'high', 'off']`（首回合、被中止的 `high` 續問、`off` 補送各一筆）；假模型對第二次續問回 `ctf_branch_report` → `reportSource: 'structured'`、`thinkingFinal: 'off'`、`handoff.return.status: 'completed'`；`handoff.return` 仍只有一筆 |
| **軟截止落在供應商 500 重試退避期間（B1 路徑 b）** | 承上設定，`timeout_ms: 10_000`（軟截止約 5.0s）、`maxProviderRetries: 1`；假分支模型對首回合回 `{ status: 500, delayMs: 3_800 }`（退避窗約 3.8–5.8s），讓 Pi 進入重試退避，軟截止在退避期間到期。期望：被中止的首回合 `ask()` 回 `finishReason: 'error'`、`error: 'no model output'`（`agent.ts:513`）；仍放行 `off` 續問——`message.sent` kind 為 `['task', 'continue']`、`model.request` 的 `thinking` 依序為 `['high', 'off']`、假模型在續問回 `ctf_branch_report` → `reportSource: 'structured'`；`branch.thinking` 事件 `inflightAborted: true`、`abortedTurn: 'task'`；`handoff.return.status: 'completed'` |
| 降檔容錯 | 以 `vi.spyOn` 讓 `setThinkingLevel` 拋錯：事件帶 `error`、`inflightAborted: false`，分支仍回報或 `timed_out`，run `problems: []`；另讓 `agent.abort()` 回傳 reject 的 Promise：事件帶 `error`，且測試期間沒有 unhandled rejection（vitest 未報 `Unhandled Rejection`） |
| 降檔中止的 usage 下界 | 承上 B1 案例：`usage.usageUnavailable >= 1`、`observableTokensIsLowerBound: true`；`branch.batch.outcomes[]` 同欄位一致 |
| 短盒降檔不劣化 | `mode: 'deep'`、`timeout_ms: 5_000`、`#high`：仍 `timed_out`（與 `:242` 同），且 `branch.thinking` 事件存在、`inflightAborted` 依實際情況 |
| `taskMessage` 透明 | 含「快速偵察分支」、「約 N 秒後回報」、各分支名稱、session 與焦點前綴；不含 `## 分支回報`；≤ 600 bytes（超長焦點只列名稱與 session；超長題目 id 使 session 超過 128 字元時不列該 session、改提示以 `batch` 取消；仍超過時只列放得下的整支 session，不截斷任何 session） |
| Wave 2 `mode` 預設與盒 | 省略 `mode` → `deep`；`branch.batch.mode`、`wave: 2`、`outcomes[].mode` 正確；`timeout_ms` 省略時 deadline = 預設盒而非 `reportBy` |
| HTTP 分層 | profile `shared`＋`solverBranchAutoStart: true`：Wave 1 分支的 `handoff.dispatch.httpMode === 'readonly'`、POST 被 schema 拒絕；lead 傳 `http_mode: 'shared'`（A-2）→ 該分支 `branch-shared`；profile `readonly` 傳 `'shared'` → `tool.end` 為 `executed: false, isError: true`、`result` 含 `denied: argument`、無 `handoff.dispatch`、`tool.start` 之後無任何分支事件 |
| 取消（A-1） | lead 派 2 支長跑分支，**從 `parsed(request, 'ctf_solver_branch_run').branches[0].session` 讀取 session（不可寫死）** 後呼叫 `ctf_solver_branch_cancel { sessions: [a] }`：a 的 `handoff.return.returned` 為 `status: 'cancelled', cancelReason: 'lead_cancel', cleanupState: 'confirmed'`；工具 `tool.end.raw` 為 `{ cancelled: [a…], cancelling: [], already_finished: [] }`；b 持續到回報；取消後立即 `branch_run` 不回 `branch_slots`；`branch.cancel` 事件正確；回報訊息各送達一次 |
| 取消落在回收期 | 分支已結束模型回合、`cleanupSession` 被 mock 為延遲 > 5 秒時呼叫取消：outcome `status` 為實際值（`no_report` 或報告狀態）、`cancelReason: null`；工具回傳 `cancelled[]` 讀到同一組值 |
| 取消與報告競態（A-1） | 分支先登記 `ctf_branch_report` 再被取消：outcome 為報告的 `status`、`reportSource: 'structured'`；每個 session 只有一筆 `handoff.return` |
| `already_finished` 與越界（A-1） | `sessions` 含本題已回報的分支 → 列入 `already_finished`、其餘在途目標照常取消；`sessions` 含 verifier／lead／他題會話或拼錯的 id → `tool.end.raw` 為 `{ refused: 'unknown_branch', unknown: [...], hint }`、`isError: false`、`executed: true`，且**沒有任何 abort**（所有在途分支照常回報）；`batch` 無在途 → `{ cancelled: [], cancelling: [], already_finished: [...] }`；零個／多個選擇器 → `denied: arguments`、`executed: true, isError: true`（`run` 內 `ToolRefused`，仍無任何 abort）；`all: false`、`sessions` 9 筆 → schema 拒絕、`executed: false, isError: true` |
| 取消逾時 | `cleanupSession` 延遲 > `BRANCH_CANCEL_WAIT_MS`：工具回傳 `cancelling: [{ …, status: 'cancelling', cleanupState: 'pending' }]`，該分支之後仍以回報訊息送達一次 |
| 壓縮後重注在途分支 | lead 派長跑分支後觸發壓縮：重注訊息含「仍在途分支」段落、每行 session 與名稱；已完成索引段落不變；`message.sent.branches` 仍只列回報送達（不把重注當送達） |

**L3（真實程序的隔離／中止／回收；`tests/agent/branches.test.ts` 既有取消樹案例擴充、`tests/helpers/fake-docker.ts`）**

| 案例 | 期望 |
| --- | --- |
| 單分支取消只停自己的 job | a 的 `ctf_job_run` 被中止並記 `job.probes.settled.state: cancelled`；b 的 job 照常 `exited`；容器只移除 a 的 |
| `cleanupState` 四態 | 假 docker `remove` 延遲 > `BRANCH_CLEANUP_WAIT_MS` → `pending` 且 `branch.cleanup_error` 記文字；`remove` 拋錯 → `failed`；在 `bind`／`open()` 之前已中止（`branches.test.ts:810` 的 `dispatch` 時點）→ `not_started`，且 `cleanupSession()` 仍被呼叫（回收次數 = 分支數）；`branches.test.ts:278`／`:1017` 的 `opened.onBranch` 時點在 `open()` 完成後才觸發 → 觸發 `onBranch` 的那一支為 `confirmed`，兄弟分支依各自是否已呼叫 `open()` 判定（同 §4.3.6，B7）；正常 → `confirmed` |
| run 停止 vs lead 結束 | 使用者停止 → `cancelReason: 'run_stopped'`；lead 解出 → `'lead_finished'`（沿既有「lead 解出時取消仍在跑的分支」案例追加欄位斷言） |

既有檢查足以覆蓋、不補測：名額算術（`branches.test.ts:190`）、報告一次送達（`:100`、`:313`）、trace 配對（`:887`、`:1162`）、壓縮索引（`:643`、`:675`）。

### 6.2 既有測試處置清單

| 檔案:行 | 現案例 | 處置 | 保留的負向保護 |
| --- | --- | --- | --- |
| `branches.test.ts:100` | 手動派發立即返回；`tool.end.raw` **精確等於** `{ batch: 1, started: 3 }` | **改寫回傳形狀**：`toEqual({ batch: 1, started: 3, branches: [{ session: branchSession(1), name: 'a' }, …] })`；其餘斷言（lead 首請求早於首分支 return、`cleanupSession` 等待 5_000、`peakOverlap 3`、`handoff.dispatch` 文字）不動 | 派發不等分支、每份回報送達一次、回收有等待上限 |
| `branches.test.ts:143` | 回收失敗／pending 只記文字 | **保留**，追加 `cleanupState` 為 `failed`／`pending` 的斷言 | 回收問題不讓 run 失敗 |
| `branches.test.ts:190` | 名額按在途分支計；`tool.end.raw` 精確等於 `{ batch: 1, started: 2 }`、`{ batch: 2, started: 1 }`、`{ batch: 3, started: 3 }` | **改寫回傳形狀**：三筆改 `expect.objectContaining({ batch, started })` 並另驗 `branches[].session`；首筆 `max_steps_per_branch` 的 `denied: argument` 斷言不動 | `branch_slots` 語義、封閉 schema |
| `branches.test.ts:214` | 批次在回報截止中止；`hang` 分支 `timed_out`；收尾提醒一次 | **保留**（測試設定無 variant → 不排程降檔，行為同現行） | `timed_out` 語義、回收拖過截止仍送達、之後 lead 能驗證 |
| `branches.test.ts:242` | `timeout_ms: 5_000` 到期 `timed_out` | **保留**；`timeout_ms` schema 下限維持 `5_000`（不提高到 10_000）；追加 `mode` 省略為 `deep`、`wave: 2` 與預設盒斷言（此例顯式 `timeout_ms`，盒不套用） | `timed_out`、`subBudget.seconds: 5`、lead 不被阻塞 |
| `branches.test.ts:250`、`:266`、`:278`、`:288`、`:302` | 取消樹各案例 | **保留**，追加 `cancelReason`（`run_stopped`／`lead_finished`）與 `cleanupState` 斷言；`:278`（`opened.onBranch` 於 `open()` 完成後才觸發）追加 `handoff.return.returned.cleanupState` 排序後為 `['confirmed', 'not_started']`（不綁定分支序號），且 `cleanup.mock.calls` 為 2 筆（B7）；`:250` 擴充為 §6.1 L3 單分支取消 | 取消後不送請求、開會話期間停止、回收完才寫 `challenge.end` |
| `branches.test.ts:327` | 背景分支 reject | **保留**，追加：該分支在 `#dispatched` 標 `failed`（供取消工具分類） | 清理完才往外拋、其他分支照常送達 |
| `branches.test.ts:342` | lead 會話開啟失敗時取消背景分支 | **改寫數量**：`solverMaxBranches: 3` 下 Wave 1 派 2 支（保留 1 槽），`handoff.return` 為 2 筆 `cancelled`、`cleanup.mock.calls` 2 次、`branch.batch` 仍 1 筆 | lead 沒送任何請求、分支全部回收 |
| `branches.test.ts:629` | 分支模型 `agents.branch → solver → model` | **改寫**為 deep 鏈（期望不變）＋新增 fast 鏈（fast 一律 `off`） | 未列出角色的 fallback |
| `branches.test.ts:643` | 壓縮後重注已發布清單與分支索引 | **保留**；追加「仍在途分支」段落斷言（§6.1 L2 最末列） | lead 自己的發布優先、索引不帶 `branches` |
| `branches.test.ts:675` | 分支壓縮後重注派單摘要 | **保留**（`plan.httpMode` 在 `readonly` profile 下文字不變） | 授權目標、HTTP 模式、剩餘時間保留 |
| `branches.test.ts:716` | 自動批次 `requested: 4`、`maxConcurrent: 4`、任務訊息「4 個」、`ANGLES` 四項、`branchesRun: 5` | **改寫**：`solverMaxBranches: 5` → Wave 1 `requested: 2`、`reserved: 3`、`maxConcurrent: 2`、`wave: 1`、`mode: 'fast'`；任務訊息含名稱、session、批次與秒數；`branchBatches` 仍 2、`branchesRun: 3` | lead 首請求早於首分支 return、`queueWaitMs`、回報各送一次、trigger 區分 |
| `branches.test.ts:753` | 數量取 `solverMaxBranches` 與角度較小值（M=2 → 2） | **改寫**為 §4.2.1 邊界表（M=1..5；M=2 → 1 並 `reserved: 1`） | 不重複湊數 |
| `branches.test.ts:766`、`:780` | 前三角度含靜態分析與組合驗證；中性類別 | **改寫**為三個偵察角度的可用條件；`:780` 的反洩露斷略保留並套用新文字（允許詞清單改為 `HTTP`、`materials/`） | 不含題名／旗標／端點／特定依賴 |
| `branches.test.ts:791` | `insufficient_time`，`requested: 3` | **保留**，`requested` 改為 2（角度 2、保留 1 槽）；追加 `wave: 1` | 時間不足不開分支、任務訊息不提背景分支 |
| `branches.test.ts:800` | `no_angles`，`requested: 0` | **保留**（NB5：只有派發數 0 才記 `no_angles`） | 只有 TCP 目標不開分支 |
| `branches.test.ts:810`（`it.each` 七個停止時點） | 停止於 before-batch／dispatch／branch-open／branch-ask／branch-model／branch-job／lead-open | **改寫數量，七個時點全部保留**：`solverMaxBranches: 3` 下 Wave 1 派 2 支 → `count` 3→2、`sent` 斷言 3→2、`Array(count)` 隨 count、`branchesRun: count`；`branch-job` 的 `afterEvent('job.probes', {}, …, 3)` 改 `nth = 2`；`branch-model` 的 `++arrived === 3` 改 `=== 2`；`:849` 的三個 `'cancelled'` 字面與 `:852` 的 `Array(3).fill([null, null])` 一併改為 `Array(count)`（NB14，該時點 `count` 為 2）。七個時點的名稱、`afterEvent`／`opened.onBranch`／`opened.onSolver` 排程與「停止後沒有模型請求或 job、lead 不再送訊息、分支全部回收、`challenge.end` 記停止原因」的斷言逐一保留；`dispatch` 時點（`bind`／`open` 之前）追加 `handoff.return.returned.cleanupState` 全為 `'not_started'`，而 `cleanup.mock.calls` 仍為 `count` 筆（`not_started` 仍回收，B7） | 每個停止時點都不外洩請求 |
| `branches.test.ts:858` | 多題自動批次代號不撞名；`solverMaxBranches: 2` 下每題 2 支、`handoffCount 4` | **改寫設定**：`solverMaxBranches: 3`（Wave 1 派 2 支，每題仍為 `[id-branch-1-1, id-branch-1-2]`、`handoffCount 4` 不變）；或維持 2 並改期望為每題 1 支——擇一，實作者擇前者以保留「多分支」意圖 | 每份紀錄只含自己題目的事件 |
| `branches.test.ts:887`、`:1162`、`:1180`、`:1235`、`:1257` | handoff 讀取 | **保留**（新增欄位為加法） | trace 配對規則 |
| `branches.test.ts:976`、`:1189` | `branch.batch` 用量下界；時間線摘要 | **保留**，追加 `httpMode` 相異集合、`mode`／`wave` 顯示與 `branch.thinking`／`branch.cancel` 兩行斷言 | 未知用量不讀成 0、不帶分支自述 |
| `branches.test.ts:1017` | 開會話期間取消不算活躍窗口 | **保留**，追加 `handoff.return.returned.cleanupState` 排序後為 `['confirmed', 'not_started']`（不綁定分支序號）、`cleanup.mock.calls` 為 2 筆（B7；全分支皆 `not_started` 的情形另於 `:810` 的 `dispatch` 時點驗證） | — |
| `branches.test.ts:1103` | 舊子配額欄位被封閉 schema 拒絕 | **保留**（同一機制作 `http_mode` 第一層） | 封閉 schema |
| `branches.test.ts:1111` | 沒回報就停下時補報一次 | **保留**（測試設定無 variant → 不降檔；`['task', 'continue']` 不變）；B1 的 L2 新案例沿用其「以最後一則訊息含『你還沒有呼叫 ctf_branch_report』辨識續問」手法 | 兩輪都不報記 `no_report` |
| `security.test.ts:26`、`:59`、`:64`、`:88` | 角色工具清單；預設無 `branch_run`；唯讀分支；`shared` 放行 POST | **保留**；`:26` 的 solver 清單追加 `ctf_solver_branch_cancel`（只在啟用分支時）、`:64` 的分支 `forbidden` 清單追加 `ctf_solver_branch_cancel`；`:88` 的 `shared` 案例改為 lead 以 `http_mode: 'shared'` 派發（A-2），並新增「profile `shared`＋自動批次仍唯讀」與「profile `readonly` 傳 `http_mode` 由 schema 拒絕」案例 | lead 專屬工具不外流、唯讀方法與無主體、cookie 與 `work/` 隔離 |
| `config.test.ts:16`、`:23`、`:32` | 範例可載入；模型設定範例；volcano-plan 視窗 | **保留**；`:23` 自動涵蓋新 `branchFast`／`branchDeep`；新增「`branchFast` 非 `#off` 被拒」、「明寫 `branchFast` 指向 `off: null` 模型被拒」、「`solverMaxBranches: 0` 時 `model` 指向 `off: null` 模型仍可載入」與「`solverBranchAutoTimeoutMs`／`AutoMaxCount` 範圍」案例；準備階段的兩個拒絕案例（§6.1 L1「準備階段 `off` 支援核對」列）以 `launch`／`loadSharedAssets` 層級補測 | 明文金鑰、未知角色、未宣告模型被拒 |
| `budget.test.ts:83`、`:87` | 回報保留時間；softDeadline 後拒 job | **保留，不改**（`branchReportReserveMs` 不變，§4.1.5） | — |
| `tests/tools/batch-allocation.test.ts:9–13` | `budget()` 工廠列出全部必填 `Budget` 欄位 | **保留，不改**：兩個新 profile 鍵為 OPTIONAL（型別選用、省略有預設），工廠不需補鍵 | 分配純函式不受影響 |
| `product-assets.test.ts` | 產品資產守門 | **不動** | — |

以上改寫皆為「功能契約變更」的同步，不是削弱；主控逐項複檢完整差異並跑 `npm run check`。

### 6.3 模式 B 驗收預期行草稿（做題手冊 Step 2 七欄；執行須另取當次授權）

| 修復 ID | 根源類別與引入來源 | 原失敗訊號 | 有效觀察條件（分母） | 預期改變 | 不應回歸項 | 使用者判據 |
| --- | --- | --- | --- | --- | --- | --- |
| BW-1 思考分層與軟截止降檔 | 前提過期；`01bced96`（分支沿用 lead 等級、無降檔） | 分支 `#high` 每步 6.7–12.1 s；深度分支撞 `reportBy` 記 `reportSource=none` | 本批所有 `handoff.dispatch` 為 `mode: 'deep'` 且 `thinking !== 'off'` 的分支 | fast 分支 `session.start.thinking === 'off'`；deep 分支在 `softDeadline` 後有 `branch.thinking` 事件（`inflightAborted` 如實記錄）且 `thinkingFinal === 'off'`；深度分支 `reportSource=none` 的比例下降（與前序同題 run 的結構化欄位比較，不跨題）。**觀察項（§2.1 第 4 點）**：降檔後續問是否被端點接受（HTTP 4xx／5xx 計入 `model.response` 錯誤）、以及被中止請求的 `usageUnavailable` 佔比 | 報告一次送達；`usageUnavailable` 與下界語義；分支無越權工具；分支預算不被降檔關閉 | C1、C2 |
| BW-2 兩段式調度 | 前提過期；`01bced96`（自動批次吃滿名額、直達 `reportBy`、含實驗型角度） | 自動分支佔模型呼叫 64%–73.5%，70%–94% 窗口才回報；lead 開場不知道分支內容 | 每題 `branch.auto` 為 `started` 的 run | `requested ≤ 2`、`reserved ≥ 1`（`solverMaxBranches ≥ 2`）、`timeoutMs ≤ 180_000`；Wave 1 回報在開場 ≈ 90–120 秒送達；lead 任務訊息含分支名稱、session 與秒數；Wave 2 批次 `deadline - dispatchAt ≤ 480_000`；派發結果含 `branches[].session` | 名額算術、`branch_slots`、lead 首請求不等分支、保留槽位可被 Wave 2 立即使用 | C3、C4 |
| BW-3 主動取消（A-1） | 設計方向錯誤（局部）；`01bced96`（只能整批取消） | 無法對單一分支收斂；被取消的兄弟分支一起中止 | lead 呼叫 `ctf_solver_branch_cancel` 且目標在途的次數 | 每次呼叫後在途目標 `handoff.return.returned.cancelReason === 'lead_cancel'`、`cleanupState` 為 `confirmed`（或 `pending` 且 run 結尾無殘留）；兄弟分支照常回報；`tool.end.raw` 的拒絕只有 `unknown_branch` 一種（另加 `denied: arguments` 的形狀錯誤），並與 `branch.cancel` 事件一致 | 已登記報告不被覆寫；回收期取消不寫 `lead_cancel`；取消後 `challenge.end` 仍在回收後寫出；verifier 不受影響；越界 id 不觸發任何 abort | C5 |
| BW-4 HTTP 權限分層 | 設計方向錯誤（局部）；`01bced96`（profile 全域值套到自動分支） | `shared` profile 下自動分支可能過早送非唯讀請求（已知限制） | profile 為 `shared` 的 run | Wave 1 全部 `handoff.dispatch.httpMode === 'readonly'` 且 `http` 事件只有 `GET/HEAD/OPTIONS`；Wave 2 只有顯式 `http_mode: 'shared'` 的分支為 `shared`；profile `readonly` 時 `http_mode` 一律 `executed: false` | 唯讀 schema 與 adapter 雙層保護、cookie 與 `work/` 隔離、提交權只在 lead | C6 |
| BW-E 時長 | — | 15 分鐘內解出（U1） | 有可比基線且受對準的 run | 取得可信結果的牆鐘時間與成功數另行比較 | — | U1（效果未證明前不宣稱） |

每一行在 Step 5c 以同一行回填；工程（`npm run check`＋審計）、機制（原訊號在有效分母內的變化）、使用者結果分開判定。金絲雀 2 題不得回歸。

## 7. Non-Goals 與 `product/agents/` 配套派單介面摘要

### 7.1 Non-Goals

- 不改 lead 的思考等級策略（固定由 `agents.solver` 決定）；lead 93.8%–96.2% 牆鐘在思考的問題另案（可能方向：lead 在 `reportBy` 後收斂階段降檔，需另走 Step 0）。
- 不改共用預算、job／HTTP 保留位、`maxConcurrentModelRequests` 預設、`branchReportReserveMs`、壓縮索引與證據交付。
- 不新增分支輪詢工具、不依賴 `reasoning_effort`／token 預算欄位、不為特定供應商寫分支、不自建 Agent 框架。
- 不改 `product/`（§7.2 另案）；不在 `apps/`／`config/` 寫任何引導模型何時派 Wave 2 或取消的提示文字，只更新工具說明（宿主字串）。
- 不保證 15 分鐘內解出；不新增評測專用開關。

### 7.2 `product/agents/` 配套派單介面摘要（另案獨立 B 級 `productMethodAssets: yes`，本稿只列宿主契約對齊點，不寫 prompt 原文）

| 宿主契約 | `product/agents/solver.md` 需對齊 | `product/agents/branch.md` 需對齊 |
| --- | --- | --- |
| 開場任務訊息列出 Wave 1 分支名稱、session、批次、焦點、預計回報秒數 | 不重複派發與 Wave 1 相同的偵察；Wave 1 回報可作為 Wave 2 假設來源 | 無 |
| `ctf_solver_branch_run`：`mode` 兩檔與預設秒數、回傳 `branches[].session`、`http_mode` 規則 | 異質假設用 `deep`、可快速判否的用 `fast`；記下回傳的 session 供之後取消；需要非唯讀 HTTP 時才指定 `shared`，並說明理由 | 回報中寫明哪些步驟在目前 HTTP 模式下做不到（現有 `recommended_next` 欄位） |
| `ctf_solver_branch_cancel`（A-1） | 先收到可信結論時取消其餘同質分支，用派發結果或開場訊息的 session 精準指定；不取消仍在產生獨立證據的分支；收到 `unknown_branch` 時不改用猜測的 id 重試 | 無 |
| 軟截止降檔與收尾提醒 | 無 | 收到「分支時間即將用完」或「思考已關閉」即回報，不再開新實驗（現有第 10、17 行已涵蓋，只需核對文字） |
| Wave 1 只有唯讀 HTTP | 無 | 偵察型派單不嘗試非唯讀請求 |

產品資產派單須與宿主實作分開，並在宿主契約（本稿 §4）定稿後進行；產品文字不得含單題指紋。

---

**設計者聲明**：本稿為唯讀離線設計（開發手冊 §2.1 九項皆 `no`）。A-1、A-2 為 A 級（`boundaryChange: yes`），**已獲使用者 2027-01-01 明文授權，僅限離線改碼與無模型測試**；真實執行、真實模型驗證與目標連線須另取當次授權。本修訂（第 3 版）依 Opus 5.6 High 第 3 版 A 級差異確認逐項修正，核對清單為：B1-a（路徑 a 的 `model.request.thinking` 序列）、B1-b（退避案例的 `timeout_ms`／`delayMs` 與 `thinking` 斷言）、B7（`cleanupState` 按各分支是否已呼叫 `open()` 判定）與 NB15–NB17；B1 機制與 B2–B6 的機制契約已於該輪核銷，本版未改動這些段落。
