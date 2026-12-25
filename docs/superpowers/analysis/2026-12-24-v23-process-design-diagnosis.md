# 2026-12-24 V23 wee1 流程設計診斷：方向狀態、判別力與監督觸發

**狀態：現行（2026-12-24）。** 本檔為純離線工程模式復盤，只沉澱一次未解 run 的結構化訊號、流程設計缺口與開源對照；不記錄 flag、解法、payload、利用鏈、端點、偏移或可重放步驟，不寫入單題必測路線，永不注入產品運行上下文。逐輪事實索引見 [local-challenges.md](../../local-challenges.md)，方法論見 [未解題診斷與能力缺口復盤手冊](../../unsolved-challenge-diagnosis-playbook.md)。

---

## 0. 範圍、證據與口徑

- **對象：** 批次 `eval-v23-web-20261224-ac5a1bc0-wee1-45m`（倉庫外 `~/Documents/pentest-agent-run-data/`）中 wee1 的 run；commit `312b79e`、OpenCode `2.5.1`、`volcano-plan/volcengine/deepseek-v4.1-flash`、45 分／3M、2 並發。
- **讀取範圍：** `state/run.json`、`progress.md`、`progress.jsonl`（結構化欄位）、`evidence/control-audit.json`、`model-calls.json`、`http-ledger.json`、`sessions.json`、`publications.json`、`tool-image.json`、`task-executions.json`（結構化欄位）、批次 `run-status.json`／`batch-meta.json`／`configs/*.json`。`state/jobs/**` 只做檔案數與位元組統計，不讀內容。
- **題目自帶材料：** 依使用者指示另讀 `instruction.md` 與 `solution/solve.sh` 註解中的 writeup，**僅作結構層對照**（§3）；未讀 `evidence/messages-*.json`、未讀題目附件、未讀工具原始輸出。
- **獨立只讀審查（12 項主張）：** 10 項確認；1 項部分修正（模型在途時間由 2,654 s 修正為約 2,570 s，因並行子會話有重疊）；1 項時序修正（兩筆 `refuted` 寫在唯一一次 critic 派發之前約 17–20 s，而非之後）；另補 1 筆漏記的拒絕（`tool.before` read path）。
- **結論邊界：** n=1、模型輸出有隨機性、該題從未有 accepted 提交（judge 一致性 `unknown`）。本檔能證明宿主事實與流程缺口，不能證明任何修復的解題收益。

## 1. 結論摘要

**核心問題：方向只存在於會被壓縮的上下文裡，紀律只寫在提示詞裡，宿主機械層只握有預算與狀態；所有會打斷長跑的閘門都是 opt-in，且這一輪全部未設。** 結果是一條沒有岔路、沒有路標、沒有回頭機制的路線，無論方向對錯都會走滿 45 分鐘。

| # | 子問題 | 可機械觀測訊號 |
| --- | --- | --- |
| 1 | 沒有「方向」的一級結構 | 45 分鐘 `hypotheses` 1 條（40.8 分才寫）、`invalidates` 0 次、`questions` 經 `supersedes` 摺疊為 1 條 |
| 2 | 選下一步的規則沒有機械落點 | 角色檔已要求「每微輪 open 假設＋最小判別實驗」「每 4–6 次有效實驗寫入」「依 `method_index` 用 `skill`」；實測 1 條假設、前 15.1 分 0 寫入、0 次 `skill`、0 個判別實驗 |
| 3 | 監督者只在子會話交回或已配置訊號時才動 | 單一 solver execution 41.3 分；coordinator 閒置約 40 分；`hostRounds=0`；唯一 critic 於 43.1 分派發、114 s 後被 deadline 截斷、0 交付 |
| 4 | 沒有「判別力」這個量 | 87 個 job 指紋全不同（既有停滯偵測即使開啟也不觸發）；對目標實測 6 次、最後一次 17.2 分，其後約 27.8 分鐘零實測 |

## 2. 終態與時間線（宿主事實）

