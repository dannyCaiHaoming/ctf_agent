# V18：未解題診斷修復 P0–P5（單模型範圍）

**狀態（2026-12-19）：** 已實作並通過無模型驗收（71 檔／2,256 項；typecheck、build、npm test、post-fix-verify --self-test 全綠）；真實模型收益未驗證。

## 0. 範圍、依據與非目標

- **依據：** [未解題並發診斷與通用優化方向](../analysis/2026-12-19-unsolved-web-batch-diagnosis-and-optimization-directions.md)、[未解題診斷與能力缺口復盤手冊](../../unsolved-challenge-diagnosis-playbook.md)、[多模型開發工作流手冊](../../multi-model-arch-dev-workflow.md)。
- **範圍：** P0 離線 replay 與指標、P1 宿主機械層、P2 流程與角色契約、P3 通用方法卡與 knowledge funnel、P4 同一模型下的 agent 能力、P5 context／輸出長度治理（不含自動 phase compaction 與跨工具 artifact pointer，見下）。
- **先不做多模型：** 不實作多模型競速、多模型 lane、快慢模型分層、跨模型路由或外部模型 provider 接入。
- **明確延後：**
  - 自動 phase compaction（OpenCode v2.5.1 公開 `session.compact` 只實作 bridge 契約與 mock 驗證，不在 launcher 自動觸發；待公開介面能保證完整生命週期與記帳再設計）。
  - 大型 tool output 自動發布 artifact pointer（涉及角色 ACL、來源種類、保存與清理，另案設計；本輪只保留既有分頁與 inline preview 行為）。
  - 跨 family 停滯保底上限（`2 × threshold` 為新策略假設，本輪不引入；只實作 opt-in `family_and_outcome`）。
  - SFT／GRPO／GEPA、live CTF 評測、外部開源專案程式碼整合。
- **不可破壞：** OpenCode 公開 plugin／SDK／server 介面；宿主權威；模型自述不改成功狀態；獨立驗證與可信提交；不調高任何 lint／位元組基線；不寫入單題名稱、端點、套件、payload、flag 或解法。

## 1. Codex 首輪審計吸收表

