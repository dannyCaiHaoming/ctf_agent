# Background Child Isolation Wake & Critic Dispatch Alignment V6.1：背景子會話隔離喚醒與 Critic 分派對齊設計

狀態（2026-12-15）：V6.1 已提交 `7a7499c` 並過 L1／L2（8/8）；授權 L3 `EspressoCoffee` 實證隔離喚醒（`wake=sent`）與 Critic 零誤調，未解。

本文件承接 [V4 交付鏈瘦身、實證重現驗證與子會話超時隔離設計](2026-12-14-design-v4-delivery-and-empirical-verification.md) 與 [V6 單輪牆鐘軟關閉與中途落盤紀律設計](2026-12-14-design-v6-turn-wall-clock-closure-and-workbook-persistence.md)，針對 2026-12-14 兩場真實 L3 Web 實測暴露的兩項確定性工程缺陷提供最小、無副作用修復：

1. **V6.1-1（背景子會話隔離後喚醒 idle 父會話，根除 `root_idle` 誤終止）**：在 `EspressoCoffee`（`run_499fe8e8`，`HEAD=5b02e3b`）中，Coordinator 以 `mode: "background"` 派出 `domain-solver` 後進入 `idle`；`t=164.1s` 背景子會話遇 `stream_stalled` 觸發 V4 Phase B `isolateChildReliabilityStop()`，因 [control-service.ts](../../../apps/launcher/src/control-service.ts) L2029 的 `stopChild()` 立即寫入 `execution.delivered = true; execution.delivery = 'stop_reply'` 且未主動以公開 SDK `promptAsync` 通知父會話，導致 `hasOutstandingWork()` 立即回傳 `false`，僅 0.5 秒後（`t=164.7s`）即被 [launch.ts](../../../apps/launcher/src/launch.ts) L610–613 誤判 `root_idle` 提前結束整場 run（剩餘 17 分鐘作廢）。
2. **V6.1-2（`recovery-critic` 唯讀分派對齊，根除 `MHGA` 誤跳過審查）**：在 `MHGA`（`run_59cbd068`，`HEAD=da16ca7`）`seq=277` 中，Coordinator 因 [coordinator.md](../../../product/opencode/agents/coordinator.md) L13 將 `recovery-critic` 與 `domain-solver`／`verifier` 並列於「先 `ctf_challenge_assign`，成功後用原生 `task`」之前，而先呼叫 `ctf_challenge_assign({ role: "recovery-critic" })` 遭宿主回 `denied: dispatch: role cannot accept challenge`，遂誤認宿主禁止派 Critic 而跳過審查。

### 明確不做（Non-Goals）
- **零插件變更**：不修改 `apps/opencode-plugin/src/index.ts`（驗收以 `git diff apps/opencode-plugin/src/index.ts` 為空確認，工具說明位元組 0 變動）。靜態核對顯示 `chat.message`、`experimental.chat.messages.transform`、`chat.params` 三個既有 hook 與合成通知格式相容；OpenCode `1.19.3` 實際保留 `synthetic: true` 並完整走通三 hook 之行為由 L2 第 8 案 `background_child_isolation` 實跑證實。
- **不放寬 `recon.note` 300 字元上限**：維持現有工作簿精煉上限與 12K Critic 視圖契約。
- **不改動 `ctf_task_stop`、`reconStop` 與 `mode: "sync"` 隔離語義**：本次喚醒狀態機僅作用於 `isolateChildReliabilityStop()` 處理之 `mode: "background"` 子執行。

### 授權 L3 實場驗證摘要（補記）
- `eval-v6-1-web-20261214-espresso`（`HEAD=7a7499c`，`run_56879917`，20m／800K／16 jobs）：2/2 次子會話隔離皆恢復且零提早 `root_idle`，1 次 Critic `redirect` 且零 `challenge.assign` 誤調，因撞 16/16 job 上限未解。
- `eval-v7-web-20261215-espresso-30m`（`HEAD=dac263f`，`run_4df8909d`，30m／3M／64 jobs）：於 `t=944.5s` 首次在真實 L3 觸發並證實 `model.child_isolated.wake(outcome='sent')` 現場挽救。

