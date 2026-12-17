# 並發地基、狀態契約與受控 Agent 內並發設計 V14

**狀態（2026-12-17）：** V14-1A～1C、V14-2A～2C 與 V14.1 增補已實作；已通過無模型確定性測試，真實模型行為收益尚未實測。新能力全部預設關閉。

## 1. 背景與範圍

本設計承接 [V13 評估診斷與契約校正](2026-12-16-design-v13-eval-diagnostics-and-contracts.md)：先讓並發可以量測、讓既有狀態規則在並發下結果一致，再開放少量受控的 Agent 內並發。

- 第一部分（V14-1A～1C）修正量測、狀態契約與提示詞，不增加能力。
- 第二部分（V14-2A～2C）增加三項能力：可先返回的 job 句柄、唯讀並行角色 `static-analyst`、Recovery Critic 讀取已結算輸出與停止後的產出清點。每項都有獨立開關。
- 身份、路徑、引用、預算、驗證與 `solved` 仍由宿主決定；模型呼叫與多 Agent 只走 OpenCode 公開介面。

Non-Goals：同題多個 `domain-solver` 並行、跨題並行、擴充 HTTP 或輪詢原語、更換模型或 provider、單題解法、調高任何 lint 或位元組上限。

## 2. 配置

六個 `budget.*` 欄位都可省略，省略即維持 V13 行為；現有範例檔不加入這些鍵。

| 欄位 | 預設 | 範圍與依賴 | 作用 |
| --- | --- | --- | --- |
| `minDispatchRemainingMs` | 省略 | `1000..600000`，且小於有效期限 | 剩餘時間少於此值時拒絕 `domain-solver`、`recovery-critic`、`static-analyst` 的新派發與續接；剛好等於時允許 |
| `allowAsyncJobs` | `false` | 布林 | 允許 `job.run` 以 `wait_ms` 先返回執行中的句柄；Verifier 一律不可用 |
| `allowParallelStaticAnalysis` | `false` | 布林 | 啟用 `static-analyst` |
| `staticAnalystMaxModelCalls` | 省略（啟用時 `12`） | `1..30`，要求 `allowParallelStaticAnalysis: true` | 每次 execution 的模型呼叫上限 |
| `allowCriticSettledOutputRead` | `false` | 布林 | 允許 Recovery Critic 讀取已確認結算但未發布的 HTTP 與 job 輸出 |
| `allowIsolationSalvageSummary` | `false` | 布林 | 宿主停止子會話時交回結構化產出清點 |

JSON Schema、CLI、launcher 與宿主各自驗證；有效期限在建立任何 RPC、目錄或容器之前檢查。

## 3. 第一部分：量測與狀態契約

### V14-1A 離線並發診斷

`post-fix-verify.py check --diagnostics` 的診斷版本為 2，新增 `concurrency` 分區；不加 `--diagnostics` 時輸出不變。

- 模型區間只採成功配對的 `[call, settled)`；相接與零長區間不算重疊。輸出區間總和、聯集、最大同時在途數與平均在途數。
- 工具重疊只採 `progress.jsonl` 的 `durationMs`，按同一 session 計算。沒有可驗證的原生訊息歸屬時，同回合歸因固定為 `unknown`，不以時間接近推斷。
- 背景交付以 execution 去重；資源回收分列「曾經未知」與「最終仍未知」。
- 輸出限封閉枚舉、布林與數值，不含 session、引用、路徑或自由文字。

### V14-1B 狀態契約

- **停止時的產物歸屬**：`localStop.refs` 列出該次 execution 自己發布的引用。內容來源仍由 `source.execution` 表示，兩者分開記錄；自動快照不計入。
- **停滯判定**：`http.request` 與 `job.run` 按登記順序評估，並行呼叫的結算先後不影響結果。無指紋或回收未知的結果會中斷連續計數，但不阻擋後續評估。
- **派發時間下限**：在消耗宣告、版本或待派發狀態之前判斷，因此被拒不留副作用。
- **拒絕分類**：`ControlDenied.category` 以固定表映射為九類；原訊息不變，審計另記 `denialCategory`。

### V14-1C 角色提示詞與工具契約矩陣

