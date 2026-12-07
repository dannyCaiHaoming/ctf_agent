# 宿主機械訊號 `closuresSinceReview` 實作規格

## 1. 修改檔案
- `apps/launcher/src/progress-ledger.ts`
- `apps/opencode-plugin/src/index.ts`（`progress.read` 說明補列 `closuresSinceReview`）
- `product/opencode/agents/coordinator.md`（見第 3 節）
- 測試同步與新增：`tests/contract/solver-stagnation-closure.test.ts`

## 2. 精確機械語意
在 `progress-ledger.ts` 的 `StagnationSignal` 新增選用／預設為 `0` 的純機械欄位 **`closuresSinceReview: number`**：
1. **狀態結構**：`byChallenge` 每題追蹤 `{ consecutive, lastKey, lastTool, since, counts, seen, closuresSinceReview: number }`。
2. **Critic 歸零須在 `if (!event.challenge)` 之前處理（避免漏算無 `challenge` 舊格式 Critic note）**：
   - 當 `event.op === 'progress.note' && event.role === 'recovery-critic' && event.status !== 'denied' && event.status !== 'unknown'`：
     - 讀取 `const noteChallenge = typeof facts.challenge === 'string' && facts.challenge.trim() ? facts.challenge.trim() : undefined;`
     - 若 `noteChallenge !== undefined`：僅當 `byChallenge.has(noteChallenge)` 時將該題 `closuresSinceReview = 0`（跨題隔離）。
     - 若 `noteChallenge === undefined`（舊格式未指定題目，對所有題目適用）：將 `byChallenge` 中所有題目的 `closuresSinceReview = 0`。
3. **探索中斷型 `solver.closure` 累加**：
   - 當 `event.op === 'solver.closure' && event.status !== 'denied' && event.status !== 'unknown'`：
     - 題目 ID 依序取 `event.challenge ?? (typeof facts.challengeId === 'string' ? facts.challengeId : null)`；無題目 ID 則略過。
     - 僅當 `facts.trigger !== 'time_reserve'`（即 `turn_model_calls`、`stagnation` 等探索中斷型 closure；排除尾段正常收尾 `time_reserve`）時，`state(ch).closuresSinceReview++`。
4. **候選登記歸零（精準核對 `facts.slot` 與 `facts.status`）**：
   - 當 `event.op === 'workbook.entry' && event.status !== 'denied' && event.status !== 'unknown' && event.challenge`：
     - 既有的 `consecutive`/`lastKey`/`since` 歸零照舊；
     - 若 `facts.slot === 'candidate' && (facts.status === undefined || facts.status === 'proposed')`，將 `state(event.challenge).closuresSinceReview = 0`（`withdrawn` 或未知狀態不歸零）。
5. **輸出條件與 `progress.md` 渲染（保留「無結果指紋」與 `0` 的差別）**：
   - `stagnation()` 回傳條件由 `s.counts.size > 0` 調整為 `s.counts.size > 0 || s.closuresSinceReview > 0`，每個元素含 `closuresSinceReview: s.closuresSinceReview`。
   - `progress.md`「停滯／重複訊號」的渲染：
     - 有結果指紋時：保持原句，若 `signal.closuresSinceReview > 0` 於句尾追加 `；自上次 Critic／候選後觸發探索 closure ${signal.closuresSinceReview} 次`（為 `0` 時與現行逐字一致）。
     - 無結果指紋但 `signal.closuresSinceReview > 0` 時：輸出 `- \`${signal.challenge}\`: 無工具結果指紋；自上次 Critic／候選後觸發探索 closure ${signal.closuresSinceReview} 次`（不印「最近連續相同結果 0 次」）。
6. **契約測試遷移與新增（`tests/contract/solver-stagnation-closure.test.ts`）**：
   - 既有 `stagnation` 的完整 `toEqual` 斷言保留，補上 `closuresSinceReview: 0`。
   - 新增測試覆蓋：
     1. `turn_model_calls`／`stagnation` 累計 `closuresSinceReview`，`time_reserve` 不累計；
     2. 指定 `challenge` 的 Critic `progress.note` 僅歸零該題（跨題不互影響），無 `challenge` 的舊格式 Critic note 歸零所有題目；
     3. `workbook.entry` `slot='candidate'`（`status='proposed'` 或省略）歸零，`status='withdrawn'` 不歸零；
     4. 純 closure 無結果指紋時的 `progress.md` 渲染不出現「最近連續相同結果 0 次」；
     5. 既有 JSONL 落盤測試補上頂層 `event.challenge` 斷言。

## 3. 角色檔保持克制與領域中立
- `product/opencode/agents/domain-solver.md`、`product/opencode/agents/recovery-critic.md`：**不動**。
- `product/opencode/agents/coordinator.md`：僅在派 Critic 訊號那一行的 `stagnation` 後加註 `（含 closuresSinceReview）`，淨增 ≤ 30 bytes，不增新門檻、不改其他條文。

## 4. 驗收門檻
以下三條指令須全綠通過且零失敗：
1. `npm run typecheck`
2. `npm run build`
3. `npm run test:deterministic`

回報須含：`coordinator.md` 位元組數，以及 `test:deterministic` 通過檔數／測試數。不可 commit、不可 push、不可啟動容器或模型 run。
