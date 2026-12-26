# 產品運行與控制流導覽

給想看懂「一次 run 到底怎麼跑起來」的開發者。這份文件只描述目前工作區的實作，不是給解題模型的指令，也不會被複製進 `product/`。

引擎是 Pi SDK（`@earendil-works/pi-*` 固定 `1.11.0`）。`docs/superpowers/specs/` 中的設計文件是當時的依據；寫於舊引擎時期的接口與事件名稱，以本文和源碼為準。

## 1. 先建立心智模型

這個倉庫把責任分成幾層：

| 層 | 位置 | 是什麼 | 什麼時候被使用 |
| --- | --- | --- | --- |
| 產品運行資產 | `product/` | `AGENTS.md`、`pi/pi.json`、`pi/agents/*.md`（角色）、`skills/` | run 開始時由 launcher 組出角色定義，並按白名單複製一份固定副本 |
| 宿主應用程式 | `apps/launcher/` | run 準備、`ControlService`、受管工具、工作簿、進度帳本、依賴預取 | 啟動 run、整個解題期間、收尾 |
| Pi 宿主 extension | `apps/pi-extension/` | 註冊 `ctf_*`、`skill`、`subagent` 工具，掛 Pi extension 事件，把事實交給控制面裁定 | 受管 Worker 載入後的整個 run |
| 引擎橋接 | `packages/pi-bridge/` | 外部 Pi 設定轉換、受管 Worker 行程、session registry、請求閘門、宿主接管的壓縮 | launcher、Worker、測試 |
| 共用模組 | `packages/policy/` | 子行程環境變數過濾 | launcher、pi-bridge |
| 設定載入 | `apps/cli/` | release profile／本地環境載入 | launcher 啟動時解析設定；沒有獨立指令 |

關鍵分界：**模型呼叫、主／子會話與工具循環在受管 Pi Worker 子行程內，以 Pi 公開 SDK（`AgentSession`、extension 介面）執行**。每個模型請求送出前，由請求閘門 `ProviderGate` 向宿主申請准入；子代理（`subagent`）與 Skill 讀取（`skill`）是宿主 extension 註冊的工具。`apps/launcher` 只做宿主控制：身份、路徑、hash、預算、scope、工具准入、產物固定、獨立驗證、可信提交與證據保存。`ControlService` 不自己跑模型，也不接受模型自述當作成功。

```text
launcher 行程（宿主）                            受管 Pi Worker（獨立行程組）
  launch() → runLoop() → finalizeRun() ◀─stdin／fd 3 JSON 行─▶ PiEngineRuntime（session registry）
  ControlService                                    ├─ AgentSession（根會話與子會話，transcript 只在記憶體）
  control-rpc（127.0.0.1）◀─POST /control（bearer）─ ├─ 宿主 extension（apps/pi-extension）
                                                    ├─ ProviderGate（每個 session 一個）─HTTP─▶ 模型供應商
                                                    └─ HostCompaction（宿主接管的壓縮）
```

## 2. 目錄與主要檔案

