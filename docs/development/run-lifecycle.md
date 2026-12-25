# 產品運行與控制流導覽

給想看懂「一次 run 到底怎麼跑起來」的開發者。這份文件只描述目前工作區的實作，不是給解題模型的指令，也不會被複製進 `product/`。

## 1. 先建立心智模型

這個倉庫把責任分成兩類：

| 層 | 位置 | 是什麼 | 什麼時候被使用 |
| --- | --- | --- | --- |
| 產品運行資產 | `product/` | `AGENTS.md`、`opencode.json`、角色定義、Skills／References | 每次 run 開始時由 launcher **複製成隔離副本**，交給 OpenCode 與模型 |
| 宿主應用程式 | `apps/launcher/` | run 準備、`ControlService`、受管工具、工作簿、進度帳本、依賴預取 | 啟動 run、整個解題期間、收尾 |
| OpenCode 插件 | `apps/opencode-plugin/` | 註冊 `ctf_*` 工具、掛 hooks、把請求轉給宿主 | OpenCode 啟動並載入插件後，整個 run 期間 |
| 共用模組 | `packages/` | opencode-bridge（OpenCode 設定、伺服器與 client）、policy（子行程環境變數過濾） | launcher、測試共用 |
| 設定載入 | `apps/cli/` | release profile／本地環境載入 | launcher 啟動時解析設定；沒有獨立指令 |

關鍵分界：**模型呼叫、主／子會話、工具循環、原生 subagent／skill 都由 OpenCode 執行**。`apps/launcher` 只做宿主控制：身份、路徑、hash、預算、scope、工具准入、產物固定、獨立驗證、可信提交與證據保存。`ControlService` 不自己跑模型，也不接受模型自述當作成功。

## 2. 目錄與主要檔案

```text
apps/
  launcher/
    launch.ts              run 生命週期入口（launch()／runLaunch() 串接各階段、CLI 直接執行、對外 re-export）
    launch/                launch.ts 的下層，不得反向匯入
      cli.ts               LaunchOptions、預設 profile 與命令列解析
      config.ts            啟動用的純設定判斷與產品／runtime 設定合併
      files.ts             雜湊、路徑包含判斷、git 查詢與產品資產列舉
      tool-image.ts        工具映像查驗與工具環境摘要
      root-turn.ts         根會話固定訊息、續跑判定與停止原因對照
      prepare.ts           引擎啟動前的準備（執行資料位置、護欄、材料、資產、prefetch、有效設定）
      run-state.ts         主迴圈與收尾共用的可變狀態與記錄函式
      run-loop.ts          啟動訊息、主迴圈、停止路徑與 run.end 記錄
      finalize.ts          清理、匯出、學習與 evidence 寫入
    run-prep.ts            run 前題目與材料固定、可達性檢查
    control-service.ts     宿主控制平面的門面：公開方法、唯一的 serial() 佇列、handle() 分派、准入順序與組裝
    control/               control-service 的下層；不得反向匯入，分層由 repo-boundaries 檢查（見第 5 節「狀態歸屬」）
      dispatch-state.ts    狀態機：會話綁定、宣告、派單與 execution
      solver-lifecycle.ts  狀態機：closure、檢查點、停滯與回合計數
      resource-ledger.ts   狀態機：工具資源、job 與 HTTP 額度、產物來源
      evidence-facts.ts / control-facts.ts   唯讀判斷：證據出處與可見性／停止、提醒與題目階段
      process-recorder.ts  過程記錄、工作簿寫入登記、學習輸入
      child-flows.ts       子會話的非同步流程：綁定、停止、隔離、喚醒、收取結果
      session-roots.ts / http-access.ts / candidate-readiness.ts   會話目錄、HTTP adapter、候選版本就緒檢查
      collaborators.ts / host-bridge.ts      協作者的建立／把各模組接到窄介面
      host.ts              各消費檔的窄介面（只含型別）
      context/             各角色的 context 組裝與投影專屬狀態；入口是 projector.ts
      tools/               Solver 工具的執行段與 recovery-critic 唯讀檢視（序列區外的 I/O）；受管工具的 handler（經驗庫／recon、progress、指派、驗證與完成請求）
    dep-prefetch/          dep-prefetch.ts 的下層：網路、下載、壓縮檔、POM／Maven 與 runtime 預取
    callback/              callback-tools.ts 的下層：本機與遠端回連後端、請求處理、遮蔽與型別
    reliability/           model-reliability.ts 的下層：呼叫紀錄型別、usage、事件解析、錯誤分類與 context 壓力
    experience/            experience-store.ts 的下層：recon 讀取、列轉換、工作簿條目與 episode schema
    progress/              progress-ledger.ts 的下層：audit 投影、markdown 渲染、去敏、復核與停滯訊號
    control-rpc.ts         插件 ↔ 宿主的 loopback RPC
    workspace-tools.ts     受管 workspace 沙盒工具
    http-tools.ts / http-ledger.ts / target-reachability.ts
    job-tools.ts           受管 job 與容器執行
    callback-tools.ts      被動回連通道
    artifact-tools.ts      不可變 artifact 快照
    candidate-package-tools.ts / verification-results.ts / completion-tools.ts
    progress-ledger.ts / workbook.ts / experience-store.ts / episode-learning.ts
    method-index.ts / offline-knowledge-guidance.ts / web-knowledge-guidance.ts
    ...
  opencode-plugin/
    src/index.ts           插件模組入口（setup、註冊工具與 hooks）與對外 re-export
    src/controller.ts      controller 閉包：trusted call、context 投影、admission 與事件處理
    src/schemas.ts         受管工具的 Effect Schema 與工具清單
    src/descriptions.ts    受管工具的模型可見描述
    src/display.ts         宿主結果事實行的排版
    src/facts.ts           無狀態的型別守衛、數值與錯誤判讀、雜湊
    src/types.ts           插件選項與引擎事件／工具的結構型別
    src/entry.ts           插件預設 export（指向 index.ts）
  cli/
    src/composition/       release profile 與 local env
product/
  AGENTS.md                產品執行期共用規則
  opencode/opencode.json   角色、權限與 OpenCode 設定
  opencode/agents/*.md     各角色提示詞
  skills/<name>/SKILL.md   解題技能（僅產品運行使用）
```

