# Turn Wall-Clock Soft Closure & Mid-Turn Workbook Persistence V6：單輪牆鐘軟關閉與中途落盤紀律設計

狀態（2026-12-14）：V6 已提交 `da16ca7`，通過 L1（104 檔／1,647 測試）與 L2 Mock 7/7；授權 L3 3 題 Web 實跑完成（0/3 SOLVED，6/6 輪精準觸發 `turn_wall_clock`、0 超時隔離）。

本文件承接 [V5 線上 Web 技術棧知識候選引導與首輪 Closure 審查閉環設計](2026-12-14-design-v5-web-knowledge-guidance-and-closure-critic.md) 與 [角色復核閉環與協調流程優化](2026-12-04-design-v1-role-review-and-coordination-closure.md)，針對 V5 實跑 `cutter`（`run_6efb9b55`，`HEAD=ec5972c`）暴露的核心執行期治理缺口——**單輪探索只以呼叫次數（`solverClosureAfterModelCalls=24`）作為代理指標，導致高推理模型在 23 次呼叫內耗掉 14.4 分鐘（72% 總時限、`54,240` `reasoning_tokens`、0 條工作簿寫入）仍未觸發軟關閉**——設計最小、模型無關、零副作用的兩項改進：

1. **V6-1（單輪牆鐘時間軟關閉 `budget.solverClosureAfterTurnMs`）**：復用既有 `Execution.dispatchedAt` 與單向 `SolverClosure` 狀態機，新增可選安全正整數毫秒門檻 `budget.solverClosureAfterTurnMs`（觸發原因 `turn_wall_clock`），與既有 `time_reserve`、`stagnation`、`turn_model_calls` 依明確優先序及首次實際觀測並進入 closure 為準，在門檻後停止接納新探索操作，同時自然縮短 Coordinator 檢視工作簿與 `web_knowledge_candidates` 的喚醒延遲。
2. **V6-2（Solver 中途工作簿落盤與時間關閉提示對齊）**：在不改動 `apps/opencode-plugin/src/index.ts`（`git diff` 為空，工具說明位元組 0 變動）的前提下，於 `domain-solver.md` 補齊長探索中途定期寫入工作簿的紀律（避免硬超時隔離時進度歸零），並於 `domain-solver.md` 與 `coordinator.md` 同步納入 `turn_wall_clock`（`solverClosureAfterTurnMs`）。

### 明確不做（Non-Goals，經 Codex 架構諮詢確認排除）
- **不下調全域 `maxOutputTokens`（`32000`）**：避免推理與正文共用上限時在子會話觸發 `finish=length` 空正文（`child-result.ts:74` 判 `incomplete`，`launch.ts:591` 恢復邏輯僅涵蓋 root）。
- **不改為自動強制推送 `web_knowledge_candidates` 參考檔正文**：保留 `advisory` 候選與 `takeSkillReferences`（`load`/`dispatch`/`peer` 24 KiB 共用上限）的職責分離，避免通用標頭誤觸發、擠佔顯式點名檔案與輸入 token 膨脹。
- **不將全域 `childIsolatedStops` 混入 `criticReviewRecommended`**：維持可靠性事實（`model.child_isolated`）與內容審查事實（`closuresSinceReview`）的作用域分離，避免跨題／跨角色污染與空工作簿誤派 Critic。
- **不修改既有 `config/release-profile.eval-*.example.json` 範例檔**：確保 `alibaba-batch-config.py` 單變量 closure 對照與既有基線契約零破壞。

## 1. 基線事實與實測證據（HEAD `f30e467`）

- 在 `eval-v5-web-20261214-cutter-web2` 的 `cutter`（`run_6efb9b55`）結構化數據中：
  - Solver #1 全部慢呼叫（`35s–136s` 與 call #27 `180.4s`）TTFA 僅 `1.1s–2.3s`，排除網路延遲；23 次呼叫消耗 `54,240` `reasoning_tokens`（相對於 `5,320` `output_tokens`），單輪耗時達 **`849s`（14.2 分鐘）** 卻因未達 24 次呼叫而從未觸發 `solver.closure`。
  - Solver #1 前 14.4 分鐘寫入 `0` 條 `workbook.entry`，遭 `180.4s` `model_request_timeout` 硬中斷隔離後工作簿仍為空；Coordinator 直至 `t = 864.4s` 才收到早在 `t = 62.7s` 偵測出的 `web_knowledge_candidates`，3 份 Python 參考檔延至 `t = 882.3s` 才送達 Solver #2（僅餘 5.3 分鐘）。