```text
apps/
  launcher/src/
    launch.ts              run 生命週期入口（launch()／runLaunch() 串接各階段、CLI 直接執行、對外 re-export）
    launch/                launch.ts 的下層，不得反向匯入
      cli.ts               LaunchOptions、預設 profile 與命令列解析
      config.ts            啟動用的純設定判斷（角色停用與 opt-in、預算、模型上限、產品欄位檢查、設定指紋）
      pi-product.ts        product/pi/pi.json 的嚴格讀取、角色定義、思考層級與 run 指紋
      files.ts             雜湊、路徑包含判斷、git 查詢與產品資產列舉
      tool-image.ts        工具映像查驗與工具環境摘要
      root-turn.ts         根會話固定訊息、續跑判定與停止原因對照
      prepare.ts           引擎啟動前的準備（執行資料位置、護欄、材料、資產、prefetch、有效設定）
      engine-events.ts     Worker 回報的「受理後失敗」事件與行程結束
      run-state.ts         主迴圈與收尾共用的可變狀態與記錄函式
      run-loop.ts          啟動訊息、主迴圈、停止路徑與 run.end 記錄
      finalize.ts          清理、匯出、學習與 evidence 寫入
      release.ts           只關一次的關閉函式與例外路徑的資源釋放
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
    control-rpc.ts         宿主 extension ↔ 控制面的 loopback RPC
    workspace-tools.ts     受管 workspace 沙盒工具
    http-tools.ts / http-ledger.ts / target-reachability.ts
    job-tools.ts           受管 job 與容器執行
    callback-tools.ts      被動回連通道
    artifact-tools.ts      不可變 artifact 快照
    candidate-package-tools.ts / verification-results.ts / completion-tools.ts
    progress-ledger.ts / workbook.ts / experience-store.ts / episode-learning.ts
    method-index.ts / offline-knowledge-guidance.ts / web-knowledge-guidance.ts
    ...
  pi-extension/src/        只匯入 Pi SDK、typebox 與 node 內建；不匯入 @ctf/*
    index.ts               公開入口 createPiHostExtension()（Worker 按路徑載入）
    controller.ts          掛 Pi extension 事件、註冊工具、組出閘門／送訊／壓縮三個宿主 port
    tool-flow.ts           工具呼叫生命週期與一次性信任標記
    skill-tool.ts / subagent-tool.ts   唯讀 Skill 工具／背景子代理派發工具
    model-flow.ts          模型准入（閘門 port）與觀測事件
    incoming.ts            任何訊息進引擎前的唯一入口（chat.message）
    context-feed.ts / compaction-port.ts   context 投影附加、壓縮後重新錨定、壓縮指令與回報
    control-client.ts      只連 127.0.0.1 的控制面客戶端
    schemas.ts / rules.ts / descriptions.ts / display.ts   受管工具 schema、描述與事實行排版
    facts.ts / session-state.ts / types.ts
    learning.ts            題後學習專用、不帶工具的 extension
  cli/
    src/composition/       release profile 與 local env
packages/
  pi-bridge/src/
    pi-config.ts           外部 Pi 設定轉換、金鑰別名與三段逾時
    server.ts              父行程端 startManagedPi()：啟動受管 Worker，提供 EngineClient
    worker-entry.ts / worker-protocol.ts   Worker 子行程入口與行程間訊息
    session-runtime.ts     session registry、唯一送訊入口、子代理派發與完成通知
    provider-gate.ts / gate-send.ts   每次模型請求的准入、輸出上限、三段計時與帳本
    host-compaction.ts     宿主接管壓縮
    identity-map.ts / message-normalizer.ts / contracts.ts / index.ts
  policy/                  子行程環境變數過濾
product/
  AGENTS.md                產品執行期共用規則
  pi/pi.json               各角色工具清單、停用旗標、壓縮與工具輸出上限
  pi/agents/*.md           各角色提示詞
  skills/<name>/SKILL.md   解題技能（僅產品運行使用）
```

## 3. 一次 run 的啟動順序

入口是 [`apps/launcher/src/launch.ts`](../../apps/launcher/src/launch.ts) 的 `launch()`（開發時通常以 `npx tsx apps/launcher/src/launch.ts ...` 啟動）。run 中止後沒有續跑指令。

```mermaid
sequenceDiagram
    participant User as 操作者／CLI
    participant L as launch() / runLaunch()
    participant RPC as control-rpc（loopback）
    participant FS as run 目錄
    participant W as 受管 Pi Worker
    participant X as 宿主 extension（Worker 內）
    participant C as ControlService

    User->>L: launch(options)
    L->>RPC: startControlRpc（handler 尚未接上時全部拒絕）
    L->>L: 解析禁區根目錄 + loadPiConfig + 路徑守衛 + prepareRun()
    Note over FS: 固定 materials、掃描 secret、可達性檢查<br/>拒絕時寫 evidence/run-prep-rejection.json
    L->>FS: 複製 product 白名單資產到 engine/config/pi
    L->>L: 組角色定義、查驗工具映像、預取依賴
    L->>W: startManagedPi（啟動行程，初始化參數走 stdin）
    W->>X: 載入 extension（controlUrl / controlToken / tools / skillRoot）
    W->>W: 每個角色試建一次 session，失敗即啟動失敗
    W-->>L: ready（Pi 版本須為 1.11.0）
    L->>C: new ControlService(...) 並接上 RPC handler
    L->>W: session.create（coordinator 根會話）
    L->>C: bindRoot(rootId)
    L->>W: session.promptAsync(START_MESSAGE)
    W->>X: extension 事件、閘門與送訊 port
    X->>RPC: POST /control {sessionID, operation, input}
    RPC->>C: handle(sessionID, operation, input, signal)
    C-->>X: allow / deny / result
    L->>W: 主迴圈輪詢 session.status / messages
    L->>C: checkBudget / reliability / hostRoundEnd
    L->>C: stopAll(reason)
    L->>W: stopAll、匯出 messages 與閘門帳本、close()
    L->>L: 題後學習（有待處理 episode 且有預算時另啟一個 Worker）
    L->>FS: evidence/*、state/run.json、progress.jsonl／progress.md
```

