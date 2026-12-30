# 2026-12-30 做題 Agent 並發能力落差分析

**狀態：** 現行（2026-12-30）。本檔只記錄目前宿主／Pi 的並發能力、與開源做題 agent 常見做法的落差和通用方向；不記錄 flag、payload、利用鏈、端點或可直接重放的樣本。

## 0. 範圍與資料邊界

- **目前版本：** `d483ce34` 之後的 A＋D 改動（`job-tools.ts` variants、`tools.ts` 平行呼叫指引與提交守門、`budget.ts` 驗證時間保護）。
- **依據：** [2026-12-30 Fileury 壓縮品質驗收 Run 分析](2026-12-30-fileury-compaction-quality-run-analysis.md) 的結構化數據（260 模型回合、196 jobs、247/260 回合只有 1 個 tool call；工具執行約 7 分、模型延遲約 23 分）與現行實碼；未讀 `solution/`、`tests/`、oracle、原始 transcript 或工具原始輸出。
- **限制：** 開源對照只列方法與架構層級；各專案版本差異大，不把特定版本行為當成通用保證。真實效果需另取授權以相同設定做對照。

## 1. 目前的並發能力

| 層級 | 現況 | 位置／界線 |
| --- | --- | --- |
| 批次多題 | 同一 run 內各題以 `Promise.all` 並行 | `launch.ts`；每題各自 `solve()` |
| 單題求解 | 一個 solver 會話、一條線性 history；模型回合依序 | `solve.ts`／`agent.ts` |
| 工具呼叫 | Pi 對非 sequential 工具以 `executionMode: 'parallel'` 並行同一回覆的多個呼叫 | `agent.ts`；`ctf_job_run`、`ctf_http_*`、`ctf_workspace_*` 等 |
| Job 並發上限 | 每會話最多 2 個在途 job、每題最多 8 個；`maxToolJobs` 另計總量 | `job-tools.ts`：`SESSION_JOB_LIMIT=2`、`CHALLENGE_JOB_LIMIT=8`、`RunBudget.admitJob()` |
| 批次 probes | solver `ctf_job_run` 唯一入口 `probes`（1–16 筆具名 argv）；預設序列，`parallel: true` 時 host 最多 4 路並行、每 probe 獨立捕獲與 timeout | `job-tools.ts` `runProbes`、`tools.ts` probes schema |
| 非同步 job | 需 profile `allowAsyncJobs` 且模型傳 `wait_ms`；回 running handle，之後由模型 `ctf_job_read` 輪詢 | `tools.ts`、`job-tools.ts`；完成時沒有 host push／喚醒 |
| 驗證／提交 | `ctf_verify_candidate`、`ctf_completion_request` 為 `sequential: true`；驗證同步阻塞到 verifier 會話結束 | `tools.ts`、`solve.ts` `verify()`；一次驗證開一個 `${challenge}-verifier-${n}` 會話 |
| 共享資源 | solver 與 verifier 共用 `RunBudget`、`JobManager`；job 額度會被 solver 先用完 | `budget.ts`、`job-tools.ts`；先前 Fileury 舊 run 曾出現 verifier 無 job 可重現 |
| 子代理／分支 | 無；所有假設共用同一 context，序列在單一模型回合流 | `solve.ts` 只建一個 solver `Agent` |
| Callback | 通道可背景收事件，但模型要手動 `ctf_callback_poll` | `callback-tools.ts` |
| 觀察／記憶 | notes、exploration ledger、壓縮都在單一會話內 | `compaction.ts`、`exploration.ts` |

## 2. 與開源做題 agent 的落差

