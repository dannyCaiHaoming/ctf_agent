# Pi SDK 引擎遷移：以受管 Pi Worker 取代舊引擎

**狀態（2026-12-26）：已實作並通過無模型驗收（108 檔／4,383 項、typecheck、build）；OpenCode 與 effect 已移除；真實供應商、模型與題後學習未驗證。**

本規格是遷移定稿的精簡整理版，取代舊引擎時期的 [V15](2026-12-17-design-v15-opencode-v2-5-1-migration.md)。讀者不必依賴未入庫的開發工作目錄（`.devloop`）：源碼註解裡的「定稿 §x」依第 7 節對照。接口細節以源碼與[產品運行與控制流導覽](../../development/run-lifecycle.md)為準。

## 1. 背景與根因

- **原狀：** 解題引擎是 OpenCode 2.5.1（客戶端、插件、橋接套件與產品設定）。
- **前提過期：** 使用者裁決全面改用 Pi SDK（`@earendil-works/pi-coding-agent`、`pi-ai`、`pi-agent-core` 固定 `1.11.0`）。當初的理由（復用公開 SDK 承載模型呼叫與工具循環、宿主只做薄控制層）仍成立，換掉的是承載者。
- **缺口：** Pi 有公開的 SDK、`SessionManager`、extension、自訂 provider 與壓縮，但沒有原生的背景多會話與每角色權限引擎，由受管 Worker 的薄生命週期層與請求閘門補上。
- **不變量：** 不自建 provider 求解循環、JSON 動作協議或 Agent 框架，不 fork Pi；身份、路徑、hash、引用、預算與狀態由宿主計算或綁定；缺值記 `unavailable`；判斷不出就拒絕（fail closed）。
- **捨棄的方案：** 保留 OpenCode 或雙軌並存；在宿主行程內直接嵌入 SDK（失去隔離）；每個 session 一個 `pi --mode rpc`（冷啟動與落盤設定成本高，父子關係仍須自建）。
- **範圍外：** 不改角色方法論文字與角色／模型表；不含任何真實模型或供應商驗證。

## 2. 現行架構

```text
launcher（宿主行程）
  run 準備、ControlService（唯一的權威控制面）、control-rpc（只聽 127.0.0.1）
      │ 管理面：stdin／fd 3，一行一個 JSON        ▲ 控制面：POST /control（bearer token）
      ▼                                           │
受管 Pi Worker（獨立行程組）
  PiEngineRuntime（薄 Session Registry）
    ├─ AgentSession（根與子會話，transcript 只在記憶體）
    ├─ 宿主 extension（apps/pi-extension：受管工具、skill、subagent）
    ├─ ProviderGate（每個 session 一個）──HTTP──▶ 模型供應商
    └─ HostCompaction（宿主接管的壓縮）
```

題後學習用專用 extension（[`learning.ts`](../../../apps/pi-extension/src/learning.ts)）並另啟一個 Worker：只有不帶工具的 `reference` 角色；每個 episode 階段開一個 session、同時只服務目前這一個，每個 session 只准入一次；只接受 `chat.message` 與 `model.call`，不做壓縮。

## 3. 架構裁定與介面

本節編號沿用定稿 §3.1–§3.7。

### 3.1 模組依賴與受管 Worker

依賴單向，由 [`repo-boundaries.test.ts`](../../../tests/contract/repo-boundaries.test.ts) 檢查：

| 模組 | 可匯入與職責 |
| --- | --- |
| `apps/pi-extension/` | 只有 Pi SDK、`typebox` 與 node 內建，不匯入任何 `@ctf/*`；與橋接層只用結構相容的型別介面注入 |
| `packages/pi-bridge/` | 只有 Pi SDK、`@ctf/policy` 與 node 內建，`undici` 只准 Worker 入口匯入；不匯入任何 app；`contracts.ts` 只含型別 |
| `apps/launcher/` | 組裝者：啟動 Worker、建立 `ControlService`、run 生命週期與證據 |

