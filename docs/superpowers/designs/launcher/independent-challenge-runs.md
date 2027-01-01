---
spec_schema_version: 1
id: independent-challenge-runs
title: "跨題批次執行與單題 Run 生命週期隔離"
domain: launcher
status: active
depends_on:
  - solver-branch-concurrency-and-always-parallel-probes
  - batched-experiments-and-submission-guards
  - compaction-lifecycle
code_refs:
  - apps/launcher/src/launch.ts
  - apps/launcher/src/run.ts
  - apps/launcher/src/batch.ts
  - apps/launcher/src/allocation.ts
  - apps/launcher/src/prepare.ts
  - apps/launcher/src/run-prep.ts
  - apps/launcher/src/challenges.ts
  - apps/launcher/src/budget.ts
  - apps/launcher/src/model-stream.ts
  - apps/launcher/src/callback-tools.ts
  - apps/launcher/src/crate-prefetch.ts
  - apps/launcher/src/dep-prefetch.ts
test_refs:
  - tests/agent/batch.test.ts
  - tests/agent/batch-cli.test.ts
  - tests/tools/batch-allocation.test.ts
  - tests/agent/branches.test.ts
  - tests/agent/limits.test.ts
  - tests/tools/run-prep.test.ts
  - tests/tools/budget.test.ts
  - tests/tools/progress.test.ts
  - tests/tools/dep-prefetch.test.ts
implementation: integrated
verification: partial
created_at: "2026-12-31T22:33:39+09:00"
updated_at: "2027-01-01T01:38:00+09:00"
---

# 跨題批次執行與單題 Run 生命週期隔離

**Step 1–4 離線工程交付完成（前審／後審獨立審計均 `APPROVE`，零阻塞；`npm run check` 33 檔 788 項通過，未提交）。**

設計基線為 `3d795b85275d23659a92754331cb93fb503105c9`。本設計契約內容維持前審核准稿不變（原正文 SHA-256 `a7db3f46...`），僅更新狀態與驗收紀錄。離線驗證不代表真實模型、真實容器回收或解題效果已驗證。

## 1. 設計摘要與通過判據

### 1.1 使用者原句

> 多个题目如果并发执行，各自的任何内容不是应该都是独立不应该有存在影响的地方吗？全生命周期总览的阶段三“跨题promise.all并行solve”

> 那先修复跨题并发存在的问题，应该是上面1.4中理解的架构。每个run独立运行

### 1.2 使用者已定裁決

1. `profile.budget` 維持整批授權總額。啟動前靜態均分，或使用經驗證的逐題顯式分配。任何維度均不得放大授權。原有隱含並發、callback、prefetch 限額同樣適用。
2. 採同行程獨立 Run。每題有自己的預算、Pi 會話、工具、容器、callback、紀錄、停止與 prefetch。保留程式化 `completionJudges` 閉包。共用 Node 事件迴圈列為物理限制。
3. `launch()` 嚴格單題化。多題清單必須透過 `--challenge <id>` 選一題，或顯式使用批次入口。
4. 批次中單題準備失敗，只將該題記為 `blocked`，其他題繼續。
5. 批次經驗檔預設為 `isolated`。

### 1.3 定稿架構

```mermaid
flowchart TD
    CLI["launch.ts CLI"] --> SINGLE["launch(options)"]
    CLI --> BATCH["launchBatch(options)"]

    SINGLE --> SELECT["選取唯一題目"]
    SELECT --> ONE["executeSingleRun"]

    BATCH --> PREFLIGHT["共用設定驗證、靜態分配"]
    PREFLIGHT --> PREP["逐題獨立準備"]
    PREP --> WAVES["固定波次排程"]

    WAVES --> A["executeSingleRun A"]
    WAVES --> B["executeSingleRun B"]
    WAVES --> C["executeSingleRun C"]

    A --> RA["Run A 私有狀態與紀錄"]
    B --> RB["Run B 私有狀態與紀錄"]
    C --> RC["Run C 私有狀態與紀錄"]

    RA --> REPORT["批次結果索引"]
    RB --> REPORT
    RC --> REPORT
```

每個真正開始求解的 Run 恰有一題。批次控制層只負責選取、配置、排程、整批取消與收集結果。

原本的 `Promise.all(prepared.challenges.map(...solve))` 從單題生命週期中移除。並發只發生在已經各自建立完整 Run 邊界的子執行之間。

### 1.4 驗收判據

| 編號 | 來源 | 必須觀察到的結果 |
|---|---|---|
| U1 | 使用者明定 | 每個 Run 只有一題，有獨立目錄、預算及生命週期 |
| U2 | 使用者明定 | A 題取消、超額、模型錯誤、準備拒絕、紀錄錯誤，均不觸發 B 題的停止開關 |
| U3 | 使用者明定 | 批次靜態分配不增加原授權額度及隱含上限 |
| U4 | 使用者明定 | 多題未選題呼叫 `launch()` 必須拒絕，批次須顯式啟動 |
| U5 | 使用者明定 | 同批經驗資料互不可見，裁判閉包可直接使用 |
| D1 | 由 U1、現有 host 身分邊界推導 | A 的 session、job、callback、候選、驗證、提交紀錄及預取掛載不能被 B 使用 |
| D2 | 由 U2、U3 推導 | 配額及時間窗口在任何題開始前固定，其他題提早完成、失敗或取消均不重新分配 |
| D3 | 由 U3、既有 `RunBudget` 推導 | 每個同源 HTTP bucket 的整批准入仍受原 burst 與 rate 包絡限制，跨波也不能重設滿桶 |
| D4 | 由現有可信結果規則推導 | `completed` 只代表生命週期正常完成，`solved` 仍須可信裁判接受固定候選 |
| D5 | 由紀錄完整性推導 | 必需結果檔、trace 或清理失敗不得回傳 `completed/code:0` |
| D6 | 由現有 CLI 與紀錄消費者推導 | 單題既有結果、trace 讀取及進度行格式繼續可用，舊多題紀錄仍可讀 |
| D7 | 由同行程裁決推導 | 模型 dispatcher、暫存檔、cache 發布與 stderr listener 均可承受同行程並發 |

以下情形即使所有題都回傳 `completed`，仍判定設計未達標：

- 不同題共用 `RunBudget`、停止控制器或模型 semaphore。
- 將原來一份預算完整複製給每題。
- 每題預取全部題目的材料或掛載同批另一題的預取產物。
- B 題的可用配額取決於 A 題實際消耗。
- 批次僅將同一份 trace 按題目投影成多份報告。
- 中途失敗被吞掉，留下正常完成的結果。

---

## 2. Step 0 根源審查

### 2.1 問題卡

| 項目 | 結論 |
|---|---|
| 排查深度 | 完整審查。涉及核心生命週期重劃、既有測試鎖定舊行為與敏感預算准入 |
| 基線 | `3d795b85`，現象仍存在 |
| 觸發條件 | 同一 profile 含多題，由 `launch()` 一次執行 |
| 直接證據 | `launch.ts:54–165`、`prepare.ts:82–139`、`run-prep.ts:91–144`、`budget.ts:65–167` |
| 已排除 | 畫圖誤解、單純 UI 顯示問題、求解模型能力或題目回饋問題 |
| 根源 | 設計前提過期，以及批次與單題 Run 的職責錯位 |
| 授權邊界 | 離線工程，敏感 B 級，九項事實均為 `no` |
| 爭點 | 預算、物理隔離、入口、準備拒絕與經驗檔已取得使用者裁決 |
| 待驗證 | 實作後的工程隔離、限額、故障處理與 CLI 行為。未證明實際求解效果 |

### 2.2 根源六題

**一、現況。** `launch.ts` 在準備全部題目後僅建立一個 `Trace`、`RunBudget`、`AbortController`、`JobManager`、`ToolContainers`、`CallbackManager`、`Candidates`、`Experience` 與 `ModelGateway`。每題的 `solve()` 收到同一個 `SolveContext`。任一會話觸發共用的 `fatal()`，即可能停止全部題目。

**二、引入來源。**

| Commit | 與現象的關係 |
|---|---|
| `4d6087b9` | 引入挑戰清單及一次準備全部題目的機制 |
| `baf9af81` | 將產品控制層收斂為單行程、共用 trace 與統一生命週期 |
| `f2f26657` | 新增以整個 Run 為單位的進度回報 |
| `23614715` | 加固 probe 回收及壓縮紀錄，保留原有 Run 所有權 |
| `01bced96` | 新增分支並發與全域模型請求名額，跨題共用資源的影響更加明確 |

這些 commit 用於定位機制演進。沒有證據顯示其作者當時承諾每題都是獨立 Run。

**三、當時理由。** 舊設計把一份 profile、一次啟動、一次預算與一份結果視為同一工作單位。整批準備與統一停止可以避免未完整驗證的批次部分啟動，也便於限制整體消耗。

**四、前提現況。** 使用者已要求以每題為獨立 Run。整批授權總額與單題執行狀態必須分別處理。既有分支、驗證者與非同步工具增加了單一題目消耗共用名額及觸發整批停止的機會。

**五、補丁史。** 既有改動保護了題目內的身分、會話、HTTP、分支回報、工具容量及清理，但仍將上層計時、預算、模型排隊、停止與紀錄放在多題共用的 Run 中。只修補分支命名或個別錯誤傳播無法完成生命週期隔離。

**六、替代方案。**

| 方案 | 原防線承接 | 代價與裁決 |
|---|---|---|
| 局部修正共用 Run | 沿用整批預算與停止 | 即使拆開部分計數器，其他共享服務仍可互相影響。否決 |
| 單題 Run 加顯式批次控制層 | 原單題執行器、靜態分配及批次啟動前驗證 | 必須更新多題入口與舊測試。採用 |
| 每題獨立子行程 | OS 行程隔離 | 需處理裁判閉包、跨行程取消與結果傳輸。與本次裁決不符 |
| 完全移除跨題批次 | 單題執行器 | 失去使用者要求的跨題並發能力。否決 |

即使採用選定方案，同行程的事件迴圈阻塞、宿主資源競爭、外部服務共用狀態及使用者自行共用的裁判閉包仍可能影響物理執行時間，見第 9 節。

### 2.3 雙分析與反證處置

本節使用兩份獨立分析摘要、主控查證結果及本次唯讀實碼核對。正式送審仍應附原雙份分析。

| 爭點或反證 | 判別證據 | 定稿處置 |
|---|---|---|
| 題目已各自有 `ChallengeState`，可能已經隔離 | `launch.ts` 仍只建立一套 services、gateway 與停止控制器 | 題目內狀態隔離成立，Run 生命週期隔離未成立 |
| 只將 `Promise.all` 換成 `Promise.allSettled` 是否足夠 | 共用 `fatal`、budget、trace、callback 仍在 | 否決。`allSettled` 只用於收集已隔離的子 Run |
| 每題沿用完整原 Run 上限 | 同時在途、累積下載與 callback 容量可增加至原值數倍 | 依裁決拆分，禁止放大 |
| CLI 新建另一個入口 | `scripts/pi-task-progress.ts:80` 已識別 `launch.ts` | 統一使用 `launch.ts --batch` |
| 批次指定共用經驗檔 | `memory.ts:51–80` 直接讀取、追加檔案 | 批次拒絕非 `isolated` 設定 |
| Dispatcher 必然改寫已送出請求的 timeout | `model-stream.ts:81–89` 會替換模組引用，已取得的 dispatcher 物件未必被原地修改 | 確認生命週期及快取所有權錯位。以交錯請求及回收驗證，不宣稱已證實在途 timeout 被修改 |
| PID 暫存檔足以隔離 | 同行程 PID 相同，cache key 相同時暫存路徑相同 | UUID 排他暫存檔 |
| Maven 檔案各自原子 rename 就足夠 | 成品與 checksum 是兩個檔案，可能讀到不同版本 | 批次只接受完整驗證的唯讀 seed，複製到私有 stage。既有共用可寫入口按 artifact key 協調讀寫，一致發布成品與有效 sidecar |
| Runtime 已有 URL lock，可直接共享 | `runtimes.ts` 的不同 URL 可指向相同 SHA，且存在共用解壓目錄的刪除與重建 | 批次只讀取經驗證的 seed 壓縮檔，私有解壓與掛載。既有共用可寫入口保留 URL lock，補足同 SHA 發布與鎖所有權保護 |
| 每波依並發數各自建立滿 HTTP bucket | 上一波末尾與下一波開頭可連續取得兩次 burst | 固定 origin 名額，後續波次不重新給滿桶 |
| `MAX_CONCURRENT_CONNECTIONS=16` 已是實際全 Run 連線限制 | `callback/local-backend.ts:188,353` 分別檢查 HTTP 集合及每一 TCP channel 集合 | 新增單一 backend 的 HTTP＋TCP 合計准入 |
| `conclude()` 已處理全部寫入錯誤 | `launch.ts:158–165` 最後的 `state/run.json` 寫入發生在最後一次結論計算之後 | 必需狀態檔發布成功後才可對外回傳正常完成 |
| `maxObservableTokens` 是硬上限 | `budget.ts:1–6,77–95` 僅預留輸出，輸入於結算時加入 | 保留既有軟上限契約，明列分配與實際用量可證明的範圍，見 §5.3 |

---

## 3. 架構不變條件與分級

### 3.1 不可破壞的不變條件

1. Pi 公開 SDK／extension 仍是唯一會話、模型與工具執行途徑。批次排程不建立新的模型迴圈、動作協議或 Agent 框架。
2. host 綁定 run、challenge、session、路徑、hash、引用、預算、申請與結果身分。
3. 每題維持原 solver、branch、verifier 的權限和分工。分支仍使用該題的 `RunBudget`。
4. 候選固定、來源核對、獨立驗證、可信提交與未知結果禁止重送的語義不變。
5. 工具映像、宿主工作明確 opt-in、部署模式、同源、TLS、callback、proxy、允許清單和容器限制全部保留。
6. 控制憑證不進模型、job 環境、批次報告或公開錯誤訊息。
7. 各 Run 只共享不可變求解設定與唯讀資產。批次排程器只持有靜態計畫、取消接線、資源交接結果與結果索引，不持有跨題共用的求解預算、模型 semaphore 或工具狀態。既有共用可寫 cache 的發布協調及進度 sink listener 依 §6.8 管理，不能成為跨題可變求解狀態。
8. 保留既有 `BudgetExceeded`、job/hop 限額拒單、branch 關閉、可重試 provider 錯誤及 usage 不可得語義。Run 截止使用獨立 `DeadlineExceeded`，遵循 §5.4 的同步停止與不可重試規則。未送出請求的准入撤銷及已送出請求的結算依 §5.5 區分。
9. 批次結果由 host 收集已結案的子結果，不能由模型摘要、題目文字或其他 Run 決定。

### 3.2 敏感 B 級判定

依開發手冊 §2.1 與審計門檻，判定為**升級方案 C、敏感 B 級、`boundaryChange: no`**。需要實作前及實作後獨立審計。

| 事實 | 值 | 證明與限制 |
|---|---|---|
| `boundaryChange` | no | 工具及權限不新增；所有顯式配額靜態切分，隱含限額不放大；不新增網路來源或沙箱例外 |
| `productMethodAssets` | no | 不修改 `product/`、角色、Skill、方法文字 |
| `network` | no | 開發及驗證僅使用本機合成服務、注入 transport 與 fixture，不連外 |
| `targetContact` | no | 不連線真實題目或目標服務 |
| `challengeMaterials` | no | 不讀取真實題目附件、解答、答案或歷史求解內容 |
| `realModelCalls` | no | 使用既有 scripted model 或 stub |
| `containers` | no | Docker 行為用既有本機假執行檔或注入 seam 驗證 |
| `credentials` | no | 只使用測試建立的合成值，不讀取憑證或 `.env` |
| `realRun` | no | 不啟動真實求解 |

本級別成立的前提是 Step 3 實作遵循第 5 節的上限與拒絕條件。若實作時需要放大任何額度、引入新的外部通訊、調整授權範圍或使用真實環境，須停止該部分並重新分級。

本次將 `launch.ts` 的敏感生命週期、排程及預算分配責任移入 `run.ts`、`batch.ts`、`allocation.ts`。三個新檔均按敏感 B 級處理，並依 §7.2 同步開發手冊的敏感路徑表，維持後續單檔變更的審計門檻。修改該路徑表本身也屬敏感 B 級，納入同一份前後審計。

---

## 4. 公開契約與內部介面

### 4.1 模組職責

| 模組 | 職責 |
|---|---|
| `launch.ts` | 單題公開入口、唯一 CLI、參數解析、程序訊號及退出碼 |
| `batch.ts` | 批次公開入口、靜態排程、結果索引 |
| `run.ts` | 唯一單題求解生命週期 |
| `allocation.ts` | 純函式分配與容量驗證 |
| `prepare.ts` | 全域設定檢查、唯讀資產、排他建目錄、逐題準備及預取 |
| `challenges.ts` | 清單結構、身分索引、單筆解析與檔案驗證 |
| `run-prep.ts` | 單題材料固定及可達性 |
| 既有 Pi、工具、預算與 callback 模組 | 依宿主傳入的私有 Run 狀態執行 |

`run.ts` 從原 `launch.ts` 搬移單題生命週期，避免 CLI、批次入口與執行器產生循環 runtime import。型別引用使用 `import type`。不建立第二條求解路徑。

