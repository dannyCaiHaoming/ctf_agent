# 檢查點落盤解除與壓縮摘要單次化及軟上限設計

**狀態（2026-12-27）：已實作並通過無模型驗收（108 檔／4,412 項、typecheck、build）與實作後獨立審計（Claude Opus 5.6 High APPROVE）；4,000-token 為提示層軟上限，真實模型遵循度與解題率收益未驗證。**

## 1. 根源審查結論與根因對應

本規格針對工作包前置問題卡與 Step 0 的兩項根因，對照當前 `HEAD` 實碼與 Pi SDK 公開實作完成核對。結論如下：兩項 Step 0 六題分析與根源類別**成立**，並補充由實碼核實與審計回饋得出的設計約束。

| 項目 | 根源類別（核實結果） | 實碼證據與補充修正結論 |
| --- | --- | --- |
| **根因 A：`post_compaction` 檢查點缺少落盤解除路徑** | **設計方向錯誤**（同意提案）：將「可由寫入工作簿補救的提醒」與「不可逆的回合上限交回」綁在同一升級狀態機。 | 1. [`solver-lifecycle.ts`](../../../apps/launcher/src/control/solver-lifecycle.ts) 中 `evaluateSolverCheckpoint` 設定 `checkpoint.due = { reason: 'post_compaction', triggeredAt }`，而 `noteWorkbookWrite` 僅重置 `cadence.experimentsSinceWorkbook` 與假設節奏，不清除 `due`／`presented`／`graceCallsUsed`，致寬限耗盡仍升級單向 `checkpoint_grace_exhausted` closure。<br>2. **補充核實（寫入入口與時序）**：`process-recorder.ts` 的 `recordWorkbookEntry` 僅在全新、通過校驗且具合法 `slot`（`WORKBOOK_SLOTS`）的工作簿寫入成功後，於狀態佇列內同步呼叫 `noteWorkbookWrite(execution, entry.slot)`（重播 `replayed`、拒寫、無 `slot` 的 `handoff` 或一般筆記皆不呼叫），且早於 `tool.execute.after` 觸發的 `context.prepare`。<br>3. **補充修正（closure／終態與交回事實邊界）**：`handoverFacts(ref)` 直接讀取 `solverCheckpoints.get(ref)?.due?.reason`，且 closure 期間 `recon.note` 仍允許執行。因此落盤解除**必須**限定 `execution.state === 'running'` 且未進入 `closure`，避免已進 closure 或已結束的 execution 被誤清 `due`、錯記 `solver.checkpoint.satisfied` 或洗掉交回事實 `checkpointReason`。<br>4. **角色文字落差與軟交接事實（審計 B1）**：本設計實質把 `post_compaction` 由「軟交接」改為「落盤提醒」；[`product/pi/agents/domain-solver.md`](../../../product/pi/agents/domain-solver.md) 仍要求 `state.checkpoint.due=true` 時寫工作簿後交回，[`product/pi/agents/coordinator.md`](../../../product/pi/agents/coordinator.md) 與 [`config/README.md`](../../../config/README.md) 仍以事實行 `checkpoint=` 判斷正常軟交接。本包依邊界**不改角色文字**，列為已知缺口；為保留 Coordinator 的軟交接事實，`handoverFacts` 在 `post_compaction` 已解除且未進 closure 時仍回傳 `post_compaction`；任何已結算實驗會清除 `satisfied`，避免解除後又寫工作簿使事實復活（見 §3.1）。<br>5. **預期收益邊界（審計 M3）**：三批完成 run 共 43 次 `post_compaction` 的 `checkpoint_grace_exhausted` closure；其中 27 次（62.8%）在 closure 時 primary 呼叫數已達 `solverCheckpointAfterModelCalls: 24`，1 次同時估計越過 `solverCheckpointAfterTurnMs: 600000`。解除後這些長會話會立即以 `turn_model_calls`（或 `turn_wall_clock`）重新 due，仍走 12 次寬限再 closure；主要收益是解除當下不再立即鎖死、延後或避免部分 closure，以及 16 次（37.2%）尚未越過 24 次門檻者可繼續探索至下一門檻，並非保證所有長會話不再進 closure。 |
| **根因 B：壓縮 split-turn 雙摘要與摘要無界成長** | **雙重根源**（同意提案）：split-turn 雙摘要屬**設計方向錯誤**（宿主已於壓縮後重新錨定派工原文與完整投影，第二份回合前段摘要屬重複成本）；摘要無界成長屬**前提過期**（原 262K 視窗下的保留假設在 128K 視窗與高底噪下形成膨脹傾向）。 | 1. [`host-compaction.ts`](../../../packages/pi-bridge/src/host-compaction.ts) 的 `session_before_compact` 直接採用 Pi `prepareCompaction()` 產出的 `event.preparation`，而 `turn_end` 與 `agent_before_settle` 透過本檔 `prepare()` 仿照 Pi 拆出 `isSplitTurn` 與 `turnPrefixMessages`。Pi 公開 `compact()` 在 `isSplitTurn && turnPrefixMessages.length > 0` 時連發兩個摘要請求並以 `**Turn Context (split turn):**` 拼接。<br>2. **補充核實（Pi SDK 退化分支與影響面，審計 M4）**：Pi `compact()` 在 `isSplitTurn === true && turnPrefixMessages.length > 0 && messagesToSummarize.length === 0` 時跳過 `UPDATE_SUMMARIZATION_PROMPT`，直接將 `previousSummary` 原字複製並附加回合前段摘要；此分支需前次壓縮的保留段恰好從該回合的 user（或其他回合起始）訊息開始，第二次再切進同一回合（`messagesToSummarize` 為空、`turnPrefixMessages` 非空）；若首次切在回合中途，保留段從 assistant 開始，第二次找不到回合起點而得到 `isSplitTurn=false`，走正常的單次 UPDATE。另外，單一派工會話的首次壓縮也是 split-turn，只是只發 1 個請求；先前統計的 12/127 僅計到雙請求，低估了 split-turn 的實際比例與本改動的影響面（本改動同時涵蓋兩種切點情況）。<br>3. **摘要成長的模板因素（審計 M1）**：Pi 的 UPDATE 模板同時要求「PRESERVE all existing information from the previous summary」與「If something is no longer relevant, you may remove it」；因此無界成長不是模板單獨造成，而是缺少長度上限的保留準則與模型保留過多細節的傾向。已比較但未採用：不傳 `previousSummary`、改把前次摘要當作輸入訊息使請求走初始模板（只用公開介面且維持 fail-closed，但舊事實遺漏風險更高、摘要語義改變）；收緊摘要請求 `maxTokens` 會因 `stopReason === 'length'` 使整次壓縮失敗。4,000-token 規則屬**提示層軟上限**，不宣稱機械保證，真實遵循度與後續退回條件見 §5、§6。<br>4. **既有測試鎖**：[`pi-extension.test.ts`](../../../tests/contract/pi-extension.test.ts) 以 `FROZEN_RETENTION_RULES` 精確比對 `COMPACTION_RETENTION_RULES`，[`pi-provider-gate.test.ts`](../../../tests/contract/pi-provider-gate.test.ts) 有兩條案例明確斷言舊 split-turn 雙請求與 `**Turn Context (split turn):**` 標記；本設計須同步改寫該三處既有契約測試並保留原始防護語義。 |