### 階段 1：建立 run 目錄與路徑守衛

`runLaunch()` 呼叫 `prepareLaunch()`（`launch/prepare.ts`，涵蓋階段 1–3 與階段 4 的設定組裝）：先解析 product、repo 與主倉庫（git common dir）根目錄作為禁區，再以 `loadPiConfig()`（內部用 `translatePiConfig()` 驗證與轉換）讀 release profile 的 `pi.configPath` 指向的外部 Pi 設定（它引用的秘密一併納入遮蔽），接著做路徑守衛：run data root（預設 `~/.ctf-agent/runs`）不能位於這些禁區或任何 git work tree 內，引擎工作目錄 `engine/` 必須不存在或為空。`engine/`、`workspace/`、`state/`、`evidence/` 建立後才繼續。

Run 目錄大致長這樣：

```text
<runDir>/
  engine/            引擎工作目錄；config/pi/ 是 product 資產的固定副本
  pi/                受管 Worker 的狀態目錄（home、agent、cwd、sessions）
  workspace/<challenge>/
    materials/       唯讀，由 run-prep 固定
    work/            模型私有工作區
    published/       唯讀、不可變 artifact 快照
  state/
    run.json         run 最終狀態、預算、用量、模型、thinkingLevels、piVersion、timeline、路徑
    jobs/            受管 job 的輸出與狀態
    completion/      提交／verification 結果的持久狀態
  evidence/
    control-audit.json、admissions.json、model-calls.json、sessions.json、bindings.json
    tool-resources.json、http-ledger.json、callbacks.json、publications.json、task-executions.json
    completion-results.json、verification-results.json、assets.json
    inventory.json、tool-image.json、dep-prefetch.json、crate-prefetch.json、run-prep-rejection.json
    messages-<sessionId>.json、gate-ledger.json、engine-errors.json（有錯誤才寫）
    episode-inputs.json、learning.json
  progress.jsonl／progress.md   對外可讀的進度事件與摘要（由 ProgressLedger 投影）
  learning/          題後學習的輸出（learning-report.json）
```

### 階段 2：題目材料與部署守衛

`prepareRun()` 讀 challenge 清單、固定每個題目的 `materials/`（先全部驗證再寫入，失敗不在 workspace 留下半成品），檢查 secret 不進材料，並對 `target` 做 TCP 可達性探測。任何 `Blocked` 都會去敏後記錄到 `evidence/run-prep-rejection.json`，然後中止。

同階段也檢查部署與隔離條件：`remote-competition` 必須有 tool image、沒有 `--tool-image` 時必須顯式 `--allow-host-jobs`、部分 callback／pace 功能要求明確的 local-docker 模式等。

### 階段 3：複製 product 資產並組出角色

`collectLayer()` 只接受 `product/` 與 `product/pi/` 兩層下的 `AGENTS.md`、`agents/*.md`、`skills/<name>/...`（含 frontmatter 檢查，拒絕 symlink），複製到 `<runDir>/engine/config/pi`，記錄每個檔案的 sha256 與 product 版本（`assets.json`）。`product/pi/pi.json` 由 [`launch/pi-product.ts`](../../apps/launcher/src/launch/pi-product.ts) 嚴格讀取：禁止 `provider`、`model`、`plugin` 等由宿主掌握的欄位與 `ask` 權限，角色清單必須與 `agents/*.md` 一一對應；`static-analyst` 預設停用，只有 profile 明確 opt-in 才啟用。模型看到的角色提示詞、`AGENTS.md` 與 Skill 都是本次 run 固定下來的內容。

模型、provider 與取樣參數只來自外部 Pi 設定：`agents.<角色>` 只能對產品定義的角色設定 `model`／`samplingParams`，停用角色的設定只留證據、不交給引擎。release profile 的 `modelRequestTimeoutMs`／`modelHeaderTimeoutMs`／`modelStreamIdleTimeoutMs` 以 `applyModelReliability()` 覆寫 provider 逾時。若指定 tool image，再檢查映像與工具清單，預取 crates／依賴（失敗只略過掛載，不影響 run 啟動）。

### 階段 4：啟動受管 Worker 與綁定根會話