| 審計項 | 處理方式 |
| --- | --- |
| **MF-01 Stop Gate 未接實際停止點** | 預設只提供唯讀 `stopReadiness` 與非阻擋警告；`enforceStopGate` 為 opt-in，接入 launcher 的 root idle 正常完成判定，使用既有 `session.promptAsync` 做有限次數（`stopGateMaxContinuations`，預設 1）宿主續接；不介入取消、deadline、budget、模型故障、可信完成；`solved`、宿主確認 `target_unreachable`、`time_reserve.active`、Critic 不可派遣、剩餘時間 `< stopGateMinCriticMs` 或 `admitted >= maxModelCalls` 時免檢。**不把「無在途工作」列為免檢**；保留兩次穩定 idle，只在原本即將 `stopAll('completed')` 的分支評估，先處理既有截斷續跑（已達上限的 incomplete 不得被 gate 繞過），送出前重查 stop reason／deadline／tokens／maxModelCalls／Critic enabled／`minDispatchRemainingMs`／outstanding work；gate 次數為 run-wide 硬上限且與 root 截斷續跑分開計數；相同 assistant ID 不重複送，來源未更新時有限退出；多題逐題排除免檢題後聚合一次提示。 |
| **MF-02 Compaction SDK 型別與生命週期** | 只實作 `V2Client.session.compact` 薄封裝，保留實際 `SessionInboxCompaction` 型別與入列識別碼；不自動觸發；不把入列成功當完成；不持 `ControlService` 鎖等待 SDK；文件明記公開介面缺口。 |
| **MF-03 Compaction 記帳** | 本輪不啟用自動 compaction；`model.settled`／`model.usage` 只記一般模型呼叫；保持 `compaction.auto=false`；不把未知用量填 0。 |
| **MF-04 大型 tool output 自動發布** | 完全延後，不實作自動 pointer；不新增一般工具輸出來源種類；不改角色隔離或 `artifact.publish` 契約。 |
| **MF-05 Replay 指標可行性** | 每個指標標 `quality: complete/partial/unavailable`；缺失資料回 `null`，不填 0；舊 run 只驗證可確定重建部分；新增宿主審計欄位後再用合成 fixture 驗證完整能力；不解析自由文字或 transcript。固定六個來源：`state/run.json`、`evidence/completion-results.json`、`evidence/control-audit.json`、`progress.jsonl`、`evidence/model-calls.json`、`evidence/tool-resources.json`。正常停止不論 gate 開關皆產生一次固定欄位 `stop.readiness` snapshot；`skipReviewUsedWithActiveChannels` 在 note 當下記錄；跨事件關聯至少使用 session、callID 與正規化工具名。 |
| **MF-06 Python／TS 整合** | 唯一 replay 實作放在 Python `tests/manual/post-fix-verify.py`（擴充既有 `RunSnapshot`）；不新增重複 TS loader；Vitest 以既有 subprocess 模式驗證 CLI。報表鍵只用固定枚舉與 run ID，不輸出 challenge ID、任意 role 或檔名；未知 role 折疊為 `other`。Knowledge funnel 由 TS 純函式在宿主計算，將固定聚合結果寫入既有 `evidence/control-audit.json` 的 `knowledge.funnel` 事件；Python 只讀該聚合，不重算、不啟動 Node；舊資料缺失回 `unavailable`。`read_run_file()` 額外拒絕解析後落在 transcript／禁止資料區的 symlink，保留普通 diagnostics 相容測試。 |
| **MF-07 Job reserve／單輪限制** | `verificationJobReserve` 採固定保留水位語義：`maxToolJobs` 必須設定，`0 <= reserve < maxToolJobs`；非 verifier 准入 `job.run` 時要求 `admittedJobs < maxToolJobs - reserve`；verifier 可用剩餘（含保留）；不退款、不補充。`solverTurnMaxJobs` 只拒後續 `job.run`，保留 HTTP／callback／workspace，不改 closure 行為；計數依宿主 execution ref，不按 session 累計。新增 fixed denial code 與提示映射。 |
| **MF-08 Channel snapshot 邊界** | 拆兩層：`ChallengeChannelSnapshot`（run／題目資源與可用角色）與 `BindingChannelSnapshot`（當前 session 工具權限與 callback session 槽位）。Callback 狀態使用實際 `unconfigured / prohibited / available`；由 `CallbackManager` 提供唯讀配額投影；`anyActiveObservationChannel` 僅提示，不作硬停止唯一判據。 |
| **MF-09 Post-Critic 覆蓋** | 以逐項 `entry.seq + challenge + reviewed_ids` 判斷覆蓋；每筆 active entry 保留原始 audit seq，逐筆判斷是否存在適用且晚於該筆的覆核；另一筆未涵蓋它的新 Critic note 不得讓它從待覆核集合消失；明列 legacy／triage／stop_review 三種情況下 IDs 缺省、空陣列、指定 IDs 的覆蓋矩陣；保留既有 refutation legacy 行為（含跨題／未指定 challenge 測試）；supersedes 只計終端 active entry，重新開啟不保留舊 blocker；先算完整未覆蓋集合再裁切顯示，closed questions 上限 8 與 readiness 上限 16 共同定義 overflow（超容量不永久阻塞硬閘門）；warnings／readiness／Critic context／Replay 共用同一判定。 |
| **MF-10 ControlDenied 提示與分類** | 更新 `FIXED_HINTS`、`DENIAL_CATEGORY_BY_CODE` 與允許 hint 的 code 清單；不把 blockers 放進 audit `detail` 當模型訊息；`workspace path` 的 archive 中間段提示只由實際 filesystem `walk()` 判定，shape precheck 只做路徑形狀；保留 symlink／越界／未知資源保守拒絕。 |
| **MF-11 Root 續跑與 Child 分類** | Root 未配置 `maxRootContinuations` 時保留 HEAD 行為：僅 `length` 最多連續兩次；顯式配置該欄位時才啟用 `length + missing_text` 合併計數，0 關閉兩者；工具步驟打斷連續計數，保留既有測試。Child 僅把可證明嚴格有序、無 error／tool、空文字、`finish=length` 的中間步降為非終態；時間並列、重複 ID、來源衝突、非 ordinary completion 維持 `unknown`；全空有序序列回最後一筆 `incomplete/length`；不改 `closuresSinceReview`；不得全面拒絕內容完全相同的重複訊息（保留既有冪等測試）。 |
| **MF-12 模型用量與輸出上限** | `ModelCallRecord` 已有 `finish`／`observedUsage`；`summary()` 增加 truncation 統計；`model.usage` 在最終訊息觀測及 RPC 收束後、`progress.finalize()` 前，從最終 snapshot 按 `admitNo` 各寫一次（保留 `model.settled` 即時語義；無法唯一關聯維持 `unavailable`）。`roleMaxOutputTokens` 只能夾緊 admission cap（plugin 取 `min(ev.options.maxTokens ?? admitted, admitted)`）；低上限警告依有效模型設定與角色 override 判斷。`hostProjectionBytes` 只記宿主投影 bytes，不冒充實際 request bytes。 |
| **MF-13 Critic Context 相容** | 保留既有頂層鍵、`method_index`、`web_knowledge_candidates`、`critic_history`、delta／full fallback；抽出共享 challenge facts 組裝與獨立 `prepareCriticContext`，新增選填 `host_facts`（`channels`、`stop_readiness`、`phase`），納入 version digest；1,024 B 為整體上限，確定性裁切並記 omitted。工作簿 12,000 字元與 bytes 口徑分開測試。 |
| **MF-14 Stagnation 分桶** | 新增 opt-in `stagnationMode='family_and_outcome'`；在工具註冊時由宿主計算有界 `familyFingerprint`（hash，不寫原始參數或 family key）；保留既有 `outcomeFingerprint`；主 streak 以 family+outcome 計；沿用 `resetFloor`、註冊順序、gap-free settled buffer、break／cleanup_unknown／失敗／晚到結果／execution 結束的既有重置語義；ledger 僅描述性統計，closure 仍由 ControlService 權威決定。 |
| **MF-15 Static Analyst 提醒時序** | 提醒語義改為「下一個可准入呼叫是最後一次」（`maxModelCalls - turn.modelCalls` 計算），納入 context version、base、delta 與 full；無新 `context.prepare` 時為 best-effort；測試 `max=1`、retry、續接與資料無變化。 |
| **MF-16 Schema／Readiness 閉合** | 同步 `experience-store.ts` strict Zod schema、`NOTE_FIELDS`、`checkWorkbookEntry`、投影清理與歷史防禦；`prediction` 僅 hypotheses、`filter` 僅 facts／refuted／hypotheses(status=refuted)；`progress.note` 新欄位在 ControlService 依 binding role 校驗；`package.publish` 既有輸出欄位不變，新增非阻擋 `readiness`（並在 `progress.read` 提供當前 readiness）；`verified` 必須綁定 immutable package version 與 trusted verification result；模型填 `stop_reason_code='solved'` 不影響成功狀態。 |
| **SF-01 行號／符號** | 本規格只引用檔案與符號名，不依賴易漂移行號；新符號均標明為新設計。 |
| **SF-02 位元組餘裕** | 以 `contract-expectations.ts` 為準；角色與工具描述只替換重複句、不追加；新增 Effect Schema 需另量測序列化後 JSON Schema 大小；四份瘦身檔不含 `static-analyst.md`。 |
| **SF-03 P3 測試** | `method-index-and-prior-skills.test.ts` 全庫 reference 數 26→28；新增兩份方法卡需通過逐檔 frontmatter、路由連結、容量與多 Skill 競爭投影測試。 |
| **SF-04 Knowledge Funnel** | 統一 `skill/ref` 與 `skill/ref.md` 正規化；以安裝清單白名單過濾；按事件順序去重；比例取建議集合交集且不超過 100%；`appliedProxyObserved` 只代表後續機械活動；接入 P0 replay 報表。 |
| **SF-05 Provenance／readable** | 分開表達來源種類、published 狀態、Critic 讀取資格與實際讀取結果；`exec` 不代表主張為真。 |
| **SF-06 配置相容** | 每個新欄位明確標示「純診斷新增／選填輸入／行為變更」；同步 TS 型別、JSON Schema 巢狀未知鍵拒絕、`loadReleaseProfile`、`ControlService` 直接構造校驗、launcher 映射、非法組合與範例 profile 測試；不改凍結的 `eval-primary` 既有欄位。`solverTurnMaxJobs` 以唯一 `turnExecution()` 識別 execution，缺失或歧義時拒絕該次 job；`remainingJobs` 保留 run-wide 原義，另提供 exploration／role remaining；Callback 配額投影不重複扣除 reservations；run-scoped Coordinator/Critic 指定 challenge 查詢；workspace roots 只投影邏輯名稱。 |
| **SF-07 Non-Goals** | 已補齊 §0；另明列不改獨立驗證／可信提交、不盲目重試未知外部結果、不新增模型自述成功路徑、不擴展網路或角色權限。 |