## 2. 不可破壞的架構不變條件

1. **薄控制層與公開 Pi SDK／extension 介面**：
   - 模型呼叫、會話與壓縮繼續透過 Pi 公開 SDK（`compact()`、`buildSessionProjection()`、`findCutPoint()`、`shouldCompact()`）與 extension hook 運作；不 fork Pi、不自建 provider 求解循環、JSON 動作協議或 Agent 框架。
   - 維持 `compaction.enabled=false` 與宿主三條壓縮入口（`session_before_compact`、`turn_end`、`agent_before_settle`）及 `ProviderGate` 單一出口（`requestKind: 'compaction'`、provider 重試固定 0）。
2. **宿主計算與狀態權威**：
   - 身份、路徑、hash、引用、預算、closure 與 checkpoint 狀態一律由宿主於序列化狀態佇列內計算；模型自述不能改寫成功狀態、不能解除已進入的單向 closure，也不能解除 `post_compaction` 以外的檢查點。
   - `contextState()` 維持純唯讀組裝，不改變狀態、不寫審計。
3. **審計投影封閉白名單與去敏邊界**：
   - 新審計事件 `solver.checkpoint.satisfied` 經 [`audit-projection.ts`](../../../apps/launcher/src/progress/audit-projection.ts) 嚴格白名單過濾，僅放行宿主識別碼、封閉詞彙、布林與非負安全整數；任何非法型別、超界數值或自由文字一律丟棄不回顯，且納入 `STRICT_CHALLENGE_OPS`，不得經頂層 `challenge` 洩漏。
4. **模組依賴單向與純型別邊界**：
   - `audit-projection.ts` 僅沿用既有的 `../experience/workbook-entries.js` 匯入 `WORKBOOK_SLOTS`，不新增跨模組反向依賴。
   - `apps/pi-extension/` 不匯入 `@ctf/*`；`packages/pi-bridge/` 不匯入任何 `apps/`；`apps/launcher/src/control/types.ts` 維持純型別無執行期程式碼。
5. **失敗封閉（fail closed）與用量真實性**：
   - 摘要請求遇錯誤、空白、僅含 thinking 或 `stopReason === 'length'`（`getSummarizationFailure` 與 `requireSummaryText`）時，一律不寫摘要、不落回 Pi 預設壓縮、登記 `pendingFailure = 'compaction'`，失敗請求的用量仍照實入帳；缺值記 `unavailable`，不以 0 或估算代替。
6. **零基線放寬與產品資產隔離**：
   - 不調高 `docs-lint`、`repo-boundaries`、工具描述上限或角色檔位元組上限；不更動 `product/` 角色提示詞與 Skill 資產；`COMPACTION_RETENTION_RULES` 不含單題內容、不新增範本標題、不含 `Additional Context` 字樣。

## 3. 精確改動清單

### 3.1 `apps/launcher/src/control/types.ts`、`solver-lifecycle.ts`、`control-facts.ts`

#### 型別與簽章

- `types.ts`：`SolverCheckpoint` 新增選填欄位 `satisfied?: { reason: 'post_compaction'; at: number }`，並更新註解：`due` 保留第一個原因，但 `post_compaction` 可因成功工作簿寫入而解除並留下 `satisfied` 供交回事實使用；其餘原因仍不可逆。
- `solver-lifecycle.ts` 維持公開簽章不變：
  ```ts
  noteWorkbookWrite(ref: string, slot: WorkbookSlot): void
  ```
- `control-facts.ts` 僅更新註解：交回事實的 `checkpointReason` 來源包含 due 或已解除且無新實驗的 `post_compaction`。

#### `noteWorkbookWrite` 精確狀態轉移

`noteWorkbookWrite(ref, slot)` 依序執行：

1. 取得 `cadence = this.cadenceFor(ref)`；若為 `undefined`（非 `domain-solver` 或未知 `ref`）直接返回。
2. 沿用既有節奏更新（不論 execution 狀態或 closure 狀態，保持 V25／V26 契約不變）：
   - `cadence.hasWorkbookWrite = true`
   - `cadence.experimentsSinceWorkbook = 0`
   - 若 `slot === 'hypotheses'`：`cadence.hasHypothesisWrite = true`、`cadence.experimentsSinceHypothesis = 0`
3. 唯讀查詢（**不得**呼叫 `checkpointFor(ref)`，避免未配置檢查點時建立狀態）：
   - `const execution = this.deps.dispatch().executionView.get(ref);`
   - `const checkpoint = this.solverCheckpoints.get(ref);`
4. 守衛條件——以下任一成立即返回，不動 `checkpoint` 亦不寫審計：
   - `execution?.state !== 'running'`（涵蓋 `starting`、`completed`、`failed`、`cancelled` 或找不到 execution）
   - `this.solverClosures.get(ref)?.state === 'closure'`（已進入單向 closure，不論由哪一種 trigger 進入）
   - `checkpoint?.due?.reason !== 'post_compaction'`（涵蓋無 `due`，以及 `turn_wall_clock`、`turn_model_calls`、`heavy_reasoning_streak`、`heavy_reasoning_total_ms`）
5. 解除 `post_compaction` 檢查點並記錄審計：
   - 先快照解除前事實：`reason = checkpoint.due.reason`（必為 `'post_compaction'`）、`wasPresented = checkpoint.presented !== undefined`、`graceCallsUsed = checkpoint.graceCallsUsed`。
   - 狀態轉移：
     - `checkpoint.due = undefined`
     - `checkpoint.presented = undefined`
     - `checkpoint.graceCallsUsed = 0`
     - `checkpoint.satisfied = { reason: 'post_compaction', at: Date.now() }`
     - `checkpoint.lastEvaluatedCompactions` **保持不變**（維持已評估的確認壓縮數，防止同一次壓縮在後續評估重觸發）。
   - 寫入審計：
     ```ts
     this.deps.audit.record(execution.childID ?? execution.parent, 'solver.checkpoint.satisfied', true, undefined, {
       ...(execution.challengeId !== undefined ? { challengeId: execution.challengeId } : {}),
       execution: execution.ref,
       reason,
       slot,
       wasPresented,
       graceCallsUsed
     });
     ```

#### `evaluateSolverCheckpoint` 與 `handoverFacts`

