---
spec_schema_version: 1
id: batched-experiments-and-submission-guards
title: "批次實驗與提交守門（A＋D）"
domain: launcher
status: active
depends_on: [compaction-lifecycle]
code_refs:
  - apps/launcher/src/tools.ts
  - apps/launcher/src/job-tools.ts
  - apps/launcher/src/completion-tools.ts
  - apps/launcher/src/run-prep.ts
  - apps/launcher/src/budget.ts
  - product/agents/solver.md
test_refs:
  - tests/tools/jobs.test.ts
  - tests/tools/completion.test.ts
  - tests/agent/loop.test.ts
  - tests/agent/limits.test.ts
  - tests/tools/product-assets.test.ts
created_at: "2026-12-30T02:30:00+09:00"
updated_at: "2026-12-30T02:22:37+09:00"
implementation: integrated
verification: passed
verified_at: "2026-12-30T02:17:29+09:00"
---

# 批次實驗與提交守門（A＋D）

基準 `ef3cd2fb`。依據[2026-12-30 Fileury 壓縮品質驗收 Run 分析](../../analysis/2026-12-30-fileury-compaction-quality-run-analysis.md) §7 的缺口 1（序列單工具回合）與缺口 4（收尾失誤）。兩者都是 host 端可離線驗證的改動，不依賴模型是否採用新提示；B（收斂與配速）與 C（觀察折疊）另案。

## Step 0 結論與非目標

- **現象（缺口 1）：** 最近一次 Fileury run 有 247/260 個模型回合只帶 1 個 tool call；196 jobs／272 次工具呼叫分攤在 259 個回合，每個假設約模型往返 5.3 秒＋job 1.9 秒，30 分鐘預算被序列回合用滿，候選到 29.1 分才產出。單輪延遲與已解 run 相近（5.32s vs 5.56s），差別在回合數多 51 次。根因類別：**設計方向錯誤**：`ctf_job_run` 只支援單一 argv，模型只能以「一次一個實驗」的方式探索；`solver.md` 也沒有引導批次送出互不依賴的探針。
- **現象（缺口 4）：** 29.2 分以 40-byte 錯誤前綴提交，oracle-first 被拒 `wrong_answer`；之後 oracle-first 資格關閉，29.4 分才送 `ctf_verify_candidate`，剩約 36 秒，verifier 35.9 秒後被 deadline 取消，修正後的 43-byte 候選從未送出。根因類別：**實作錯誤**：提交路徑沒有依題面格式預檢；驗證工具沒有剩餘時間保護。
- **引入來源：** `ctf_job_run` 自 `baf9af81` 起即為單一 argv；`ctf_completion_request`／`ctf_verify_candidate` 自 `baf9af81` 起沒有格式預檢與時間保護。當時前提是模型會自行批次化腳本並預留時間；本次 run 證明該前提不成立（模型一次只送一個探針，且在最後一分鐘才提交）。
- **替代方案比較：**
  - 只改 `solver.md` 提示：零程式改動，但效果依賴模型採用，且本次 run 已顯示提示存在（「batch steps into one script」）但模型未採用。
  - 只做 D 不做 A：封住收尾失誤，但探索仍用滿預算，候選可能更晚產出。
  - 選 A＋D：A 從工具面讓「一次跑多個候選」成為一等公民，D 從 host 面封住兩個決定性失誤；兩者皆為 host 端邏輯，離線可驗。
- **非目標：** 不改 Pi 公開介面或工具呼叫協定；不新增並發 job 排程器（variants 在同一 job 內序列執行；同回合多個獨立工具呼叫由 Pi 既有 `executionMode: parallel` 執行，只加提示引導）；不改裁判／oracle 比對邏輯；不做 B（stall guard、強制 `next`）與 C（觀察折疊）；不寫入任何單題格式或答案；不改 verifier 的 Pi 預設摘要與探索工具。

## 不可破壞的架構不變量

