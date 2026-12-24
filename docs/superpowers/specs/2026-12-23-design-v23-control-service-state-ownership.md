# V23：ControlService 狀態所有權拆分（行為等價）

**狀態（2026-12-23）：** §7 五項決定已由使用者確認；全部批次與測試、手動腳本整理已完成並驗收，結果見 §9。

範圍是純重構：不改模型可見文字、錯誤碼、audit 形狀與 seq、工具 schema、排序或 fail-closed 行為。基準為 `16ee52b`。數字由 TypeScript AST 統計，不是文字搜尋。

## 1. 現況

| 項目 | 實測 |
| --- | --- |
| `control-service.ts` | 3,342 行；80 個欄位（72 個私有）；194 個方法與 getter |
| `ControlHost` | 90 個成員；12 個消費檔各用 2–39 個，沒有未使用成員 |
| `any` | 0 處。文字搜尋命中的是英文註釋與 `AbortSignal.any`，沒有清理工作 |
| 測試直接存取私有成員 | 43 個檔、410 處、59 個成員；其中 8 個成員被 spy 或整個替換 |

只抽三個狀態機約能移出 850 行方法，facade 仍約 2,350 行。要降到 1,000 行以內，還須移出約 520 行唯讀判斷、約 420 行非同步流程與約 210 行過程記錄。

## 2. 模組與依賴方向

```text
control-service.ts   公開方法、serial()、handle() 分派、准入順序、組裝
   │
   ├─ child-flows.ts        非同步流程：綁定、停止、隔離、喚醒、收取結果（SDK 等待在佇列外）
   ├─ process-recorder.ts   過程記錄、工作簿寫入登記、學習輸入
   ├─ control-facts.ts      唯讀判斷，不持有可變狀態
   ├─ evidence-facts.ts     證據出處、可見性與引用規則（唯讀，control-facts 的下層）
   │
   ├─ resource-ledger.ts    狀態機 2：資源、HTTP、job、產物來源
   │       ↓
   ├─ solver-lifecycle.ts   狀態機 3：closure、檢查點、停滯、回合計數
   │       ↓
   ├─ dispatch-state.ts     狀態機 1：會話、宣告、派單、execution
   │       ↓
   └─ base                  AuditLog、ControlSettings、時間保留計算
```

- 只允許由上往下匯入。同層的 facts、recorder、flows 只能依賴狀態機與 base；`child-flows` 可讀 facts。`evidence-facts` 由 Batch 6 從 `control-facts` 分出：兩者合計約 700 行，且「證據從哪來、誰看得到」與「能不能停、這回合該提醒什麼」是兩個變更原因。
- 三個狀態機的方法全部同步，不得回傳 Promise，也不得持有 SDK client。它們可以保存 Promise 作為登記值（例如 `childStops`），由流程層建立。
- Batch 2 在 `repo-boundaries` 新增匯入方向檢查；這是收緊，不調整基線。

現有呼叫中會形成環的四處，處理如下：

| 現有呼叫 | 處理 |
| --- | --- |
| `settleSync`／`taskEvent` → `executionEnded` → resources、closure | `DispatchState` 建構時注入 `onExecutionEnded`，在原位置同步呼叫，保持原順序 |
| `nativeDispatch` → `reclaimSupersededSolverCallbacks` | 狀態機只回傳被取代的會話 id，由 facade 組成佇列外工作 |
| `registerDispatch` → `cleaningSessions` | 欄位歸 `DispatchState`；它描述會話能否續接 |
| `settleResource` → 停滯與實驗計數 | `ResourceLedger` 直接呼叫下層 `SolverLifecycle`；反向沒有呼叫 |

`admitClosureCall`、`admitStaticAnalystCall`、`checkReconExhausted` 同時碰三個狀態機並會停止子會話，因此准入順序留在 facade，狀態機只回答是否超限。

## 3. 欄位歸屬