- 當 `evaluateSolverCheckpoint` 首次設定新的 `checkpoint.due` 時，清除舊的 `checkpoint.satisfied = undefined`（新 due 取代舊的已解除事實）。
- 當 `noteSettledExperiment` 對具 `cadence` 且仍在執行（`execution.state === 'running'`）的 domain-solver execution 結算實驗（`experimentsSinceWorkbook++`）時，同時清除該 ref 的 `checkpoint.satisfied = undefined`；因此解除後做過實驗再寫工作簿也不會使舊事實復活，晚到的實驗與工作簿寫入也不能改寫已結束 execution 的交回事實。
- `handoverFacts(ref)` 的 `checkpointReason` 計算：
  ```ts
  const checkpoint = this.solverCheckpoints.get(ref);
  const cadence = this.solverCadences.get(ref);
  const satisfied = checkpoint?.satisfied?.reason === 'post_compaction'
    && this.solverClosures.get(ref)?.state !== 'closure';
  return {
    checkpointReason: checkpoint?.due?.reason ?? (satisfied ? 'post_compaction' : undefined),
    heavyReasoningSteps: this.confirmedHeavySteps(ref).length,
    ...(solver ? { experimentsSinceHypothesis: cadence?.experimentsSinceHypothesis ?? 0, hypothesisWritten: cadence?.hasHypothesisWrite ?? false } : {})
  };
  ```
  優先序：目前 `due.reason` > 已解除且 `satisfied` 仍在且未進 closure 的 `post_compaction` > `undefined`。`display.ts` 的封閉詞彙已含 `post_compaction`，不需改。

#### 狀態邊界對照表

| 寫入工作簿時的狀態 | `cadence` 更新 | `due`／`presented`／`graceCallsUsed` | `lastEvaluatedCompactions`／`satisfied` | `solver.checkpoint.satisfied` | 後續投影與交回事實 |
| --- | --- | --- | --- | --- | --- |
| `post_compaction` due、未 `presented`、`running`、非 closure | 重置 | 清空／清空／歸 0 | 保持原值／設為 `{ reason: 'post_compaction', at }` | 寫入（`wasPresented: false, graceCallsUsed: 0`） | 若上版投影含 `checkpoint`，下版強制 `mode: 'full'` 且無 `state.checkpoint`；舊 `pendingContext` 即使帶舊 checkpoint delivery，因 `due` 已清，下一次 `admitSolverCheckpoint` 不記 `presented`。 |
| `post_compaction` due、已 `presented`、`graceCallsUsed = 0` 或 `> 0`、`running`、非 closure | 重置 | 清空／清空／歸 0 | 保持原值／設為 `{ reason: 'post_compaction', at }` | 寫入（`wasPresented: true, graceCallsUsed: N`） | 同上；後續 primary 呼叫不扣寬限、不升級 closure。 |
| `post_compaction` due、未配置 `solverCheckpointGraceCalls`（純軟提醒）、`running`、非 closure | 重置 | 清空／清空／歸 0 | 保持原值／設為 `{ reason: 'post_compaction', at }` | 寫入（`wasPresented: B, graceCallsUsed: 0`） | 解除軟提醒並強制 full 投影清除 `state.checkpoint`。 |
| `post_compaction` 解除後，尚無新壓縮但已有新實驗 | 新實驗累加 | 維持空 | 保持原值／清除 `satisfied` | 不重寫 | `facts.compactions === lastEvaluatedCompactions`，`newCompaction` 為 `false`，不重觸發；交回事實不再回傳 `post_compaction`，之後再寫工作簿也不會恢復。 |
| `post_compaction` 解除後，有**新確認壓縮**且無新實驗 | `hasWorkbookWrite=true, experiments=0` | 維持空 | 遞增至新壓縮數／保持 | 不寫 | `newCompaction` 為 `true` 但不缺寫入，不觸發。 |
| `post_compaction` 解除後，有新實驗且有**新確認壓縮** | 新實驗 `>= 1` | 重新進入 `post_compaction` due（全新 `presented`/`graceCallsUsed=0`） | 遞增至新壓縮數／清除 `satisfied` | 視下次寫入 | 寫入新的 `solver.checkpoint` 審計，重新走三階段流程。 |
| `post_compaction` 解除當下，其他門檻（如 `turn_model_calls`／`turn_wall_clock`）已達標 | 重置 | 解除後立即於下次 `evaluateSolverCheckpoint` 改由該門檻進入 due | 保持原值／清除 `satisfied` | 先寫一次（針對被滿足的 `post_compaction`） | 不會壓制回合級或重推理護欄；下次投影改帶新 reason 的 `state.checkpoint`。 |
| 非 `post_compaction` due（其餘四種原因） | 重置 | **不變** | 不變／不變 | **不寫** | 維持既有不可逆提醒／寬限／升級語義。 |
| 已進入 `closure`（無論 trigger 是否為 `checkpoint_grace_exhausted`） | 重置 | **不變**（closure 不可逆） | 不變／不變 | **不寫** | `handoverFacts(ref).checkpointReason` 保留 `due.reason`（若有）；不因 satisfied 回退。 |
| execution 已結束（`completed`／`failed`／`cancelled`） | 依既有邏輯更新 | **不變** | 不變／不變 | **不寫** | `handoverFacts(ref).checkpointReason` 不受晚到呼叫改寫。 |

#### 交回事實對照表

| 交回時狀態 | `handoverFacts(ref).checkpointReason` |
| --- | --- |
| `post_compaction` due 存在 | `'post_compaction'`（或既有 due reason） |
| `post_compaction` 已解除、`satisfied` 仍在、未進 closure | `'post_compaction'`（保留正常軟交接事實，修正審計 B1） |
| `post_compaction` 已解除、之後有新實驗（`satisfied` 已清除）、未進 closure | `undefined`（即使之後再寫工作簿也不恢復，修正審計 N-1） |
| `post_compaction` 已解除，之後有新的 `turn_model_calls`／`turn_wall_clock` 等 due | 新 `due.reason` |
| `post_compaction` 已解除，之後進入 closure（任何 trigger） | `undefined`（除非另有 due；closure 不當成正常軟交接） |

#### 投影成本與已知取捨（審計 M2）

`checkpoint` 由有到無無法用既有 delta 表達，[`investigation.ts`](../../../apps/launcher/src/control/context/investigation.ts) 已強制退回 `mode: 'full'`；合成 fixture 量測寫入後下一次投影由 delta 1,791 B 變為 full 4,789 B，真實 re-anchor 中位數 47,631 B（其中 skill references 約 19,741 B 不隨本次重送）。接受此一次性成本：原路徑多數會進 closure 同樣觸發 full，改動後僅在未進 closure 的解除多一次 full 投影，換得不再被 `post_compaction` 鎖死；本包不改 delta 協議以表達欄位移除，避免擴大契約面。

