# 角色維度解題流程優化分析與開源對照（2026-12-04）

**狀態：已並入** [角色復核閉環與協調流程優化](../specs/2026-12-04-design-v1-role-review-and-coordination-closure.md)（第一批與第二批方案已轉入設計；`recovery-critic` 是否開放有界原件讀權〔C5〕與獨立角色消融保留為待驗證空白）。

## 0. 範圍、參與與證據口徑

- **範圍**：純離線工程模式，只分析解題實驗流程、角色權限邊界、狀態交接與邏輯閉環，不涉任何滲透利用技術、payload 或單題解法。
- **聯合核對**：主會話與 Codex GPT-6.2 Astra 獨立只讀核對工作樹 `63cee988`、角色定義檔（`product/opencode/agents/` 與 `opencode.json`）、宿主視圖與帳本實作（`apps/launcher/src/{workbook,control-service,progress-ledger}.ts`）、`r6–r17` 結構化 `progress.jsonl` 紀錄，以及倉庫既有審閱與開源調研文檔。
- **來源等級約定**：開源對照嚴格區分「已按原文核對」「文檔有記錄但未核對」「僅憑訓練知識」，未覆蓋項明列待核對一手來源。

---

## 第一階段：基於本專案實作與既有 run 的角色診斷與方案

### 1. 第一重點：`recovery-critic`

核對同題 `r6–r17` 共 12 次既有 run：11 次有 Critic 結構化意見，9 次至少記過一次 `redirect`；但 `r16`（Critic `1247` 後新增 `#158`、於 `1461` 停止）與 `r17`（Critic 2 `1788` 後新增 `#203`、於 `1867` 停止）暴露出「指得出問題，卻難以保證落實與收束」的五個結構缺口：

1. **「已復核」口徑僅靠全 run 時間戳，未綁定 `(challenge, reviewed_ids)`**
   - 位置：`apps/launcher/src/control-service.ts:589-607`、`apps/launcher/src/progress-ledger.ts:363-372`、`validateProgressNote`（`progress-ledger.ts:541-563`）。
   - 問題：`progress.note` 沒有 `challenge` 與 `reviewed_ids`；宿主只用全 run 最新一筆 Critic note 的 `seq` 清算未復核清單。同題只審條目 A 會連帶清掉更早未審的條目 B；多題並跑時審 A 題還會清空 B 題的 `unreviewed_refutations` 與 `pre_critic_refs`。
2. **「審查義務重、結構視野窄」的錯配**
   - 位置：`product/opencode/agents/recovery-critic.md:22-25`、`apps/launcher/src/workbook.ts:44-50, 181-186, 225-229`、`apps/launcher/src/control-service.ts:883`。
   - 問題：(a) Critic 完整列的 `text` 與 `scope` 被硬截斷到 120 字元；(b) `tested` 前提原文完全省略，導致「窄執行支撐寬否定」時看不到前提內容；(c) `activeEntries` 折疊掉 `supersedes` 來源，使 `facts → facts` 暗中收窄（如 `r17` `#185→#190`）不可見；(d) `control-service.ts` 未給 Critic 注入 `method_index`，卻要求它診斷 `capabilityGap: skill/reference`。
3. **跨次 Critic 缺少連續性與結構化必查項**
   - 位置：`apps/launcher/src/progress-ledger.ts:392`。
   - 問題：`progressDigest` 只回傳單一筆 `latestCritic`，且建議全部擠在單段自由文字 `nextAction`。`r17` Critic 1 提出的兩項要求被下游做一漏一後，Critic 2 無法直接看到上一任未結清的必查項。
4. **停滯訊號僅看參數重複，假警報與漏報並存**
   - 位置：`apps/launcher/src/progress-ledger.ts:312-326`。
   - 問題：`repeated()` 只按 `tool + argFingerprint` 分組。反覆修改同一腳本並重跑會產生假重複；改檔名跑 20 個探針卻持續得到相同失敗輸出，重複數反而是 0。
