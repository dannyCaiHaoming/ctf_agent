---
spec_schema_version: 1
id: probes-and-compaction-hardening
title: "Probes 並發修復與壓縮保真／配速加固"
domain: launcher
status: active
depends_on: [compaction-lifecycle, batched-experiments-and-submission-guards]
code_refs:
  - apps/launcher/src/job-tools.ts
  - apps/launcher/src/tools.ts
  - apps/launcher/src/budget.ts
  - apps/launcher/src/compaction.ts
  - apps/launcher/src/exploration.ts
  - apps/launcher/src/solve.ts
  - apps/launcher/src/agent.ts
  - product/agents/solver.md
test_refs:
  - tests/tools/jobs.test.ts
  - tests/tools/compaction.test.ts
  - tests/tools/exploration.test.ts
  - tests/tools/budget.test.ts
  - tests/agent/compaction.test.ts
  - tests/agent/limits.test.ts
  - tests/tools/product-assets.test.ts
created_at: "2026-12-30T11:10:00+09:00"
updated_at: "2026-12-30T12:30:00+09:00"
implementation: integrated
verification: passed
verified_at: "2026-12-30T11:44:15+09:00"
---

# Probes 並發修復與壓縮保真／配速加固

基準 `96dc1deb`（`cage_branch`）。承接[壓縮生命週期](compaction-lifecycle.md)、[批次實驗與提交守門](batched-experiments-and-submission-guards.md)與[並發能力落差分析](../../analysis/2026-12-30-concurrency-gap-analysis.md)的實碼審計結果。

本次涵蓋三組高確定性改進，全部為**敏感 B 級**（不新增工具、不放寬權限／網路／沙箱／預算／並發上限、`boundaryChange: no`）：

1. **模組 1（`probes` 正確性與可用性修復）**：修 `runProbes` 的截斷旗標遺失、容器缺指令誤判與 pid 檔洩漏、進程組回收、並行 `exitCode`/`signal` 競態、`admitJob` 提前扣額度，並於多 probe 時補上每個 probe 的有界短預覽與 `cursor` 說明。
2. **模組 2（壓縮狀態保真與重試修復）**：修重注 `writtenFiles` 取最舊 10 筆且尾端截斷會先丟最新檔、以自訂序列化取代 Pi `serializeConversation` 的前 2,000 字元機械截斷（保留 `toolCallId` 與頭尾）、`length` 重試實質調降軟目標，以及 `formatEvidenceLine` 極小空間防切代號與最小重注 `kind`/`customType` 修正。
3. **模組 3（低摩擦中點收斂配速）**：在既有 `turn_end` 提醒通道加入單次中點（牆鐘或步數過半且無有效 `next` 筆記）收斂與批次化提示（宿主程式與 `product/agents/solver.md` 依手冊 §2.2 分開派單）。

---

## Step 0：根源審查

命中完整審查條件（擬調整既有壓縮／重注與 `runProbes` 實作、既有測試鎖住 `writtenFiles` 前 10 筆行為、並納入最新結構化 run 觀測）。

### 六題核對

1. **現象（HEAD `96dc1deb` 皆存在）**：
   - **`runProbes` 截斷與完整性失真**：`job-tools.ts:319-324` `collect()` 達 1 MiB 設 `cap.truncated = true` 並丟棄後續輸出，但 `flush()`（`job-tools.ts:355-356`）未傳遞到 `job.stdout.truncated`；`finish()`（`job-tools.ts:638-639`）因 `runProbes` 不設 `job.child` 而恒判 `inputComplete = true`。單 probe 輸出 1.1 MiB 被截斷時，實測回報 `truncated: false, complete: true`。
   - **容器缺指令漏判、pid 檔洩漏與進程組未回收**：`runProbes`（`job-tools.ts:396-417`）只在 `timeout`/`cancel` 呼叫 `kill*Probe`，正常退出不檢查 `/tmp/ctf-jobs/${key}.missing`、不刪除 pid 檔、也不回收殘留子進程（對照單一 `argv` 路徑 `job-tools.ts:552,585-589`）。主機實測 `sh -c 'sleep 30 & echo hi'` 會卡滿 timeout，回報 `exitCode: 0` 但 `state: timed_out`。
   - **並行 `job.exitCode` 非確定性**：`job-tools.ts:386` 寫入時間上最後完成的 probe 退出碼。
   - **拒單白扣 job 預算**：`tools.ts:228-230` 在 `s.jobs.run()` 前呼叫 `s.budget.admitJob()`，當 `assertCapacity`（`SESSION_JOB_LIMIT=2`）或參數／容器失敗拋出 `JobRefused` 時，`maxToolJobs` 額度已被消耗。
   - **多 probe 輸出不可見**：`excerpts.stdout` 僅取合併串流前 2,048 bytes（`job-tools.ts:23,654-659`），`JobProbeResult` 無每 probe 短預覽，`tools.ts:216,262` 未說明 `stdoutOffset` 可作 `ctf_job_read.cursor`。最新 30 分鐘 probes 驗收 run 結構化計數：`job.probes` 115 次中多 probe 僅 7 次、`parallel: true` 為 0 次。
   - **重注 `writtenFiles` 丟棄最新檔案**：`ActionTracker.#writtenFiles`（`exploration.ts:357`）按首次寫入排序，`solve.ts:403` 與 `compaction.ts:260` 均用 `.slice(0, 10)` 且 `formatReinjectHostState` 以舊→新串行再 `headBytes(..., 512)` 截尾；寫入超過 10 檔或總長逾 512 bytes 時，最新檔案先消失且可能被切半截。
   - **摘要輸入前 2,000 字元盲區與 `length` 無效重試**：`compaction.ts:364` 沿用 Pi `serializeConversation`（`pi-coding-agent/dist/core/compaction/utils.js:83` 硬截每筆 toolResult 至前 2,000 字元且無 `toolCallId`）；`retryAfterLength`（`compaction.ts:360-372`）未降 `softTarget`；最小重注在 `agent.ts:344-345` 仍沿用 `kind: 'memory'`；`formatEvidenceLine`（`compaction.ts:145-150`）在極小 `room <= 3` 時可能超出 `maxBytes`。
   - **無中點收斂配速**：既有 30 分鐘 run 結構化數據顯示 `0 exploration plan`、`0 next note`、`budget.runningLow()` 僅於剩餘 ≤20% 才提醒一次。
   - **補充實證（壓縮前視窗組成）**：抽核兩次 2026-12-30 30 分鐘 run 峰值 `model.request`（只計字元比例，不讀正文）：`tool` 結果佔 **60.1%–62.6%**、`assistant` 非思考內容佔 **19.4%–21.8%**、歷史 `reasoning_content` replay 佔 **17.8%–18.0%**、`user` 僅佔 **0.1%–0.2%**。