- 既有實碼基礎：
  - `ControlService` 已有 `Execution.dispatchedAt`（每次新派於 `starting` 寫入 `Date.now()`、每次 `task_id` 續接新建 `Execution` 直接進入 `running` 並寫入新 `Date.now()`，`control-service.ts:2428`）與單向 `SolverClosure` 狀態機（`control-service.ts:2280–2340`）。
  - `enterSolverClosure()`（`control-service.ts:2294–2297`）進入 closure 當下立即寫入 `solver.closure` 審計，而 `closuresSinceReview`（`progress-ledger.ts:406`、`control-service.ts:439–453`）對所有 `trigger !== 'time_reserve'` 立即計數。

## 2. V6 設計規格

### 2.1 V6-1：單輪牆鐘時間軟關閉（`budget.solverClosureAfterTurnMs`）

#### 2.1.1 配置、Schema 與校驗

1. **`config/release-profile.schema.json`**：
   - 於 `budget.properties` 新增可選欄位 `solverClosureAfterTurnMs: { "type": "integer", "minimum": 1, "maximum": 9007199254740991 }`（與 L64–67 安全整數上限完全對齊；省略代表停用）。
2. **`apps/cli/src/composition/releaseProfile.ts`**：
   - `ReleaseProfile['budget']` 新增 `solverClosureAfterTurnMs?: number`。
   - `allowedBudgetKeys` 加入 `'solverClosureAfterTurnMs'`。
   - 嚴格校驗：若存在且非安全正整數（`typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1`），拋出 `Error('invalid budget.solverClosureAfterTurnMs')`。
3. **`apps/launcher/src/launch.ts`**：
   - 傳遞 `solverClosureAfterTurnMs: profile.budget.solverClosureAfterTurnMs` 至 `ControlService` 預算物件（L470 附近）。
4. **`apps/launcher/src/control-service.ts`**：
   - `RunBudget` 新增 `solverClosureAfterTurnMs?: number`。
   - 建構子校驗：若存在且 `!Number.isSafeInteger(afterTurnMs) || afterTurnMs < 1`，拋出 `Error('invalid solver closure after turn ms')`。

#### 2.1.2 單向狀態機、判定優先序、生命週期與計數語義

1. **`solverClosureConfigured()`（`control-service.ts:2280`）**：
   - 擴充為 `solverStagnationThreshold !== undefined || solverClosureReserveMs !== undefined || solverClosureAfterModelCalls !== undefined || solverClosureAfterTurnMs !== undefined`。
2. **`refreshSolverClosure(binding, now = Date.now())`（`control-service.ts:2300`）**：
   - `contextState()`（`control-service.ts:1169`）將同一個 `now` 傳入 `this.refreshSolverClosure(binding, now)`，確保同一次狀態投影內的 `remaining_min`、`turn_elapsed_min` 與 closure 判定時間基準一致。
   - 在 `closure.state === 'exploration'` 下，使用同一 `now` 依嚴格優先序判定：
     1. **`time_reserve` 最優先**：檢查 `const tr = this.challengeTimeReserve(execution.challengeId, now, binding.expiresAt, execution.run)`；若 `tr?.active`，呼叫 `enterSolverClosure(..., 'time_reserve', { trigger: 'time_reserve', remainingMs: tr.remainingMs, reserveMs: tr.effectiveReserveMs })`（不計入 `closuresSinceReview`）。
     2. **`turn_wall_clock` 次之**：若仍為 `'exploration'`，且 `afterTurnMs !== undefined && typeof execution.dispatchedAt === 'number'`，計算 `const turnElapsedMs = Math.max(0, now - execution.dispatchedAt)`；當 `turnElapsedMs >= afterTurnMs` 時，呼叫 `enterSolverClosure(binding.sessionID, execution, closure, 'turn_wall_clock', { trigger: 'turn_wall_clock', turnElapsedMs, closureAfterTurnMs: afterTurnMs })`。
   - **觀測點與單向優先語義**：closure 為單向狀態機，以**首次實際觀測並進入 closure 的觸發為準**（`stagnation` 可於工具結算 `noteSolverOutcome` L2342–2351 先行記錄；`time_reserve`／`turn_wall_clock` 於 `contextState`、`tool.before` 或下述 `admit()` 觀測）。進入後即禁止 `SOLVER_CLOSURE_DENIED`（`http.request`、`http.batch`、`job.run`、`callback.create`），而 `workspace.*`、`artifact.publish`、`package.publish`、`recon.note`、`recon.read`、`job.read`/`cancel`、`callback.poll`/`close` 保持可用。`turn_wall_clock` 屬軟關閉，不強制中斷已在途的模型請求或工具執行，亦不保證模型必然寫入工作簿，不承諾絕對硬牆鐘封頂。