### 4.2 `LaunchOptions` 與 `LaunchResult`

```ts
export interface LaunchOptions {
  profile?: string;
  runsRoot?: string;
  runId?: string;
  product?: string;
  deadlineMs?: number;
  challenge?: string;
  experience?: string;
  toolImage?: string;
  allowHostJobs?: boolean;
  crateCache?: string;
  depCache?: string;
  allowFakeIpProxy?: boolean;
  depProxy?: string;
  depTimeoutMs?: number;
  completionJudges?: Readonly<Record<string, CompletionJudge>>;
  signal?: AbortSignal;
}

export type RunStatus =
  | 'completed'
  | 'deadline_exceeded'
  | 'budget_exceeded'
  | 'cancelled'
  | 'failed';

export interface LaunchResult {
  code: 0 | 1;
  status: RunStatus;
  runDir?: string;
}

export function launch(
  options: LaunchOptions
): Promise<LaunchResult>;

export function parseLaunchArgs(
  argv: readonly string[]
): LaunchOptions;
```

單題 `launch()` 維持既有 `Blocked` 例外契約。設定或準備拒絕由 CLI 映射為退出碼 `2`，因此 `LaunchResult` 不需要加入 `blocked`。

已在入口收到取消時，仍回傳 `{ code: 1, status: 'cancelled' }`，不強制建立 Run 目錄。

`challenge` 只接受完全相同的合法題目 ID，不接受索引、模糊匹配、逗號清單或萬用字元。

保留既有單題入口、結果型別及預算配置方式。下列兩項限額執行語義同步適用單題 `launch()`，屬有意的契約收緊：

1. local callback 的 accepted connections 改為同一 backend 的 HTTP 與所有 TCP channel 合計最多 16，詳見 §5.7。
2. 預取已接受的下載內容位元組即使其後失敗、校驗不符、解壓失敗或重新下載，仍計入原累積上限，詳見 §5.8。

單題同樣遵循截止准入、未知回收不得宣稱正常完成、目錄排他建立及保留目錄名稱規則。這些規則不增加任何有效限額或執行權限。

### 4.3 `BatchOptions` 與批次結果

```ts
export type ConsumableAllocation = Readonly<Pick<
  Budget,
  | 'maxSteps'
  | 'maxObservableTokens'
  | 'maxToolJobs'
  | 'maxHttpHops'
>>;

export interface BatchOptions extends Omit<
  LaunchOptions,
  'runId' | 'challenge' | 'experience'
> {
  batchId?: string;
  concurrency?: number;
  experience?: 'isolated';
  allocations?: Readonly<
    Record<string, ConsumableAllocation>
  >;
  challengeSignals?: Readonly<
    Record<string, AbortSignal>
  >;
}

export type BatchStatus =
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'blocked';

export type BatchIssue =
  | 'preparation_rejected'
  | 'preparation_failed'
  | 'directory_conflict'
  | 'cancelled_before_start'
  | 'deadline_before_start'
  | 'slot_release_unconfirmed'
  | 'execution_failed'
  | 'cleanup_failed'
  | 'persistence_failed'
  | 'batch_report_failed';

export interface BatchItemResult {
  index: number;
  challenge: string;
  runId: string;
  runDir?: string;
  wave: number;
  status: RunStatus | 'blocked';
  code: 0 | 1 | 2;
  outcome?: Outcome;
  usage?: BudgetSnapshot;
  issue?: BatchIssue;
}

export interface BatchReportItem extends Omit<
  BatchItemResult,
  'runDir'
> {
  relativeRunDir?: string;
  allocation: ConsumableAllocation;
  wallClockMs: number;
  modelSlots?: number;
  callbackLimits?: CallbackRunLimits;
  prefetchLimits: PrefetchRunLimits;
}

export interface BatchReport {
  schemaVersion: 1;
  batchId: string;
  status: BatchStatus;
  code: 0 | 1 | 2;
  profileId: string;
  effectiveConcurrency: number;
  waves: number;
  wallClockMs: number;
  startedAt: string;
  endedAt: string;
  items: readonly BatchReportItem[];
}

export interface BatchResult {
  batchId: string;
  batchDir?: string;
  code: 0 | 1 | 2;
  status: BatchStatus;
  items: readonly BatchItemResult[];
  issue?: BatchIssue;
}

export function launchBatch(
  options: BatchOptions
): Promise<BatchResult>;
```

`BatchReport` 是可持久化的索引。不得序列化整個 `BatchOptions`、原始 Error、`PreparedRun` 或 `CompletionJudge`。

`BatchResult.items` 與 `BatchReport.items` 均按來源清單順序固定排列。`index`、`wave` 使用零起算。每筆 `runId` 在規劃時生成，尚未建目錄時不宣稱存在 `runDir`。

`allocations` 與 `challengeSignals` 僅提供程式化呼叫者使用，不寫入 profile schema，不新增 CLI JSON 設定入口。

保留 `challengeSignals?: Readonly<Record<string, AbortSignal>>`，用於一個 `launchBatch()` 呼叫內的個別題目取消。`BatchOptions.signal` 表達整批停止，無法單獨指定一題。兩者均使用標準 `AbortSignal`，不建立新的取消協議。

`challengeSignals` 可只提供部分題目。啟動前拒絕未知 ID 與無效 signal，僅透過 own property 或安全映射取得本題來源。個別 signal 與整批取消依 §6.7 接入該題私有控制器，個別取消不改變整批 signal 的狀態。

`slot_release_unconfirmed` 表示該題因同一靜態 slot 的前序資源未確認釋放而未進入求解。它是執行資源交接失敗，適用 `failed/code:1`，不屬於材料或配置拒絕。

### 4.4 內部配置型別

```ts
export interface CallbackRunLimits {
  readonly active: number;
  readonly created: number;
  readonly connections: number;
}

export interface PrefetchRunLimits {
  readonly lockfiles: number;
  readonly lockfileTotal: number;
  readonly crates: number;
  readonly crateTotalBytes: number;
  readonly pomFiles: number;
  readonly textFiles: number;
  readonly textTotalBytes: number;
  readonly mavenArtifacts: number;
  readonly mavenTotalBytes: number;
  readonly runtimeUrls: number;
  readonly runtimeTotalBytes: number;
}

export interface OriginAllocation {
  readonly burst: number;
  readonly ratePerSecond: number;
  readonly initialTokens: number;
}

export interface AllocatedRunLimits {
  readonly budget: Readonly<Budget>;
  readonly modelSlots?: number;
  readonly pacedRun: number;
  readonly callback?: CallbackRunLimits;
  readonly prefetch: PrefetchRunLimits;
  readonly origins: ReadonlyMap<string, OriginAllocation>;
}

export interface RunPlan {
  readonly index: number;
  readonly challengeId: string;
  readonly runId: string;
  readonly wave: number;
  readonly slot: number;
  readonly limits: AllocatedRunLimits;
}

export interface BatchPlan {
  readonly batchId: string;
  readonly effectiveConcurrency: number;
  readonly waves: number;
  readonly wallClockMs: number;
  readonly perRunWallClockMs: number;
  readonly runs: readonly RunPlan[];
}
```

`ReadonlyMap` 的實際 `Map` 只由分配器建立，交付後不保留可修改別名。每題取得自己的 origin 設定及可變 bucket。

所有新限額都由 host 從已驗證設定計算。不能由模型、工具參數、題目清單或未驗證的 profile 額外欄位指定。

### 4.5 共享與私有資產

```ts
export interface SharedReadOnlyAssets {
  readonly productDir: string;
  readonly runsRoot: string;
  readonly pi: LoadedPiConfig;
  readonly secrets: readonly string[];
  readonly callbackToken?: string;
  readonly deployment: Readonly<DeploymentSettings>;
  readonly prompts: Readonly<{
    solver: string;
    verifier: string;
    branch?: string;
  }>;
  readonly skillRoot: string;
  readonly revision: Readonly<{
    commit: string;
    dirty: boolean;
  }>;
  readonly image?: Readonly<
    Awaited<ReturnType<typeof inspectToolImage>>
  >;
}

export interface PreparedRun {
  runId: string;
  runDir: string;
  engineDir: string;
  evidenceDir: string;
  stateDir: string;
  experiencePath: string;
  secrets: string[];
  callbackToken?: string;
  pi: LoadedPiConfig;
  deployment: DeploymentSettings;
  challenge: PreparedChallenge;
  prompts: {
    solver: string;
    branch?: string;
    verifier: string;
  };
  skillRoot: string;
  toolImage?: {
    image: string;
    id: string;
    summary?: string;
    mounts: Mount[];
    env?: Record<string, string>;
  };
  revision: {
    commit: string;
    dirty: boolean;
  };
}
```

`PreparedRun.challenges` 改為單數 `challenge`，使不合法的多題 Run 無法透過正常型別接線建立。

```ts
export interface RunWindow {
  readonly startMs: number;
  readonly deadlineMs: number;
}

export interface SingleRunInput {
  readonly prepared: PreparedRun;
  readonly profile: ReleaseProfile;
  readonly limits: AllocatedRunLimits;
  readonly window: RunWindow;
  readonly judge?: CompletionJudge;
  readonly signal?: AbortSignal;
}

export type ReusableResource =
  | 'model'
  | 'paced_http'
  | 'callback_http_port'
  | 'callback_tcp_port';

export interface SingleRunResult extends LaunchResult {
  outcome?: Outcome;
  usage?: BudgetSnapshot;
  issue?: BatchIssue;
  readonly unconfirmedSlots: readonly ReusableResource[];
}

export function executeSingleRun(
  input: SingleRunInput
): Promise<SingleRunResult>;
```

`executeSingleRun()` 的內部結果供批次收集。`launch()` 對外投影回原有 `LaunchResult`，不要求既有呼叫者改寫。

`unconfirmedSlots` 是 host 依實際資源生命週期產生的必填交接結果。每種資源最多出現一次，空陣列代表本題沒有未確認的跨波重用資源。未曾取得的資源不列入。

`issue` 僅表示本題的主要問題分類，不能作為資源釋放證明。即使主要問題是 `persistence_failed` 或已發生其他停止原因，仍須完整返回 `unconfirmedSlots`。

排程器只讀取已結案的交接結果，不接管子 Run 的 semaphore、socket、dispatcher 或 callback manager。未取得可信交接結果時依 §5.4 保守處理。

共享設定中的 Pi registration 與 deployment 巢狀物件不得由子 Run 或 SDK 原地修改。交給可能修改輸入的消費者前，複製該題需要的設定資料。裁判函式與 AbortSignal 保留原生引用，不使用 `structuredClone()` 複製函式。

### 4.6 清單解析介面

```ts
export interface ChallengeEntry {
  readonly index: number;
  readonly id: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface ChallengeIndex {
  readonly path: string;
  readonly reachabilityTimeoutMs: number;
  readonly entries: readonly ChallengeEntry[];
}

export function loadChallengeIndex(
  path: string
): Promise<ChallengeIndex>;

export function parseChallengeEntry(
  entry: ChallengeEntry,
  baseDir: string
): Challenge;

export function validateChallengeFiles(
  challenge: Challenge
): Promise<void>;

export function loadChallengeList(
  path: string
): Promise<ChallengeList>;
```

`loadChallengeList()` 仍為既有 `prefetch-cli.ts` 提供全清單嚴格驗證，內部改為組合上述解析函式。保留這個公開消費者，不會保留舊多題求解執行器。

`prepareRun()` 改為真正準備一題：

```ts
export interface PrepareRunInput {
  challenge: Challenge;
  challengeListPath: string;
  reachabilityTimeoutMs: number;
  workspace: string;
  evidence: string;
  secrets: readonly string[];
  signal?: AbortSignal;
}

export function prepareRun(
  input: PrepareRunInput
): Promise<PreparedChallenge>;
```

---

## 5. 靜態分配與拒絕演算法

### 5.1 基本定義

令：

- `N` 為清單中的有效且唯一身分數。
- `requestedConcurrency = options.concurrency ?? N`。
- `C = min(N, requestedConcurrency)`。
- `W = ceil(N / C)`。
- `i` 為清單零起算序號。
- `wave(i) = floor(i / C)`。
- `slot(i) = i % C`。

`N` 必須大於零。`requestedConcurrency` 必須為正安全整數。顯式並發大於題數時，實際並發為題數。

所有位置、配額與波次均在個別材料驗證、任何可達性連線、預取及求解前確定。後續被拒絕或取消的題目仍占原分配位置。

對非負安全整數 `T`、正安全整數 `K` 與 `0 ≤ j < K`，定義：

```ts
function share(T: number, K: number, j: number): number {
  const q = Math.floor(T / K);
  const r = T % K;
  return q + Number(j < r);
}
```

因此：

\[
\sum_{j=0}^{K-1}share(T,K,j)=T
\]

餘數只分配給排序較前的項目。計算不得改用四捨五入、至少一份或按照完成順序分配。

所有預算驗證使用 `Number.isSafeInteger()`。總和檢查使用剩餘額度逐項扣減，避免多個安全整數相加後超過 JavaScript 安全整數範圍。

### 5.2 顯式可消耗限額

套用解析預設值後的 `profile.budget`。

| 欄位 | 子 Run 值 | 全批約束 |
|---|---|---|
| `maxSteps` | `share(total, N, i)` | 總和等於原額度 |
| `maxObservableTokens` | `share(total, N, i)` | 靜態軟上限總和等於原額度 |
| `maxToolJobs` | `share(total, N, i)` | 總和等於原額度 |
| `maxHttpHops` | `share(total, N, i)` | 總和等於原額度 |

任一欄位原有效值小於 `N`，整批啟動前 `Blocked`。

例如 `maxSteps=10, N=3`，分配固定為 `[4,3,3]`。第一題準備失敗時，第二、三題仍各為 `3`。

顯式 `allocations` 採完整指定，不允許半張分配表：

1. 必須與清單 ID 集合完全相同。
2. 僅接受四個可消耗欄位，每個欄位必填。
3. 每個值為正安全整數。
4. 每個維度分別驗證 `sum ≤ original`。
5. 未分配餘額保持未使用。
6. 禁止覆寫 `wallClockMs`、並發、callback、授權旗標、部署模式、provider 或任何其他設定。
7. 以 `Object.hasOwn()` 或 `Map` 確認 ID，禁止因繼承屬性意外取得配額或裁判。

錯誤示例：

```text
blocked_configuration: budget.maxToolJobs is smaller than challenge count
blocked_configuration: allocations must cover every challenge exactly once
blocked_configuration: allocations exceed budget.maxObservableTokens
```

### 5.3 可觀測 Token 的保證邊界

`RunBudget` 的原契約是軟上限。准入時預留輸出，供應商回報後才可結算未快取輸入。

本次保留該契約，包括：

- 每題只有自己的 `tokens`、`reserved`、`usageUnavailable`。
- 請求、重試與壓縮皆經相同的准入及結算。
- 任何題目不得使用其他題的未用份額。
- `usageUnavailable > 0` 時保留 `observableTokensIsLowerBound`。
- 未取得 usage 的結果不得被報告為已知零消耗。

可證明的靜態上限為：

\[
\sum_i T_i \leq T
\]

對可信回報的使用量，令 `E_i` 為該題超出其軟上限時，原准入契約允許的在途未結算輸入超額，則：

\[
\sum_i observed_i \leq T+\sum_i E_i
\]

**審計必要揭露。** 靜態拆分軟上限無法證明實際供應商計費永遠不超出 `T`，而且多個獨立 Run 的最後一次輸入結算可能累積。不能將這件事表述為已取得實際計費硬上限。

本設計將使用者裁決中的「維持整批總額」套用到既有 `maxObservableTokens` 的配置及准入語義，沒有授權增加配置值、改用估算 usage 或取消停止保護。若原授權另要求實際計費硬上限，既有 Pi／provider 回報契約不足，該類真實執行須維持阻塞，另行確認可證明的輸入計量方式。不得在本次離線工程中自行假定已解決。

### 5.4 牆鐘時間

批次有效時間為：

```ts
const T = options.deadlineMs ?? profile.budget.wallClockMs;
const L = Math.floor(T / W);
```

批次 `deadlineMs` 必須：

- 為正安全整數。
- 不超過 `2_147_483_647`。
- 不超過原 profile 的 `wallClockMs`。

較大的批次覆寫值直接拒絕，不靜默截斷。

單題 `launch()` 保留原可覆寫語義，補足 Node timer 有效範圍檢查。批次不得經內部呼叫單題公開入口重新套用 deadline。

#### 固定窗口

所有子題準備完成或個別拒絕後，才建立批次求解時間原點 `t0`，沿用現有準備不計入求解時間的規則。

\[
start_i=t_0+wave(i)\times L
\]

\[
deadline_i=t_0+(wave(i)+1)\times L
\]

\[
W\times L\leq T
\]

| 情境 | 結果 |
|---|---|
| `N=2, C=2, T=300000` | 各題 300000 ms，共同求解窗口 300000 ms |
| `N=5, C=2, T=300000` | 三波，各題 100000 ms |
| `N=5, C=2, T=300002` | 三波，各題 100000 ms，剩餘 2 ms 不使用 |
| 第一波全部提早完成 | 第二波仍使用已分配窗口，不獲得額外時間 |
| 某題準備被拒 | 不重算波數，不延長後續題目的時間 |