## 3. 一次 run 的啟動順序

入口是 `apps/launcher/src/launch.ts` 的 `launch()`（開發時通常以 `npx tsx apps/launcher/src/launch.ts ...` 啟動）。run 中止後沒有續跑指令。

```mermaid
sequenceDiagram
    participant User as 操作者／CLI
    participant L as launch() / runLaunch()
    participant RPC as control-rpc（loopback）
    participant FS as run 目錄（state/evidence/workspace）
    participant OC as OpenCode 子進程
    participant P as opencode-plugin
    participant C as ControlService

    User->>L: launch(options)
    L->>RPC: startControlRpc（先開 RPC，handler 尚未接上時全部拒絕）
    L->>FS: loadReleaseProfile + 路徑守衛 + prepareRun()
    Note over FS: 固定 materials、掃描 secret、可達性檢查<br/>拒絕時寫 evidence/run-prep-rejection.json
    L->>FS: 複製 product 白名單資產到 opencode/config/opencode
    L->>L: 合併 runtime agent options、預取依賴、組 v2 config
    L->>OC: startManagedOpenCode(config, expectedPluginPaths)
    OC->>P: 載入插件（options 含 controlUrl / controlToken / tools）
    L->>C: new ControlService(...) 並 attach RPC handler
    L->>OC: session.create（coordinator 根會話）
    L->>C: bindRoot(rootId)
    L->>OC: session.promptAsync(START_MESSAGE)
    OC->>P: hooks / events
    P->>RPC: POST /control {sessionID, operation, input}
    RPC->>C: handle(sessionID, operation, input, signal)
    C-->>P: allow / deny / result
    L->>OC: 主迴圈輪詢 session.status / messages
    L->>C: checkBudget / reliability / hostRoundEnd
    L->>C: stopAll(reason)
    L->>FS: 匯出 evidence/* 與 state/run.json、progress.jsonl
    L->>OC: engine.close()
```

