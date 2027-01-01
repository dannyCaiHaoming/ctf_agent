# 做題 Agent 全生命週期架構解析（輸入到終態）

> 核實基準：commit `3d795b85`（回溯自最小化重構基點 `baf9af81`）。
> 本文僅解析產品執行架構與工程機制，不包含任何單題內容、題目名稱或解題技巧。

本倉的產品運行碼全部位於 [`apps/launcher/src/`](../../apps/launcher/src/)，以**單一 Node.js 行程**直接建立在 Pi SDK（`@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai`）之上，透過**三個執行角色**（`solver`、`branch`、`verifier`）與**一條同步追加紀錄**（`trace.jsonl` + `blobs.jsonl`）完成從輸入準備到可信終態的完整流程。

**先認清誰在做決定。** Lead 就是每題的主 Solver，兩者共用一個 Pi 會話。LLM 根據當前輸入選擇下一步，Pi 排程工具，Host（launcher 宿主程式）決定這次操作能否執行、要扣多少預算，以及結果能否算成功。分支另開會話，透過報告和產物引用與 lead 交換資訊。

如果只想跟著一輪走，可以這樣讀下去。假設 lead 請求讀取兩份材料，同時一個背景分支剛好完成。Pi 可以並行讀取兩檔，宿主再用結果匹配 Skill。若空間足夠，下一次模型輸入會包含兩筆工具結果，以及合併後的分支摘要和匹配參考。分支產物正文仍要另讀。這一輪可以用 `model.request` → `model.response` → `tool.start/end` → 下一次 `model.request` 串起來，並以 `tool.delivered` 和 `message.delivered` 核對送達。**送達、實際採用、最終解出是三個不同問題。**

整套架構守住四條工程不變量。
1. **不自建 Agent 迴圈**：模型呼叫、工具循環、暫時性錯誤重試與壓縮觸發一律走 Pi SDK；宿主只註冊受隔離的工具、攔截唯一模型出口並訂閱事件。
2. **宿主擁有事實與邊界**：身分、工作區路徑、內容雜湊、引用、預算、驗證核對與裁判狀態全由宿主計算與綁定；模型只能選擇、解讀與判斷。
3. **能力靠移除而非提示禁止**：角色不該使用的工具根本不建立，模型沒有介面可繞過。
4. **自述不改寫成功狀態**：`solved` 僅來自宿主綁定裁判的權威回執；獨立驗證通過只證明可重現或硬證據成立，不等於 `solved`。

---

## 1. 全生命週期總覽（輸入 → 準備 → 求解 → 終態輸出）

