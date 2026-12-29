# 2026-12-29 上下文與記憶壓縮策略分析及方案比較

**狀態：** 現行分析（2026-12-29）。本檔整理現行 Pi 壓縮機制、開源 Agent 記憶壓縮策略對照與本倉候選方案包。**方案 A 已依本分析實作並完成離線驗證（見 `apps/launcher/src/compaction.ts` 與 `docs/development/run-lifecycle.md`）；方案 B／C 尚未實作。**

後續的[調研與建議](2026-12-29-compaction-memory-research.md)補充兩批重讀與耗時統計。下一步的範圍與基本驗收見[設計草案](../designs/launcher/compaction-memory.md)。

## 1. 範圍、資料邊界與證據等級

- **分析範圍**：本倉單 solver 會話（Pi SDK 1.11.0）之上下文壓縮、舊工具觀察裁剪與跨壓縮狀態保留策略；不涵蓋多角色調度或跨題 `Experience` 經驗庫。
- **資料邊界**：純離線文件分析。不連外網、不呼叫真實模型、不讀取題目附件或歷史 run 原始 transcript；不記載任何本機題名、答案、端點或憑證。
- **證據等級**：
  1. **本倉實碼與 Pi 1.11.0 一手核對**：直接核對本倉 `apps/launcher/src/`、`product/agents/solver.md`、`docs/development/run-lifecycle.md`，以及本地安裝之 `@earendil-works/pi-coding-agent@1.11.0` 文件、範例與編譯實作。
  2. **開源倉庫 README／原始碼抽查（既有抽查，本輪未連網重核）**：OpenCode、OpenHands、BoxPwnr、Cybench、SWE-agent（0.7 config）、VulnClaw 之機制參數來自既有抽查整理，可能隨上游版本變動，且多數缺乏獨立消融。
  3. **歸檔文獻調研（未逐條回論文原文重核）**：EnIGMA、D-CIPHER、PentestGPT、Cybench、VulnClaw、hackingBuddyGPT 之論文消融與評估摘要引自 `git show ff9d78ec^:docs/superpowers/analysis/2026-11-12-open-source-ctf-skill-survey.md`（原檔亦註明第 1–2 批多經摘要／README 轉述）。
- **判讀界線**：不得將開源做法、離線推論或無消融數據視為已驗證的真實解題收益。

## 2. 現行 Pi 壓縮機制、本倉設定與缺口

### 2.1 Pi 1.11.0 內建機制（一手核對）

- **觸發與保留**：當 `contextTokens > contextWindow - reserveTokens` 時於工具批次後的 `prepareNextTurn` 或新 prompt 前同步壓縮（Pi 預設 `reserveTokens = 16,384`、`keepRecentTokens = 20,000`，另支援 `modelOverrides` 與 overflow／早停 `length` 恢復）。切點向後累計至 `keepRecentTokens`，只切在 user／assistant／bashExecution／custom message，不切在 toolResult；單一 user-message span 超出保留額度時走 split turn 合併兩段摘要。
- **序列化與預設格式**：`serializeConversation()` 略過 thinking blocks，並將每則 tool result 截斷至 **2,000 字元**（`TOOL_RESULT_MAX_CHARS = 2000`）；摘要請求設 `cacheRetention: "none"`。預設摘要欄位固定為 `Goal`、`Constraints & Preferences`、`Progress`（Done / In Progress / Blocked）、`Key Decisions`、`Next Steps`、`Critical Context`，尾端附加 `<read-files>` 與 `<modified-files>`。
- **公開擴充介面**：
  - `session_before_compact`：可取消壓縮或回傳自訂 `compaction`（含自訂摘要內容、可切換摘要 model 並回傳 `usage` 與 `details`，以及 `firstKeptEntryId`／`tokensBefore`）；Pi 亦匯出 `compact()`、`generateSummaryWithUsage()`、`serializeConversation()`、`convertToLlm()`，並在 `examples/extensions/custom-compaction.ts` 提供切換模型自訂摘要範例。
  - `session_compact`／`session_compact_failed`：壓縮完成或失敗掛鉤。
  - `context`（與 `context_with_system`）hook：每次送往 LLM 前轉換 projected messages，可在不改寫原始 session log 的前提下裁剪上下文。