採固定窗口的理由是避免前一題的實際求解耗時成為下一題的預算輸入。每個 Run 收到絕對截止值，禁止在延遲啟動時重新計算 `Date.now() + L`。

排程等待、時間准入與剩餘時間以單調時鐘測量，另保存 ISO wall-clock 時間作紀錄。`RunWindow.startMs`、`RunWindow.deadlineMs` 使用同一單調時間原點。既有需要 Unix 毫秒的 `deadline` 由對應時間原點換算，不能在各次准入重新起算完整窗口。

#### 截止准入與停止原因

`budget.ts` 定義獨立的 Run 截止錯誤：

```ts
export class DeadlineExceeded extends Error {
  constructor() {
    super('run_deadline_exceeded');
  }
}
```

`DeadlineExceeded` 不繼承 `BudgetExceeded` 或 `BranchBudgetExceeded`。保留原 `BudgetLimit` 列舉、`budget_exceeded` 結果及分支 soft deadline 的拒單語義。

`RunBudget` 提供以同一時間來源判斷 Run 硬截止的同步檢查。`BranchBudget` 委派父 Run 的硬截止檢查，分支自己的截止與收尾限制仍只約束該分支。

Run 執行器接入本題的同步截止通知。任何准入點第一次發現 `now >= deadline_i` 時，先同步呼叫該題 `stop('deadline')`，再中止准入。與 deadline timer 共用同一個冪等停止入口，保留最先成立的停止原因。

- 求解開始前，先檢查取消及窗口。
- 模型於排隊前、取得名額後、預算准入及實際送出前檢查。等待 `onPayload` 或其他非同步操作後必須重新確認。
- 工具於開始前及非同步等待後、即將產生副作用前檢查，包括 job／probe、callback 建立及可信提交。
- `RunBudget.admitHttp()`、`RunBudget.admitHop()` 於修改任何計數器或 bucket 前檢查，詳見 §5.6。
- 已停止或已截止時不得啟動新的模型、工具、會話、重試、壓縮或提交。

可拋出錯誤的准入使用 `DeadlineExceeded`。既有以字串表示拒單的 HTTP 介面維持其返回型別，於同步通知 Run 截止後返回固定拒絕碼 `deadline`。不得讓 adapter 將 Run 截止歸類為一般網路錯誤。

`model-stream.ts` 在准入與實際送出邊界直接辨識 `DeadlineExceeded`。若經 SDK adapter 吸收或包裝例外，保留宿主已捕獲的型別與截止事實，經 `scope.onFatal` 傳遞到同一個冪等停止入口。對 Pi 結束此次 attempt 時使用 `stopReason: 'aborted'`，不形成暫時性 provider 錯誤或 `retryOf`。

`agent.ts` 的工具及自訂壓縮處理須保留這項停止事實。截止後不進入壓縮重試或預設壓縮 fallback。`solve.ts` 在處理回覆錯誤及例外時優先辨識已生效的 Run 停止原因，不能將截止拒絕改寫為 `model_error`。

當截止為第一個停止原因，且沒有獨立的必要清理或紀錄失敗時，結果固定為 `status: 'deadline_exceeded'`、`code: 1`、`stopReason: 'deadline'`。一般 provider timeout 仍按原設定判斷是否可重試。

尚未開始求解且窗口已經過期時，記 `deadline_exceeded/code:1`、`issue: 'deadline_before_start'`，不啟動 Pi 或工具。因前序資源交接未確認而無法開始的情況依下節處理。

#### 資源交接

同一靜態 `slot(i)` 的跨波重用由 `batch.ts` 管理。排程器保留該 slot 最後一個實際啟動的 Run 的交接狀態，不跨 slot 等待或借用名額。

| `ReusableResource` | 納入條件 | 確認釋放條件 |
|---|---|---|
| `model` | 已占用模型名額，或存在已啟動而尚未確認終止的模型 transport | §5.5 的 attempt 與 transport 終止條件成立 |
| `paced_http` | 已准入的 paced HTTP 操作 | §5.6 的 request、pacing 與必要 persistence 清理全部確認 |
| `callback_http_port` | `C=1` 且實際啟動或正在啟動非零固定 HTTP 埠 listener | 對應啟動已結束，listener 確認關閉，相關 socket 清理完成 |
| `callback_tcp_port` | `C=1` 且實際啟動或正在啟動非零固定 TCP 埠 listener | 對應啟動已結束，listener 確認關閉，相關 socket 清理完成 |

一般 HTTP 的 challenge／branch 容量屬本題私有。callback active、created 與 accepted connections 按全部 `N` 題靜態分配，不跨波歸還。這些資源的回收失敗仍影響本題結果。只有上表列出的跨波重用資源參與 slot 交接判定。

交接演算法如下。

1. 後續題目最早在自己的 `start_i` 啟動，前題提早完成不提前下一波。
2. 前序 Run 尚在收尾時，等待其交接結果，等待上限為本題原有 `deadline_i`。等待期間可由本題取消或整批取消中止。
3. 前序 Run 回傳空的 `unconfirmedSlots`，且本題未取消、窗口仍有效，才可開始本題求解。前序 Run 的 `status` 或 `issue` 不單獨決定是否可交接。
4. 前序 Run 回傳非空的 `unconfirmedSlots`，或其執行異常退出而無法取得可靠的釋放結果，該 slot 不再用於本批後續求解。收到明確未知結果後不另加等待時間。
5. 若等待到本題 `deadline_i` 仍無交接結果，該題直接依交接失敗結案，保留前序 Run 的追蹤與清理責任。後續波次只有在收到前序 Run 的可信空集合後方可重新使用該 slot。
6. 因第 4 或第 5 項未啟動的題目固定記 `status: 'failed'`、`code: 1`、`issue: 'slot_release_unconfirmed'`。不建立求解會話、不占用新名額，不製造虛構的 outcome 或 usage。
7. 準備拒絕、提前取消、截止或交接失敗而未實際啟動的題目，不能覆蓋該 slot 仍待確認的前序交接狀態。
8. 已生效的個別或整批取消依 §6.7 處理。未發生資源交接阻塞而單純錯過窗口時使用 `deadline_before_start`。
9. 不因等待而延後 `deadline_i`，不重排題目、不移至其他 slot、不增加其他題的份額。

交接等待的上限只限制後續題目的啟動決策。前序 Run 的清理、必要紀錄及已啟動工作的追蹤仍須依 §6.7 完成，不得以丟棄 Promise 宣稱資源已釋放。

名額守恆包含正常在途及未確認回收的保留量。未確認資源仍按其原有份額計入，不得因前序 Run 已返回結果而從總量中扣除。

#### 驗證保留時間

每個子 Run 的 `RunBudget.limits.wallClockMs` 必須為 `L`，`verifyReserveSeconds()` 沿用原公式：

```ts
const wall = Math.max(1, L / 1000);
const reserve = Math.min(
  Math.max(60, Math.ceil(wall * 0.05)),
  Math.max(1, Math.floor(wall * 0.25))
);
```

`verifyTimeRefusal()` 仍以毫秒檢查剩餘時間。

批次 `L < 1000` 時，整批啟動前拒絕，避免拆出連最小驗證保留時間都容納不了的窗口。`L = 1000` 時不保證具備實際啟動驗證的時間，剩餘不足仍須由原判斷拒絕。

不能為了使短窗口可驗證而降低原驗證保護或忽略 `requireVerification`。

確定的時間上限涵蓋求解准入窗口。準備與收尾的實際程序時間不在此數學保證內，與現行 Run 定義一致。

### 5.5 模型在途名額

先以原有規則求出有效上限：

```ts
const M = budget.maxConcurrentModelRequests
  ?? (budget.solverMaxBranches > 0
    ? Math.min(16, budget.solverMaxBranches + 2)
    : undefined);
```

- `M === undefined` 時保留未設定且未啟用分支的原行為，不額外發明全域固定數值。
- `M !== undefined && M < C` 時整批拒絕。
- 其他情形使用 `share(M, C, slot(i))`。
- 最後一波未使用的 slot 不重新分配。

各題建立私有 `RequestSemaphore`。同一題的 lead、branch、verifier、壓縮及重試共用該題名額。

在任一波次：

\[
\sum_{i\in active}modelSlots_i\leq M
\]

原始名額由啟用分支推導時，也必須將推導後的分配值明確傳給 gateway，不能讓子 Run 再次由 `solverMaxBranches` 推回完整原值。

拒絕訊息：

```text
blocked_configuration: effective model request limit is smaller than concurrency; reduce --concurrency
```

`solverMaxBranches` 本來即為每題的並發限額，維持原值，不能藉由建立獨立 Run 增加原本允許的單題分支數。

#### 模型名額的取得、結算與釋放

模型准入、Token 結算及模型在途名額是三項不同的狀態。每次 attempt 分別追蹤是否已取得名額、是否已完成預算預留、是否進入實際 `fetch` 呼叫、是否已取得可信終止訊號。

`BudgetPort`、`RunBudget` 與 `BranchBudget` 增加對應的未送出撤銷操作：

```ts
cancelUnsentModelCall(cap: number): void;
```

該操作只由持有本次成功准入結果的宿主 attempt 呼叫。每次預留只能終結一次，撤銷與 `settleModelCall()` 互斥。`BranchBudget` 同步撤銷本分支及父 Run 的相應預留。

| 情況 | `modelCalls` | `tokens` | `reserved` | `usageUnavailable` |
|---|---|---|---|---|
| 排隊中取消，或取得名額後因截止而未准入 | 不增加 | 不增加 | 不增加 | 不增加 |
| 已准入，因截止或取消而確認未進入實際 `fetch` | 撤銷本次增加 | 不增加 | 撤銷本次 cap | 不增加 |
| 已送出，取得可信 usage | 保留 | 依原規則結算 | 結清本次 cap | 不增加 |
| 已送出或送出結果未知，未取得可信 usage | 保留 | 不估算 | 結清本次 cap | 增加一次 |

撤銷只適用於可由 host 證明尚未送出的准入。已進入實際 `fetch` 呼叫後，即使隨即拋錯、連線失敗、被中止或沒有回覆，也不退還已消耗的模型呼叫。

實際送出前先完成 payload、cap、signal、Run 截止及必要的紀錄檢查。未送出的 attempt 保留既有 `model.response` 的 `sent:false` 事實，不得虛構已送出的請求或工具／訊息已送達事件。若送出前已留下請求紀錄而在最後准入被拒，須以關聯的 `sent:false` 回應明確標示該筆未送出，不能將它計為已送出或已送達。

模型名額的釋放條件如下。

- 尚未啟動 adapter 的拒絕，完成相應預算撤銷後即可釋放已取得的 semaphore 名額。
- 已啟動 adapter 的 attempt，須取得底層事件串流的終止事件、確認迭代結束或確認終止性例外，並確認其已啟動的本機 transport 不再執行該請求，完成必要結算及紀錄後才釋放。
- `AbortSignal.aborted`、呼叫 `abort()`、上層 Promise 返回、`Promise.race()` 勝出或 `ABORT_GRACE_MS=500` 到期，均不能單獨證明底層 attempt 已終止。
- 保留 500 ms 作為中止後等待 adapter 交回部分內容的既有期限。超過期限可結束對 Pi 的輸出，但必須持續追蹤底層生命週期。停止輸出後不得因消費迴圈提早 `return` 就判定釋放。
- 尚未確認終止時，名額保留在本 Run，不得交給同題排隊請求。收尾時停止准入，對本題 dispatcher 執行有界關閉或銷毀，並核對已啟動 attempt 的終止事實。
- 若至收尾判定仍無法證明終止，記錄清理失敗，`unconfirmedSlots` 加入 `model`。不得以無條件 `finally { release() }` 歸還名額。遲到的完成事件不得再次結算、追加已關閉的 trace 或改寫已發布結果。

在 `M` 有定義時，任一時刻的全批實際在途及未確認保留名額須符合：

\[
activeModelRequests + heldUnconfirmedModelSlots \leq M
\]

兩項按互斥狀態計數，同一名額不得重複相加。`M` 未設定時仍須追蹤已啟動 transport 的清理與跨波交接，不額外建立新的模型並發上限。

本項確認的是 host 可觀測的 SDK 與本機 transport 生命週期，不宣稱已取得遠端 provider 停止推理或停止計費的證明。

### 5.6 HTTP 速率、突發與在途

#### Origin 分組

使用與 `http-tools.ts` 相同的 `new URL(url).origin` 正規化規則，涵蓋 primary target 及 `extraTargets` 的 HTTP(S) 項目。

- 同一題相同 origin 只計一次。
- TCP target 不建立 HTTP bucket。
- 不同 scheme、host 或有效 port 分開計算。
- 所有 redirect hop 仍由原 HTTP adapter 重新檢查授權及准入。
- 不允許模型指定 bucket key。

對 origin `o`，令 `K_o` 為任一固定波次內具有此 origin 的題目數最大值。

```text
K_o = max over waves(
  number of distinct challenges using origin o in that wave
)
```

每一波依清單順序為該 origin 的題目編號 `j=0…K_o-1`。這是固定的 origin 名額，不依執行結果改動。

若 `httpBurst < K_o`，整批拒絕。

對原值 `B = httpBurst`、`R = httpRatePerSecond`：

\[
B_{o,j}=share(B,K_o,j)
\]

\[
R_{o,j}=R/K_o
\]

每題可同時擁有多個不同的 origin 配置，不能只改一個 `Budget.httpBurst` 就視為完成。

對浮點 rate：

- 必須為有限正值。
- 拆分後為零或非有限時拒絕。
- 計算採保守向下取值，或以原 rate 的精確有理表示進行比較，保證所有份額相加不大於原 rate。
- 不使用 `Math.max(1, rate)`，允許原本合法的小數速率。
- 使用單調時間計算補充量，處理時間回退與數值溢位時保持 fail-closed。

#### 跨波突發量

只拆每波速率與 burst 仍可能在波次邊界重複取得完整 burst。每個 origin 的靜態名額採以下初始化規則。

1. 第一次被規劃使用時，初始 token 為 `B_o,j`。
2. 後續波次再次使用該名額，初始 token 固定為 `0`。
3. 每個 bucket 的初始計時點固定為所屬窗口的 `start_i`。即使第一次請求晚於窗口開始、bucket 延遲建立或 Run 因交接而延遲啟動，仍以 `start_i` 計算本窗口內的補充量。
4. 在第一次准入時，依 `initialTokens`、`start_i`、當前單調時間及該 origin 的 rate 計算可用 token，最高為 `B_o,j`。前一題剩餘 token 不轉移，前一題失敗或未啟動也不重設後續波次的初始 token。
5. 時間回退時不得向前移回已使用的補充基準。`undo()` 只撤銷未真正發出的預留，父 Run 與分支計數均只能撤銷一次，回補後不得超過 bucket 容量。

不跨 Run 共享可變 bucket。

每個靜態名額的任意時間區間內，准入量不得超過其 burst 加上該區間的補充量。各名額相加仍符合原 origin 的限制：

\[
admitted_o([a,b])\leq B+R(b-a)/1000
\]

只有一題使用的獨立 origin 保持原值與滿桶起始。多波重複使用同一 origin 時，後續起始較保守是維持獨立與整批上限所需的代價。

#### HTTP 在途

`HTTP_IN_FLIGHT.challenge=8`、`branch=6`、`pacedChallenge=1` 維持原值。

若 `allowHttpBodyPacing === true`：

- `C > 2` 整批拒絕。
- `pacedRun_i = share(2, C, slot(i))`。
- 實際准入仍同時受每題 `pacedChallenge=1` 限制。

若 pacing 禁用，保留原工具及參數拒絕行為，不新增能力。

`RunBudget.admitHttp()` 與 `RunBudget.admitHop()` 必須自行執行 §5.4 的 Run 硬截止檢查。`admitHop()` 在扣除 hop 或 bucket token 前檢查，拒絕時不增加 hop、不消耗 token。每次 redirect 仍須重新經過授權、origin、時間及 hop 准入。

HTTP adapter 保留現有的操作 deadline、DNS 等待中止、逐 hop 授權及同步撤銷未使用預留。`http-tools.ts` 在 host 介面區分已確認清理與 `HttpRefused('cleanup_unknown')`，以底層事件決定釋放。

- 尚未建立任何 request 且沒有待完成的寫入工作，可以確認未占用相應 transport。
- 已建立的每一筆 `ClientRequest` 都須收到 `close`，已啟動的 pacing writer 必須結束，已開始的必要 persistence 必須完成或確認終止。
- `destroy()`、收到 headers、收到回應內容或上層 Promise 被拒絕，都不能單獨視為清理完成。
- 沿用 `CLEANUP_GRACE_MS=1000` 作為 HTTP 清理等待上限。超過期限仍有未確認工作，或清理本身無法確認，返回 `cleanup_unknown`，不得以原始取消或一般 transport 錯誤遮蔽。
- `tools.ts` 移除無條件 `.finally(release)`。成功及已確認清理的一般拒絕，只釋放一次。`cleanup_unknown` 或無法辨識清理結果的異常保留相應在途名額，向本題回報清理失敗。
- 未確認的 paced HTTP 名額同時記入 `unconfirmedSlots` 的 `paced_http`。一般 HTTP 的未確認名額仍保留在本題，不因其沒有跨波共用上限而忽略清理失敗。

