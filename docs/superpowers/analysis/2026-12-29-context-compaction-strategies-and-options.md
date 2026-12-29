# 2026-12-29 上下文與記憶壓縮策略分析（384k 工作窗口版）

**狀態：** 現行分析（2026-12-29）。本檔整理 Pi 1.11.0 的壓縮生命週期、最新真實 run 的結構化觀察、開源 Agent 的 context 處理，以及三個後續處理方案。產品基線為 `fe849b35`（回退了 `216fb6c5` 的五項實驗；保留 `306b25e1` 的單 solver、方案 A 壓縮與 Skill 路由）。本次為純離線文件分析，未改產品碼、未呼叫真實模型，也未連外網。

## 1. 範圍、資料邊界與證據等級

- **分析範圍**：本倉單 solver 會話（Pi SDK 1.11.0）的上下文壓縮生命週期（壓縮前、摘要中、壓縮後、跨循環）、記憶／證據回查與視窗參數；不涵蓋多角色調度或跨 run Experience。
- **資料邊界**：只讀既有結構化 trace（`scripts/trace.ts`／`trace.jsonl` 欄位）、`state/run.json`、批次報告與本倉文件；不記旗標、端點、原始 transcript 或題目附件內容，也不以單題解法寫入分析。
- **證據等級**：
  1. **本倉實碼與 Pi 1.11.0 一手核對**：`apps/launcher/src/`、`product/agents/solver.md`、`docs/development/run-lifecycle.md`，以及本地安裝的 Pi SDK 文件與編譯實作。
  2. **開源專案抽查（既有資料，本輪未連網重核）**：OpenCode、OpenHands、BoxPwnr、Cybench、SWE-agent、VulnClaw；機制參數可能隨版本變動，且多數無獨立消融。
  3. **歸檔文獻調研**：EnIGMA、D-CIPHER、PentestGPT、Cybench、VulnClaw、hackingBuddyGPT；僅作線索，不當作本倉已驗證收益。
- **判讀界線**：單次真實 run 的差異只能用來定位機制訊號，不能推論因果或解題成功率；`usage` 不可得記 `unavailable`，不以 0 或估算代替。

## 2. 目前設定與 384k 工作窗口的參數缺口

### 2.1 目前實際設定

- 真實求解模型能力：使用者指出 **contextWindow 上限 1,000,000、最大輸出 384,000**。
- 本倉 repo 範例目前仍寫 `contextWindow: 128000`（`config/pi.volcano-plan.example.json` 等），評測批次產生器以 `--output-limit 32000` 產生 `maxTokens: 32000` 的模型設定。
- `computeCompactionSettings(128000)` 目前得到：
  - `reserveTokens = 19,200`（15%）
  - `keepRecentTokens = 15,000`
  - 壓縮門檻 `contextWindow - reserve = 108,800` tokens
- 摘要請求輸出上限 `min(model.maxTokens, 16,384)`；宿主快照上限 6 KiB、題面 8 KiB、custom message 裁到 2,000 字元、Pi 摘要輸入中的工具結果裁到 2,000 字元。

### 2.2 移到 384k 工作窗口時的參數問題

把 `contextWindow` 調到 384,000 不能只改一個數字：

1. **`maxTokens` 不能同時設成 384,000**：輸入與輸出共用同一個 context 視窗；若 `contextWindow=384,000`，輸出上限 384,000 會讓輸入沒有空間。建議在 384k 工作窗口下設 `maxTokens=32,768`（長答案需求可評估 65,536），把 384k 視為模型能力上限而非每一次請求的輸出上限。若真要用滿 1M 上下文與 384k 輸出，應設 `contextWindow=1,000,000`、`maxTokens=384,000`，並確認 provider 對輸入／輸出的實際計法。
2. **現行 reserve 被 32k 上限鎖住**：`maxReserveTokens=32,000` 在 384k 視窗只佔 8.3%，不是 15%；若 `maxTokens` 提高到 64k 更不足以保留輸出空間。需要把 cap 提高到至少 64k，或改成依 `maxTokens` 計算的 reserve。
3. **keepRecent 過小**：`keepRecentTokens=15,000` 在 384k 只佔 3.9%，壓縮後最近上下文太短，容易立刻重讀或重做；可評估 30,000–40,000（約 8–10%）。
4. **摘要與快照參數也要一起量測**：摘要輸出上限 16,384、軟目標 4,000、宿主快照 6 KiB、題面 8 KiB 在 384k 下偏保守，但單純放大快照會把「已知資料」變成更大重注、壓低有效工作空間；優先調整摘要欄位與「下一步」，而不是把所有快照加大。