2. **引入來源**：
   - `96dc1deb`（`probes` 並行實作）引入 `runProbes` 的截斷遺失、容器 `.missing`／reap 遺漏、`exitCode` 競態與缺每 probe 預覽。
   - `baf9af81`（初始 launcher）即把 `admitJob()` 放在 `s.jobs.run()` 前。
   - `ef3cd2fb`（壓縮品質調整）引入 `writtenFiles.slice(0, 10)`、`retryAfterLength` 未降目標、最小重注 `customType` 沿用。
   - `306b25e1`（方案 A）即沿用 Pi `serializeConversation`。

3. **當時理由與前提**：
   - `runProbes` 假設合併串流＋前 2 KiB excerpt 足夠預覽，且單純以 `close` 事件收尾即可。
   - `formatReinjectHostState` 假設寫檔數不多或前 10 筆足夠，且摘要可直接沿用 Pi 內建序列化。
   - `runningLow` 假設模型會主動寫 `next` 筆記與探索計畫並自行配速。

4. **前提現況**：
   - 已失效：實測單題寫檔常達 15+ 個；多 probe 輸出超過 2 KiB 即看不到後續 probe；模型幾乎不主動呼叫 `ctf_exploration_plan` 或 `next` 筆記；384k 視窗下摘要輸入空間充足，沒必要仍被 Pi 預設的 2,000 字元截斷擋在前面。
   - 仍成立：Pi 公開 SDK 邊界、單一 job 內最多 4 路並行不放大容器壓力、prefix prompt cache 穩定性（因此不在本次加入每輪滑動的 `context` hook 改寫歷史）、`fitReinjection` 最後才放棄題面回查標記的順序、`previousSummary` 全額保留並在放不下時由 `input_budget` 退回的契約。

5. **補丁史**：
   - 過去已改過重注預算計算（`acb9acd7`）並把 `variants` 改為唯一入口 `probes`（`96dc1deb`），方向正確，但前述實作細節未同步補齊。

6. **替代方案比較**：
   - **局部修正（選定）**：直接修正 `runProbes` 狀態機／預覽、`admitJob` 時機、`writtenFiles` 最新優先與整條路徑取捨、自訂摘要序列化與單次中點提醒。原防線完整保留，無新工具或新抽象層。
   - **大改寫（背景 verifier + 滑動觀察／reasoning 折疊）**：涉及非同步驗證契約、配額隔離與 prefix cache 失效風險（`cacheRead` 高達 39M），與本次已確認 Bug 正交，應另案設計。
   - **直接移除 `probes` 或 `hostState`**：會退回 247/260 單工具回合與壓縮後失憶，不可取。

**根源類別認定**：模組 1、2 為**實作錯誤**（`writtenFiles` 排序與多 probe 預覽為功能契約補強）；模組 3 為**前提過期**（模型不會自發配速或寫 `next`）。

---

## 變更類型與分級

- **變更類型**：功能契約變更（多 probe `JobProbeResult` 新增短預覽、`writtenFiles` 改為最新在前整條取捨、新增單次中點提醒）＋ 實作錯誤修正。
- **審計級別**：**敏感 B 級**（觸及 `job-tools.ts`、`tools.ts`、`budget.ts`、`solve.ts`、`agent.ts`；另 `product/agents/solver.md` 為 B 級 `productMethodAssets: yes`，依手冊 §2.2 與宿主程式分開派單）。
- **§2.1 九項事實**：宿主程式派單九項全 `no`；`product/agents/solver.md` 派單僅 `productMethodAssets: yes`，其餘八項全 `no`。不新增／放寬工具、網路、沙箱、權限或預算。
- **須前後獨立審計**（Claude Opus 5.6 High；前審差異確認 effort `medium`，實作後完整審計 effort `high`；依 §1.1 週額度規則調度）。

---

## 不可破壞的架構不變條件