## 2. 工作包與精確改動

### WP-P0：離線 Replay 與失敗指標（Python 單一實作）

**檔案：**
- 修改 `tests/manual/post-fix-verify.py`：擴充 `RunSnapshot` 與 `check` CLI 的選填 `--replay-metrics`；預設輸出與 `DIAGNOSTICS_VERSION=2` 不變。
- 新增 `tests/contract/run-replay-metrics.test.ts`：以臨時目錄產生合成 run，透過既有 Python subprocess 模式驗證；不把真實六題名稱、事件 ID 或 run-data 入庫。

**輸出 schema（掛在每筆 run 的 `replayMetrics`）：**
- `schema: 'replay-metrics/v1'`
- `quality`: 每個區段 `complete | partial | unavailable`（或固定 quality code 列表）。
- `truncation`: `totalCalls`、`lengthCalls`、`emptyOutputLengthCalls`（需 `observedUsage.availability === 'reported'` 且 output=0）、`byRole`（固定枚舉，未知→`other`）、`emptyChildCompletions`（只計可確認的 `task.completion`/`task.result` 欄位）。
- `jobBurn`: `admitted`（用 `tool.registered` 的 `job.run`，不重數 before/execute）、`maxToolJobs`、`exhaustedAtElapsedMs`、`maxSingleExecutionShare`（需 execution 關聯；否則 `null` + `partial`）、`postExhaustionHttpCalls`（耗盡後 settled 的 http.request/http.batch）。
- `evidenceReadability`: `criticArtifactSourceDenials`、`criticLaterRecoveredReads`（需可關聯同 ref）、`workspacePathDenials`、`beforeExecuteMismatches`（同 callID before allow → execute deny）。
- `scopeAndProvenance`: `refutationsMissingScope`、`testedNonExecEntries`、`supportedHypothesesFileOnly`、`openHypothesesWithoutTest`、`staticAnalystZeroRefCaps`；舊 run 缺 `scope_present` 等欄位時標 `unavailable`，不以文字猜補。
- `postCriticWrites`: `lastCriticSeqCount`（不輸出 challenge map）、`postCriticEntryIds`、`postCriticClosedQuestionIds`（含 answered/dropped，處理 supersedes／適用題目）、`skipReviewUsedWithActiveChannels`（需新宿主快照；舊 run `unavailable`）。
- `stopReadiness`: `status`、`stopReason`、`remainingMsAtStop`、`observableTokensUsed`、`maxObservableTokens`、`zeroCandidateEarlyStop`、`activeChannelsAtStop`（新 `stop.readiness` 審計；舊 run `unavailable`）。