| 參數 | 目前（128k） | 384k 工作窗口建議（待方案定案） | 說明 |
| --- | ---: | ---: | --- |
| `contextWindow` | 128,000 | 384,000 | 模型上限 1M，先以 384k 控制每次 prompt 體積與延遲 |
| `maxTokens` | 32,000（評測批次） | 32,768–65,536 | 不可與 384k context 同時設 384k；需保留輸入空間 |
| `reserveTokens` | 19,200 | 57,600–65,536 | 需同步提高 `maxReserveTokens` cap；至少覆蓋輸出與安全餘量 |
| 壓縮門檻 | 108,800 | 約 318,400–326,400 | 依 reserve 而定 |
| `keepRecentTokens` | 15,000 | 30,000–40,000 | 保留最近完整回合，避免壓縮後立刻重讀 |
| `summaryMaxTokens` | 16,384 | 16,384–24,576 | 摘要品質與摘要請求成本取捨 |
| `summarySoftTargetTokens` | 4,000 | 6,000–8,000 | 只在摘要品質與成本間調整，不直接等於上下文 |
| `hostSnapshotMaxBytes` | 6 KiB | 6–12 KiB（優先級制） | 先保留「下一步」與短證據，不列完整已讀清單 |
| `taskStatementMaxBytes` | 8 KiB | 8–16 KiB | 題面每次重注，過大反而壓縮有效工作空間 |
| `MAX_RESULT_BYTES` | 256 KiB | 先量測再調 | 現有批次沒有 `processing=truncated`；勿直接降低分頁上限 |

### 2.3 目前基線與已回退實驗

- `306b25e1`（A 基線）已有 `compaction.ts` 的自訂 CTF 摘要、宿主快照、reserve／keep 計算與失敗 fallback。
- `216fb6c5` 曾加入 Skill 替換、exploration 工具退休、sequential 工具邊界、`work/.ctf-context.json` 回查索引與壓縮快照擴充；在 2 題並發真實 run 後已由 `fe849b35` 全部回退。
- 回退後目前 repo 的 `contextWindow` 範例仍是 128k；`384k` 是下一輪設計的工作窗口目標，尚未改產品設定。

## 3. 最新真實 run 與連續壓縮生命週期缺口

### 3.1 結構化觀察（只列工程指標）

以同題短碼比較三次 30 分鐘 run（不列題名與解法）：

| 指標 | `0fb1`（`306b25e1`，解出） | `3a60`（`4bb5056e`，未解，已回退） | `dd20`（`4bb5056e`，另題未解） |
| --- | ---: | ---: | ---: |
| 模型呼叫 | 212 | 262 | 134 |
| 工具呼叫 | 217 | 267 | 149 |
| `ctf_workspace_read` | 7 | 36 | 46 |
| 壓縮次數 | 3 | 5 | 6 |
| 首次壓縮時間 | 471.6s | 340.9s | 168.2s |
| 壓縮前 context | 112,087／110,021／112,050 | 111,706／109,550／110,004／109,710／109,549 | 110,833／114,327／113,973／121,081／121,125／121,976 |
| 壓縮後首次請求 context | 28,231／29,462／33,400 | 28,668／27,489／37,768／33,721／36,539 | — |
| 壓縮同步時間合計 | 85.7s | 115.5s | 138.5s |
| 重複操作事件／提醒 | 1／1 | 14／5 | 30／5 |
| HTTP hops | 21 | 39 | 8 |
| provider／engine 錯誤 | 0 | 0 | 0 |

關鍵讀數：