#### 錯誤語義與相鄰元件確認（無須改檔）

- `noteWorkbookWrite` 為同步內部狀態機方法，不拋例外；無效或已拒寫的工作簿呼叫不會到達此方法。
- `handoverFacts` 沿用既有查詢方式，不建立 cadence／checkpoint 狀態。
- `apps/launcher/src/control/context/investigation.ts` 的 `base` 條件已包含 `!(visibleBase.state.checkpoint !== undefined && !snapshot.checkpoint)`，無須修改。

---

### 3.2 `apps/launcher/src/progress/audit-projection.ts`

1. **匯入封閉槽位詞彙**（沿用既有檔案匯入路徑）：
   - 從 `../experience/workbook-entries.js` 補匯入 `WORKBOOK_SLOTS`，定義 `const WORKBOOK_SLOT_SET = new Set<string>(WORKBOOK_SLOTS);`。
2. **`STRICT_CHALLENGE_OPS`**：
   - 加入 `'solver.checkpoint.satisfied'`，確保非法 `challengeId` 不會退回原始 `detail` 並洩漏至頂層 `event.challenge`。
3. **`eventKind(op, role)`**：
   - 將 `op === 'solver.checkpoint.satisfied'` 併入 `'budget'` 分支（與 `solver.checkpoint`、`solver.checkpoint.presented` 一致）。
4. **`statusFor(record, result)`**：
   - 沿用預設 `allow === true` → `'observed'`、`allow === false` → `'denied'`，不須另增分支。
5. **`safeDetail(op, raw, redactions)`**：新增 `'solver.checkpoint.satisfied'` 分支，嚴格封閉白名單如下：

| 欄位 | 驗證規則 | 非法值處理 |
| --- | --- | --- |
| `challengeId` | `copyHostIds`（`/^[\w.-]{1,128}$/` + `shortText(..., 128)`） | 省略（且不滲出到頂層 `challenge`） |
| `execution` | `copyHostIds`（`/^[\w.-]{1,128}$/` + `shortText(..., 128)`） | 省略 |
| `reason` | `copyClosed(..., CHECKPOINT_REASONS)` | 省略 |
| `slot` | `copyClosed(..., WORKBOOK_SLOT_SET)` | 省略 |
| `wasPresented` | `typeof detail.wasPresented === 'boolean'` | 省略 |
| `graceCallsUsed` | `copyNumbers(..., ['graceCallsUsed'], isCount)`（非負安全整數） | 省略 |

任何未列於上表的額外鍵一律丟棄，絕不回顯。

6. **`summaryFor(record, facts, redactions)`**：
   - 新增分支（僅讀取已經白名單驗證的 `facts` 欄位）：
     ```ts
     if (record.op === 'solver.checkpoint.satisfied') {
       return `solver checkpoint satisfied: ${String(facts.reason ?? 'observed')}${typeof facts.slot === 'string' ? ` via ${facts.slot}` : ''}`;
     }
     ```
   - 正常案例輸出範例：`solver checkpoint satisfied: post_compaction via facts`；若 `reason`/`slot` 皆非法被濾除，輸出安全固定句：`solver checkpoint satisfied: observed`。

7. **向後相容**：
   - 既有審計事件與未觸發 `solver.checkpoint.satisfied` 的歷史紀錄投影形狀完全不變。
   - `tests/manual/post-fix-verify.py` 對未辨識 `op` 採略過策略，不會破壞既有離線核對腳本。

---

### 3.3 `packages/pi-bridge/src/host-compaction.ts`

#### 新增純函式與 `#summarize` 正規化

1. **新增模組內部純函式**：
   ```ts
   /**
    * 將 Pi 或宿主組出的壓縮準備正規化為單一摘要請求：宿主壓縮後會重新錨定派工原文與完整投影，
    * 不需要 split-turn 第二份回合前段摘要；併入 `messagesToSummarize` 並保留原切點、前次摘要與檔案清單。
    * 不修改傳入物件。沒有任何可摘要訊息時回傳 `undefined`。
    */
   function singleSummaryPreparation(preparation: Preparation): Preparation | undefined {
     const messagesToSummarize = preparation.turnPrefixMessages.length > 0
       ? [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]
       : preparation.messagesToSummarize;
     if (messagesToSummarize.length === 0) return undefined;
     if (!preparation.isSplitTurn && preparation.turnPrefixMessages.length === 0) return preparation;
     return {
       ...preparation,
       messagesToSummarize,
       turnPrefixMessages: [],
       isSplitTurn: false,
     };
   }
   ```
2. **`prepare(branch, tokensBefore, settings)` 維持既有切點計算**（供 `turn_end` 與 `agent_before_settle` 使用），不另改寫；`fileOps` 仍以 `[...messagesToSummarize, ...turnPrefixMessages]` 計算。
3. **三條壓縮路徑統一在 `#summarize` 正規化（只此一處，避免重複）**：
   - 在 `#summarize` 內，呼叫 `const raw = build(); const preparation = raw ? singleSummaryPreparation(raw) : undefined; if (!preparation) return undefined;`。
   - 涵蓋三條路徑：
     - `session_before_compact`：`build = () => event.preparation`（來自 Pi `prepareCompaction()`）；`singleSummaryPreparation` 在不修改 `event.preparation` 的前提下合併 `turnPrefixMessages` 並設 `isSplitTurn: false`、`turnPrefixMessages: []`。
     - `turn_end`：`build = () => this.#midTurnPreparation(event, ctx)` → `prepare(...)` → `singleSummaryPreparation(...)`。
     - `agent_before_settle`：`build = () => prepare(failed.before, projectedTokens(failed.before), this.#options.settings)` → `singleSummaryPreparation(...)`。

#### `Preparation` 各欄位逐項處理契約