- 每個 run 啟動一個新的 Worker。Worker 先核對 Pi 版本；環境從零組成（專屬 HOME 與 agent 目錄、`PI_OFFLINE=1`、代理只收 http(s)、金鑰以 `CTF_PI_KEY_n` 傳入），不探索 context 檔、extension、prompt template 與 Skill 目錄，系統提示顯式給定。
- 管理面是 spawn 時建立的兩條私有管線（父→Worker 走 stdin，Worker→父走 fd 3），不開連接埠。stdin 結束（含父行程被 `SIGKILL`）即收尾，逾 3 秒整個行程組 `SIGKILL`。
- 收尾順序：停全部 session → 匯出訊息、錯誤與閘門帳本 → 關閉 Worker。
- Session Registry 只做生命週期、索引、送訊、中止與事件轉發：不解析模型文字、不自行派單、不自建重試或工具循環。

### 3.2 請求閘門 ProviderGate

- 每個 session 一個獨立 `ModelRuntime`，閉包綁定宿主 sessionID。只以公開 `registerProvider` 登記受管 provider（`streamSimple` 指向閘門），之後封住 runtime：不接受其他註冊，非受管模型一律拒絕（內建 provider 不能旁路）。
- 每個請求（主請求、Pi 重試、宿主壓縮）送出前向控制面 `model.call` 申請准入，拒絕時不發 HTTP。重試沿用同一 `admitNo`、只增 `attempt`，不重扣配額；provider 層重試固定 0、退避上限 4 秒；一次嘗試只送一次 HTTP，不跟隨轉址。
- 輸出上限取引擎上限、請求上限與准入上限的最小值，同時改 model 與 options，並在 `onPayload` 核對該模型唯一的上限欄位（缺失或超過即中止）。
- 只支援 `openai-completions`、`openai-responses`、`anthropic-messages`。邊界值：anthropic 預算式思考且上限低於 2,048 時關閉思考後送出；responses 可預見上限低於 16 時不申請准入、直接拒絕。
- 三段計時 `requestMs`／`headerMs`／`streamIdleMs`（release profile 可覆寫），到期以 `gate_deadline` 收束，Pi 不自動重試。
- 拒絕時交給 Pi 的訊息只有固定代碼（`gate_refused`、`gate_pending_failure`、`gate_unmanaged_model`、`gate_cap_violation`、`gate_deadline`），不含數字與網路字樣，避免被當成可重試；細節只進 `GateRequestLedger`（收尾寫入 `evidence/gate-ledger.json`，秘密遮蔽）。
- `pendingFailure`：送訊、壓縮、錨定等前置步驟失敗後，同一次執行內的請求一律拒絕；下一則訊息受理時清除，先重試失敗的步驟，再失敗才拒絕該訊息。控制面明確拒收的重複完成通知不算失敗。
- 代理：Worker 以精確版本 `undici@8.12.4` 的公開 dispatcher 接在 provider 請求的 fetch 上，不改全域 Symbol；控制面直連 `127.0.0.1`。

### 3.3 受管工具參數校驗

- Pi 的順序是 `prepareArguments` → 寬鬆型別轉換 → `tool_call` → `execute`，所以嚴格校驗放在 `prepareArguments`：33 個 `ctf_*` 工具、`skill`、`subagent` 一律零強制轉型、拒未知鍵；`callback.create` 的顯式 `null` 回固定短碼，不回顯輸入。
- 在這一步被拒的呼叫不送 `tool.before`、不扣配額；`subagent` 另送 `task.event(error)`，讓派工不懸掛。
- 第二道防線：`tool_call` 申請 `tool.before` 並記一次性信任標記（訊息、callID、工具名、參數雜湊）；`execute()` 在第一個 await 前同步消費並重驗。
- `skill` 唯讀，只能讀本次固定的產品 Skill 目錄（realpath 檢查）。`subagent` 只給 coordinator，一律背景派發。
- extension 載入順序固定：閘門 → 宿主壓縮 → 宿主 extension。

### 3.4 身份對照

- assistant 的 `msg_` id 在 `message_start` 分配，於 `turn_end` 以 `messageEntryId`／`toolResultEntryIds` 綁定 entry；custom 訊息以 `details.hostMessageId` 綁定；不替換 assistant 訊息物件。
- 送訊以 messageID 冪等；`triggerKind` 只由送訊入口寫入，不從文字反推。`parentID` 與執行段依 entry 順序重建，有歧義就不給 `parentID`。
- 子代理派發先建子會話，並在父的執行中工具記錄登記它的 sessionID，之後才啟動子 prompt，讓父訊息的派工 part 在子會話首個 hook 前就可見，`ControlService` 據此綁定。
- Pi 的 session id 等於宿主 sessionID；`admitNo` 與遞增事件序號用來濾掉遲到事件。

