# 多模型做題工作流手冊（實驗跑題與唯讀復盤）

本手冊定義真實批次的授權與獨立驗收邊界、版本鎖定、雙軌隔離與離線復盤。開發層文件，永不注入產品運行上下文。改程式、文件與審計流程見[開發手冊](multi-model-arch-dev-workflow.md)，失敗歸因見[診斷手冊](unsolved-challenge-diagnosis-playbook.md)，run 目錄與事件格式見[執行與紀錄](development/run-lifecycle.md)，舊流程見[歷史資料索引](archive.md)。

## 1. 角色與模型分工（T3 Code `delegate_task`）

| 角色 | 模型 | `target` | 職責 |
| --- | --- | --- | --- |
| 實驗跑題與唯讀復盤 | Pi DeepSeek V4.1 Flash High | `providerInstanceId: "pi"`、`model: "huoshan1/deepseek-v4.1-flash"`、`options: { thinking: "high" }` | 執行授權批次（預檢 → 起題目容器 → run → 清理 → 報告），或在離線 CLI 不足時做去敏唯讀復盤；未解題依[診斷手冊 §1.2](unsolved-challenge-diagnosis-playbook.md#12-受控參考流程階段對照與能力歸因) 寫 Part B（不回傳解法內容）。對倉庫與驗收紀錄一律唯讀 |
| 批次主控與獨立驗收 | 使用者指定的主控會話（不參與實驗子任務） | 不固定 | 做[模式 C](#模式-c歷史復盤與工程分流)、確認授權、鎖定版本、派實驗角色、分診、獨立核對、凍結 Part A 並以宿主事件反查 Part B（不直接讀參考解法）。實驗角色不得驗收自己的結果 |

上表是 T3 派單識別碼；run 內的求解模型另由 `config/pi.*.example.json` 設定（例如 `volcano-plan/deepseek-v4.1-flash#high`），兩者不混用。派單形狀與可用性核對見[開發手冊 §1](multi-model-arch-dev-workflow.md#1-角色與模型分工t3-code-delegate_task)；不可用時停下詢問使用者，不換模型或推理強度。

## 2. 派單聲明、邊界授權、獨立審計與安全拒絕規則

### 2.1 工程派單

實驗角色不改程式、測試或文件。需要改倉庫一律轉[開發手冊](multi-model-arch-dev-workflow.md)，依其 §2.1 核對九項事實（派給 Claude／Codex 時附《強制工程邊界聲明》）；不得由實驗角色改碼或繞過審核與回退規則。

### 2.2 工具／權限邊界變更

- **A 級**（擴張受管工具、網路、callback、執行環境、預算等；見[分級表](multi-model-arch-dev-workflow.md#審計門檻與分級)）進批次前須同時有**使用者明確授權**與**獨立技術安全審計結果**。授權決定是否開放能力（並同步更新文件）；審計做一輪聚焦的缺陷核對（越界讀檔、注入、撤銷競態、資源上限、預設關閉、本地與遠端隔離、測試覆蓋），不以舊文件否決使用者的新授權，也不簽發整體放行許可；阻斷項修完並補測後，仍須通過開發手冊要求的獨立審計。
- 作者自審不算獨立審計；`opt-in` 或預設關閉不代替授權與審計。授權改碼不代替真實執行授權，後者須由使用者給出對象、環境、用途、模型／provider 與 token 預算，單次有效。
- 其他改動是否需要實作前後審計，一律依開發手冊分級表，本手冊不另設豁免。
- 宿主工程與領域教學／設定邊界文字分開派單。

### 2.3 服務故障降級 vs 供應商安全拒絕（嚴格區分）

只適用於實驗跑題與唯讀復盤；工程角色依開發手冊 §3。

| 中斷類型 | 處置 |
| --- | --- |
| 服務故障、超時、額度耗盡或連線中斷 | 先核對評測 worktree 與批次目錄無半成品殘留，再依原授權、剩餘預算與閘門 1 的補跑上限決定重試或停止；模型固定，不切換、不擴大授權 |
| 安全過濾器拒絕 | 立即停止受影響操作並回報原因；不以改措辭、拆字或拆單再試，也沒有替代模型。確認工作區零殘留（`git status --porcelain`，評測 worktree 的 `external_labs` 連結除外），再與使用者確認任務是否越界或需重定方向 |
| 無法分辨 | 依安全拒絕處理 |

## 3. 強制合規紅線

1. **反過擬合與反洩露**
   - 不向 `apps/`、`product/`、`tests/` 或設計文件寫入任何單題名稱、類名、方法名、偏移量或專屬解法提示。
   - 實作完成後對 `apps/` 與 `product/` 做關鍵詞反洩露掃描，0 命中才放行；`product/` 另有 `tests/tools/product-assets.test.ts`（旗標樣式字串與本機題名）守門。
   - `external_labs/*/solution`、`tests/`、`private/`、flag 與 oracle 在 run 期間禁讀，已解出題全程不讀。未解出題僅在 run 徹底結束、容器／網路／監聽埠清理完成，且有當次使用者明示授權與預算時，由 Pi 唯讀復盤角色在隔離會話讀**該題** `solution/`；輸入白名單、Part A／B、A1–A6 與去敏見[診斷手冊 §1.2](unsolved-challenge-diagnosis-playbook.md#12-受控參考流程階段對照與能力歸因)。Part B 不進逐題分析、實驗派單、產品或求解上下文；對照不改評測設定（題後學習關閉、經驗庫 `isolated`），不解鎖新實驗。
2. **憑證與倉庫安全**：不得在終端、報告或對話中印出任何 API key、token、upstream URL 或 `.env` 內容。實驗子代理不改倉庫檔案或驗收紀錄、不 commit／push，不動 `docs/gates/`。
3. **權威判定與不重送**
   - 只有 `evidence/completion-results.json` 中 `solved: true`、`state: "confirmed"`、`businessOutcome: "accepted"` 才算解出；模型自述與 `candidate_only` 不算。
   - 提交結果不明（`intent`、`sent`、`unknown`）不重送；重跑同一題前先核對上一次的提交狀態。
   - 通道送達、內容正確、權威解出分開記帳：沒觸發的分支記「未曝露」；送達但內容寫錯不歸咎通道；單題解出不等於共性問題已治本。
4. **用量與驗證限制**：供應商沒回報的用量記 `unavailable`（`state/run.json` 的 `usage.usageUnavailable`、`usage.observableTokensIsLowerBound`），不以 0 或估算代替。不擴大預算、重置計數、換 provider 或剔除失敗消耗。fixture／stub 通過只證明工程鏈路。404、登入失敗、腳本錯誤、路線被否定是正常解題回饋，不是工程缺陷。

## 4. 雙模式滾動迭代閉環（邊跑題邊修復）

兩種批次模式都須先依 [AGENTS.md](../AGENTS.md)「边界」取得當次授權；本節數值是建議預算，不是授權。

### 模式 C：歷史復盤與工程分流

收到「繼續多模型做題工作流」而沒有當次執行授權、接手未解／熔斷／中斷批次，或發現影響判斷或計次的資料缺口時，主控先離線復盤。模式 C 不建批、不啟動或重跑實驗，不增加角色或模型審核。

1. **核對現況**。查在途子任務、run 與結果未知的副作用，未釐清不重派；中斷依 §2.3（工程角色依開發手冊 §3）。核對交接、實際版本、[本機題目清單](local-challenges.md)與歷史批次結構化資料；沿用未變的已核實事實，接續未結的分診、核對與離線工作。
2. **歸戶分組**。先寫明原判據、範圍與主群（待歸因的主要失敗群體）並寫入派單。範圍內已啟動而未達原判據的 run 逐一歸戶，結果未知者留在分母；對照、達標、未跑另列。按版本、預算、終態等可比條件分組，相同終態不代表同一原因。題數與 run 數分開，同題重跑不算跨題；每個 run 只計一次，各組合計須與去重清單一致。缺檔、個別異常或單一通道的查核不代替主群歸因。
3. **逐筆對照**。用 [Step 1](#step-1離線-cli-快篩與四漏斗分診) 的 CLI、[五步診斷](unsolved-challenge-diagnosis-playbook.md#1-五步診斷流程先結構後機制防止事後歸因偏差)與材料限制。舊診斷只作假設索引：關鍵主張逐項對照同一 run 的結構化時序，標「支持／矛盾／未能驗證」。每筆附同一 run 的可定位證據，記最後可證實的環節與最早可證實的偏離（無法確定記未知）；只讀終態、只確認有檔或終態一致不算已查。按組找支持與反例，沒有可比反例照實標記；不跨 run 拼接因果，工程層只判斷執行與停止機制。尚未讀舊診斷的代表性 run，先機械選樣並凍結 Part A，才查舊診斷與派 Part B。
4. **能力歸因**。排除漏斗 1 硬故障提前中止與短預算截斷後，依[診斷手冊 §1.2](unsolved-challenge-diagnosis-playbook.md#12-受控參考流程階段對照與能力歸因)對未解主群做參考流程對照（每題至多 1 筆代表性長程 run）。狀態分「已對照／未對照／不適用」，只有已對照者填 A1–A6；未對照記原因與恢復條件，不猜測、不阻擋其他組。能力歸因與工程歸因分開記。
5. **處置與停點**。
   - **處置**：逐組套四漏斗與[閘門](#批次防空轉閘門模式-ab-共用)，達門檻立即處置，需改倉庫者轉開發手冊。
   - **「未查」與「證據不足」分開**：授權內能區分原因的最小離線檢查直接做，仍無法區分才記停點，寫明已查來源與結果、缺項與無法區分的解釋、影響範圍、負責人與恢復條件。舊停點須符合上述要件，且只在同組同爭點、無[新判別證據](multi-model-arch-dev-workflow.md#有限比較與拍板)時沿用。
   - **能力歸因分流**：A1／A2 依漏斗 1／2（要改倉庫者走根源審查；純環境依閘門 3）；A3／A4 同一具體缺口跨 ≥ 2 題轉開發（改 `product/` 屬 B 級，嚴禁單題指紋）；A5 或單題 A3／A4 只登記；A6 記局部停點。
   - 任何歸因、對照或登記都不解鎖新實驗或閘門 1–4。
6. **交接與完成**。按組摘要寫交接：範圍與去敏引用、可比條件與版本、分母／已查／未查、舊診斷對照、支持／反例／未知、已排除項、修復適用性、原結果、出口、下一項離線驗證、負責人與停止條件、能力歸因摘要。有 Step 2 驗收行就沿用，子會話結果交回主會話寫入。分母對得上、工程未查為零、各組有處置或有效停點，才可宣告**工程分診完成**；有未對照時只宣告這一項並列未對照題數；所有應歸因題目皆「已對照」並完成 A 碼或 A6，才可宣告**能力歸因完成**（全部「不適用」時不自動宣告）。兩者都不等於根因確認、工程驗收通過或原目標達成。中斷可部分交接，寫明未查項；熔斷回報不必等分診完成。

模式 C 不連線、不讀原始輸出、不啟用學習、不換模型、不擴大授權。除 Step 1 語意抽取與有授權且符合 §1.2 的 Part B 外不派 Pi；無授權記「未對照（無授權）」，不阻擋工程分診完成。只在能力歸因有會改變分流出口的競爭解釋時做[有限比較](multi-model-arch-dev-workflow.md#有限比較與拍板)，最多一次合併追問；不逐 run 派模型、不投票，一致意見不替代原始證據。

**何時才需要新實驗？** 先用一行說明歷史已證什麼、什麼未解、上次以來改了什麼、能否離線回答、這次新增什麼證據、不同結果如何改變決策。模式 B 引用 Step 2 驗收行，逐題核對修復是否適用、預期如何觸發；一項修復不放行全部題目。新題、金絲雀與使用者明文例外直接引用目的與依據。離線可回答就先查，沒有增量就停，不預設提議開新批。能力歸因指出的缺口與擬驗證改進須寫明階段、判別訊號與何時算未曝露；參考對照或新增歸因本身不算新證據，也不解除閘門。需要新證據且授權齊備才進模式 A／B，建批前依 Step 3 核對跨批計次；批次結束回模式 C，不自動續跑。

### 模式 A／B：真實批次

- **模式 A 摸底清庫**：快速解出可解題並累積失敗分母。不改碼，但仍鎖定版本：受審 commit 須有獨立審計涵蓋，否則不得用於模式 A。建議每題 15 分鐘、1,000,000 observable tokens、並發 2（`--eval-tier current --deadline-min 15 --max-observable-tokens 1000000`）；不用 `eval-smoke`（80 次模型呼叫與 400,000 tokens 會截斷正常解題）。滾動補位只補當次授權與既有批次都沒有計次 run 的新題。短預算（時限 < 30 分鐘）截斷的未解題只記「短預算未解」，不做能力歸因、不讀參考解法；符合[診斷手冊 §1.2](unsolved-challenge-diagnosis-playbook.md#12-受控參考流程階段對照與能力歸因)長程選樣條件者仍先完成漏斗 1／2 分診再做歸因。
- **模式 B 修復驗證**：走完整 Step 1–5，每批固定「受對準的失敗題＋2 題已解金絲雀題」。

**Pi 首跑核對（一次性）**。若沒有已通過的紀錄，放開模式 A 前須另取得當次授權，單並發依次核對兩個最近已由裁判接受且具備 exact judge 的 Web 金絲雀案例。兩次均無供應商或宿主錯誤才通過，核對目前的 `run.end`、`state/run.json` 和模型錯誤紀錄，證據缺失記未知。未解出另記，未觸發的功能記未曝露。此核對只豁免下方閘門 2 與 4，保留閘門 1 與 3。不得因舊版元件已移除就推定通過，也不重跑已通過的核對。

### 批次防空轉閘門（模式 A／B 共用）

模式 B 的已解金絲雀題照常計次，但不受未解題 1 次上限；每個模式 B 批次中每題只跑 1 次，派單標明金絲雀用途。

1. **未解題至多計次 1 次**（新 commit 不重置）
   - run 一啟動即計次（不論終態）；只有啟動前暫時錯誤、該題沒有任何 run 目錄且零副作用零額度消耗者不計（§6）。計次跨批、跨會話、跨重啟累計。
   - 已計次的未解題不得以滾動補位、剩餘預算或長時循環名義再跑。
   - 只有三條路可再跑：
     - 閘門 3 修復復測：每項已審實質修復對每題只放行 1 次模式 B 復測，派單記修復 ID 與引入 commit；後代 commit 不另行解鎖；同一受審 commit 含多項修復時，一次復測即全部消費。
     - 啟動後依 §2.3 確認的服務故障（run 自身時限或 token 截斷不算）或閘門 3 純環境修復：同題同受審 commit 下兩者合併至多 1 次，無關 commit 不重置；記於派單與批次紀錄，不擴大原授權預算；同一故障再現即停。
     - 使用者當次授權明文指定題目、次數與目的；籠統的「繼續」「再跑一輪」不算。
2. **每滿 1 輪或每 4 個已結束 run 停下分診**（先到者）：暫停滾動補位（在途 run 自然收束），分診涵蓋停點前全部已結束 run，完成後計數歸零。依 Step 1 核對終態、停止原因、用量、解出數與有效提交數，完成四漏斗彙整才決定續補（只補沒有計次 run 的新題）、轉開發或停手。
3. **命中漏斗 1（1 題）、漏斗 2（可重現 1 題或累積 2 題）或漏斗 3（累積 2 題）後**，停止對命中題再開下一輪（漏斗 1 阻塞整批時涵蓋全部並停止新題）。解鎖：
   - 需改倉庫：先完成[根源審查](multi-model-arch-dev-workflow.md#step-0根源審查先決定該不該修這個機制再決定怎麼修)，實質修復合入新的已審 commit（`npm run check` 與所需審計通過），改以模式 B 復測受對準題與 2 題金絲雀。
   - 純環境問題（未改倉庫，如重建映像、修容器網路或本機埠）：記故障證據、具體修復動作與修復後無模型檢查（映像 ID、連通性），只許受影響題在同 commit 補跑 1 次（併入閘門 1 的上限）；再現即停手回報。
   - **只改數值參數**（重試次數、步數、時限、token 上限等，不論數量與方向）預設不算實質修復，除非根源審查已用結構化證據判定該數值就是根源且通過獨立審計。
4. **整輪（或首個分診停點）0 解出且 0 提交即熔斷**
   - 同一授權拆出的子批次合併計算；只有使用者明文授權的單題 run 除外。模式 B 排除 2 題金絲雀。
   - 解出依 §3；有效提交數是 `completion-results.json` 中排除 `not_sent`、`candidate_only` 後的筆數（含 `intent`、被拒、結果未知）。檔案缺失或不可讀一律記「未知」不當 0（可另查 `state/completion/` 的單筆紀錄），立即按漏斗 1 排查；未釐清前不續補。
   - 觸發後停止所有滾動補位並立即回報；授權內離線歸因照做，完成後另行回報根源證據與建議。恢復須待修復合入新 commit 或使用者新指示；新指示不自動解除閘門 1 與 3。

### Step 1：離線 CLI 快篩與四漏斗分診

每筆結束的 run 先查結構化資料，不把整段 transcript 讀進工程會話：

```bash
# RUN_DIR 指向本次獲准核對的目錄。stop 含模型原文，先在本機篩選欄位。
set -o pipefail
npx --no-install tsx scripts/trace.ts "${RUN_DIR:?}" stop |
  node -e 'const {status,stopReason,usage,challenges}=JSON.parse(require("node:fs").readFileSync(0,"utf8"))
    const reason = value => value?.split(":", 1)[0] ?? null
    const results = challenges.map(({challenge,outcome,endReason}) => ({challenge,outcome,endReason:reason(endReason)}))
    console.log(JSON.stringify({status,stopReason:reason(stopReason),usage,challenges:results}))'
npx --no-install tsx scripts/trace.ts "$RUN_DIR" omitted
```

其他檢視（`handoff`、`memory`、`retrieval`、`compaction`、`request`、`response`、`tool`）含模型或工具原文，只在定位需要時取必要欄位與行；`finalText` 等模型文字不抄入交接或派單。舊格式 run 改讀 `progress.jsonl`、`control-audit.json`、`metadata.json`。解出與提交狀態另核 `evidence/completion-results.json`。

批次入口（`launch.ts --batch`）的結果在 `<runs root>/batches/<batch id>/`：依 `batch.json` 各項的 `relativeRunDir` 定位 `runs/<run id>/`，`RUN_DIR` 指到單一子 run 目錄。`stop` 只讀 trace，不讀 `state/run.json`，不能單獨證明狀態檔已發布；狀態檔缺失或該項記 `persistence_failed` 時，不得依 `stop` 認定正常完成（見[執行與紀錄](development/run-lifecycle.md#單題與批次)）。

未解題依[五步診斷](unsolved-challenge-diagnosis-playbook.md#1-五步診斷流程先結構後機制防止事後歸因偏差)由外而內核對。只有結構化資料與 `run-report.md`、`post-run-diagnosis.md` 仍判不出語意時，才派一個唯讀 Pi 子任務抽取去敏流程事實，或依診斷手冊 §1.2 做參考對照。

| 漏斗 | 典型訊號 | 處置與門檻（「立即／累積」是處置時機） |
| --- | --- | --- |
| 1 環境／引擎故障 | 目標不可達、callback 無法回連、宿主或引擎異常退出、模型設定或預算准入誤拒、工具映像缺包 | 1 題即處置；阻塞整批時暫停補位。改倉庫走開發手冊，純環境依閘門 3 |
| 2 宿主控制流缺陷 | 工具結果未送達、子會話結果未交回、壓縮丟失必要資訊 | 可用離線假模型測試穩定重現，或違反必成立契約者，1 題即進 Step 2；只有統計或漂移訊號者累積 ≥ 2 題 |
| 3 通用解題能力缺口 | 缺通用診斷工具、探測效率低、同一具體缺口的 A3／A4 | 累積 ≥ 2 題才沉澱為通用工具或 `product/skills/` 條目，嚴守零單題解法 |
| 4 模型或供應商偶發失誤 | 方向正確但請求內容寫錯、供應商網路錯誤或超時 | 只登記於批次報告與[本機題目清單](local-challenges.md)；仍受閘門約束。反覆出現時暫停補位查連線，不換模型、不擴預算；證據顯示是宿主誤判則改列漏斗 1 |

涉及機制取捨前先查既有調研（[歷史資料索引](archive.md)）並標明來源等級。達修復門檻、撰寫修復設計前做根源審查，用[診斷手冊 §1.1](unsolved-challenge-diagnosis-playbook.md#11-根源審查訊號何時不該繼續修補) 的訊號判斷是否需要完整審查。

### Step 2：驗收預期與修正設計定稿（僅模式 B）

每項修復先寫一行可推翻的驗收預期（Step 5 用同一行回填；「使用者判據」照使用者原本要的結果寫）：

| 修復 ID | 根源類別與引入來源 | 原失敗訊號 | 有效觀察條件（分母） | 預期改變 | 不應回歸項 | 使用者判據 |
| --- | --- | --- | --- | --- | --- | --- |

「不應回歸項」須含原機制當初要防止的問題。根源類別為「證據不足」時只補觀測，不寫修復。設計、審計與實作依開發手冊；A 級送審前確認使用者授權。砍掉過擬合與低依據改動後定稿；草稿放倉庫外暫存目錄，定稿依開發手冊的文件維護保存。

### Step 3：版本鎖定與評測 Worktree

- 目標 commit 須通過 `npm run check` 與反洩露掃描（模式 B 先依開發手冊完成實作）。
- 評測 worktree 只跑已提交版本。模式 B 的修復須先取得使用者的 commit 授權，沒有就停在這裡，不以未提交內容代替。
- 由主控依序進行，不可調換：
  1. **跨批計次核對**（產生批次前）：
     - **掃描來源**：已列明的歷史批次根目錄；`batch-meta.json` 只用來核對計畫題目。
     - **歸戶**：以每個 run 的 `evidence/challenges.json`（準備階段即寫入，0 提交也可歸戶）對應題目，配合 `state/run.json`、`evidence/completion-results.json` 與 `trace.jsonl` 中 `run.start` 的 `revision.commit`。
     - **產出**：每題累計次數、所用 commit 與最近分診結論，連同掃描過的根目錄清單，寫入實驗派單。
     - **記 0 的條件**：只有掃描完整且該題沒有啟動過的 run 才記 0；目錄缺失、不可讀，或 run 目錄缺 `evidence/challenges.json` 時保守視為已達上限，人工核實。
  2. 將評測 worktree（§5.2）切到目標 commit；`package-lock.json` 有變時重跑 `npm ci --legacy-peer-deps`。
  3. 用該 worktree 內的產生器建立新批次目錄（尚未存在，且在任何 git 倉庫之外），並確認 `run-one.mts` 匯入的 `launch.ts` 位於評測 worktree（誤用主開發目錄的產生器會跑到主開發目錄的程式）：

     ```bash
     python3 -B -I <evalWorktree>/tests/manual/alibaba-batch-config.py --batch <batch> --challenges <k1,k2,...> <其他參數> --check
     grep -n 'launcher/src/launch.ts' <batch>/run-one.mts
     ```

  4. 在批次目錄寫唯讀驗收紀錄 `audit-manifest.json`：受審 commit、評測 worktree 的 `git status --porcelain`、工具映像名稱與 ID、授權範圍、獨立審計（`author`、`reviewer` 與參考）、`npm run check` 結果、反洩露掃描狀態。

目前沒有腳本鎖定檔案位元組，版本只靠 commit 與工作區狀態核對；Git 狀態無法驗證被忽略的檔案、`assume-unchanged` 與符號連結目標。另核對連結指向授權環境，不顯示憑證內容。`external_labs` 是符號連結，不受 `.gitignore` 的 `external_labs/` 規則，所以 `git status` 會列出它、`run.start` 的 `revision.dirty` 為 `true`；判準是 `git status --porcelain` 只有這一列。

### Step 4：派發 Pi 實驗角色（對受審版本唯讀）

派單寫明：模式、題目清單、並發、單題時限與 token 上限、模型／provider、每題跨批計次上限、掃描過的根目錄與歷史次數／最近分診、再跑依據（修復 ID 與引入 commit、金絲雀用途、服務故障或純環境補跑、使用者明文例外），以及不可改倉庫與驗收紀錄。設定的 `maxProviderRetries` 是單次模型請求的重試，與跨批次數無關。角色固定用 §1 的 Pi 實驗角色，未經使用者指示不改派；它對驗收紀錄與評測 worktree 唯讀，不得自行改碼放行。

離線預檢（任一不符，或驗收紀錄缺授權、獨立審計、測試、反洩露欄位即停）：

1. 派單附掃描根目錄與每題歷史，清單內沒有超限題目（超限須附閘門依據）。
2. 評測 worktree 的 `git rev-parse HEAD` 等於受審 commit，`git status --porcelain` 只有 `external_labs`；`run-one.mts` 指向評測 worktree。
3. `docker image inspect ctf-tool-image:dev --format '{{.Id}}'` 與紀錄一致。
4. `npm ls @earendil-works/pi-coding-agent @earendil-works/pi-ai @earendil-works/pi-agent-core` 與 `package.json` 一致，`node --version` 符合 `engines`（`>=24`）。
5. 所需目標埠空閒：`ss -ltnH 'sport = :<port>'` 沒有輸出（退出碼不代表占用；macOS 用 `lsof -iTCP:<port> -sTCP:LISTEN`）。使用 provider relay 時另查 relay 埠空閒且健康檢查通過（倉庫不提供 relay 腳本，預設直連）。

執行：起好題目容器後，在評測 worktree 以 `npx --no-install tsx <batch>/run-one.mts <challenge-key>` 跑單題（裁判由 `run-one.mts` 綁定，直接用 CLI 啟動 launcher 沒有裁判）。完成後立即清理題目容器與網路（`docker compose ... -p <project> down -v --remove-orphans`），停止 relay，確認無殘留容器與監聽埠，寫 `run-report.md`。此步驟不讀參考解法；Part A 由主控在 Step 5a 凍結。

### Step 5：主控獨立核對與解決後成效校驗

- **5a 結果與邊界**：直接核對 `evidence/completion-results.json`、`state/run.json`、`docker ps -a`、監聽埠，確認評測 worktree 的 HEAD 與 `git status` 未變、`run.start` 的 `revision.commit` 與 `jobRunner.id` 分別符合受審 commit 和工具映像 ID。未解出題依[診斷手冊 §1.2](unsolved-challenge-diagnosis-playbook.md#12-受控參考流程階段對照與能力歸因) 選樣後，以宿主結構化事件寫定並凍結盲態 Part A；先前讀過舊診斷須標「非盲，已讀舊診斷」。
- **5b 離線成效核對**：用 Step 1 的 CLI 手工統計本批（必要時前序對照批）的分子／分母、例外與最小反例 `seq`（目前沒有自動核對腳本）。
- **5c 更新題庫、回填驗收**：兩模式都按權威結果（§3）更新[本機題目清單](local-challenges.md)的結構化狀態（不寫 flag 或解法），未跑不記失敗；解出不單獨證明修復生效。模式 B 用 Step 2 同一行回填（附在既有 `run-report.md`，不另建關卡），工程（`npm run check` 與審計）、機制（原訊號在有效分母內的變化）、使用者結果分開判定，互不代替。
  - 有效分母只計實際遇到原觸發條件的次數；沒遇到記「未曝露」，缺紀錄記「未知」。同題多輪分開計，跨題結論只計遇過相同條件的題。
  - 確認 2 題金絲雀沒有回歸。
  - 未解出題依 §1.2 標對照狀態；核對 Part B 的 `seq` 與宿主事件一致、沒有禁止內容或單題指紋，不合格依 §1.2 退回或停點。
- **5d 交接**：在去敏的[交接檔](superpowers/handoff.md)（並行用 `handoffs/<work_id>.md`）寫原判據、原訊號、逐題結果、證據版本（受審 commit 與批次紀錄）、比較過的爭點與追問、下一步與停點。接手時先核實交接與工作區、證據版本一致。交接不延續或擴大授權。之後回[模式 C](#模式-c歷史復盤與工程分流)。
- **升級與回退判準**
  - 原訊號在有效分母內再現：回根源審查重看原機制前提與補丁史，不在同處疊下一個補丁。分母 0 記「未曝露」、缺紀錄記「未知」，兩者都不能判修復有效或無效，也不解鎖再跑。
  - 觸發了原條件、訊號未再現但題仍未解：保留已驗證部分，目標記未達成；離線查剩餘失敗，達 Step 1 門檻轉工程軌；再跑仍受閘門。
  - 訊號改善不代表原目標達成。必成立契約出現 1 筆可重現反例即判未成立。
  - 非阻擋警語反覆再現先觸發成效復核；只有宿主可信欄位可精準判定、正當例外可辨識、合成測試同時覆蓋原失敗與合法反例時，才提議升為硬約束。
  - 確認既有契約回歸或超出授權版本：停用該版本作驗收基準，保留原始紀錄，退回上一個已審版本。
- 只有使用者明確授權才 `git commit` 或 `git push`。

## 5. 隔離規範：多題並發與「邊跑題邊開發」

### 5.1 多題並發（預設 2）

提高並發須在當次授權寫明，並先確認主機記憶體與 swap 有餘裕（曾有 5 並發批次因整台主機停頓而全部失敗）。

| 維度 | 做法 |
| --- | --- |
| 子代理 | 每題一個 async `delegate_task`；只在未觸發閘門且有未計次新題時補位 |
| 批次目錄 | 同批題目一次以 `--challenges <k1,k2,...>` 產生；逐題分次會讓產生器重複分配埠與網段。不用產生器的批次按 `<batch>/<challenge>/` 分目錄並手動錯開 |
| Compose 專案名 | `-p ctf-<batchShort>-<challengeLower>` |
| 目標埠 | 用產生器分配的埠；手動批次依[本機題目清單](local-challenges.md)錯開 |
| Relay（使用時） | 每題獨立埠與紀錄檔 |
| 清理 | 只清自己的專案與 PID，不跑影響他題的全域 `docker` 或 `pkill` |

### 5.2 雙軌隔離：評測 worktree 與主開發目錄

常駐評測 worktree 只跑受審版本，批次進行中不改碼、不切 commit、不重建。首次準備（在主倉庫根目錄）：

```bash
git worktree add --detach ../ctf-eval-runner <commit>
ln -s "$PWD/.env" ../ctf-eval-runner/.env
ln -s "$PWD/external_labs" ../ctf-eval-runner/external_labs
(cd ../ctf-eval-runner && npm ci --legacy-peer-deps)
```

`.env` 只連結不複製。主開發目錄可同時歸因、改碼與審計；兩軌共用主機資源，記憶體不足時延後完整驗收。開發軌的新 commit 通過 `npm run check` 與所需審計、且當前批次已跑完後，評測 worktree 才 `git switch --detach <commit>`，再依 Step 3 產生批次；復測已計次題仍受閘門 1。

## 6. 非輪詢等待與暫時錯誤恢復

- 派發 async `delegate_task` 後依回傳的 `next` 等待，不 `sleep`、不輪詢。
- 啟動 run 前遇暫時網路／TLS 錯誤（如 `SELF_SIGNED_CERT_IN_CHAIN`）：確認該題沒有 run 目錄、容器與監聽埠空閒、零副作用與零額度消耗後，才按原授權與範圍恢復。