## 1. V6.1-1：背景子會話隔離喚醒契約

### 1.1 狀態欄位與時間邊界（`apps/launcher/src/control-service.ts`）

1. **`Execution` 新增可選欄位**：
   - `isolationNotice?: 'pending' | 'sent' | 'delivered' | 'failed'`
   - `isolationNoticeSentAt?: number`
   - `isolationNoticeQueuedAt?: number`（記錄該筆隔離通知經 `receiveCompletion()` 進入 `delivery === 'queued'` 的時間戳，供有界保活使用，不影響非隔離背景執行的既有無界 `queued` 語義）
2. **`ControlOptions` 新增可選測試參數**（不變更外部 `release-profile.schema.json`，建構子須校驗若傳入必為安全正整數）：
   - `isolationNoticeAckMs?: number`（預設 `5_000`）：涵蓋 `sent`（等待 `chat.message` 接收）與隔離通知進入 `queued` 後（等待 `model.call` L2247 轉為 `consumed`）兩個階段各自之有界保活上限。
   - `isolationWakeTimeoutMs?: number`（預設 `4_000`）：`promptAsync` 單次 SDK 呼叫之獨立超時競速上限。
3. **同步段（`isolateChildReliabilityStop(sessionID, reason, signal?)` 之 `this.serial(...)` 內）**：
   - 在呼叫 `this.stopChild(binding, !execution)` 之前，若 `execution && execution.mode === 'background' && execution.childID` 且父會話 `this.bindings.get(execution.parent)?.state === 'active'`，立即設定 `execution.isolationNotice = 'pending'`。
   - 若 `execution?.mode === 'sync'`、無 `execution` 或父會話非 `active`，不設 `isolationNotice`。
4. **非同步喚醒段（`.then(async step => ...)`，緊接在 `await step.stopped`、`execution.reliabilityStop.result = result` 與 `model.child_isolated` 審計之後）**：
   - **統一單一入口與唯一一筆 wake 審計**：只要 `execution?.mode === 'background' && execution.isolationNotice !== undefined`（不論目前為 `'pending'` 或已在等待 `abort` 期間被原生通知推進為 `'delivered'`），一律進入 `this.serial(...)` 統一判定，確保每次背景隔離精確寫入**唯一一筆** `model.child_isolated.wake` 審計：
     1. **原生通知已搶先到達**：若 `execution.isolationNotice === 'delivered' || Boolean(execution.noticeMessageID) || execution.delivery !== 'stop_reply'`，設 `execution.isolationNotice = 'delivered'`，寫入 `model.child_isolated.wake`（`allow: true`，`detail: { ref, role, challenge, reason: localReason, outcome: 'already_delivered' }`），**跳過 `promptAsync` 杜絕重複投遞**。
     2. **已停止或取消**：若 `this.stopReason` 已設或 `signal?.aborted`，設 `execution.isolationNotice = 'failed'`，寫入 `model.child_isolated.wake`（`allow: true`，`outcome: 'skipped'`）後結束。
     3. **父會話已失效**：若 `parentBinding = this.bindings.get(execution.parent)` 已非 `active`，設 `execution.isolationNotice = 'failed'`，寫入 `model.child_isolated.wake`（`allow: true`，`outcome: 'skipped'`）後結束。
     4. **SDK 方法缺席**：若 `typeof this.options.client.session?.promptAsync !== 'function'`，設 `execution.isolationNotice = 'failed'`，寫入 `model.child_isolated.wake`（`allow: false`，`record.reason = 'wake unavailable'`，`detail: { ref, role, challenge, reason: localReason, outcome: 'unavailable' }`）後結束（維持既有無 `promptAsync` 單元測試 fixture 零退化）。
     5. **執行 SDK 喚醒（鎖外獨立超時＋取消競速）**：取出 `parentID = execution.parent`、`parentRole = parentBinding.role`、`childID = execution.childID!`、`ref = execution.ref`，離開 `serial` 鎖後呼叫公開 SDK `client.session.promptAsync`：
        - 訊息正文（完全復用 `receiveCompletion()` L3301 與插件三 hook，零插件變更）：
          ```text
          <task id="<childID>" state="error">
          <summary>Background task failed: [ctf:<ref>]</summary>
          <result>Host isolated background child session (<localReason>). Check workbook, publications and remaining budget before deciding next step.</result>
          </task>
          ```
        - 呼叫參數：`{ sessionID: parentID, agent: parentRole, parts: [{ type: 'text', synthetic: true, text }] }`，選項 `{ throwOnError: true, signal: wakeSignal }`（`wakeSignal` 由 `AbortSignal.timeout(this.isolationWakeTimeoutMs)` 與呼叫方 `signal` 組合）。
        - **獨立超時與取消競速（沿用 `abortSession()` L2044–2051 模式）**：即使 SDK stub 忽略 `signal` 永不 resolve，亦以獨立 `Promise.race([promptPromise, timeoutPromise, abortPromise])`（搭配 `clearTimeout`、`removeEventListener` 與 `promptPromise.catch(() => undefined)` 防懸空 rejection）保證在 `isolationWakeTimeoutMs` 內或 `signal` 中止當下立即返回，絕不無限卡死 `pending` 或 `launch.ts:548`。
     6. **SDK 競速返回後再進 `this.serial(...)` 結算唯一一筆 wake 審計**：
        - 若競速因呼叫方 `signal?.aborted` 或 `this.stopReason` 結束：僅在 `execution.isolationNotice === 'pending'` 時設 `execution.isolationNotice = 'failed'`；寫入 `model.child_isolated.wake`（`allow: true`，`outcome: 'skipped'`）。
        - 若 `promptAsync` 成功返回：僅在 `execution.isolationNotice === 'pending'` 時設 `execution.isolationNotice = 'sent'`、`execution.isolationNoticeSentAt = Date.now()`（若在途期間 `chat.message` 已搶先將其推進至 `'delivered'`，絕不降級覆寫）；寫入 `model.child_isolated.wake`（`allow: true`，`outcome: 'sent'`）。
        - 若 `promptAsync` 拋錯或獨立超時競速觸發：僅在 `execution.isolationNotice === 'pending'` 時設 `execution.isolationNotice = 'failed'`；寫入 `model.child_isolated.wake`（`allow: false`，`record.reason = 'wake failed'`，`detail: { ref, role, challenge, reason: localReason, outcome: 'failed' }`），**絕不拋出未捕獲異常或中止整場 run**。