### 3.5 宿主接管壓縮與 length

- Pi 自動壓縮關閉（`compaction.enabled=false`，連帶停掉 `length` 自動恢復）。沒有工具呼叫、結束本次執行的 `length` 回應原樣保留，不另做摘要或重試，續寫交給既有的 run loop（根）與子結果分類（子）。帶工具呼叫的 `length` 回應由 Pi 以錯誤 `toolResult` 續跑工具循環，此時宿主的 `turn_end` 門檻壓縮照常適用：只摘要更早的歷史，截斷回應與錯誤結果留在保留尾段（見 [`length` 回合邊界的門檻壓縮](2026-12-27-design-host-compaction-length-turn-boundary.md)）。
- 三條路徑共用一個核心，以公開 `compact()` 摘要並同樣經閘門（`requestKind: compaction`）：閒置／顯式（`session_before_compact`）、長回合中途（`turn_end` 門檻）、context overflow 恢復（`agent_before_settle`，每個執行段最多一次）。閒置時送訊前先檢查門檻。
- 任何失敗一律不寫摘要、不落回 Pi 預設壓縮，並以 `pendingFailure` 擋下一次請求（閒置壓縮被中止除外）。
- 固定附加保留準則；壓縮後在會被等待的 `context` hook 完成重新錨定，再放行下一個請求。
- 門檻：預留 `contextWindow` 的 25%、保留最近 15,000 tokens（小視窗改取剩餘空間的一半）。

### 3.6 用量記帳

- normalizer 讀 `sessionManager.getEntries()`（只追加），不讀會被壓縮與重試改寫的投影；閘門帳本補上每次准入與嘗試，含失敗與取消的壓縮。
- Pi 的 output 已含 reasoning，扣除後才計；缺值記 `unavailable`，不以 0 或估算代替。被重試淘汰或 `context_edit` 省略的嘗試只從結果分類排除，用量照計。

### 3.7 單一送訊入口、忙碌與中止

- `deliverMessage` 是唯一送訊入口：同一 session 序列化、messageID 冪等；寫入 Pi 前先做壓縮前置與 `chat.message`；忙碌時用 steer。
- 受理不等於已寫入：受理後的失敗只經事件回報（`delivery_failed`、`completion_notice_failed`），launcher 依此判定 run。
- `agent_settled` 期間收到的訊息由 registry 代管（Pi 的清佇列清不到），結束後核對 epoch 才交給 Pi。忙碌判定含串流、壓縮、Pi 佇列、待投遞與代管訊息。
- 中止先遞增 epoch 拒收新訊息，再清佇列與代管、中止 agent 與壓縮。不註冊非同步 `input` handler（中止管不到它的空窗）。
- 子代理背景執行，可用 `sessionID` 續接；結束後以 synthetic `<background-result>` 通知父會話（結果上限 16 KiB）。暫時失敗有界重試（預設 4 次），控制面明確拒收不重試；最終遺失以 `completion_notice_failed` 回報。宿主喚醒逾時預設 30 秒，涵蓋送訊前壓縮。

## 4. 完整替換與設定裁定

- **移除：** 舊插件、橋接套件、舊產品設定與範例、舊引擎的 npm 依賴與 `effect`；repo-boundaries 禁止回流。
- **產品資產：** `product/pi/pi.json` 與 `product/pi/agents/*.md`，角色方法論原樣搬遷；`product/AGENTS.md` 與 `product/skills/` 不動。
- **release profile 只認 Pi：** `pi.configPath` 必填，舊 `opencode` 欄位拒絕；m1 範例更名為 `release-profile.m1.example.json`；run 的引擎工作目錄是 `engine/`（產品固定副本在 `engine/config/pi`）。
- **外部 Pi 設定：** 逐鍵白名單轉換。憑證只能是整值環境變數引用（`$VAR`、`${VAR}`、`{env:VAR}`），明文、`!command`、`{file:...}` 拒絕；交給 Worker 的是宿主專屬變數名 `CTF_PI_KEY_n`，內建 provider 認不到。
- **思考控制：** 模型設 `reasoning: true`，compat 設 `thinkingFormat: deepseek` 與 `supportsReasoningEffort: false`；頂層與各角色的模型引用都明寫 `#off` 或 `#high`，避免落到 off；實際層級寫入 `state/run.json` 的 `thinkingLevels`。DeepSeek 的 `#off` 在 Pi 1.11.0 實際送出 `thinking: {type: disabled}`（loopback 核對過，真實供應商未驗證）；此結論取代早期以 `openai` 的 `thinkingFormat` 得出的「off 不關思考」。
- **題後學習的思考層級：** `#level` 優先；未寫時，`reasoning: true` 且 high 可用者用 `high`，非 reasoning 模型用 `off`，`thinkingLevelMap.high: null` 又未明寫則拒絕啟動、不送請求。實際層級寫入 learning report 的 `thinkingLevel`。
- **fail closed：** 控制面不認得的工具與缺失的用量，分別拒絕與記 `unavailable`。