全批任一時刻均須符合：

\[
activePacedRequests + heldUnconfirmedPacedSlots \leq 2
\]

已送出的 hop、已消耗的 token 與未確認釋放的在途名額分別記帳，任何一種中止都不得退還已送出 hop 的消耗。

### 5.7 Callback 限額

原常數：

| 維度 | Session | Challenge | Run |
|---|---:|---:|---:|
| Active | profile 有效值，預設 4，最大 6 | 8 | 16 |
| Created | 32 | 64 | 128 |
| Local accepted connections | — | — | 16 |

定稿採以 `N` 靜態切分跨 Run 的 callback 額度。這比僅按有效並發切分更保守，可避免前一波 `cleanupUnknown` 時重用仍可能存在的通道或連線名額。

```ts
const callback = {
  active: Math.min(8, share(16, N, i)),
  created: Math.min(64, share(128, N, i)),
  connections: share(16, N, i)
};
```

對啟用 callback 的配置，任一必要份額為零時整批拒絕。因而啟用 callback 時本設計最多接受 16 題，降低並發不能恢復累積資源份額。

未啟用或明確禁止 callback 時不因題數超過 16 拒絕，原拒絕原因仍保留。

```text
blocked_configuration: callback capacity cannot provide a positive allocation to every challenge
```

`CallbackManager` 新增內部選項：

```ts
runLimits?: CallbackRunLimits;
```

有效限額同時應用於 `reserve()`、`limits()`、`snapshot()` 與 local backend 建構。session、challenge 及 Run 三層上限須同時滿足。

#### 建立結果與配額記帳

`callback/types.ts` 增加可由 host 辨識的建立失敗分類：

```ts
export type CallbackCreateDisposition =
  | 'not_created'
  | 'unknown';

export class CallbackCreateFailure extends CallbackRefused {
  constructor(
    code: string,
    readonly disposition: CallbackCreateDisposition
  ) {
    super(code);
  }
}
```

成功仍沿用 `CallbackBackend.createChannel()` 既有返回型別。新增分類只供 host 判斷配額與清理，不將內部狀態、原始錯誤或 endpoint 回覆提供給模型。

所有建立操作在第一次 `await` 前同步預留 active 與 created。預留終結時須以同一個同步狀態轉換完成，不得在預留刪除與實際占用登記之間留下可再次准入的空隙。

| 建立結果 | Active | Created |
|---|---|---|
| 確認未建立 `not_created` | 退還預留 | 退還預留 |
| 成功建立並保持開啟 | 持續占用 | 永久計入一次 |
| 成功建立後因取消或停止而立即確認關閉 | 確認關閉後釋放 | 永久計入一次 |
| 成功建立但未確認關閉 | 保留占用及可用的通道紀錄 | 永久計入一次 |
| 建立結果 `unknown` | 保留占用 | 保守計入一次 |

`not_created` 僅適用於 host 可證明沒有建立通道的情況，例如送出前的明確拒絕，或本機 backend 確認啟動失敗且未留下通道或 listener 的情況。

遠端 POST 一旦進入 `fetch`，連線中斷、逾時、redirect 拒絕、非成功回應、回應無法解析、回應缺少必要欄位等，若無明確未建立證明，一律歸為 `unknown`。未帶上述專用分類的例外預設為 `unknown`，不得依一般 `CallbackRefused` 的字串或錯誤碼推定未建立。

`CallbackManager` 的計數必須涵蓋待決預留、已登記通道及沒有可用 token 的未知建立。成功但未交付給呼叫者的建立同樣保留累積計數。不能只用目前 `channels.size` 或可見通道數推導 created。

沒有可信 token 的未知建立保留原 session、challenge、Run 的配額占用與 `cleanupUnknown:true`，不虛構可供模型操作的 channel，不自動重新建立。可用去敏計數保存未知建立事實，不能將 token 或原始建立回覆寫入公開結果。

#### 關閉確認

`CallbackBackend.closeChannel()` 的成功必須表示該通道已確認關閉。`closeAll()` 保留既有結果結構，並可在部分關閉成功時提供額外的 host 內部確認清單：

```ts
export interface CallbackCloseResult {
  cleanupUnknown: boolean;
  channelStats?: Record<string, CallbackChannelStat>;
  confirmedClosedTokens?: readonly string[];
}
```

`CallbackBackend.closeAll()` 返回 `Promise<CallbackCloseResult>`。`confirmedClosedTokens` 只用於 backend 與 manager 之間的逐通道核對，不進 snapshot、trace、工具結果或批次報告。全部確認成功時可省略該欄位，維持既有 `{ cleanupUnknown: false }` 的返回形狀。

遠端 backend 遵循以下規則。

1. `closeChannel()` 只在 DELETE 取得既有成功確認後移除對應 `openTokens`。失敗的 token 必須保留，供既有 `closeAll()` 收尾重試。
2. `closeAll()` 檢查每個 `Promise.allSettled()` 結果、清理期限及仍受追蹤的 token。不得將 `allSettled()` 完成本身轉換為成功。
3. 任一 DELETE 於收尾後仍未確認、被拒絕、逾時或尚未結束，返回 `cleanupUnknown:true`。部分成功時只回報已確認的 token。
4. 原先單通道關閉失敗、同次收尾重試成功時，該 token 可視為已確認關閉。沒有其他未確認資源時返回 `cleanupUnknown:false`。
5. 保留既有 endpoint 限制、bearer token 遮蔽、禁止 redirect、請求逾時及清理等待上限，不新增建立重試或其他遠端操作。

`CallbackManager.closeAll()` 先停止新建立，對已知開啟通道逐筆處理關閉結果，再執行 backend 整體收尾，並處理尚在建立中的通道。

- 單筆 `closeChannel()` 成功、backend 明確列入已確認清單，或 backend 明確確認所涵蓋的全部通道已關閉，才能更新相應紀錄的 `open:false` 與 `closedAt`。
- backend 整體成功只能涵蓋其實際追蹤及確認的通道，不能消除缺少 token 的未知建立、尚未完成的建立或未確認的 listener。
- 未確認通道維持 `open:true`、`closedAt:null`，保留 active。通道統計資料本身不能證明已關閉。
- `closeAll()` 的拒絕、未確認結果及逾時必須反映於 manager 的 `cleanupUnknown`。`CLOSE_GRACE_MS=4000` 仍為既有有界等待的基準，不因重試或遲到結果無限延長。
- 建立於停止後才完成時，須立即嘗試關閉，不交付給呼叫者。已確認關閉可不加入可見通道清單，但仍計入 created。未確認關閉須保留可追蹤紀錄與清理失敗。
- 已因超過清理期限而結案的未知結果，不得由遲到的成功事件改寫已發布紀錄。

保留 `CallbackManager.closeAll(): Promise<void>` 的既有呼叫契約，由 manager 的 `snapshot().cleanupUnknown` 提供最終清理事實。Run 執行器須在回收後讀取並檢查，即使 `channels.length === 0` 亦然。存在未確認建立或關閉時必須保存必要去敏證據，不得回報 `completed/code:0`。

#### Local callback 連線與固定埠

`LocalPassiveCallbackBackend` 維護一個涵蓋 HTTP 與所有 TCP channel 的 accepted socket 集合。每條連線在接受時同步准入，僅在 socket `close` 時解除。原有分通道集合繼續負責歸屬、統計及清理。

單題未指定子配額時，HTTP 與全部 TCP channel 合計最多 16 條 accepted connections。批次套用本題 `connections` 份額。這項合計限制同樣收緊單題既有行為。

當 `backend === 'local-listener'`，且 `C > 1`、`httpPort` 或 `tcpPort` 任一為非零時，整批拒絕：

```text
blocked_configuration: concurrent local callbacks require dynamic ports
```

`C=1` 可保留固定埠。backend 必須分別追蹤 HTTP 與 TCP listener 的啟動、關閉及 socket 結束，包含正在啟動時收到取消的情況。呼叫 `server.close()`、清空集合或中止建立 Promise 均不足以證明埠已釋放。

未確認固定埠回收時，依協定將 `callback_http_port` 或 `callback_tcp_port` 加入本題 `unconfirmedSlots`。無法精確辨別所影響的固定埠時，保守保留本題所有可能已啟動的固定埠。不得自動換埠。

遠端 backend 的服務端物理連線不在本機 accepted socket 計數的可觀測範圍內。遠端通道依 active、created 與上述建立及關閉確認契約管理。

### 5.8 Prefetch 累積限額

現行 `crate-prefetch.ts` 與 `dep-prefetch/types.ts`、`archive.ts` 的累積限額都以整批為來源。

| 類別 | 原值 | 分配 |
|---|---:|---|
| Cargo lockfiles | 16 | `share(16,N,i)` |
| Cargo lockfile 總位元組 | 8 MiB | `share(8 MiB,N,i)` |
| crates | 2000 | `share(2000,N,i)` |
| crate 總位元組 | 1 GiB | `share(1 GiB,N,i)` |
| Maven POM 掃描份數 | 16 | `share(16,N,i)` |
| 文字掃描份數 | 64 | `share(64,N,i)` |
| 文字掃描總位元組 | 4 MiB | `share(4 MiB,N,i)` |
| Maven artifacts | 200 | `share(200,N,i)` |
| Maven 總位元組 | 512 MiB | `share(512 MiB,N,i)` |
| runtime URLs | 4 | `share(4,N,i)` |
| runtime 總位元組 | 1536 MiB | `share(1536 MiB,N,i)` |

保持以下單件限制：

- Cargo 單 lockfile 1 MiB、單 crate 64 MiB。
- Maven 單 POM 1 MiB、單 artifact 64 MiB、最大解析深度 8。
- 單文字檔 256 KiB。
- 單 runtime 檔案 1 GiB。
- 單次解壓 50000 檔、2 GiB。
- 原 redirect、timeout、idle timeout、單下載最大重試及最大嘗試次數。

`runtimeMaxTotalAttempts=20` 的現行作用域是每次 `safeOfficialDownloadToFile()`。批次不得增加 runtime URL 總數或單 URL 的嘗試上限。

#### 份額為零

預取是可選能力。某類必要份額為零時，該類別直接：

```ts
{
  result: 'skipped',
  reason: 'batch_allocation_zero',
  mounts: []
}
```

不執行該類下載、不建立該類掛載，其他預取與求解照常執行。

例如五題批次的 runtime URL 分配為 `[1,1,1,1,0]`。第五題不會重新取得預設值 `4`。

禁止使用會將 `0` 換回預設值的 `||`。

#### 限額實際生效位置

1. 掃描上限同時傳入容器掃描腳本與 host 回傳資料檢查。
2. 每題、每類預取分別維護數量及累積內容位元組計數。單題 `launch()` 使用原有效上限，批次使用已分配份額，零份額不得套回預設值。
3. crate、Maven artifact、runtime URL 在接受本題對應項目前先核對數量上限。下載、私有 cache 命中與唯讀 seed 命中均受相同數量限制。既有同題去重規則保留，transport 嘗試數另計。
4. 所有經 cache 或 seed 接受的成品，均須在讀取、複製、stage、解壓及掛載前檢查單件上限與本題剩餘總額。先檢查已知大小，再以受限讀取核對實際內容長度。不得僅相信 metadata。
5. crate 改為受剩餘額度限制的串流讀取。Maven 在 checksum、成品下載與 staging 各階段核額。runtime 在 URL 萃取、下載、續傳、cache／seed 命中、解壓及掛載各階段核額。
6. 每件驗證通過且接受的 cache／seed 成品按實際內容位元組計入一次。由已計入的私有成品複製到本題 stage 或重新讀取已 stage 的 POM，不重複計入同一份內容。
7. 網路下載由本題私有計數器逐段記錄已接受的 payload。即使其後失敗、checksum 不符、解壓失敗或重試，已接受的內容位元組均不退還。續傳或伺服器忽略 Range 時重新接收的內容也計入。
8. 已記帳的下載成品在同一次預取流程內發布、stage 或解壓時不得重複計為 cache 命中。採用既有續傳檔案時，未由本次下載計數涵蓋而實際接受的內容也必須納入單件及累積上限。
9. Maven 網路 checksum 回應維持單次 1024 bytes 限制，接受的回應內容計入本題 Maven 網路資料總額。讀取本機 sidecar 使用相同的受限解析，不將其當作新的網路下載。
10. 份額不足時拒絕該項，不能藉由 cache miss、重新下載、切換 checksum、重新解壓或移除失敗項目重置已消耗的額度。依原預取失敗語義移除受影響的掛載。

單題與批次均適用失敗下載內容位元組不退還的收緊規則。原有成功成品與掛載摘要仍須如實表示實際成功項目，不能用成功摘要反推尚可消耗的額度。

數學保證針對 host 准入的下載項目、接受的內容位元組與原設定的重試界線。網路協定標頭、TLS framing、核心緩衝及收到後拒絕的超額網路封包不屬於原有 `totalBytes` 可控制的實體流量指標。

#### 預取並發

目前 `prepareToolImage()` 依序執行 Cargo 與 dependencies，dependencies 內依序處理 Maven、runtime。

批次採清單順序逐題執行 prefetch。不得直接 `Promise.all` 啟動 N 組下載或解壓程序。這樣保持原有預取在途特性，求解並發由後續波次控制。

---

## 6. 啟動、準備、執行及落盤

### 6.1 唯一 CLI

```text
launch.ts --profile <path> [既有單題選項]
launch.ts --profile <path> --challenge <id> [既有單題選項]
launch.ts --profile <path> --batch [--batch-id <id>] [--concurrency <n>]
```

`batch.ts` 只導出程式化 `launchBatch()`，沒有第二個 CLI main。

```ts
export type ParsedCli =
  | { mode: 'single'; options: LaunchOptions }
  | { mode: 'batch'; options: BatchOptions };

export function parseCliArgs(
  argv: readonly string[]
): ParsedCli;
```

共用一套參數詞彙與解析器。原 `parseLaunchArgs()` 作為單題解析入口，對批次參數拒絕，避免既有呼叫者誤將批次參數交給 `launch()`。

| 參數組合 | 行為 |
|---|---|
| 單題清單，無選題旗標 | 原單題執行 |
| 多題清單，無選題旗標 | `Blocked`，提示 `--challenge` 或 `--batch` |
| `--challenge <id>` | 僅選取該題 |
| `--batch`，清單只有一題 | 合法的單項批次 |
| `--batch --challenge` | `Blocked` |
| `--batch --run-id` | `Blocked`，改用 `--batch-id` |
| 非批次使用 `--batch-id` 或 `--concurrency` | `Blocked` |
| 批次指定非 `isolated` experience | `Blocked`，包含 `C=1` |
| 非正整數、缺值、重複關鍵選項、未知旗標 | `Blocked` |
| 程式化批次收到 `runId`、`challenge` 等互斥欄位 | 執行期同樣拒絕 |

保留 `--tool-image`、`--allow-host-jobs`、`--product`、`--runs-root`、現有 proxy 與 timeout 選項。不能將現有布林旗標改為隱含開啟。

選擇此 CLI 形態可直接沿用 `scripts/pi-task-progress.ts` 的命令辨識與即時進度轉送，因此不修改該腳本。

### 6.2 準備階段分層

#### 全域結構

先讀取一次 profile 與 challenge list：

- 嚴格驗證 profile schema、必要欄位及未知鍵。
- 驗證清單 JSON、頂層欄位、全域 timeout、非空陣列。
- 建立唯一合法 ID 索引，拒絕無法定位的 entry、非法 ID 或重複 ID。
- 以同一份記憶體清單快照完成後續選取與規劃，禁止每題重新讀取可能已改變的清單。

`--challenge` 只對所選題目解析完整欄位、材料與 target。其他題只參與必要的身分索引與唯一性確認，不檢查其材料、路徑、題目內容或可達性。

#### 全域拒絕

下列錯誤在批次啟動任何子題工作前拒絕：

- profile、清單結構或唯一 ID 無效。
- CLI 互斥或選項不合法。
- 批次分配無法滿足原授權。
- 部署模式、隔離、callback 共用配置或 Pi 控制設定不合法。
- 產品共用資產、Skill routing 驗證或工具映像檢查失敗。
- 批次目錄不可安全建立。
- 批次明確要求共用可變經驗檔。

先完成可純計算的分配、部署與互斥檢查，再執行影像查驗等有副作用的準備步驟。

#### 單題拒絕

以下在合法 ID 已可定位時只影響該題：

- 題目未知欄位、statement 設定不合法、缺少必要輸入。
- target／extraTargets 格式不合法。
- 材料不存在、非普通檔案、符號連結、重名、保留名稱。
- 個別材料含控制秘密。
- 個別題目可達性失敗。
- 該題準備工作無法完成。

批次中，先純解析每一筆 entry 的 target，將解析失敗者保存為該題的準備錯誤。有效 target 才能參與 origin 規劃。無論 target 是否有效，原 `N` 與該題的其他份額均保留。

準備拒絕寫入該題 `evidence/run-prep-rejection.json`。不可達時另保留原 `evidence/challenges.json` 結構與 `rejected:true`，內容只有該題。

一般依賴預取失敗仍按原機制記為 `failed/skipped` 並移除受影響掛載，避免擴大為整題準備拒絕。若無法安全建立必要目錄、證據或隔離邊界，該題不得進入求解。