- [`launch.ts`](../../apps/launcher/src/launch.ts) 以 `startManagedPi()`（[`packages/pi-bridge/src/server.ts`](../../packages/pi-bridge/src/server.ts)）啟動一個新的受管 Worker。Worker 是獨立行程組，環境從零組成（專屬 HOME 與 agent 目錄、`PI_OFFLINE=1`、只收 http(s) 代理、金鑰以 `CTF_PI_KEY_n` 傳入）；父行程結束時 stdin EOF 讓它結束整個行程組。extension 只拿到本次 RPC 的 `controlUrl`、`controlToken`、`MANAGED_TOOLS`、skills 根目錄（固定副本）與工具摘要。
- Worker 先核對 Pi 版本（須為 `1.11.0`），再載入 extension 模組；每個角色先建一次 session 再丟掉，讓 extension 與角色模型的錯誤在啟動時就失敗。啟動中的取消直接停掉引擎；啟動完成後取消改走主迴圈的 graceful stop。
- 每個 session 只啟用該角色的受管 `ctf_*` 與 `skill`（coordinator 另有 `subagent`），Pi 內建工具不啟用；Pi 的 context 檔、extension、prompt template 與 Skill 自動探索都關閉，只用固定副本中的產品資產；自動壓縮關閉（由宿主接管）。
- `ControlService` 在此建立（`workdir` 為 `engine/`），注入 profile 的預算、deadline、challenges、secrets、context 設定與 audit callback；接上 handler 之後 RPC 才開始接單。它讀到的 session 與訊息來自引擎 `client`，訊息由 [`message-normalizer.ts`](../../packages/pi-bridge/src/message-normalizer.ts) 正規化。
- `runLoop()`（`launch/run-loop.ts`）建立 coordinator 根會話、`client.track(rootId)`、呼叫 `control.bindRoot(rootId)` 綁定身分，最後送出固定 `START_MESSAGE`。**根會話在送出第一則訊息前就已綁定**，避免第一個 `model.call` 沒有身分。

### 階段 5：主迴圈

主迴圈（`launch/run-loop.ts`）不是解題器，只是宿主監督器，預設每 500ms 巡一次：

1. launcher 送出的訊息在受理後失敗、根會話的子代理完成通知遺失，或 Worker 意外結束，讓 run 失敗。
2. `control.checkBudget(signal)`：讀各 bound session 的訊息，累計 observable tokens；超過上限就 `stopAll('budget')`。
3. 若已有 challenge 標記 solved 且 eager learning 尚未失敗，先抓 `learningInputs(true)`（失敗只記錄 `learning_input_error`，不中斷 run）。
4. 讀 `client.session.status()`，再看 `control.checkModelReliabilityDetailed()`；子會話可靠性失敗可被隔離並喚醒父會話，根會話或超額失敗則停止 run。
5. 根會話 idle 時拉 messages，交給 `classifyRootResult()` 判斷完成度；處理 `finish=length` 或空正文的 continuation（受 profile 開關與次數限制）。
6. 連續兩次相同 idle 且無 outstanding work 只代表**本回合結束**。重查預算與停止原因後，由 `control.hostRoundEnd()` 依宿主事實決定開下一回合（送出 `[CTF host round N]`）或結束 run；決策表在 [`run-lifecycle.ts`](../../apps/launcher/src/run-lifecycle.ts)，設計見 [V21](../superpowers/specs/2026-12-22-design-v21-host-owned-run-lifecycle.md)。
7. 外部取消或 deadline 會中止主迴圈中被阻塞的呼叫，走 `stopFor()` 的 graceful stop（到期由計時器自己記下，不只靠牆鐘比對）；其他錯誤走 `stopAll('error')` 並記錄 `error` timeline。

### 階段 6：收尾與證據

引擎啟動後的例外也會釋放引擎、經驗庫、callback 與工具容器。無論停止原因為何，收尾（`launch/finalize.ts` 的 `finalizeRun()`）依固定順序進行：

- 關閉 callbacks、釋放 tool containers，接著 `engine.stopAll()`（之後不再有模型請求、喚醒或工具呼叫；讀取仍可用）。
- 枚舉 session（含子孫），逐一讀 session info 與 messages，計算 usage 並寫 `messages-<id>.json`。
- 固定學習輸入、記錄 knowledge funnel，寫 `engine-errors.json`（有錯誤才寫）與 `gate-ledger.json`（拒絕與逾時細節只在閘門帳本）。
- 關閉 engine 與 RPC 之後，`learnEpisodes()` 做經驗整理，寫 `learning.json`。
- `progress.finalize()` 寫終態摘要，接著寫入各類 `evidence/*.json` 與 `state/run.json`。
- 回傳 `code`（只有 `status === 'completed'` 為 0）。

## 4. 宿主 extension 與控制面的請求路徑

[`apps/pi-extension/src/controller.ts`](../../apps/pi-extension/src/controller.ts) 把 Pi 的公開 extension 事件與 runtime port 接到控制面：它不做決定，只轉交事實並照辦。任何傳輸失敗、格式錯誤或沉默都是拒絕。