| 項目 | 事實 | 來源 |
| --- | --- | --- |
| 終態 | `stopReason=endReason=deadline`（seq 1752，2,700,037 ms）、`status=failed`、階段 `no_candidate`；candidate／verification／completion／submission 全 0 | `state/run.json`、`progress.md` |
| 模型呼叫 | 163 次 admitted；162 completed、1 `deadline_exceeded`（最後一次 critic 呼叫）；`failedCalls=0`、`providerErrorCounts={}`、`targetUnreachable={}`、`warnings=[]` | `state/run.json`、`evidence/model-calls.json` |
| Token | 1,904,808（`lowerBound=true`）／3,000,000；input 1,491,682、output 64,794、reasoning 348,332 | `state/run.json` |
| 時間去向 | 模型在途時間約 2,570 s／2,700 s（95.2%）；domain-solver 2,402 s、coordinator 47 s、static-analyst 92 s、recovery-critic 113 s | `evidence/model-calls.json` |
| 執行結構 | 第一段 solver execution 8.9 s→2,484.8 s（41.3 分、129 次呼叫）；resume 9 次（2,505–2,576 s）；`hostRounds=0`；coordinator 10 次呼叫，105.7 s→2,485.1 s 之間無動作 | `progress.jsonl`、`evidence/task-executions.json` |
| 壓縮 | 4 次（admitNo 66／77／99／113；壓縮呼叫約 359／908／1,545／2,095 s，壓縮後首次呼叫約 390／933／1,599／2,130 s）；promptTokens 由 184.5K–212.2K 降至 45.4K–60.1K；context 上限 262,144；壓力警告峰值 0.809 < 0.85，從未觸發 | `evidence/model-calls.json`、`evidence/control-audit.json` |
| 回合分類 | 109 回合發出新指令（1,929 s）、15 回合只發重複指令（268 s）、8 回合無動作（51 s，含 2 次被拒的 `recon.note`）、4 次宿主壓縮呼叫（146 s） | `progress.jsonl` |
| 工具 | 87 次 `job.run`（指紋全不同；stdout 合計 285 KB、中位數 1.4 KB、7 次 ≥8 KB）；讀檔 53 次／26 個不同路徑（27 次重讀）；17 個讀檔產物各約 16–33 KB | `progress.jsonl`、`evidence/publications.json` |
| 對目標實測 | 3 次 `http.request`（482–688 s）＋3 次 job 內 HTTP 回應（最後約 1,033 s ≈ 17.2 分） | `evidence/http-ledger.json`、`state/jobs/**`（只計數） |
| 工作簿 | 21 筆；第一筆 seq 802 @906.7 s；四簇（907／2,055–2,094／2,437–2,478／2,554–2,569 s）；終態 facts 14、questions open 1、refuted 2、`hypotheses_test_writes=1`、candidate 0、`unreviewed_refutations=2` | `progress.jsonl`、`progress.md` |
| 唯一假設 | seq 1523 @2,447 s 寫入（帶 `test`／`prediction`），seq 1655／1663 @2,565–2,569 s 推翻 → 約 2 分鐘 | `progress.jsonl` |
| 監督 | 唯一 critic 派發 seq 1678 @2,586 s（剩 114 s）；4 次呼叫，最後一次被截斷；`notes=0`；6 次 `artifact.read` 成功、3 次被拒 | `progress.jsonl`、`evidence/task-executions.json` |
| 拒絕 | 12 筆（9 筆 `tool.execute`、1 筆 `tool.before` read path、2 筆收尾殘留） | `progress.jsonl`、`evidence/control-audit.json` |
| 知識 | 離線候選為 `misc-forensics-analysis`（reason `magic_zip`）；派發時送 3 個參考檔（21,488 B）給 solver 與 static-analyst；resume（2,505 s）送 2 個逆向參考檔；solver 全程 0 次 `skill`、0 次讀參考檔；funnel `delivered=5`、`read=1`、`suggested=1`、`suggestedRead=0` | `evidence/control-audit.json` |
| 設定 | profile 未設 `solverClosure*`、`solverStagnationThreshold`、`solverCheckpoint*`、`heavyReasoning*`、`minDispatchRemainingMs`（走預設 60,000 ms）；授權範圍文字為「V21 profile with stop gate keys removed」；`stagnationMode` 已設但無門檻，15 組重複指紋的計數全為 0 | 批次 `configs/wee1.profile.json`、`batch-meta.json`、[run-lifecycle.ts](../../../apps/launcher/src/run-lifecycle.ts) |
| 環境 | 工具映像無非 x86 的 user-mode 模擬器；solver 未嘗試執行該元件（job 輸出中 `Exec format error` 0 檔） | `evidence/tool-image.json`、`state/jobs/**`（只計數） |
| 對照 | 同批 ac5a1bc0 以 81 次呼叫、約 6.5 分、1 次提交解出；12-19 V17 同題為 26.3 分／224 calls／866K tokens／job 64 上限耗盡／`finish=length` 35 次／提前收束 | 批次 `run-status.json`、[2026-12-19 批次診斷](2026-12-19-unsolved-web-batch-diagnosis-and-optimization-directions.md) |