**固定來源（只讀這六個結構化檔案；不讀 `messages-*.json`、`workspace/`、`materials/`）：**
- `state/run.json`：budget、status、usage、stop reason。
- `evidence/completion-results.json`：權威完成結果。
- `evidence/control-audit.json`：事件與欄位關聯（含 `stop.readiness`、`knowledge.funnel`）。
- `progress.jsonl`：事件完整性與交叉驗證。
- `evidence/model-calls.json`：最終 finish、usage、角色與 admission。
- `evidence/tool-resources.json`：execution、session、call 關聯。

**讀取隔離：** 擴充 `read_run_file()`，額外拒絕解析後落在 transcript／禁止資料區的 symlink；保留既有普通 diagnostics 相容測試。缺檔／損毀 JSON 回品質碼與 `null`，不輸出原始例外文字、路徑、challenge ID 或自由字串。跨事件關聯至少使用 session、callID 與正規化工具名。

### WP-P1：宿主機械層

**檔案：** `apps/launcher/src/model-reliability.ts`、`child-result.ts`、`root-result.ts`、`workspace-tools.ts`、`workbook.ts`、`progress-ledger.ts`、`control-service.ts`、`callback-tools.ts`、`launch.ts`、`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、`apps/opencode-plugin/src/index.ts`（僅 child display 欄位與必要 schema），及對應契約測試。

**新增 opt-in budget 欄位（預設不改變舊行為）：**
- `verificationJobReserve?: number`（0 <= r < maxToolJobs；需 maxToolJobs）。
- `solverTurnMaxJobs?: number`（1..maxToolJobs；只作用 domain-solver job.run）。
- `stagnationMode?: 'outcome_only' | 'family_and_outcome'`（預設 `outcome_only`）。
- `enforceStopGate?: boolean`（預設 false）。
- `stopGateMinCriticMs?: number`（30_000..600_000，預設 120_000）。
- `stopGateMaxContinuations?: number`（0..2，預設 1）。
- `roleMaxOutputTokens?: Partial<Record<Role, number>>`（256..131072；只能夾緊）。
- `maxRootContinuations?: number`（0..5；**未配置時保留 HEAD 行為：僅 `length` 最多連續兩次；顯式配置時才啟用 `length + missing_text` 合併計數，0 關閉兩者**）。
- `roleMaxOutputTokens` 與 low-output warning 接入 `releaseProfile`／schema／launcher 映射。

**行為：**
1. **Model truncation**：`summary()` 增 `truncationStats`（total、length、emptyOutputLength、byRole）；`ModelCallRecord` 保留 finish／usage；`model.usage` 在最終訊息觀測及 RPC 收束後、`progress.finalize()` 前，從最終 snapshot 按 `admitNo` 各寫一次（`admitNo`、閉集 finish、availability、input/output/reasoning、maxOutputTokens；已報告 0 保留，無法唯一關聯維持 `unavailable`）。保留 `model.settled` 即時語義；`safeDetail` 白名單同步；`model.settled` 既有欄位不破壞。
2. **Child**：`classifyChildResult` 只忽略嚴格有序、空文字、`finish=length`、無 error／tool 的中間步；時間並列／重疊／重複 ID／來源衝突／非 ordinary completion 維持 ambiguous；全空有序回最後一筆 incomplete/length；`DecisionFacts` 新增選填 `childLengthTruncations`、`emptyChildResult`（僅非零時輸出），不改乾淨回傳字串與 `closuresSinceReview`。
3. **Root**：未配置 `maxRootContinuations` 時保留 HEAD 的 `length` 最多連續兩次；顯式配置時 `trailingContinuableTurns` 計連續 `length` 或空 `stop`（含交替序列），0 關閉兩者；工具步驟打斷連續計數；重複 idle 去重與 budget/deadline 先行保留。
4. **Job reserve／turn cap**：在 `checkToolJobs(binding?)`／execute 序列化區段實作；新增 `job exploration limit` fixed code、FIXED_HINTS 與 `DENIAL_CATEGORY_BY_CODE`（budget）；`solverTurnMaxJobs` 以 execution ref 計數，只拒後續 job.run；precheck 不扣、失敗／取消不退款；未配置 `maxToolJobs` 時 `remainingJobs` 仍 `unavailable`。
5. **Channel snapshot**：`CallbackManager` 新增唯讀 `quotaSnapshot()`（session/challenge/run active/total/reservations，投影不重複扣 reservations）；`ControlService.channelCapabilities(binding?, challengeId?)` 回傳 `{ challenge: ChallengeChannelSnapshot, binding: BindingChannelSnapshot }`；`ChallengeChannelSnapshot` 含 http remaining hops/targetUnreachable/batch/bodyPacing、job run-wide remaining／exploration remaining／reserve、callback availability（unconfigured/prohibited/available）與 limits、workspace roots（只投影邏輯名稱，不輸出 host 絕對路徑、私有目錄、callback token／URL）、`anyActiveObservationChannel`；`BindingChannelSnapshot` 含角色工具權限、session callback 槽位、role job remaining。run-scoped Coordinator/Critic 必須能指定 challenge 查詢。注入 `progress.read.channels`、Coordinator/Critic `host_facts.channels`、Solver `state.channels`（精簡有界）。
6. **Provenance**：`facts`／`hypotheses(status=supported)` 記 `provenance_tier: 'exec' | 'static_only' | 'none'`（由宿主 ref kind 推導）；`workbook.entry` 審計增 `scope_present`、`evidence_ref_count`、`provenance_tier`；`supported_non_exec` 非阻擋警告；Critic `evidence_meta` 每條最多 4 筆 `{ref, kind, published, readable}`（`readable` 依實際 critic 讀取資格，不把 exec 當已證明）。
7. **Stop readiness／gate**：`stopReadiness(challengeId, now)` 回傳 blockers（unreviewed refutations、post-critic entries、post-critic closed questions、no critic review、critic redirect unexecuted、open hypotheses/questions、proposed candidates、latest critic zero note），逐項覆核規則見 MF-09，可見性有界（最多 16 IDs，超出記 overflow 且不單獨硬擋）；正常停止不論 gate 開關均記一次固定欄位 `stop.readiness` 審計（含 `skipReviewUsedWithActiveChannels`，該值在 note 當下記錄）；`progress.note` 預設維持非阻擋 warnings，新增 `post_critic_question_closures` 警告；`enforceStopGate` 只在 launcher 原本即將 `stopAll('completed')` 的分支、兩次穩定 idle 確認後評估：先處理既有截斷續跑（達上限的 incomplete 不得被 gate 繞過），再逐題排除 `solved`／`target_unreachable`／`time_reserve.active`，對剩餘 blocker 聚合一次提示；送出前重查 stop reason、deadline、observable token、`admitted < maxModelCalls`、Critic enabled、既有 `minDispatchRemainingMs`、無 outstanding work；gate 次數為 run-wide 硬上限（與 root 截斷續跑分開），相同 assistant ID 不重複送，來源未更新時有限退出；每次 gate 記 `stop.gate` 審計。**不把「無在途工作」列為免檢條件**。
8. **Stagnation**：`stagnationMode='family_and_outcome'` 時，工具註冊時由宿主以明列欄位的 bounded summary 計算 canonical `familyFingerprint`（版本化，hash，不落原始參數）；`recordStagnationOutcome` 主 streak key 用 `tool:family:outcome`；保留既有 outcomeFingerprint 與 resetFloor／gap-free／cleanup_unknown／失敗／execution 結束重置；`progress-ledger` 描述性統計不作為 closure 權威。
9. **Workspace path 提示**：`workspace-tools.ts` `walk()` 遇中間段為 regular file 時丟固定 hint（解壓到 work/ 再讀）；`FIXED_HINTS` 更新 `'workspace path'`；`tool.before` 只做與 execute 一致的純形狀檢查（`validateWorkspaceArgsShape`），不嘗試 filesystem 判定；保留 symlink／越界／未知資源拒絕。
10. **Low output warning**：launcher 啟動時依合併後有效模型設定與 role override，若有效 `limit.output <= 8192` 加入 `warnings: ['model_output_limit_low']`（不改變實際上限；`roleMaxOutputTokens` 只能夾緊）。

### WP-P2：流程與角色契約

**檔案：** `apps/launcher/src/control-service.ts`、`progress-ledger.ts`、`apps/opencode-plugin/src/index.ts`、`product/opencode/agents/{coordinator,domain-solver,recovery-critic,static-analyst}.md`、對應契約測試。

- `challengePhase`：`verify_ready`（proposed candidate/package）／`integrate`（facts>=3 或 supported>=1 或 closures>=1 或 exploration jobs >= 50%）／`explore`；注入 `progress.read`、Solver `state.phase`、Coordinator/Critic `host_facts.phase`。
- `CandidateReadiness`：純宿主、非授權提示；分開輸出 `verified`（同 run/challenge/immutable package version 的有效驗證且重查仍 verified）、`submissionEligible`（現有宿主提交規則允許）、`unknownPending`（已有未決外部結果）；重用 completion eligibility；加入 `package.publish` 既有輸出為選填 `readiness`，並在 `progress.read` 提供當前狀態；readiness 查詢失敗降級 `unavailable`，不讓已成功發布的 package 回傳失敗；非同步重查留在 ControlService 序列化區段之外；不改變 candidate/package/completion 准入。
- `progress.note` 新增選填 `review_mode: 'triage' | 'stop_review'`（僅 recovery-critic 接受，ControlService 依 binding role 校驗）；Critic `reviewed_ids` 同時結清 refutations 與 post-critic closed questions。覆蓋規則：逐筆 active entry 保留原始 audit seq，逐筆判斷是否存在適用且晚於該筆的覆核；另一筆未涵蓋它的新 Critic note 不得更新全域水位讓它消失；`legacy` 保留既有 refutation seq 規則（含跨題／未指定 challenge），`triage`／`stop_review` 以明確 `reviewed_ids` 為準，IDs 缺省與空陣列語義不同（明列矩陣）；supersedes 只計終端 active entry；先算完整未覆蓋集合再裁切，closed questions 上限 8 與 readiness 16 IDs 共用 overflow 定義，超容量不永久阻塞硬閘門。
- `static-analyst` 末呼叫提醒：以 `turn.modelCalls ?? 0` 計算，當 `maxModelCalls - modelCalls === 1` 時在 `prepareStaticAnalystContext` 加 `state.closure = { state: 'last_allowed_call', remaining_calls: 1 }`，納入 version/base/delta/full；文案為「下一個可准入呼叫是最後一次」；best-effort，不扣呼叫數。
- `recon.note` 非阻擋提醒：hypotheses open 且無 test、且該題已有 facts 時回傳 `warnings: ['open hypothesis without discriminating test: ...']`。
- `post_critic_question_closures`：Coordinator/Solver 在最後 applicable Critic note 後寫的 questions answered/dropped（排除 supersedes 鏈的正確處理）列入 warnings／stopReadiness；`reviewed_ids` 列到即清除。
- 角色文字：以替換重複句方式更新四份角色檔，保持各檔與四份瘦身檔總和上限；不寫單題指紋。

### WP-P3：通用方法卡與 Knowledge Funnel

**檔案：** `product/skills/recon-investigation/references/discriminating-experiments-and-negative-claims.md`（新增，≤10,240 B）、`product/skills/recon-investigation/references/quota-and-channel-strategy.md`（新增，≤10,240 B）、`product/skills/recon-investigation/SKILL.md`（≤2,500 B，路由表）、`product/skills/web-session-diagnosis/references/source-version-and-behavior-comparison.md`（增量 ≤1,500 B）、`apps/launcher/src/knowledge-funnel.ts`（新增純函式）、`tests/contract/method-index-and-prior-skills.test.ts`（26→28 refs）、`tests/contract/knowledge-funnel.test.ts`（新增）。

- 方法卡只寫跨題通用：判別實驗／競爭模型／負面主張 scope+filter、artifact-first 取證、配額與渠道策略、callback 陽性對照、源碼與執行期分歧；零題名、零端點、零套件、零 payload。
- `computeKnowledgeFunnel`：正規化 `skill/ref` 與 `skill/ref.md`、安裝清單白名單、事件順序去重、suggested 集合交集、delivery/read rates（分母 0 → null）、`postDeliveryEvents`（新 tool families、workbook entries、hypotheses with test）、`appliedProxyObserved` 僅機械 proxy；由宿主在 finalize 前寫入 `evidence/control-audit.json` 的 `knowledge.funnel` 事件（固定聚合），Python replay 只讀該聚合；舊資料缺失回 `unavailable`。
- 版本註記（2026-12-28）：`delivered`／`read` 只計求解角色（`domain-solver`、`recon`、`reference`；未帶角色的紀錄仍計），`coordinator`、`intake`、`strategy`、`engineer`、`verifier`、`recovery-critic`、`static-analyst` 一律不計；`suggested` 不排除任何角色。`knowledge-funnel/v1` 的鍵集合不變，但此前後的 `delivered`／`read` 不可直接跨批比較。
- 容量：全庫 method_index ≤6,144 B；單 Skill refs ≤10；`method-index-and-prior-skills.test.ts` 更新 clue-map 精確斷言與總數 26→28；新增投影 24 KiB 競爭測試（多 Skill 截斷／重新送達）。

### WP-P4：同一模型下的 Agent 能力

**檔案：** `apps/launcher/src/control-service.ts`、`experience-store.ts`、`workbook.ts`、`progress-ledger.ts`、`apps/opencode-plugin/src/index.ts`、對應測試。

- Workbook 新增選填：`prediction`（hypotheses only，≤160 字元，判別預測／pre-mortem）、`filter`（facts、refuted、hypotheses(status=refuted)，≤120 字元，掃描謂詞）；strict Zod、`NOTE_FIELDS`、`checkWorkbookEntry`、shortRow `has_prediction`/`has_filter`、清理與歷史資料防禦同步；錯誤 `NoteRefused` 文案明確。
- `progress.note` 新增選填：`stop_reason_code`（closed set：`solved | target_unreachable | budget_exhausted | time_reserve | channels_exhausted | hypotheses_exhausted | capability_gap | other`；僅 `stop_and_report` 且 Coordinator 接受）、`unverified_risks`（≤3×120 字元，去敏；僅 Coordinator／Critic）、`review_mode`；`LedgerNote`、validate、safeDetail、progress.md 投影同步；role 限制在 ControlService binding 校驗。
- `prepareCriticContext`：抽出共享 challenge facts 組裝，保留既有頂層鍵、method_index、web candidates、critic_history、delta/full fallback；新增 `host_facts`（channels、stop_readiness、phase，整體 ≤1,024 B，確定性裁切＋omitted），納入 version；`host_facts` 消失時強制 full fallback；不新增 Solver 對話正文，不移動既有 key。`prediction`／`filter` 同步 `cleanWorkbookNote`、歷史資料解析與 short rows。`evidence_meta.readable` 只代表目前角色具備讀取資格，保留 `artifact.read` 對未知／跨題／損毀資源的保守拒絕。
- 角色檔：Critic 明訂 stop_review 查核 `stop_readiness`、`channels`、`closed_questions`、`post_critic_changes`、`evidence_meta`；Coordinator 停止前核對 `host_facts`；Solver 微輪契約與渠道判斷。

### WP-P5：Context／輸出長度治理（不含自動 compaction／pointer）

**檔案：** `apps/launcher/src/model-reliability.ts`、`control-service.ts`、`progress-ledger.ts`、`launch.ts`、`packages/opencode-bridge/src/v2-client.ts`、`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、對應測試。

