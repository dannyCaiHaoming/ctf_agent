# Agent 的並發工程｜工具、子代理與本倉現狀

> 本文保留 2026-12-30 的早期開發快照。文中的「現行」與「未提交工作樹」指當時採用同步等待的版本。後續版本已改為背景執行。

假設一個 Agent 要核對一份報告。它同時讀三個檔案、請兩個助手分頭分析，最後交給另一個模型驗證。這段時間，究竟有幾個模型在工作？主會話能不能繼續寫下一段？

只看工具名稱或角色數，兩題都答不出來。先畫出三件事，**誰啟動工作、誰在等結果、等到什麼事件才能繼續**。再去看請求時間，才能分清哪些工作真的重疊。

## 1. 誰啟動工作，誰在等結果？

你可能記得以前有個像 `run_jobs` 的入口，在背景發起 LLM 驗證。回查舊版發現，背景驗證確實存在。在核對的 OpenCode 與 Pi 版本裡，程序工具叫 `job.run` 或 `ctf_job_run`。**啟動驗證模型的是另一條派發路徑。**

在 OpenCode 提交 `a4a91726`，Coordinator 先以 `challenge.assign` 指定 verifier、任務及固定的候選版本，再透過原生 `task` 派發。當時的宿主會拒絕沒有 `background: true` 的新 verifier 派發。這讓父會話有機會做其他事或進入待命。驗證者自己執行的程序仍可同步等待。兩層等待互相獨立。

換到 Pi 後，讀 [tools.ts](../../apps/launcher/src/tools.ts) 的 `ctf_verify_candidate`，沿著 `await hooks.verify(...)` 追到 [solve.ts](../../apps/launcher/src/solve.ts) 的 `verify()`。它另開會話、讀固定版本、等候報告，沒有登記報告就回傳缺失原因。**獨立驗證描述的是資訊和判斷的隔離，背景驗證描述的是父會話何時可以繼續。**

| 機制 | 執行對象 | 誰啟動 | 誰等待 | 所屬版本 |
| --- | --- | --- | --- | --- |
| `job.run`／`ctf_job_run` | 本機或容器子行程（非 LLM） | 該會話模型呼叫 | 預設同步等結束；開 `allowAsyncJobs` 且傳 `wait_ms` 可先回句柄由模型輪詢（`branch`／`verifier` 停用） | 歷史與現行 |
| 背景 `verifier` | 固定版本的獨立驗證會話 | Coordinator 宣告版本後派發原生 `task` | 父會話可先繼續，依賴判定的工作仍須等結果 | OpenCode `a4a91726` |
| `static-analyst`、`recovery-critic` | 唯讀分析、復核 | 舊版角色派發 | V14 允許分析者與同題 Solver 重疊。Critic 可選讀已結算的輸出，讀取權限本身無法證明兩者重疊 | OpenCode V14 |
| `ctf_verify_candidate`（`verifier`） | 獨立 Pi LLM 會話 | `solver` 呼叫工具 | **`solver` 同步阻塞等待** verifier 完成並交回宿主核對結果 | `063714d2` 與目前工作樹 |
| `ctf_solver_branch_run`（`branch`） | 1–5 個並行 Pi LLM 子會話 | lead `solver` 呼叫工具 | **lead 同步阻塞等待**整批結束與回收 | 僅未提交工作樹（預設關閉） |

## 2. 三個時間切面：歷史 OpenCode、已提交 `063714d2` 與未提交工作樹

看本倉並發能力時，要把三個版本切開，避免拿舊規格誤判現行實碼，或把未提交改動當成已發布行為：