1. **host 綁定身分、範圍與預算**：variants 共用同一個 `JobBinding`、同一個 job id、同一個 deadline 與 `timeout_ms`；job 計數仍只加 1（`admitJob` 一次），不因 variants 數量放寬 `maxToolJobs`。
2. **隔离不變**：variants 仍在同一容器／同一 `workDir` 內執行，沿用 `childEnv`、`CONTAINER_PROLOGUE` 與 detach／reap 流程；不新增網路或檔案權限。
3. **Pi 公開介面**：只擴充 `ctf_job_run` 的參數 schema 與回傳值，不改 `executionMode`、不新增 hook、不旁路 `agent.ts` 的工具迴圈。
4. **可信提交**：格式預檢是「不送裁判」的拒絕，不是「改寫候選」；裁判仍是唯一權威；`wrong_answer` 後的規則不變（仍須先驗證）；結果未知不重送。
5. **fail-closed**：格式抽取失敗、時間估算不可得、variants 參數不合法時，一律拒絕或退回單一 argv 行為，不猜測。
6. **不過擬合**：格式預檢只依題面明寫的格式樣式，程式碼與 `product/` 不含任何題名、旗標前綴或單題字串；`tests/tools/product-assets.test.ts` 守門。

## A：批次實驗（`ctf_job_run` variants）

### 設計

**參數 schema（`tools.ts` `jobTools`）**

```ts
parameters: obj({
  argv: opt(list(str(), 1, 32)),                 // 改為可選；與 variants 二擇一
  variants: opt(list(obj({ name: str(64, 1), argv: list(str(), 1, 32) }), 1, 16)),
  timeout_ms: opt(int(1, 600_000)),
  ...(async ? { wait_ms: opt(int(0, 30_000)) } : {})
})
```

- 供應商要求工具 `parameters` 根層是 `type: object`，所以 schema 只驗型別與 `variants` 1–16 筆上限；`argv` 與 `variants` 恰好一個存在在工具 `run()` 內 fail-closed 檢查（兩者皆有、兩者皆無 → `denied: arguments. exactly one of argv or variants`；名稱重複或空白 → `denied: arguments. variants names must be non-empty and unique`），且在任何 `admitJob()` 之前拒絕。
- 每個 variant 的 `argv` 走與現行相同的 `checkArgv`（禁止 shell 字串、長度上限）。
- verifier 工具組（`verification` 存在時）**不開放** `variants`：驗證重現只需單一 argv，維持既有 schema。

**執行（`job-tools.ts` `JobManager.run`）**

- 新增內部型別 `JobSpec = { argv: string[] } | { variants: { name: string; argv: string[] }[] }`；`run(binding, args, operation)` 依 spec 分流。
- variants 模式：host 在同一個 job 內以 **序列** 方式執行每個 variant（`for` 迴圈，各自 `spawn`，共用 job 的 stdout／stderr 串流，但每個 variant 的輸出前插入一行 host 寫入的分隔標記 `\n=== variant <name> exit=<code> ===\n`）。不並行：並行會讓隔離、deadline 與重複追蹤的語義複雜化，且本題型瓶頸是模型往返而非 job 時間。
- 每個 variant 各自有 `timeout_ms`（共用同一個值），整個 job 仍受 `operation.deadline` 限制；超過 deadline 時整個 job 以 `timed_out` 結束，已完成 variants 的結果保留。
- job 狀態：任一 variant `exitCode !== 0` 不改變 job 整體 `exitCode`（取最後一個 variant 的 exit code，與現行單一 argv 相容）；`excerpts` 沿用 `terminalSnapshot`。

**回傳值**

```ts
{
  value: { ...terminalSnapshot, variants: [{ name, exitCode, timedOut: boolean, stdoutBytes, stderrBytes, stdoutSha256 }] },
  ...facts(value),
  audit: { actions: variants.map(v => ({ key: `job:argv=${JSON.stringify(v.argv)}`, label: `job ${program} (${v.name})`, resultDigest, ref: value.job })) }
}
```