### 階段 1：建立 run 目錄與路徑守衛

`runLaunch()` 呼叫 `prepareLaunch()`（`launch/prepare.ts`，涵蓋階段 1–3 與階段 4 的設定組裝）：先解析 repo、product 與 git 根目錄，並要求 run data root（預設 `~/.ctf-agent/runs`）不能位於 repo／product／git work tree 內；OpenCode 工作目錄必須不存在或為空。`state/`、`evidence/`、`workspace/`、`opencode/` 建立後才繼續。

Run 目錄大致長這樣：

```text
<runDir>/
  opencode/         OpenCode 工作目錄；config/opencode 內是 product 資產固定副本
  workspace/<challenge>/
    materials/      唯讀，由 run-prep 固定
    work/           模型私有工作區
    published/      唯讀、不可變 artifact 快照
  state/
    run.json         run 最終狀態、預算、用量、模型、timeline、路徑
    jobs/            受管 job 的輸出與狀態
    completion/      提交／verification 結果的持久狀態
  evidence/
    control-audit.json、admissions.json、model-calls.json、sessions.json、bindings.json
    tool-resources.json、http-ledger.json、callbacks.json、publications.json
    completion-results.json、verification-results.json、assets.json
    inventory.json、tool-image.json、dep-prefetch.json、crate-prefetch.json
    messages-<sessionId>.json、episode-inputs.json、learning.json、run-prep-rejection.json
  progress.jsonl    對外可讀的進度事件（由 ProgressLedger 投影）
  learning/         經驗整理階段的輸出
```

### 階段 2：題目材料與部署守衛

`prepareRun()` 讀 challenge 清單、固定每個題目的 `materials/`（先全部驗證再寫入，失敗不在 workspace 留下半成品），檢查 secret 不進材料，並對 `target` 做 TCP 可達性探測。任何 `Blocked` 都會被記錄到 `evidence/run-prep-rejection.json`（reason 會去敏）然後中止。

同階段也檢查部署與隔離條件：`remote-competition` 必須有 tool image、沒有 `--tool-image` 時必須顯式 `--allow-host-jobs`、部分 callback/pace 功能要求明確的 local-docker 模式等。

### 階段 3：白名單複製 product 資產

`collectLayer()` 只接受 `product/` 下的 `AGENTS.md`、`agents/*.md`、`skills/<name>/...`（含 frontmatter 檢查）。`product/opencode/opencode.json` 由宿主檢查：禁止 `provider`、`model`、`plugin`、`skills` 等由宿主掌握的欄位，禁止 `ask` 權限，並且 `static-analyst` 預設停用（只有 profile 明確 opt-in 才啟用）。

複製品寫入 `<runDir>/opencode/config/opencode`，同時記錄每個檔案的 sha256 與 product 版本（`assets.json`）。模型看到的是這份固定副本，不是 repo 內可變的路徑。

### 階段 4：合併設定、啟動引擎與綁定根會話

- `mergeAgentOptions()` 只允許 runtime profile 覆寫產品已定義角色的 `model` 與 `request.body`，其他欄位拒絕。
- 若指定 tool image，先檢查影像與工具清單；再預取 crates／依賴（失敗只略過掛載，不影響 run 啟動）。
- 宿主組出 v2 server config：插件是 `apps/opencode-plugin`，options 帶本次 RPC 的 `controlUrl`、`controlToken`、`MANAGED_TOOLS` 清單與（容器模式下的）工具摘要；skills 根目錄是複製出的 `config/opencode/skills`，所有 Skill 預設 deny、只允許 product 列出的 CTF Skill。
- `runLaunch()` 呼叫 `startManagedOpenCode()` 啟動子進程。啟動窗口內的 abort 會直接停止引擎；啟動完成後取消改走主迴圈的 graceful stop。
- `ControlService` 在此建立，注入 profile 的預算、deadline、challenges、secrets、context 設定與 audit callback；`attach(control)` 之後 RPC handler 才開始接單。
- 主迴圈函式 `runLoop()`（`launch/run-loop.ts`）建立或找出 coordinator 根會話，`client.track(rootId)`（讓 `session.status` 也檢查 inbox），呼叫 `control.bindRoot(rootId)` 綁定身分，最後送出固定 `START_MESSAGE`。**根會話在送出第一則訊息前就已綁定**，避免第一個 model.call 沒有身分。