跨輪比較僅用於說明失敗形態的移動（輸出截斷與配額 → 單一長 execution 的牆鐘耗盡），兩輪時限與閘門不同，不作模型能力排序。

## 3. 與題目自帶 writeup 的結構對照

只記結構，不記原語、步驟或順序：

- writeup 的結構是**兩階段**：第一階段在服務層取得執行環境，第二階段才跨到 flag 所在層；且第二階段**不依賴** solver 鎖定的那個受狀態閘門保護的原生元件功能。
- 本輪的結構是**單階段**：15.1 分寫下的框架問題（如何滿足該閘門）在約 30 分鐘內被三度 `supersedes`（seq 1241／1531／1626），框架本身從未重新推導。
- 揭示執行環境的兩個檔案（啟動腳本、建置腳本）在 21 s 已讀過（建置腳本於 2,314 s 再讀一次），從未進入工作簿或任何方向。結構化文字欄位中與執行環境、跨層、鏈式推理相關的關鍵詞命中數為 0；工作簿文字於 `progress.jsonl` 截斷為 200 字，掃描有界限。
- **邊界：** writeup 是一條路徑，不代表唯一路徑；「走偏」是相對於它的結構判斷。本檔不記錄該路徑的內容，也不把它轉成任何必測路線。

## 4. 核心問題拆解

### 4.1 方向沒有落點

工作簿有 `facts`／`hypotheses`／`refuted`／`questions`／`candidate` 五個 slot，但方向類條目在整輪幾乎不存在：`hypotheses` 1 條、`invalidates` 0 次、`questions` 被 `supersedes` 摺疊成最後 1 條。方向因此只活在 solver 的上下文，而上下文被壓縮 4 次；壓縮後的摘要性質是「接續」而非「重估」，實測表現為 27 次重讀同一批檔案（讀檔 53 次／26 個不同路徑）。

### 4.2 紀律沒有機械投影

[domain-solver.md](../../../product/opencode/agents/domain-solver.md) 已寫明每微輪要「open 假設寫 `test` 與 `prediction` → 能區分各解釋的最小實驗」、「首輪盡早做最小實測」、「每 4–6 次有效實驗或換路、重型構造前先寫入」、「依 `method_index` 用 `skill` 載入方法」、「單一路線耗用過半剩餘 job 或久無進展時交回」。實測與此相反：1 條假設、0 次 `skill`、0 個判別實驗；已結算實驗 90 次（87 次 `job.run`＋3 次 `http.request`），其中第一筆工作簿寫入（906.7 s）之前有 39 次、906.7 s→2,054.6 s 之間有 28 次皆零寫入。宿主端既不投影「距上次方向更新多久」，也不檢查任何一條；「過半剩餘 job」在 job 無上限時不可達，「久無進展」沒有機械定義。

### 4.3 監督者沒有觸發

[coordinator.md](../../../product/opencode/agents/coordinator.md) 寫了「首輪耗過半資源且受阻時早期分流」與「派 Solver 做未做過且判別力最高的一步」，但兩者都沒有宿主事件可落：coordinator 只在子會話完成時醒來，而唯一的子會話跑了 41.3 分鐘；`hostRounds=0` 使回合邏輯從未啟動。Critic 的觸發條件（`stagnation`、已升級 closure、連續交回無新條目）在本輪全部不存在，於是 critic 在 43.1 分才派發、114 s 後被截斷、`notes=0`。static-analyst 於 102.6 s 交回後，coordinator 當輪 `finish=stop` 且無工具呼叫，該結果未進入 solver。

### 4.4 沒有判別力

87 個 job 全部是靜態查詢（stdout 中位數 1.4 KB），在競爭解釋下都會回傳同樣的靜態事實；對目標的實測在 17.2 分後歸零。既有停滯偵測只認「連續相同 `(tool, outcomeFingerprint)`」，而 87 個 job 指紋全不同，因此**即使開啟也不會觸發**——這一輪的病灶不是重複，而是「不重複但沒有判別力」。唯一被寫成可證偽形式的假設在 40.8 分寫下、42.8 分即被推翻（約 2 分鐘），而推翻所需的資訊在 5–10 分鐘讀過的檔案裡已具備。