- `variants` 摘要表是 host 計算的，不含模型自述；`stdoutSha256` 讓模型可一眼比對哪些 variants 輸出相同。
- 完整輸出仍在 `state/jobs/<session>/<job>/stdout.bin`，用 `ctf_job_read` 回查；不另存每個 variant 的檔案。
- `audit.actions` 每個 variant 一筆，讓 `ActionTracker` 能偵測「同一 variant 重複執行」；`resultDigest` 為該 variant 的 exit＋stdout＋stderr 雜湊。

**同回合平行呼叫（既有 Pi 能力，只加提示引導）**

- Pi 的 `agent.ts` 已把非 sequential 工具設為 `executionMode: 'parallel'`；`ctf_job_run`、`ctf_http_*`、`ctf_workspace_*` 等互不依賴的呼叫在同一個助理回覆批次會並行執行，不需要新排程器。`ctf_verify_candidate`／`ctf_completion_request` 仍維持 `sequential: true`，不在此列。
- 設計不新增並發佇列，也不改 `executionMode`；只把「同回合批次送出互不依賴的探針」寫進 `solver.md`（見下）與測試，讓模型知道 variants 與平行呼叫都是可用路徑。
- 既有容量限制不變：`SESSION_JOB_LIMIT = 2`（每會話最多 2 個在途 job）、`CHALLENGE_JOB_LIMIT = 8`；同回合送超過 2 個 job 呼叫時，後續的會被既有的 `session job limit` 拒絕，不會繞過 `maxToolJobs` 或預算。

**提示（`product/agents/solver.md`，B 級另派）**

- 在「工作方式」加一條：「互不依賴的候選實驗優先用一個 `ctf_job_run` 的 `variants` 一次跑完（1–16 個具名 argv）；需要獨立並行或超過 16 個時，可在同一回覆批次送出多個互不依賴的 `ctf_job_run`（每會話最多 2 個在途 job）。比較摘要後才決定下一步，不要一輪只跑一個候選。」
- 本設計只定稿文字方向與長度上限（≤ 2 行），實際派單依手冊 §1 的 product 分工。

### 錯誤語義

| 情況 | 行為 |
| --- | --- |
| `argv` 與 `variants` 同時出現或同時缺省 | `denied: arguments. exactly one of argv or variants` |
| `variants` 超過 16 筆、名稱重複或空白 | `denied: arguments. variants` |
| variant `argv` 不合法 | 沿用 `checkArgv` 的 `JobRefused('argv')` |
| verification 工具組收到 `variants` | schema 不含此欄位 → TypeBox 拒絕 `denied: arguments.` |
| deadline 在 variants 中途到期 | job `timed_out`；已完成 variants 的摘要保留在 `value.variants` |

## D：提交前格式預檢與驗證時間保護

### D1 格式預檢

**題面格式抽取（`run-prep.ts` `prepareRun`）**

- 在釘選材料時，從 `statement.md` 以 **固定正則** 抽取「答案格式」：`/\b([A-Za-z][A-Za-z0-9_-]{0,31})\{[^{}\s]{1,64}\}/`，取第一個在題面中出現、且出現在「格式」「format」「flag」「答案」等關鍵詞同句的樣式；抽不到記 `null`。
- 存入 `PreparedChallenge.answerFormat: { prefix: string; pattern: RegExp } | null`；`pattern` 為 `^<prefix>\{[^{}\s]{1,512}\}$`（anchored）。
- 只在 host 記錄，不進入模型可見欄位；`statements/` 與 `materials/statement.md` 原文不變。

**提交前檢查（`tools.ts` `ctf_completion_request`）**