1. **Pi 公開介面不變**：不 fork Pi、不改 `node_modules`、不自建求解迴圈。自訂摘要序列化僅處理 `session_before_compact` 公開傳入的 `messagesToSummarize`／`turnPrefixMessages`。
2. **宿主綁定與隔離不變**：`probes` 仍在同一 `JobBinding`、同一容器與 `workDir` 內執行；`PROBE_PARALLEL_LIMIT = 4`、`SESSION_JOB_LIMIT = 2`、`CHALLENGE_JOB_LIMIT = 8`、`maxToolJobs` 上限全數維持不變。
3. **可信證據不變**：任何單 probe 輸出被截斷或管線未達 EOF 時，job 串流不得標為 `complete: true`；`ctf_artifact_publish(source="job")` 的完整性判定必須如實反映。
4. **預算與計數準確**：只有實際通過全部前檢與容量檢查、準備啟動的 job 才計入 `budget.jobs`；`maxToolJobs` 已滿時不在前檢階段額外啟動新容器；已啟動的 job（含逾時、失敗、取消）仍必計入 1 次。
5. **不破壞既有契約與 prefix prompt cache**：不在正常工具回合之間改寫既有歷史訊息；維持 `previousSummary` 全額保留與 `input_budget` 退回契約；維持 `fitReinjection` 最後才放棄題面回查標記的順序；絕不切出半個證據代號或半截路徑。
6. **反洩露與通用性**：程式碼、提示與測試不含任何題名、旗標格式特例、端點或單題邏輯；`tests/tools/product-assets.test.ts` 守門。

---

## 模組 1：`runProbes` 正確性、每 probe 預覽與預算准入修復

### 1.1 `JobProbeResult` 與多 probe 短預覽（`apps/launcher/src/job-tools.ts`）

- 新增常數 `PROBE_EXCERPT_BYTES = 512`。
- `JobProbeResult` 新增可選短預覽欄位；**只在多 probe（`probes.length > 1`）且該串流非空（`bytes > 0`）時附上**（單一 probe 已由 job 層 `excerpts` 涵蓋，不重複輸出）：
  ```ts
  export interface ProbeExcerpt {
    encoding: 'utf8' | 'base64';
    data: string;
    /** true 表示該 probe 的此串流總長超過本段預覽（與 job 層 excerpts.*.previewOmitted 同口徑）。 */
    previewOmitted: boolean;
  }
  export interface JobProbeResult {
    name: string; exitCode: number | null; timedOut: boolean;
    stdoutBytes: number; stderrBytes: number; stdoutSha256: string; stderrSha256: string;
    stdoutOffset?: number; stderrOffset?: number;
    stdoutExcerpt?: ProbeExcerpt; stderrExcerpt?: ProbeExcerpt;
    failedToStart?: true;
  }
  ```
- 抽取共用純函式 `encodeBoundedExcerpt(prefix: Buffer, totalBytes: number, maxBytes: number): { encoding: 'utf8' | 'base64'; data: string; length: number }`：
  - 保留 `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(prefix, { stream: prefix.length < totalBytes })`，確保切在多位元組字元中間時不會把合法 UTF-8 誤判為 base64（保留既有 `multibyte preview boundary` 保障）。
  - `previewOmitted = encoded.length < cap.bytes || cap.truncated`。
- 上限計算：最多 16 個 probe × (stdout 512B + stderr 512B) ≈ 16 KiB，遠低於 `MAX_RESULT_BYTES`（256 KiB）；單一 probe job 仍不寫分隔標記，保持 `source="job"` 原始輸出潔淨。

### 1.2 `runProbes` 截斷、完整性、容器 `.missing`、reap 與確定性 `exitCode`/`signal`（`apps/launcher/src/job-tools.ts`）

- **進程生命週期對齊單一 `argv` 模式**：
  - 每個 probe 維護 `closed: Deferred`、`settling?: Promise<void>`、`exitedNaturally: boolean`、`stdoutComplete: boolean`、`stderrComplete: boolean`。
  - 在 `child.once('exit', (code, signal) => ...)` 當下立即固定 `run.exitCode = code`、`run.signal = signal` 與 `run.exitedNaturally = !run.timedOut && stateOf() === 'running'`（避免非同步回收空窗期被外部 deadline 誤標 `timedOut: true` 或漏判 `.missing`），隨即呼叫冪等 `settleProbe(run)`。
  - 逾時 timer 或外部 `requestStop` 觸發時，先標記 `run.timedOut = true`（或 `job.state = state`），再呼叫同一個冪等 `settleProbe(run)`。
  - `settleProbe(run)` 以 `try / catch / finally` 保護：若發生非預期錯誤則以 `run.done.reject(error)` 傳回（由 `launch()` 等待 `run.done.promise` 統一交給外層 `pool.catch` 處理，避免 `void settleProbe(run)` 產生未處理 rejection）；正常流程在結尾 `run.done.resolve()`，確保 `run.done` 必落定、不會懸掛：
    1. 清除 `run.timer`。
    2. **主機模式**：若 `child.pid !== undefined && groupAlive(child.pid)`，呼叫 `const incomplete = await this.killHostProbe(child)` 並合併 `if (incomplete) job.reapIncomplete = true`（若主程序與子進程已全部退出則跳過，零額外延遲）。
    3. **容器模式**：一律呼叫 `reapContainerProbe(child, container, run.key, checkMissing)`：
       - 若非自然退出或群組仍存活，依既有 `TERM → KILL` 終止群組並回報 `incomplete`（併入 `job.reapIncomplete`）。
       - 若 `checkMissing`（即 `run.exitedNaturally && run.exitCode === 127`），檢查 `[ -f /tmp/ctf-jobs/${key}.missing ]`；命中則回報 `missing: true`，由呼叫端設 `run.failedToStart = true; run.exitCode = null; run.signal = null`。
       - 一律執行 `rm -f /tmp/ctf-jobs/${key} /tmp/ctf-jobs/${key}.missing`，清理暫存 pid 檔。
    4. `await Promise.race([run.closed.promise, delay(500)])` 等待管線排乾；記錄 `run.stdoutComplete = run.failedToStart || (child.stdout?.readableEnded ?? true)`（`stderr` 同理）；若未達 EOF 則呼叫 `destroy()` 釋放父進程 fd。
    5. 呼叫 `complete(run, run.failedToStart)`（判定 `timedOut` 改用 `!run.exitedNaturally && (run.timedOut || stateOf() === 'timed_out')`），寫入摘要、`flush()` 並 `run.done.resolve()`。
  - 若 `child` 在 `pid === undefined` 時觸發 `error`（主機模式缺指令），直接標 `failedToStart = true`、`stdoutComplete = true`、`stderrComplete = true` 並完成。
