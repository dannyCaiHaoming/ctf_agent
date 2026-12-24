# V26.4：長跑軟檢查點評估組與派發時間下限

**狀態（2026-12-24）：已實作並通過無模型驗收（84 檔／2,771 項、typecheck、build）；真實模型收益未驗證。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 本輪工程決策（Astra 1b 與派發時間 B 180s）與 [V22 規格](2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md)、[V26 第 1 包規格](2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md)。本規格只寫通用工程事實，不含題名、解法、payload、端點或單題指紋。
- **本次做：** ① 新增獨立範例 `config/release-profile.eval-long-soft.example.json`；② `tests/manual/alibaba-batch-config.py` 新增明選 `--eval-tier long-soft` 與前置驗證／追溯；③ 上述僅在明選組寫入三項軟檢查點提醒鍵與 `minDispatchRemainingMs: 180000`；④ 補無模型契約測試與文件。
- **Non-Goals：** 不改 `config/release-profile.schema.json`、任何既有 profile／tier／custom 行為；不改產品預設（V22 未配置語義不變）；不改 `run-lifecycle.ts` 60 秒常數或 `dispatch-state.ts` 缺鍵直派邏輯；不改運行程式碼／控制服務／provider；不改 `product/`、lint 基線；不做真實模型 run。

## 1. Step 0 根源審查

1. **現象：** `config/` 有 `eval-long`（硬收束 `solverClosureAfterModelCalls: 24`）與 `eval-long-checkpoint`（關閉 24、開 grace／重推理／逾時等），但無「只加軟提醒、不升級 closure、保留 eval-long 結構」的長跑對照組；`alibaba-batch-config.py` 以 `config/release-profile.eval-baseline.example.json` 為範本另組 budget，不提供該明選組。`run-lifecycle.ts` 的 `DEFAULT_MIN_DISPATCH_REMAINING_MS = 60_000` 僅用於回合 `decideRound` fallback；`dispatch-state.ts` 在 `minDispatchRemainingMs` 缺鍵時對新派／續接直接放行（剩 114 秒仍可派 critic）。
2. **引入來源：** V14 `a4a9172` 引入明設 `minDispatchRemainingMs` 派發檢查；V21 `2010950` 引入回合 60 秒 fallback；評估分級、`EVAL_TIERS` 與 `--eval-tier` 由 `cee9f6b` 引入；V22 `df88427` 引入 checkpoint 鍵與 `eval-long-checkpoint` 範例。產生器無先前補丁加軟提醒或派發下限。
3. **當時理由：** V22 新鍵預設關閉以保持既有 profile 形狀；`eval-long-checkpoint` 僅手動對照；V14 fallback 只保護回合尾端派發。
4. **前提現況：** 產生器建立的長跑批次若未明示就沒有軟提醒；缺口以新明選評估組與新範例補上，不改產品預設與既有組；180 秒對齊 long 的 reserve 並可擋下剩 114 秒派發。
5. **補丁史：** 無先前補丁為長跑批次加軟提醒或提高派發保留。
6. **替代方案：** (a) 新 `long-soft` 評估組＋新範例，僅明選時寫入四鍵（採用）；(b) 產品預設開啟軟提醒（1a，會改所有 running solver 的 state／version／送達追蹤，Astra 否決）；(c) 不改（缺口持續）。**類別：前提過期／設定供給缺口。**

## 2. 設計

### 2.1 新範例 `config/release-profile.eval-long-soft.example.json`

- `profileId: "eval-long-soft-local-docker"`；非 `budget` 欄位與 12 個既有 `budget` 鍵與 `eval-long.example.json` 完全相同（45 分／300 步／48 job／3.5M token、M5／callback／batch、`solverClosureReserveMs: 180000`、`solverClosureNoCandidateReserveMs: 60000`、`solverStagnationThreshold: 4`、`solverClosureAfterModelCalls: 24`），另加 4 鍵（共 16 鍵）：
  - `solverCheckpointAfterModelCalls: 12`、`solverCheckpointAfterTurnMs: 600000`、`solverCheckpointOnCompactionWithoutWorkbook: true`、`minDispatchRemainingMs: 180000`。
- 刻意省略：`solverCheckpointGraceCalls`、全部 4 個重推理鍵、模型請求／推理逾時與重試鍵、`solverClosureGrace*`、`contextClosureMinOutputTokens`。
- 保留 `solverClosureAfterModelCalls: 24` 並以 `12 < 24` 避免第 24 次上限系統性遮蔽提醒（`admit()` 先於 checkpoint 呈現）；不保證早於 `stagnation`／`time_reserve` 等其他 closure；省略 grace 使提醒不升級 closure。不改 schema（四鍵已存在）。