- 工具：`pi.registerTool` 註冊受管 `ctf_*` 與 `skill`；coordinator 在 `session_start` 另註冊 `subagent`。事件 `tool_call`／`tool_result`／`tool_execution_start`／`tool_execution_end` 串成工具生命週期。
- 閘門 port（`gatePort`）：`ProviderGate` 送出請求前經它申請 `model.call`。
- 送訊 port（`messagePort`）：任何訊息進引擎前先經它送 `chat.message`。
- 壓縮 port（`compactionPort`）：提供壓縮指令與回報壓縮終態。
- 觀測：`model.event`（busy／retry／idle、訊息事實、串流階段與活動、壓縮）、`process.event`、`task.event`。

控制面客戶端只向 `127.0.0.1` 發 `POST /control`，帶本次 run 的 bearer token，不經任何代理。[`control-rpc.ts`](../../apps/launcher/src/control-rpc.ts) 另外檢查 token（constant-time 比較）、路徑、body 大小與 sessionID 格式，必要時對長 RPC 發 heartbeat 換行。

### 工具呼叫的一次性握手

模型層可能重試或重放，宿主用「一次性信任標記」防止重複執行（[`tool-flow.ts`](../../apps/pi-extension/src/tool-flow.ts)）：

1. 受管工具的參數先由 `prepareArguments` 嚴格檢查；`tool_call` 向宿主申請 `tool.before`，通過後以「目前 assistant 訊息＋callID」記下工具名、參數雜湊與逾時。
2. `execute()` 在**第一個 await 之前**同步刪掉這筆標記並核對工具與參數雜湊；缺失、重複或不一致都拒絕。之後才呼叫 `tool.execute`（`skill` 直接讀固定副本，`subagent` 交給宿主派發 port）。
3. `tool_result` 以 `tool.after` 回報結果，並把宿主給的同步派單結果事實（`syncDisplay`）與 context 投影附加到工具結果；回報失敗時結果改成錯誤（fail closed）。
4. `tool_execution_end` 寫過程紀錄；子代理呼叫沒有成功時送 `task.event`，讓控制面的派工不懸掛。

### 模型請求與閘門

每個 session 的 [`ProviderGate`](../../packages/pi-bridge/src/provider-gate.ts) 只以 `registerProvider` 登記受管 provider（`streamSimple` 指向閘門），之後封住 runtime：不接受其他 provider 註冊，非受管模型的請求一律拒絕。每個請求（主請求、Pi 自動重試、宿主壓縮）在 HTTP 送出前都要准入：

- Pi 重試沿用同一個 `admitNo`、只加 `attempt`，不重新扣配額。
- 輸出上限取引擎上限、請求上限與准入上限的最小值，並核對送出 payload 的上限欄位；一次嘗試只送一次 HTTP、不跟隨轉址。
- 三段計時 `requestMs`／`headerMs`／`streamIdleMs`（provider 逾時，可由 release profile 覆寫）；閘門逾時以 `gate_deadline` 收束，Pi 不自動重試。
- 拒絕時 Pi 只看到固定代碼（`gate_refused`、`gate_pending_failure`、`gate_unmanaged_model`、`gate_cap_violation`、`gate_deadline`）；細節只在閘門帳本（`evidence/gate-ledger.json`）。

### 送訊、子代理與完成通知

[`session-runtime.ts`](../../packages/pi-bridge/src/session-runtime.ts) 是唯一送訊入口：依序序列化同一 session 的訊息、以 messageID 冪等，送進 Pi 前先做壓縮前置與 `chat.message`。`subagent` 一律背景派發：runtime 建立（或以 `sessionID` 續接）子會話並立即回傳；子會話結束後把 `<background-result …>` 通知作為 synthetic 訊息送回父會話（結果有位元組上限），暫時失敗有界重試，控制面明確拒收就不重試。最終遺失通知以 `completion_notice_failed` 事件回報 launcher。

### context 投影與壓縮

- 投影（`context.prepare`）只往後附加：隨送訊、工具結果與壓縮時取得，同一版本不重複附加。
- 自動壓縮由宿主接管（[`host-compaction.ts`](../../packages/pi-bridge/src/host-compaction.ts)，Pi 自己的自動壓縮關閉）：空閒／顯式（`session_before_compact`）、長回合中途（`turn_end`）與 context overflow 恢復（`agent_before_settle`）三條路徑共用一個核心，以 Pi 公開 `compact()` 摘要、同樣經閘門（`requestKind: compaction`）。任何失敗一律不寫摘要、不落回 Pi 預設壓縮。
- 壓縮指令附上 host 投影與保留準則；壓縮後在摘要訊息後附上最近一次派單原文與完整投影（重新錨定），同一次壓縮逐字重用。設計見 [V20](../superpowers/specs/2026-12-22-design-v20-context-compaction.md)。