### 1.2 `receiveCompletion()`、`hasOutstandingWork()` 與 `launch.ts` 協同

1. **`receiveCompletion()`（`control-service.ts:3306`）**：
   - 命中 `localStop && e.delivery === 'stop_reply' && !e.noticeMessageID` 時，除既有設定 `e.noticeMessageID` 與 `e.delivery = this.stopReason ? 'suppressed' : 'queued'` 外：
     - 同步設定 `if (e.isolationNotice !== undefined) { e.isolationNotice = 'delivered'; if (e.delivery === 'queued') e.isolationNoticeQueuedAt = Date.now(); }`。
   - 任何第二筆遲到或重複通知（不論來自超時後的 `promptAsync` 或遲到的原生事件），因 `e.noticeMessageID` 已設且 `e.delivered === true`，仍由 L3314 拒絕為 `duplicate completion` 並記錄 `task.completion.ignored`；若此前 `promptAsync` 因獨立超時失敗而尚未收到任何通知，則遲到到達的第一筆通知仍可經 L3306 正常交回一次（不丟棄、不重複）。
2. **`hasOutstandingWork(status, now = Date.now())`（`control-service.ts:635`）**：
   - 區分普通執行與隔離背景執行（`e.isolationNotice !== undefined`）：
     - **普通執行（`e.isolationNotice === undefined`）**：維持既有條件 `e.state === 'starting' || e.state === 'running' || !e.delivered || e.delivery === 'queued'` 不變。
     - **隔離背景執行（`e.isolationNotice !== undefined`）**：滿足下列任一條件即視為有在途工作，逾時自動放行杜絕永久卡死至 deadline：
       1. `e.isolationNotice === 'pending'`（受 `abortSession` 4s + `isolationWakeTimeoutMs` 4s 雙獨立競速有界保護）；
       2. `e.isolationNotice === 'sent' && typeof e.isolationNoticeSentAt === 'number' && now - e.isolationNoticeSentAt < this.isolationNoticeAckMs`；
       3. `e.delivery === 'queued' && typeof e.isolationNoticeQueuedAt === 'number' && now - e.isolationNoticeQueuedAt < this.isolationNoticeAckMs`（若 `chat.message` 收到後因插件 context 失敗、transform 缺失或訊息 ID 不匹配而未能由 L2247 消費為 `'consumed'`，滿 `isolationNoticeAckMs` 後即不再永久保活；正常情況下父會話於數百毫秒內進入 `busy` 並於 `model.call` L2247 消費為 `'consumed'`）。