| 新擁有者 | 欄位 |
| --- | --- |
| `DispatchState` | `bindings`、`pending`、`declarationRecords`、`syncCalls`、`executions`、`dispatched`、`childStops`、`isolatedChildStops`、`salvageReady`、`salvageDelivered`、`completionReplies`、`cleaningSessions`、`isolationNoticeAckMs` |
| `SolverLifecycle` | `solverClosures`、`solverCheckpoints`、`reasoningSteps`、`recordUpdates`、`reconTurns`、`executionContextPressure`、`contextPressureAudited`、`modelContextLimits`、`settledExperiments`、`lifecycle`、`stopReadinessRecorded`、`skipReviewWithActiveChannels` |
| `ResourceLedger` | `resources`、`resourceTerminalDone`、`outputSources`、`fileSources`、`publishedByExecution`、`explicitPublishedRefs`、`executionTelemetry`、`verificationJobs`、`preparations`、`admittedJobs`、`executionJobs`、`http`、`jars`、`httpLimits`、`httpMonotonicNow`、`httpBuckets`、`httpHopsAdmitted` |
| `ProcessRecorder` | `processFailures`、`pendingSkillCalls`、`handoffExports`、`fixedEpisodes` |
| `AuditLog` | `audit`、`seq`、`startedAt` |
| 模型准入帳（併入 `usage-ledger.ts`） | `usage`、`admissionCaps`、`admissionProjectionBytes`、`usageRecorded` |
| `ControlSettings` | `deployment`、`explicitDeploymentMode`、`disabledRoles` |
| 既有協作者，合成一個唯讀 `collaborators` | `auditView`、`knowledge`（含 `knowledgeFunnelRecorded`）、`skills`、`reachability`、`jobs`、`toolContainers`、`callbacks`、`publications`、`packages`、`completions`、`verificationResults` |
| `child-flows.ts` | `isolationWakeTimeoutMs` |
| `session-roots.ts` | `rootsReady` |
| facade | `options`、`tail`、`stopping`、`context`、`port`（改為窄介面）、`stopReason`、`rootId`、`admitted`、`modelReliability`、`httpLedger`，加上各模組的引用 |

facade 預計剩約 16 個私有欄位。公開的 `bindings`、`audit`、`startedAt` 以同一個物件或值繼續提供，launcher 不需修改。

與任務書不同的歸屬：

- `cleaningSessions` 由狀態機 2 移到 1，消除一條反向依賴。
- `executionJobs` 由 3 移到 2，它與 `admittedJobs` 在同一次准入扣減。
- `stopReadiness`、`coordinatorNoteWarnings`、`decisionFacts`、`hostRoundEnd` 的判斷放入 `control-facts.ts`。它們同時讀三個狀態機；放進 3 會形成 3 → 2 → 3 的環。回合計數本身仍歸 3。
- `solverCheckpoints`、`reasoningSteps`、`recordUpdates` 是 V22 新增欄位，任務書未列，歸 3。

## 4. `serial()` 邊界

現行程式並非所有狀態寫入都在佇列內。以下是必須逐項保持的現況：

| 位置 | 在佇列內 | 在佇列外（同步區段） |
| --- | --- | --- |
| 狀態機 1 | 派單登記、綁定提交、結果結算、`tool.after`、隔離標記 | `stopAll` 先標記全部會話、`revoke`、`bindRoot`、`live()` 過期清除、停止失敗時的保底標記 |
| 狀態機 2 | 資源登記、job 次數扣減 | `settleResource`、HTTP hop 扣減與退還、輸出與產物來源登記、遙測計數 |
| 狀態機 3 | closure 與檢查點判定、`model.call` 計數 | 結算觸發的停滯與實驗計數、發布產物後的 streak 重置、`hostRoundEnd`、`recordStopReadiness` |
| 其他 | `drainRecordUpdates` | 模型事件、`record()`、過程記錄失敗登記 |

佇列外的寫入都是單一同步區段，中間沒有 `await`，在 Node 單執行緒下不會被插入。若改為全部排入 `serial()`，`tool.settled` 會延後到其他工作之後，seq 改變；`stopAll` 也不再能立即拒絕在途呼叫。這違反行為等價。

因此規則定為：

1. 狀態機沒有自己的佇列，不呼叫 `serial()`，方法內沒有 `await`。
2. 每個呼叫點保持目前在佇列內或外的位置，不新增、不移除。
3. 不在佇列內新增 SDK、檔案或網路等待。經驗庫的同步 SQLite 讀寫目前已在佇列內，維持不變。

## 5. 窄介面

```ts
interface AuditSink { record(sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown): number }
interface RunView { readonly options: ControlOptions; readonly stopReason: string | undefined; readonly admitted: number; readonly observed: number }
interface BindingGuard { live(binding: Binding): void }
interface Presentation { cleaner(store?: ExperienceStore): (text: string) => string; contextSettings(): ContextSettings }

interface ContextHost extends RunView, BindingGuard, Presentation { /* 各角色 context 共用；角色專屬成員由各檔 extends 補上 */ }
interface ToolExecutionHost extends AuditSink, RunView, BindingGuard { /* solver-tools：資源結算、HTTP、產物來源 */ }
interface QueueAccess { serial<T>(fn: () => T): Promise<T> }
```