- 送 `candidates.complete` 之前，若 `challenge.answerFormat` 非 null，host 以 `candidates.packages.candidateBytes(run, challenge, version, active)` 取得已釘選候選 bytes，經 `answerFormatRefusal(bytes, answerFormat)` 以 `pattern.test(utf8(bytes))` 檢查。
- 不符 → 回傳 `{ value: { refused: 'answer_format', expected: '<prefix>{...}', actualPrefix: <前 16 bytes 的可列印字元或 hex> }, finish: false }`，**不呼叫** `candidates.complete`，不佔提交次數、不寫 `completion-results.json`、不觸發 `wrong_answer`。
- `ctf_package_publish` 不改：候選包仍可自由發布，格式問題只在提交前擋下，讓模型有機會重新 publish 修正版（本次 run 正是這樣做的）。
- `answerFormat` 為 null 時完全不做檢查（行為與現行相同）。

**為什麼是拒絕而不是自動正規化**：候選 bytes 的語義由模型與裁判決定，host 自行改寫會違反「模型只做選擇、host 不代替判斷」的邊界；拒絕並附期望樣式，讓模型自行修正後重新發布。

### D2 驗證時間保護

**`tools.ts` `ctf_verify_candidate`**

- 在呼叫 `hooks.verify` 前計算 `left = budget.remaining().seconds`；門檻 `verifyReserveSeconds = min(max(60, ceil(wallClockMs / 1000 × 0.05)), max(1, floor(wallClockMs / 1000 × 0.25)))`（30 分鐘批次＝90 秒、5 分鐘＝60 秒、短批次封頂到 25%）。
- `left < verifyReserveSeconds` → 回傳 `{ value: { refused: 'insufficient_time', leftSeconds: left, requiredSeconds: verifyReserveSeconds, hint: 'If oracle-first is still available, submit the corrected package directly; otherwise stop and record the candidate in notes.' }, finish: false }`，不啟動 verifier 會話。
- 門檻常數放在 `budget.ts`（`VERIFY_RESERVE_MIN_SECONDS = 60`、`VERIFY_RESERVE_RATIO = 0.05`、`VERIFY_RESERVE_MAX_RATIO = 0.25`），由 `RunBudget` 提供唯讀 `verifyReserveSeconds()`／`verifyTimeRefusal()`（以毫秒比較，不因四捨五入放行），與 `runningLow()` 同一層級。
- verifier 會話啟動後仍受 deadline 中止（現行行為不變）；D2 只避免「明知來不及還啟動」。

### 錯誤語義

| 情況 | 行為 |
| --- | --- |
| 題面抽不到格式 | 不檢查，行為同現行 |
| 候選與格式不符 | `{ refused: 'answer_format', expected, actualPrefix }`，不送裁判、不佔次數 |
| 剩餘時間 < 門檻 | `{ refused: 'insufficient_time', leftSeconds, requiredSeconds, hint }`，不啟動 verifier |
| 剩餘時間 ≥ 門檻 | 現行行為 |

## 精確改動清單

| 檔案 | 改動 | 級別 |
| --- | --- | --- |
| `apps/launcher/src/job-tools.ts` | `JobManager.run` 接受 `JobSpec`；variants 序列執行、分隔標記、每 variant 摘要（exit、timedOut、stdoutBytes、stderrBytes、stdoutSha256）；`JobRefused('argv'|'variants')` | 敏感 B |
| `apps/launcher/src/tools.ts` | `ctf_job_run` schema 加 `variants`（argv 改可選、二擇一）；回傳 `value.variants` 與每 variant 的 `audit.actions`；`ctf_verify_candidate` 加時間保護；`ctf_completion_request` 加格式預檢 | 敏感 B |
| `apps/launcher/src/run-prep.ts` | `PreparedChallenge.answerFormat`；`statement.md` 格式抽取（固定正則、抽不到記 null） | B |
| `apps/launcher/src/budget.ts` | `VERIFY_RESERVE_MIN_SECONDS`、`VERIFY_RESERVE_RATIO`、`verifyReserveSeconds()` | 敏感 B |
| `product/agents/solver.md` | 加一條 variants 與同回合平行呼叫使用指引（≤ 2 行） | B（`productMethodAssets` yes） |
| `tests/tools/jobs.test.ts` | 追加：variants 參數拒絕（二擇一、上限、重名、空名、argv）、序列執行與分隔標記、timeout 中途到期保留已完成摘要 | C（追加） |
| `tests/tools/completion.test.ts` | 追加：`extractAnswerFormat` 與 `answerFormatRefusal` 的格式抽取／拒絕／相符／無格式不擋 | C（追加） |
| `tests/agent/limits.test.ts` | 追加：variants 工具層摘要與每 variant 重複追蹤、同回合多個獨立 `ctf_job_run` 由 Pi 平行執行（重疊時間窗）、提交前格式預檢（不寫 completion-results）、剩餘時間不足時 `ctf_verify_candidate` 拒絕且不開 verifier 會話 | C（追加） |
| `tests/tools/budget.test.ts` | 追加：`verifyReserveSeconds`／`verifyTimeRefusal` 邊界 | C（追加） |
| `docs/development/run-lifecycle.md` | 補 variants 回傳欄位、`refused` 語義、`verifyReserveSeconds` 門檻 | C |