一般 I/O 程式錯誤、排他目錄衝突或拒絕證據本身無法落盤，須區分為 `failed/code:1`，不可偽裝成可預期的材料配置拒絕。

### 6.3 目錄與身分

單題既有布局保留：

```text
<runsRoot>/<runId>/
  engine/
  workspace/<challengeId>/
  state/
    jobs/
    completion/
    run.json
  evidence/
  trace.jsonl
  blobs.jsonl
```

批次採：

```text
<runsRoot>/batches/<batchId>/
  batch.json
  runs/
    run_<UUID-A>/
      engine/
      workspace/<challengeA>/
      state/
        jobs/
        completion/
        experience.jsonl
        prefetch/
      evidence/
      trace.jsonl
      blobs.jsonl
    run_<UUID-B>/
      ...
```

`batch.json` 只負責將 challenge ID 映射至相對的子 Run 目錄與結果。

- 預設 `batchId = batch_${randomUUID()}`。
- 每題 `runId = run_${randomUUID()}`，不從題目文字拼接。
- 使用者指定的 `runId`、`batchId` 維持合法字元與禁止點開頭規則。
- `batches` 是 `<runsRoot>` 下保留的批次父目錄名稱。`prepare.ts` 在建立任何單題 Run 子目錄前拒絕 `runId === 'batches'`，拋出 `new Blocked('invalid run id')`。CLI 與程式化單題入口均適用，不能因該目錄尚不存在而放行。
- 保留 `outsideRepositories()`、`resolveReal()`、`realpath()` 及 repository/common-dir 防線。
- 批次的 `batches` 父目錄必須確認為預期根下的真實目錄，拒絕符號連結替換或越界。
- 可共用父目錄使用遞迴建立。Run 與 batch 葉目錄使用 `mkdir(path,{mode:0o700})`，禁止 `recursive:true`。
- `EEXIST` 一律拒絕，已存在的空目錄也不接管。單題 Run 葉目錄衝突拋出 `new Blocked('run directory already exists')`，完整訊息固定為 `blocked_configuration: run directory already exists`。
- 批次根目錄衝突屬全域拒絕。已規劃的子 Run 葉目錄衝突記 `failed/code:1`、`issue: 'directory_conflict'`。
- 不對已存在的目錄清空、覆蓋或刪除既有內容。
- 所有 private directories 使用 `0700`，敏感 JSON、trace、blob 及暫存檔使用 `0600`。
- 原固定材料完成後保留 `0444`。

單題目錄衝突不再先以 `readdir()` 判斷是否為空。驗證須同時覆蓋既有非空目錄、空目錄、並發建立及保留名稱，確認拒絕原因精確且舊資料原封不動。

工具容器名稱或前綴需包含由 host 生成的獨立實例 UUID，避免分別使用不同 `runsRoot` 卻指定相同 `runId` 的同行程 `launch()` 撞名。不得讓回收程序只靠可重複的題目 ID 判定所有權。

### 6.4 私有 prefetch 與唯讀預熱來源

`prepareToolImage()` 接收一題與已查驗的唯讀 image metadata。批次每題固定使用自己的可寫 cache 與 stage。

```text
<runDir>/state/prefetch/crates/
<runDir>/state/prefetch/deps/
<runDir>/state/crates/
<runDir>/state/deps/
```

`cacheDir` 一律表示本次預取可寫位置。Cargo 與 dependencies 的內部預取選項增加：

```ts
readonly seedCacheDir?: string;
```

批次入口的接線如下。

| 使用者選項 | 唯讀來源 `seedCacheDir` | 私有可寫 `cacheDir` |
|---|---|---|
| 未指定 `crateCache` | 無 | `<runDir>/state/prefetch/crates/` |
| 指定 `crateCache` | 使用者指定的既有 Cargo cache | `<runDir>/state/prefetch/crates/` |
| 未指定 `depCache` | 無 | `<runDir>/state/prefetch/deps/` |
| 指定 `depCache` | 使用者指定的既有 dependencies cache | `<runDir>/state/prefetch/deps/` |

單題 `launch()` 保留既有可寫 cache 選項與預設位置。`prefetch-cli.ts` 保留現有 `--dep-cache` 預熱能力，不增加 CLI 參數或新的下載來源。已存在的 Cargo cache 可透過批次 `--crate-cache` 作為預熱來源。

#### 唯讀來源規則

1. 批次只以唯讀方式查找本題實際需要的 cache key。不得在 seed 中建立目錄、lock、暫存檔、續傳檔、metadata、sidecar、解壓目錄或其他內容，不得修改、刪除、修復或更新既有檔案。
2. seed 與本批私有可寫目錄必須分離。正規化並核對實際路徑，拒絕越界、符號連結替換、非普通成品檔案及可能使本批寫入 seed 的目錄重疊。不得由不可信 metadata 組成未經驗證的讀取路徑。
3. 依序查找本題私有成品與對應 seed。只接受完整驗證的成品，且須符合 §5.8 的單件、數量及累積額度。超額直接拒絕，不得改走下載以規避限制。
4. 對 seed 的校驗及複製必須涵蓋同一份實際內容。可使用同一受限讀取取得已驗證的 bytes，或以私有排他暫存檔承接串流並完成校驗。校驗通過前不得發布成品、stage、解壓或掛載。不可先驗證一份內容，再按原路徑無條件複製另一份可能已變更的內容。
5. 私有成品必須是獨立副本，不採用指向 seed 的符號連結或共用 inode 的硬連結。其他題不得讀取本題新增的成品。
6. seed 缺少成品、checksum 不符或資料不完整時，視為未命中。只在原有下載授權及本題剩餘額度內使用原有下載路徑，全部落盤於本題私有位置。沒有可用下載結果時依原預取失敗語義處理。
7. 命中時不發起對應的下載請求，不啟動 seed 寫鎖或續傳流程。重用 seed 不能繞過既有來源、平台、架構、解壓與掛載限制。

#### 各類成品驗證

| 類別 | 讀取及驗證 |
|---|---|
| Cargo | 使用本題已解析 `Cargo.lock` 的合法 checksum 尋找 `<sha256>.crate`。完整計算 SHA-256 並與 lockfile 比對，接受後複製至本題私有 Cargo cache。容器取用的 `/cache` 僅指向本題私有位置 |
| Maven | 按既有合法座標與相對路徑查找成品及 sidecar。存在 `.sha256` 時必須完整驗證 SHA-256，僅在 `.sha256` 不存在時才接受符合既有規則的 `.sha1`。不得以較弱 sidecar 掩蓋已存在但不符的 SHA-256。校驗通過後將成品與對應 sidecar 一起發布至本題私有位置，已 stage 的 POM 從本題 stage 讀取 |
| Runtime | 只處理本題已通過 HTTPS、allowlist、平台與架構檢查的 URL。按既有 URL key 讀取 `runtime/url-<urlKey>.json`，核對 URL、合法 SHA-256、與該 URL 相符的允許副檔名及有效大小，重新計算壓縮檔完整 SHA-256 與實際位元組數。校驗通過後複製私有壓縮檔，沿用正式下載路徑的 archive magic 與安全解壓防線 |

不得直接信任或掛載 seed 的 `runtime/unpacked/`、`.ctf-ready`、`.part`、lock 或任何既有解壓目錄。runtime 一律在本題私有位置解壓並建立掛載。

Maven sidecar 與 runtime metadata 的 checksum 校驗保留既有快取完整性語義。checksum 與 metadata 均由同一 seed 提供時，不能據此宣稱另有獨立的來源真實性證明。

所有實際掛載來源只能來自該題私有 cache、stage 或既有唯讀產品資產。不得掛載 seed 根目錄、整個批次 cache 根或另一題的材料。

`formatToolSummary()` 依該題實際 mounts 生成。`CTF_DEPS` 只在該題確有對應掛載時提供。

### 6.5 經驗與裁判

**批次經驗固定隔離。**

- 未指定 `experience` 時使用 `'isolated'`。
- 明確指定 `'isolated'` 時同樣使用該題 `state/experience.jsonl`。
- 指定任意其他路徑均在啟動前 `Blocked`，即使並發為 1。
- 不讀取既有共用經驗、不把同批內容合併回共用檔案。
- `profile.experience.save` 維持原控制作用。

單題 `launch()` 保留原有跨 Run 經驗檔支援。顯式或預設使用共用經驗檔的獨立單題任務仍屬原功能，不可宣稱其具有批次的經驗隔離保證。

**裁判只綁定本題。**

```ts
const judge = options.completionJudges
  && Object.hasOwn(options.completionJudges, challenge.id)
  ? options.completionJudges[challenge.id]
  : undefined;
```

傳入 `Candidates` 的裁判映射使用無原型物件或等價的安全映射，只含本題的裁判。不得保留完整跨題 registry。

保留原裁判閉包的 `submit()`、scope、限制與 `usedBeforeRun`。不得因改變 Run 目錄而重置外部授權的既有使用額度。

`run.start.judges` 最多列出本題 ID。其他題目的裁判資訊不得進入該題 trace。

外部提交結果未知時仍保存 unknown 和已占用嘗試，禁止批次排程器自動重啟或重送。跨獨立啟動的真實提交歷史仍由既有可信 host 與原授權機制負責。

### 6.6 單題生命週期

`executeSingleRun()` 完成下列順序：

1. 確認本題尚未取消，且窗口仍有效。
2. 建立自己的 trace、redactor、RunBudget、AbortController、agent registry、problems。
3. 建立自己的 ToolContainers、JobManager、CallbackManager、Candidates、CompletionRequests、Experience、ModelGateway、RequestSemaphore。
4. 綁定本題 `trace.onFailure`、deadline timer 與取消來源。
5. 寫入 `run.start`，`challenges` 陣列只有一筆。
6. 啟動本題 progress reporter。
7. 只呼叫一次 `solve(context, prepared.challenge)`。
8. 收集單題結果或錯誤。
9. 關閉新的工作准入，取消仍在途的工作，回收剩餘資源。
10. 依原規則保存本題經驗、候選、驗證、callback 證據。
11. 計算最終狀態、完成 trace 與結果檔發布。
12. 停止進度回報，解除計時與訊號監聽，返回本題結果。

`run.start`、`run.end`、`state/run.json` 保留目前的 `challenges: [...]` 外層格式，只限制長度為 1。既有 `tests/tools/progress.test.ts:248` 的單題狀態檔頂層鍵集合保持不變。

新分配資料放入 `batch.json` 與既有 `limits` 所能表示的欄位。不同 origin 的 rate、burst、初始 token 等無法由單一 `Budget` 表達的資訊，可放在該題 `evidence/allocation.json`，以題內 origin 索引或既有安全識別表示。批次報告不包含原始 target URL。

### 6.7 停止與回收

#### 單題停止

每個 Run 的 `stop(reason)` 各自保持第一個原因生效。

- `deadline`
- `budget_exceeded`
- `user_cancelled`
- `trace_write_failed`
- 既有 fatal 錯誤

`run.ts` 的 fatal 接線按型別區分 `DeadlineExceeded` 與 `BudgetExceeded`，前者同步呼叫 `stop('deadline')`，後者呼叫 `stop('budget_exceeded')`。不依賴錯誤文字切割判斷這兩項原因。

Run 的 deadline timer 按固定窗口剩餘時間設定。timer 與各准入點共用 §5.4 的同步截止判斷，任何一方先發現截止都只能停止本 Run。

停止只作用於本 Run 的 agents、排隊請求、HTTP、jobs、callbacks、containers 與 dispatcher。停止後不得開啟新會話、新 job、模型重試、壓縮或提交。

`challengeSignals[id]` 是個別取消來源，保留用於單次批次呼叫內的題目級控制與 L3-03 驗證。收到個別取消時只中止對應題目的準備、等待或求解。未開始求解者記 `cancelled/code:1`、`issue: 'cancelled_before_start'`，已開始者沿用 `user_cancelled` 停止流程。不得由個別取消回寫整批 signal 或停止其他題目。

#### 整批停止

CLI 的 `SIGINT`、`SIGTERM` 或 `BatchOptions.signal` 觸發以下處理。

1. 禁止啟動尚未開始的準備與求解。
2. 對所有正在進行的子題發出取消。
3. 已完成子題保持原結果。
4. 未開始的子題記 `cancelled/code:1`，附 `cancelled_before_start`。
5. 等待每題完成清理與可保存的紀錄。
6. 最後發布批次報告，退出碼為 1。

整批由一個 signal listener 管理子控制器集合，避免對同一個外部 Signal 掛入大量 listener。個別 signal listener 只關聯對應題目。所有 listener 在 `finally` 移除。

若在準備期間收到取消，要將 signal 傳入可達性 socket、prefetch transport、重試等待及容器執行 seam。對無法直接取消的操作，等待其安全結束並禁止後續 continuation，不得僅用 `Promise.race` 丟棄仍可寫檔的工作。

#### 回收失敗與交接結果

每個資源使用獨立 `try/finally` 或可續行的 `attempt()`，避免前一項失敗跳過後續清理。已啟動的 `agent.abort()`、`jobs.cancelAll()` 等非同步停止工作必須被追蹤，拒絕不能成為未處理 Promise rejection。

1. 關閉准入，取消排隊工作與已啟動的可中止工作。
2. 依 §5.5、§5.6 分別收集模型與 HTTP 的底層終止事實，保留尚未確認釋放的名額。
3. 依序執行必要的 `jobs.cancelAll()`、`containers.removeAll()`、`callbacks.closeAll()` 及 dispatcher 清理。初始化只完成部分時仍須清理已取得的資源。
4. callback 關閉後檢查 `snapshot().cleanupUnknown`，即使沒有可見通道也須檢查。若存在未知建立、未確認關閉或固定埠未釋放，保存必要去敏證據，依 §5.7 產生相應交接結果。
5. 未確認移除的容器、明確的 job reap failure、callback 清理未知、模型或 HTTP 清理未知、dispatcher 關閉失敗，均須進入本題 `problems`。
6. 由 host 彙整 `unconfirmedSlots`。資源是否釋放與主要 `issue` 分開計算，不得因先前已有停止原因、紀錄失敗或其他問題而遺失。
7. 有必要清理失敗時，本題結果為 `failed/code:1`。主要問題為 `cleanup_failed`，另有最終狀態檔發布失敗時以 `persistence_failed` 優先。原先已生效的 `stopReason` 與所有客觀問題仍須保留。
8. 對已有明確清理期限的工作，期限屆滿後以未確認結果結案。遲到的工作不得新增求解副作用、重複結算或改寫已結案的狀態。無法證明跨波資源已釋放時，依 §5.4 禁止重用。
9. 批次收集各題正常或失敗結果。若單題執行器意外拒絕而沒有可靠交接結果，批次將該題記為 `failed/code:1`、`execution_failed`，並保守阻止其 slot 後續重用。其他 slot 繼續執行。

交接失敗而未進入求解的題目只建立可用的批次索引結果，不虛構 `run.start`、`run.end`、求解狀態檔或模型使用量。已完成的準備證據保留。

### 6.8 四項同行程並發競態

#### 一、模型 dispatcher

`model-stream.ts:81–89` 移除模組級 `let requestDispatcher`。

將 dispatcher 所有權放在每個 `ModelGateway`，按該題既有 transport timeout 規則初始化。保留環境代理設定、禁止重新導向、既有請求封頂以及公開 Pi runtime 接線。

```ts
export interface ModelGateway {
  requests: number;
  trace: Trace;
  budget: RunBudget;
  providers: LoadedPiConfig['providers'];
  timeouts: ProviderTimeouts;
  semaphore?: RequestSemaphore;
  transport?: RunModelTransport;
}

export interface RunModelTransport {
  dispatcherFor(timeoutMs: number): Dispatcher1Wrapper;
  close(): Promise<void>;
}
```

可延遲建立；同一 gateway 內重用，不跨 Run。未提供 transport 的既有低階測試入口也須使用 gateway 私有實例，不得退回模組單例。

收尾時停止新請求，追蹤所有已取得的 dispatcher、底層 `EnvHttpProxyAgent` 與已啟動的 attempt。正常關閉須確認底層 transport 終止。關閉失敗或無法於有界期限內結束時銷毀本題 transport，保留清理失敗。不得將 dispatcher 引用移除、呼叫 `destroy()` 或 500 ms grace 屆滿自行當成終止證明。最終名額釋放與未知結果依 §5.5 判定。

#### 二、crate 暫存檔

替換：

```ts
`${cached}.${process.pid}.tmp`
```

使用：

```ts
`${cached}.${randomUUID()}.tmp`
```

同目錄 `wx` 建立、校驗完成再原子發布。`finally` 只清自己的暫存檔。已存在可用成品時核對 checksum，不刪除其他寫入者的成品。

#### 三、Maven 與 runtime 快取發布

批次路徑採 §6.4 的私有可寫 cache 與唯讀 seed，不取得 seed 寫鎖、不共用 runtime 解壓目錄。以下共用可寫 cache 修正只適用既有直接並發 `launch()` 與可寫預取入口，維持 D7 及原有 cache 重用能力。

Maven：

- 同一 artifact key 的可寫 cache 讀取、校驗及發布共用排他機制。
- 成品與 checksum 先寫入私有暫存位置。
- 讀取者只能接受同一代完整檔案組，且重新驗證 checksum。
- 發布新演算法的 sidecar 時，不能讓舊 sidecar 持續優先命中。
- 失敗時保留先前有效版本或留下明確 cache miss。
- 已 stage 的 POM 從該題 stage 讀取。