### 階段 5：主迴圈

主迴圈（`launch/run-loop.ts`）不是解題器，只是宿主監督器，預設每 500ms 巡一次：

1. `control.checkBudget(signal)`：透過 SDK 讀取各 bound session 的訊息，累計 observable tokens；超過上限就 `stopAll('budget')`。
2. 若已有 challenge 標記 solved 且 eager learning 尚未失敗，先抓 `learningInputs(true)`（失敗只記錄 `learning_input_error`，不中斷 run）。
3. 讀 `client.session.status()`，再看 `control.checkModelReliabilityDetailed()`；子會話可靠性失敗可被隔離並喚醒父會話，根會話或超額失敗則停止 run。
4. 根會話 idle 時拉 messages，交給 `classifyRootResult()` 判斷完成度；處理 `finish=length` 或空正文的 continuation（受 profile 開關與次數限制）。
5. `idleSeen >= 2`（連續兩次相同 idle 且無 outstanding work）只代表**本回合結束**。重查預算與停止原因後，由 `control.hostRoundEnd()` 依宿主事實決定開下一回合（送出 `[CTF host round N]`）或結束 run；決策表在 [run-lifecycle.ts](../../apps/launcher/src/run-lifecycle.ts)，設計見 [V21](../superpowers/specs/2026-12-22-design-v21-host-owned-run-lifecycle.md)。
6. 外部取消或 deadline 會 abort 主迴圈中被阻塞的 SDK 呼叫，走 `stopFor()` 的 graceful stop（到期由計時器自己記下，不只靠牆鐘比對）；其他錯誤走 `stopAll('error')` 並記錄 `error` timeline。

### 階段 6：收尾與證據

引擎啟動後的例外也會釋放引擎、經驗庫、callback 與工具容器。

無論停止原因為何，收尾（`launch/finalize.ts` 的 `finalizeRun()`）都盡量在 SDK 關閉前完成：

- `runLoop()` 末尾記錄 `run.end` 並匯出 `task-executions.json`；接著關閉 callbacks、釋放 tool containers。
- 遞迴枚舉 session（`descendants`，最多 `CLEANUP_SDK_TIMEOUT_MS` 逾時），逐一讀取 session info 與 messages，計算 usage 並寫 `messages-<id>.json`。
- 取得 `learningInputs()`（固定去敏輸入），記錄 knowledge funnel，關閉 engine 與 RPC。
- 呼叫 `learnEpisodes()` 做經驗整理，寫 `learning.json`。
- `progress.finalize()` 寫終態摘要，接著寫入 `sessions.json`、`bindings.json`、`admissions.json`、`model-calls.json`、`control-audit.json`、`tool-resources.json`、`http-ledger.json`、`callbacks.json`、`publications.json`、`completion-results.json`、`verification-results.json`、`assets.json` 與 `state/run.json`。
- 回傳 `code`（只有 `status === 'completed'` 為 0）。

## 4. 插件與宿主的請求路徑

`apps/opencode-plugin/src/index.ts` 的 `setup(ctx)` 建立 `controller.ts` 的 controller 並做三件事：

1. 用 Effect Schema 註冊受管工具（`ctf_*`），每個工具的 input schema 都在插件與宿主兩層檢查；`strictStruct` 保留未知鍵後明確拒絕。
2. 掛上工具與會話 hooks：`execute.before`、`execute.after`、`prompt`、`context`、`compaction`、`retry`、`title`、`generate`。
3. 訂閱 engine events，把 session／step／tool／retry 等事件轉成 `process.event`、`task.event` 或 `model.event` 送往宿主。

插件的 `control()` 只向 `127.0.0.1` 的 loopback URL 發 `POST /control`，帶本次 run 的 bearer token；請求逾時、格式錯誤、非 2xx 或連線失敗都直接變成拒絕（fail-closed）。`control-rpc.ts` 另外檢查 token（constant-time 比較）、路徑、body 大小與 sessionID 格式，必要時對長 RPC 發 heartbeat 換行。