- **截斷與 `inputComplete` 正確傳遞**：
  - `flush()` 寫入每個 probe 的捕獲內容後，若 `cap.out.truncated` 為 true，設 `job.stdout.truncated = true`（`stderr` 同理；不新增無消費者的 `cap.droppedBytes`）。
  - `job.probes` 增加 `streamsComplete: { stdout: boolean; stderr: boolean }`（初值 `true`，任一已啟動 probe 的 `stdoutComplete === false` 即改為 `false`）；`pool.catch` 異常路徑一律把兩個 `streamsComplete` 設為 `false`。
  - `finish(job)`（`job-tools.ts:638-639`）計算 `inputComplete`（probes job **只看 `streamsComplete`**，不套用 job 層 `failedToStart` 短路，避免「一 probe 缺指令＋另一 probe 未達 EOF」或 `pool.catch` 誤報完整）：
    ```ts
    job.stdout.inputComplete = job.probes
      ? job.probes.streamsComplete.stdout
      : (failedToStart || !job.child || job.child.stdout!.readableEnded);
    job.stderr.inputComplete = job.probes
      ? job.probes.streamsComplete.stderr
      : (failedToStart || !job.child || job.child.stderr!.readableEnded);
    ```
  - 確保：只要任一 probe 被截斷或未達 EOF，`terminalStreams` 與 `outputSnapshot` 必為 `truncated: true` 或 `complete: false`。
- **確定性 `job.exitCode` 與 `job.signal`**：
  - `complete()` 不再即時覆寫 `job.exitCode`/`job.signal`；每個已完成的 probe 另在內部陣列記錄其 `signal`。
  - 在 `pool` 全部完成、`flush()` 後，依 `results` 的**輸入順序**取最後一個已啟動且非 `failedToStart` 的 probe，把它的 `exitCode`（允許為 `null`，例如被訊號終止或逾時）與 `signal` **成對寫入** `job`（皆無則維持 `null`/`null`）。

### 1.3 預算 `admitJob` 延後至檢核通過後（`apps/launcher/src/job-tools.ts`、`apps/launcher/src/tools.ts`）

- `JobManager.run` 的 `operation` 參數擴充選用回呼：`beforeStart?: () => void`。
- 單一 `argv` 與 `runProbes` 兩條路徑均在**所有參數校驗、`workdir` 檢查、容器啟動、`signal.throwIfAborted()` 與 `assertCapacity(binding)` 全部通過之後**、`mkdirSync`/`openStream`/`spawn` **之前**同步呼叫 `operation?.beforeStart?.()`。
- 在 `tools.ts` `ctf_job_run` 入口處（呼叫 `s.jobs.run` 與 `container()` 之前），先做一次**不扣額度**的快檢：`if (s.budget.remaining().jobs <= 0) throw new BudgetExceeded('maxToolJobs')`，避免 `maxToolJobs` 已滿時讓新會話白啟動容器；實際扣額度 `s.budget.admitJob()` 與非 verification 的 `job.probes` trace 事件放在 `beforeStart` 內執行。
- **錯誤語義**：`checkProbes`/`checkArgv`/`workdir`/`tool container`/`session job limit`/`challenge job limit` 拒絕時，`budget.jobs` 不遞增且不寫 `job.probes`；`maxToolJobs` 用盡時拋出 `BudgetExceeded('maxToolJobs')`，不建目錄、不啟動任何程序或新容器，模型收到既有的 `denied: no job.run left`。
- **工具說明同步（`tools.ts:216,262`）**：
  - `ctf_job_run` description 補明多 probe 摘要含各 probe 的 `stdoutExcerpt`/`stderrExcerpt` 與 `stdoutOffset`/`stderrOffset`（在合併串流未超過 1 MiB 截斷上限時，可作為 `ctf_job_read` 的 `cursor` 定位讀取）。
  - `ctf_job_read` description 補明 `cursor` 可填上一次的 `nextCursor`，或於串流未截斷時填 probe 摘要的 `stdoutOffset`/`stderrOffset`。

---

## 模組 2：壓縮狀態保真、摘要輸入與重試修復

### 2.1 重注 `writtenFiles` 改為最新在前、整條路徑取捨（`apps/launcher/src/exploration.ts`、`apps/launcher/src/solve.ts`、`apps/launcher/src/compaction.ts`）

- `ActionTracker.ingest()`（`exploration.ts:357`）寫檔成功時先 `this.#writtenFiles.delete(path)` 再 `this.#writtenFiles.set(path, hash)`，維持 Map 尾端為最近寫入／覆寫的檔案（不影響 `writtenFingerprint()`，該方法本就排序後串接）。
- `solve.ts:403` 直接傳 `writtenFiles: [...tracker.writtenFiles().keys()]`（不在 `solve.ts` 重複裁 10 筆，統一由 `formatReinjectHostState` 負責）。
- `formatReinjectHostState`（`compaction.ts:260`）：
  - 取最近寫入的最多 10 筆並**最新在前**：`const recent = [...state.writtenFiles].reverse().slice(0, 10)`。
  - **整條路徑取捨（不切半截路徑）**：以 `const header = '已寫入的檔案：\n- '` 為起點，依最新→較舊逐條以 `'、'` 串接，僅當加入該完整路徑後總 UTF-8 bytes ≤ `512` 才納入；放不下就停止，不再對已串接行做 `headBytes(..., 512)` 截尾（若最新 1 筆本身已超過 512 bytes 上限，則略過該段不留半截路徑）。