### 2.2 批次產生器 `tests/manual/alibaba-batch-config.py`

- 新增 `EVAL_TIERS['long-soft']`（與 `long` 相同的四項資源上限），自動被 `choices=list(EVAL_TIERS)` 與 `resolve_cli_budgets` 接受；新增 `EVAL_TIER_EXTRA_BUDGETS['long-soft']` 四鍵（同上）。
- **舊組相容（審計 B1）：** 維持既有 deadline／budget 驗證條件與錯誤優先序，不改其他 tier／custom 對布林或大數字的既有行為。僅對 `eval_tier == 'long-soft'` 在既有 budget 驗證後（仍早於範本／任務掃描、port／subnet 盤點與 `mkdir`，沿用既有 `Path.resolve`／`batch.exists` 路徑預檢）加嚴：換算後 `deadline_ms` 必須為有限整數、`1 <= deadline_ms <= Number.MAX_SAFE_INTEGER` 且**嚴格大於 180000**，否則拋既有 `invalid_budget`（不建目錄）；`180001` 接受。`generate()` 只在使用者未以 CLI 覆寫時套用 tier 資源值。
- 僅明選 `long-soft` 時把四鍵 `update` 入 template budget；`--solver-closure-after-model-calls` 覆寫／`off` 仍獨立生效；其他 tier／custom 與原有單變數 closure 比較不變。
- `batch-meta.json`：僅明選帶額外鍵的 tier（目前 `long-soft`）條件寫入 `tierBudgetOverrides`（4 鍵原值），既有組省略該鍵保持相容；`check_batch()` 沿用既有 loader 驗證（可發現非法時限），不新增錯誤碼。`self_test()` 新增獨立 long-soft 成功／拒絕案例（不混入只允許 closure 變動的舊比較）。`--eval-tier` help 補明選說明與有效時限須大於 180000 ms。
- 沿用 V20 `contextClosureMinOutputTokens` 條件（`output_limit > 4096` 才寫入）：產出 profile 與範例 16 鍵完全相等，僅在 output limit ≤ 4096 且資源四項與 closure 未被 CLI 覆寫時成立；對照測 4096／4097／預設。
- 版本註記（V28）：時限檢查改為依合成後預算實際有的鍵判斷，輸出下限改為範本自帶值優先；`long-soft` 的結果不變。見 [V28 規格](2026-12-25-design-v28-deterministic-eval-and-snapshot-fixes.md) §2.2。

### 2.3 `minDispatchRemainingMs` 三層語義（審計 B3）

- **總時限／派發剩餘時間／回合判斷分欄：** 缺鍵時 `dispatch-state.ts` 新派／續接直接放行，只有回合 `decideRound` 使用 60 秒 fallback；顯式 `180000` 同時作用於受限角色（`domain-solver`、`recovery-critic`、`static-analyst`）新派與續接（等於門檻允許、`verifier` 豁免）及回合判斷；不變 `run-lifecycle.ts` 60 秒常數或 `dispatch-state.ts` 邏輯。
- **回合等號條件：** 完整範例（`solverClosureReserveMs: 180000`、`solverClosureNoCandidateReserveMs: 60000`）下，時間固定、其他停止條件不成立、closing 未使用時：
  - 剩 `29999`：受限角色拒；無候選且無發布物 → `time_exhausted`；有未處理候選 → `time_exhausted`。
  - 剩 `30000`：拒；無候選 → `time_exhausted`；有候選 → `closing`（一次）。
  - 剩 `114000`／`179999`：拒；無候選 → `time_exhausted`；有候選 → `closing`。
  - 剩 `180000`：允許；無候選且無發布物（走 60000 reserve）→ `explore`；有未處理候選（180000 一般 reserve 等號成立）→ `closing`。
  - 剩 `180001`：允許；兩者皆 `explore`。已用過 closing 時表中 `closing` 變 `time_exhausted`；只剩已發布物且全體 reserve 已啟動亦結束。
- 測試保留假設 reserve 未啟動的純門檻單元測試，另加完整設定（有候選／無候選等號對照）與 host fixture（含缺鍵 60 秒 fallback 接線，不能只單測常數）。

### 2.4 文件

