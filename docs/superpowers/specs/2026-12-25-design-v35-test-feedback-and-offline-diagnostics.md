# V35：開發測試回饋、離線排查與狀態機復現工具

**狀態（2026-12-25）：已實作並通過無模型確定性測試與實作後審計；不授權真實 run。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 程式基準為 `c7268b2a`；分級與驗收見[開發手冊](../../multi-model-arch-dev-workflow.md) §2、§4；驗收流程的原條文見 [V29](2026-12-25-design-v29-devloop-mvp.md) §3.4。
- **本次做四件事：**
  1. 三個慢測試檔等價拆分。
  2. 新增 `npm run test:fast`，typecheck 改為命令列增量。
  3. 新增唯讀 run 查詢 CLI、狀態機情境 API（三個測試檔試點改用）與復現範本。
  4. 減少重複的全量驗收：改開發手冊 §4 Step 4.1 與 V29 §3.4 的說明。
- **不做：**
  - 不改 `apps/`、`packages/`、`product/`、`config/`、`scripts/devloop/`、`tsconfig.json`、`tsconfig.build.json`、`vitest.config.ts`，也不改 `scripts.check`／`scripts.test` 字串。
  - 不做 `test:changed`（單檔改動仍選中多數檔，且漏掉以子程序或檔案系統讀倉庫的測試）；不關閉 vitest 隔離（設計階段實測有多檔失敗且更慢）；不並行化 typecheck 與 build。
  - 不新增 `run:query` script；不新增 `denialCategory` 投影；不拆分 `manual-script-dependencies.test.ts`、`job-tools-and-async.test.ts`。
- 後續項目（本次不實作）：`verification.read` 回傳契約的嚴格 schema 試點。它不縮短驗收時間，也沒有對應的已知失敗。待出現回傳欄位漂移的實例，或決定推廣工具回傳 schema 時，另立規格並重新審計。

## 1. Step 0 根源審查

兩個根源類別都是「前提過期」。

1. **測試與驗收回饋過慢：前提過期。** 按規格版本聚合測試、用單一命令驗收，前提是全套成本可接受。基準提交上 `npm run check` 牆鐘約 144 秒，其中 `devloop-write.test.ts` 單檔約 109 秒，開發中又沒有可靠的快速回饋入口。
2. **常駐離線排查與狀態機復現缺口：前提過期。** 固定報表 [`post-fix-verify.py`](../../../tests/manual/post-fix-verify.py) 與原 6 個 [`state-machine-fixture`](../../../tests/contract/helpers/state-machine-fixture.ts) 匯出仍然有效，只是不再涵蓋臨時查詢與劇本式復現；本次只新增互補工具，不刪舊機制，故不屬於「設計方向錯誤」。

核心事件已落在 `control-audit.json` 與逐筆寫入的 `progress.jsonl`，缺的是查詢介面，所以不改控制層、不加第二條日誌通道。

## 2. 不變量

- 薄控制層與 OpenCode 公開介面不動。
- 查詢工具只讀取與投影；取不到的 usage 記 `unavailable`／`null`，不以 0 或估算代替。
- 拆分不刪除、不改名、不跳過、不放寬任何案例與斷言；lint 基線一律不調高。
- 抽出的測試輔助模組不在模組頂層註冊 hook，以工廠函式建立，由測試檔掛載生命週期。
- 情境 API 只組裝真實的 `AuditLog`、`DispatchState`、`SolverLifecycle`、`ResourceLedger`，不重寫狀態轉移。
- `tsconfig*.json` 不寫 `incremental`，避免刪除 `dist/` 後 build 跳過輸出。

## 3. 實作內容

### 3.1 慢檔等價拆分

| 原檔 | 拆分後 |
| --- | --- |
| `devloop-write.test.ts`（刪除） | `devloop-write-{brief,substitute,record,store,verify}.test.ts` 與工廠 `helpers/devloop-write-driver.ts` |
| `devloop.test.ts` | 保留純函式案例；倉庫案例在 `devloop-repo-checks.test.ts`，命令列與子程序案例在 `devloop-cli-and-process.test.ts` |
| `alibaba-batch-config.test.ts` | 保留兩組；另兩組在 `-templates`、`-current-tier` 兩檔；共用輔助在 `helpers/alibaba-batch-config-harness.ts` |

案例名與主體逐字搬移；唯一例外是原檔直接讀寫模組變數 `minute` 之處，改呼叫工廠的 `getMinute()`／`setMinute()`／`bumpMinute()`。工廠首次需要時才建模板暫存目錄，各測試檔自行掛 `afterEach`／`afterAll` 清理。歷史規格內提到舊檔名的文字保持原樣。