5. **條件式預准停止繞過新否定復核**
   - 證據：`r17` Critic 2 在 `redirect` 中附帶「若下一步無結果即可停止」，後續新增帶舊 ref 的 `#203` 仍被直接用來結束該題。

**對應方案（嚴守薄宿主，不做自然語言解析）：**
- **C1**：`progress.note` 增加選填 `challenge` 與 `reviewed_ids: number[]`；宿主按題目與明確審查 ID 計算 `unreviewed_refutations` 與 `pre_critic_refs`（舊無 `reviewed_ids` 格式維持按題目序號回退）。
- **C2**：補強 Critic 完整列結構化視野——保留 `supersedes_id`、為否定條目呈現精簡 `tested_premises`（陳述＋`ref_kinds`）、將 Critic 完整列單欄截斷放寬至 200 字元（維持總視圖 ≤ 8,000 字元）、並同步注入 `method_index`。
- **C3**：`progress.read` 新增按題目可辨識的 `criticHistory`（最近 4 筆），`progress.note` 增加選填 `required_checks`（最多 3 條短必查項）；角色契約禁止在 `redirect` 內預先批准條件式停止。
- **C4**：在 `progressDigest` 新增以結果雜湊為基準的 `stagnation` 訊號（同題連續相同 `(tool, outcomeFingerprint)` 次數、距上次工作簿或產物更新的執行次數、重複結果群組）。
- **C5（分歧與候選，未納入本批）**：是否開放運行期 Critic 對工作簿已引用 ref 做有界唯讀 `artifact.read`。Astra 認為現有證據尚不足以支持運行期擴權，主張先落 C1–C4 並於報告明示依據層級；主會話同意先做 C1–C4，將有界只讀已引用 ref 保留為後續單變量對照候選。

---

### 2. 第二重點：`coordinator`

結合 [Coordinator 角色檔去重審閱](2026-11-19-coordinator-role-audit.md)、[開源對照設計隱患審閱](2026-11-19-oss-latent-risk-review.md) 與 `r14–r17` 紀錄，確認五個流程問題：

1. **Critic `redirect` 未轉成可追蹤的工作簿問題**：Coordinator 擁有 `slot="questions"` 管理權，卻將 Critic 多項要求留在派單散文中，造成子項遺漏無人追蹤。
2. **「預設續接同會話」在核心前提被推翻時放大錨定**：常規修錯續接 `task_id` 有利省上下文，但 Critic 推翻核心假設後仍續接舊會話會背負大量舊推理慣性。
3. **停止判斷失準與角色檔膨脹**：`coordinator.md` 累計至 104 行／13.5 KB、停止規則散落 3 節且 4 處重複；仍以前幾輪整輪耗時估剩餘時間；3 次加字後最終報告仍曾與工作簿 open 狀態矛盾。
4. **背景長回合的決策盲區**：Solver 進入長背景回合後，中途陷入無進展迴圈或逼近尾段時限時父端無法介入，直到撞 deadline 才交回（見 [a1–a4 復盤](2026-11-06-alibaba-a1-a4-harness-findings.md) P0-1/P0-2）。
5. **角色檔仍假設下游一定主動更新舊條目**：實測 16/29 次後續 Solver 回合只增不取代，需要由派單顯式點名舊條目 ID 促請更新。