- **既有測試更新（明確列明）**：`tests/tools/compaction.test.ts:356-357` 原斷言 `work/f9.txt` 在內、`work/f10.txt` 不在內，隨本次契約修正更新為斷言 `work/f14.txt`（最新）在內、`work/f4.txt`（最舊）不在內，並補測 10 條長路徑總長逾 512 bytes 時最新檔保留且無半截路徑。

### 2.2 自訂摘要對話序列化（`apps/launcher/src/compaction.ts`）

- 在 `compaction.ts` 新增純函式 `serializeForCtfSummary(messages: readonly AgentMessage[]): string`，取代 `buildCtfCompactionPrompt` 中對 Pi `serializeConversation` 的呼叫（仍呼叫 Pi 公開的 `convertToLlm` 處理自訂訊息轉換）。
- 規則：
  - `system`：**忽略**（系統提示已另由摘要 prompt 處理）。
  - `user`：`[User]: <text>`（保留 `clipCustom` 對過長 custom message 的 2,000 字元上限；圖片區塊沿用 Pi 略過行為）。
  - `assistant`：輸出文字區塊（`[Assistant]: ...`）與工具呼叫（`[Assistant tool calls]: name(argsJson)...`）；**不輸出 `thinking` 區塊**（與 Pi 一致，避免摘要輸入膨脹）。
  - `toolResult`：輸出 `[Tool result <toolName> id=<toolCallId>${isError ? ' [error]' : ''}]: <content>`（保留 `toolCallId` 供摘要準確引用；圖片區塊略過）。
  - **單筆工具結果上限與頭尾保留**：新增常數 `COMPACTION_POLICY.summaryToolResultMaxChars = 4_000`；超出時保留**前 40%（1,600 字元）＋ `\n[... N chars omitted ...]\n` ＋ 後 60%（2,400 字元）**（以 `headChars`／代理對邊界裁切），讓尾端報錯、狀態碼與關鍵行不再於進入摘要前遺失。
- 整體對話仍受 `clipMiddleTokens(conversation, room)`（前 20% + 後 80%）與 `inputBudget` 保護。`previousSummary` 維持既有全額保留與放不下即 `input_budget` 退回契約，不改動。

### 2.3 `length` 重試降軟目標、`formatEvidenceLine` 防切代號與最小重注口徑（`apps/launcher/src/compaction.ts`、`apps/launcher/src/agent.ts`）

1. **`length` 失敗重試只降軟目標**（`compaction.ts:359-372`）：
   - `baseSoftTarget = Math.max(1, Math.min(p.summarySoftTargetTokens, Math.floor(maxTokens * 0.6)))`。
   - `retryAfterLength === true` 時，`softTarget = Math.min(baseSoftTarget, Math.max(512, Math.floor(baseSoftTarget * 0.5)))`（保證恆 ≤ `baseSoftTarget`；384k/64k 下由 6,000 降至 3,000；4k `maxTokens` 下由 2,457 降至 1,228；極小 `maxTokens` 時不反向升高）。
   - **不縮減 `inputBudget`**（避免小視窗下 `build(true)` 變成 `undefined` 失去重試機會，也不犧牲輸入保真度）。
   - 保留既有重試提示字串（`前一次摘要因長度截斷，這次限 ${maxTokens} tokens 內`）並補充 `，請精簡敘述至約 ${softTarget} tokens`。
2. **`formatEvidenceLine` 極小空間防溢位且不切半截代號**（`compaction.ts:145-150`）：
   - 當 `Buffer.byteLength(line) > maxBytes` 時，先計算 `prefix = `${head}${evidenceSegment(evidence, Math.floor(maxBytes / 2))} ``、`room = maxBytes - Buffer.byteLength(prefix)`。
   - 若 `Buffer.byteLength(body) <= room`：直接回傳 `${prefix}${body}`（保留既有「正文放得下就不加 `…`」的分支）。
  - 否則若 `room > Buffer.byteLength('…')`：回傳 `${prefix}${headBytes(body, room - Buffer.byteLength('…'))}…`（原本正常路徑）。
   - 若 `room <= Buffer.byteLength('…')`（極小 `maxBytes`）：先試 `const prefixOnly = prefix.trimEnd()`；若 `Buffer.byteLength(prefixOnly) <= maxBytes` 則回傳 `prefixOnly`（保留完整省略標記、無半截代號）；否則退回只留 `headBytes(head, maxBytes)`（絕不把 `evidence` 的原始代號截出半截）。
3. **`compaction.headroom` 最小重注事件口徑修正**（`agent.ts:340-345`）：
   - headroom 不足改送 `minimalContent` 時，固定以 `kind: 'reminder'`、`customType: 'host-reminder'` 呼叫 `track`（保留 `{ headroom: 'minimal' }`）與 `pi.sendMessage`，不再沿用可能為 `'memory'` 的 `built.notice.kind`/`customType`。
   - `fitReinjection` 維持現行順序（最後才放棄題面回查標記），不動；`tracker.noteCompaction()` 維持於壓縮完成後呼叫。

---

## 模組 3：低摩擦中點收斂配速（方案 B 最小版）