### 3.2 `test:fast` 與增量 typecheck

以下為 V35 量測當時的清單。Pi 遷移後的分層、適用範圍與量測見[測試治理 §7](2026-12-26-design-test-governance.md#7-本輪裁決與驗收)。

- `npm run test:fast` 執行 [`scripts/test-fast.ts`](../../../scripts/test-fast.ts)：列舉 `tests/**/*.{test,gate}.ts`，扣掉 `SLOW_TEST_FILES`（15 檔）後交給本地 vitest。清單中任一檔不存在即以退出碼 2 失敗。額外引數原樣傳給 vitest；檔名引數是「或」比對，只會擴大範圍。
- `typecheck` 改為 `tsc --noEmit --incremental --tsBuildInfoFile node_modules/.cache/tsc-typecheck.tsbuildinfo`。已核實：目錄自動建立；冷、熱與連續第二次執行都抓得到型別錯誤，修正後恢復通過；沒有測試鎖住 `typecheck` 字串；快取在被忽略目錄，不進驗收摘要。

**排除清單的風險：** `test:fast` 不能代替 `npm run check`。排除的 15 檔涵蓋 devloop 命令與倉庫檢查、手動腳本依賴、job 工具、批次設定、倉庫邊界，以及拆分後實測最慢的兩個產品合約檔 `verification-and-completion` 與 `launch-and-run-prep`（主控驗收時依「先量測再列入」加入；改動驗證、完成或啟動流程時 `test:fast` 不會覆蓋，須單跑對應檔）。其中 `repo-boundaries.test.ts` 不跑，略過的不只匯入邊界，還有私有成員存取、測試資料的 IP／主機／旗標規則、產品資產與工作包紀錄掃描；改動相關檔案時單跑 `npx vitest run tests/contract/repo-boundaries.test.ts`。其他範圍的改動同樣單跑對應檔。

### 3.3 離線查詢 CLI

[`scripts/run-query.ts`](../../../scripts/run-query.ts)（邏輯在 `run-query-lib.ts`），用法見[導覽](../../development/run-lifecycle.md#離線排查與狀態機復現工具)。

- 只讀 `state/run.json`、`progress.jsonl`、`evidence/control-audit.json`。run 目錄本身與檔案路徑上的符號連結、非一般檔一律拒絕；`--follow` 自行以 `O_NOFOLLOW` 開檔並偵測縮短與換檔。錯誤只報固定代碼、檔名與行號。
- 稽核檔先經 `projectAudit()` 投影；兩種來源的字串與鍵名都再經 `redactProgressText` 去敏一次（登記值在寫檔時已遮蔽）。`line` 格式跳脫控制字元與雙向控制字元，且不輸出 `facts`。
- 沒有 `run.json` 時 `runId` 為 `unknown`；`progress.jsonl` 尾端沒有換行的半行忽略。
- **限制：** 拒絕原因只取自事件摘要前綴，沒有前綴者歸 `not_projected`，因此不提供 `denialCategory` 分類；`find` 比對的對象是事件的 JSONL 一行。`--follow` 只比較目前檔案大小與 inode；若檔案在兩次輪詢之間被截短又長回超過原位置，不保證偵測（可能得到 `json_invalid` 或漏讀新段）。

### 3.4 狀態機情境與復現範本

- `createStateMachineScenario` 加在 [`state-machine-fixture.ts`](../../../tests/contract/helpers/state-machine-fixture.ts)，原 6 個匯出不變。相依可覆寫；`t0` 預設為建立當下的時間；不註冊 hook、不啟用假計時器。closure 只在預算設定任一收束條件時追蹤。
- 試點：`solver-lifecycle`、`resource-ledger`、`first-turn-half-elapsed` 三個測試檔只改 setup 與匯入。
- 範本 [`state-machine-repro-template.ts`](../../../tests/manual/state-machine-repro-template.ts) 只用次數型觸發，由 `state-machine-scenario.test.ts` 以子程序實跑。
- `tests/manual/` 與 `package.json` 屬於 `post-fix-verify.py` 的執行快照路徑，本次改動會改變快照；`scripts/` 不在其中。

### 3.5 驗收流程文字

- 開發手冊 §4 Step 4.1：`test:fast` 不能代替驗收；有工作包紀錄時，主控執行的 `verify` 與其後的 `gate` 通過即滿足獨立驗收。工具不記錄執行者，由主控負責。
- V29 §3.4：只有有工作包紀錄、且規格驗收欄改為引用 `verifications` 的工作，才不必為取數字預跑一次。

## 4. 驗證方式

- **拆分等價：** 拆分前後以 vitest JSON reporter 取得 `(完整測試名, 狀態)` 多重集合比對；三個試點檔另以 diff 確認只改 setup 與匯入。
- **查詢工具反例：** 符號連結、損壞 JSONL、半行、缺 `run.json`、usage 不可得、合成旗標與投影外的鍵、稽核來源與「`projectAudit()` 再去敏」一致、`--follow` 的增量／縮短／換檔與 SIGINT 結束碼。
- **防腐化：** 排除清單存在性、`package.json` 與 `tsconfig*.json` 字串、復現範本可執行。

## 5. 實作與驗收結果

已通過無模型確定性測試，真實模型行為收益尚未實測。

主控獨立驗收（連續 3 次 `npm run check`）與實測如下；規格填入最終數字後另跑一次 `npm run check` 確認最終內容。

| 項目 | 基準 `c7268b2a` | 本次 |
| --- | --- | --- |
| `npm run check` 結果 | 93 檔／3,991 項全過 | 104 檔／4,036 項全過（3 次）；補強 3 項反例後最終內容 104 檔／4,039 項全過（94.1 秒） |
| `npm run check` 牆鐘（user＋sys） | 144.0 秒（387.4＋245.8） | 96.1／94.2／94.8 秒（385.8＋226.2、381.7＋223.6、383.4＋225.3），typecheck 為熱快取 |
| 其中 vitest | 112.1 秒 | 77.6／75.8／76.3 秒 |
| `npm run typecheck` | 18.9／19.3 秒 | 冷 19.9 秒；熱 5.6 秒 |
| `npm run test:fast` | 無 | 89／104 檔、3,407 項，36.7 秒（154.2＋85.8） |

- 三組拆分與三個試點檔的測試名多重集合與狀態前後一致。
- **完整套件最慢五檔（秒）：** 本次（第一次）`verification-and-completion` 71.7、`launch-and-run-prep` 53.4、`manual-script-dependencies` 37.7、`devloop-write-record` 36.2、`devloop-write-brief` 33.4，其餘兩次名次相同；基準 `devloop-write` 109.3、`verification-and-completion` 66.7、`alibaba-batch-config` 65.2、`launch-and-run-prep` 50.0、`devloop` 49.2。
- **未達設計推算：** 設計早期推算是 `test:fast` 15–22 秒、`npm run check` 60–75 秒；實測較高。主控驗收時把拆分後最慢的 `verification-and-completion` 與 `launch-and-run-prep` 加入排除清單（`test:fast` 由 91 檔／60.7 秒降為 89 檔／36.7 秒），仍高於 15–22 秒；下一個瓶頸是 `v21-run-lifecycle` 與 `release-profiles-and-budgets`（各約 25 秒），後續可再依量測調整或拆分。冷快取時 `npm run check` 約 109 秒（推算：熱快取牆鐘加上冷熱 typecheck 差額，非實測）。
- **實作後審計後的補強：** 依 Opus 5.6 High 的 N1–N4 建議補了 `run-query` 的三處反例（JSON 錯誤訊息固定字串、`op`／`sessionId`／鍵名去敏、usage 缺欄）、雙向控制字元跳脫與 `test:fast` 提示中的新排除清單；規格補上 `--follow` 截短限制與本節數字。三項新反例使最終案例數為 4,039。

| 審計 | 結論 |
| --- | --- |
| 實作前審計與確認審計 | Claude Opus 5.6 High，2026-12-25；阻擋項與應修項已併入定稿後實作 |
| 實作後審計 | Claude Opus 5.6 High，2026-12-25，通過（0 阻斷項；N1–N5 建議已吸收） |

## 6. 風險與未驗證邊界

- **既有時序競爭（未修）：** `devloop-write-verify` 的「命令本身收到信號」案例在高負載下可能失敗。原因是 `scripts/devloop/verify.ts` 啟動子程序並寫鎖檔之後才註冊信號處理，測試送出的 SIGTERM 可能早於註冊。觸發時 `verify` 直接結束，鎖檔與子程序群組都留下，群組需手動結束。實作階段加 CPU 負載重複執行，拆分前的原始檔 12 次失敗 4 次、拆分後 12 次失敗 3 次，訊息相同。本包不改 `scripts/devloop/`，須另行處置；在此之前連續驗收可能偶發失敗。
- 低核心數環境上，拆檔帶來的牆鐘縮短可能小很多；本次只在 14 核機器量測。
- `test:fast` 通過不代表慢檔範圍沒有回歸。
- 查詢工具只以合成的 run 目錄驗證，未對真實 run 產物執行。