- `config/README.md`：保留既有分組與並行 V27 `eval-current` 段落；在 `eval-long-checkpoint` 與 `eval-current` 之間新增 `eval-long-soft` 說明，補 `--eval-tier` 清單與有效時限 > 180000 ms 說明，最小 diff。
- [V22 規格](2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md) §3 版本註記加 1 行：`eval-long-soft` 與 `--eval-tier long-soft` 屬明選評估組，不改 V22 未配置語義。
- 新增本規格與 README 索引列（於 V26.3 與 V27 之間）。

## 3. 精確改動清單

| 檔案 | 改動摘要 |
| --- | --- |
| `config/release-profile.eval-long-soft.example.json` | 新增 16 budget 鍵範例。 |
| `tests/manual/alibaba-batch-config.py` | 新常數、`EVAL_TIERS['long-soft']`、`EVAL_TIER_EXTRA_BUDGETS`、僅明選時套用與 strict deadline 檢查、conditional `tierBudgetOverrides`、self_test、help。 |
| `tests/contract/eval-profile-expectations.ts` | 新增手寫凍結 `EVAL_LONG_SOFT_ADDED_BUDGET`／`EVAL_LONG_SOFT_EXPECTED_BUDGET`（維持零 import／零讀檔）。 |
| `tests/contract/release-profiles-and-budgets.test.ts` | 保留 V27 `HISTORICAL_PROFILES`、`eval-primary`、`eval-long-checkpoint`、`eval-current` 斷言；`arrayContaining` 加入 `eval-long-soft`（不鎖總數）；新增 V26.4 區塊（16 鍵深相等＋白名單、與 eval-long 僅差 id＋4 鍵、loader／launch 邊界、README 檢核）。 |
| `tests/eval/alibaba-batch-config.test.ts` | `PY_HARNESS` 向後相容轉發 `eval_tier`／`solver_closure_after_model_calls` 與 resolver op；隔離合成 CLI 成功路徑（見 §4）；新增 V26.4 群組（budget 來源用 resolver 四值傳入生成器或注入合成 tasks／platform／ports／networks 與 fake renderer；不自真實 tasks 目錄取用）。 |
| `tests/contract/dispatch-state.test.ts`、`dispatch-references.test.ts` | 尾端追加 180 秒邊界（114000／179999 拒且宣告與 focus 保留、180000／180001 允、solver/critic/static-analyst 新派與續接、verifier 豁免、缺鍵直放）、拒絕後同宣告重用。 |
| `tests/contract/v21-run-lifecycle.test.ts` | 保留既有斷言；尾端補完整 reserve 等號表（§2.3）、closing 用過、published-only、缺鍵 fallback 經 host fixture。 |
| `tests/contract/checkpoint-and-heavy-reasoning.test.ts` | 尾端補 `12 < 24`：第 12 次記 due、帶 delivery 才 presented、無 grace 不升級、工具准入、第 24 次原 closure 並隱藏投影；同值 24 遮蔽提醒反例；600 秒／post_compaction；關閉 closure 時純提醒；重推理鍵省略時 0 筆 `model.heavy_reasoning`。 |
| `config/README.md`、`docs/superpowers/README.md`、V22 規格 | 上述最小 diff 與 V26.4 規格新增。 |

**不改動：** `config/release-profile.schema.json`、既有 profile 檔（含 eval-long／eval-long-checkpoint／eval-current／eval-baseline）、`apps/launcher/src/**`、`apps/cli/**`、`apps/opencode-plugin/**`、`product/**`、`tests/manual/` 以外的腳本、lint 基線。

## 4. 無模型契約測試清單