一次求解執行（run）分為四個階段，由 [`launch()`](../../apps/launcher/src/launch.ts#L45) 串接：

```mermaid
flowchart TD
    IN["輸入設定
CLI 參數／release profile／Pi config
題目清單／product 資產／tool-image"]
    PREP["階段一：prepare 准入閘門
部署護欄／材料固定 0444／目標可達性
答案格式抽取／24 條 Skill 規則驗證／依賴預取"]
    REJ["準備失敗，停止啟動
部署與材料檢查另記拒絕原因"]
    INIT["階段二：run 初始化
RunBudget／RequestSemaphore／Trace
ToolContainers／JobManager／CallbackManager"]
    LOOP["階段三：單題 solve（多題由 batch.ts
按固定波次各自獨立啟動完整 Run）"]
    AUTO["分支管理器 BranchSupervisor
開場可由 host 自動派發"]
    LEAD["Lead 會話（solver）
Pi 工具迴圈／Skill 路由／壓縮／手動分支"]
    VER["獨立驗證會話（verifier）
只見候選包，不見推理"]
    JUDGE["可信提交
格式預檢 → 裁判回執 → 持久化"]
    STOP["單一停止開關 stop(reason)
deadline／budget／cancel／trace 失敗"]
    CLEAN["階段四：收尾與落盤
取消分支與 job／清容器與 callback
可選存跨 run 經驗／寫 evidence 與 state/run.json"]

    IN --> PREP
    PREP -->|"任一失敗"| REJ
    PREP -->|"全部通過才開始計時"| INIT
    INIT --> LOOP
    INIT -.->|"逾時／超預算／訊號／寫紀錄失敗"| STOP
    LOOP --> AUTO
    LOOP --> LEAD
    AUTO -.->|"背景完成回報佇列"| LEAD
    LEAD -->|"手動分支 ctf_solver_branch_run"| AUTO
    LEAD -->|"打包後請求驗證"| VER
    VER -->|"宿主核驗結果 id"| LEAD
    LEAD -->|"ctf_completion_request"| JUDGE
    STOP -.->|"中止所有會話與 job"| CLEAN
    JUDGE -->|"可信拒絕且仍可繼續"| LEAD
    JUDGE -->|"成功、僅存候選或結果不明"| CLEAN
    LEAD -->|"停下／耗盡續行"| CLEAN
```

### 階段一：Fail-Fast 準備閘門

在計時器啟動與任何模型呼叫前，[`prepare()`](../../apps/launcher/src/prepare.ts#L97) 必須完成。準備期間已可能建立工作目錄並固定材料。部署護欄、callback 憑證與 `prepareRun` 的錯誤會寫入去敏後的 `evidence/run-prep-rejection.json`。設定載入、提示組裝或映像準備失敗時，可能沒有這份紀錄。

| 檢查與準備項 | 實作位置 | 行為與守門條件 |
| --- | --- | --- |
| 設定與密鑰收集 | [`loadReleaseProfile`](../../apps/launcher/src/profile.ts#L168)、[`loadPiConfig`](../../apps/launcher/src/pi-config.ts) | 嚴格拒絕未知欄位；收集所有供應商 API key 與 callback token 供後續去敏與外洩掃描。 |
| 路徑隔離 | [`prepare.ts`](../../apps/launcher/src/prepare.ts#L38-L44) | `runsRoot` 與跨 run 經驗檔必須在 Git 倉庫與 `product/` 之外；`runDir` 須為空且權限 `0o700`。 |
| 部署護欄 | [`assertDeployment`](../../apps/launcher/src/prepare.ts#L47-L57) | 未提供 `--tool-image` 時必須顯式 `--allow-host-jobs`；`remote-competition` 強制容器隔離；禁止第三方公開 OAST 網域。 |
| 材料固定與可達性 | [`prepareRun`](../../apps/launcher/src/run-prep.ts#L91-L143) | 掃描題面與材料是否含控制密鑰；對所有授權目標做 TCP 連通性測試；將材料以 `0o444` 唯讀固定至 `workspace/<題目>/materials/` 並記 sha256。 |
| 答案格式抽取 | [`extractAnswerFormat`](../../apps/launcher/src/run-prep.ts#L60-L70) | 僅從 `statement.md` 關鍵詞附近抽取明寫的 `prefix{...}` 樣式（抽不到為 `null`，不猜測），供提交前預檢。 |
| 產品提示與規則驗證 | [`loadPrompts`](../../apps/launcher/src/prepare.ts#L59-L81)、[`validateSkillRouteRules`](../../apps/launcher/src/skill-routing.ts#L285-L315) | 檢查產品資產無密鑰洩漏、所列 Skill 參考檔存在，且自動路由規則指向的檔案單檔 `<= 20,480` bytes；`branch.md` 僅在 `solverMaxBranches > 0` 時載入。 |
| 工具映像與依賴預取 | [`prepareToolImage`](../../apps/launcher/src/prepare.ts#L83-L95) | 盤點工具映像清單、預取離線 crate/Maven/runtime 依賴並產生唯讀掛載與 `CTF_DEPS`，寫入 `evidence/tool-image.json` 與 `prefetch.json`。 |

---

## 2. 四層並發架構與「Host 自動 vs. Lead 手動」派發

當前系統的並發不是單一執行緒池，而是由外到內的**四層受控並發**（更詳細的量測方法見 [Agent 的並發工程](agent-concurrency.md)）：

| 並發層級 | 執行單元 | 上限與控制面 | 實作位置 |
| --- | --- | --- | --- |
| **1. 跨題並發** | 每題一個完整獨立 Run（`executeSingleRun`） | 單題 `launch()` 嚴格限定 1 題；多題改走顯式批次入口 `launch.ts --batch` / `launchBatch()`，在啟動前靜態切分預算與隱含上限、按固定波次並發，各題擁有獨立 `RunBudget`、`RequestSemaphore`、`JobManager`、`ToolContainers`、`CallbackManager`、`Trace`、`AbortController` 與私有預取掛載，結束後彙整 `batch.json`。 | [`batch.ts`](../../apps/launcher/src/batch.ts)、[`allocation.ts`](../../apps/launcher/src/allocation.ts)、[`run.ts`](../../apps/launcher/src/run.ts) |
| **2. 題內會話並發** | Lead（`solver`）+ 多個背景 `branch` | 每題 `solverMaxBranches`（0–5，預設 0），自動與手動分支共用名額；模型請求受全域 `RequestSemaphore` 節流（優先用 `maxConcurrentModelRequests`，未指定而有啟用分支時用 `min(16, solverMaxBranches + 2)`，兩者皆無則不設此佇列）。 | [`solve.ts`](../../apps/launcher/src/solve.ts#L453-L522)、[`launch.ts`](../../apps/launcher/src/launch.ts#L86)、[`model-stream.ts`](../../apps/launcher/src/model-stream.ts#L51-L78) |
| **3. 同回合工具並發** | 單次模型回應的多個 `toolCall` | 一般工具用 Pi 的 `executionMode: 'parallel'`；5 個狀態切換／委派工具標記 `sequential: true`（同批混入任一 sequential 工具時，Pi 會將整批退回依序執行）。 | [`agent.ts`](../../apps/launcher/src/agent.ts#L183-L185)、[`tools.ts`](../../apps/launcher/src/tools.ts#L600-L709) |
| **4. 單工具內部並發** | `ctf_job_run` 內的 `probes`（1–16 筆）與 HTTP 批次 | 單次 `ctf_job_run` 僅計 1 個 job 配額，但 host 一律以最多 `PROBE_PARALLEL_LIMIT = 4` 路並行執行 probes（各自捕獲 stdout/stderr，共用 job 的截止時間與 `timeout_ms`）。在途上限：每會話 2 job、每題 8 job（分支最多占 6，留 2 給 lead/verifier）；每題 8 目標 HTTP（分支最多占 6）。 | [`job-tools.ts`](../../apps/launcher/src/job-tools.ts#L14-L53)、[`budget.ts`](../../apps/launcher/src/budget.ts#L58) |

> 註：標記 `sequential: true` 的五個工具為 `ctf_verify_candidate`、`ctf_completion_request`、`ctf_solver_branch_run`、`ctf_branch_report` 與 `ctf_verification_report`。

### Host 自動派發 vs. Lead 手動派發

啟用分支（`solverMaxBranches > 0`）後，每題由一個 [`BranchSupervisor`](../../apps/launcher/src/solve.ts#L453) 統一管理名額、計時、回收與回報佇列。兩種派發方式共享同一套執行與收件管線，差別在於觸發點與假設來源：

| 維度 | Host 開場自動派發 | Lead 手動派發 |
| --- | --- | --- |
| 觸發入口 | [`branches.autoStart()`](../../apps/launcher/src/solve.ts#L469-L483)（`solverBranchAutoStart` 預設 `true`，在開啟 lead 會話前背景派發，lead 不等它們）。 | 模型呼叫 [`ctf_solver_branch_run`](../../apps/launcher/src/tools.ts#L659-L671) → [`branches.start(..., 'lead')`](../../apps/launcher/src/solve.ts#L486-L522)。 |
| 調查角度 | [`autoBranchRequests()`](../../apps/launcher/src/solve.ts#L597-L613) 依序取前 `min(solverMaxBranches, 可用角度)` 個固定通用角度：1. 靜態分析 → 2. 鏈驗證 → 3. 目標觀察（需有 HTTP 目標）→ 4. 材料盤點 → 5. 邊界驗證。 | 由 lead 指定 1 到上限個具名分支，各自帶 `hypothesis`、`focus`、可選 `stop_condition` 與參考 `evidence_refs`，可設 `timeout_ms`（5–300 秒）。 |
| 准入檢查 | 檢查 `runHalted`、可用角度、時間與名額；不論 `started` / `refused` / `skipped` 都記 `branch.auto` 事件（無 `tool.start`/`tool.end`）。 | 檢查在途名額（不足回 `branch_slots`）與距 `reportBy` 是否足 10 秒（不足回 `insufficient_time`）；通過即立刻回傳 `{ batch, started }`，不阻塞 lead。 |
| 截止與收尾 | 回報硬截止 `reportBy = deadline - verifyReserve - leadConvergeMs`（`leadConvergeMs` 夾在 10–20 秒）；最後 20%（5–20 秒，短批次不超過一半）設為 `softDeadline`，過後拒絕新 job 並在 `turn_end` 催報一次。 | 與自動批次共用同一套 `reportBy` 與 `softDeadline` 計算，若指定更短的 `timeout_ms` 則取較早者。 |
| 隔離與權限 | 獨立會話 `<題目>-branch-<批次>-<序號>`、私有 `work/`、獨立 CookieJar 與 HTTP 快取、無 callback 目錄；可讀 `materials/` 與 `published/`，看不到 lead 對話、筆記與探索帳本；預設 `solverBranchHttpMode: 'readonly'`（僅 `GET`/`HEAD`/`OPTIONS` 且無 body）。 | 完全相同。分支無打包、驗證、提交、再派分支、筆記、探索、callback 與經驗檢索工具。 |
| 預算模型 | [`BranchBudget`](../../apps/launcher/src/budget.ts#L176-L253) 只控管本分支時間與 `close()` 封閉；所有呼叫、token、job、hop 准入委派給共用 `RunBudget`。登記一次 `ctf_branch_report` 後即封閉，同批後續呼叫回 `denied: branch_closed`。 | 完全相同。單分支結束後立即回收 job 與容器（最多等 5 秒，逾時記 `branch.cleanup_error`，由 run 結尾 `removeAll()` 兜底）。 |

**用 10 分鐘看時間分配。** 若總時限為 600 秒，驗證啟動門檻為 60 秒，lead 收斂預留為 15 秒，分支最晚截止點就是第 525 秒。開場批次未另設 `timeout_ms`。Lead 從一開始便可工作，但開場訊息只附分支數量，沒有逐項列出分工。假如報告到第 525 秒才完成，距離驗證啟動門檻只剩 15 秒，回報排隊和下一次模型呼叫還會用掉其中一部分。這些是時間限制，並不保證工作能在期限內完成。

### 分支並發與回報匯流時序

```mermaid
sequenceDiagram
    participant H as Host (solve.ts / BranchSupervisor)
    participant A as 自動分支群 (branch)
    participant L as Lead 會話 (solver)
    participant M as 手動分支群 (branch)

    H->>A: autoStart() 背景派發通用角度（不阻塞）
    H->>L: openLead() 並送出開場 taskMessage（附已啟動分支數）
    par 同時進行
        A->>A: 私有 work/ 調查 + ctf_artifact_publish + ctf_branch_report
        L->>L: 讀題面 / 跑 probes / 寫筆記
    end
    A-->>H: 結束並寫入 #pending 佇列 + 回收容器
    Note over H,L: 路徑一：Lead 剛做完工具批次的 turn_end
    H->>L: peekTurnEnd 併入分支回報（≤ 8 筆 / ≤ 16 KiB，保護 reportedRefs）
    L->>H: 手動呼叫 ctf_solver_branch_run(branches)
    H-->>L: 准入通過，立即回傳 { batch, started }
    H->>M: 背景啟動手動分支
    L-->>H: Lead 自行停下（無工具呼叫）
    Note over H,L: 路徑二：Lead 停下且尚有待領回報或活躍分支
    alt 佇列有待送回報
        H->>L: 以 branch-report 接續送出（重置 streak，不扣 maxContinuations）
    else 佇列空且仍可續行
        H->>L: 送出一般續行訊息
    else 已不能續行但仍有活躍分支
        H->>H: await branches.nextSettle(signal) 等待任一分支落定
        M-->>H: 結束入列
        H->>L: 轉送回報繼續推進
    end
```

回報裁剪由 [`fitSummary()`](../../apps/launcher/src/solve.ts#L671-L694) 與 [`branchReportSection()`](../../apps/launcher/src/solve.ts#L697-L706) 實作：每則上限 `8` 個分支、`16 KiB`，均分空間並逐級壓縮自述文字與 findings，最後才讓出一般發布與明示引用，絕不切斷 JSON 或 ref 字串；同時標明分支自述屬不可信資料。

---

## 3. Pi LLM 工具循環與唯一模型出口

單一會話（無論 `solver`、`branch` 或 `verifier`）都由 [`openAgent()`](../../apps/launcher/src/agent.ts#L121) 建立 Pi `AgentSession`，並透過 [`createModelRuntime()`](../../apps/launcher/src/model-stream.ts#L292) 封鎖 Pi 內建 provider 與內建工具，讓**所有模型流量強制經過 `SessionStream.#attempt()`**。

```mermaid
flowchart LR
    ASK["agent.ask() 送出訊息
track() 記 message.sent"]
    PI["Pi AgentSession 迴圈
組裝上下文／錯誤重試／判斷壓縮"]
    SEM["1. RequestSemaphore
全域在途排隊（記 queueWaitMs）"]
    BUD["2. BudgetPort.admitModelCall
檢查 maxSteps 與 token 餘額
預留輸出額度 cap"]
    REC["3. #recordRequest + fetch
擋二次請求與 3xx／assertCap
記 model.request 與 delivered
三計時器：request／header／idle"]
    RES["4. settleModelCall + #recordResponse
結算用量或 unavailable／釋放名額"]
    TOOL["工具執行 definitions[].execute
TypeBox 嚴格檢查／獨立 timeout
回傳上限 256 KiB（raw 進 trace）"]
    TE["turn_end Hook
onToolBatch 掃描與去重
檢查 headroom → 合併送出通知"]

    ASK --> PI
    PI -->|"送出模型請求"| SEM
    SEM --> BUD --> REC --> RES
    RES -->|"stopReason = toolUse"| TOOL
    TOOL --> TE
    TE -->|"回傳 custom_message 並續行"| PI
    RES -->|"無工具呼叫／錯誤"| OUT["交回宿主判斷續行或結束"]
    OUT -->|"需要續行"| ASK
```

### 一次請求中，模型和工具是怎麼選的？

- **選模型。** [角色設定](../../apps/launcher/src/solve.ts#L57)先取該角色的模型。分支未指定時沿用 solver 的覆寫，再退回全域模型。Verifier 未指定時直接用全域模型。會話建立時讀取 `provider/model#思考層級`，省略層級時 [Pi 會話](../../apps/launcher/src/agent.ts#L471) 使用 `off`。模型設定不等同供應商實際接收的欄位，需查該次 `model.request`。
- **組輸入。** 共用指令、角色提示與適用的 Skill 索引構成系統提示。Pi 再帶入角色可用的工具定義、任務訊息、保留的歷史及已送達的工具結果。模型可回傳一般文字，也可在一個回覆裡要求多個工具呼叫。
- **認識工具。** 容器內安裝的程式與 Pi 工具分屬兩層。例如 [`ctf_job_run` 的描述](../../apps/launcher/src/tools.ts#L224) 會帶入工具清單路徑與可用的映像摘要。新增一個命令列程式，不會自動多出一個同名的 Pi 工具。要判斷模型是否直接呼叫它，應再檢查 job 的結構化 probe 紀錄。
- **追蹤每一步。** 從 `session.start` 找角色和工具，以請求序號對照 `model.request` 和 `model.response`，再以 `toolCallId` 串起 `tool.start`、`tool.end` 和 `tool.delivered`。查看 `retrieval.inject` 時，另分辨來源是開場索引還是動態正文。紀錄經過去敏，截斷的輸出與供應商未公開的內部推理無法還原。

### 關鍵工程細節

- **嚴格參數驗證與工具閉包**：Pi 內建驗證會自動轉型（例如 `"42"` 轉 `42`），因此 [`definitions`](../../apps/launcher/src/agent.ts#L183-L220) 在 `prepareArguments` 先以 TypeBox `Check` 對原始參數嚴格驗證；工具內部透過閉包持有 [`SessionBinding`](../../apps/launcher/src/tools.ts#L66)（含 `session`、`role`、`roots`、`state`），模型參數不能決定路徑根目錄或授權對象。
- **送達可驗證性（Delivery Tracking）**：[`model-stream.ts`](../../apps/launcher/src/model-stream.ts#L247-L268) 記錄的是 `fetch` 實際送出的 HTTP body（而不是組裝前的中間物件），並回呼 `onRequest` 比對請求內的 `tool_call_id`/`tool_use_id`/`call_id` 與注入文字，寫出 `tool.delivered` 與 `message.delivered`；會話關閉時仍未出現在任何請求中的項目會記為 `tool.undelivered` / `message.undelivered`。
- **三計時器與排隊隔離**：[`Clock`](../../apps/launcher/src/model-stream.ts#L126-L137) 同時監控整個請求（`requestMs`）、首個回應標頭（`headerMs`）與串流事件間隔（`streamIdleMs`），且在離開 `RequestSemaphore` 佇列後才啟動計時，避免排隊時間被誤判為供應商逾時或計入 `latencyMs`。
- **軟上限與用量誠實性**：[`RunBudget`](../../apps/launcher/src/budget.ts#L65-L169) 的 `maxSteps`、`maxToolJobs`、`maxHttpHops` 與 `wallClockMs` 是硬上限；`maxObservableTokens` 是軟上限（准入時預留輸出 cap，結算時計入未快取 `input + output`）。供應商未回報用量時（Pi 填全 0），[`reportedUsage()`](../../apps/launcher/src/model-stream.ts#L108-L111) 回傳 `undefined`，trace 記 `'unavailable'` 且標記 `observableTokensIsLowerBound: true`，不以 `0` 或估算冒充。
- **回合結束單一合併出口（`turn_end`）**：[`agent.ts`](../../apps/launcher/src/agent.ts#L376-L454) 在有工具結果且未 `finish` 時：
  1. 先呼叫 `onToolBatch` 執行重複操作偵測與 Skill 指紋掃描（不提前消耗 pending）。
  2. 以 `ctx.getContextUsage()` 檢查 headroom：`usage.tokens + ceil(bytes / 3) <= contextWindow - reserveTokens`。
  3. 僅在餘量足夠時，由 [`peekTurnEnd`](../../apps/launcher/src/solve.ts#L868-L904) 將最多六類通知（pending Skill 參考、重複操作提醒、低預算提醒、中點收斂提醒、未輪詢 callback 提醒、待送分支回報）併成單則 `custom_message`，由 `commitTurnEnd` 正式消耗狀態並透過 Pi `BoundaryResult.entries` 送入下一輪；餘量不足則全部保留，不誤標已載入或已提醒。

---

## 4. 知識庫、Skill 自動路由與角色能力矩陣

產品知識與工作記憶分為三層，全部視為**參考資料而非事實或指令**，且不允許單題答案回流：

### 三層知識與記憶機制

1. **靜態產品知識庫（[`product/`](../../product/)）**：
   - 包含共用約定 [`product/AGENTS.md`](../../product/AGENTS.md)、三角色提示（[`solver.md`](../../product/agents/solver.md)、[`branch.md`](../../product/agents/branch.md)、[`verifier.md`](../../product/agents/verifier.md)）與 `8` 個領域 Skill 目錄（共 `42` 份 Markdown，分 `SKILL.md` 與 `references/*.md`）：`recon-investigation`、`web-exploitation`、`web-cve-playbook`、`web-session-diagnosis`、`python-runtime-diagnosis`、`crypto-mathematics-analysis`、`reverse-binary-analysis`、`misc-forensics-analysis`。
   - 啟動時 [`listSkills()`](../../apps/launcher/src/skills.ts#L23-L39) 只把名稱、摘要與參考檔名索引併入 `solver` 與 `branch` 的 system prompt；正文透過 `skill` 工具按需讀取（`realpath` 沙盒驗證，單檔上限 256 KiB）。
2. **宿主自動指紋路由（[`SkillRouter`](../../apps/launcher/src/skill-routing.ts#L357-L468)，僅 `solver` 啟用）**：
   - 內建 `24` 條通用技術指紋規則（[`SKILL_ROUTE_RULES`](../../apps/launcher/src/skill-routing.ts#L137-L263)），覆蓋反序列化、JVM/PHP/Python/Node/Proxy 常見原語、HTTP 解析差異、注入、認證與業務邏輯、競態條件、帶外通道等通用類別。
   - **嚴格白名單掃描（[`extractScanObservations`](../../apps/launcher/src/skill-routing.ts#L517-L619)）**：只掃描特定成功工具的指定輸出欄位（workspace 讀/搜/列、job 摘要與讀取、去敏後的 HTTP header/preview、`ctf_callback_create` 的宿主固定欄位），每筆上限 `32,768` 字元；不掃錯誤結果、參數回聲、`ctf_callback_poll` 與模型自己用 `ctf_workspace_write` 寫過的檔案。
   - **防誤觸與額度節制**：英數關鍵詞加詞界比對、低特異性通用詞不計分、必要 tag 群組須在**單次觀察內共現**（不跨檔案或跨回合累積）；每回合最多注入 `1` 份、每題最多 `3` 份動態參考（開場索引與手動讀取另計），與手動 `skill` 共用 `loadedSkills` 集合避免重複；超額或會話結束未送出的 pending 記 `retrieval.defer`。
3. **題內狀態與跨 run 經驗**：
   - **筆記 [`Notes`](../../apps/launcher/src/memory.ts#L17-L35)**：6 種類型（`fact`/`hypothesis`/`refuted`/`question`/`candidate`/`next`），支援 `supersedes` 鏈式更新；壓縮後優先重注。
   - **探索帳本與去重（[`ExplorationLedger`](../../apps/launcher/src/exploration.ts#L103)、`ActionTracker`）**：每題上限 8 次探索計畫（須列 3–5 個候選）；`ActionTracker` 以正規化參數＋完整結果雜湊（job 另納模型已寫檔案雜湊集）偵測重複操作（HTTP 第 3 次、job/workspace 第 2 次提醒，每題最多 5 次），跨壓縮重複時改提示先寫筆記再決定是否重讀。
   - **跨 run 經驗 [`Experience`](../../apps/launcher/src/memory.ts#L48-L83)**：寫入需 profile 開啟 `experience.save`，查詢由 lead 主動呼叫 `ctf_experience_search` 和 `ctf_experience_read`；收尾時排除 `next` 與 `candidate` 筆記，額外去除 flag 形狀與憑證賦值後追加至 JSONL；查詢僅做英數詞與 CJK 雙字組關鍵詞比對（無向量檢索），且**排除同一題號的舊紀錄**防止單題解法回流。

### 三角色隔離與工具矩陣

由 [`solverTools()`](../../apps/launcher/src/tools.ts#L674)、[`branchTools()`](../../apps/launcher/src/tools.ts#L634) 與 [`verifierTools()`](../../apps/launcher/src/tools.ts#L705) 直接決定工具存在與否：

| 能力模組 | `solver`（Lead） | `branch`（調查分支） | `verifier`（獨立驗證） |
| --- | --- | --- | --- |
| System Prompt 含 Skill 索引 | 是 | 是 | 否 |
| `ctf_workspace_*`（讀/寫/搜/列/檢圖/diff） | 是（私有 `work/`） | 是（私有 `work/`） | 是（只見候選準備目錄） |
| `ctf_job_run` / `read` / `cancel` | `probes` 1–16（可選 async） | `probes` 1–16（無 async） | 單一 `argv`（前後驗目錄完整性） |
| `ctf_http_request` / `batch` | 有目標時全部方法 | 預設 `readonly`（僅 GET/HEAD/OPTIONS 無 body），可設 `shared` | 無 |
| `ctf_callback_*` | 部署允許時可用 | 無 | 無 |
| `ctf_artifact_publish` / `read` | 發布與讀取 | 發布與讀取 | 只讀包內與引用 |
| `ctf_package_publish` / `read` | 打包與讀取 | 無 | 僅讀指定版本 |
| `skill` 工具 + 自動指紋路由 | 手動 + 自動路由 | 僅手動 `skill` | 無 |
| `ctf_note_*` / `ctf_exploration_*` / `ctf_experience_*` | 全部可用 | 無 | 無 |
| `ctf_solver_branch_run` | `solverMaxBranches > 0` 時可用 | 無 | 無 |
| 角色專屬結算／交付工具 | `ctf_verify_candidate`、`ctf_completion_request` | `ctf_branch_report`（限一次） | `ctf_verification_report`（限一次） |

---

## 5. 上下文壓縮生命週期與重注預算

壓縮時機與切點由 Pi SDK 依上下文估計量超過 `contextWindow - reserveTokens` 決定；公式、自訂摘要組裝、退回策略與重注裁剪由 [`compaction.ts`](../../apps/launcher/src/compaction.ts) 與 [`agent.ts`](../../apps/launcher/src/agent.ts#L228-L374) 控制。

### 保留量公式（三角色共用）

[`computeCompactionSettings(contextWindow)`](../../apps/launcher/src/compaction.ts#L36-L43) 計算：
- `reserveTokens = min(72000, max(ceil(W × 15%), min(ceil(W × 25%), 12288)))`
- `keepRecentTokens = min(38400, max(15000, floor(W × 10%)), floor(W × 25%), W - reserveTokens - 1)`

| 視窗 `W` | `reserveTokens` | `keepRecentTokens` | 壓縮觸發門檻（`W - reserve`） | 重注上限 `reinjectBudget(W)` |
| --- | --- | --- | --- | --- |
| `32,000` | `8,000` | `8,000` | `24,000` | `2,560 B` |
| `128,000` | `19,200` | `15,000` | `108,800` | `10,240 B` |
| `200,000` | `30,000` | `20,000` | `170,000` | `16,000 B` |
| `384,000` | `57,600` | `38,400` | `326,400` | `24,576 B`（24 KiB 封頂） |

### 壓縮狀態機與退回／重注流程

```mermaid
stateDiagram-v2
    [*] --> BeforeCompact: Pi 觸發 session_before_compact
    BeforeCompact --> DefaultSummary: branch/verifier 或連續非 length 失敗達 2 次且奇數 cycle
    BeforeCompact --> CustomPrompt: solver 組裝 task + host-state + prev + conversation
    CustomPrompt --> DefaultSummary: empty_input 或 input_budget (source=fallback)
    CustomPrompt --> CustomCall: 單次請求 (kind=compaction, 思考關閉, 無工具)
    CustomCall --> RetryLength: 首次 stopReason=length (軟目標減半重試)
    RetryLength --> CustomSuccess: 驗證通過
    RetryLength --> DefaultSummary: 仍失敗 (不計入失敗次數)
    CustomCall --> CustomSuccess: stop 且非空文字 (失敗計數歸零)
    CustomCall --> DefaultSummary: error/tool_call/incomplete/empty/exception (失敗 +1)
    CustomCall --> Cancelled: budget_exceeded / trace_failure / aborted
    CustomSuccess --> SessionCompact: Pi 寫入 compactionEntry
    DefaultSummary --> SessionCompact: Pi 預設摘要完成
    DefaultSummary --> CompactFailed: 預設摘要失敗或中止
    Cancelled --> CompactFailed: session_compact_failed
    SessionCompact --> Reinject: solver fitReinjection / branch 派單 <= 4 KiB / verifier 跳過
    Reinject --> MinimalSteer: projection + notice/3 超門檻 -> 送 <= 2 KiB 最小重注
    Reinject --> FullSteer: headroom 足夠 -> commit 並以 steer 送出
    MinimalSteer --> Aftermath: 下一工具回合記 compaction.aftermath
    FullSteer --> Aftermath: 下一工具回合記 compaction.aftermath
    Aftermath --> [*]
    CompactFailed --> [*]
```

### 摘要設計與重注防爆細節

- **固定七欄 CTF 摘要（[`buildCtfCompactionPrompt`](../../apps/launcher/src/compaction.ts#L473-L508)）**：要求輸出 `Task, Scope & Constraints`、`Target & Tech Stack`、`Confirmed Facts`、`Refuted Approaches`、`Active Hypotheses`、`Key Files & Artifacts`、`Next Discriminating Experiment`；工具結果進摘要前保留前 40% 與後 60%（上限 4,000 字元）以留住尾端錯誤碼，對話總長度超額時依 `estimateTextTokens`（ASCII 4 字元/token、非 ASCII 1 字元/token）保留前 20% 與後 80%。
- **宿主快照防裁切丟失**：[`formatCompactionHostSnapshot`](../../apps/launcher/src/compaction.ts#L196-L246) 上限 8 KiB，各分區輪流取行；筆記依「最新 `next` → `hypothesis` → `fact` → `refuted` → 其他」排序，且**證據代號一律排在正文之前**，確保行尾裁剪不會先丟掉證據 ref。
- **重注分級讓位（[`fitReinjection`](../../apps/launcher/src/solve.ts#L169-L225)）**：壓縮完成後的合併訊息（上限 `reinjectBudget(W) = clamp(floor(W × 8%), 2 KiB, 24 KiB)`）若超量，依明確優先序讓位：先整份延後待送 Skill 參考（留回 pending）→ 縮長材料清單與標題 → 依序縮減探索、筆記、題面、分支索引行寬、宿主狀態（≤ 2 KiB）、已載入索引、預算提醒，底線永遠保留授權目標與 [`COMPACTION_CONTINUATION_RULE`](../../apps/launcher/src/compaction.ts#L276)。送出前再用 `sessionManager.buildSessionProjection()` 實算實際 token 佔用，避免小視窗剛壓完立刻再次觸發壓縮。
- **壓縮後效觀測（`compaction.aftermath`）**：[`agent.ts`](../../apps/launcher/src/agent.ts#L406-L413) 在壓縮後第一個有工具結果的 `turn_end`，記錄 `observedTokens`、`firstTools`、行動類別（[`classifyCompactionAction`](../../apps/launcher/src/compaction.ts#L357-L361) 依 `submit` → `experiment` → `read` → `state_update` → `other` 優先判）與 `crossedCompactionDuplicates`，用來量化壓縮後是否發生失憶重做。

---

## 6. 候選固定、獨立驗證、可信提交與終態收尾

從觀察到 `solved` 必須走過宿主強制的可信交付鏈，模型無法跳過任何狀態轉換：

```mermaid
flowchart TD
    ART["1. 固定原始證據
ctf_artifact_publish
不可變 bytes + sha256"]
    PKG["2. 打包固定候選
ctf_package_publish
candidate slice + 重現腳本/argv/前提"]
    DEC{"需要獨立驗證？
requireVerification／剩餘次數小於 2
有冷卻／曾 wrong_answer"}
    VTIME{"驗證時間保護
剩餘時間達 verifyReserveSeconds？"}
    VREF["拒單 insufficient_time
不開 verifier 會話"]
    VER["3. 獨立驗證會話 verifier
複製包至隔離準備目錄
reproduce／evidence_audit
宿主核對目錄完整性與輸出 bytes"]
    VCHK{"hostChecks 機械審計
有 blocker 即降級 inconclusive
（只降不升）"}
    FMT{"4. 提交前格式預檢
statement.md 抽到 prefix 樣式？"}
    FREF["拒單 answer_format
不呼叫裁判／不扣次數"]
    SUB["5. 宿主提交裁判
CompletionRequests.request
intent → sent → judge.submit()"]
    CONF["confirmed
accepted && completed → solved
wrong_answer → 進黑名單防重送"]
    UNK["unknown
逾時／中斷／無效回執
持久化鎖定，永不重送"]
    CAND["candidate_only
無綁定裁判時落盤記錄"]

    ART --> PKG --> DEC
    DEC -->|"必須驗證或主動驗證"| VTIME
    VTIME -->|"不足"| VREF
    VTIME -->|"足夠"| VER --> VCHK
    VCHK -->|"allowed"| FMT
    VCHK -->|"rejected／hardBlocking"| PKG
    DEC -->|"oracle_first 全部資格通過"| FMT
    FMT -->|"格式不符"| FREF
    FMT -->|"有裁判且格式檢查通過"| SUB
    SUB -->|"有裁判且有效回執"| CONF
    SUB -->|"送出後異常或回執無效"| UNK
    FMT -->|"格式通過、已驗證且無裁判"| CAND
```

### 驗證與提交的關鍵護欄

- **驗證時間保護（[`RunBudget.verifyReserveSeconds`](../../apps/launcher/src/budget.ts#L146-L149)）**：公式為 `min(max(60, ceil(wall × 5%)), max(1, floor(wall × 25%)))`（30 分鐘保留 90 秒、5 分鐘保留 60 秒、短測試批次封頂 25%），剩餘時間不足時 `ctf_verify_candidate` 直接拒單，避免開了驗證會話卻來不及跑完。
- **獨立驗證機械核驗（[`Candidates`](../../apps/launcher/src/candidate.ts#L26-L128)、[`VerificationResults`](../../apps/launcher/src/verification-results.ts#L53-L119)）**：
  - 驗證者只看到複製到自己私有目錄的固定包，看不到求解者對話、筆記與 `work/`，也沒有目標 HTTP 工具。
  - 驗證 job 執行前後都會重核準備目錄（`checkPrepared`）；`reproduce`/`recompute` 必須引用自己跑出的版本綁定 job，由宿主直接比對輸出與候選 bytes（`exact` / `trimmed` / `line` 或指定 byte 區間）；`evidence_audit` 至少須有一項來自 job 或 HTTP 擷取的宿主硬證據（不能只拿本地檔案副本互證）。
  - 任何 blocker 都會將 `verified` 降級為 `inconclusive`；讀取驗證摘要時還會重查（`#recheck`）候選、身分與依賴未變動。
- **提交前預檢與雙軌准入（[`tools.ts`](../../apps/launcher/src/tools.ts#L686-L699)、[`CompletionRequests`](../../apps/launcher/src/completion-tools.ts#L44-L181)）**：
  - 若 `statement.md` 抽到答案格式，`ctf_completion_request` 會先以 [`answerFormatRefusal()`](../../apps/launcher/src/run-prep.ts#L73-L77) 比對已釘選候選 bytes；不符直接回 `refused: 'answer_format'`，不消耗提交次數、不寫提交紀錄。
  - **Oracle-First 軌道**（不帶 `result`）只在同時滿足五條件時開放：`requireVerification === false`、有裁判、次數明確為無限制或有限且剩餘 `>= 2`、無冷卻/封鎖、本題未曾收到 `wrong_answer`。另須通過一般准入。未達上述條件時需走驗證軌道，驗證不能解除冷卻、封鎖或結果不明等限制。
  - **防重發與原子持久化**：每次提交前先以臨時檔 + `rename` 持久化 `intent` → `sent`；送出前再二次比對候選 bytes 未被改動；若送出後逾時、中斷或回執結構無效，一律落為 `unknown` 並鎖定本題，**絕不重送**。

### Lead 停下判定、雙層終態與收尾

1. **Lead 停下時的判定序（[`solve.ts`](../../apps/launcher/src/solve.ts#L1012-L1039)）**：
   - `outcome` 已為 `solved` 或 `candidate_only` → 立即結束。
   - `runHalted(ctx)`（逾時／超預算／使用者取消／紀錄寫失敗）→ 立即結束。
   - `reply.error` → 記 `model_error` 結束；`outcome === 'unknown'` → 記 `submission_outcome_unknown` 結束。
   - `branches.peekReports()` 非空 → 送出分支回報並重置 `streak = 0`（不計入 `maxContinuations`）。
   - 未停滯且 `streak < maxContinuations`（預設 `2`）→ 送 `CONTINUE` 催續行。
   - 不可再催但仍有活躍分支（`branches.active > 0`）→ `await branches.nextSettle(ctx.signal)` 等分支完成後再判。
   - 以上皆無 → 以 `agent_stopped` 或 `continuations_exhausted` 結束。
2. **兩層封閉終態**：
   - **單題結果 `Outcome`**（[`outcomeOf`](../../apps/launcher/src/solve.ts#L720-L725)）：`solved`（裁判接受且完成）、`unknown`（存在 `intent`/`sent`/`unknown` 未明提交）、`candidate_only`（無裁判已記錄候選）、`unsolved`。
   - **Run 狀態 `RunStatus`**（[`launch.ts`](../../apps/launcher/src/launch.ts#L40-L43)）：`completed`（僅表示流程與清理正常結束，不等於全部解出）、`deadline_exceeded`、`budget_exceeded`、`cancelled`、`failed`（含模型錯誤、清理失敗或 trace 寫入失敗）。
3. **收尾與輸出落盤（[`run.ts`](../../apps/launcher/src/run.ts)、[`batch.ts`](../../apps/launcher/src/batch.ts)）**：
   - 單題結束時先取消並等待該題分支收尾（`branches.shutdown()`）與 `jobs.cancelAll(session)`，寫入 `challenge.end`，接著立即回收本題 job、工具容器（`containers.removeAll()`）、callback listener 與模型 transport，選擇性寫入經驗（批次強制 `isolated`），寫出 `evidence/*.json`、`run.end` 並關閉 trace，最後將最終狀態檔原子發布至 `state/run.json`（發布失敗不得回報 `completed/code:0`）。CLI 正常返回時只向 stdout 輸出結果 JSON；啟動配置拒絕退出碼為 2，其餘失敗為 1。批次模式下各子 run 落在 `<runsRoot>/batches/<batchId>/runs/<runId>/`，全部收尾後寫出索引 `batch.json`。
   - 執行期間 [`progress.ts`](../../apps/launcher/src/progress.ts) 每 5 分鐘 best-effort 向 stderr 輸出一行去敏 `[progress]`（只含計數、id 與列舉狀態），不干擾 stdout 的最終 JSON。

---

## 7. 大砍 `baf9af81` 以後的實際工程努力（`baf9af81` → `3d795b85`）

理解這套系統最有效的方式，是對照「**先大砍回最小骨架，再按真實執行缺口逐項補回必要能力**」的演進脈絡。

### 基點：`baf9af81` 砍掉了什麼，守住了什麼？

- **`baf9af81`（2026-12-28）**：394 檔改動，**+5,270 / -92,423 行**。一次移除舊有的控制服務（`control-service.ts`）、RPC worker、workbook、progress ledger 與十角色協作層，改為單行程直連 Pi SDK、兩核心角色（`solver` + `verifier`）與單一 `trace.jsonl`/`blobs.jsonl`；同時保留授權範圍、工具隔離、去敏、硬預算、可信提交與使用者取消。
- **`ff9d78ec`（2026-12-29）**：退役外圍 DevLoop 並歸檔歷史規格與證據，工作樹只留現行單行程 launcher 與現行設計文件。

### `baf9af81` → `3d795b85` 的六條實際演進主軸

在這之後的 3 天內，產品核心碼（`apps/launcher/src/` 與 `product/`）共新增 5,140 行、刪除 352 行，**淨增 4,788 行**。以下按六個主題整理。

```mermaid
flowchart LR
    B["baf9af81
最小化骨架
單行程／兩角色／一條 trace"]
    E1["2. 知識庫與指紋路由
93585d77 → 306b25e1
→ 01bced96 → 3d795b85"]
    E2["1. 壓縮生命週期與重注
306b25e1 → 5efc3f15
→ ef3cd2fb → acb9acd7 → 23614715"]
    E3["3. 探索審計與果斷回退
306b25e1 → 216fb6c5
→ fe849b35 Revert"]
    E4["4. Probes 並發與提交守門
f256b73d → 217ad1da
→ 96dc1deb → 23614715"]
    E5["5. 分支並發與請求節流
01bced96
自動/手動分支 + Semaphore"]
    E6["6. 長程可觀測與工具映像
f2f26657／063714d2／3d795b85"]

    B --> E1
    B --> E2
    B --> E3
    B --> E4
    E2 --> E5
    E4 --> E5
    B --> E6
```

| 演進主軸 | 關鍵 Commits | 解決的真實工程問題 |
| --- | --- | --- |
| **1. 壓縮品質與生命週期防呆** | `306b25e1`、`5efc3f15`、`ef3cd2fb`、`acb9acd7`、`23614715` | 剛砍完時完全依賴 Pi 預設摘要，長對話容易丟失否定路線、ref 與下一步。先補上七欄 CTF 自訂摘要與 `compaction.ts`；接著實作生命週期狀態機（`cycle`、`summaryRequests`、`summaryUsage`、`compaction.aftermath`）；再補 `length` 單次減半軟目標重試、依實際 UTF-8 bytes 讓位的 `fitReinjection`，以及送出前以 `projection` 實算 headroom 的最小重注，並把證據代號移至行首防裁斷。 |
| **2. 知識庫補齊與指紋自動路由** | `93585d77`、`306b25e1`、`01bced96`、`3d795b85` | 模型未必主動讀對 Skill 參考檔，而把全部 Skill 塞進 system prompt 又浪費上下文。因此擴充 Web 原語與通用參考（8 個 Skill、42 份文件），建立 `skill-routing.ts` 24 條白名單指紋規則（每回合 1 份、每題 3 份、放不下保留 pending），並在 `3d795b85` 補齊離線反序列化工具映像與覆蓋率矩陣。 |
| **3. 探索審計與拒絕過度設計** | `306b25e1`、`216fb6c5`、`fe849b35` | 加入 `ExplorationLedger`（每題 8 次計畫上限）與 `ActionTracker`（參數正規化＋完整雜湊去重，支援跨壓縮重複提醒）。曾在 `216fb6c5` 嘗試引入 `context-index.ts` 等排程重構，但在檢視後於 `fe849b35` 整筆回退，刻意保持「只留必要宿主狀態、不重建已讀索引」的簡潔邊界。 |
| **4. 單工具內並行（Probes）與提交守門** | `f256b73d`、`217ad1da`、`96dc1deb`、`23614715` | 模型常一次只跑一個短命令而浪費模型往返，也曾把錯格式字串或超時驗證送進昂貴流程。先試驗 batched job variants，修正 provider 要求 schema 頂層須為 object 的相容問題（`217ad1da`），最終收斂為統一的 `ctf_job_run` `probes` 合約（1–16 個具名實驗、host 固定 4 路並行、獨立逾時與行程群組回收）；同步落地答案格式預檢、`verifyReserveSeconds` 驗證時間保護、中點收斂提醒與未輪詢 callback 提醒。 |
| **5. 輕量背景分支與全域請求排隊** | `01bced96` | 單一主線探索在多假設場景下容易卡在單一方向，但又不能走回舊版十角色控管。因此導入最小化的第三角色 `branch`（只限時間、共用 `RunBudget`、獨立 `work/`、預設唯讀 HTTP），支援 host 開場自動派發 5 大通用角度與 lead 手動補派、非同步回報佇列與有界裁剪，並加上 `RequestSemaphore` 控管跨會話的模型請求併發。 |
| **6. 長程觀測與進度回饋** | `f2f26657`、`063714d2` | 長時間 run 在無終端輸出時難以判斷是否卡死，因此在 `progress.ts` 加入每 5 分鐘一次的去敏 stderr `[progress]` 行，並修補 Pi 任務進度通知刷新腳本（`scripts/pi-task-progress.ts`）。 |

---

## 8. 現行架構的刻意取捨與已知邊界

為了維持單行程與可審計性，目前實作仍保留以下明確邊界（詳見 [`docs/development/run-lifecycle.md`](../development/run-lifecycle.md)）：

- **容器隔離前提**：分支的私有 `work/` 與 `readonly` HTTP 隔離只在 `--tool-image` 容器模式下成立；`--allow-host-jobs` 在宿主直接執行，無網路與檔案系統隔離。
- **Token 軟上限與下界用量**：多分支並行時，在途請求各自預留輸出額度，token 上限小時可能提早觸發 `budget_exceeded`；供應商未回報用量時 `observableTokens` 僅為下界。
- **題內共享池與同行程物理邊界**：單題內的 `RequestSemaphore` 與每題 8 個 job / 8 個 HTTP 名額由該題的 lead、分支與 verifier 共用（分支占滿 6 個 job 時，lead 在途 job 會擠壓 verifier 名額）；跨題執行已改為各自獨立 Run 與靜態分配，但同行程共享 Node 事件迴圈，且跨波同 slot 的前序資源若未確認釋放會保守阻止後題啟動（詳見 [`independent-challenge-runs.md`](../superpowers/designs/launcher/independent-challenge-runs.md)）。
- **估計與真實模型差異**：`turn_end` 與壓縮重注的 headroom 檢查依賴本地 token 估算，與供應商實際計費可能有偏差；自訂摘要只驗 `stop` 與非空文字，不強制解析七個 Markdown 標題。

---

## 相關導覽

- 執行事件欄位與紀錄規格：[`docs/development/run-lifecycle.md`](../development/run-lifecycle.md)
- 並發模型與重疊區間量測：[`docs/learning/agent-concurrency.md`](agent-concurrency.md)
- 上下文壓縮與記憶設計原理：[`docs/learning/context-compaction.md`](context-compaction.md)、[`docs/learning/agent-memory.md`](agent-memory.md)