### 工具呼叫的一次性握手

因為模型層可能重試或重放，宿主用「一次性 trusted call」防止重複執行：

1. `onToolBefore` 先在插件端驗 schema，呼叫宿主 `tool.before`；通過後把 `{sessionID, messageID, callID, argsDigest, timeoutMs}` 放進 `pendingCalls`。
2. 真正的 `execute()` 在**第一個 await 之前**同步刪掉這筆 mark，重新驗 tool／session／argsDigest；缺失、重複或不一致都拒絕。之後才呼叫宿主 `tool.execute`。
3. `tool.after` 把結果 metadata／output 回報宿主，並把宿主給的 `syncDisplay`（同步派單結果事實）與 context block 附加到工具結果。

### 會話 hooks 的處理

- `prompt` → 宿主 `chat.message`：確認／附加背景子會話完成通知（`completionDisplays`），並附加最新 investigation context。
- `context` → 這是模型送出請求前最關鍵的一步：
  1. 讀 canonical context，找出最後一則 user/synthetic 訊息作為 trigger；
  2. 背景完成通知必須與 canonical `synthetic` 記錄一對一相同，形狀像通知的一般使用者文字永遠不會被接受；
  3. retry 若身份與參數一致，沿用前一次 admission 的 `maxOutputTokens`，不重複申請預算；
  4. 否則呼叫宿主 `model.call` 取得 `{admitNo, maxOutputTokens}`，插件再把 `ev.options.maxTokens` 收斂到宿主上限。
- `compaction` → 引擎在工具循環中自動壓縮時觸發：與 `context` 共用通知與錨定處理，附上 host 投影與保留準則，再以 `requestKind: compaction` 申請准入。壓縮後，`context` 會在 checkpoint 訊息後附上最近一次派單原文與完整投影，同一次壓縮逐字重用。設計見 [V20](../superpowers/specs/2026-12-22-design-v20-context-compaction.md)。
- `tool.execute` 前後的 `tool.before` / `tool.after`、`task.event` 與 `process.event` 讓宿主知道工具生命週期、同步／背景派單與子會話狀態。

## 5. ControlService.handle：所有 hook 的單一入口

`ControlService` 建在 launcher 進程內，是整個 run 的權威控制面。

### 狀態歸屬

每個可變欄位只有一個擁有者，其他模組只拿唯讀檢視或具名方法：

| 想查的狀態 | 擁有者 |
| --- | --- |
| 綁定、待綁定派單、execution、子會話停止與結果交付 | `DispatchState` |
| closure、檢查點、停滯、context 壓力、回合計數 | `SolverLifecycle` |
| 工具資源、job 次數、HTTP 額度、輸出與產物來源 | `ResourceLedger` |
| 過程記錄失敗、handoff 匯出、學習輸入快取 | `ProcessRecorder` |
| 佇列、`stopReason`、`admitted`、根會話 id | `ControlService` |

三個狀態機全部同步，沒有自己的佇列；是否在 `serial()` 內由呼叫點決定。`settleResource()`、`stopAll()` 的標記與模型事件刻意在佇列外的單一同步區段執行，改排進佇列會改變 audit 次序。設計見 [V23](../superpowers/specs/2026-12-23-design-v23-control-service-state-ownership.md)。

### 處理順序

`handle()` 的順序大致是：