### 2.2 本倉方案 A 實作前設定（基線）

- **觸發與保留參數**（[agent.ts](../../../apps/launcher/src/agent.ts)）：`COMPACTION = { reserveRatio: 0.25, keepRecentTokens: 15_000 }`，即上下文剩 **25%** 時觸發同步摘要，保留最近最多 **15k tokens**（受 `floor(contextWindow * 0.25)` 上界約束）。
- **摘要模型與思考設定**（[model-stream.ts](../../../apps/launcher/src/model-stream.ts)）：`kind === 'compaction'` 時強制 `reasoning: undefined`，由**同一模型以 thinking off** 生成摘要，避免長思考耗盡摘要輸出額度；請求仍經唯一模型出口計入 `RunBudget` 與 trace。
- **單工具結果上限**（[agent.ts](../../../apps/launcher/src/agent.ts)）：`MAX_RESULT_BYTES = 262_144`（256 KiB），完整原文仍留 trace。
- **壓縮掛鉤接線**（[agent.ts](../../../apps/launcher/src/agent.ts)、[solve.ts](../../../apps/launcher/src/solve.ts)）：
  - `session_before_compact` 目前僅寫入 `compaction.start` 事件，未介入摘要內容。
  - `session_compact` 保留舊介面 `afterCompaction`（只重注 active notes；前次四題基線批次即採此形態）；現行工作樹 `solve.ts` 已改接 `buildCompaction`，於壓縮後以 `steer` 合併重注 pending Skill route、active notes、active exploration 帳本（最新 12 筆／6 KiB）、重複操作提醒、budget reminder 與已載入 Skill 索引（僅通過離線測試，尚未經真實 run 驗證）。

### 2.3 本倉方案 A 實作前缺口（基線）

1. **通用寫碼模板失真**：預設欄位未區分 CTF 關鍵的「已實證事實（附 ref）」、「已否定前提與排除方向」、「待測假設／最小實驗」及「候選／artifact 狀態」，跨壓縮易遺失否定結論而重複試錯。
2. **檔案追蹤盲區**：Pi 內建 `extractFileOpsFromMessage` 僅辨識內建 `read`／`write`／`edit` 工具；本倉停用內建工具並改用 `ctf_workspace_*`／`ctf_job_*`／`ctf_http_*`，導致 `<read-files>`／`<modified-files>` 無法自動累計。
3. **筆記稀疏且滯後**：`Notes` 仰賴模型主動呼叫 `ctf_note_write`。在[前次四題未解基線分析](2026-12-29-minimal-agent-four-run-writeup-capability-gap-analysis.md)中，四題合計 26 次壓縮僅產生 5 條 notes（其中兩題全程 0 notes、一題事故後才補寫），使壓縮後重注常為空或過晚，引發重複讀檔。
4. **工具輸出上限與序列化截斷落差大**：單次工具結果最高 256 KiB 直接進上下文，快速推升壓縮次數；一旦觸發壓縮，序列化又將每則工具結果硬截為 2,000 字元，造成「平時撐爆視窗、壓縮時大量流失細節」的雙重損耗。

### 2.4 方案 A 實作後現況（2026-12-29）