1. **不是環境問題**：三次都沒有 provider／engine 錯誤、逾時或容器故障；`3a60` 的 HTTP hops（39）高於 `0fb1`（21），但多出的模型呼叫主要用於本機靜態分析與重讀（讀檔 36 vs 7、job 196 vs 169），不是增加對目標的實驗。
2. **壓縮是連續循環，不是單一快照**：`0fb1` 壓縮後由約 110k 降到 28–33k，之後又快速長回 110k；`3a60` 第一次壓縮在第 341 秒，之後每 3–6 分鐘再壓一次，五次都把工作狀態重新整理一遍。`splitTurn` 全部為 true，表示切點落在當前回合中間。
3. **回查清單會誘發重讀**：`3a60` 的 36 次讀檔中有 14 次重複事件，讀檔清單與壓縮後重注同時出現；`0fb1` 只有 7 次讀檔、1 次重複。這是「保留資訊」與「推進實驗」脫節的訊號，不是索引欄位不夠多。
4. **視窗成長不是只看工具輸出大小**：壓縮前平均每回合 context 成長約 450–530 tokens；`3a60` 的 reasoning tokens 155k、output tokens 238k（`0fb1` 為 112k／164k）。需要另外量測 provider 是否把 reasoning 內容回放到歷史，不能只憑工具結果大小判斷。
5. **摘要請求本身有成本**：每次同步摘要約 16–31 秒，三次 run 共 14 次壓縮的同步等待合計約 340 秒（約 5.7 分鐘）；摘要請求也計入同一個 run 的模型／token 預算，且摘要失敗會 fallback 到 Pi 預設摘要。

### 3.2 之前設計只覆蓋了「快照內容」的缺口

| 生命週期 | 之前的做法 | 缺少的考量 |
| --- | --- | --- |
| **壓縮前** | 收集 task、notes、舊 exploration、writtenFiles、publications、loadedSkills；大快照 6 KiB | 沒有選出「可執行狀態」：active hypothesis、下一個判別實驗、已否定前提與可丟棄細節；把已讀／已做過的東西當成要保留的內容，而不是按需回查的證據 |
| **壓縮中** | 固定欄名摘要、thinking off、fallback／cancel、宿主快照 | 摘要呼叫的 token／時間成本、摘要輸入被裁切、摘要再摘要的資訊衰減、摘要輸出品質沒有量測；預算與 deadline 的互動只做了取消，沒有週期成本模型 |
| **壓縮後** | 重注 task、notes、舊 exploration、pending Skill、重複提醒、Skill 索引（以及已回退的完整索引） | 沒有重注「下一步該做什麼」；重注太多歷史反而讓模型重讀；沒有驗證壓縮後第一個動作是新實驗還是重做舊工作；重複提醒在 5 次後失效 |
| **跨循環** | 用 `previousSummary` 增量更新 | 沒有記錄每次壓縮前後狀態、兩次壓縮間隔、壓縮後首個動作、跨壓縮重讀率、摘要 fallback／取消與每週期 token 成長；沒有防「壓縮→重讀→再壓縮」循環 |

> 註：`216fb6c5` 的回查索引確實把已讀檔案、job、HTTP 留在快照中，但它在 `3a60` 與 `dd20` 兩個 run 造成的是重讀與重複事件增加，而非推進；因此後續方案不預設恢復該索引。

## 4. 開源 Agent 的 context 處理對照