1. 驗 `sessionID` 與 operation 白名單：`chat.message`、`model.call`、`model.event`、`tool.before`、`tool.execute`、`tool.after`、`task.event`、`process.event`、`context.prepare`。
2. **觀察類事件先處理**：`model.event` 只做記錄並立刻返回（不綁定、不拒絕 unknown session）；`process.event` 同理在佇列外處理；`task.event` 走 `serial()`。
3. `chat.message` 先查同 messageID 的 replay cache，避免重複通知重做狀態轉移；再嘗試 consume 背景完成通知。
4. 除了 `tool.after` 之外，先用 `bindings` 找 session；未知 session 走 `bindFromSdk()` 從 OpenCode SDK 事實建立綁定（見下節）。角色若已被 product 停用就直接拒絕。
5. `tool.before` 遇 coordinator 的 `ctf_task_stop` 時，會先確保對應子會話已綁定；`model.call` 前先 `refreshObserved()` 更新已用量；native `read` 在進佇列前先檢查路徑界線並記錄 knowledge signal。
6. 進入 `serial()` 佇列（`tail` 串接的 Promise，確保狀態轉移序列化）完成同步檢查與狀態變化；若工作包含外部等待（SDK、檔案、網路、容器），回傳 `{ execute: () => Promise }`，在佇列**外**才實際等待與執行。
7. 成功或失敗都會寫入 `audit`（`control-audit.json` 的來源），因此 host 的拒絕、准入與工具結算都可追溯。

`serial()` 只保護記憶體狀態轉移，**不要把 SDK 呼叫或資源等待包進去**；否則一個慢 job／HTTP 會堵住整個 run 的 admission 與綁定。

### 會話綁定：根會話與子會話

- 根會話：launcher 呼叫 `bindRoot(rootId)`，直接建立 `role: coordinator, via: root` 的 binding。
- 子會話：`ChildFlows.bindFromSdk()` 先向 SDK 查 `session.get()` 取得 `parentID`、`agent`、`title`，再和宿主記錄的 dispatch 配對：
  - coordinator 的 `tool.before` 看到 `subagent`（或過渡 `task`）時，`nativeDispatch()` 先建立一筆 `Execution`（帶 host 產生的 execution ref），並在 `pending` 留下待綁定的角色與 callID；
  - 子會話第一次 hook 進來時，`bindFromSdk()` 要求 parent 已綁定、role 是有效且未停用的角色、hook agent 與 SDK agent 一致，且 `pending` 中的 callID／childID 對得上；
  - 若要回傳子會話 ID，還要求 SDK 的 parent／agent／title（含 `[ctf:<ref>]`）與該次工具呼叫吻合，避免只憑 parent+role 綁到錯誤的晚到會話。
- 綁定成功會記錄 `bind` audit；`bindings.json` 在收尾時落盤。模型不能自行宣稱角色或 challenge，這些都由 binding 決定。

### 模型准入與預算

`model.call` 進入 `admit()`：