| 介面 | 消費檔 | 目前用到的成員數 |
| --- | --- | --- |
| `ContextHost` 及各角色擴充 | `context/coordinator`、`investigation`、`shared`、`static-analyst`、`reference`、`verifier`、`state` | 14、10、19、10、7、11、2 |
| `ToolExecutionHost` | `tools/solver-tools` | 39 |
| `ProgressHost` | `tools/progress` | 27 |
| `AssignmentHost` | `tools/assignment` | 16 |
| `ExperienceHost`、`HandoffHost` | `tools/experience`、`tools/recon-export` | 11、8 |
| `CompletionHost` | `tools/completion` | 11 |
| `CriticReadHost` | `tools/critic-reader` | 5 |

`serial` 只提供給 `solver-tools` 與 `assignment`。各狀態機抽出後直接實作相應介面。facade 的 `host()` 在 Batch 7 刪除，改為 `control/host-bridge.ts` 的純組裝函式：消費檔若直接拿整個模組，看得到的成員會比窄介面多，所以保留窄介面，只把接線移出 facade。目前測試可在建構後替換成員，窄介面必須維持呼叫當下取值。

## 6. 批次

每批由 `implementer` 實作、不提交；主會話審 diff 並重跑驗收。行數是由方法行數推估，實際以完成後為準。

| Batch | 內容 | facade 預計行數 | 主要風險 |
| --- | --- | --- | --- |
| 1 | 只改測試：修正 §8 的偶發失敗；新增單一私有成員存取 helper，410 處改走 helper；23 個測試檔的 35 處直接建構改走 factory；新增固定情境的 audit 序列基準 | 3,342 | factory 補了預設值會遮住負向測試；建構拒絕類測試只用薄 factory |
| 2 | 窄介面、`AuditLog`、`ControlSettings`、建構參數驗證、匯入方向檢查 | 約 3,190 | 驗證錯誤的先後順序；建構後替換成員 |
| 3 | `DispatchState` 與單元測試 | 約 2,790 | 宣告只消費一次、拒絕先後順序、`stopAll` 先標記 |
| 4 | `SolverLifecycle` 與單元測試 | 約 2,430 | closure 原因的優先序、檢查點寬限、事件只寫一次 |
| 5 | `ResourceLedger` 與單元測試 | 約 2,060 | 結算 seq、hop 退還、`cleanup_unknown` 後的遲到確認 |
| 6 | `EvidenceFacts`、`ControlFacts`、`ProcessRecorder` | 約 1,300 | 投影欄位順序與省略規則 |
| 7 | `child-flows`、`host-bridge`、`collaborators`、`session-roots`、`http-access`、`candidate-readiness`；facade 整理、更新 `run-lifecycle.md` | 850–1,000 | 喚醒與原生通知的競態、停止等待順序 |

Batch 1 先完成，之後狀態搬移只需更新 helper 的對照，不必反覆改 43 個測試檔。大型測試檔去重不碰 `control-service.ts`，在 Batch 7 後獨立進行。

每批驗收（可並行的同時執行，`build` 最後單獨執行）：

```bash
npm run typecheck
npx vitest run --shard=1/3 --poolOptions.forks.minForks=1 --poolOptions.forks.maxForks=3
npx vitest run --shard=2/3 --poolOptions.forks.minForks=1 --poolOptions.forks.maxForks=3
npx vitest run --shard=3/3 --poolOptions.forks.minForks=1 --poolOptions.forks.maxForks=3
python3 -B -I tests/manual/post-fix-verify.py --self-test
npm run build
```

Batch 3、7 另跑 `tests/manual/host-round-probe.ts`（真實引擎、腳本化本機 provider、零真實模型呼叫）。audit 序列基準不同即退回該批，不更新基準。

## 7. 已確認的決定

使用者於 2026-12-23 確認以下五項：

1. `serial()` 規則採 §4：保持每個呼叫點現況，而非全部排入佇列。
2. 接受 §2 另增 `control-facts.ts`、`child-flows.ts`、`process-recorder.ts`。
3. 接受 §3 的歸屬調整。
4. 接受 §8 的偶發失敗修正。
5. §9 的手動腳本處置。

## 8. 測試

目前 `tests/contract` 含 helper 共 95 個檔、50,155 行，11 個檔達 1,000 行。這些大檔除 `run-replay-context-pressure` 外，首個測試都在第 25–151 行，主體是案例與斷言。保留全部斷言時，抽共用 fixture 預計只減約 1,000–1,500 行，不能保證 11 個檔都低於 1,000 行。

基線：`npm run check`（只含 bootstrap 與 contract）首次 1 項失敗、2,755 項通過；`eval-diagnostics` 單獨重跑 3 次通過；拆片重跑 2,756 項全部通過。全倉為 2,798 項。

Batch 1 新增兩份行為基準（`control-behavior-baseline*.json`，20 個情境、74 種 audit op），由 `16ee52b` 的產品程式錄得，沒有更新開關；重構完成後已退役，見 [V24](2026-12-23-design-v24-test-pruning.md)。當時全倉為 2,819 項。