### 題後學習

只有停止原因是 `completed`、`deadline`、`budget` 或 `error` 時才學習；`user_cancelled` 與模型可靠性停止（`model_request_timeout`、`model_stream_stalled`、`provider_error`）不學習。符合時，若有待處理的 episode 且設有學習預算，[`episode-learning.ts`](../../apps/launcher/src/episode-learning.ts) 另啟一個受管 Worker：只有不帶工具的 `reference` 角色、只接受 `chat.message` 與 `model.call`、每個 session 只准入一次、不做壓縮。它用同一份外部 Pi 設定（不套用 release profile 逾時、不讀 `agents`），配置與思考層級規則見 [`config/README.md`](../../config/README.md)。

## 5. ControlService.handle：控制面的單一入口

`ControlService` 建在 launcher 行程內，是整個 run 的權威控制面。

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
4. 除了 `tool.after` 之外，先用 `bindings` 找 session；未知 session 走 `bindFromSdk()` 由引擎事實建立綁定（見下節）。角色若已被 product 停用就直接拒絕。
5. `tool.before` 遇 coordinator 的 `ctf_task_stop` 時，會先確保對應子會話已綁定；`model.call` 前先 `refreshObserved()` 更新已用量；`read`（Skill 參考檔的審批沿用它）在進佇列前先檢查路徑界線並記錄 knowledge signal。
6. 進入 `serial()` 佇列（`tail` 串接的 Promise，確保狀態轉移序列化）完成同步檢查與狀態變化；若工作包含外部等待（引擎、檔案、網路、容器），回傳 `{ execute: () => Promise }`，在佇列**外**才實際等待與執行。
7. 成功或失敗都會寫入 `audit`（`control-audit.json` 的來源），因此 host 的拒絕、准入與工具結算都可追溯。

`serial()` 只保護記憶體狀態轉移，**不要把引擎呼叫或資源等待包進去**；否則一個慢 job／HTTP 會堵住整個 run 的 admission 與綁定。

### 會話綁定：根會話與子會話

- 根會話：launcher 呼叫 `bindRoot(rootId)`，直接建立 `role: coordinator, via: root` 的 binding。
- 子會話：`ChildFlows.bindFromSdk()` 先向引擎查 `session.get()` 取得 `parentID`、`agent`、`title`，再和宿主記錄的 dispatch 配對：
  - coordinator 的 `tool.before` 看到 `subagent`（控制面另容許過渡名 `task`）時，`nativeDispatch()` 先建立一筆 `Execution`（帶 host 產生的 execution ref），並留下待綁定的角色與 callID；
  - 子會話第一個請求進來時，`bindFromSdk()` 要求 parent 已綁定、role 有效且未停用、請求帶的 agent 與引擎記錄一致，且父訊息中同一 callID 的派工 part 指名這個子會話 ID，避免只憑 parent＋role 綁到錯誤的晚到會話。
- 綁定成功會記錄 `bind` audit；`bindings.json` 在收尾時落盤。模型不能自行宣稱角色或 challenge，這些都由 binding 決定。

### 模型准入與預算

`model.call` 進入 `admit()`：