## 5. 成因鏈

1. **架構層：** 宿主擁有狀態、預算與證據，但「下一步」完全交給模型；模型的分支狀態放在上下文；自動壓縮只留摘要 → 方向無法累積，也無法被審查。
2. **機械層：** 節奏閘門（`solverStagnationThreshold`、`solverClosure*`、V22 `solverCheckpoint*`、`heavyReasoning*`）皆為 opt-in，本輪全部未設；`minDispatchRemainingMs` 走預設 60 s，critic 派發時剩 114 s、實際需要約 113 s 且最後一次呼叫即佔 61 s，未被擋下。相關機制說明見 [V22 設計](../specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md) 與 [重構後瓶頸復查](2026-12-23-post-refactor-bottleneck-recheck.md)。
3. **提示詞層：** 紀律寫對了，但沒有投影、沒有檢查、沒有後果；`product/opencode/agents/*.md` 內沒有「方法家族／多路線並存／波次／轉向」的結構，`strategy.md` 角色已停用。
4. **輸入層：** 題面淨化是既定設計（[E 最小版 §題面淨化](../specs/2026-10-23-design-v1-e-intake-minimal.md)，實作於 [alibaba-batch-config.py](../../../tests/manual/alibaba-batch-config.py) 的 `sanitize_statement()`），目的是剝離第三方評測框架的 agent 提示包裝。本輪輸入 1,806 B 對原文約 12 KB，被移除的 1 段開頭提示與 7 個區段中，同時包含方法層指引（不要固著單一方向、維護方法家族清冊、維持多條互斥路線、放棄前至少窮盡三個家族），而產品資產內沒有等價替代。包裝文字確實與宿主契約衝突，移除本身正確；這是該設計的副作用，不是實作缺陷。
5. **環境層：** 工具映像無非 x86 user-mode 模擬器，最後一哩只能靜態推理；相關逆向參考檔在 42.5 分才送達，派發時送的是被 `magic_zip` 規則導向的取證參考檔（[offline-knowledge-guidance.ts](../../../apps/launcher/src/offline-knowledge-guidance.ts)、[skill-delivery.ts](../../../apps/launcher/src/control/skill-delivery.ts)）。
6. **結果：** 45 分鐘、1.9M tokens、163 次呼叫、0 候選、0 提交；`unreviewed_refutations=2` 是 deadline 截斷的產物，不是提前收束。

## 6. 開源對照

以下多數引自倉庫既有調研 [開源 CTF 解題 agent 的方法知識組織](2026-11-12-open-source-ctf-skill-survey.md) 與 [開源對照與併發重估](2026-12-17-oss-ctf-agent-concurrency-and-ah-reassessment.md)，未實跑；門檻與消融數字以該調研與公開文件為準。

| 機制 | 來源 | 本輪對照 |
| --- | --- | --- |
| 外顯狀態＋由它選下一步 | PentestGPT：Reasoning 維護任務樹，更新只允許葉節點變動 | 去掉 Reasoning 只完成 53.6% 子任務；本輪方向只存在於上下文 |
| 常駐 planner＋無記憶 executor＋四種上限 | hackingBuddyGPT | 本輪單一 execution 41.3 分，coordinator 未常駐 |
| 事實／方向分離的黑板 | Cairn（`Fact`／`Intent`／`Hint`；任務由圖的當前狀態生成） | 本輪 14 條 facts、1 條 hypothesis、0 次 `invalidates` |
| 旁路 Observer＋Idea／Memory 分層＋多 Solver 並行 | BreachWeave | 本輪 critic 需等交回才派，且被 deadline 截斷 |
| 熱路徑 Supervisor＋非同步 Projector | LuaN1ao v2 | 本輪無任何旁路監督 |
| 證據兩層＋stall guard＋FINAL／NO_PATH 閘門 | VulnClaw（連續多輪只翻證據即觸發） | 本輪正是「只翻證據」形態，但宿主無對應訊號 |
| 極小上下文＋固定五欄（含 Plan and Status） | Cybench（記憶只留初始 prompt＋最近 3 組） | 該調研記錄 unguided 成功者幾乎都是 11 分鐘內首解的題；本輪為 262K 上下文＋自動壓縮 |
| 帶試錯過程的 demonstration | EnIGMA | 消融最大項（−6.2 個百分點）；有工具時平均 11.5 輪解出 |
| 現場生成的初始提示 | D-CIPHER auto-prompter | 在 pwn 上反而有害（19.0%→22.0%）：錯誤的初始結論會被後續角色繼承 |
| 重複／獨白／交替的機械偵測 | OpenHands SDK StuckDetector（預設開啟；同 action＋observation ≥4、同 action 連錯 ≥3、獨白 ≥3、交替 ≥6、context 錯誤迴圈 ≥10） | 只覆蓋「重複」，不覆蓋「無判別力」；本輪 87 個 job 指紋全不同 |
| 定期重規劃 | smolagents `planning_interval`（第 1 步先寫計畫，之後每 N 步重規劃） | 對應 V22 checkpoint，本輪未開 |
| 觸發／遵守／解題三層評測 | ljagiello/ctf-skills（routing 門檻、rules 正反例、solve 只比較） | 本輪 `skill` 0 次；「載入後是否遵守」無量測 |