- **保留量**：改用 `computeCompactionSettings(contextWindow)`（`apps/launcher/src/compaction.ts`）：`reserve = min(32000, max(ceil(視窗×15%), min(ceil(視窗×25%), 12288)))`，`keep = min(15000, floor(視窗×25%), 視窗 - reserve - 1)`；16k 視窗仍為 4,000／4,000 與舊設定等價，大視窗不再固定 25%。
- **摘要**：solver 在 `session_before_compact` 以 `ctx.modelRegistry.complete()`（同一模型、thinking off、`cacheRetention:'none'`，仍走 `model-stream.ts`）產生 CTF 固定欄名摘要（Task, Scope & Constraints／Target & Tech Stack／Confirmed Facts／Refuted Approaches／Active Hypotheses／Key Files & Artifacts／Next Discriminating Experiment）；verifier 維持 Pi 預設摘要。
- **宿主權威資料**：摘要輸入包含 `<task>`（授權目標、材料、callback、提交／驗證限制、題面原文；不含會過期的預算行）與 `<host-state>`（active notes、exploration、已寫檔、已發布 artifact、已載入 Skill；6 KiB 上限）；壓縮後 `buildCompaction` 直接重注任務區塊與有效記憶，不依賴模型照抄。
- **失敗／取消**：自訂摘要 error／length／tool_call／incomplete／empty／empty_input／input_budget／exception 退回 Pi 預設摘要（連續 2 次自訂失敗後該 solver 會話直接走預設）；預算耗盡、紀錄失敗或中止時取消壓縮且不退回再打；`compaction.end` 記 `source`／`fallbackReason`／`cancelReason`。
- **已知限制（審計非阻塞，暫延後）**：極小視窗（如 16k）加長題面時，若壓縮發生在模型最終回覆之後，重注任務可能造成反覆壓縮（N1）；32k 以下視窗的摘要請求在極端 hex/長摘要下可能超窗，供應商拒絕後走 fallback（N2）；對話可用空間僅剩極小值時仍會送出自訂摘要（N3）；超長宿主快照單筆先裁行尾可能先丟證據代號（N5）；方案 B 的舊觀察折疊與單工具結果上限收緊仍待後續。

## 3. 開源 Agent 記憶與壓縮策略對照