### 設計（`apps/launcher/src/budget.ts`、`apps/launcher/src/solve.ts`、`product/agents/solver.md`）

- **`budget.ts`**：新增唯讀方法 `pastHalfway(): boolean`，條件為「已過牆鐘 ≥ `wallClockMs * 0.5` 或 `modelCalls >= maxSteps * 0.5`」（以毫秒比較牆鐘：`this.now() >= this.deadline - this.limits.wallClockMs * 0.5`；與 `runningLow()` 同一層級，不改上限或停止條件）。
- **`solve.ts`**：
  - 在 `solve()` 內新增布林狀態 `let halfwayReminded = false`。
  - 觸發條件（單一、無矛盾）：`!budgetReminded && !halfwayReminded && !budget.runningLow() && budget.pastHalfway() && state.notes.read({ kind: 'next' }).length === 0`。
    - 若已觸發 `runningLow()` 則只送原低預算提醒，不重複；若模型已主動寫過有效 `next` 筆記則不打擾。
  - 提醒文字（精簡 ≤ 360 bytes，使用 `budget.remaining()` 的剩餘秒數與呼叫數，不拼整條 `budgetLine`）：
    ```ts
    const left = budget.remaining();
    `進度已過半（剩餘時間 ${left.seconds} 秒、呼叫 ${left.modelCalls}）。若仍在多方向探索，請把互不依賴的實驗併入單次 ctf_job_run probes（可設 parallel:true），並用 ctf_note_write（kind:"next"）固定下一步，向候選收斂。`
    ```
  - `peekTurnEnd`／`commitTurnEnd` 類型與消耗契約：
    - `items` 類型加入 `'halfway'`；`preparedTurnEnd` 新增獨立旗標 `halfway: boolean`。
    - 單獨送出時：`customType: 'budget'`、`kind: 'reminder'`（不與 `runningLow` 的 `kind: 'budget'` 混淆；混合多項時沿用 `'host-reminder'`／`'reminder'`）。
    - `commitTurnEnd` 中 `if (prepared.halfway) halfwayReminded = true;`（獨立於 `budgetReminded`，headroom 不足時不消耗）。
  - 壓縮路徑不重複注入中點提醒（壓縮重注已有固定續做原則）。
- **`product/agents/solver.md`（獨立派單，B 級 `productMethodAssets: yes`）**：
  - 在現有 `ctf_job_run` 說明句微調（≤ 1 行增量），明確提示把互不依賴的多組探測／變體併入單次 `probes` 並設 `parallel: true`，多 probe 摘要已含各 probe 短預覽與 offset。

---

## 新增機制六問簡答（手冊 Step 1 要求）

| 項目 | 防哪類錯誤／缺口 | 現有機制能否承接？能否直接改原邏輯？ | 長期維護與退休責任 |
| --- | --- | --- | --- |
| 多 probe `JobProbeResult` 短預覽 | 多 probe 超 2 KiB 看不到後續輸出，迫使多輪 base64 讀檔 | 否（既有 `excerpts` 是全串流單段）；直接擴充原摘要物件並共用 UTF-8 編碼函式 | 低；無新工具、無新檔 |
| `JobManager.run` `beforeStart` | 拒單提前消耗 `maxToolJobs` | 否（原 `admitJob` 在前檢之前）；直接在既有 `operation` 參數加一個選用回呼 | 零；取代原本提前呼叫 |
| `serializeForCtfSummary` | Pi 預設截前 2,000 字元且無 `toolCallId` | 否（Pi 內部常數不可配）；直接在 `compaction.ts` 替換原 `serializeConversation` 呼叫 | 低；純函式約 40 行，無外部依賴 |
| `RunBudget.pastHalfway()` + `halfwayReminded` | 0 next／0 plan 導致廣度探索耗盡牆鐘 | 複用既有 `turn_end` 提醒通道與 `runningLow` 結構；不新增工具或 hook | 極低；1 個唯讀方法＋1 個布林旗標 |

---

## 精確改動清單

