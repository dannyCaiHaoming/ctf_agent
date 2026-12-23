# 未解題診斷與能力缺口復盤手冊（積累式）

**狀態：現行（積累式工程手冊）。**

> 本手冊為純離線工程模式復盤方法論，**永不注入產品運行上下文**；不記錄題解、payload、利用鏈、目標位址、憑證或可直接重放樣本。涉及具體題面、附件或目標的深查，仍須依倉庫規範在獨立「實驗模式」會話處理；本檔只沉澱結構化訊號、排查流程與跨題通用能力缺口，後續遇到未解題時可持續追加。與題目逐輪記錄的索引關係見[逐題題解分析](superpowers/analysis/2026-11-26-ctf-challenge-analyses.md)。

---

## 1. 五步診斷流程（先結構後機制，防止事後歸因偏差）

復盤未解題時，固定按以下五步由外而內核對，避免先入為主歸因模型或把單題解法漏寫回通用資產：

1. **步驟 1 — 結構化終態與時間線初篩**
   - 先讀 `metadata.json`、`progress.md`（尤其是「終態證據」與「工作簿出口」計數）、`progress.jsonl`（篩 `seq`／`op`／`role`／`tokens`、`workbook.entry`、`tested_non_exec`、`unreviewed_refutations`）與 `run-report.md` 摘要；**不整段讀入原始 transcript**。
   - 先排除外圍硬邊界：環境供給缺口（缺依賴／映像組件）、工具契約或沙箱限制（`harness_contract`）、授權與網路 `scope`、預算／deadline 截斷或執行期中斷；以上未排除前，不急於定性為推理或知識問題。
2. **步驟 2 — 還原真實時序與證據出處**
   - 用 `seq` 逐一交叉核對模型自述與宿主事實，重點查三個時序／出處斷裂點：
     1. **掃描／實驗 `seq` vs 讀碼／反組譯 `seq`**：確認引用於否定結論的掃描或枚舉是否寫於新讀碼或 Critic 復核**之前**（防把舊前提下的掃描當作讀碼後重掃）。
     2. **`tested` 前提與 `evidence_refs` 出處類型**：核對標為 `tested` 的前提是否真有對應的 `http`／`job` 執行紀錄，還是僅引用靜態讀檔（`file`）、源碼／文件註解或歷史經驗。
     3. **Critic 最後復核對象 vs 停止時依據**：比對最後一次 `recovery-critic` `progress.note` 的 `seq`（與其審視的條目 id）與停止前最新生效的否定條目 id／`seq`，確認停止時依賴的否定是否曾經過 Critic 復核。
3. **步驟 3 — 跨 run／跨題對照先排混淆變量**
   - 比較同題多輪或跨模型對照時，先並列運行條件：時限（例如 30 分 vs 60 分）、Critic 是否介入及介入時間、參考檔送達時點與載入觸發方式、以及是否改派過 `reference` 等輔助角色。
   - 不同時限、有無 Critic 或流程階段不同的 run，不得直接寫成模型能力排序；`0` 候選、提前停止的 run 不能反推「只剩唯一問題」或宣稱「只要修這一項就能解出完整鏈」（未抵達的構造與外送階段仍屬未實測）。
4. **步驟 4 — 主張升級與交回邊界的五維能力檢核**
   - 在主張由「局部觀察／單輪探索」升級為「通用規則／否定結論／停止決策」的轉換點，逐項檢核以下五個高發通用能力缺口（對應 [主張升級、證據出處與終態復核](superpowers/specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md)），同時複查既有缺口（供給／契約、知識送達、未測即否定、回寫與 `answered` 過寬）：
     - **Gap 1 觀察／讀碼覆蓋範圍膨脹**：是否把局部比較規則或單一分支檢查，直接外推成全量／全鏈／全入口都會被檢？
     - **Gap 2 非判別實驗當獨立確認**：所執行的探針在競爭模型下是否產生相同結果（如淺層失敗、盲 sink 的 404、張力條件相同的對照），卻未在假設上事先寫明區分預測？
     - **Gap 3 `tested` 前提與實際執行脫節**：是否未經對應執行（`http`／`job`）或僅以較窄範圍的執行，支撐範圍更廣的 `tested` 結論？
     - **Gap 4 掃描廣度遮蔽過濾謂詞與時序**：全量掃描「零命中」是否依賴未經核實的腳本篩選條件，或沿用了實作讀碼／Critic 復核之前的舊掃描？
     - **Gap 5 舊主張已審但以未審新主張終止**：Critic 復核舊條目並觸發新方向後，Solver 寫出全新否定條目即耗盡路線並由 Coordinator 提前收尾，而該新否定從未進過 Critic 視野。