| 欄位 | 合併前（split-turn） | 合併後（單一摘要請求） | 依據與效果 |
| --- | --- | --- | --- |
| `messagesToSummarize` | 較早歷史訊息（可能為 `[]`） | `[...messagesToSummarize, ...turnPrefixMessages]`（按時間順序串接） | 單一 `generateSummaryWithUsage` 請求一次涵蓋舊歷史與回合前段；即使原 `messagesToSummarize` 為空，也不再走 Pi 的原字複製 `previousSummary` 退化路徑。 |
| `turnPrefixMessages` | 回合前段訊息 | `[]` | 關閉 Pi `compact()` 的第二份摘要呼叫分支。 |
| `isSplitTurn` | `true` | `false` | 確保 `compact()` 永遠進入單一 `generateSummaryWithUsage` 分支，不附加 `\n\n---\n\n**Turn Context (split turn):**\n\n`。 |
| `firstKeptEntryId` | `cut.firstKeptEntryIndex` 對應 ID | **原樣保留** | 保留區切點完全不變，仍遵守 Pi「不切在 toolResult 中間」規則。 |
| `previousSummary` | 上次壓縮摘要或 `undefined` | **原樣保留** | 存在時走 `UPDATE_SUMMARIZATION_PROMPT` 並帶 `<previous-summary>`，配合保留準則精簡合併；不存在時走 `SUMMARIZATION_PROMPT`。 |
| `fileOps` | 已彙整前次壓縮＋歷史＋回合前段檔案操作 | **原樣保留** | 保留 `prepare()`／Pi `event.preparation` 已彙整的清單。**已知限制（審計 M6）**：Pi 對 `fromHook` 的前次壓縮會略過其檔案清單，宿主壓縮皆為 `fromHook: true`，故 `session_before_compact` 第二次壓縮可能漏前次清單；屬既有行為，本包不修，列於 §5。 |
| `tokensBefore` | 壓縮前估算 token 數 | **原樣保留** | `CompactionEntry.tokensBefore` 口徑不變。 |
| `settings` | `{ enabled: true, reserveTokens, keepRecentTokens }` | **原樣保留** | 不改動門檻與保留量設定。 |

#### 錯誤語義與相容性

- **保留 `requireSummaryText(send)`**：`compact()` 仍會在摘要文字尾端附加 `formatFileOperations(readFiles, modifiedFiles)`，因此必須保留 `requireSummaryText` 擋下空內容、僅 thinking 或全空白回應（僅更新函式註釋，移除 split-turn 標題字樣）。
- **`getSummarizationFailure` 不變**：`stopReason === 'error'` 或 `stopReason === 'length'` 仍於該唯一摘要請求失敗拋錯，進 `#fail()` → `gate.finishCompaction(compactionID, 'failed')` → 上報 `summarization_failed` 與設 `pendingFailure = 'compaction'`（中止除外），且只消耗 1 次 `compaction` 模型呼叫。
- **`singleSummaryPreparation` 回傳 `undefined` 時**：在 `gate.beginCompaction()` 之前返回 `undefined`，不申請准入、不記失敗；`session_before_compact` 維持 `{ cancel: true }`，`turn_end`／`agent_before_settle` 維持返回 `undefined`。
- **`HostCompaction` 對外簽章與 `HostCompactionOptions`／`HostCompactionSettings`**：完全不變。

---

### 3.4 `apps/pi-extension/src/context-feed.ts`

#### `COMPACTION_RETENTION_RULES` 精確文字

保留既有前三行一字不改，新增第四行 4,000-token 軟上限與合併精簡規則（已依審計 B2 修正，不得要求丟棄已否定路線）：

```ts
export const COMPACTION_RETENTION_RULES = [
  'Retention rules from the host for this summary. Put everything into the sections of the template you were given; do not add headings or sections.',
  'Keep, one item per line and only as facts: routes already tried that failed, each with its reason; exact values still needed (identifiers, offsets, hashes, parameters, commands); artifact refs; workbook entry ids; jobs not yet finished (job id and purpose).',
  'State uncertainty plainly. Do not invent results.',
  'Keep the entire summary under 4,000 tokens. When updating a longer previous summary, consolidate and drop superseded progress narration instead of copying it verbatim, but never drop failed routes with their reasons, still-needed exact values, artifact refs, workbook entry ids, or unfinished jobs.'
].join('\n');
```

#### 適用範圍與相容性

- **適用範圍**：經 `apps/pi-extension/src/compaction-port.ts` 串接至 `prepareCompaction()` 回傳的 `instructions`，再由 `HostCompaction.#summarize` 傳入 Pi 公開 `compact()` 的 `customInstructions`（對應 `Additional focus:` 區段），涵蓋所有三條宿主壓縮路徑（`session_before_compact`、`turn_end`、`agent_before_settle`）與所有啟用上下文的會話角色（題後學習 Worker 不執行壓縮，不受影響）。
- **結構與安全檢查**：
  - 保留原三行全部字句，且第 4 行不得把失敗路線歸類為可丟棄細節。
  - 未新增任何標題或章節，維持「只填入既有範本段落」約束。
  - 不含 `Additional Context` 字樣，不含任何單題資訊。
  - 不影響工具描述位元組預算（`DESCRIPTION_BUDGET`）與 `product/` 角色提示詞位元組預算。
- **對既有凍結測試的影響**：
  - [`tests/contract/pi-extension.test.ts`](../../../tests/contract/pi-extension.test.ts) 的 `FROZEN_RETENTION_RULES` 常數與 `expect(COMPACTION_RETENTION_RULES).toBe(FROZEN_RETENTION_RULES)` 斷言會隨本次規則更新同步更新為上述四行定稿文字。
- **上限說明**：4,000 tokens 為提示層軟上限（不收緊摘要請求 `maxTokens`，避免截斷觸發 `getSummarizationFailure` 造成壓縮失敗），不宣稱機械上界。

---

### 3.5 受影響文件與註解同步（審計 M5／N3）

1. [`config/README.md`](../../../config/README.md)（B 級路徑）：
   - `eval-current` 校準段（約 L40）：「寫入工作簿不會重置寬限」改為說明 `post_compaction` 會因成功寫入工作簿而解除（不再消耗寬限），其餘檢查點原因維持原規則。
   - 「軟檢查點交接」節（約 L115）與表格 `solverCheckpointOnCompactionWithoutWorkbook` 列：補記落盤解除、`handoverFacts` 在已解除且未進 closure 時保留 `checkpoint=post_compaction` 事實，以及 `solver.checkpoint.satisfied` 審計事件。
   - 審計事件列表（約 L128）加入 `solver.checkpoint.satisfied`。
2. [`config/release-profile.schema.json`](../../../config/release-profile.schema.json)（B 級路徑）：更新 `solverCheckpointOnCompactionWithoutWorkbook` 與 `solverCheckpointGraceCalls` 的 description，補記 `post_compaction` 在成功工作簿寫入且未進 closure 時解除（其餘原因維持不可逆）。
3. [`docs/superpowers/specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md`](../../../docs/superpowers/specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md) §3：在既有版本註記後新增一行 `> 版本註記（2026-12-27）：...`，說明僅 `post_compaction` 可由成功工作簿寫入解除並記錄 `solver.checkpoint.satisfied`；其餘原因與單向 closure 不變；不重寫歷史正文。
4. [`apps/launcher/src/control/types.ts`](../../../apps/launcher/src/control/types.ts)：更新 `SolverCheckpoint` 註解並新增 `satisfied` 欄位（見 §3.1）。
5. [`apps/launcher/src/control/control-facts.ts`](../../../apps/launcher/src/control/control-facts.ts)：更新 hand-over facts 註解。
6. [`apps/launcher/src/control/solver-lifecycle.ts`](../../../apps/launcher/src/control/solver-lifecycle.ts)：更新 `evaluateSolverCheckpoint`（「commits `due` once」）與 `noteWorkbookWrite` 的過期註解，反映 `post_compaction` 可由落盤解除。
7. [`tests/manual/auto-compaction-probe.ts`](../../../tests/manual/auto-compaction-probe.ts)：更新「A split turn may ask for two summaries」註解為單一摘要請求語義（僅註解，不改探針邏輯）。
8. [`docs/superpowers/README.md`](../../../docs/superpowers/README.md)：更新本規格索引列標題與狀態文字為單次化及軟上限，並於收尾回寫驗收結果。