**對應方案：**
- **M1**：採納 Critic `redirect`／`required_checks` 時，逐項寫入工作簿 `questions`（一項一題），並逐 ID 追蹤關閉。
- **M2**：明定續接分流——前提未翻／局部除錯預設續接 `task_id`；Critic 推翻核心前提或要求換軸驗證時新建乾淨 Solver 會話。
- **M3**：套用去重審閱 A1–A5（去重與收攏停止規則）與 B1–B2（以「下一個具體判別步驟」評估 `remaining_min`、派單點名過時條目 ID），並明禁以先前條件式意見繞過非空 `unreviewed_refutations`。
- **M4**：`progress.md` 終態證據由宿主機械輸出現行 open 條目清單、歷史 `hypotheses.test` 寫入數與最新審查／決策 ID；Coordinator 最終報告只解釋停止理由與未知項，與宿主狀態衝突時保留差異對照。
- **M5**：將 Recon 已有的機械 `closure` 機制推廣至 `domain-solver`——當單次執行觸及可配置的「連續相同結果門檻」或「尾段保留時間線」時，宿主機械切換為 `closure`（暫禁探索工具、保留發布／工作簿／交回工具），強制把決策權還給 Coordinator。

---

### 3. 其餘角色（精要診斷與處置）

| 角色 | 確認問題／證據邊界 | 處置方向 |
|---|---|---|
| `domain-solver` | 後續回合多只增不取代；`facts→facts` 收窄未連帶更新上游假設；`r17` 離線復盤漏計已被取代的 2 筆 `hypotheses.test`（`#156`/`#166`）。 | 透過 M3 點名舊 ID、C2 外顯 `supersedes_id` 與 M4 分列歷史／現行 `test` 計數改善；角色契約明定收窄舊事實不等於反向全量證明。 |
| `recon` | 基線建立、材料發布與交回耗時混計；過早將未全量驗證的結構猜測寫入 `facts` 易錨定下游。 | `facts` 嚴限直接觀察之局部事實與 `scope`，未驗推測入 `hypotheses`/`questions`；報表分列三段耗時。 |
| `strategy` | 實質空殼：`opencode.json` 零受管工具、`control-service.ts` 零工作簿與 `method_index` 注入，`r6–r17` 0 次出場，與 Coordinator／Critic 職責重疊。 | 保留 9 角色配置契約以免牽動既有權限測試，但標為「暫置選用、預設不派發」；未來若啟用須先補唯讀工作簿注入。 |
| `reference` | `r6–r17` 僅 2 次出場且無工作簿注入；工作角色現已有自動 `skill_references` 送達通道。 | 維持低權重選用；評測時分開統計專人查詢、工作角色直讀與下游採用。 |
| `engineer`／`verifier`／`intake` | 契約乾淨；`r6–r17` 無候選未觸發前兩者；Intake 僅保證靜態快照。 | 保持 Verifier 嚴格獨立與 oracle-first 路徑；藉 M5 保住尾段打包／驗證時間窗；Intake 明確標註觀察時間與未知項。 |

---

## 第二階段：開源項目對照與架構取捨