5. **步驟 5 — 獨立第二視角審計與修復分層**
   - 決定修復落點前，先依 §1.1 判斷阻塞是否來自 harness 自身的舊設計；若是，先完成根源審查，再套用下面的分層順序。
   - 重要歸因交由只讀獨立審查核對四項：時間線 `seq` 保真度、宣稱證據邊界、通用機制缺口與單題過擬合的劃界、以及是否存在題後答案外洩。
   - 決定修復落點時依優先順序分層：**宿主機械呈現與時序／出處訊號 → 工作簿結構與角色契約 → 通用方法資產（嚴禁單題指紋）**；若位置已有同義規則且多次失效，不再原地疊加提示詞（依 `AGENTS.md` 與既有設計結論）。

### 1.1 根源審查訊號：何時不該繼續修補

上述五步找出「哪裡卡住」，本節判斷「卡住的機制本身是否還該存在」。出現下列任一訊號時，依 [開發手冊 §4 Step 0](multi-model-arch-dev-workflow.md#step-0根源審查先決定該不該修這個機制再決定怎麼修) 做完整根源審查，再決定保留、改寫、取代或移除：

| 可觀察訊號 | 可能代表什麼 | 先查什麼 |
| --- | --- | --- |
| 同一終態或失敗訊號跨多個 `HEAD` 重複出現，期間已修過 | 補丁沒有改變造成問題的預設行為 | 列出每次補丁改變的是預設行為，還是只增加檢查與紀錄 |
| 閘門或要求被滿足，但其後沒有新的 `http`／`job` 執行 | 閘門檢查的是紀錄，不是實際工作 | 用 `seq` 核對閘門前後的已結算實驗 |
| 為解決此問題新增的機制在 run 中觸發 0 次 | 機制放錯層級，或觸發條件不涵蓋這種執行形態；也可能只是未曝露 | 確認壓力條件是否出現過，再查觸發點位於根會話還是子 execution |
| 宿主判定為 `unknown`／失敗，但原始事件顯示正常交付 | 判定規則依賴的引擎行為已改變 | 用脫敏事件序列對照規則引入時的前提 |
| 長跑 profile 必須關閉某項保護才能運作 | 保護的代價或粒度不適合現在的執行長度 | 查該保護引入時的時限、會話長度與上下文條件 |

每個訊號都有其他解釋，只用來啟動審查，不能單獨當作結論。單題解不出、路線被否定或題目較難，不構成 harness 設計有誤的證據。

---

## 2. 已積累的失敗模式與能力缺口目錄（持續追加）

| 模式 ID | 失敗形態 | 工程可觀察訊號 | 歷史索引（僅 run／條目 ID） | 處置與設計歸屬 | 驗證狀態 |
| --- | --- | --- | --- | --- | --- |
| **P1** | 環境依賴供給或工具契約阻塞 | 啟動或 job 缺失執行期元件、`failed_to_start`、路徑誤用或 `capabilityGap=environment/harness_contract` | `EspressoCoffee` `ms26`／`r4`／`r9`、`Bad_Traveling` `r1` | [工具映像與架構](superpowers/specs/2026-11-21-design-v1-tool-image-and-architecture.md)、[G 最小版](superpowers/specs/2026-10-23-design-v1-g-solver-minimal.md)（方案 B 預取、`$CTF_*` 與 `body_path` 契約） | 供給與契約已在後續 run 實測生效 |
| **P2** | 知識資產觸發、送達或轉傳斷裂 | `skill` 載入 0 次、`read` 參考檔 0 次、`skill_references` 未送達或經中繼角色蒸餾流失 | `EspressoCoffee` `r7`／`r10`／`r12`、`ezoj` `p1-r1..r2` | [Skill 參考檔隨載入送達](superpowers/specs/2026-11-29-design-v1-skill-reference-delivery.md)（`load`／`dispatch`／`peer` 三觸發＋`method_index` 使用時機） | 機制通道已於 `r11–r14` 實證；消費轉化率待觀察 |
| **P3** | 未測即否定與未受閘出口移位 | 推理未實測即關閉路線；早期 `refuted` 缺前提，受閘後否定改走 `questions` `dropped`／收束 note | `ac5a1bc0` `dbg-r1`／`p1-r1`、`ezoj` `p1-r2`、`EspressoCoffee` `r7`／`r8` | [未測即否定修復方案](superpowers/specs/2026-11-29-design-v1-unverified-premise-refutation.md)（`premises` 必填、`hypotheses.refuted` 對稱、`closed_questions` 能見度） | 已落地並經 `validation-premise-20261129` 及 `r9` 觀察閉環 |
| **P4（Gap 1）** | 觀察／讀碼覆蓋範圍膨脹 | 已讀實作或做局部測試，將單次比較／局部規則寫成全覆蓋結論，而工作簿 Critic 視圖缺 `scope` | `EspressoCoffee` `r16`（#158 漏記迴圈／呼叫範圍）、`ac5a1bc0` `r4` | [主張升級、證據出處與終態復核](superpowers/specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md)（Critic 完整列開放清理後 `scope`＋讀碼契約分離比較與覆蓋） | 設計與無模型契約驗收已覆蓋；行為待真實 run |
| **P5（Gap 2）** | 非判別實驗當獨立確認 | 多組探針在競爭模型下表現一致（淺層邊界、盲 sink 404），卻在未定判別預測前升級為支持／否定 | `EspressoCoffee` `r11`（#87/#98）／`r16`（seq 652/795/890）、`Bad_Traveling` `r2` | [主張升級、證據出處與終態復核](superpowers/specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md)、[團隊決策 §6.4](superpowers/specs/2026-11-07-design-v1-team-decision-context.md#64-後續片前一片成立且有行為證據後才拆)（`hypotheses.test` 選填欄＋Critic 判別力檢查） | 設計與無模型契約驗收已覆蓋；行為待真實 run |
| **P6（Gap 3）** | `tested` 前提與實際執行脫節 | 標為 `tested` 但對應角色無相應執行，或僅引用 `file`／靜態推論 ref 與窄範圍試驗 | `EspressoCoffee` `r15`（#70 無對應 job 紀錄）／`r16`、`ac5a1bc0` `r4` | [主張升級、證據出處與終態復核](superpowers/specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md)（機械分類 ref 出處、`tested_non_exec_count` 與 `ref_kinds` 呈現、不阻擋寫入） | 設計與無模型契約驗收已覆蓋；行為待真實 run |
| **P7（Gap 4）** | 掃描廣度遮蔽過濾謂詞與時序 | 「全模組掃描 0 命中」掩蓋腳本篩選假設，或新否定條目仍引用 Critic 復核／讀碼前的舊掃描 ref | `EspressoCoffee` `r10`／`r12`／`r13`／`r16`（seq 1239 掃描早於 seq 1375 讀碼） | [主張升級、證據出處與終態復核](superpowers/specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md)（`pre_critic_refs` 時序標記＋掃描 `scope` 必填篩選條件） | 設計與無模型契約驗收已覆蓋；行為待真實 run |
| **P8（Gap 5）** | 舊主張已審但以未審新主張終止 | 最後一次 Critic `progress.note` 只審視舊條目，其後出現新 `refuted` 即大量剩餘時間提前收束 | `EspressoCoffee` `r16`（seq 1247 審 #122；後寫 #158，seq 1461 剩 30.4 分停） | [主張升級、證據出處與終態復核](superpowers/specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md)（`unreviewed_refutations` 標頭＋`unreviewedRefutations` digest＋停止前再復核契約） | 設計與無模型契約驗收已覆蓋；行為待真實 run |
| **P9** | 回寫缺口與 `answered` 出口過寬 | `assumed` 前提被同 run 實測推翻卻未 `supersedes` 舊否定；`answered` 理由把局部結果寫成全域排除 | `ac5a1bc0` `r3`（#234 與 #360 並存）、`ezoj` `r3`（#1022） | [未測即否定設計 §6](superpowers/specs/2026-11-29-design-v1-unverified-premise-refutation.md#6-待決定)（已記錄為殘餘缺口，續作候選） | 已記錄於設計待決項；未實作 |
| **P10** | Critic 多子項流失與跨輪失憶 | Critic 1 `redirect` 含多項要求，下游做一漏一；Critic 2 新會話僅見單筆 `latestCritic` 未追查前任未完成必查項 | `EspressoCoffee` `r17`（seq 1480 要求讀實作遭漏做，Critic 2 seq 1788 未追查） | [角色復核閉環與協調流程優化](superpowers/specs/2026-12-04-design-v1-role-review-and-coordination-closure.md)（C1/C3 `reviewed_ids`、`required_checks`、按題 `criticHistory`；M1 拆寫工作簿 `questions`） | 已落地並通過無模型契約驗收（`164ad372`）；行為待真實 run |
| **P11** | `facts→facts` 暗改口與條件式預准停止繞過再審 | `facts` 以 `supersedes` 收窄後直接當反向全量否定（折疊後 Critic 看不見改口來源）；且沿用前次 Critic 條件式語句在 `unreviewed_refutations>0` 下提前停止 | `EspressoCoffee` `r17`（#185→#190→#192；Critic 2 seq 1788 條件式語句後 #203 帶舊 ref 仍於 seq 1867 停） | [角色復核閉環與協調流程優化](superpowers/specs/2026-12-04-design-v1-role-review-and-coordination-closure.md)（C2 `supersedes_id`／`tested_premises`、C3 禁條件式預准停止、M2 前提翻轉新建會話、M3 禁繞過 `unreviewed_refutations`） | 已落地並通過無模型契約驗收（`164ad372`）；行為待真實 run |
| **P12** | 前提過期或預設錯位的機制被逐版修補 | 同一失敗訊號跨版本再現；閘門通過後無新實驗；新機制觸發 0 次；宿主判定與原始事件不符 | `ezbean` V18／V19（停止理由與 stop gate 只檢查紀錄）、V19／V21（續寫與工具步驟被判 `multiple_assistants`；V21 `hostRounds: 0`） | §1.1 與 [開發手冊 Step 0](multi-model-arch-dev-workflow.md#step-0根源審查先決定該不該修這個機制再決定怎麼修)；實例見 [V21 宿主管理 run 生命週期](superpowers/specs/2026-12-22-design-v21-host-owned-run-lifecycle.md)、[V22 §1 設計歷史與替代方案](superpowers/specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md#1-設計歷史前提變遷與替代方案評估) | V21／V22 已落地並通過無模型驗收；解題收益待真實 run |

---

## 3. 歸檔與進入設計前的五項紅線自檢清單

每次把失敗復盤寫回文檔或轉化成產品設計前，必須逐條通過：

1. **寫死派單檢查**：文中是否出現針對某一題的「下一輪必測問題／必走路線／已可寫死／一次解出驗收點」？若有，一律刪除或明確隔離至實驗模式的題後消融探針，不得混入自主求解基準或產品設計。
2. **通用資產過擬合檢查**：準備寫入 `product/`（AGENTS／角色／Skill／Reference）的條文，是否夾帶具體題目的類別名、方法名、套件名、指令暫存器或目標路由？若是，抽換成可跨題遷移的方法問題，禁止按單題實作細節設計通用提示。
3. **`seq` 時序一致性檢查**：所有「先發現 A 再執行 B」的因果敘述，是否已逐一用 `progress.jsonl` 的真實 `seq` 核對先後順序（特別是掃描 vs 讀碼、發布 vs 寫入、Critic vs 停止前新條目）？
4. **混淆變量與零候選過度推論檢查**：跨輪比較是否明列時限、Critic 是否執行、送達時點差異；是否把「唯一問題」「模型能力排序」等無對照推論寫在零候選未完鏈上？
5. **文檔殘留與日期一致性檢查**：標題時間範圍、證據定位段落順序與索引狀態是否一次清理完成，無殘留過時修復清單或未更新的舊表列？

---

## 4. 後續新增經驗追加模板

遇到新的未解題或新一類失敗形態時，先在[逐題題解分析](superpowers/analysis/2026-11-26-ctf-challenge-analyses.md)記錄該題事實，再按下列六欄格式向本手冊第 2 節追加一行或於文末補記條目：

```markdown
- **模式 ID／名稱**：P<序號>（<簡短失敗形態>）
- **結構化觸發訊號**：<progress.md / progress.jsonl / workbook 可機械觀測到的 seq／計數／狀態組合>
- **誤判與混淆排除**：<核對過的時間順序、對照條件與不構成因果的部分>
- **根源類別與引入來源**：<開發手冊 Step 0 的類別；引入 commit／spec、當時前提與現況；查不到寫 unknown；非 harness 問題寫不適用>
- **歸屬分層與設計連結**：<宿主機械層 / 工作簿與角色契約 / 通用知識資產，連至對應 specs/ 檔>
- **驗收判據與邊界**：<無模型契約測試覆蓋點 + 需真實 run 才能驗證的行為指標>
```