| 面向 | 歷史 OpenCode（見 `baf9af81` 規格） | Pi 基準 `063714d2` | 2026-12-30 開發快照（未提交） |
| --- | --- | --- | --- |
| 角色與多代理 | `coordinator`、`domain-solver`、`recovery-critic`、`static-analyst`、`verifier`；支援背景派發與喚醒 | 批次多題 `Promise.all`；單題單一線性 `solver`，驗證時同步開 `verifier` | 新增 `branch` 角色與 `ctf_solver_branch_run`；`budget.solverMaxBranches` 範圍 `0..5`，**預設 `0` 關閉** |
| `ctf_job_run` probes | V14 為單指令 `job.run` 與可選 `wait_ms` 非同步句柄 | 接受 1–16 筆 `probes`，附可選 `parallel: boolean`（預設 `false`） | **移除 `parallel` 開關**（傳入即拒）；多於 1 筆時宿主一律最多 4 路並行，並記實測 `maxConcurrent` |
| 模型並發閘門 | 經控制面准入，無 Pi 層排隊器 | `ModelGateway` 無全域模型請求並發上限 | 新增 FIFO `RequestSemaphore`（`maxConcurrentModelRequests`，啟用分支且未設定時預設 `4`） |

> **怎麼讀開發中的設計稿？** 這份快照的 `profile.ts` 與 `solve.ts` 只接了 lead 主動呼叫。設計稿另列 `solverBranchAutoStart`，並記錄一次短時觀察中 lead 沒有呼叫分支工具。那次沒有暴露到分支執行路徑，不能用來評斷分支效益。日後核對新版時，分別查設定是否解析、啟動點是否接線、實際有沒有派發。

## 3. 四層並發結構，與混合 `sequential` 的整批屏障

以一個**離線文件分析**情境為例：要檢視一份本地專案目錄，同時核對依賴清單、設定檔與目錄結構。Agent 系統裡有四層可以並發：

1. **任務層**：同時執行多個獨立任務（批次入口 `batch.ts` 按固定波次並行各題的獨立 run；這份快照當時是 `launch.ts` 以 `Promise.all` 直接並行各題 `solve()`）。
2. **子代理／分支層**：lead 拆出多個獨立上下文的 branch 分頭讀檔，再各自交回結構化摘要（`solve.ts` `runBranches()`）。
3. **工具批次層**：單一模型回覆一次送出多個 tool calls（如 3 個 `ctf_workspace_read`），由框架並行執行。
4. **工具內部層**：單次工具呼叫內多路執行（如 `ctf_job_run` 帶 3 個唯讀 `probes` 並行檢查，上限 `PROBE_PARALLEL_LIMIT = 4`；或 `ctf_http_batch`）。

假設三個分支各送一個模型請求，宿主只有兩個請求名額，A、B、C 依序入隊。下圖為教學示意，略去其他工具時間。

```text
時間 →    0       2       4       6 秒
lead      ├──────── 等待整批 ────────┤ 合併
分支 A    [ 請求  ][回收]
分支 B    [     請求      ][回收]
分支 C    [ 排隊  ][    請求    ][回收]
```

A 的請求結束就能釋出名額，C 不必等 A 的整個會話結束。各分支在自己的 `runBranch()` 裡關閉會話並嘗試回收資源，外層 `Promise.allSettled` 等各自交回結果。這裡同時存在三個分支，最多兩個模型請求在途，lead 則在等。**三個數字可以同時成立。**

### 容易忽略的行為：混合 `sequential` 會把整批降回序列

本倉 [agent.ts](../../apps/launcher/src/agent.ts) 會把工具標記轉成 Pi 的 `executionMode`。核對本倉鎖定的 Pi Agent Core 1.11.0，`executeToolCalls()` 在整批中找到任一 `sequential` 工具，就依序執行整批。驗證、提交請求、開分支與登記報告都帶這個標記。假設同一則回覆有兩次讀檔和一次驗證，兩次讀檔也會排隊。序列工具內部仍可同時啟動多個分支。

就算整批都是 `parallel`，`executeToolCallsParallel()` 也是先依序完成參數檢查，再以 `Promise.all` 並行執行，最後按原順序寫回全部 `toolResult` 才進下一輪模型請求——這是**整批屏障**，耗時取決於最慢的那個工具。

另外，`shouldTerminateToolBatch()` 只有在**整批每個工具都回傳 `terminate: true`** 時才提早停迴圈。因此分支在 `ctf_branch_report` 登記後，宿主不能只靠 `finish: true`，還會在 `tools.ts` 立刻呼叫 `branch.budget.close()`，阻止後續模型請求與受該預算管控的新工作（`branch_closed`）。