Runtime：

- 保留既有 URL lock、可續傳與安全解壓。
- 共用可寫位置存在不同 URL 指向同一 SHA 的情形。僅對共用的內容檔案與解壓成品發布補足按內容身分的排他保護，不能只依 URL 判定唯一寫入者。
- 禁止刪除其他 Run 已完成或可能已掛載的成品目錄。發布失敗只清理自己建立且尚未發布的暫存內容。
- `withCacheLock()` 不得因 lock metadata 尚未寫完、內容暫時空白或暫時無法解析，就立即刪除另一寫入者的鎖。建立及釋放均須核對鎖所有權，不能刪除後續執行者取得的新鎖。
- 不對不同 key 增加全域排他，不為批次 seed 引入寫鎖或共用可變發布流程。

保留上述最小修正的依據是既有單題入口仍能在同行程指定同一個可寫 cache。批次私有化已排除批次內的共用寫入競態，無法消除這條既有公開入口的競態。

#### 四、進度 sink listener

`progress.ts` 以 `WeakMap<ProgressSink, SinkSubscription>` 管理每個 sink 唯一的 error listener。

```ts
interface SinkSubscription {
  reporters: Set<() => void>;
  onError: (error: Error) => void;
}
```

每個 reporter 維持私有 timer、snapshot、sanitize、in-flight 與 stopped 狀態。

- 共享 sink 只註冊一個 `error` listener。
- sink 錯誤可停止使用該 sink 的回報器，不影響實際 Run。
- 單一 snapshot 或 sanitize 同步拋錯時只停止該 reporter。
- 保留原 EPIPE callback 與 error event 先後順序保障。
- 最後一個 reporter 且所有待處理寫入完成後才移除 listener。
- 不提高全域 `maxListeners`。
- 保留每 5 分鐘一行、stderr、無新增 progress trace 與無 stdout 混入。

### 6.9 結果發布與去敏

#### 單題

`state/run.json` 是必需的最終狀態檔。

建議限定在已排他建立的 Run 目錄內，使用以下發布順序：

1. 完成全部必要清理與證據保存。
2. 計算候選 summary。
3. 將完整去敏 summary 寫入同目錄 UUID 暫存檔並關閉。
4. 暫存寫入失敗，立即增加 `problems` 並重新計算為 `failed`，可用的 trace 記錄失敗結果。
5. 寫 `run.end`，關閉 trace 的兩個 FD。任一失敗仍嘗試關閉另一個 FD。
6. 若 trace 失敗，重新生成 `failed`、`traceComplete:false` 的去敏狀態。
7. 原子發布最終 `state/run.json`，不覆寫既有狀態檔。
8. 若最後發布失敗，返回 `failed/code:1`，批次記 `persistence_failed`，清理自己的未發布暫存檔。

所有最終結果必須根據實際發布結果判定，禁止在最後一次 `conclude()` 後再以不影響返回值的 `attempt()` 保存必需狀態檔。

trace 與狀態檔是兩個獨立檔案，無法取得跨檔案原子交易。若 `run.end` 已寫入而最後狀態檔發布失敗，該 trace 只能證明求解階段曾到達收尾，不能單獨作為完整成功憑證。正式正常完成必須同時具有成功發布的最終狀態檔與完整 trace。

`scripts/trace.ts` 的 `RunView.stop()` 是 trace 檢視介面。`status`、`usage`、`problems` 取自 `run.end`，`stopReason` 可回查 `run.stop`，題目結果來自 `challenge.end`。該介面不讀取 `state/run.json`，也無法得知 `run.end` 後的最終發布失敗。

已進入求解的 Run 以成功發布的 `state/run.json` 為最終持久化狀態，並核對 `traceComplete`、實際 trace 與入口結果。狀態檔缺失、未發布或與必要成功條件不符時不得依 `stop()` 宣稱正常完成。批次另核對 `batch.json` 對應項目及 `persistence_failed`。準備拒絕或未進入求解的項目依其拒絕證據與批次索引判斷，不要求虛構單題求解結果。

`Trace` 自身要處理第二個 FD 開啟失敗時關閉第一個 FD，以及第一個 close 失敗後仍嘗試關閉第二個 FD。

#### 去敏

- 使用 `createRedactor(secrets)`，優先對結構化值做 `redactor.value()` 再序列化。
- `run-prep-rejection.json`、`challenges.json`、`tool-image.json`、`prefetch.json`、最終狀態與批次報告都經對應的去敏出口。
- 批次只使用已驗證 ID、封閉狀態列舉、必要計數與相對路徑。
- 不在批次報告中寫入題名、題目文字、模型文字、target URL、絕對材料路徑、錯誤堆疊、裁判回覆、憑證或 proxy URL。
- CLI 的任意未驗證錯誤不可直接回顯原始訊息，保留已知安全的設定錯誤及固定錯誤分類。

#### 批次

全批只有一個最終報告寫入者。按清單順序一次寫入 `batch.json`，以同目錄 UUID 暫存及排他發布完成。

報告發布失敗：

- 保留所有已完成子 Run 檔案。
- `BatchResult.status='failed'`、`code=1`、`issue='batch_report_failed'`。
- 不回滾或重跑子題。
- 不宣稱批次報告存在。

### 6.10 狀態與退出碼

| 條件 | 狀態 | Code |
|---|---|---:|
| 單題生命週期完成 | `completed` | 0 |
| 單題失敗、超額、逾時或取消 | 對應 `RunStatus` | 1 |
| 單題設定或準備拒絕 | `Blocked`，CLI `blocked_configuration` | 2 |
| 所有批次子題正常完成 | `completed` | 0 |
| 部分完成，其他被拒絕或失敗 | `partial` | 1 |
| 全部子題準備拒絕 | `blocked` | 2 |
| 無完成題目，存在執行或 I/O 失敗 | `failed` | 1 |
| 整批使用者取消 | `cancelled` | 1 |
| 批次全域配置拒絕 | `Blocked`，CLI `blocked_configuration` | 2 |
| 必需批次報告發布失敗 | `failed` | 1 |
| 子題因同 slot 前序資源未確認釋放而不得啟動 | `failed`，`issue: 'slot_release_unconfirmed'` | 1 |
| 子題無交接阻塞但求解窗口已過期 | `deadline_exceeded`，`issue: 'deadline_before_start'` | 1 |
| 子題必要清理失敗 | `failed`，`issue: 'cleanup_failed'` | 1 |
| 子題最終狀態檔發布失敗 | `failed`，`issue: 'persistence_failed'` | 1 |

聚合優先序：

1. 必需批次報告發布失敗。
2. 已生效的整批取消。
3. 全部準備拒絕。
4. 全部正常完成。
5. 部分正常完成。
6. 其餘失敗。

`unsolved`、`unknown`、`candidate_only` 等仍為題目結果，不能單靠 outcome 改寫正常完成的程序退出碼。`unknown` 按既有提交保護處理，不能自動再送。

`slot_release_unconfirmed` 參與執行失敗的聚合，不參與「全部準備拒絕」判斷。已有其他題目正常完成時整批為 `partial/code:1`，沒有正常完成題目時為 `failed/code:1`，已生效的整批取消及批次報告發布失敗仍按上述優先序處理。

單題先前已有 deadline、budget 或取消停止原因，後續又發生必要清理或最終發布失敗時，保留第一個 `stopReason`，最終狀態依 §6.7、§6.9 判定為 `failed/code:1`。單值 `issue` 不取代完整的 `problems` 或內部 `unconfirmedSlots`。

---

## 7. 精確改動清單

### 7.1 產品程式

以下均為預定實作範圍。新檔承接原有責任，不建立第二條求解路徑。

| 檔案 | 具體改動 | 必要性與退休責任 |
|---|---|---|
| `apps/launcher/src/launch.ts` | 加 `challenge`、統一 CLI 解析、`--batch` 分流、單題選取、整批訊號及退出碼 | 退休隱式多題 `launch()` 與跨題 `solve` 迴圈 |
| `apps/launcher/src/run.ts`（新增） | 搬移及單題化 Run 建立、求解、停止、回收、去敏與結果發布。按型別處理截止，收集 `unconfirmedSlots` 及 callback 清理事實 | 兩個入口使用同一執行器，保留可靠交接及必要失敗結果 |
| `apps/launcher/src/batch.ts`（新增） | `BatchOptions`、結果契約、準備收集、固定窗口、每 slot 交接狀態、個別與整批取消、批次報告 | 承接排程及聚合責任，未確認釋放時拒絕重用 |
| `apps/launcher/src/allocation.ts`（新增） | `share`、顯式分配驗證、波次、模型、HTTP、callback、prefetch 限額 | 純計算層，防止子 Run 自行取回原始上限 |
| `apps/launcher/src/challenges.ts` | 拆出索引、entry 解析與檔案驗證，保留嚴格 `loadChallengeList()` | 避免未選題材料錯誤攔下所選題 |
| `apps/launcher/src/prepare.ts` | 抽共用配置與唯讀資產、保留 `batches` 名稱、排他目錄、單題準備、私有可寫 cache 與唯讀 seed 接線、經驗檔與證據 | 移除先查再建目錄競態、隱式共用掛載及預熱來源失效 |
| `apps/launcher/src/run-prep.ts` | 改為單題 `PrepareRunInput`，保留材料校驗、可達性與拒絕證據，加取消支援 | 退休整份題目清單一起固定及一起拒絕 |
| `apps/launcher/src/budget.ts` | 新增 `DeadlineExceeded`、Run 硬截止檢查、未送出模型預留撤銷、私有 origin 份額及窗口起點、paced 配額、HTTP 在途保留與一次性 undo | 保留原 token 軟上限、分支預算及拒單語義，避免未確認回收重新准入 |
| `apps/launcher/src/model-stream.ts` | gateway 私有 dispatcher，排隊前後及實際送出前 deadline 檢查，區分未送出與已送出，追蹤 adapter／transport 終止，確認後釋放 semaphore | 退休模組單例與 grace 到期無條件釋放，保留 Pi provider、原重試及 usage 契約 |
| `apps/launcher/src/agent.ts` | 工具啟動與壓縮路徑辨識 Run 硬截止，保留 signal 與 Pi 工具接線，未送出時不得虛構已送達 | 防止 timer 延遲及截止後重試或 fallback |
| `apps/launcher/src/solve.ts` | 校準單題準備型別、停止與時間檢查，優先處理已生效的停止原因，移除過期跨題註釋 | 防止截止被誤記 `model_error`，不改 Solver、branch、verifier 方法文字及策略 |
| `apps/launcher/src/tools.ts` | `beforeStart`、callback 與可信提交 active 接線核對准入。HTTP 移除無條件 `.finally(release)`，保留未知名額並回報清理失敗 | 非同步等待後重新檢查，防止 `cleanup_unknown` 釋放名額，不改工具 schema 或描述 |
| `apps/launcher/src/http-tools.ts` | 保留原逐 hop 授權及未送出撤銷，確認所有 request `close`、pacing writer 與必要 persistence 終止，準確傳遞 `cleanup_unknown` | 向 host 提供可信的清理結果，不以取消或上層操作結束替代資源釋放 |
| `apps/launcher/src/job-tools.ts` | 容器實例所有權、待啟動 probe 的截止檢查、回收失敗可觀測性 | 避免跨根目錄同名容器及截止後新工作 |
| `apps/launcher/src/callback/types.ts` | 新增 `CallbackRunLimits`、`CallbackCreateDisposition`、`CallbackCreateFailure`、`CallbackCloseResult` | 沿用現有 callback 型別模組，提供明確的建立及關閉確認契約 |
| `apps/launcher/src/callback-tools.ts` | 參數化 active／created，維護累積及未知建立占用，修正建立後取消、逐通道關閉確認、`cleanupUnknown` 與實際限額 | 防止未知建立退額、已建立取消漏計及未確認通道被標為關閉 |
| `apps/launcher/src/callback/local-backend.ts` | HTTP＋TCP 全 backend 合計 socket 限額，追蹤 listener 啟動、關閉與固定埠釋放，明確標記確認未建立的失敗 | 保證單題與全批合計上限，避免固定埠誤交接 |
| `apps/launcher/src/callback/remote-backend.ts` | 區分未建立與未知建立，保留失敗 token，逐筆核對 DELETE 及整體收尾結果，部分成功時返回已確認清單 | 防止建立未知退額及 `allSettled()` 吞掉關閉失敗，保留原安全連線限制 |
| `apps/launcher/src/progress.ts` | 按 sink 共用 error listener，保留各 reporter lifecycle | 消除多 Run listener 膨脹，不調高全域 listener 上限 |
| `apps/launcher/src/trace.ts` | FD 部分初始化與關閉失敗處理 | 確保單題錯誤不洩漏同行程資源 |
| `apps/launcher/src/files.ts` | 限定共用的排他 JSON／暫存發布 helper | 多個既有寫盤位置需要同一種無覆寫、失敗清理機制 |
| `apps/launcher/src/crate-prefetch.ts` | 導出既有 caps、接收分配值及 `seedCacheDir`、受限讀取、SHA-256 驗證與私有複製、唯一暫存檔、取消 | 保留預熱能力，避免 PID 撞檔與超額內容落盤 |
| `apps/launcher/src/dep-prefetch.ts` | 傳遞私有 cache、唯讀 seed、分配值、取消及每題下載計數，處理零份額 | 沿用原預取入口與普通失敗降級語義 |
| `apps/launcher/src/dep-prefetch/types.ts` | 新增預取分配、`seedCacheDir` 及內容計數所需內部型別 | 參數化原常數，禁止各層重新套用完整預設 |
| `apps/launcher/src/dep-prefetch/archive.ts` | 掃描傳入有效文件與總位元組份額，維持單次解壓上限 | 防止拆分後掃描容量倍增 |
| `apps/launcher/src/dep-prefetch/maven.ts` | 下載與 cache 命中前核額，唯讀 seed 成品及 sidecar 驗證、私有 stage、共用可寫入口的一致發布 | 消除 cache 配對競態、跨題讀取及超額內容落盤 |
| `apps/launcher/src/dep-prefetch/runtimes.ts` | URL 份額、總位元組、唯讀 seed 索引與完整 SHA-256 驗證、私有解壓、共用可寫入口的同 SHA 發布保護 | 防止跨題掛載、錯誤刪除及失敗下載消耗遺失 |
| `apps/launcher/src/dep-prefetch/download.ts` | 續傳、重試、逐段接收與中止共用本題下載額度 | 失敗後重新下載不能重置消耗 |
| `apps/launcher/src/dep-prefetch/network.ts` | 傳遞本題位元組准入與取消，保留既有 DNS、代理、SSRF、redirect 防線 | 在接受內容的出口執行限制 |
| `apps/launcher/src/dep-prefetch/files.ts` | 受限快取讀取及共用可寫入口的鎖檔建立、所有權、釋放與發布協調 | 修正空白 lock 被提前視為 stale 的競態，唯讀 seed 不取得寫鎖 |

`http-tools.ts` 保留原有 HTTP adapter 與安全邊界，只補足 §5.6 的清理完成判據及 host 接線。不得引入新的網路能力、授權來源或 redirect 例外。

`profile.ts`、profile schema、`pi-config.ts`、`completion-tools.ts`、`candidate.ts`、`memory.ts`、`prefetch-cli.ts` 的原有公開契約保持。裁判與經驗的隔離主要由建構接線完成。若無可觀察缺口，不擴大修改。

### 7.2 測試與文件