| 開源項目／標準 | 來源等級 | 對第一階段方案的驗證或升級啟發 | 本專案取捨與不能照搬處 |
|---|---|---|---|
| **BreachWeave**（Observer 旁路監督、Idea/Memory 分離、Ralph-Loop 外置結束）與 **LuaN1aoAgent v2**（Supervisor/Projector） | 文檔有記錄但未核對（[開源調研 §7.8](2026-11-12-open-source-ctf-skill-survey.md#78-競賽產物騰訊雲智能滲透黑客松)） | 將「低成本連續軌道監控（停滯、過早停止、膨脹）」與「深度路線重審」分離，並把結束約束外置給系統狀態——直接把 **C4 + M5 + Critic** 串成完整分層。 | 不另起獨立 LLM Observer／異步 Projector 迴圈（違背原生多 Agent 與成本邊界）；LuaN1ao 為 AGPL-3.0，只取思想。 |
| **Reflexion**（結構化反思跨輪保留） | 已按原文核對（[arXiv:2303.11366](https://arxiv.org/abs/2303.11366) 摘要） | 支持 **C3（`criticHistory`）**：把先前審查意見與後續新證據分開留存供後續輪次核對。 | 禁止將單題反思跨獨立 run 帶入下一次評測（防評測污染）。 |
| **VulnClaw**（原文＋預覽兩層證據、`same_as` 去重、stall guard、`NO_PATH` 閘門） | 文檔有記錄但未核對（[開源調研 §7.1](2026-11-12-open-source-ctf-skill-survey.md#71-vulnclaw)；僅 `resolver.py` 已按原文核對） | `same_as` 輸出雜湊去重直接升級 **C4**；兩層證據與按需回查提供 **C5** 未來實驗藍本；`NO_PATH` 閘門呼應未復核新否定不提前收尾。 | 不搬關鍵字打分路由（`resolver.py`）；宿主不做語義「高信號錨點」判斷，只看機械 ID／seq／雜湊。 |
| **PentestGPT**（PTT 外顯任務樹與結構校驗） | 已按原文核對（[開源調研 §3、§8.4](2026-11-12-open-source-ctf-skill-survey.md#3-pentestgpt)） | 有消融證據（去狀態管理後子任務完成率降至 53.6%），支持 **M1** 把 Critic 必查項外顯為工作簿 `questions` 節點。 | 不另建第二套任務樹或獨立 Planner 服務，直接復用工作簿。 |
| **D-CIPHER**（Planner/Executor + auto-prompter 負向消融）與 **hackingBuddyGPT**（無記憶 Executor） | D-CIPHER 摘要已按原文核對（[arXiv:2502.10931](https://arxiv.org/abs/2502.10931)）；其餘文檔有記錄但未核對（[調研 §2、§7.2](2026-11-12-open-source-ctf-skill-survey.md#2-nyu-ctf-bench-的-agent-與-d-cipher)） | D-CIPHER 消融證實上游錯誤前提會誤導 Planner（去 auto-prompter 後 Claude 3.5 反升 19%→22%）；hackingBuddyGPT 無記憶 Executor 支持 **M2（前提被推翻時新建乾淨 Solver 會話）**。 | 不改成每輪強制清空 Solver（常規除錯續接保留檔案與 Skill 上下文成本更低）。 |
| **Cairn**（Fact/Intent/Hint 黑板）與 **CHYing-agent**（工具隔離復盤） | 文檔有記錄但未核對（[開源調研 §7.8](2026-11-12-open-source-ctf-skill-survey.md#78-競賽產物騰訊雲智能滲透黑客松)） | Cairn 驗證「多角色≠更強」，支持暫置空殼 `strategy`；CHYing-agent 驗證協調者持有執行工具會破壞委派，支持維持 Coordinator／Critic 零執行權。 | 不取消固定角色（須保 Verifier 獨立性與可信完成邊界）；Cairn 為 AGPL-3.0。 |
| **EnIGMA**（截斷摘要負向消融）、**W3C PROV-DM §5.3**、**Cybench** | 已按原文核對（[調研 §1](2026-11-12-open-source-ctf-skill-survey.md#1-enigmaswe-agent-的-ctf-模式)、[PROV-DM](https://www.w3.org/TR/prov-dm/#component3)、[Cybench](https://arxiv.org/abs/2408.08926)） | EnIGMA 說明硬截斷有害（支持 **C2**）；PROV-DM 支持 **C1** 以顯式歸屬關係取代時間鄰近推算；Cybench 支持分層報告（來源／交付／可追溯審查／權威回執）。 | 不在宿主引入獨立 LLM 摘要迴圈。 |

### 未覆蓋空白與待核對一手來源
1. **運行期 Critic 有界讀取已引用 artifact（C5）是否優於純結構化工作簿**：現有調研未覆蓋；待核對一手來源為 VulnClaw `AgentState.evidence`／`evidence_view` 讀取邊界與 BreachWeave Observer 實作。
2. **同等預算下，獨立 Critic／Strategy／Reference 相對「Coordinator＋機械停滯訊號」的淨解題率消融**：現有開源競賽項目缺少單角色消融，只能由本專案配對批次驗證。