| 角色檔 | V13 | V14 | 上限 |
| --- | ---: | ---: | ---: |
| `recovery-critic.md` | 7,618 B | 6,791 B | 6,800 B |
| `domain-solver.md` | 11,194 B | 9,797 B | 9,800 B |
| `coordinator.md` | 8,891 B | 7,798 B | 7,800 B |
| `static-analyst.md` | — | 1,947 B | 2,500 B |

瘦身只合併重複表述；既有契約測試要求的條文、章節與識別字全部保留。

工具契約以一張表分四類，並以直接呼叫宿主核對受理與拒絕：

| 類別 | 例子 | 不符時 |
| --- | --- | --- |
| 公開鍵 | 全部受管工具的必填與選填鍵 | 測試失敗 |
| 宿主內部鍵 | `job.run` 的 `completion` | 插件不提供 |
| 角色專屬鍵 | Verifier 的 `preparation`；Recovery Critic 的 `challenge`、`stream` | `job arguments`／`artifact arguments` |
| 開關依賴 | `http.batch`、`body_pacing`、`wait_ms`、Critic 讀取已結算輸出 | 對應的 disabled 或來源拒絕 |

非 Verifier 傳入 `preparation` 過去會被默默忽略，現在於消耗 job 額度前拒絕。

插件描述實測：`domain-solver` 可用工具合計 6,753／6,800 B，29 個工具合計 11,015／11,264 B，其中 `challenge.assign` 為 608 B。

## 4. 第二部分：受控並發能力

### V14-2A 非同步 job 與尾段預覽

- 帶 `wait_ms` 且未指定 `completion: 'terminal'` 時，等待期滿即返回執行中的句柄，之後以 `job.read`、`job.cancel` 操作。兩個時間參數都在扣除 job 額度前驗證。
- 終態紀錄綁定啟動當時的 execution。execution 結束時，宿主取消它遺留的背景資源；清理完成前拒絕續接同一 session，且不消耗宣告。
- 逾時或取消的 job 若輸出超過前段預覽，回覆另附不重疊的尾段，資料上限 1,024 B。尾段只存在於直接回覆，不寫入共享歷史。

### V14-2B 唯讀並行角色 `static-analyst`

**四層預設停用**：產品配置標記 `disable: true`；launcher 只在開關為 `true` 時移除該標記；宿主在開關關閉時把角色併入停用清單；宣告、派發、續接、綁定、工具與模型准入都核對該清單。

**並發**：同題最多一個未結束的 `static-analyst`，與同題活躍的 `domain-solver` 互不佔用名額。

**工具**：只有原生 `read`（限 Skill 目錄）、`skill`，以及 `workspace.list`／`read`／`search`／`view`／`diff`、`artifact.read`、`experience.search`／`read`。產品權限與宿主各自限制，任一層放寬都不足以開放其他工具。

**隔離**：

- 只看得到本題由 `artifact.publish` 明確發布的引用。投影與六個讀取工具共用同一判斷；自動快照、匯出、交接分段、候選包與其他題目的引用一律不可見，拒絕訊息與不存在的引用相同。
- 呼叫參數、結果、被拒呼叫與原生工具事件不寫入共享歷史，也不觸發自動發布。
- 只建立自己的 `work/` 子目錄，不建立 `published/` 或 `callbacks/`。
- 專屬投影包含工作簿、可見引用、方法索引、知識候選與派發點名的 Skill 參考，不含步驟索引或原始參數與結果；支援全量、增量與壓縮三種形式。

**呼叫上限**：第 N+1 次呼叫在計數前被拒，分類為 `budget`，不計入 run 的准入數，也不算模型可靠性失敗。宿主停止該子會話，背景派發至多喚醒父會話一次。找不到唯一執行中的 execution 時直接拒絕。審計事件為 `static_analyst.cap` 與 `static_analyst.cap.wake`，進度帳本歸為 `budget`，離線診斷的結束類別為 `static_analyst_cap`。

### V14-2C 已結算輸出讀取與停止清點

- Recovery Critic 須指明題目；job 另須指明 `stdout` 或 `stderr`。只開放確認乾淨結算的輸出：曾經回收未知、被中止或未確認終態的一律拒絕。回覆經去敏並標明未發布；各種拒絕使用同一固定提示，不透露資源是否存在。
- 停止清點是封存後不再改寫的結構化摘要。原生通知若早於停止完成抵達，先交付標有 `stopPending` 的快照，不等待停止程序；完整清點寫入審計。關閉時通知時序與 V13 相同。

## 5. 驗證與限制