## 4. 無模型驗證計畫

所有驗證皆在無模型、無容器、無外部連線的本地確定性測試環境執行。測試以失敗模式去重，不重複既有保障（審計 N2）。

### 4.1 既有契約測試須改寫清單（含獨立期望值）

| 檔案 | 既有案例 | 改寫原因 | 改寫後的獨立期望值 |
| --- | --- | --- | --- |
| [`tests/contract/pi-provider-gate.test.ts`](../../../tests/contract/pi-provider-gate.test.ts) | `HostCompaction：session.compact 路徑` → `切在回合中途時分別摘要歷史與回合前段，兩個請求同一 compactionID` | 原測試鎖定 split-turn 雙摘要與 `**Turn Context (split turn):**` 標記，屬本工作包明定取代之設計方向錯誤。 | 同樣建構 `isSplitTurn === true` 情境（`twoTurns` + `toolReply(100)` + `keepRecentTokens: 1`）呼叫 `session.compact('custom focus')`：<br>1. `summaryCalls(t.script.calls)` 長度為 **`1`**（非 2）；<br>2. `gate.ledger.requests` 中 `requestKind === 'compaction'` 僅 **1** 筆且共用唯一 `compactionID`；<br>3. 該唯一請求的 `context.messages` 同時包含先前歷史（`first ...`、`first answer`）、回合前段（`second ...`）、保留指令與 `'custom focus'`；<br>4. 寫入的 `CompactionEntry.summary` 含 `'SUMMARY'`、**不含** `'**Turn Context (split turn):**'`，且保留原本的 `firstKeptEntryId`。 |
| [`tests/contract/pi-provider-gate.test.ts`](../../../tests/contract/pi-provider-gate.test.ts) | `HostCompaction：session.compact 路徑` → `split turn 的%s空白：整次壓縮失敗，標題與檔案清單不能充當摘要` | split-turn 不再有第 2 個回合前段摘要請求。 | 改為測試 split-turn 情境下唯一摘要回應為空白（`' '`）、空內容（`[]`）或僅 thinking：<br>1. `session.compact()` 以 `'Compaction cancelled'` 拒絕；<br>2. `summaryCalls(t.script.calls)` 長度為 **`1`**；<br>3. `t.compactions()` 為 `[]`（檔案清單不能充當摘要）；<br>4. 上報 `{ status: 'failed', errorName: 'summarization_failed' }` 且 `pending === 'compaction'`。 |
| [`tests/contract/pi-extension.test.ts`](../../../tests/contract/pi-extension.test.ts) | `WP-3 工具註冊與參數契約` → `FROZEN_RETENTION_RULES` 與 `expect(COMPACTION_RETENTION_RULES).toBe(FROZEN_RETENTION_RULES)` | 規則正文新增第 4 行 4,000-token 軟上限與合併精簡條款。 | 更新 `FROZEN_RETENTION_RULES` 為 §3.4 的完整四行定稿文字；驗證 `COMPACTION_RETENTION_RULES === FROZEN_RETENTION_RULES`，且 `COMPACTION_RETENTION_RULES` 不含 `'Additional Context'`。 |

### 4.2 新增與擴充案例矩陣

#### A. [`tests/contract/solver-lifecycle.test.ts`](../../../tests/contract/solver-lifecycle.test.ts)（`SolverLifecycle` 單元狀態機）

1. **原始失敗反例（`post_compaction` 寬限期內落盤）**：
   - 配置 `solverCheckpointOnCompactionWithoutWorkbook: true, solverCheckpointGraceCalls: 2`。
   - 確認壓縮 1 → `post_compaction` due → primary 呈現（`presented`）→ 再經 1 次 primary（`graceCallsUsed === 1`）→ 呼叫 `noteWorkbookWrite(execution.ref, 'facts')`：
   - 預期：`solver.checkpoint.satisfied` 記錄 1 筆 `{ challengeId: 'X', execution: execution.ref, reason: 'post_compaction', slot: 'facts', wasPresented: true, graceCallsUsed: 1 }`；`contextSnapshot(binding).checkpoint` 為 `undefined`；後續再進行 3 次 primary 呼叫仍維持 `exploration`、無 `solver.closure`；`handoverFacts(execution.ref).checkpointReason === 'post_compaction'`（未再做實驗且未進 closure）。
2. **邊界：`due` 尚未 `presented` 即落盤**：
   - `post_compaction` due 後未經 `presented` 直接呼叫 `noteWorkbookWrite(execution.ref, 'hypotheses')`：
   - 預期：記錄 `solver.checkpoint.satisfied`（`wasPresented: false, graceCallsUsed: 0, slot: 'hypotheses'`）；之後即使帶舊 checkpoint delivery 呼叫 `admitSolverCheckpoint`，不記 `solver.checkpoint.presented`、不扣寬限。
3. **邊界：slot 原樣傳遞與純軟提醒模式**：
   - 以 `facts` 與 `hypotheses` 兩例驗證 `solver.checkpoint.satisfied` 的 `slot` 原樣對應（其餘 slot 的原樣傳遞已由 `process-recorder.test.ts` 保障）；未配置 `solverCheckpointGraceCalls` 的純軟提醒模式下，落盤解除後 `contextSnapshot(binding).checkpoint` 為 `undefined`。
4. **邊界：`lastEvaluatedCompactions` 保留與新壓縮再觸發（審計 N-2 修正順序）**：
   - 解除壓縮 #1 的 `post_compaction` 後：
     - 無新實驗直接確認壓縮 #2 → `contextSnapshot` 仍無 checkpoint（`newCompaction` 已評估但無實驗，不觸發）。
     - 結算 1 次實驗（不新增壓縮）→ `contextSnapshot` 仍無 checkpoint（不重觸發舊壓縮）；`handoverFacts` 不再回傳 `post_compaction`。
     - 再確認壓縮 #3 → 再次觸發 `solver.checkpoint`（`reason: 'post_compaction'`、`compactions: 3`、`experimentsSinceWorkbook: 1`），`grace_calls_remaining` 從完整寬限重計，且新 due 清除舊 `satisfied`。