## 5. 驗證層次

| 層次 | 內容 |
| --- | --- |
| L1 | 純單元與控制器：設定轉換、身份對照、正規化、工具參數、controller |
| L2 | 真實 Pi `AgentSession` ＋ scripted provider ＋ 真實 `ControlService` |
| L3 | 真實受管 Worker ＋ loopback 模擬 HTTP／SSE 與代理 |

三層都不呼叫模型。最近一次全量紀錄是 108 檔／4,383 項通過（`--maxWorkers=4`），typecheck 與 build 通過。舊引擎時期的 L1／L3 數據屬歷史，不代表現行引擎。未驗證：真實供應商的線協議與思考參數行為、題後學習、解題能力。

## 6. 已知限制與後續工作包

限制（逐項說明見[導覽 §9](../../development/run-lifecycle.md#9-已知限制與未驗證)）：

- Worker 意外結束時取不回 transcript（`rootResult` 記 `export_unavailable`、run 失敗，閘門帳本可能缺漏）。
- 只支援以 `tsx` 從原始碼執行（`dist/` 解析不了 `@ctf/*`）。
- 出貨的 Pi 範例沒有宣告圖片 `input`。
- DeepSeek 與思考開關只核對過請求形狀。
- `openai-responses` 剩餘額度 1–15 token 的情況沒有當作預算耗盡處理。
- 題後學習未經真實供應商驗證；m1 模型層的 `temperature` 也套用到學習與壓縮摘要；快取 tokens 不計入預算；`delivery_failed` 只用替身 Worker 測過。
- 控制面沒有結構化拒絕碼。
- 無模型測試只證明工程鏈路。
- 偶發 `verification comparison range`：一個原因是測試夾具的 job 逾時（夾具已修正）。
- 喚醒先到、引擎失敗通知後到時，父會話仍可能收到兩則通知（沿用 V15 的相容配對，狀態無損）。

已登記的後續工作包（均未實作）：

1. **job 輸出完整性：** `job-tools.ts` 的 `finish()` 最多等 500 ms 收串流，`outputSnapshot` 的 `complete` 未納入 `inputComplete`。以 `setsid` 脫離行程組、仍持有 stdout 的子行程，可能讓不完整輸出標為完整，影響 `verification-results.ts` 用 `originalComplete` 擋必要證據。
2. **控制面結構化拒絕碼 `code`：** 取代整句 `denied: ...` 字串比對。

## 7. 源碼註解章節對照

| 註解引用 | 主題 | 本規格 |
| --- | --- | --- |
| §3.1 | 模組依賴、受管 Worker | §3.1 |
| §3.2 | ProviderGate | §3.2 |
| §3.4（含 row 5） | 身份對照、子會話 id 的可見時機 | §3.4 |
| §3.5 | 宿主接管壓縮與 `length` | §3.5 |
| §3.7 | 送訊、忙碌、中止 | §3.7 |
| §6 | 壓縮門檻換算（預留 25%、保留 15,000）、產品資產與設定 | §3.5、§4 |
| §8 R1、R2、R3（含 R3.1）、§8.3、§8.5 | 身份綁定時機、重新錨定、壓縮觸發與失敗語義、父行程結束回收 | §3.4、§3.5、§3.1 |
| §9（F1–F4、§9.2 #7、#8） | 封住 runtime、收尾期間代管、固定拒絕碼、重試沿用 `admitNo`、`pendingFailure`、邊界值 | §3.2、§3.7 |
| §12.2、§13.3 | 接線約束：送訊順序、extension 順序、退避上限、不註冊 `input` handler | §3.3、§3.7 |
| §14.4 | 受理不等於寫入、事件處置、關閉順序 | §3.1、§3.7 |