## 4. 排隊、取消、預算、合併與部分失敗

### 排隊會吃掉哪一段時間？

[model-stream.ts](../../apps/launcher/src/model-stream.ts) 的 `RequestSemaphore` 依到達順序放行。取得名額後才做模型准入並開始請求計時，等待另記 `queueWaitMs`。排隊 8 秒、請求 2 秒，使用者已經等了約 10 秒。只看 `latencyMs` 會漏掉前 8 秒。整批截止時間在排隊中仍然前進。

### 還能同時做幾件？整場還能做幾件？

前者看在途上限，後者看累計預算。例如一個 job 可以包含多個 probe。job 名額、內部程序數、模型請求名額是三種單位，不能相加。

[budget.ts](../../apps/launcher/src/budget.ts) 的 `reserveBranchBatch()` 在同一段同步程式中算出並登記分支配額，讓下一批看得到前一批尚未使用的保留量。模型步數還要留給活躍的 lead 收尾。分支批次有自己的截止時間，為 lead 整理和驗證留出時間。子預算用盡可以只結束該分支，共用預算和整場取消仍約束所有分支。

模型准入還會先預留**輸出**上限，結算時才按回報的輸入與輸出記帳。這個預留無法預知所有輸入成本。缺用量時記 `unavailable` 並增加 `usageUnavailable`，已知總量只能視為下界。

### 中止、失敗和回收是三件事

父工具取消或整批逾時會通知子分支，等候名額的請求可退隊。單一分支未回報時，可保留有限的最後文字，不能把它當成正式報告。每個分支關閉會話後最多等 5 秒檢查清理結果。若回收仍在進行，會記 `branch.cleanup_error`，不能從「結果已返回」推論「資源已釋放」。