5. **邊界：解除當下其他門檻已達標**：
   - 配置 `solverCheckpointOnCompactionWithoutWorkbook: true, solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1`。
   - 第 1 次 primary 確認壓縮觸發 `post_compaction` → 第 2 次 primary 令 `primaryCalls === 2`（此時因已 due 尚未改寫原因）→ `noteWorkbookWrite(ref, 'facts')` 解除 `post_compaction` → 下次 `contextSnapshot`：
   - 預期：先有 1 筆 `solver.checkpoint.satisfied`（`reason: 'post_compaction'`），隨後 `contextSnapshot` 立即以 `reason: 'turn_model_calls'` 觸發新的 `solver.checkpoint` 與 `state.checkpoint`，未被壓制。
6. **邊界：非 `post_compaction` 原因、已進 closure、execution 已結束**：
   - `turn_model_calls`、`turn_wall_clock`、`heavy_reasoning_streak`、`heavy_reasoning_total_ms` 四種原因 due 時呼叫 `noteWorkbookWrite`：`due`／`presented`／`graceCallsUsed` 不變、無 `solver.checkpoint.satisfied`、寬限耗盡仍升級 closure。
   - `post_compaction` 寬限耗盡進入 `checkpoint_grace_exhausted` closure 後，或因 `stagnation`／`time_reserve` 進入 closure 後，呼叫 `noteWorkbookWrite`：closure 不反轉、無 `solver.checkpoint.satisfied`、`handoverFacts(ref).checkpointReason` 保留原值或為 `undefined`（不因 satisfied 回退）。
   - `execution.state = 'completed'` 後呼叫 `noteWorkbookWrite`：無 `solver.checkpoint.satisfied`、`handoverFacts(ref).checkpointReason` 維持原值。
7. **邊界：交回事實三態與 `satisfied` 防復活（審計 B1／N-1）**：
   - 解除後立即交回（未進 closure）：`handoverFacts(ref).checkpointReason === 'post_compaction'`，`syncText`／`completionText` 顯示 `checkpoint=post_compaction`。
   - 解除後再結算 1 次實驗才交回：`handoverFacts(ref).checkpointReason === undefined`，顯示行無 `checkpoint=`；若實驗後再寫一次工作簿才交回，仍為 `undefined`（`satisfied` 已被實驗清除，不復活）。
   - 解除後進入 closure 才交回：`handoverFacts(ref).checkpointReason === undefined`（除非另有 due），不當成正常軟交接。

#### B. [`tests/contract/checkpoint-and-heavy-reasoning.test.ts`](../../../tests/contract/checkpoint-and-heavy-reasoning.test.ts)（整合、投影與審計白名單）

1. **端到端落盤解除與 `delta → full` 投影轉換**：
   - 配置 `solverCheckpointOnCompactionWithoutWorkbook: true, solverCheckpointGraceCalls: 1`。
   - 確認壓縮 → `post_compaction` due → `project('sx')` 取得含 `state.checkpoint` 的版本 `v1` → primary 攜帶 `v1` 記錄 `presented` → `note('sx', 'synthetic fact')` 成功寫入工作簿 → `project('sx', v1)`：
   - 預期：審計含 `solver.checkpoint.satisfied`（`slot: 'facts', wasPresented: true, graceCallsUsed: 0`）；`project('sx', v1)` 強制 `mode === 'full'` 且 `payload.state` 不含 `checkpoint`；後續多次 primary 呼叫與 `before('sx', 'job.run')` 均放行且無 `solver.closure`；`decisionFacts(ref)` 含 `checkpointReason: 'post_compaction'`（解除後立即交回，修正審計 B1）；再做一次實驗後 `decisionFacts(ref)` 不再含 `checkpointReason`。
2. **反例保障：未寫工作簿、拒寫、重播與他角色寫入不解除**：
   - `post_compaction` 已 `presented` 後，依序發生失敗 `recon.note`、重播同一 `callID` 的舊 `recon.note`、其他角色 `sr` 寫入工作簿 → checkpoint 仍 due，寬限用盡後照常升級 `checkpoint_grace_exhausted` closure 且 `closuresSinceReview` 計入 1 次。
3. **邊界：已 `prepared` 但未 `presented` 即寫工作簿**：
   - `post_compaction` due → `project('sx')` 取得帶 `checkpoint` 的 `delivery` → `note('sx', 'synthetic fact')` → primary 攜帶該舊 `delivery`：
   - 預期：`solver.checkpoint.satisfied` 的 `wasPresented === false`，且 `solver.checkpoint.presented` 維持空陣列。
4. **審計投影封閉白名單（`audit-projection.ts`）**：
   - 正向：`projectAudit` 投影 `solver.checkpoint.satisfied` 合法 detail（含多餘欄位 `text: MARKER`），預期 `kind === 'budget'`、`status === 'observed'`、`challenge === 'X'`、`facts` 精確等於 6 個白名單欄位（無 `text`）、`summary === 'solver checkpoint satisfied: post_compaction via facts'`。
   - 負向：將 `solver.checkpoint.satisfied` 加入既有的非法值迴圈（非法 `challengeId`、`execution`、`reason`、`slot`、`wasPresented: 'true'`、`graceCallsUsed: -1`／`1.5`），預期序列化結果不含 `MARKER`、無頂層 `challenge`（`STRICT_CHALLENGE_OPS` 生效）、無 `facts`，`summary === 'solver checkpoint satisfied: observed'`。

#### C. [`tests/contract/pi-provider-gate.test.ts`](../../../tests/contract/pi-provider-gate.test.ts)（三條壓縮路徑與 split-turn 合併）

1. **`session_before_compact` 路徑**：
   - 上述改寫後的 split-turn 正向與空白失敗案例；另驗證 `event.preparation` 未被原地變更，且跨歷史與回合前段的 `read`／`write`／`edit` 工具呼叫完整保留於 `CompactionEntry.details`（`readFiles`／`modifiedFiles`；不重複既有 `length` 截斷參數化案例）。
   - 驗證一般非 split-turn 壓縮維持單次摘要請求、原 `firstKeptEntryId` 與原有行為不變。
2. **`turn_end` 路徑（split-turn）**：
   - 長回合中途達門檻且切點落在工具呼叫回合內：驗證 `summaryCalls` 長度為 **`1`**、唯一 `compactionID` 僅 1 筆 `requestKind === 'compaction'` 請求、該請求正文涵蓋先前歷史與當前回合前段、寫入的 `summary` 不含 `'**Turn Context (split turn):**'`、後續主請求看到摘要並完成回合。
3. **`agent_before_settle`（overflow 恢復）路徑（split-turn）**：
   - 建構 overflow 發生於多步回合中途（`failed.before` 觸發 split-turn cut point）：驗證恢復壓縮僅送 **`1`** 次摘要請求、唯一 `compactionID`、寫入的 `summary` 不含 `'**Turn Context (split turn):**'`、移除失敗回應並成功續跑。