| 缺口 | 開源常見做法 | 我們的現況 | 價值與先決條件 |
| --- | --- | --- | --- |
| **非阻塞背景驗證** | Claude Code 背景 bash／subagent、OpenHands 背景 session；部分 harness 讓 critic／verifier 與探索並行 | `ctf_verify_candidate` 阻塞到 verifier 結束；驗證 30–40 秒期間 solver 空等 | 高價值；需先處理 `RunBudget`／`JobManager` 的驗證配額保留、背景會話 deadline／cancel、trace handoff 一對一與結果歸屬 |
| **子代理／分支探索** | Claude Code subagents（隔離 context、並行調查）、Cline／Roo Code subtask／boomerang 編排、PentestGPT／D-CIPHER 的 planner／executor／task tree；多 agent 框架（AutoGen 等） | 單一 solver 會話、線性 history，沒有子會話 | 高價值但工程與授權成本最大；需 host 在 Pi 公開 SDK 上開子會話、獨立 token 子預算、notes／evidence ref 合併、取消樹；子代理不能直接提交、不能共享可寫 workspace |
| **可調 job 並發上限＋完成喚醒** | 背景終端、完成通知、可設定並發數 | 2／8 是常數；async job 要模型自行輪詢，完成無通知 | 低成本；先讓上限可從 profile 設定（含容器資源護欄），並在 async job 完成時送一則精簡 host 通知；不等於放寬 `maxToolJobs` 或預算 |
| **同 job 內並行 probes** | CodeAct／持久環境可一次執行內跑多個探針 | ✅ 已有 host `parallel`（最多 4 路），每 probe 獨立捕獲與 timeout，依輸入順序輸出；單 probe 無分隔標記 | 後續可依容器資源調整並行上限或加入可設定的 probe 並發數 |
| **並發驗證多個候選／多 verifier** | 一般開源 agent 也少見，多靠背景任務＋通知 | 一次一個 verifier 會話，且阻塞 | 可讓多個 version 同時驗證；但提交鎖、共享 job 額度、驗證結果目錄與 handoff 配對要先設計 |
| **持久互動環境** | SWE-agent／EnIGMA 的持久 shell／debugger／Python、OpenHands 的 bash／IPython session | 每個 job 新開程序；本次 196 jobs 平均 1.9 秒，啟動／收尾成本累積約 6 分鐘 | 可減少 job 開銷與「一次一程序」限制；需設計隔離、cwd／env、清理與容器生命週期 |
| **並行 rollout／tree search** | 研究型 agent 的多嘗試／樹搜尋；生產型 CTF agent 多仍單軌 | 單題單次求解，沒有多分支 rollout | 成本高、需裁判與預算協調，不建議第一優先 |
| **角色資源隔離** | verifier／critic 資源與 solver 分開，避免 solver 用盡額度 | 共用 `RunBudget`／`JobManager` | 背景驗證與子代理的前提；先保留驗證用 job／token 配額 |

## 3. 建議順序

1. **背景驗證＋完成通知（最高價值、改動中等）**：`ctf_verify_candidate` 可回 background handle，verifier 在獨立 session 執行，完成時由 host 以 turn_end／steer 通知；提交前仍需等驗證結果；先補驗證用 job／token 配額與 deadline／cancel 清理。
2. **可設定的 job 並發上限＋背景 job 完成喚醒（低成本）**：把 `SESSION_JOB_LIMIT`／`CHALLENGE_JOB_LIMIT` 變成 profile 限制（有 schema 驗證與容器 CPU／記憶體／pids 護欄），async job 完成時送一則 host 通知，取代反覆輪詢。
3. **子代理／分支探索（高價值但最大工程與授權成本）**：沿用 Pi 公開 SDK 開子會話，每個子會話有獨立 context、工具範圍與 token 子預算，只回傳結構化結論／evidence ref；主會話合併與決策；需另案設計與授權。
4. **持久工具環境**（可與上列並行規劃）：減少每個 job 的啟動開銷，先處理 process group、逾時清理、容器內 pid 與 stdout 擷取隔離。

## 4. 不可破壞的邊界

- 只用 Pi 公開 SDK／extension 接口開會話與工具，不自建求解迴圈、不 fork。
- 身分、路徑、hash、預算、狀態與成功判定由 host 計算或綁定；子會話不能繞過授權範圍或直接提交。
- solver／verifier 的共享預算與 job 額度不得因並發而少算；結果未知不重送。
- 不把單題解法、旗標、端點或題名寫入通用分析、程式或 `product/`。
- 真實並發效果需另取授權以相同設定做對照；fixture／stub 只證明工程鏈路。