- 先確認 run 未停止、binding 仍 active 且未過期；
- 檢查 provider/model 是否在本次 run 的有效白名單；
- 檢查全域 `maxModelCalls` 與已觀察 `maxObservableTokens`（至少留 1 個輸出 token 的空間）；
- 依角色套用額外限制：verifier 必須有對應 execution、recon 的模型呼叫配額／closure、domain-solver 的 closure 與 timed triggers、static-analyst 的呼叫上限等。壓縮請求（`requestKind: compaction`）仍受全域預算、唯一 execution 與時間限制約束，但不計入回合呼叫數、static-analyst 次數與收束寬限次數；
- domain-solver 只要配置任一收束觸發鍵，准入時就依 `time_reserve` → `turn_wall_clock` → `turn_model_calls` → `context_pressure` 判定，首次觸發的呼叫照常准入（[V27](../superpowers/specs/2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3）；
- 通過後遞增 `admitted`，回傳 `{admitNo, maxOutputTokens, role}`；`roleMaxOutputTokens` 只會收緊、不會放寬上限，且不套用於壓縮呼叫；
- 設了 `contextClosureMinOutputTokens` 時，domain-solver 的 primary 請求若引擎輸出額度不大於此值，會進入 `context_pressure` 收束；這類會話在成功壓縮前不能以原 `task_id` 續接。
- 插件把回傳的 `maxOutputTokens` 寫入 `ev.options.maxTokens`，宿主同時在 `model.calls` 記錄 admission facts；模型實際消耗以 SDK 回報的 messages 為準，不可得時記 unavailable，不以 0 或估算代替。

### 受管工具

`tool.before` 先做 cheap precheck：角色能否用這個工具、參數形狀、目前 job／HTTP 限額等，但不消耗資源。`tool.execute` 才在 `serial()` 裡真正登記：

- `executeManaged()` 路由 experience/recon、progress、task.stop、challenge.assign/unassign、verification.read、completion.request 與 intake 工具；task.stop 與 intake 留在 facade，其餘 handler 在 [`control/tools/`](../../apps/launcher/src/control/tools/) 的 `experience.ts`（含 `recon-export.ts`）、`progress.ts`、`assignment.ts`、`completion.ts`；
- `prepareSolver()` 處理 workspace、http、callback、job、artifact、package、verification.report 等工具：先在佇列內向 `ResourceLedger` 登記不可重複的 call、計算 deadline／限額／audit，再回傳 `{ execute }` 讓真正的 I/O 在佇列外跑（執行段是 [`control/tools/solver-tools.ts`](../../apps/launcher/src/control/tools/solver-tools.ts) 的 `runSolverTool()`）；
- 工具結束由 `ResourceLedger.settleResource()` 記錄 `tool.settled`、捕獲輸出、必要時對 solver 停滯 streak 計數；
- 背景 job／被動 callback 是唯一可能跨 hook 存活的資源，收尾與 `stopAll()` 會另行取消或清理。

## 6. 停止、完成與可信結果

- `stopAll(reason)` 先標記 `stopReason`、把 running／starting 的 execution 標為 cancelled、清 pending／declarations、把 active binding 標成 stopped、記錄 `stop_marked`，再取消 resources 並逐一 abort 所有 session。之後任何 hook 都拒絕。
- 模型不能結束 run：`stop_and_report`、`stop_reason_code` 與 stop readiness 只是紀錄。每個 run 恰好寫一筆 `run.end`，其 `endReason` 由宿主計算，也寫入 `state/run.json`。`status=completed` 不代表解出，解出只看可信回執。
- `checkBudget()` 只讀 SDK messages 觀測用量；`model-reliability.ts` 另外追蹤請求／串流逾時、provider retry、子會話失敗容忍度與隔離。子會話可被停止而 run 繼續，根會話失敗或超額失敗才停止整個 run。
- 工作簿（`workbook.ts`、`experience-store.ts`）保留模型提出的 facts／hypotheses／refuted／questions／candidate，由宿主投影、去敏並標記證據出處；`progress.note` 是流程檢查點，不是成功的依據。
- 宿主另外提供三組方向與節奏的計數，協助模型判斷是否該換方向。它們只看呼叫與工作簿紀錄，不代表有效實驗，本身也不觸發停止或收尾：

  | 位置 | 來源與統計範圍 |
  | --- | --- |
  | `state.cadence` 與交回時的 `decisionFacts` | [`solver-lifecycle.ts`](../../apps/launcher/src/control/solver-lifecycle.ts)、[`control-facts.ts`](../../apps/launcher/src/control/control-facts.ts)；單一 `domain-solver` execution 內，自上次寫入 hypothesis 以來的實驗數，以及是否寫過 |
  | `host_facts.challenges[].direction` | `control-facts.ts`；每題目前工作簿中 open 的 hypotheses 與 questions 數、缺少 `test` 或 `prediction` 的數量，以及標有 `missing_primitives` 的數量。超出容量時整題略去並計入 `omitted.direction` |
  | `stagnation[]`（`progress.read` 與 `progress.md`） | [`stagnation.ts`](../../apps/launcher/src/progress/stagnation.ts)；整題、跨 execution 的事件統計，例如 `jobsSinceLastHttpCall`、`callsSinceLastHypothesis` 與 `hypothesisWritten`，可由歷史事件重算 |

  欄位定義見 [V25](../superpowers/specs/2026-12-24-design-v25-direction-revisions-and-progress-cadence.md)、[V26](../superpowers/specs/2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md) 與 [V32 §1](../superpowers/specs/2026-12-25-design-v32-direction-primitives-and-stagnation-signal.md)。
- `completion.request` 只接受 coordinator 對明確 challenge/version 的請求；宿主重新核對固定候選位元組、Verifier 結果與平台／oracle 回執。只有權威 `accepted` 才能把整題記為 `solved`；未知結果要暫停，不可盲目重送。
- 收尾寫出的 `state/run.json`、`evidence/*` 與 `progress.jsonl` 是除錯與驗收的主要入口；看 run 時先讀 `run.json` 的 `status`、`stopReason`、`timeline`、`rootResult`，再依 `control-audit.json`／`admissions.json`／`model-calls.json` 追單次事件。

### 離線排查與狀態機復現工具

兩者都不連網、不呼叫模型。

- 事件查詢 [`scripts/run-query.ts`](../../scripts/run-query.ts)：只讀 `state/run.json`、`progress.jsonl`、`evidence/control-audit.json`，輸出前再去敏一次。

  ```sh
  npx --no-install tsx scripts/run-query.ts summary <runDir>
  npx --no-install tsx scripts/run-query.ts events <runDir> --op solver.checkpoint,solver.closure --format jsonl
  npx --no-install tsx scripts/run-query.ts find <runDir> --text checkpoint --ignore-case
  ```

  `events` 另可依 `--kind`、`--role`、`--challenge`、`--status`、`--session`、`--since`／`--until`（毫秒或帶時區的 ISO 時間）篩選，並有 `--limit`、`--tail`、`--follow`；`--follow` 只讀 `progress.jsonl`，按 Ctrl-C 結束。拒絕原因只取自摘要前綴，不另分類。
- 狀態機情境 [`createStateMachineScenario`](../../tests/contract/helpers/state-machine-fixture.ts)：以真實的稽核、分派、solver 與資源狀態機組裝，不註冊 hook、不啟用假計時器。
- 復現範本 [`state-machine-repro-template.ts`](../../tests/manual/state-machine-repro-template.ts)：複製後改呼叫順序與預算，用 `npx --no-install tsx <範本路徑>` 直接執行。
- 排查時讀上述結構化欄位即可，不把 `messages-*.json` 的原文帶進會話。

## 7. 建議閱讀順序

1. [`apps/launcher/src/launch.ts`](../../apps/launcher/src/launch.ts)：先看 `launch()` 與 `runLaunch()` 的串接，再依六個階段讀 [`launch/`](../../apps/launcher/src/launch/) 的 `prepare.ts`、`run-loop.ts`、`finalize.ts`。
2. [`apps/launcher/src/control-rpc.ts`](../../apps/launcher/src/control-rpc.ts)：了解插件如何安全地呼叫宿主。
3. [`apps/opencode-plugin/src/controller.ts`](../../apps/opencode-plugin/src/controller.ts)：看 `createCtfAgentController()` 的 hooks 與 `control()` 呼叫。
4. [`apps/launcher/src/control-service.ts`](../../apps/launcher/src/control-service.ts)：先看 `handle()`、`bindRoot()`、`admit()`、`toolBefore()`、`prepareSolver()`、`stopAll()`，再依「狀態歸屬」進各狀態機；子會話流程在 [`control/child-flows.ts`](../../apps/launcher/src/control/child-flows.ts)。能力表與拒絕碼在 [`control/policy.ts`](../../apps/launcher/src/control/policy.ts)，型別在 [`control/types.ts`](../../apps/launcher/src/control/types.ts)。
5. 需要時再讀具體工具模組（workspace／job／http／callback／artifact／package／completion／verification）與 `packages/opencode-bridge`。

## 8. 常見名詞

| 名詞 | 意思 |
| --- | --- |
| run | 一次從啟動到收尾的解題執行，對應一個 `runs/<runId>/` 目錄 |
| binding | 宿主把 sessionID 綁定到 role／parent／challenge／expiry 的記錄 |
| execution | 一次 coordinator 派單產生的子會話執行紀錄，帶 host 產生的 ref |
| admission | 一次模型呼叫被宿主允許的記錄（`admitNo`、輸出上限、角色） |
| resource | 一次受管工具呼叫的宿主追蹤記錄（HTTP、job、callback 等） |
| 工作簿（workbook） | 每個 challenge 共享的結構化判斷狀態 |
| 固定候選（package） | domain-solver 透過 `package.publish` 固定的不可變版本 |
| verified / accepted / solved | 驗證、提交、權威完成是分開的狀態；只有宿主能標記完成 |