| 檔案 | 改動摘要 | 級別 |
| --- | --- | --- |
| `apps/launcher/src/job-tools.ts` | 多 probe `JobProbeResult` 新增 `stdoutExcerpt`/`stderrExcerpt`（`previewOmitted`）；抽取 `encodeBoundedExcerpt(prefix, totalBytes, maxBytes)`；`Deferred` 擴充 `reject`；`runProbes` 補 `settleProbe`（`try/catch/finally`、主機／容器 reap 並合併 `reapIncomplete`、自然退出固定旗標、`.missing` 判定、pid 檔清理、EOF 檢查）、`streamsComplete`（`pool.catch` 先對 `active` 逐一 `run.kill()` 並設兩旗標為 `false`）、`cap.truncated` 傳遞、確定性 `job.exitCode`/`job.signal` 成對寫入、`operation.beforeStart` | 敏感 B |
| `apps/launcher/src/tools.ts` | `ctf_job_run` 入口加唯讀 `remaining().jobs <= 0` 快檢；把 `admitJob()` 與 `job.probes` 移入 `beforeStart`；更新 `ctf_job_run` 與 `ctf_job_read` description 補多 probe 預覽與未截斷時 `cursor` 說明 | 敏感 B |
| `apps/launcher/src/budget.ts` | 新增唯讀 `pastHalfway(): boolean` | 敏感 B |
| `apps/launcher/src/exploration.ts` | `ActionTracker.ingest` 寫檔成功時 `delete` 後 `set` 維持 LRU 順序 | B |
| `apps/launcher/src/compaction.ts` | `formatReinjectHostState` `writtenFiles` 改最新在前最多 10 筆且整條路徑取捨（≤ 512 bytes，不切半截）；新增 `serializeForCtfSummary`（忽略 `system`／圖片、保留 `toolCallId` 與 4,000 字元前 40%／後 60%）；`retryAfterLength` 只降半 `softTarget`（`min(base, max(512, floor(base*0.5)))`）；`formatEvidenceLine` 極小空間防溢位且不切半截代號 | B |
| `apps/launcher/src/solve.ts` | `writtenFiles` 直接傳全清單交由 `formatReinjectHostState` 取最新；`peekTurnEnd`/`commitTurnEnd` 接線 `halfwayReminded` 單次收斂提醒（`customType: 'budget'`、`kind: 'reminder'`、`prepared.halfway`） | 敏感 B |
| `apps/launcher/src/agent.ts` | `compaction.headroom` 降級改送 `minimalContent` 時使用 `kind: 'reminder'`、`customType: 'host-reminder'` | 敏感 B |
| `product/agents/solver.md` | （**獨立派單**）補強 `probes`＋`parallel: true` 合併探測與多 probe 短預覽說明（≤ 1 行） | B（`productMethodAssets: yes`） |
| `docs/development/run-lifecycle.md` | 同步：多 probe `JobProbeResult` 短預覽、`job.probes` 僅准入後記錄、`writtenFiles` 最新在前整條取捨、摘要輸入 4,000 字元頭尾保留與 `toolCallId`、`length` 重試降半軟目標、中點收斂提醒 | C |
| `tests/tools/jobs.test.ts` | 追加：單 probe > 1 MiB 截斷回報 `truncated: true, complete: false`；一 probe 缺指令＋另一 probe 未達 EOF 時 `terminalStreams` 回報 `complete: false`；多 probe 短預覽（含 UTF-8 多位元組邊界、二進位與 `previewOmitted`，單 probe 不重複附）；容器缺指令 `.missing` 判 `failedToStart` 並清 pid 檔（以模擬 pid 檔狀態的合成 docker wrapper 測）；主機背景子進程正常退出即回收不卡 timeout；並行 `job.exitCode`/`signal` 依輸入順序成對確定（含末 probe 為 signal/timeout 時 `exitCode: null`）；`beforeStart` 在拒絕時不呼叫 | C（追加） |
| `tests/tools/compaction.test.ts` | 更新 `formatReinjectHostState` `writtenFiles` 2 行既有斷言改驗最新在前（`work/f14.txt` 在內、`work/f4.txt` 不在內）；追加：10 條長路徑逾 512 bytes 時最新檔保留且無半截路徑、`serializeForCtfSummary` 忽略 `system`／保留 `toolCallId` 與長工具結果尾端、`retryAfterLength` 軟目標降半且小 `maxTokens` 不升高、`formatEvidenceLine` 50 bytes 上限不切半截證據代號 | B（含 2 行既有斷言更新） |
| `tests/tools/exploration.test.ts` | 追加：覆寫既有寫檔路徑後該路徑移至 `writtenFiles()` 尾端 | C（追加） |
| `tests/tools/budget.test.ts` | 追加：`pastHalfway()` 時間與步數邊界 | C（追加） |
| `tests/agent/limits.test.ts` | 追加：同回合超 `SESSION_JOB_LIMIT` 或無效參數拒絕時 `state.usage.jobs` 不增加且無 `job.probes`；`maxToolJobs` 用盡時直接拒單；牆鐘或步數過半無 `next` 時送出一次中點提醒且不重複，已有 `next` 或達 `runningLow` 時不觸發 | C（追加） |
| `tests/agent/compaction.test.ts` | 追加：壓縮重注在 15 檔寫入下保留最新 10 檔；`compaction.headroom` 最小重注記為 `kind: 'reminder'`；長工具結果尾端標記與 `toolCallId` 進入摘要請求 | C（追加） |

---

## 無模型驗證計畫

**要辨識的失敗模式：**
1. 單 probe 輸出超 1 MiB 或背景子進程未關管線時，job 仍誤報 `complete: true`／`truncated: false` 或卡滿 60 秒 timeout。
2. 容器模式 probe 執行不存在指令時誤報 `exitCode: 127` 而非 `failedToStart: true`，或殘留 `/tmp/ctf-jobs/*`。
3. 並行 probes 結束順序不同導致 `job.exitCode`/`signal` 漂移、末 probe 被訊號終止卻回前一個 probe 的 `exitCode: 0`，或多 probe 超過 2 KiB 時看不到第 2 個以後的輸出。
4. `ctf_job_run` 因容量或參數被拒時，`budget.jobs` 仍被扣減。
5. 壓縮重注丟掉最新寫入的腳本或切出半截路徑、摘要看不到長工具結果尾端或 `toolCallId`、`length` 重試未降軟目標、`formatEvidenceLine` 切出半截證據代號、最小重注 `kind` 誤記為 `memory`。
6. 中點提醒在未過半／已有 `next`／已達 `runningLow` 時誤觸，或重複觸發，或 `kind` 混入低預算提醒。