失敗原因是測試與工具不一致。負載下 audit 時戳與模型計時可相差超過 1 ms，`post-fix-verify.py` 會把 `duration_mismatch` 同時記入 `timing`、`lifecycle`、`termination`，而測試只容許它出現在 `timing`。修正方式是讓後兩節略過這個只影響計時的代碼，與既有 `concurrency` 一節相同；測試斷言不變。`lifecycle` 會加總 `durationMs`，修正時須確認該值來自模型計時且不受時戳差影響。

## 9. 手動腳本

共 39 個受版控檔、17,580 行，前五個腳本佔 65%。

| 腳本 | 行數 | 實際用途與引用 | 建議 |
| --- | --- | --- | --- |
| `post-fix-verify.py` | 4,435 | 做題工作流的快照與成效校驗；3 個契約測試使用 | 保留路徑；約 1,300 行自測移到相鄰檔 |
| `capability-v2-check.mts` | 2,876 | 工具映像的離線能力驗收；有契約測試，V3 腳本匯入它 | 保留；與 V3 共用重複的數學、CLI 與容器執行函式 |
| `alibaba-batch-config.py` | 1,929 | 產生評測批次；有契約測試，`config/README.md` 引用 | 保留原位；搬移會使使用者未提交的題目清單引用失效 |
| `capability-v3-l3-tasks.mts` | 1,142 | 合成任務與獨立驗證器；有契約測試 | 保留並抽共用 |
| `fixed-point-harness.mts` 及 records、reviews、cases | 3,278 | 對應設計已暫緩；契約測試仍檢查 cases 與 harness | 本輪保留；刪除須另行同意移除相關斷言 |
| `_candidate_common.py`、`alibaba-eligibility.py` | 743 | 供批次工具使用；前者有契約測試 | 保留；刪除下列腳本後清掉無人使用的函式 |
| `model-reliability-check.mts`、`auto-compaction-probe.ts`、`host-round-probe.ts` | 1,074 | 真實引擎加本機 provider 的驗收探針 | 保留；共用引擎啟動 helper |
| `tool-image-check.mts`、`prefetch-check.mts`、`callback-reachability-check.mts` | 1,017 | 映像、依賴預取與回連的環境驗收 | 保留 |
| `relearn-episodes.ts` | 56 | 契約測試匯入 | 保留 |
| `candidate-baseline.py`、`workbook-run-check.py`、`run-cost-breakdown.py` | 1,030 | 十一月實驗的一次性統計；無程式或測試引用，只有歷史文件以文字提及 | 刪除，以 git 歷史保存 |

不建議本輪移入 `scripts/`：路徑出現在工作流命令、契約測試與歷史證據中，搬移不減少程式量。

## 9. 實際結果與偏差

| 項目 | 基準 `16ee52b` | 完成後 |
| --- | --- | --- |
| `control-service.ts` 行數 | 3,342 | 999 |
| 私有欄位（含建構參數屬性） | 72 | 19 |
| `tests/contract` 中直接建構 `ControlService` | 35 處 | 1 處（薄 factory） |
| `tests/manual` 行數 | 15,768 | 14,475 |

- `repo-boundaries` 新增上限檢查：facade ≤1,000 行、私有欄位 <20。目前只剩 1 行餘量；要加功能時應放進對應模組，不是調高上限。
- `host()` 沒有消失，而是移到 `host-bridge.ts`；理由見 §5。
- 大型測試檔的夾具重複遠少於設計時的估計：5 行以上的重複區塊合計 340 行，不是 1,000–1,500 行。檔案大是因為情境多。只收斂了真正相同的部分（340 → 214），剩餘多為各自寫死的期望值，不應合併。

### 發現但未在本輪修復的缺陷

以下三項已由 [V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3 修正；facade 的行數與欄位上限維持不變，另案檢討。

- **到期的 run 偶爾會記成 `failed`。** `launch/run-loop.ts` 以 `setTimeout` 觸發到期中斷，catch 再用 `Date.now() >= deadlineAt` 判斷原因。計時器依單調時鐘，可能比牆鐘早約 1 ms 觸發（本機 4,000 次量得 120 次），此時原因判為無，走一般錯誤路徑。在 `16ee52b` 上把計時器提早 20 ms 即可穩定重現：`status=failed`、`stopReason=error`、`AbortError`。建議由到期計時器自己記下原因，不再二次比對時鐘。
- `parallel-static-analyst.test.ts` 有一條恆真斷言（`sessionSkillLoads.get('a')?.size ?? 0`），沒有實際檢查 Skill 載入。
- `hasOutstandingWork()` 的 `status` 參數沒有被使用。