- 先確認 run 未停止、binding 仍 active 且未過期；
- 檢查 provider/model 是否在本次 run 的有效白名單；
- 檢查全域 `maxModelCalls` 與已觀察 `maxObservableTokens`（至少留 1 個輸出 token 的空間）；
- 依角色套用額外限制：verifier 必須有對應 execution、recon 的模型呼叫配額／closure、domain-solver 的 closure 與 timed triggers、static-analyst 的呼叫上限等。壓縮請求（`requestKind: compaction`）仍受全域預算、唯一 execution 與時間限制約束，但不計入回合呼叫數、static-analyst 次數與收束寬限次數；
- domain-solver 只要配置任一收束觸發鍵，准入時就依 `time_reserve` → `turn_wall_clock` → `turn_model_calls` → `context_pressure` 判定，首次觸發的呼叫照常准入（[V27](../superpowers/specs/2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3）；
- 通過後遞增 `admitted`，回傳 `{admitNo, maxOutputTokens, role}`；`roleMaxOutputTokens` 只會收緊、不會放寬上限，且不套用於壓縮呼叫；
- 設了 `contextClosureMinOutputTokens` 時，domain-solver 的 primary 請求若引擎輸出額度不大於此值，會進入 `context_pressure` 收束；這類會話在成功壓縮前不能用原 `sessionID` 續接。
- 閘門以回傳的 `maxOutputTokens` 收緊本次請求，宿主同時在 `model.calls` 記錄 admission facts；模型實際消耗以引擎回報的 messages 為準，不可得時記 unavailable，不以 0 或估算代替。

### 受管工具

`tool.before` 先做 cheap precheck：角色能否用這個工具、參數形狀、目前 job／HTTP 限額等，但不消耗資源。`tool.execute` 才在 `serial()` 裡真正登記：

- `executeManaged()` 路由 experience/recon、progress、task.stop、challenge.assign/unassign、verification.read、completion.request 與 intake 工具；task.stop 與 intake 留在 facade，其餘 handler 在 [`control/tools/`](../../apps/launcher/src/control/tools/) 的 `experience.ts`（含 `recon-export.ts`）、`progress.ts`、`assignment.ts`、`completion.ts`；
- `prepareSolver()` 處理 workspace、http、callback、job、artifact、package、verification.report 等工具：先在佇列內向 `ResourceLedger` 登記不可重複的 call、計算 deadline／限額／audit，再回傳 `{ execute }` 讓真正的 I/O 在佇列外跑（執行段是 [`control/tools/solver-tools.ts`](../../apps/launcher/src/control/tools/solver-tools.ts) 的 `runSolverTool()`）；
- 工具結束由 `ResourceLedger.settleResource()` 記錄 `tool.settled`、捕獲輸出、必要時對 solver 停滯 streak 計數；
- 背景 job／被動 callback 是唯一可能跨工具呼叫存活的資源，收尾與 `stopAll()` 會另行取消或清理。

## 6. 停止、完成與可信結果

- `stopAll(reason)` 先標記 `stopReason`、把 running／starting 的 execution 標為 cancelled、清 pending／declarations、把 active binding 標成 stopped、記錄 `stop_marked`，再取消 resources 並逐一 abort 所有 session。之後除了 `tool.after` 與觀察類事件（`model.event`、`process.event`、`task.event`），控制面請求一律拒絕。
- 模型不能結束 run：`stop_and_report`、`stop_reason_code` 與 stop readiness 只是紀錄。每個 run 恰好寫一筆 `run.end`，其 `endReason` 由宿主計算，也寫入 `state/run.json`。`status=completed` 不代表解出，解出只看可信回執。
- `checkBudget()` 只讀引擎回報的 messages 觀測用量；`model-reliability.ts` 另外追蹤請求／串流逾時、provider retry、子會話失敗容忍度與隔離。子會話可被停止而 run 繼續，根會話失敗或超額失敗才停止整個 run。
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
2. [`packages/pi-bridge/src/server.ts`](../../packages/pi-bridge/src/server.ts) 與 [`session-runtime.ts`](../../packages/pi-bridge/src/session-runtime.ts)：受管 Worker 怎麼啟動、session 怎麼建立與送訊。
3. [`apps/pi-extension/src/controller.ts`](../../apps/pi-extension/src/controller.ts)：看 `createCtfPiController()` 掛了哪些事件與 port，再讀 `tool-flow.ts`、`model-flow.ts`。
4. [`apps/launcher/src/control-rpc.ts`](../../apps/launcher/src/control-rpc.ts) 與 [`control-service.ts`](../../apps/launcher/src/control-service.ts)：先看 `handle()`、`bindRoot()`、`admit()`、`toolBefore()`、`prepareSolver()`、`stopAll()`，再依「狀態歸屬」進各狀態機；子會話流程在 [`control/child-flows.ts`](../../apps/launcher/src/control/child-flows.ts)。能力表與拒絕碼在 [`control/policy.ts`](../../apps/launcher/src/control/policy.ts)，型別在 [`control/types.ts`](../../apps/launcher/src/control/types.ts)。
5. 需要時再讀具體工具模組（workspace／job／http／callback／artifact／package／completion／verification）與 `packages/pi-bridge` 其餘檔案。

## 8. 常見名詞

| 名詞 | 意思 |
| --- | --- |
| run | 一次從啟動到收尾的解題執行，對應一個 `runs/<runId>/` 目錄 |
| 受管 Worker | launcher 啟動的 Pi 子行程；一個 run 一個，題後學習另啟一個 |
| session | Worker 內的 Pi `AgentSession`，根會話或子會話；transcript 只在 Worker 記憶體中 |
| binding | 宿主把 sessionID 綁定到 role／parent／challenge／expiry 的記錄 |
| execution | 一次 coordinator 派單產生的子會話執行紀錄，帶 host 產生的 ref |
| admission | 一次模型呼叫被宿主允許的記錄（`admitNo`、輸出上限、角色） |
| gate ledger | `ProviderGate` 對每次准入與嘗試的帳本，拒絕與逾時細節只在這裡 |
| resource | 一次受管工具呼叫的宿主追蹤記錄（HTTP、job、callback 等） |
| 工作簿（workbook） | 每個 challenge 共享的結構化判斷狀態 |
| 固定候選（package） | domain-solver 透過 `package.publish` 固定的不可變版本 |
| verified / accepted / solved | 驗證、提交、權威完成是分開的狀態；只有宿主能標記完成 |

## 9. 已知限制與未驗證

以下是目前實作的限制，不代表設計目標：

1. **Worker 意外結束時取不回 transcript。** 會話紀錄只在 Worker 記憶體；之後匯出失敗，`rootResult` 記 `export_unavailable`、該 run 判失敗，`gate-ledger.json` 也可能缺漏（timeline 記 `gate_ledger_unavailable`）。
2. **只支援以 `tsx` 從原始碼執行。** 編譯出的 `dist/` 無法解析 `@ctf/*` 路徑別名；修復前不能把編譯產物當作可直接啟動。
3. **出貨的 Pi 範例沒有宣告 `input: ["text","image"]`。** `workspace.view` 的圖片不會送到模型（只剩一句佔位文字）；確認模型支援視覺後才自行加上。
4. **思考開關只核對過請求形狀。** DeepSeek／火山範例以 `compat.thinkingFormat: deepseek` 送 `thinking: {type: enabled|disabled}`（`#off` 送 `disabled`），不帶 `reasoning_effort`；只有 loopback 測試核對過，供應商是否照此關閉思考未經真實請求驗證。詳見 [`config/README.md`](../../config/README.md)。
5. **`openai-responses` 的輸出下限未特別處理。** 剩餘額度只有 1–15 token 時閘門以 `gate_cap_violation` 拒絕、不送 HTTP，沒有當作預算耗盡處理；出貨範例不用 responses API。
6. **題後學習未經真實供應商驗證。** 模型層的取樣參數（例如 `pi.m1.example.json` 的 `temperature`）套用到學習，求解時的壓縮摘要請求也套用（模型層 `samplingParams` 對該模型的每個請求生效）。學習預算只計 input、output、reasoning tokens，快取讀寫 tokens 不計入（與解題預算同口徑）。學習的 `delivery_failed`（受理後投遞失敗）只用替身 Worker 測過；真實 Worker 測的是供應商不回應時在學習期限收束。
7. **控制面沒有結構化拒絕碼。** 完成通知等分支靠整句比對 `denied: ...` 字串；對不上時按一般失敗處理（fail closed）。加上 `code` 欄位延後處理。
8. **無模型測試只證明工程鏈路**（含 loopback 模擬供應商），不證明真實供應商的線協議、延遲或解題能力。
9. **高負載時全量測試偶發 `verification comparison range` 失敗；另有 job 輸出不完整卻標為完整的缺陷。** 偶發失敗已確認一種原因：`verification-and-completion` 測試夾具的 job 超過 5 秒逾時被終止、沒有輸出，驗證報告的位元組範圍就越界（強制逾時可重現；夾具現在先斷言 job 正常結束）。產品側另外確認：[`job-tools.ts`](../../apps/launcher/src/job-tools.ts) 的 `finish()` 最多等 500 ms 收串流；`outputSnapshot` 的 `complete` 只看「未截斷且正常結束」，沒有納入串流的 `inputComplete`，`reapIncomplete` 又只依行程組判定。子行程以 `setsid` 脫離行程組、仍持有 stdout 時，之後寫出的內容會遺失，輸出仍標 `complete`（本機以無害命令重現）。[`verification-results.ts`](../../apps/launcher/src/verification-results.ts) 依賴 `originalComplete` 擋必要證據，因此可能放行不完整的證據。此缺陷遷移前就存在、非 Pi 遷移引入，尚未修復，另立後續工作包；它與上述偶發失敗是否有關尚未證實。
10. **父會話仍可能收到兩則背景通知。** 宿主喚醒先到、引擎的失敗通知後到時，控制面把後者當伴隨通知配對一次（沿用 V15 的相容行為）：不重複記帳、不改執行狀態，但引擎那則訊息仍會進父會話。要只留一則需另案收斂。