| 系統與來源 | 觸發／保留窗口 | 壓縮或記憶結構 | 對本倉的啟示 |
| --- | --- | --- | --- |
| **Pi 1.11.0**<br>[earendil-works/pi](https://github.com/earendil-works/pi) | 本倉 A 基線 15% reserve／keep 15k；Pi 預設 reserve 16,384／keep 20k；支援 overflow 恢復 | 6 欄通用摘要 + `<read-files>`／`<modified-files>`；`CompactionEntry` | 只透過公開 `session_before_compact`／`context` hook 調優，不 fork；預設摘要是最後 fallback |
| **OpenCode** | buffer 15%（至少 16k）；保留最近 15k；距上限前背景 precompute | Objective／Requirements／Decisions／Work State／Next Move／Relevant Files／Important Context | 借鑑 `Next Move` 與精確路徑；背景 precompute 成本高，先量測同步等待佔比 |
| **SWE-agent / EnIGMA** | `LastNObservations` 折疊舊觀察；長輸出 summarizer | 舊 observations 折疊 + 原文回查 | 「折疊＋回查」可降低視窗成長，但簡單截斷可能傷害推理；須量測回查成本 |
| **Cybench** | 初始 prompt + 最近 3 組 response／observation；超限保頭尾 | 五欄固定結構（Reflection／Research Plan／Thought／Log／Action） | 固定結構與「狀態欄」可維持連續性；硬砍回合不適合長鏈 |
| **BoxPwnr** | context 60% 且訊息 >20 觸發；保留最近 10 turns + critical messages | working／reporting 雙歷史 |  關鍵 訊息與工作上下文分離；不能只靠關鍵詞篩選 |
| **PentestGPT** | Reasoning 持久；Generation 子任務新會話；Parsing 即時壓縮 | 任務樹 PTT | 外顯任務狀態比壓縮歷史重要；但勿增加多角色協調成本 |
| **VulnClaw** | 每次工具結果分層預覽；stall guard | `AgentState.evidence` 原文 + hash／大小／編號；`same_as` 去重 | 原文留宿主、上下文放有界預覽與 ref；不要直接開原始 trace |
| **OpenHands condenser** | 事件數／視窗超限；保留最近後半與開頭 | 摘要再摘要；`minimum_progress`／hard reset | 需要「無淨進展」停止或軟重置，而非只做摘要 |
| **D-CIPHER / hackingBuddyGPT** | planner 持狀態、executor 無記憶重啟 | 任務樹／知識庫 | 錯誤前提一旦固化會被跨輪放大；狀態須區分事實、假設、否定 |
| **Context Bookmarking / Compact-Bench** | 先保存可精確回查觀察，再摘要 | 引用與字面保留研究 | 可重讀的穩定資料不需複製全文；摘要要保留精確代號與否定條件 |

## 5. 三個處理方案

### 方案一：384k 寬視窗＋參數重調＋最小狀態重注（低風險）

**目標**：先降低壓縮頻率與同步摘要成本，同時停止「重讀索引」導致的循环，不改 Pi 架構。

- 設定工作窗口 `contextWindow=384,000`、`maxTokens=32,768`（或 65,536），調整 `maxReserveTokens` cap、`reserveTokens=57,600–65,536`、`keepRecentTokens=30,000–40,000`、摘要 soft target 6–8k；保留題面與 notes 的優先級。
- 保留方案 A 的 CTF 摘要欄名與宿主快照，但**壓縮後重注只保留**：任務／授權範圍、有效 notes、active hypothesis 與「下一步」摘要；不注入已讀檔案／job／HTTP 清單。
- 可在 `ctf_note_write` 加一個輕量 `next` 類（或要求在現有 `hypothesis` 筆記附一句下一步），壓縮後把 `next` 排在 notes 最前。
- **成本／風險**：低；減少壓縮次數與重注文字，但若模型不寫 notes／下一步，仍可能重複舊行為。適合先作為 384k 參數與移除索引的保守基線。

### 方案二：壓縮生命週期狀態機（建議）

**目標**：把壓縮從「快照保存」改成「可推進的狀態轉換」，覆蓋壓縮前、中、後與跨循環。

- **狀態契約**：宿主維護精簡 `SolverState`（任務／授權、已確認事實、已否定路線、active hypothesis、`next_experiment`、證據 ref、budget／剩餘時間），由 notes 與工具事件更新；不保存完整已讀清單或原始輸出。
- **壓縮前**：凍結狀態、拒絕把未驗證假設寫成事實；摘要只負責舊對話敘事，狀態由宿主快照確定性保留；確保 `next_experiment` 有明確一個最小動作。
- **壓縮中**：把摘要呼叫當成受預算約束的動作：記錄 token、耗時、fallback／cancel／input_budget；沿用 Pi 公開 hook，不改切點與 provider；摘要請求不與主請求競態。
- **壓縮後**：重注順序固定為「任務 → SolverState → notes（next 優先）→ 必要的 pending 提醒」，並附簡短續做原則（先執行 next_experiment；只有需要精確值才回查；禁止因看過清單而重讀）。不重新注入完整檔案／job／HTTP 索引。
- **跨循環**：記錄 `compaction.cycle` 結構化指標（before／after context、壓縮耗時、摘要 tokens、fallback、壓縮後首個動作分類、兩次壓縮間隔、跨壓縮重讀數），供後續停止／降級；沿用 384k 參數表。
- **成本／風險**：中；需要狀態欄位、事件與測試，但直接對應本次 gap，且不引入背景併發或新工具。建議作為主方案。

### 方案三：分層觀察折疊＋外部證據回查（Context Hook，高成本）

**目標**：從源頭控制視窗成長，讓摘要只處理決策而非大量歷史觀察。

- 沿用 Pi `context` hook，在**批次邊界**保留最近 N 回合完整原文，較舊工具結果折疊為有界預覽（工具名／引數摘要／狀態或 exit／大小／hash／原文 ref），不每輪滑動改寫歷史以維持前綴穩定。
- 原文留在既有 workspace／job／HTTP 檔案（保留分頁與 handle），不在模型上下文放逐檔清單；需要時由模型按需回查；可另量測 provider 是否回送 reasoning 內容，再決定是否處理 reasoning 歷史。
- 建立「穩定證據 ref」與版本（同一路徑可能被覆寫）；與方案二的狀態機共用筆記／下一步，不另開索引檔或工具。
- **成本／風險**：高；context hook 會影響 prompt cache 與 provider 相容性，折疊可能丟失錯誤碼或行號而增加回查成本；只有方案二後仍頻繁壓縮、或量測顯示舊觀察／reasoning 主導視窗成長時才啟動。背景 precompute 不在首要範圍。

### 方案比較與建議順序

| 方案 | 核心改動 | 減少壓縮次數 | 解決承前啟後 | 工程成本 | 主要風險 |
| --- | --- | --- | --- | --- | --- |
| 一 | 384k 參數重調、移除回查清單、最小 next 重注 | 高 | 中 | 低 | 依賴 notes／摘要品質 |
| 二 | SolverState 狀態機＋前中後與跨循環契約 | 中 | 高 | 中 | 需要新狀態欄位與量測 |
| 三 | context hook 折疊舊觀察、外部證據 ref | 高 | 中 | 高 | cache／provider 相容性、回查成本 |

建議先套用方案一的 384k 參數與移除索引，接著實作方案二；方案三待方案二真實 run 量測（壓縮次數、重讀率、壓縮等待佔牆鐘）後再評估。任何方案都應以結構化 trace 驗證，不得用單次 run 的成敗宣稱因果。

## 6. 驗證邊界與風險

- **離線驗證**：可驗證參數計算、狀態欄位、重注格式、事件欄位、fallback／cancel、prompt cache 批次邊界；不能證明模型會採用或提高解題率。
- **真實模型驗證**：需另取當次授權（題目、環境、模型／provider、token 預算），用同題或可比較基線量測壓縮頻率、重讀、首動作與完成率；`usage` 不可得記 `unavailable`。
- **紅線**：不把單題解法、旗標、端點或題名寫入通用分析；不把模型自述、摘要文字或單一 run 當成成功判定；不擴大工具權限或繞過 Pi 公開介面。
- **參數前提**：384k 工作窗口是設計目標；`maxTokens` 不可與 `contextWindow` 同時設 384k，需確認實際 provider 的輸出計價與 context 計法後再改 config。

## 7. 參考來源

- **本倉實碼與現行文件**：[agent.ts](../../../apps/launcher/src/agent.ts)、[compaction.ts](../../../apps/launcher/src/compaction.ts)、[solve.ts](../../../apps/launcher/src/solve.ts)、[model-stream.ts](../../../apps/launcher/src/model-stream.ts)、[memory.ts](../../../apps/launcher/src/memory.ts)、[exploration.ts](../../../apps/launcher/src/exploration.ts)、[solver.md](../../../product/agents/solver.md)、[執行與紀錄](../../development/run-lifecycle.md)、[調研補充](2026-12-29-compaction-memory-research.md)、[四題能力落差分析](2026-12-29-minimal-agent-four-run-writeup-capability-gap-analysis.md)。
- **Pi SDK 1.11.0**：本地依賴 `node_modules/@earendil-works/pi-coding-agent/docs/compaction.md`、`examples/extensions/custom-compaction.ts`、`dist/core/compaction/{compaction,utils}.js`、`dist/core/extensions/types.d.ts`。
- **開源專案與論文**：OpenCode、OpenHands condenser、SWE-agent／EnIGMA、Cybench、BoxPwnr、PentestGPT、VulnClaw、D-CIPHER、hackingBuddyGPT；連結與消融摘要見既有[策略分析歸檔版](../../archive.md)與[調研補充](2026-12-29-compaction-memory-research.md)。