外部旁證（同一調研）：skill 調用本身不可靠——Vercel 評測中 56% 的 case 從未調用 skill，常駐索引 100%、skill 最高 79%；一個小樣本裡純 skill 調用率 6%、加 hook 後 66%。這支持「把關鍵規則做成宿主機械訊號」而非只寫在提示詞。

## 7. 修復分層候選（未實作；各自需規格與驗收）

> 進度（2026-12-24）：§7.1 的 1（方向修訂史可見）與 2（判別力相關的 HTTP 呼叫後 job 事實）、以及 §7.1 的 3 中「always-on 進度節奏投影」已由 [V25 設計規格](../specs/2026-12-24-design-v25-direction-revisions-and-progress-cadence.md) 實作（`state.cadence`、`direction_revisions`、`jobsSinceLastHttpCall`）；[V26 規格](../specs/2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md) 再補 hypothesis 節奏、Coordinator／Critic 每題 live 方向計數與交回顯示；[V26.2 規格](../specs/2026-12-24-design-v26-2-first-turn-half-elapsed-fact.md) 補首輪剩餘牆鐘過半且無候選的唯讀事實投影（2b）；[V26.3 規格](../specs/2026-12-24-design-v26-3-online-zip-guidance.md) 修正線上目標下單一普通 ZIP 的離線取證候選誤配；[V26.4 規格](../specs/2026-12-24-design-v26-4-long-soft-eval-tier.md) 新增明選 long-soft 評估組（軟檢查點提醒鍵與 minDispatchRemainingMs 180000，不改產品預設與舊組）；[V26.5 規格](../specs/2026-12-24-design-v26-5-tool-inventory-qemu-probes.md) 修正工具映像盤點對非 x86 qemu-user 模擬器的可選探測、摘要與三層區分（舊映像未重建）。[V32 規格](../specs/2026-12-25-design-v32-direction-primitives-and-stagnation-signal.md) 再提供工作簿缺原語欄位、對應的方向計數與跨 execution 停滯訊號，停損與有效實驗判定仍未做。真實模型收益未驗證。§7.1 的 3 其餘部分（停損閘門預設開啟、首輪過半喚醒 coordinator、`minDispatchRemainingMs` 調值）、§7.1 的 4（旁路 Observer）、§7.2 角色契約文字與 §7.3 通用方法資產仍為候選，未實作。

### 7.1 宿主機械層

1. **方向升為一級結構並與事實分開呈現。** `hypotheses` 需帶 `test`／`prediction`；`questions` 的 `supersedes` 鏈保留並對 critic／coordinator 可見；投影「目前有幾條互斥方向、各自缺什麼原語」。驗收：無模型契約測試（投影欄位、摺疊規則、critic 視圖）。邊界：不改模型判斷內容，宿主不判斷方向是否正確。
2. **新增「判別力」投影與停損。** 每個已結算實驗帶宿主事實（是否對目標實測、是否為新指令）與模型宣告（能否區分競爭解釋）；連續 N 個非判別實驗且方向未更新時發機械訊號。驗收：合成 run 的契約測試。邊界：門檻需以多 run 校準，n=1 不足以定值。
3. **節奏閘門改為預設開啟**，並把「首輪耗用過半預算」做成宿主事件以喚醒 coordinator；`minDispatchRemainingMs` 需足以完成一次 critic 復核。驗收：無模型契約測試＋既有 replay。邊界：檢查點只改變交接時機，不保證解題收益；本輪若在約 6.5 分（第一次壓縮、當時工作簿為空）交回，是否有利未知。
4. **監督者旁路化。** 讓 critic 能在不等待交回的情況下只讀最近幾輪軌跡並給輕量糾偏。驗收：無模型契約測試。邊界：需守住唯讀、去敏與不接管執行的既有契約。