3. **`launch.ts` 主迴圈（L542–615）**：
   - `pollReliability` 改傳 `signal` 呼叫 `await control.isolateChildReliabilityStop(hit.sessionID, hit.reason, signal)`，並於當輪曾發生任何 `isolate_child` 時重置 `idleSeen = 0; idleSource = ''`，防止隔離前的 `idleSeen === 1` 殘留導致隔輪直接觸發 `idleSeen >= 2`。
4. **白名單審計投影（`apps/launcher/src/progress-ledger.ts`）**：
   - `eventKind`（L170）：`model.child_isolated.wake` 歸類為 `'model'`。
   - 固定詞表：`CHILD_ISOLATION_WAKE_OUTCOMES = new Set(['sent', 'already_delivered', 'unavailable', 'failed', 'skipped'])`。
   - **`safeDetail()`（L240）**：`case 'model.child_isolated.wake'` 僅白名單輸出 `ref`、`role`、`challenge`（經 `pick`）、`reason`（自 `detail.reason` 讀取並驗證在 `CHILD_ISOLATION_REASONS` 白名單內，與審計拒因 `record.reason` 嚴格分離）及 `outcome`（驗證在 `CHILD_ISOLATION_WAKE_OUTCOMES` 內）；任何動態錯誤字串一律丟棄。
   - **`summaryFor()`（L312–313）**：`if (record.op === 'model.child_isolated.wake') return \`child isolation wake: ${String(facts.outcome ?? 'observed')}\`;` 必須置於通用 `if (!record.allow)` 分支**之前**，確保 `allow: false`（`unavailable`/`failed`）事件亦一律走固定詞表摘要，永不回顯動態錯誤文字。

## 2. V6.1-2：`recovery-critic` 唯讀分派對齊

1. **宿主拒絕提示（`apps/launcher/src/control-service.ts:3128–3129`）**：
   - 保留 `if (isRole(role)) this.checkRoleEnabled(binding, role);`（L3128）的 disabled-role 拒絕優先序不變；
   - L3129 保留既有 `code = 'dispatch'` 與 `detail = 'role cannot accept challenge'`（審計 `auditMessage` 維持 `'denied: dispatch'`、`detail.error` 維持 `'role cannot accept challenge'`，與 `post-fix-verify.py` 及既有測試 100% 相容）；
   - 當 `role === 'recovery-critic'` 時附加第三參數固定 hint：`'recovery-critic is read-only and does not use challenge.assign; dispatch it directly via native task'`。
   - **邊界說明**：[index.ts](../../../apps/opencode-plugin/src/index.ts) L68–69 的插件 zod schema 已排除 `recovery-critic`，被插件 schema 攔截的呼叫不會抵達宿主 hint；因此 `coordinator.md` L13 為第一道防線，宿主 hint 為第二道兜底防線（實測 `MHGA` `seq=277` 曾實際抵達宿主 `tool.before`）。
2. **產品角色提示詞（`product/opencode/agents/coordinator.md:13`）**：
   - 明確切分：`domain-solver`（探索、求解並打包候選）與 `verifier` 須先 `ctf_challenge_assign`，成功後用原生 `task`（放棄用 `ctf_challenge_unassign`）；`recovery-critic` 為唯讀角色，無須 `ctf_challenge_assign`，直接以原生 `task` 分派。

## 3. 嚴格串行派單與驗證計畫

採 **派單 1 → 派單 2 串行交接**，純工程與 `product/` 嚴格分離：