4. **同一長回合內連續兩次壓縮（觸發 Pi 退化分支，審計 M4／N-3）**：
   - 首次切點須使保留段恰好從該回合的 user（或其他回合起始）訊息開始，第二次再切進同一回合，才符合 `isSplitTurn === true && turnPrefixMessages.length > 0 && messagesToSummarize.length === 0`（原碼會原字複製 `previousSummary` 並附加 `**Turn Context (split turn):**`）；若首次切在回合中途，保留段從 assistant 開始，第二次會得到 `isSplitTurn=false`，測不到此退化分支。測試須先斷言第二次摘要請求確實帶 `<previous-summary>` 與當前回合前段訊息（原碼在此情境不會帶 `<previous-summary>` 而是走回合前段摘要模板）。
   - 預期：第二次壓縮僅發 **`1`** 次摘要請求；該請求正文同時含 `<previous-summary>` 內的第一次摘要與當前回合前段訊息（不再原字複製並附加 split 標記）；新摘要寫入且不含 split-turn 標記。

#### D. [`tests/contract/pi-extension.test.ts`](../../../tests/contract/pi-extension.test.ts)（保留準則送達與邊界揭露）

1. `FROZEN_RETENTION_RULES` 精確等於 `COMPACTION_RETENTION_RULES`（已涵蓋四行文字；不另重複子字串斷言），並斷言不含 `'Additional Context'`。
2. 在既有 `WP-3 真實 Pi AgentSession（腳本化供應商）` → `宿主壓縮經本套件 port` 測試中，補充斷言：`summaries` 長度為 `1`，且 `requestText(summaries[0]!.context)` 同時包含 `[COMPACTING PROJECTION]`、`Retention rules from the host` 與 `under 4,000 tokens`。
3. **無模型驗證邊界明示**：本套件的無模型測試僅驗證 `COMPACTION_RETENTION_RULES` 的 4,000-token 軟上限指令確實經由 `prepareCompaction` 與 Pi `compact()` 送達外發摘要請求；**不證明**真實模型在長會話反覆壓縮時對上限的遵循程度、實際摘要 token 分佈下降幅度、壓縮頻率變化或解題率收益，該等效果須待另行授權的真實 run 觀察。

#### E. 全量本地驗收命令

實作完成後以倉庫統一驗收命令驗證：`npm run check`（涵蓋 `typecheck`、`build` 與全套 `vitest`，含 `docs-lint.test.ts` 與 `repo-boundaries.test.ts`）。

## 5. 已知限制與非目標

### 已知限制

1. **角色文字落差**：`product/pi/agents/domain-solver.md` 與 `coordinator.md` 仍以 `state.checkpoint.due`／`checkpoint=` 描述軟交接；本包不改產品角色文字，Coordinator 端以 `handoverFacts` 在無新實驗且未進 closure 時保留 `post_compaction` 事實行承接（見 §3.1）。
2. **`fileOps` 前次清單**：Pi 對 `fromHook` 前次壓縮略過其檔案清單；宿主壓縮皆 `fromHook: true`，第二次 `session_before_compact` 可能漏前次清單，屬既有行為不在本包修。
3. **4,000-token 軟上限**：只透過摘要指令送達，沒有機械截斷或強制重寫；真實模型遵循度未驗證。
4. **投影成本**：`checkpoint` 消失時強制 full 投影，成本與取捨見 §3.1。
5. **非 `post_compaction` 檢查點**：`turn_wall_clock`、`turn_model_calls`、`heavy_reasoning_streak`、`heavy_reasoning_total_ms` 維持不可逆寬限與 closure 升級。
6. **合併後單次摘要輸入變大**：歷史與回合前段都很長時（最可能出現在 overflow 恢復路徑），原本分兩次送出的內容現在合成一個摘要請求；Pi 會把每筆工具結果截到 2,000 字元，若請求仍失敗會走既有失敗封閉；真實 run 需一併觀察 `summarization_failed` 次數。

### 真實 run 觀測與退回 Step 0 條件

後續若有授權的真實 Pi run，使用既有結構化欄位觀測：

- 每次壓縮的摘要文字 tokens：`gate-ledger.json`／`model-calls.json` 中 compaction 請求的 `usage.output - usage.reasoning`（缺值記 `unavailable`，不以 0 代替）。
- 同一 `compactionID` 的 `requestKind === 'compaction'` 請求數（應為 1）。
- `solver.checkpoint.satisfied` 次數、`post_compaction` 寬限後 `solver.closure` 次數、寬限期內成功工作簿寫入比例。
- `summarization_failed` 次數（合併後單次摘要輸入變大的失敗訊號）。
- 壓縮後首個 primary 請求的 prompt tokens。

退回 Step 0 條件（不得只調高 4,000 或疊加提示）：

1. 同一 `compactionID` 仍出現多於 1 個 compaction 請求（表示合併失效）。
2. 摘要文字中位數／p90／最大 tokens 未下降，或 ≥10k tokens 的摘要再次持續出現。
3. 同一次 `post_compaction` 的 `due` 在已有成功工作簿寫入後，仍因該次 `checkpoint_grace_exhausted` 進入 closure（表示解除路徑失效；不含寫入後又做實驗、再經新壓縮重新 `due` 的正常情況）。

### Non-Goals

1. **不調整任何預算或壓縮數值參數**：不修改 `reserveRatio`（0.25）、`keepRecentTokens`（15,000）、`solverCheckpointGraceCalls`、既有 `config/release-profile.*.json` 數值或模型設定。
2. **不改動壓縮後重錨與協議前提**：不縮減 re-anchor 完整投影、不停止壓縮後重送 skill references、不移除 DeepSeek 工具歷史 `reasoning_content` replay（維持 [V20 §1、§4.2](2026-12-22-design-v20-context-compaction.md) 前提）。
3. **不以收緊摘要請求 `maxTokens` 硬截斷摘要**：避免撞上 Pi `getSummarizationFailure` 的 `stopReason === 'length'` 失敗規則。
4. **不修改產品運行資產**：不修改 `product/` 下的 `AGENTS.md`、角色提示詞（`product/pi/agents/*.md`）或任何 Skill 檔案。
5. **不修改 Pi SDK 或建立 fork**：不 patch `node_modules/@earendil-works/*`。
6. **不解除 `post_compaction` 以外的檢查點，也不改變單向 closure 規則**。
7. **不改動 `tests/manual/post-fix-verify.py` 離線報表統計欄位**：`solver.checkpoint.satisfied` 進離線報表統計列為後續可選項目；本輪僅確認不破壞既有腳本。
8. **不執行真實模型、容器、靶機或求解驗證**：真實模型對軟上限的遵循度與解題表現待另行授權評估。