- **範例與白名單：** schema 與 `loadReleaseProfile` 通過；`budget` 與凍結字面量深相等且精確 16 鍵；缺席 grace／4 重推理鍵／模型逾時／closure grace／`contextClosureMinOutputTokens`；與 `eval-long` 僅差 `profileId` 與 4 鍵；`12 < 24`；`dispatchReserveFits(180000, 2700000)`；`launch()` 透傳四鍵與 closure 24。
- **產生器矩陣：** `resolve_cli_budgets('long-soft')` 回 45／300／48／3500000 且 CLI 覆寫生效；`generate(..., eval_tier='long-soft')`（source 用 resolver 四值或合成 input）寫入四鍵、保留 closure 24、無 grace／heavy 鍵；`output_limit` 4096／4097／預設對 `contextClosureMinOutputTokens` 差異；`batch-meta` `evalTier`／`tierBudgetOverrides`；`check_batch` 全過；`--solver-closure-after-model-calls 48` 與 `off` 不影響四鍵；舊 tier／custom 無四鍵與 `tierBudgetOverrides` 逐欄不變（短時限於非 long-soft 照常接受）。
- **邊界：** long-soft 有效時限 114000／179999／180000 拒絕（`invalid_budget`、不建目錄、CLI exit 1、stderr 空；以合成 tasks／feeder 確保不落真實目錄）、180001／2700000 接受；竄改產出 profile `wallClockMs=180000` 時 `check_batch` 失敗；loader／launch 114000／179999／180000 拒（launch 0 RPC／0 engine／0 runsRoot）、180001 接受；`DispatchState` 114000／179999 拒、180000／180001 允、verifier 豁免、缺鍵 114000／59999／10 放行；`decideRound` 完整 reserve 等號表。
- **CLI 隔離：** 若測真實 `mod.main()` 成功路徑，須在 PY_HARNESS 注入合成 tasks／platform／ports／networks 替身與 fake renderer、攔截 stdout，不掃描真實任務目錄；拒絕案例亦不得接觸真實目錄。
- **提醒與 closure：** 實際帶 delivery 的 checkpoint 呈現、無 grace 不升級、工具仍准入、第 24 次原 closure 與投影移除；同值 24 或提前 closure 遮蔽提醒；600 秒與 post_compaction（含 workbook 關閉）；關閉 closure 時純提醒；重推理觀測不足以觸發（閾值未配置）。
- **既有集合：** V27 `HISTORICAL_PROFILES` 逐檔負證、`eval-long-checkpoint` 與 `eval-current` 全部保持；arrayContaining 名單含 `eval-long-soft`；docs-lint／repo-boundaries 基線不變；`python3 -B -I tests/manual/alibaba-batch-config.py --self-test` 通過。

## 5. 審計意見處置（Codex GPT 6.3 Astra）

| 項目 | 處置 |
| --- | --- |
| **B1** 舊組時限驗證改變且 I/O 位置承諾不符 | 已採納：保留舊組 validation 與優先序；僅 `long-soft` 加嚴（有限整數、安全上限、`>180000`）於既有預算檢查後、任務／範本讀取與 mkdir 前；敘述改為沿用既有路徑預檢後。 |
| **B2** 成功 CLI 測試走真實任務目錄且 harness 未傳四項資源上限 | 已採納：§3／§4 要求以 resolver 四值入合成生成器或 PY_HARNESS 注入合成 tasks 等替身與 fake renderer；保留成功／失敗兩面。 |
| **B3** 180000 回合等號條件缺少 reserve 條件 | 已採納：§2.3 完整等號表區分總時限／派發門檻／回合；補有候選 closing 與無候選 explore 對照、closing 已用、published-only 與 host fixture fallback。 |
| 非阻塞：Step 0 來源、V27 結構沿用不鎖總數、範例 16 鍵、提醒與 closure、`contextClosureMinOutputTokens` 條件、static-analyst／verifier fixture、凍結時間、基線先行 | 已採納：§1、§3、§4。 |

## 6. 驗收與未驗證

- 主控獨立驗收（2026-12-24）：`npm run typecheck` exit 0、`npm run build` exit 0、`npm test` 84 檔／2,771 項全過（V26.3 基線 2,724 項，新增 47 項；既有斷言未削弱，基線檔未改；一次整跑曾因外部負載在 `role-compression-and-dispatch.test.ts` 偶發失敗，單獨重跑通過後整跑全過）；聚焦命令 6 檔／330 項全過。
- 手動腳本 self-test 邊界（既有環境缺口，非本規格引入）：`python3 -B -I tests/manual/alibaba-batch-config.py --self-test` 在未提供 `yaml` 模組的預設環境回 `task_or_compose_incomplete`（`tests/manual/_candidate_common.py` 使用 Node `yaml` 套件，但 `package.json` 未列此依賴；改動前即如此）。以 `NODE_PATH` 唯讀借用既有的 `yaml` 模組執行時 self-test 回 `self_test: true`（`docker_compose_render: checked`）。是否把 `yaml` 加回 devDependencies 或改寫解析方式屬另案依賴決定，本次未改 `package.json` 或 lockfile。
- 本次只做無模型契約驗證；真實模型解題收益未驗證；三項軟提醒鍵與 180 秒同組交付，日後單變量歸因須拆開對照並另行取得真實 run 授權。