| 檔案 | 處置 |
|---|---|
| `tests/tools/batch-allocation.test.ts`（新增） | 純函式分配、上限與反例 |
| `tests/agent/batch.test.ts`（新增） | 批次入口、隔離、故障、個別及整批取消、跨波交接、清理與落盤 |
| `tests/agent/batch-cli.test.ts`（新增） | 真實 Node CLI 的離線訊號及退出碼 |
| `tests/agent/branches.test.ts` | 改寫既有跨題分支案例，保留全部有效保障 |
| `tests/agent/limits.test.ts` | 保留既有 deadline、budget、取消、provider timeout 與重試，追加 timer 延遲時的截止准入、未送出記帳及不可重試 |
| `tests/tools/run-prep.test.ts` | 適配單題準備契約，替換舊整批拒絕斷言，固定目錄衝突訊息，追加保留名稱及排他建立 |
| `tests/agent/config.test.ts` | 追加參數互斥、解析與 deadline 邊界 |
| `tests/tools/budget.test.ts` | 追加 origin 與跨波速率、窗口起點、時間准入、未送出模型撤銷及一次性 undo |
| `tests/tools/http-lifecycle.test.ts` | 保留原阻塞 persistence 反例，補足 host 實際接線、未知名額保留及 pacing 終止驗證 |
| `tests/tools/progress.test.ts` | 追加共用 sink 超過 10 個 reporter 的生命週期 |
| `tests/tools/callback.test.ts` | 區分確認未建立與未知建立，驗證累積額度、取消、全部與部分 DELETE 失敗及逐通道狀態 |
| `tests/tools/callback-static.test.ts` | 保留啟動中關閉、遲到建立及有界清理反例，追加必要的固定埠回收確認 |
| `tests/tools/callback-tcp.test.ts` | 追加單題與批次多 TCP channel 與 HTTP 混合合計容量測試 |
| `tests/tools/dep-prefetch.test.ts` | 追加預取拆分、零份額、唯讀 seed、完整 checksum、私有複製、超額拒絕、共用可寫發布、失敗及續傳消耗 |
| `tests/tools/job-isolation.test.ts` | 追加相同 runId 不同根目錄的容器歸屬與回收測試 |
| `README.md` | 單題入口、批次命令、目錄、退出碼、唯讀 seed、單題限額收緊與隔離限制 |
| `config/README.md` | 更新原多題共用模型名額、預算、callback 合計連線及預取消耗說明 |
| `docs/development/run-lifecycle.md` | 更新單題與批次生命週期、時間准入、跨波交接、停止、清理、目錄與最終狀態檔優先規則，明列 `RunView.stop()` 的資料來源 |
| `docs/learning/agent-concurrency.md` | 核對基線第 41 行及相關並發說明，將原 `launch.ts` 直接跨題 `Promise.all(...solve)` 改為批次排程獨立 Run |
| `docs/learning/solver-lifecycle.md` | 主控核對現有未追蹤文件，僅同步與新架構相衝突的跨題說明，保留既有工作 |
| `docs/multi-model-solving-workflow.md` | 核對 Step 1 的 `RUN_DIR`、trace 快篩與結果判斷。補明批次依 `batch.json` 定位 `runs/<runId>/` 子目錄，`stop()` 不能單獨證明狀態檔已發布。不改真實執行授權、熔斷、提交及復盤規則 |
| `docs/multi-model-arch-dev-workflow.md` | 依下列核准文字將 `run.ts`、`batch.ts`、`allocation.ts` 同步加入敏感 B 路徑表 |
| `docs/superpowers/README.md` | 由主控加入設計索引及最終狀態 |
| `docs/superpowers/designs/launcher/independent-challenge-runs.md` | 主控保存核准設計及驗收證據 |

開發手冊「審計門檻與分級」的產品敏感路徑列完整替換為：

| 路徑 | 級別 |
|---|---|
| `apps/launcher/src/` 下的 `launch.ts`、`run.ts`、`batch.ts`、`allocation.ts`、`callback/`、`callback-tools.ts`、`http-tools.ts`、`job-tools.ts`，以及接替舊控制層與 Pi 接口的 `prepare.ts`、`agent.ts`、`solve.ts`、`tools.ts`、`budget.ts`、`model-stream.ts`、`candidate.ts`、`pi-config.ts`、`local-env.ts`、`profile.ts` | 敏感 B |

手冊實際修改只替換上述資料列，不重複插入表頭，不調整其餘分級、模型分工、授權或回退規則。

主控負責整合已定設計、核對派單範圍、維護共用設計與交接、逐項複檢及最終驗收。產品程式、受影響測試、配套文件及上述敏感路徑列由敏感 B 級實作角色依前審核准內容同步，不以純文件輕量工作拆出分級規則變更。不得由主控自行改寫核准契約或判據。

不改 `scripts/pi-task-progress.ts`、`scripts/trace.ts` 的舊紀錄解析契約，不新增依賴、建置流程、環境變數或產品資產。
---

## 8. 無模型驗證計畫

### 8.1 基線及分層

Step 3 改碼前，依 TypeScript 準則使用既有 `npm run typecheck` 與受影響測試建立基線。

既有測試、fixture 與 stub 僅證明工程鏈路。所有 loopback 服務必須由測試自行產生，CLI 測試在乾淨暫存工作目錄及明確的合成環境變數下啟動，避免 CLI 載入倉庫或使用者的 `.env`。

### 8.2 L1 純函式及控制器

| 編號 | 案例 | 獨立期望值 |
|---|---|---|
| L1-01 | `N=3,T=10` | `[4,3,3]` |
| L1-02 | 四項總額各自小於 N | 任一不足便在啟動前拒絕 |
| L1-03 | 明確配置缺 ID、多 ID、未知欄、零值、小數、超大值 | 全部拒絕 |
| L1-04 | 顯式配置總和小於原額 | 接受，餘額不轉移 |
| L1-05 | 接近 `MAX_SAFE_INTEGER` 的分配 | 無精度溢位，不接受超額 |
| L1-06 | `N=5,C=2,T=300002` | 三波，每題 100000 ms |
| L1-07 | `C>=N`、短窗口、過大 deadline | 原時間、最小時間拒絕、過大值拒絕 |
| L1-08 | `solverMaxBranches=3` 且未指定模型上限，`C=2` | 有效上限 5，分配 `[3,2]` |
| L1-09 | 模型有效上限小於 C | 啟動前拒絕 |
| L1-10 | 同 origin、不同 origin、extraTargets、預設 port | 正規化後只拆共用 origin |
| L1-11 | 同 origin 的 `burst=5,C=2` | `[3,2]`，相加為 5 |
| L1-12 | 上波最後瞬間用盡 burst，下一波立刻申請 | 不重新發滿桶 |
| L1-13 | 小數 rate、極小 rate、時間回退、重複 undo | 不放大、不透支、不重複退回 |
| L1-14 | pacing 開啟，C=2／3 | 前者最多合計 2，後者拒絕 |
| L1-15 | callback 啟用，N=3 | active `[6,5,5]`，created `[43,43,42]`，connections `[6,5,5]` |
| L1-16 | callback 啟用 N=17、固定 port 並發 | 各自拒絕，禁用 callback 不受此限制 |
| L1-17 | runtime URL N=5 | `[1,1,1,1,0]`，零份額不回退預設 |
| L1-18 | 不同順序的子結果、全阻塞、部分完成、整批取消 | 索引順序穩定，狀態與 code 符合集合規則 |
| L1-19 | `verifyReserveSeconds` 拆分後 300、60、4 秒 | 分別為 60、15、1 秒，毫秒拒絕邊界保留 |
| L1-20 | 相同清單配額，切換 A 的完成、錯誤與取消 | B 的 plan 與額度逐欄相同 |
| L1-21 | 後續波次 bucket 初始 token 為 0，`start_i=1000`、rate=2/s、burst=3，第一次申請在 1500 ms | 第一次可取得 1 個 token，同一時刻第二次被拒。不得將首次請求時間當成初始計時點 |
| L1-22 | `RunBudget.admitHop()` 在 `now === deadline_i` 且仍有 hop 與 burst 額度 | 同步觸發本 Run 截止，返回 `deadline`，hop 與 bucket 消耗不增加 |
| L1-23 | Run 與 Branch 各有成功的模型預留，撤銷其中一筆未送出 attempt | 只撤銷該筆父／分支 modelCalls 及 cap，其他預留、tokens、usageUnavailable 不變；同一 attempt 不可重複撤銷或再結算 |
| L1-24 | 同 slot 的前序結果分別為空集合、非空集合、執行器異常及交接等待到期 | 只有可信空集合容許窗口內啟動；其他分別依 §5.4 拒絕，不得用下一筆未啟動結果清除原交接狀態 |
| L1-25 | `challengeSignals` 含部分合法 ID、未知 ID、無效 signal | 部分合法映射可用，未知 ID 與無效 signal 在啟動前拒絕 |

### 8.3 L2 元件接線與副作用

| 編號 | 案例 | 驗收重點 |
|---|---|---|
| L2-01 | 多題直接 `launch()` | `Blocked`，沒有 Pi 請求，workspace 空、保留準備拒絕證據 |
| L2-02 | 選取有效題，未選題包含失效材料 | 有效題完成，未選題未讀檔、未連線、未建立目錄 |
| L2-03 | 第一題材料遺失，第二題有效 | 第一題 blocked、第二題照跑，配額未重新分配 |
| L2-04 | 一題 target entry 格式錯誤 | 只影響該題；全域重複 ID 仍拒絕整批 |
| L2-05 | 同批 A 耗盡 steps 或 token | A 結束，B 繼續且可完成，B `run.stop` 不含 A 原因 |
| L2-06 | A job/hop 額度用盡 | 只拒絕 A 對應工具，不停止 B |
| L2-07 | A 模型錯誤、trace 寫入失敗 | B 的 trace、session、結果完整 |
| L2-08 | 相同 session、toolCallId 字面值分別出現在兩個 Run | 只能在各自 Run 中查到正確的 request、handoff 與工具結果 |
| L2-09 | 兩組不同 timeout 的 gateway 交錯請求 | 各自使用正確 dispatcher，關閉 A 不影響 B |
| L2-10 | A、B 使用不同裁判閉包 | 每個閉包只收到自己題目的固定候選，無裁判題維持 `candidate_only` |
| L2-11 | A 提交回覆未知，B 正常完成 | A 不再送出，B 的提交記帳未受污染 |
| L2-12 | `experience.save=true`，A 先完成、B 後搜尋 | B 無法讀到 A 新增經驗，共用檔案未被讀寫 |
| L2-13 | 同一 `runsRoot/runId` 同時建立兩次 | 恰一個取得目錄，另一個拒絕，無檔案混寫 |
| L2-14 | 同一題材 cache key 並發預取 | 私有暫存及完整 checksum，任何時刻不可讀到半成品 |
| L2-15 | 同 SHA 不同 runtime URL | 成品發布不會刪除已完成掛載目錄 |
| L2-16 | 預取失敗、續傳、重試、回應超額、cache hit 超額 | 不重置消耗，不越過分配，不留下可用的超額掛載 |
| L2-17 | callback 建立中取消、建立後關閉、未知建立 | active／created 記帳符合已發生的副作用，未知不能取得額外份額 |
| L2-18 | 12 個以上 reporter 共用 sink | 只新增一個 error listener，正常、EPIPE 及逆序 callback 均回到原 listener 數 |
| L2-19 | `state/run.json` 暫存寫入或最後發布失敗 | 不能回傳 completed，批次記 `persistence_failed` |
| L2-20 | `run.end`、trace close、container cleanup、callback cleanup 依序注入失敗 | 其他清理仍執行，該題失敗，另一題正常 |
| L2-21 | `batch.json` 發布失敗 | 批次 code 1，已完成子 Run 未被刪除或重跑 |
| L2-22 | 去敏及權限 | 合成秘密未出現在報告、錯誤與 trace；敏感檔案及目錄權限符合要求 |
| L2-23 | 模型 semaphore 排隊後才取得名額，單調時間已到截止，deadline timer 尚未執行 | `deadline_exceeded/code:1`、`stopReason:'deadline'`，沒有新增實際模型請求、`model_error` 或重試，未准入的 modelCalls、tokens、reserved、usageUnavailable 均不增加 |
| L2-24 | 模型已預留輸出，`onPayload` 等待期間跨過截止，timer 尚未執行 | 實際 `fetch` 次數為 0，撤銷本次 modelCalls 與 cap，tokens、usageUnavailable 不變，沒有錯誤送達證據，不重試，停止原因為 deadline |
| L2-25 | 模型中止後 adapter 超過 500 ms 才結束，另有同題排隊請求 | 500 ms 到期不釋放 semaphore，排隊者不能提前取得名額。確認終止後最多釋放一次；收尾仍未知時本題 `failed/cleanup_failed`，`unconfirmedSlots` 含 `model` |
| L2-26 | 真實 `tools.ts` HTTP 接線遇到 `cleanup_unknown`，分別覆蓋一般與 paced HTTP | 未確認名額沒有被 `.finally()` 釋放，同題不能超額准入；兩者均記清理失敗，paced 額外保留 `paced_http` 交接狀態 |
| L2-27 | `N=4,C=2,M=2`，第一波 slot 0 模型或 paced HTTP 回收未知，slot 1 正常；另測前題仍在回收時才確認釋放 | 未知時第三題 `failed/code:1/slot_release_unconfirmed`，不啟動 Pi、工具或新 listener，第四題照常啟動。延遲確認時第三題只可於原窗口內、確認後啟動。全程實際在途加保留模型名額不超過 2，paced 不超過 2 |
| L2-28 | `N=3,C=1`，第一題交接未決跨過第二題 deadline，或已明確回報回收未知 | 第二題 `failed/code:1/slot_release_unconfirmed`。第二題未啟動結果不能清掉第一題的交接狀態；明確未知時第三題同樣不得啟動。若第一題只延遲且其後確認釋放，第三題仍須遵守原窗口 |
| L2-29 | Remote POST 收到請求後斷線、回傳無效資料，以及 backend 拋出未分類例外 | 三者均按未知建立占用 active 與 created，`cleanupUnknown:true`；沒有 token 時不虛構 channel，仍保存清理問題。對照明確 `not_created` 可退還預留 |
| L2-30 | 已成功建立後立即取消並確認關閉，重複至 session 累積 32 次 | 每次 active 均可釋放，created 不退還。第 33 次於 backend 呼叫前以 `callback session total limit` 拒絕 |
| L2-31 | 所有遠端 DELETE 都回 500，包括 `closeAll()` 收尾重試 | backend 回 `cleanupUnknown:true`，manager snapshot 保持 `open:true`、`closedAt:null`、`cleanupUnknown:true`，Run 保存去敏證據，`failed/code:1/cleanup_failed`，不得 `completed/code:0` |
| L2-32 | 遠端兩條通道，一條確認關閉，另一條所有 DELETE 都失敗 | 只將已確認者標為關閉並釋放 active，另一條維持 open，整體 `cleanupUnknown:true`。另保留首次 DELETE 失敗、收尾重試成功的正常案例 |
| L2-33 | 兩題使用同一組預熱 Cargo、Maven SHA-256／SHA-1、runtime seed，下載 seam 設為被呼叫即失敗 | 所有已預熱成品均能命中。兩題各有私有副本、stage、runtime 解壓與掛載，下載次數為 0，seed 內容、檔案集合及既有 metadata 不變，無新 lock 或暫存檔 |
| L2-34 | seed 成品毀損、sidecar 不符、runtime metadata 或壓縮檔不符，另有偽造 ready marker | 不使用無效內容，不信任 seed 解壓目錄。原有下載允許且仍有份額時只在私有位置重新取得；下載不可用時不留下該項掛載，seed 不變 |
| L2-35 | 三類有效 seed 分別超出單件上限、本題累積剩餘額或數量份額 | 即使命中也拒絕，無超額發布、解壓、掛載或繞道重新下載。等於上限時可接受，已接受的成品按實際位元組計一次 |
| L2-36 | 單題指定 `runId:'batches'`，分別測試保留父目錄不存在及已存在 | 兩者均以 `Blocked('invalid run id')` 拒絕，不建立或修改保留父目錄及其內容 |
| L2-37 | `run.end` 已正常寫入，其後 `state/run.json` 最終發布失敗 | `RunView.stop()` 仍可顯示先前 trace 狀態，但入口返回 `failed/code:1`，批次記 `persistence_failed`，最終成功判斷不得只依 stop 檢視 |
| L2-38 | 單題預取先接受部分資料後失敗，再嘗試下載下一項 | 已接受失敗內容仍占原單題總額，下一項超出剩餘額度時拒絕；批次同一反例改用本題份額驗證 |

對隔離測試使用 A、B 不同的合成 sentinel，分別檢查 SDK 收到的請求、Run 目錄、trace、證據與結果。只檢查目錄數量不足以證明隔離。

### 8.4 L3 真實程序、傳輸、中止及清理

限測試自啟的合成 loopback 與本機無害程序。

| 編號 | 案例 | 驗收重點 |
|---|---|---|
| L3-01 | 真實 `launch.ts --batch` 搭配 scripted model | 兩題求解時間窗確實重疊，各有 trace、state 與結果 |
| L3-02 | 單題超額，同時另一題仍有在途請求及 job | A 被取消，B 的請求和 job 延續至正常完成 |
| L3-03 | 同一次程式化 `launchBatch()` 中以獨立 `challengeSignals` 只取消 A，B 保持在途請求及 job | A 停止並完成應有回收，B 未接收取消且可正常完成，批次 signal 未被反向中止。個別取消前、執行中及等待波次分別覆蓋 |
| L3-04 | `SIGINT`／`SIGTERM` 於準備、執行及波次等待期間發出 | 不再啟動新工作、已開始者獨立清理、批次結果正常保存 |
| L3-05 | 同 origin 跨兩波 loopback 請求 | 實際收到的 hop 符合原始速率包絡，沒有邊界雙 burst |
| L3-06 | 兩個獨立 callback manager，HTTP 與多 TCP channel 混合 | 合計 accepted socket 不超過 16，關閉 A 不影響 B |
| L3-07 | 同 PID 共用 cache root 的兩個獨立預取操作 | 無同名暫存檔碰撞，無半份 checksum 或錯誤清理 |
| L3-08 | 假 Docker 可執行檔記錄容器建立與移除 | 僅移除當前 Run 所有資源，無跨 Run 名稱衝突 |
| L3-09 | CLI stdout、stderr 及退出碼 | stdout 恰一份最終 JSON；進度行各自標示 runId；`0/1/2` 符合契約 |
| L3-10 | 自啟 loopback 服務配合可控制的 HTTP persistence 或 transport 終止，跨越兩個固定波次 | 回收未確認期間後序同 slot 沒有新請求，其他 slot 可繼續。核對服務端收到的請求、host 在途及保留名額，paced 全批合計不超過 2 |
| L3-11 | `C=1` 的固定 HTTP／TCP callback 埠，分別讓前題正常關閉、延遲關閉及無法確認關閉 | 正常或延遲成功時只能在確認後及原窗口內重用；未知時後題 `failed/code:1/slot_release_unconfirmed`，沒有第二次 listen 或自動換埠 |
| L3-12 | 單一 local callback backend 同時接受 HTTP 與多條 TCP channel，另測兩個分配後的 backend | 單題合計最多 16，批次每題不超自身 connections 且全批合計最多 16。只有 socket `close` 後才可重新准入 |