- 不改既有測試行；`ctf_job_run` 既有案例（單一 argv）行為不變。
- `prepareArguments` 的嚴格 TypeBox 檢查已涵蓋 schema 層拒絕，不另加防禦。

## 驗證計畫（無模型）

**要辨識的失敗：**
1. variants 沒有在同一 job 內執行、或被並行執行造成隔離／deadline 語義漂移。
2. variants 回傳摘要缺漏或與實際輸出不一致（模型據此做錯決策）。
3. 格式不符的候選仍送裁判，或格式相符的候選被誤擋。
4. 剩餘時間不足仍啟動 verifier，造成本次「36 秒後被取消」的重現。

**L1（`tests/tools/jobs.test.ts`、`tests/tools/completion.test.ts` 追加）**
- variants 參數驗證：二擇一、上限、名稱重複、空白名稱、不合法 argv → `denied`，且 `admitJob` 不被呼叫（參數拒絕在准入前）。
- variants 執行：兩個 variant（`printf a`、`printf b`）→ 同一 job id、`value.variants` 兩筆、`stdoutSha256` 不同、stdout.bin 含兩個分隔標記且順序固定。
- deadline 中途到期：第一個 variant `sleep 0.1` 成功、第二個 `sleep 5` 且 job `timeout_ms=200` → job `timed_out`、`value.variants[0]` 有摘要、`value.variants[1].timedOut === true`。
- 格式預檢：`answerFormat` 有值且候選不符 → `refused: 'answer_format'`、`completion-results.json` 無新紀錄、`remaining` 不變；候選相符 → 照送並由 stub judge 回 accepted；`answerFormat` null → 不檢查。
- 格式抽取：題面含兩個 `xxx{...}` 樣式時取關鍵詞同句者；無關鍵詞同句 → null。

**L2（`tests/agent/limits.test.ts`、`tests/agent/loop.test.ts` 追加）**
- `wallClockMs=30_000`、在 29 秒時呼叫 `ctf_verify_candidate` → `refused: 'insufficient_time'`，trace 無 `handoff.dispatch`；同一 run 的 `ctf_completion_request` 仍可直送。
- 完整解題流程（`solvingModel`）不改變：variants 不使用時行為與現行相同（既有 `loop.test.ts` 保障）。

**L3 不需要**：variants 仍在同一容器內執行，隔離／傳輸由既有 `job-isolation.test.ts` 保障。

**回歸**：`npm run check` 全通過；`tests/tools/product-assets.test.ts` 守門（產品資產不含題名與旗標樣式）。

## 風險與取捨