3. **`admit()`（`control-service.ts:2194–2223`）模型准入優先序**：
   - 本處檢查僅發生在**已通過全部全域准入與預算檢查（未停止、未過期、未超 `maxModelCalls`/`maxObservableTokens`）之後**；`turn_wall_clock` 與 `turn_model_calls` 不會拒絕該筆已通過全域准入的呼叫，僅切換後續新探索工具之 closure 狀態。
   - **當 `solverClosureAfterTurnMs !== undefined`** 且 `turn && binding.role === 'domain-solver'` 時，使用同一 `const now = Date.now()` 依嚴格優先序於 `closure.state === 'exploration'` 下判定：
     1. **獨立判定 `time_reserve`**（不以牆鐘條件或 `dispatchedAt` 存在為前提）：若 `this.challengeTimeReserve(turn.challengeId, now, binding.expiresAt, turn.run)?.active` 為真，立即進入 `time_reserve`（即使牆鐘未達標或 `dispatchedAt` 缺失、而 `turn_model_calls` 同時達標，亦優先判 `time_reserve`）；
     2. **次判 `turn_wall_clock`**：若仍為 `'exploration'` 且 `typeof turn.dispatchedAt === 'number'` 且 `Math.max(0, now - turn.dispatchedAt) >= afterTurnMs`，進入 `turn_wall_clock`；
     3. **最後判 `turn_model_calls`**：若仍為 `'exploration'` 且 `afterCalls !== undefined && turn.modelCalls! >= afterCalls`，進入 `turn_model_calls`。
   - **當 `solverClosureAfterTurnMs === undefined`**：`admit()` 100% 維持既有實作（僅判定 `turn_model_calls`，不動既有僅測 `time_reserve` 與 `turn_model_calls` 之時序）。
   - **版本註記（V27）**：上述「未設定時只判 `turn_model_calls`」的相容分支已移除。只要配置任一觸發鍵，`admit()` 一律依 `time_reserve` → `turn_wall_clock` → `turn_model_calls` → `context_pressure` 判定，首次觸發的呼叫照常准入且不扣寬限；見 [V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3。
4. **執行生命週期、計數時機與 Critic 連動語義**：
   - **生命週期**：新派於 `task.execution`（`state: 'starting'`）即寫入 `dispatchedAt: Date.now()`，待子會話綁定轉為 `state: 'running'` 後，`solverExecution()`／`turnExecution()` 才可選中並觸發 `turn_wall_clock`；`task_id` 續接新建 `Execution` 直接以 `state: 'running'` 與新 `dispatchedAt` 開始，`solverClosures` 按新 `execution.ref` 延遲建立，自然重置單輪計時；若 `Execution` 缺失 `dispatchedAt`（如手工／舊 fixture），`turn_wall_clock` 永不誤觸發。
   - **即時寫入與計數時機**：`enterSolverClosure()`（L2294–2297）於進入 `turn_wall_clock` 當下立即寫入 `solver.closure` 審計，因此 `closuresSinceReview`（`control-service.ts:439–453` 與 `progress-ledger.ts:440`）**在進入 closure 當下（交回前）即已計入**，交回後持續有效，且即便後續子會話遭超時隔離亦維持計數，直至該題出現較新的適用 Critic note 或 `proposed` 候選才歸零。
   - **Critic 建議連動（與 `control-service.ts:461–468` 完全一致）**：當工作簿可用（`experienceStore` 存在且 `workbook === true`）、`closuresSinceReview >= 1`、**無已發布 `package` 且無活躍 `proposed` 候選**、未進入 `time_reserve` 且目標未被標記為不可達時，自動驅動 V5-2 `criticReviewRecommended` 與 `challenge.assign` 非阻斷 `warnings`。

#### 2.1.3 審計純數字投影與外部檢核工具對齊

1. **`apps/launcher/src/progress-ledger.ts`**：
   - L274 `case 'solver.closure'` 維持既有 `pick(detail, ['challengeId', 'execution', 'trigger', 'streak', 'threshold', 'tool', 'outcomeFingerprint', 'remainingMs', 'reserveMs', 'modelCalls', 'closureAfterModelCalls'], redactions)`；對新增的 `turnElapsedMs` 與 `closureAfterTurnMs` **不放入通用 `pick()`**，而是顯式僅在 `typeof v === 'number' && Number.isFinite(v)` 時輸出（任何字串、布林、陣列、`null`、`NaN`/`Infinity` 一律剔除，真正滿足純數字保證）。
   - L322 摘要文字維持 `solver closure: turn_wall_clock`（自然呈現，零變更既有格式）。
2. **`tests/manual/post-fix-verify.py`**：
   - L198 `ALLOWED_CLOSURE_REASONS` 擴充為 `frozenset({"turn_model_calls", "turn_wall_clock", "stagnation", "time_reserve"})`。
   - 在 `--self-test` 中**獨立新增**一組 `turn_wall_clock` 測試案例，原 L686–712 之 10 筆計數、Markdown 精確比對與字串防洩漏斷言原封不動保留。
3. **`config/README.md`**：
   - 補記 `budget.solverClosureAfterTurnMs` 欄位說明。

### 2.2 V6-2：產品角色提示詞對齊（`domain-solver.md`、`coordinator.md`）

- **`product/opencode/agents/domain-solver.md`**：
  - **§工作簿（L41）**：強化中途落盤紀律——除空工作簿完成初探即先寫工作簿外，長探索期間每完成約 4–6 次有效實驗、或準備切換路線／投入重型構造前，立即將已確認的 `facts`／`hypotheses`／`refuted` 寫入工作簿，避免僅存私有上下文於硬超時隔離時遺失。
  - **§交回（L50）**：將單輪時間門檻（`solverClosureAfterTurnMs` → `turn_wall_clock`）與既有 `solverClosureReserveMs`、`solverClosureAfterModelCalls` 並列說明。
- **`product/opencode/agents/coordinator.md`**：
  - **§分派（L18 `solver closure`）**：將 `turn_wall_clock` 與 `stagnation`、`turn_model_calls` 並列納入首輪無候選先派 0-job 唯讀 `recovery-critic` 的說明。
- **零插件變更**：不修改 `apps/opencode-plugin/src/index.ts`（驗收以 `git diff apps/opencode-plugin/src/index.ts` 為空確認工具說明 0 位元組變動，並同步跑 `mvp2-plugin-descriptions.test.ts`）。

## 3. 嚴格串行派單切分與驗證計畫

依工作流 §2.2 將純工程實作與 `product/` 檔案分離，採 **派單 1 → 派單 2 串行交接**：

| 派單 | 範圍與完整檔案清單 | 核心驗證（L1／L2） |
| --- | --- | --- |
| **派單 1（`V6-P1-TURN-WALL-CLOCK-CLOSURE`，純工程、零 `product/` 修改）** | 修改：`config/release-profile.schema.json`、`apps/cli/src/composition/releaseProfile.ts`、`apps/launcher/src/launch.ts`、`apps/launcher/src/control-service.ts`、`apps/launcher/src/progress-ledger.ts`、`tests/manual/post-fix-verify.py`、`config/README.md`、`tests/contract/solver-stagnation-closure.test.ts`（補齊 schema 上下限 `1..9007199254740991` 與越界拒絕、`releaseProfile`／`ControlService` 校驗、`refreshSolverClosure` 與 `admit()` 優先序含「已進 `time_reserve`＋牆鐘未達／`dispatchedAt` 缺失＋`turn_model_calls` 達標 → 進 `time_reserve`」、啟動延遲 `starting→running`、多題隔離、`task_id` 續接重置、缺失 `dispatchedAt` 不誤觸發、即時寫入 `closuresSinceReview`（交回前／後／隔離後）與 V5-2 `criticReviewRecommended`／`challenge.assign` 提醒連動、以及 `progress-ledger` 拒絕合成字串／陣列／非有限數 `turnElapsedMs` 與 `closureAfterTurnMs` 之負測試）。 | `typecheck`、`build`、全套 `npm test`、`python3 -B -I tests/manual/post-fix-verify.py --self-test`、`git diff apps/opencode-plugin/src/index.ts` 為空（零基線調高）。 |
| **派單 2（`V6-P2-PRODUCT-PROMPTS`，純產品提示對齊）** | 修改：`product/opencode/agents/domain-solver.md`、`product/opencode/agents/coordinator.md`；核對 `opencode-config`、`repo-boundaries`、`docs-lint`、`mvp2-plugin-descriptions`。 | `typecheck`、`build`、全套 `npm test`＋L2 真實 OpenCode `1.19.3` `tests/manual/model-reliability-check.mts --json`（7/7 可靠性回歸）。 |

## 4. 驗收層次與誠實邊界

- **L1（無模型確定性契約）**：全套 `npm test` 與 `post-fix-verify.py --self-test` 證明配置校驗、單輪牆鐘軟關閉優先序與生命週期、純數字審計投影、`closuresSinceReview` 即時計數與 V5-2 審查提醒連動成立。
- **L2（真實 OpenCode `1.19.3` 執行期，零真實模型）**：`tests/manual/model-reliability-check.mts --json`（7/7）僅驗證既有模型可靠性鏈路無回歸，**不直接驗證**新增 `solverClosureAfterTurnMs` 門檻或真實模型中途落盤遵循。
- **L3（真實 DeepSeek V4.1 線上 Web 授權實測，見 §5）**：已於 `HEAD=da16ca7` 完成 `cutter`、`MHGA`、`speed-web4` 3 題實跑（`0/3 SOLVED`，`694,227` observable tokens）。

## 5. 授權 L3 線上 Web 實測結果（`HEAD=da16ca7`）

- **批次與條件**：`eval-v6-web-20261214-3web`（`cutter`、`MHGA`、`speed-web4`，`parallel=2`、`local-docker`、`--experience-db isolated`、`volcano-plan/volcengine/deepseek-v4.1-flash`、`eval-baseline` 單題 `20m / 120 calls / 16 jobs / 800K tok / closure=24` ＋ **`solverClosureAfterTurnMs=300000`（5m）** ＋ `180s/90s/r=1`、`maxChildReliabilityStops=2`、`requireVerification=false`、`webKnowledgeGuidance=true`）；全部容器乾淨回收，合計耗用 `694,227 / 2,400,000` observable tokens（28.9%），3 題 `168/168` 模型呼叫全數正常完成（0 超時、0 隔離）。

| 題目 | 結果 | 耗時 | 呼叫（Coord/Solver/Critic） | 已觀測 Tokens（含 Reasoning） | Jobs | HTTP（成功/未回） | `turn_wall_clock` 觸發 | 工作簿寫入（首寫時間） | 實際送達參考檔 |
| --- | --- | ---: | --- | ---: | ---: | --- | --- | --- | --- |
| **`cutter`** | 未解 | `1,173s`（19.6m） | `49`（10/36/3） | `257,614`（`91,251`） | `6` | `57 / 0` | 2 次（`t=337.1s`、`t=1049.7s`） | `18` 條（首寫 `t=374.4s`） | 6 檔（含次輪 `t=632.6s` 3 檔，較 V5 提前 4.5m） |
| **`MHGA`** | 未解 | `1,031s`（17.2m） | `51`（13/38/0） | `152,896`（`49,213`） | `16`（滿額） | `4 / 0`（+3 callback） | 2 次（`t=360.4s`、`t=896.6s`） | `8` 條（首寫 `t=362.2s`） | 3 檔（首輪 `dispatch` 2 檔＋`t=31.7s` 主動 `skill/read` 1 檔） |
| **`speed-web4`** | 未解 | `1,157s`（19.3m） | `68`（15/50/3） | `283,717`（`66,388`） | `5` | `67 / 0` | 2 次（`t=365.5s`、`t=1017.7s`） | `17` 條（首寫 `t=407.3s`） | 6 檔（首輪 `t=16.5s` 3 檔＋次輪 `t=703.8s` 3 檔） |

### 5.1 實證成果與新定位之殘餘摩擦點

1. **V6-1 `solverClosureAfterTurnMs=300000` 100% 精準生效**：
   - 3 題全部 6 輪 Solver 均於 5–7 分鐘內觸發 `turn_wall_clock`（`turnElapsedMs` 介於 `301.6s–417.3s`），全批 `0` 次 `model_request_timeout` 與 `0` 次 `childIsolatedStops`；
   - **`cutter` 較 V5 顯著改善**：首輪不再於 14.4m 遭硬超時隔離並歸零工作簿，而是於 `t=337.1s` 軟關閉後落盤 9 條工作簿事實，促使 Coordinator 於 `t=461.5s` 首次為 `cutter` 派出 `recovery-critic`（審查 9 條並 `redirect`），且 3 份 Python 參考檔送達時間由 V5 的 `t=882.3s` 提前至 `t=632.6s`（提早 4.2 分鐘）；
   - **`speed-web4`** 亦於首輪即命中 `material_python_web` 並在 `t=16.5s` 送達 3 份參考檔、於 `t=528.1s` 完成 Critic `redirect`，整場僅用 68 calls／5 jobs（不再撞 120 calls／16 jobs 上限）；
   - **`MHGA`** 命中 `material_jvm_stack` 並於 `t=31.7s` 首次出現 Web 題 Solver 主動呼叫原生 `skill`＋`read`（`web-exploitation/references/deserialization-and-chains.md`）。
2. **純提示詞中途落盤紀律（V6-2）的行為現實**：
   - 3/3 題的首次工作簿寫入均落在首輪 `turn_wall_clock` 觸發之後（`MHGA` `360.4s→362.2s`、`cutter` `337.1s→374.4s`、`speed-web4` `365.5s→407.3s`），顯示模型仍傾向在軟關閉後集中補寫；亦反證 V6-1 宿主級 `turn_wall_clock` 才是防止長輪零落盤的關鍵護欄。
3. **新發現的兩項具體工程摩擦點（尚未排入本期修改）**：
   - **`MHGA` Critic 分派誤判（`seq=277`）**：Coordinator 在 `t=530.0s` 企圖派 `recovery-critic` 時，因先呼叫 `ctf_challenge_assign` 而收到宿主 `denied: role cannot accept challenge`（`recovery-critic` 屬唯讀角色，無須 `assign`、應直接呼叫原生 `task`），導致 Coordinator 誤認宿主不允許派 Critic 而放棄審查並原樣續派 Solver；
   - **`speed-web4` 集中補寫撞 300 字元上限**：Solver #2 於 `t=1029s–1077s` 補寫工作簿時因單筆超過 300 字元（309–725 字元）連續被拒 8 次，耗費約 50 秒重寫。
4. **未覆蓋邊界**：本批 3 道高難 Web 題（`cutter`、`MHGA`、`speed-web4`）在 20m 標準檔內仍為 `0/3 SOLVED`，顯示單輪治理閉合後殘餘瓶頸已轉為題內高難漏洞利用推導能力與上述分派摩擦；歷史已解 5 道 Web 題在開啟 `solverClosureAfterTurnMs` 下的無回歸驗證仍待另行授權。