這裡選擇保留兄弟分支的結果。對照 [Python TaskGroup](https://docs.python.org/3/library/asyncio-task.html#task-groups)，其中一個子任務拋出一般未處理例外時，群組會取消其餘任務並等待收尾。選擇前可以問，少一份報告，其他報告還能否單獨成立？

### 合併時，什麼能信？

分支有各自的上下文、工作目錄與 CookieJar，沒有巢狀派發、驗證或提交工具。宿主檢查回報裡的引用是否已在本題發布，未核實者分列 `unverifiedRefs`。引用存在只能證明那份資料存在。兩個分支對同一份文件得出相反結論時，lead 仍要回查原文。回報過大時，宿主逐項縮短內容，保留每個分支的結果結構。

## 5. 業界架構對照，與本倉還缺什麼

下面四份資料分別回答控制權、分工、重試和狀態保存的問題。

- **[OpenAI Agents SDK（Tools）](https://openai.github.io/openai-agents-python/tools/)**：以 **agents as tools** 把子代理封裝成工具，**主代理保留主控權**——本倉的分支回報給 lead，由 lead 整合並提出完成請求，最終狀態仍由宿主判定。
- **[Anthropic（Multi-Agent Research System）](https://www.anthropic.com/research/multi-agent-research-system)**：主張**工具與子代理兩層並行**，子代理在**獨立視窗**探索後**壓縮回報**——對應本倉多 `probes` 並行加上獨立視窗的 `branch` 有界摘要。
- **[LangGraph（Graph API）](https://docs.langchain.com/oss/python/langgraph/graph-api)**：同一 **super-step** 內節點並行並於步末匯合，並強調**節點恢復重跑時，外部副作用必須冪等**——本倉也需要區分「尚未收到結果」和「操作沒有執行」。外部結果未知時先核對紀錄，不能直接重送。這是設計對照，並不表示 Pi 有相同的檢查點機制。
- **[EnIGMA 研究](https://arxiv.org/abs/2409.16165)** 探討讓 Agent 使用互動式工具。它提醒我們分開看「前一次操作的狀態能否沿用」與「兩次操作能否重疊」。一個保留狀態的互動工作階段也可以一次只處理一件事。

對照[並發能力落差分析](../superpowers/analysis/2026-12-30-concurrency-gap-analysis.md)與當前實碼，以下是尚未具備或未充分驗證的能力。每一項都會帶來額外的狀態管理成本，是否值得加入取決於實際等待的位置。

- **非阻塞背景驗證**：`ctf_verify_candidate` 仍同步阻塞 lead，也尚未支援多候選並行驗證。
- **非同步 job 完成推播與可調上限**：`allowAsyncJobs` 仍靠 `ctf_job_read` 輪詢，無宿主喚醒；`SESSION_JOB_LIMIT = 2`、`CHALLENGE_JOB_LIMIT = 8` 仍是常數。
- **持久互動環境**：每次 job 新起程序或 `docker exec`，無持久 shell／REPL。
- **角色獨立配額**：`solver` 與 `verifier` 仍共用 `RunBudget`／`JobManager`（目前只保留驗證牆鐘時間，無 verifier 專屬 job／token 配額）。
- **採納與效益仍缺證據**：`tests/agent/branches.test.ts` 以腳本假模型檢查宿主編排、預算、取消與紀錄鏈路，但未提交的分支能力預設關閉，真實模型行為與效益仍待另行授權對照。

## 6. 怎麼確認「真的有並發」？量測區間與動手練習

開了 4 個 worker 或同回合送出 3 次呼叫，不等於實際並發度是 3 或 4。必須取出每個單位的**實際存活區間 `[start, end)`** 算重疊峰值。

`job-tools.ts` 的 `peakOverlap()` 用**半開區間 `[start, end)`**，同一時間點**先算結束（`-1`）再算開始（`+1`）**，避免首尾相接被誤算成並發：

- **多 probe**：看 `job.probes.settled` 的 `maxConcurrent`，只統計取得 `pid` 且非 `failedToStart` 的 `[spawnedAt, exitedAt)`，排除啟動失敗與回收期；兩個缺指令的 probe 峰值為 `0`。
- **分支與模型閘門**：看 `branch.batch` 的 `maxConcurrent`（開啟成功後至關閉的會話窗口，含排隊，不含其後的回收），並交叉看 `tool.start`→`tool.end` 與 `model.request`→`model.response`；有啟用 `RequestSemaphore` 時，網路在途峰值不超過上限，等候落在 `queueWaitMs`。

### 從紀錄區分沒派發、在排隊和沒帶來收益

| 觀察 | 還要核對什麼 |
| --- | --- |
| 沒有 `branch.batch` | 先看工具是否可見、有沒有呼叫、是否被時間或預算拒絕。批次在結算時才寫事件，在途中斷也可能沒有紀錄。 |
| 分支窗口有重疊，模型請求沒有 | 核對 `queueWaitMs` 及工具時間。分支可能在等名額，也可能正在處理本地工作。 |
| 請求重疊，整體卻更慢 | 檢查最慢分支、重複工作、合併與回收成本。把分支結果拿掉，主會話的最後判斷還會一樣嗎？ |

比較區間時用會話與請求識別碼配對，不能用相鄰兩行代替。缺少結束事件就標為不完整，別當作零耗時，也別把所有分支的等待時間直接加成整場牆鐘。

**重疊能省多少時間？** 假設兩份獨立文件各要 4 秒與 6 秒，串行共 10 秒。若同時開始，還要 2 秒合併，整體是 8 秒。若第二份必須等第一份給出檔名，就無法提早開始。比較時固定輸入與品質判據，另記牆鐘、總用量、排隊和取消後的剩餘工作。峰值提高可能只代表排隊的會話變多。

### 練習一　算峰值並發度與整批屏障

1. 一次 4-probe 的 `ctf_job_run` 記下四筆區間（ms）：`p1 = [0, 100)`、`p2 = [100, 200)`、`p3 = [50, 150)`、`p4` 缺指令未建 `pid`（`failedToStart: true`）。`started` 與 `maxConcurrent` 各是多少？
2. lead 同回合送出 2 個 `ctf_workspace_read` 與 1 個 `ctf_verify_candidate`，這 3 個工具會並行還是序列？

<details>
<summary>核對答案</summary>

1. `p4` 啟動失敗不計入，`started = 3`。在 `t = 100` 先算 `p1` 結束（`-1`）再算 `p2` 開始（`+1`），峰值為 `2`（`[50, 100)` 為 `p1, p3`；`[100, 150)` 為 `p2, p3`）。
2. **全部序列**。因 `ctf_verify_candidate` 是 `sequential: true`，Pi 的 `executeToolCalls()` 會把整批交給 `executeToolCallsSequential()` 逐一執行。

</details>

### 練習二　保留帳本與部分失敗隔離

某次 run 有 2 題並行（2 個活躍 lead），`maxSteps = 20`，兩題 lead 各已呼叫 1 次模型（`modelCalls = 2`）。第一題先呼叫 `ctf_solver_branch_run` 開 2 個分支（未指定上限），在第一批未結束前，第二題也開 2 個分支：

1. 依 `RunBudget.reserveBranchBatch()`（假設其他配額充足，兩次分配間沒有新消耗。每活躍 lead 保留 `min(4, max(1, floor(maxSteps * 0.1)))` 步，每批最多取可用量一半均分），兩批每個分支各分幾步？
2. 第一批其中一個分支用完子上限後又想送模型請求，會怎樣？兄弟分支與整場 run 會停嗎？

<details>
<summary>核對答案</summary>

1. 每 lead 保留 `2` 步、共保留 `4` 步。第一批可用 `20 - 2 - 0 - 4 = 14`，取半 `7` 分給 2 分支得 `3` 步／分支（保留 `6` 步）；第二批可用 `20 - 2 - 6 - 4 = 8`，取半 `4` 分給 2 分支得 `2` 步／分支，兩位 lead 仍保有收尾步數（對應 `tests/agent/branches.test.ts`）。
2. `BranchBudget` 拋 `BranchBudgetExceeded('maxSteps')`（不繼承 `BudgetExceeded`），請求不送往供應商，該分支以 `status: 'budget_exceeded'` 收尾並留最後文字與已發布產物；**兄弟分支、lead 與整場 run 皆不中止**。

</details>

## 參考與本倉來源

- 實碼：[launch.ts](../../apps/launcher/src/launch.ts) · [solve.ts](../../apps/launcher/src/solve.ts) · [agent.ts](../../apps/launcher/src/agent.ts) · [tools.ts](../../apps/launcher/src/tools.ts) · [job-tools.ts](../../apps/launcher/src/job-tools.ts) · [budget.ts](../../apps/launcher/src/budget.ts) · [model-stream.ts](../../apps/launcher/src/model-stream.ts) · [profile.ts](../../apps/launcher/src/profile.ts)
- 測試與文件：`tests/agent/branches.test.ts`（快照） · [並發能力落差分析](../superpowers/analysis/2026-12-30-concurrency-gap-analysis.md) · 當時的設計稿 `docs/superpowers/designs/launcher/solver-branch-concurrency-and-always-parallel-probes.md`
- 舊版可從 [Git 歷史索引](../archive.md) 追溯。`a4a91726` 的 `control-service.ts` 第 3963 行是背景驗證准入檢查，`baf9af81` 保留舊規格。可在倉庫根目錄唯讀查閱。

```sh
git show a4a91726:apps/launcher/src/control-service.ts | sed -n '3959,3968p'
git show a4a91726:tests/contract/d-verifier-handoff.test.ts | sed -n '60,78p'
git show baf9af81:docs/superpowers/specs/2026-12-17-design-v14-concurrency-foundation-and-intra-agent-parallelism.md
git show baf9af81:docs/superpowers/analysis/2026-12-17-oss-ctf-agent-concurrency-and-ah-reassessment.md
```

- Pi 核心迴圈：`node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js`
- 公開參考：[OpenAI Agents SDK — Tools](https://openai.github.io/openai-agents-python/tools/) · [Anthropic — Multi-Agent Research System](https://www.anthropic.com/research/multi-agent-research-system) · [LangGraph — Graph API](https://docs.langchain.com/oss/python/langgraph/graph-api)

[上下文壓縮](context-compaction.md) · [Agent 記憶](agent-memory.md) · [Compact-Bench](compact-bench.md) · [學習首頁](README.md)