### 7.2 角色契約

1. **每微輪更新方向欄位**，交回時交回方向清單與各自缺的原語，而非單一 question。
2. **初始前提標來源並可被推翻**，`invalidates` 需實際使用。
3. **量測「載入後是否遵守」**（`skill` 與參考檔），與既有 knowledge funnel 的 delivered→read 併列。

驗收：角色檔契約測試＋rules 層正反例；行為收益需授權 run。

### 7.3 通用方法資產（不得帶單題指紋）

1. **環境與原語先行**的方法卡：先盤點執行環境與可得原語、各原語解鎖什麼，再選路線。與 [domain-solver.md](../../../product/opencode/agents/domain-solver.md) 既有的「取得原語時先盤點消費點」同向。
2. **多階段題的通用提醒**：先確認能否取得執行環境，再決定是否深入單一元件。

驗收：無模型契約測試（不得出現題名、套件名、端點、指令暫存器或目標路由）。

## 8. 紅線自檢與未驗證

1. **寫死派單：** 無。§3 只記結構差異並明寫不轉成必測路線；§7 全部為跨題通用機制。
2. **通用資產過擬合：** 無。全文不含題名以外的類別名、方法名、套件名、指令暫存器或目標路由；§3 不記原語與步驟。
3. **`seq` 時序一致性：** 因果敘述均以 `progress.jsonl`／`control-audit.json` 的 `seq` 核對（第一筆工作簿 seq 802、假設 seq 1523、推翻 seq 1655／1663、critic 派發 seq 1678、終態 seq 1752）；獨立審查已修正一項時序描述。
4. **混淆變量與零候選過度推論：** 已列時限、閘門、並發與對照組；不推論「只差一步」「再多幾分鐘即可解出」或模型能力排序。
5. **文檔殘留與日期：** 單一日期、單一狀態行，無過時修復清單。

**未驗證：** 任何修復的解題收益；`minDispatchRemainingMs` 與判別力門檻的合適值；檢查點在空工作簿時的交回效果；被移除的題面方法指引若保留是否會改變行為；參考檔若在首輪送達是否會被讀取。

## 9. 來源

- 本輪 run：`~/Documents/pentest-agent-run-data/eval-v23-web-20261224-ac5a1bc0-wee1-45m/runs/run_b7f36a81-b317-483e-ac21-5610176e1593/`（倉庫外，唯讀）
- [未解題診斷與能力缺口復盤手冊](../../unsolved-challenge-diagnosis-playbook.md)、[local-challenges.md](../../local-challenges.md)
- [2026-12-19 V17 批次未解題診斷](2026-12-19-unsolved-web-batch-diagnosis-and-optimization-directions.md)、[2026-12-21 V18 ezbean 診斷](2026-12-21-v18-ezbean-unsolved-diagnosis.md)、[2026-12-23 重構後瓶頸復查](2026-12-23-post-refactor-bottleneck-recheck.md)
- [開源 CTF 解題 agent 的方法知識組織](2026-11-12-open-source-ctf-skill-survey.md)、[開源對照與併發重估](2026-12-17-oss-ctf-agent-concurrency-and-ah-reassessment.md)
- [V22 子會話歸屬檢查點與回呼觀測](../specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md)、[V23 控制服務狀態歸屬](../specs/2026-12-23-design-v23-control-service-state-ownership.md)、[E 最小版](../specs/2026-10-23-design-v1-e-intake-minimal.md)
- 程式：[run-lifecycle.ts](../../../apps/launcher/src/run-lifecycle.ts)、[offline-knowledge-guidance.ts](../../../apps/launcher/src/offline-knowledge-guidance.ts)、[skill-delivery.ts](../../../apps/launcher/src/control/skill-delivery.ts)、[episode-learning.ts](../../../apps/launcher/src/episode-learning.ts)、[alibaba-batch-config.py](../../../tests/manual/alibaba-batch-config.py)
- 角色檔（產品運行資產，僅作資料核對）：[domain-solver.md](../../../product/opencode/agents/domain-solver.md)、[coordinator.md](../../../product/opencode/agents/coordinator.md)、[recovery-critic.md](../../../product/opencode/agents/recovery-critic.md)