- **variants 序列執行的總時長**：16 個 variant 各 1 秒仍比 16 輪模型往返（約 85 秒）快；若單 variant 需要長時間，模型應拆成多個 job 並用 `wait_ms`。列為已知取捨。
- **stdout 分隔標記可能與候選輸出撞字**：標記由 host 寫入且含隨機 job id 可避免誤判；模型仍可用 `ctf_job_read` 回查完整輸出。本設計不為此另建索引。
- **格式抽取只覆蓋題面明寫的 `prefix{...}` 樣式**：其他格式（純數字、多行）不檢查，行為同現行；不擴大正則以免誤擋。
- **D2 門檻 5%**：30 分鐘批次 90 秒、5 分鐘批次 60 秒（取最小值）；若 verifier 實際需要更久，仍可能被 deadline 取消，但至少不會在「明知來不及」時啟動。可依真實 run 的 verifier 耗時分佈再調。
- **真實效果未驗證**：A 是否讓模型減少回合數、D 是否避免本次失誤，需另取授權以相同設定做對照（分析文件 §7 建議 A > D > B > C）。
- **不增加長期維護責任**：variants 是 `ctf_job_run` 的參數擴充，沒有新工具、新 hook 或新設定鍵；D1 的格式抽取只有一個固定正則與一個 null 分支。

## 實作順序

1. D2（`budget.ts`、`tools.ts`）→ 最小改動，先封住驗證撞 deadline。
2. D1（`run-prep.ts`、`tools.ts`、`completion.test.ts`）。
3. A（`job-tools.ts`、`tools.ts`、`jobs.test.ts`）。
4. `product/agents/solver.md` 另派；`run-lifecycle.md` 同步。
5. `npm run check`；實作後獨立審計（敏感 B）。


## 實作結果（2026-12-30）

- 版本 `ef3cd2fb` 上實作 A＋D；`npm run check` 27 檔 496 項通過。
- variants 回傳摘要另含 `stderrSha256` 與（啟動失敗時）`failedToStart`，供每 variant 的 `audit.actions` 計算重複摘要；`JobManager` 直接呼叫時也拒絕同時提供 `argv` 與 `variants`。
- D1 以 `candidates.packages.candidateBytes` 取得已釘選候選 bytes，並由 `answerFormatRefusal` 回傳固定拒絕值；D2 以 `verifyTimeRefusal()` 的毫秒比較避免 `remaining().seconds` 四捨五入放行，短批次封頂到牆鐘 25%。
- 本次工作階段無多模型委派工具，未執行獨立前後審計；由主控完成 `npm run check` 與反洩露掃描（`tests/tools/product-assets.test.ts` 通過）。
- 首次真實 run 因 `ctf_job_run` schema 曾用根層 `Type.Union` 被供應商拒絕（`tools.6.function.parameters must be a JSON Schema of type object`）；已改回根層 `obj` 並在工具內二擇一檢查，重跑後再記錄效果。
- 同回合平行呼叫沿用 Pi 既有 parallel executionMode，只補 `solver.md` 指引與 `tests/agent/limits.test.ts` 的重疊時間窗測試；variants 本身仍序列執行，未新增並發排程器或並發 verifier。


## 真實效果驗收（2026-12-30，Fileury）

- r1 `eval-fileury-20261230-batched-guards-30m`（`719cb4a8`）：第一次模型請求即因 `ctf_job_run` schema 根層 `Type.Union` 非 `type: object` 被供應商拒絕（1 call、0 jobs、0 tokens、未接觸目標）；修正於 `217ad1da`（根層 `obj`，二擇一在工具內檢查）。
- r2 `eval-fileury-20261230-batched-guards-30m-r2`（`217ad1da`，同設定 30 分／5M、384k/64k）：**solved**（1 次提交 43 bytes，oracle-first accepted，28 分 35 秒，206 calls，572,826 tokens，149 jobs，15 HTTP hops；1 次 custom 壓縮 328,162 tokens／29.6s；無 provider／engine 錯誤）。
- 新機制曝露：variants 0 次；同回合多工具呼叫 12 次但無多 `ctf_job_run`；提交前格式預檢未觸發（唯一提交即符合格式）；驗證時間保護未觸發（verify 0 次）。因此本次解出不能歸因於 A＋D，屬模型單次 run 差異（n=1）；可確認 schema 修正後工具定義被供應商接受、工程鏈路正常。