L3 不用真實 Docker daemon、外部服務或真實模型。假 Docker 只能證明命令與所有權接線，不能證明真實容器回收效果。

### 8.5 既有測試逐項處置

行號以設計基線為準。

| 原測試位置 | 類型 | 變更及必須保留的保障 |
|---|---|---|
| `tests/agent/branches.test.ts:857–870` | 功能契約變更 | 改為 `launchBatch({concurrency:2})`，保留原 `first/second` 兩題、相同材料、各兩個自動分支。分別開啟兩份 `RunView`，檢查各自 `auto-branch-first-1`、`auto-branch-second-1`、四筆 handoff、各自 parent request 及 session 歸屬；追加逐份 trace 不含另一題事件 |
| `tests/agent/branches.test.ts:872` 起的 handoff 案例 | 歷史相容及有效歸屬保護 | 原樣保留。舊多題 trace 仍須能驗證重複識別碼與缺失工具紀錄 |
| `tests/agent/branches.test.ts:1198` 起跨會話／跨題驗證交接 | 歷史相容 | 原樣保留，不因新 Run 單題化刪除舊資料解析保障 |
| `tests/tools/run-prep.test.ts:27–47` | 公開準備拒絕保障 | 保持 `Blocked`、engine 空、workspace 空及 rejection evidence。只在必要時增加選題參數 |
| `tests/tools/run-prep.test.ts:53–115` | 負向保護 | 缺路徑、非法 ID、重複 ID、材料與 statement、安全及可達性全部保留 |
| `tests/tools/run-prep.test.ts:117–130` | 內部介面變更 | 原三筆 statement fixture 均保留，逐筆解析及呼叫單題準備，仍逐位元組比較 URL 樣式、路徑樣式與二進位內容 |
| `tests/tools/run-prep.test.ts:136–138` | 功能契約變更 | 保留原 `good` 與 `bad/missing` 反例；單題入口改驗多題明確拒絕，批次入口驗 `bad` 的缺檔原因、空 engine/workspace、拒絕證據，以及 `good` 可正常求解 |
| `tests/tools/run-prep.test.ts:140–176` | 內部介面變更 | 原 listening server、web、offline、二進位材料、statement、雜湊、來源、唯讀及零傳輸斷言全部保留，改為各自準備與各自證據 |
| `tests/tools/run-prep.test.ts:178–185` | 排他建立契約變更 | 保留原非空目錄、`engine/stray` 及內容 `x`。第 184 行精確改為 `.rejects.toThrow(/^blocked_configuration: run directory already exists$/)`，驗證原檔案仍存在且內容不變。追加既有空目錄及並發建立的排他拒絕，並驗證 `runId:'batches'` 以 `/^blocked_configuration: invalid run id$/` 拒絕 |
| `tests/agent/config.test.ts:98–99` | 相容 | 原解析成功與未知／缺值拒絕全部保留，追加新旗標 |
| `tests/tools/progress.test.ts:41–55` | 格式相容 | 保留原多題 snapshot 格式及 unavailable 表示 |
| `tests/tools/progress.test.ts:60–188` | 等價重構 | 原計時、unref、單次在途、EPIPE、逆序 error、同步失敗與 listener 回收全部保留 |
| `tests/tools/progress.test.ts:225–273` | 公開結果相容 | 保留原單題進度、取消、去敏、stdout、state 頂層鍵及 trace 完整性 |
| `tests/tools/budget.test.ts:9–36` | 低階准入保障 | 保留原每題、跨題模擬容量、模型預留與 hop undo，追加有效分配反例 |
| `tests/tools/budget.test.ts:57–66` | 驗證保留保障 | 保留 30 分鐘、5 分鐘、60 秒、4 秒及不足毫秒的判斷 |
| `tests/tools/http-lifecycle.test.ts:206–227` | 未知回收保障 | 原阻塞 persistence、取消與逾時、1000 ms 有界等待、`cleanup_unknown`、保留名額及無殘留成品斷言全部保留。另經實際 `tools.ts` 接線驗證相同保障，不能只由測試自建的 host 模擬保留名額 |
| `tests/tools/callback.test.ts:20–43` | 測試 backend 分類 | 保留既有 FakeBackend，將原本可確定未建立的 `failCreate` 分支明確標為 `CallbackCreateFailure('callback backend', 'not_created')`。另設未知建立及未分類錯誤反例，不能將所有失敗都標為確認未建立 |
| `tests/tools/callback.test.ts:132–146` | 遠端關閉重試保障 | 完整保留首次 DELETE 500、後續成功、兩次相同 DELETE 路徑及最終 `{ cleanupUnknown:false }`。追加所有 DELETE 500、部分成功、逾時及失敗 token 仍受追蹤的反例 |
| `tests/tools/callback.test.ts:158–224` | 原限額保障 | 未指定子配額時的原 session/challenge/run 上限、同步預留、關閉失敗保留 active、確認關閉後釋放及累積上限全部保留，另測傳入子限額 |
| `tests/tools/callback.test.ts:227–262` | 建立失敗與取消契約變更 | 第 227–253 行原十次明確未建立失敗仍可退還預留，保留取消後確認關閉、`channels:[]`、`cleanupUnknown:false`，以及關閉失敗的 `open:true`、`cleanupUnknown:true`。補驗已成功建立後取消仍計入 created，並追加建立未知及未分類錯誤不得退款的反例。第 256–262 行起的 unpolledChannels fixture 與唯讀保障原樣保留 |
| `tests/tools/callback-static.test.ts:182–248` | 中止安全保障 | 保留 HTTP／TCP 啟動中關閉、遲到 listen callback、既有埠拒絕連線、停止後不得重新建立、期限內建立後確認關閉，以及超過 4000 ms 後 `cleanupUnknown:true` 不被遲到成功清除。補驗固定埠交接不早於實際釋放 |
| `tests/tools/dep-prefetch.test.ts:241–410` | 預取相容 | 保留 Maven parent/BOM、兩種 sidecar 校驗、cache 重用、runtime cache 命中與解壓失敗移除掛載。既有注入 fetch／unpack fixture 繼續驗證原接線，正式 seed 路徑另使用符合 archive magic 的合成檔案驗證完整校驗與私有解壓 |
| `tests/tools/dep-prefetch.test.ts:525–743` | 網路與下載保護 | 保留 size limit、續傳、重試、逾時及既有 CLI 解析 |
| `tests/tools/dep-prefetch.test.ts:803` 起 | Cargo 負向保護 | 保留 checksum 失敗無 cache 成品、無掛載及缺 lockfile 行為 |
| `tests/agent/limits.test.ts:15–133,189–235` | 原生命週期及截止准入 | 保留原超額、job 拒單、deadline、取消、模型錯誤與重試、usage、可信驗證。追加 timer 延遲、排隊後截止、已預留但未送出及不可重試反例。保留已送出請求無 usage 時計入 `usageUnavailable` 的原斷言 |
| `tests/agent/security.test.ts:135–150` | 敏感守門 | 不改原部署、repository 路徑、trace 失敗及單次 failure callback 保障 |
| `tests/tools/job-isolation.test.ts:92–103` 起 | 原隔離及清理 | 保留 host jobs 明確設定與未確認容器移除必須回報的測試 |

原 `run-prep.test.ts` 中 `BUDGET.maxSteps=1`、`maxToolJobs=1` 的兩題 fixture 無法通過新整批分配。保留原 fixture 驗證既有單題拒絕及新增的總額不足拒絕。另以相同 `good/bad` 題目和最小足夠的整批測試預算驗證逐題準備隔離。兩種拒絕原因必須分開斷言，不能以增加預算消除原覆蓋。

### 8.6 驗收命令及順序

實作代理先建立既有基線，完成實作後執行：

```bash
npm run typecheck
npx --no-install vitest run tests/agent/batch.test.ts tests/agent/batch-cli.test.ts tests/tools/batch-allocation.test.ts
npx --no-install vitest run tests/agent/branches.test.ts tests/agent/limits.test.ts tests/agent/config.test.ts tests/agent/security.test.ts tests/agent/compaction.test.ts
npx --no-install vitest run tests/tools/run-prep.test.ts tests/tools/budget.test.ts tests/tools/progress.test.ts
npx --no-install vitest run tests/tools/http.test.ts tests/tools/http-lifecycle.test.ts
npx --no-install vitest run tests/tools/callback.test.ts tests/tools/callback-static.test.ts tests/tools/callback-tcp.test.ts
npx --no-install vitest run tests/tools/dep-prefetch.test.ts tests/tools/job-isolation.test.ts
npm run build
```

主控整合驗收：

```bash
npm run check
git diff --check
```

另核對：

- 既有測試每一處刪改與上表的對應關係。
- 產品資產、模型方法文字、設定 schema、權限及網路預設沒有擴大。
- 文件 diff、連結、CLI、目錄及退出碼一致。
- 清理與落盤失敗的負向測試確實在最終整合版本執行。
- 沒有為通過測試調高任一原上限、放寬斷言或跳過原失敗樣例。
- 核對 `docs/multi-model-arch-dev-workflow.md` 的敏感 B 路徑列已同時列出 `launch.ts`、`run.ts`、`batch.ts`、`allocation.ts`，既有敏感路徑未遺漏，其他分級規則沒有改動。
- 核對 `docs/development/run-lifecycle.md`、`docs/learning/agent-concurrency.md`、`docs/learning/solver-lifecycle.md` 與 `docs/multi-model-solving-workflow.md` 的跨題生命週期、批次目錄定位及 trace／最終狀態檔說明一致。
- 核對 B1–B5 的原始反例均有直接驗證，包含實際 host HTTP 接線、資源未確認時的跨波拒絕、全部 DELETE 失敗、timer 延遲、未送出預留撤銷及唯讀 seed 的不回寫與超額拒絕。
- 核對單題既有入口的 callback 合計連線與失敗下載計帳收緊已有明確文件、正向及負向測試。
- `npm run check` 不涵蓋流程文件。主控須另核對文件 diff、連結、錨點、目錄及命令，包含尚未追蹤的新設計與配套文件。

測試必須使用已安裝的本機工具鏈。不得為了執行 `npx` 而觸發外部下載。

---

## 9. Non-Goals 與已知物理限制

### 9.1 本次不做

- 不改 solver、branch、verifier 的求解策略、提示、Skill 或工具能力。
- 不引入子行程、Worker Threads、跨行程 RPC 或裁判序列化協議。
- 不建立動態配額池、跨題借用、估算 usage、失敗退款或空閒額度再分派。
- 不修改可信成功判定、驗證保留規則或外部提交未知結果保護。
- 不新增批次重試、斷點續跑、跨批次共享記憶、批次裁判或任務資料庫。
- 不新增並發下載、依賴來源、網路權限、容器網路或宿主例外。
- 不重建或遷移舊多題 Run 紀錄。
- 不進行真實模型、真實題目、容器、外部連線或解題效果驗證。

### 9.2 物理限制

1. **Node 事件迴圈共用。** 同步 I/O、CPU 密集處理、GC、終端機阻塞及行程崩潰仍可影響多題的實際延遲。
2. **系統資源共用。** CPU、磁碟、記憶體、檔案描述符、Docker daemon、DNS 及作業系統排程仍是共用基礎設施。
3. **外部服務仍可能有共同狀態。** 同來源網站、provider、外部裁判和使用者自行共享的閉包可能互相影響，host 不能保證外部系統的完全獨立。
4. **`--allow-host-jobs` 保留原風險。** 宿主 job 沒有容器提供的檔案與網路隔離；本次保證 launcher 所有權、接線、准入與清理隔離，不能宣稱未受限的宿主程序彼此不可見。
5. **求解窗口與程序返回時間不同。** 準備、取消遞送、回收及最終寫盤可能超過求解授權窗口。不得因此延長求解 deadline 或啟動額外工作。
6. **可觀測 token 是軟上限。** 配額總和可證明，實際計費及未回報 usage 無法依現有契約取得同等硬保證。
7. **兩個獨立檔案無法形成原子交易。** 最終狀態檔發布失敗時，即使 trace 已記錄 `run.end`，也不得對外宣稱完整成功。
8. **固定分配會留下未使用資源。** 某題較早完成、被拒絕或沒有預取需求，其剩餘份額不提供其他題使用。這是使用者選定靜態隔離的直接成本。
9. **跨波資源交接仍有受限的跨題耦合。** 同一靜態 slot 的上一題若尚未確認釋放模型名額、paced HTTP 名額或 `C=1` 的固定 callback 埠，下一題可能延遲啟動，甚至以 `failed/code:1/slot_release_unconfirmed` 結案。其餘 slot 不受該交接阻塞。這是維持既有上限及 `boundaryChange: no` 的必要限制，不得宣稱所有題目在資源回收異常時仍能完全獨立啟動。
10. **回收確認有可觀測邊界。** host 可確認本機 adapter、transport、request、listener、socket 與必要寫入工作的終止，無法僅依本機取消證明遠端 provider 已停止計費，亦無法推定遠端未回覆的 callback 建立或關閉沒有發生。無法確認時保留占用與失敗事實。
11. **預熱來源只提供經驗證的內容重用。** 批次不回寫使用者指定的 seed，也不將一題新增的成品提供同批其他題使用。各題可能重複下載相同的未命中依賴，仍受本題原分配限額約束。既有 checksum 驗證不等於額外取得獨立的來源真實性保證。

---

## 10. 送審結論

本設計採單一明確方案。

**`launch()` 嚴格單題，`launch.ts --batch` 顯式批次，`launchBatch()` 靜態分配，每題使用同一套獨立 Run 執行器，最後只聚合索引。**

原來成立的防線由單題 Run、啟動前分配、固定窗口資源交接與批次公開契約承接。原跨題共用求解生命週期同步退休。

維持升級方案 C、敏感 B 級、`boundaryChange: no`。固定波次、callback 按總題數切分、批次拒絕共用經驗路徑、預取零份額跳過、唯讀預熱來源及未確認資源禁止交接，均為落實使用者裁決所採用的工程規則。

原獨立前審的五項阻塞須按下列契約與驗證逐項確認。

| 編號 | 修訂後的核銷判據 |
|---|---|
| B1 | 單題回傳可觀測的 `unconfirmedSlots`，模型與 HTTP 有可信釋放事件，固定 callback 埠受交接保護。跨波等待有上限，未確認時後題不啟動並回報固定結果，實際在途加保留量不得超額 |
| B2 | callback 建立失敗可區分確認未建立及未知，未知不退額。每筆關閉有確認證據，所有 DELETE 失敗時保留 open 與 cleanupUnknown，本題不得正常完成 |
| B3 | Run 硬截止使用獨立型別並同步停止，timer 延遲時仍阻止送出，未送出預留正確撤銷，不產生 provider 重試或 model_error |
| B4 | 批次可重用顯式預熱來源，完整校驗後才發布私有副本，命中仍計入單件與累積限額。禁止寫回 seed、直接掛載 seed 或使用共用解壓目錄 |
| B5 | 三個新核心模組同步列入開發手冊敏感 B 路徑表，分工及前後審計責任完整保留 |

差異確認同時核對 HTTP bucket 的窗口起點、單題限額收緊、個別取消契約、共用可寫 cache 的必要競態修正、trace 與最終狀態檔的資料來源、保留目錄名稱、既有測試處置及配套文件。

**當前狀態為離線工程實作與雙重獨立審計收口完成（`implementation: integrated`、`verification: partial`，未 commit）。**

- 隔離雙分析：Gemini 4 Neon High ＋ Codex GPT 6.3 Astra High；Step 1 設計整合與修訂：Codex GPT 6.3 Astra High。
- 實作前獨立審計：Claude Opus 5.6 High（`BLOCK` B1–B5）→ Claude Opus 5.6 Medium 差異確認 **`APPROVE`**（B1–B5 全數 `fixed`）。
- 實作：Claude Sonnet 5.6 Max；主控整合驗證：`npm run check`（`typecheck`、`build`、33 檔 788 項通過，基線 669 → 788）、`git diff --check` 通過，`product/` 與 `scripts/` 零改動。
- 實作後獨立審計：Claude Opus 5.6 High（`BLOCK` PB1–PB2；855 組隨機 HTTP 速率檢查零違規，無網＋哨兵 `docker` 零呼叫）→ 修正 PB1–PB2（+8 反例）→ Claude Opus 5.6 Medium 差異確認 **`APPROVE`**（PB1–PB2 全數 `fixed`，33 檔 788 項在無網＋哨兵 `docker` 零呼叫環境通過）。
- 開發途中揭露：初次撰寫新預取測試時遺漏假 `docker` 曾呼叫本機 `docker run --network none img`（不存在映像，最多 4 次）；已立刻修正為 `fake-docker.ts`，確認無殘留容器或映像，最終與後審全套驗證均零 docker 呼叫。
- 驗收邊界：離線工程驗證不構成真實模型行為、真實容器回收、外部服務狀態或實際求解效果的證明。