- `roleMaxOutputTokens` 夾緊 `admit().maxOutputTokens`；`model.call` 記錄 `maxOutputTokens` 與 `hostProjectionBytes`（只記宿主投影，不冒充 request bytes）；`model.usage` 於 finalize 前按 `admitNo` 各寫一次 finish／tokens／availability（已報告 0 保留，缺失 unavailable；無法唯一關聯維持 unavailable）。
- `V2Client.session.compact`：封裝公開 `raw.session.compact`，保留 `SessionCompactInput`／`SessionInboxCompaction` 型別與入列 ID，經 per-session `serialize()`，轉傳 AbortSignal；逾時先查狀態、不重複入列；只做 bridge 契約與 mock 測試，不接入 launcher 自動觸發；維持 `compaction.auto=false`。
- Root 續跑／low-output warning 如 WP-P1；角色輸出上限與 context 投影分區（Critic `host_facts`；Solver `state.channels`/`phase`；大型工具結果維持既有分頁與預覽上限，不自動發布 pointer）。

## 3. 契約測試與離線驗收

**測試檔（新增／更新）：**
- `tests/contract/run-replay-metrics.test.ts`（新增）：6 類合成失敗場景＋健康 run；缺檔／損毀 JSON／越界 symlink／重複事件／動態鍵過濾；`--replay-metrics` 不改變預設 `check --diagnostics` 輸出。
- `tests/contract/host-mechanical-hardening.test.ts`（新增）：job reserve 並發最後名額、verifier 先行消耗、失敗不退款、跨 execution 計數；child 空 length 與有效終稿、全空、時間並列、重複 ID、sync/background 一致；root 連續 missing_text、交替 length/missing_text、上限 0、重複 idle；stagnation family/outcome、resetFloor、cleanup_unknown、晚到結果、execution 結束；channel snapshot 的 unconfigured/prohibited/available、角色權限與 session 槽位；stopReadiness／gate 的無 note 直接終稿、拒絕後 idle、Critic disabled、時間不足、多題部分 solved、有限退出；workspace path 提示與 before/execute 形狀一致。
- 更新既有：`model-reliability-tracker.test.ts`、`solver-closure-and-stagnation.test.ts`、`stop-and-report-reminders.test.ts`、`critic-review-and-reads.test.ts`、`workspace-and-intake-tools.test.ts`、`workbook.test.ts`、`workbook-provenance-and-evidence.test.ts`、`critic-view-and-visibility.test.ts`、`tool-contracts-and-budgets.test.ts`、`method-index-and-prior-skills.test.ts`、`opencode-v2-config-and-client.test.ts`、`launch-and-run-prep.test.ts`、`review-closure-and-warnings.test.ts`、`parallel-static-analyst.test.ts`、`delivery-artifacts-and-packages.test.ts`、`eval-diagnostics.test.ts`、`async-dispatch-lifecycle.test.ts`、`release-profiles-and-budgets.test.ts`、`verification-and-completion.test.ts`。
- 新增：`tests/contract/knowledge-funnel.test.ts`、`tests/contract/context-and-output-bounds.test.ts`（role cap、model.usage 晚到／已報告 0／unavailable、host_facts 1,024 B 多位元組壓力、Critic delta/full 相容、compact wrapper mock）。
- 所有 fixture 使用合成資料；不得把真實六題名稱、run-data、端點或 payload 入庫。舊 run 只作倉庫外唯讀 replay 對照（`python3 -B -I tests/manual/post-fix-verify.py check <batch>/* --format md --diagnostics --replay-metrics`）。