| 契約測試 | 覆蓋 |
| --- | --- |
| `v14-budget-config-validation.test.ts` | 六個欄位的四層驗證與期限前置檢查 |
| `v14-concurrency-diagnostics.test.ts` | 並發診斷的區間邊界、去重、品質降級與零洩漏 |
| `v14-concurrency-state-contracts.test.ts` | 產物歸屬、登記順序停滯、派發時間下限、拒絕分類 |
| `v14-async-jobs-and-tail.test.ts` | 執行中句柄、續接清理、尾段預覽與持久化剝離 |
| `v14-critic-settled-read-and-salvage.test.ts` | Critic 讀取邊界、停止清點與通知競態 |
| `v14-parallel-static-analyst.test.ts` | 四層停用、並行名額、唯讀與可見性隔離、呼叫上限、事件歸因 |
| `v14-tool-contract-matrix.test.ts` | 工具契約矩陣、宿主受理與拒絕、角色檔上限 |

- 無模型驗收使用合成資料、假的 OpenCode client、本機迴路與短程序；不連線題目服務，也不呼叫模型。
- 尚未證明：模型是否會主動使用並行角色或非同步 job、並行是否縮短求解時間或提高解出率、額外 token 成本。真實 run 須另行取得對象、環境、模型與預算授權。
- 啟用並行角色會共用 run 的模型呼叫與 token 額度；單次 execution 上限不等於整個 run 的上限，重複派發仍受 run 預算約束。

## 6. V14.1 增補：開關可見性與零筆記 Critic 提醒

V14 的開關只在宿主內生效，模型看不到，無法據此安排並行。V14.1 只補可見性、一條非阻塞提醒與角色引導，不新增能力，也不改任何上限。

- **`intake.parallel_static_analysis`**：只給 Coordinator，內容為 `{ enabled: true, max_model_calls }`（未設定時為 12）。開關關閉或 launch 仍停用 `static-analyst` 時整個鍵缺席，`intake` 與其摘要和 V14 相同；Recovery Critic 仍看不到 `intake`。
- **`state.async_jobs`**：只給 `domain-solver`，內容為 `{ enabled: true, max_wait_ms: 30000 }`，數值取自 `job.run` 的同一常量。關閉時鍵缺席；作為 `state` 的一個欄位按欄位摘要發送：全量投影一次，增量不重送，壓縮後重送。
- **零筆記 Critic 提醒**：`challenge.assign` 宣告 `domain-solver` 時，若按派發順序最新、且已結束的 `recovery-critic` execution 沒有被受理的 `progress.note`，回覆與審計附加 `critic_notes_written=0` 提醒；之後派發的 Critic 只要寫下 note（即使仍在執行）即解除。啟動失敗而沒有子會話的 execution 也算零筆記。時間保留量生效時（剩餘時間等於保留量也算）不提醒。提醒不阻擋宣告，與既有 `closures_since_review` 提醒各自判斷、可以並列。
- **execution 歸屬**：note 只計入 execution 派發之後的部分，因此續接同一會話時，前一次的 note 不算在後一次頭上。交回時 `decisionFacts` 的 `criticNotesWritten` 採同一規則；找不到派發審計紀錄時退回計入該會話全部 note，與 V9 行為一致。
- **角色檔**：Coordinator 在開關可見且有題目材料時，首輪以背景同時派出 `domain-solver` 與 `static-analyst`；Solver 在開關可見時，對耗時較長的離線建置或掃描用 `wait_ms` 先取執行中句柄，前景繼續工作。兩檔只壓縮未受測的重複措辭，維持在 7,800 B 與 9,800 B 以內。

| 角色檔 | V14 | V14.1 | 上限 |
| --- | ---: | ---: | ---: |
| `coordinator.md` | 7,798 B | 7,798 B | 7,800 B |
| `domain-solver.md` | 9,797 B | 9,797 B | 9,800 B |

契約測試 `v14-1-visibility-and-critic-reminder.test.ts` 覆蓋：兩個欄位在開關關閉、顯式 `false`、角色停用時缺席且摘要不變；只投給對應角色；增量與壓縮的送達；提醒在各種結束方式、續接、逆序完成、較新 Critic、時間保留量邊界與其他角色下的結果；兩份角色檔的上限與引導條文。尚未證明模型會因此實際使用並行，真實 run 仍須另行授權。