| 派單 | 範圍與完整檔案清單 | 核心驗證（L1／L2） |
| --- | --- | --- |
| **派單 1（`V6.1-P1-BG-WAKE-AND-ASSIGN-HINT`，純工程、零 `product/` 修改）** | 修改：`apps/launcher/src/control-service.ts`、`apps/launcher/src/launch.ts`、`apps/launcher/src/progress-ledger.ts`、`tests/contract/model-reliability.test.ts`（更新 L917／L947 spy 斷言以驗證新增 `signal`；補齊背景隔離 `pending`→`sent`→`delivered` 完整路徑、`hasOutstandingWork` 於 `pending`/`sent`/隔離 `queued` 未消費三階段之有界保活與超時放行負測試、原生通知搶先到達時單一 `already_delivered` 審計且零 `promptAsync`、在途 `chat.message` 搶先到達不降級 `'delivered'`、永不 resolve 之 `promptAsync` stub 獨立超時轉 `'failed'` 且遲到通知仍可交回一次、`signal` 中止立即退出轉 `'skipped'`、`sync` 模式不發喚醒、`launch.ts` idle root 喚醒整合測試、`progress-ledger` `model.child_isolated.wake` 含 `allow:false` 摘要走白名單與防洩漏負測試）、`tests/contract/c-denial-detail.test.ts`（覆蓋 `recovery-critic` 經 `tool.before` 與 `tool.execute` 呼叫 `challenge.assign`／`unassign` 之固定 hint 與審計欄位不變、disabled-role 拒絕優先序、非 `recovery-critic` 非法角色不帶該 hint）、`tests/manual/model-reliability-check.mts`（完全保留既有 7 案與 `providerRequests === 1` 等全部斷言；新增第 8 案 `background_child_isolation`，收集並檢驗實際請求正文，斷言：`model.child_isolated`（`mode:'background'`）、唯一 `model.child_isolated.wake` 且 **`outcome === 'sent'`**（排除原生通知假陽性）、`task.result`（相同 `ref` 與 `child_model_stream_stalled`）、同一 `ref` 精確一次 `task.delivered` 且無 `task.completion.ignored`、後續 root 請求正文同時含合成通知特徵與相同 `ref` 之 `[CTF host result facts]`、終態 `completed` 與零 socket／行程殘留）。 | `typecheck`、`build`、全套 `npm test`、`git diff apps/opencode-plugin/src/index.ts` 為空、L2 `npx tsx tests/manual/model-reliability-check.mts --json` **8/8 通過**。 |
| **派單 2（`V6.1-P2-COORDINATOR-PROMPT`，純產品提示對齊）** | 修改：`product/opencode/agents/coordinator.md`（僅更新 L13 分派句）。 | `typecheck`、`build`、全套 `npm test`（含 `opencode-config`、`repo-boundaries`、`docs-lint`、`mvp2-plugin-descriptions`）＋ L2 `model-reliability-check.mts --json` 8/8 終檢。 |

## 4. 驗收層次與誠實邊界

- **L1（無模型確定性契約）**：覆蓋 `Execution.isolationNotice` 狀態機、三階段有界保活（含隔離通知 `queued` 未消費負例）、獨立超時與取消競速、原生搶先防重、`progress-ledger` 白名單摘要與投影、`launch.ts` 主迴圈 idle root 喚醒，以及 `recovery-critic` 兩路徑拒絕 hint。
- **L2（真實 OpenCode `1.19.3` 執行期，零真實模型）**：`model-reliability-check.mts --json` 8/8（第 8 案 `background_child_isolation` 直接於真實 OpenCode `1.19.3` 引擎實證 `promptAsync(synthetic: true)` 觸發 `chat.message` → `transform` → `chat.params` → `model.call` 全鏈路並喚醒 idle root 完成後續回合，且以 `outcome === 'sent'` 與請求正文斷言排除原生通知假陽性）。
- **L3（真實 DeepSeek V4.1 重跑 `EspressoCoffee`／`MHGA`，須另行授權）**：本期不自動啟動靶機或真實模型呼叫；真實重跑須待本修復驗收完畢後由用戶另行授權。