**整合驗收命令：**
```bash
npm run typecheck
npm run build
npm test
python3 -B -I tests/manual/post-fix-verify.py --self-test
```
不得調高 `docs-lint`、`repo-boundaries`、角色或工具描述位元組基線。

## 4. 實作順序與並行邊界

1. **Wave 1（可並行，檔案互斥；純程式與文字分流）：**
   - Track A：WP-P0（`tests/manual/post-fix-verify.py` + 新測試）。
   - Track B：WP-P3 方法卡與 reference 測試（`product/skills/**` + `method-index-and-prior-skills.test.ts`）。
   - Track C：WP-P3b knowledge-funnel 純函式 + 測試、WP-P5a `v2-client.ts` compact 薄封裝 + 測試。
2. **Wave 2（核心宿主序列，單一寫入者）：**
   - 2.1 WP-P1 模型觀測、Child、Root、Job reserve、Channel snapshot、stagnation、workspace hint。
   - 2.2 WP-P1/P2/P4 provenance、逐項覆核、stopReadiness/gate、workbook/progress schema、Critic context、static reminder、readiness。
   - 2.3 WP-P5 role output cap、model.usage、low-output warning、context 量測。
3. **Wave 3：** WP-P2 四份角色檔精煉（純文字分流）與容量驗證。
4. **Wave 4：** 主控整合、全套驗收、文件索引同步與反洩露抽核。

共享檔 `control-service.ts`、`progress-ledger.ts`、`workbook.ts`、`model-reliability.ts`、`launch.ts`、`plugin index.ts`、`releaseProfile.ts`、`release-profile.schema.json`、`post-fix-verify.py`、`tool-contracts-and-budgets.test.ts` 必須序列化或同一寫入者。

## 5. 紅線自檢

- 無單題名稱／解法／payload／端點寫入產品資產或規格；無寫死派單。
- 無多模型、無自建 provider 求解循環、無外部專案程式碼。
- 無真實模型／Docker／目標連線；無調高 lint 或位元組基線。
- 所有新增行為預設關閉或純診斷附加；既有預設配置與凍結 `eval-primary` 不變。
- 真實模型行為收益、截斷率改善與解題率變化不在本輪驗證；需另行授權後再測。