**測試分層：**
- **L1（`tests/tools/jobs.test.ts`、`compaction.test.ts`、`exploration.test.ts`、`budget.test.ts`）**：覆蓋上列所有純函式、串流截斷、模擬 pid 檔狀態的合成 docker wrapper（`.missing` 判定與清理）、背景孤兒進程回收、`beforeStart` 拒絕不觸發、LRU 排序與 512B 長路徑取捨、頭尾序列化、`formatEvidenceLine` 完整代號保護與 `pastHalfway()` 邊界。
- **L2（`tests/agent/limits.test.ts`、`tests/agent/compaction.test.ts`）**：以離線假模型驗證 `SESSION_JOB_LIMIT` 拒單不扣 `state.usage.jobs`、15 寫檔重注保留最新 10 筆、長工具結果尾標與 `toolCallId` 出現在摘要請求 `userPrompt`、`compaction.headroom` 事件 `kind: 'reminder'`、以及中點提醒單次觸發與排除條件。
- **L3**：既有 `tests/tools/job-isolation.test.ts` 涵蓋真實容器隔離（本次未變更容器參數與掛載，無需額外 L3 容器測試）。
- **回歸與守門**：`npm run check`（typecheck、build、全套 `tests/agent` 與 `tests/tools`）＋ `tests/tools/product-assets.test.ts` 反洩露守門。

---

## Non-Goals（明確不納入本次改動）

1. **調整 `SESSION_JOB_LIMIT`／`CHALLENGE_JOB_LIMIT` 為 profile 可配置上限**：涉及並發容量邊界與容器 CPU／記憶體／pids 護欄（屬 A 級 `boundaryChange` 評估範圍），本次維持 `2`/`8` 不變，僅先修正拒單白扣額度。
2. **非阻塞背景 verifier 與角色配額隔離**：屬獨立架構變更（涉及 `ctf_verify_candidate` 非同步 handle、背景會話取消與 verifier 配額預留），另開設計文檔，避免與本次修復耦合。
3. **透過 `context` hook 滑動裁剪歷史 `reasoning_content` 或折疊舊工具輸出（方案 C）**：本次實證已確認 `tool` 結果佔 60–63%、`reasoning_content` 佔 18%，但每輪滑動改寫歷史會破壞 provider prefix prompt cache（`cacheRead` 達 39M）；應另案設計批次邊界折疊與 cache 成本對照，不在本次導入。
4. **改寫 `previousSummary` 退回契約或 `fitReinjection` 題面優先序**：既有契約與測試保護合理，維持不變。
5. **改寫 `ctf_exploration_plan` 契約或移除探索工具**：維持現狀，先以中點提醒補齊低摩擦配速。
6. **真實模型效果對照**：離線驗證只證明工程鏈路；真實 run 改善幅度需另取當次授權對照。

---

## 實作與審計順序

1. **Step 2 前置獨立審計與差異確認**：已完成（Claude Opus 5.6 High 審計，B1–B7 全數核銷，結論 `APPROVE`）。
2. **Step 3A 宿主程式與測試實作**：依定稿派 Claude Sonnet 5.6 Max（`boundaryChange` 等九項全 `no`）完成 `apps/launcher/src/*`、`docs/development/run-lifecycle.md` 與對應測試。
3. **Step 3B 產品提示實作**：獨立派單更新 `product/agents/solver.md`（`productMethodAssets: yes`）。
4. **Step 4 驗收與後置審計**：主控執行 `npm run check`、檢查 `git diff` 與反洩露，並送實作後獨立審計（Opus 5.6 High，effort `high`）通過後結案。

---

## 實作與驗收結果（2026-12-30）

- **前置獨立審計**：Claude Opus 5.6 High 雙向審計（B1–B7 全數核銷，結論 `APPROVE`）。
- **實作**：依 §2.2 分派 Claude Sonnet 5.6 Max 完成 Step 3A（7 個宿主程式檔、`docs/development/run-lifecycle.md` 與 6 個測試檔，新增 23 項離線測試）與 Step 3B（`product/agents/solver.md` 微調 1 行）。容器 probe 存活檢查同步改用 dash 相容的 `kill -s 0 -- -$(cat ...)`。
- **主控完整驗收**：`npm run check` 通過（typecheck、build、27 檔 524 項測試全過，含 `tests/tools/product-assets.test.ts` 反洩露守門）。
- **實作後獨立審計**：Claude Opus 5.6 High 完整雙向審計結論 **`APPROVE`**（零阻塞；含 16 個變異測試 15/16 抓出、48 個並行取消／deadline 壓力探測 fd 不變 23→23 且零未處理 rejection）。
- **真實效果驗收（2026-12-30，Fileury，`eval-fileury-20261230-hardening-30m`，`23614715`，30 分／5M、384k/64k）**：未解（deadline、0 提交／0 驗證），無 provider／engine 錯誤；158 calls、667,662 tokens（lowerBound，1 次不可得）、94 jobs、28 hops；1 次 custom 壓縮（326,985 tokens、45.1s、摘要 input 106,304／output 6,598、1 request、無退回）；摘要提示含 106 個保留 `toolCallId` 的工具結果標記與 33 個頭尾省略標記；重注 1,716 bytes 且保留最新寫入路徑；中點提醒送達 1 次（request 81）；94 個准入 job 與 `job.probes` 一致，2 次 schema 拒單未扣 job；多 probe 18 次、39 個 probe 中 38 個非空 probe 有短預覽（1 個空輸出依契約不附預覽）；`parallel: true` 仍為 0。未曝露：`parallel: true`、容量拒單、`length` 重試、headroom 最小重注、容器 `failedToStart`／逾時／reap 不完整。n=1 不宣稱解題收益。
- **後續追蹤（非阻塞）**：
  - 單一 `argv` 容器路徑 `killContainerGroup`（`job-tools.ts:654`）仍使用 `kill -0 --`（dash 下回傳 2），屬既有行為超出本次範圍，建議另案改為 `kill -s 0`。
  - 自然結束後收尾期間才遇到 deadline 不標逾時（`!run.exitedNaturally &&`）與 Skill 路由是否需掃描多 probe 短預覽，留作後續補強項。