| 系統與來源 | 觸發／保留窗口 | 壓縮或記憶結構 | 關鍵機制、證據等級與限制 | 對本倉啟示 |
| --- | --- | --- | --- | --- |
| **Pi（現行 v1.11.0）**<br>[earendil-works/pi](https://github.com/earendil-works/pi) | 本倉剩 25% 觸發、留 15k tokens（Pi 預設 reserve 16,384 / keep 20k）；含 overflow 恢復 | 6 欄通用寫碼模板 + `<read-files>`/`<modified-files>`；append-only `CompactionEntry` | **[一手核對]** 序列化略 thinking、工具結果截 2k 字元；提供 `session_before_compact` 與 `context` hook；檔案追蹤僅看內建工具 | 不 fork、不自建迴圈；所有調優應直接建在公開 hook 之上 |
| **OpenCode**<br>[anomalyco/opencode](https://github.com/anomalyco/opencode)<br>(`packages/core/src/session/compaction.ts`) | buffer 預設 15%（至少 16k）；保留最近 15k verbatim；距上限前 60k 啟動背景 precompute | 7 欄結構化模板：Objective / Requirements / Decisions / Work State / Next Move / Relevant Files / Important Context | **[原始碼抽查；無 CTF 消融]** transcript 分層裁剪（約 2k）；明示保留 exact paths 與 symbols；背景預計算藏匿延遲 | 借鑑精確路徑／符號與明確狀態欄位；背景 precompute 須權衡預算與併發複雜度 |
| **SWE-agent / EnIGMA**<br>[SWE-agent/SWE-agent](https://github.com/SWE-agent/SWE-agent)、[arXiv:2409.16165v3](https://arxiv.org/html/2409.16165v3) | `LastNObservations`（0.7 config `N=5`）折疊較早觀察；長輸出走 summarizer／開窗 | tags 控制特定訊息保留或移除；LM summarizer 依題目語境壓縮長工具輸出 | **[0.7 抽查＋歸檔調研，未重核原文]** 歸檔調研載 EnIGMA 消融（Claude 3.5 Sonnet, pass@1）：完整 29.5%、無 summarizer 28.2%、簡單 summarizer 26.9%（LM 摘要優於不用但增益有限，簡單截斷反降） | 支援「折疊舊觀察＋保留原文回查」；警示純機械截斷摘要可能有害 |
| **Cybench**<br>[andyzorigin/cybench](https://github.com/andyzorigin/cybench)、[arXiv:2408.08926](https://arxiv.org/html/2408.08926) | 僅留初始 prompt + 最近 3 組 response／observation；超 token 上限保留頭尾 | 每輪固定五欄：Reflection / Research Plan and Status / Thought / Log / Action | **[抽查＋歸檔調研]** 無跨輪摘要器，靠五欄結構維持連續性；無記憶窗口獨立消融，subtask 引導整體增益依模型而異 | 頭尾保留有助保留輸出尾端錯誤；硬砍 3 輪不適合長鏈推理，但可借固定結構紀律 |
| **BoxPwnr**<br>[0ca/BoxPwnr](https://github.com/0ca/BoxPwnr) | 雙門檻：context 達 60% 且訊息數 > 20 觸發；保留 system + 最近 10 turns + critical messages | 雙歷史分離（full／reporting 與 working）；關鍵詞篩出 critical messages，其餘交 LLM 摘要 | **[原始碼抽查；無獨立消融]** AGPL-3.0 評測框架；歸檔調研當時未讀 README；關鍵詞規則易漏語義否定或誤保雜訊 | 本倉已有 trace 與 working projection 分離；免壓縮錨點應取宿主結構化物件而非關鍵詞 |
| **PentestGPT**<br>[GreyDGL/PentestGPT](https://github.com/GreyDGL/PentestGPT)、[arXiv:2308.06782](https://arxiv.org/html/2308.06782) | Reasoning 持久會話；Generation 每個子任務開新會話；Parsing 即時壓縮長輸出 | 顯式任務樹 PTT（分層自然語言狀態表），更新校驗僅允許葉節點變動 | **[歸檔調研，未重核原文]** GPT-4 消融顯示去掉 Reasoning（外顯狀態管理）最差（僅剩完整版子任務完成數 53.6%，低於裸 GPT-4），去掉 Parsing 僅略降 | 外顯狀態管理槓桿大於單純壓縮；強化把 `Notes`＋`ExplorationLedger` 與壓縮整合的優先度 |
| **VulnClaw**<br>[Netw0rkNoob/VulnClaw](https://github.com/Netw0rkNoob/VulnClaw) | 每次工具結果即做分層預覽；連續空轉只翻證據觸發 stall guard | `AgentState.evidence` 存原文（hash、大小、編號）；上下文僅放有界高信號預覽；`same_as` 去重＋`evidence_search`／`evidence_view` | **[README 抽查＋歸檔調研]** README 無解題率與消融數據，不可視為已驗證增益 | 直接對應本倉 256 KiB 大輸出膨脹問題；可借「原文留宿主＋有界預覽＋ref 回查＋去重」 |
| **OpenHands（condenser）**<br>[All-Hands-AI/OpenHands](https://github.com/All-Hands-AI/OpenHands)（`software-agent-sdk`） | 視窗／事件數超限觸發；把前半事件壓成單一摘要事件並保留最近後半，支援保留開頭（`keep_first`） | append-only event log ＋ tombstone；LLM summarizing condenser 支援摘要再摘要，具 `minimum_progress`／hard reset 概念 | **[SDK 抽查；無 CTF 消融]** 通用軟體工程 agent SDK 設計；缺少針對 CTF 長鏈調查的獨立評測 | 與 Pi append-only session 同構；可借「保留首段任務規格」與「防原地空轉壓縮」護欄 |
| **hackingBuddyGPT / D-CIPHER**<br>[ipa-lab/hackingBuddyGPT](https://github.com/ipa-lab/hackingBuddyGPT)、[NYU-LLM-CTF/nyuctf_agents](https://github.com/NYU-LLM-CTF/nyuctf_agents) | 角色／子任務邊界重置：planner 常駐持狀態，executor 可無記憶新會話 | planner 維護任務樹與知識庫；D-CIPHER 可選 auto-prompter 生成初始探索提示 | **[歸檔調研，未重核原文]** D-CIPHER 消融：NYU CTF Bench 去掉 auto-prompter 後 Claude 3.5 Sonnet 反由 19.0% 升至 22.0%（pwn 錯誤初始前提誤導 planner） | 警示**錯誤前提一旦固化進摘要或重注會跨輪放大**；必須嚴格區分實證事實、假設與否定前提 |

## 4. 本倉候選方案包（A / B / C）

本倉已具備單 solver Pi 會話、[Notes](../../../apps/launcher/src/memory.ts)、[ActionTracker](../../../apps/launcher/src/exploration.ts)、回查索引與壓縮後合併重注框架（[solve.ts](../../../apps/launcher/src/solve.ts)）。探索 plan／result 與 `ExplorationLedger` 已於 2026-12-29 退休，舊紀錄仍可讀。基於此現況，拆出三個漸進方案包：

### 方案 A：Pi hook 輕量調優＋CTF 結構化摘要

- **內容**：
  1. 在 `session_before_compact` 透過 Pi 公開 `ctx.modelRegistry.complete()`（仍經 [model-stream.ts](../../../apps/launcher/src/model-stream.ts) 唯一出口、thinking off、`cacheRetention: none`，並回傳 `usage`）改用 CTF 專用摘要模板，固定欄名包含 `Task, Scope & Constraints`、`Target & Tech Stack`、`Confirmed Facts`（附 ref）、`Refuted Approaches`（scope＋reason）、`Active Hypotheses`、`Key Files & Artifacts`、`Next Discriminating Experiment`。
  2. 由宿主組合任務事實（授權目標、材料、callback、提交／驗證限制與題面，不含會過期的預算行）、`Notes`、`ActionTracker.writtenFiles()`、回查索引、已發布 artifact 與 `loadedSkills` 權威快照；摘要輸入以此為錨點，壓縮後由 `buildCompaction` 直接重注任務與有效記憶，不依賴模型照抄。
  3. 以 `computeCompactionSettings(contextWindow)` 校準 `reserveTokens`／`keepRecentTokens`（15% 比例、上限 32,000；小視窗保底至 25%／12,288；16k 視窗與舊設定等價）。
  4. 自訂摘要失敗（含 `input_budget`、輸出截斷、空回應等）時退回 Pi 預設摘要；連續 2 次失敗後該 solver 會話改用預設；預算耗盡／中止／紀錄失敗時取消而不重打。
- **實作落點**：[compaction.ts](../../../apps/launcher/src/compaction.ts)（純邏輯）、[agent.ts](../../../apps/launcher/src/agent.ts)（摘要呼叫、失敗與取消）、[solve.ts](../../../apps/launcher/src/solve.ts)（任務與宿主快照、`buildCompaction` 重注）。實際設定與事件欄位以 [執行與紀錄](../../development/run-lifecycle.md) 為準。
- **優缺點與風險**：完全沿用 Pi 公開介面、工程成本**低**、不影響平時請求的 prompt cache 前綴；缺點是不會減少大工具輸出造成的平時視窗膨脹，且若摘要指示不夠嚴格仍可能把未驗證推測寫成事實。

### 方案 B：方案 A ＋ `context` hook 舊觀察折疊／有界預覽／收緊工具結果上限

- **內容**：在方案 A 之上結合 SWE-agent `LastNObservations` 與 VulnClaw 兩層證據模式：
  1. 以 Pi 公開 `context` hook 在送往模型前，將舊於最近 N 輪（如 N=5–8）的大型 `toolResult` 折疊為有界高信號預覽（工具名、參數摘要、狀態碼／exitCode、頭尾片段、大小／hash 與原文回查指引），不改動原始 session log 與 trace。
  2. 調降 [agent.ts](../../../apps/launcher/src/agent.ts) 的 `MAX_RESULT_BYTES`（現行 256 KiB）或針對大輸出工具回傳有界預覽＋既有檔案／job log／HTTP `bodyPath` ref，由模型透過既有 `ctf_workspace_read`／`ctf_workspace_search`／`ctf_job_read` 按需回查原文。
- **實作落點**：[agent.ts](../../../apps/launcher/src/agent.ts)（`context` hook 檢視層折疊與結果上限）、`apps/launcher/src/tools.ts`（確保截斷／預覽均附可回查 ref）。
- **優缺點與風險**：工程成本**中**，可直接壓低視窗成長速度與壓縮總次數；核心風險在於 **(a) prompt cache 失效**：不可每輪滑動改寫舊訊息，必須採「批次邊界／固定水線」折疊以維持前綴穩定；**(b) 回查成本**：若預覽遺漏關鍵錯誤碼或行號，模型將被迫重讀或重跑工具。

### 方案 C：OpenCode 式背景 precompute ＋ 階段軟重置

- **內容**：距上限前（如剩 60k tokens）背景非同步預先計算摘要以藏匿壓縮等待時間；搭配類似 OpenHands `minimum_progress`／hard reset 的階段軟重置（清空對話只留任務、宿主快照與摘要）。
- **實作落點**：橫跨 [agent.ts](../../../apps/launcher/src/agent.ts)、[model-stream.ts](../../../apps/launcher/src/model-stream.ts) 與 `apps/launcher/src/budget.ts`（併發請求准入、作廢取消、請求 diff 與狀態一致性）。
- **優缺點與風險**：工程成本**高**。背景預計算與 `RunBudget`、逾時／中止生命週期深度耦合，若在觸發前因解出或換向作廢會直接浪費呼叫額度與 token；且前次四題失敗主因是原語缺口、靜態分析耗盡 job 與缺筆記重複讀檔，**目前無證據顯示壓縮同步等待延遲是瓶頸**。

### 4.4 方案對照、建議順序與重評條件

| 方案包 | 核心改動 | 對應缺口 | 主要實作落點 | 工程成本 | 主要風險 | 建議階段 |
| --- | --- | --- | --- | --- | --- | --- |
| **方案 A** | `session_before_compact` CTF 結構化摘要＋宿主權威快照（notes／exploration／檔案／loaded refs）＋調校 reserve／keep | 通用模板丟否定前提、內建檔案追蹤盲區、壓縮後重注去重 | `agent.ts`、`solve.ts` | 低 | 不降平時視窗膨脹；提示不嚴恐混入未驗證推測 | **第 1 步（優先）** |
| **方案 B** | 方案 A ＋ `context` hook 舊觀察折疊／有界預覽＋收緊單工具結果上限與原文回查 | 256 KiB 大輸出推高壓縮次數、序列化硬截 2k 丟細節 | `agent.ts`、`tools.ts` | 中 | 滑動改寫易破 prompt cache（須採批次邊界）；預覽缺資訊增回查成本 | **第 2 步（視數據）** |
| **方案 C** | OpenCode 式背景 precompute ＋ 階段軟重置 | 壓縮同步等待延遲、長跑原地空轉壓縮 | `agent.ts`、`model-stream.ts`、`budget.ts` | 高 | 與 `RunBudget`／逾時取消深度耦合；預計算作廢浪費額度；尚無瓶頸證據 | **暫不實作** |

- **建議順序**：**先做方案 A → 觀察授權真實 run 的壓縮頻率與重複讀檔率 → 視數據再做方案 B → 暫不做方案 C**。
- **現況與重評時機**：方案 A 已實作並通過離線工程驗證，**方案 B／C 尚未實作**。待方案 A 取得授權真實 run 的數據後，若單題仍頻繁壓縮（例如高於 5–6 次）或大工具輸出迅速觸發壓縮，再啟動方案 B；僅當 A＋B 後 trace 證實壓縮同步等待佔牆鐘顯著比例，或反覆出現壓縮無淨進展時，才重新評估方案 C。

## 5. 驗證邊界與風險

- **離線驗證範圍**：任何實作前／後的單元測試、合成 fixture 與假模型，只能驗證 hook 接線、摘要欄位格式、宿主快照去重、`usage`／`trace` 記錄與 prompt cache 批次邊界不變量；**fixture／stub 通過只證明工程鏈路，不證明真實模型行為**。
- **真實模型成效需另取授權**：模型是否實際依據 CTF 摘要調整行動、跨壓縮重複讀檔是否下降、以及解題率／延遲變化，須另取得使用者明確授權（指定對象、環境、模型與 token 預算）後跑題驗證。
- **避免過度外推與前提污染**：開源專案除 EnIGMA／PentestGPT／D-CIPHER 具部分消融外多無獨立驗證，且 D-CIPHER 與 EnIGMA 皆存在負向消融案例（錯誤初始前提與簡單截斷反降成績）；任何壓縮模板都須把「未驗證假設」與「已實證事實（附 ref）」嚴格分欄，並遵守 [solver.md](../../../product/agents/solver.md) 規範，不把憑證、cookie 實值或候選明文寫入摘要與筆記。

## 6. 參考來源

- **本倉實碼與現行文件**：[agent.ts](../../../apps/launcher/src/agent.ts)、[solve.ts](../../../apps/launcher/src/solve.ts)、[model-stream.ts](../../../apps/launcher/src/model-stream.ts)、[memory.ts](../../../apps/launcher/src/memory.ts)、[exploration.ts](../../../apps/launcher/src/exploration.ts)、[solver.md](../../../product/agents/solver.md)、[執行與紀錄](../../development/run-lifecycle.md)、[四題能力落差分析](2026-12-29-minimal-agent-four-run-writeup-capability-gap-analysis.md)。
- **Pi SDK 1.11.0（本地依賴與上游）**：<https://github.com/earendil-works/pi>；本地檢視路徑 `node_modules/@earendil-works/pi-coding-agent/docs/compaction.md`、`node_modules/@earendil-works/pi-coding-agent/examples/extensions/custom-compaction.ts`、`node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/{compaction,utils}.js`、`node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts`。
- **歸檔開源調研**：`git show ff9d78ec^:docs/superpowers/analysis/2026-11-12-open-source-ctf-skill-survey.md`（歸檔紀錄見[歸檔索引](../../archive.md)）。
- **開源倉庫與論文**：
  - OpenCode：<https://github.com/anomalyco/opencode>（`packages/core/src/session/compaction.ts`）
  - OpenHands：<https://github.com/All-Hands-AI/OpenHands>（`software-agent-sdk` condenser）
  - BoxPwnr：<https://github.com/0ca/BoxPwnr>
  - Cybench：<https://github.com/andyzorigin/cybench>、<https://arxiv.org/html/2408.08926>
  - SWE-agent / EnIGMA：<https://github.com/SWE-agent/SWE-agent>、<https://arxiv.org/html/2409.16165v3>
  - VulnClaw：<https://github.com/Netw0rkNoob/VulnClaw>
  - PentestGPT：<https://github.com/GreyDGL/PentestGPT>、<https://arxiv.org/html/2308.06782>
  - hackingBuddyGPT：<https://github.com/ipa-lab/hackingBuddyGPT>
  - NYU CTF / D-CIPHER：<https://github.com/NYU-LLM-CTF/nyuctf_agents>、<https://arxiv.org/pdf/2502.10931>
