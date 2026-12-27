# 多模型做題工作流手冊（實驗模式跑題與唯讀復盤）

> 定位：本手冊記錄本倉庫「摸底清庫跑題／架構修復驗證 → 契約驗收 → 實驗模式跑題 → 解決後成效校驗」的授權與獨立驗收邊界、版本快照鎖定、雙軌並發隔離及離線核對 SOP。本文件屬開發工程手冊，**永不注入產品運行上下文**。
>
> **與開發手冊的職責切分**：本手冊管「**實驗模式跑題、唯讀復盤、批次分診門檻與雙軌隔離**」；純代碼／程式架構優化、工程角色分工、審計分級與中斷回退規則見 [多模型開發工作流手冊](multi-model-arch-dev-workflow.md)；具體失敗模式目錄（`P1–P12`）、結構化訊號定義與誤判案例見 [未解題診斷與能力缺口復盤手冊](unsolved-challenge-diagnosis-playbook.md)，三份手冊互指而不重複維護。

## 1. 角色與模型分工（T3 Code `delegate_task`）

| 階段 | 角色／Provider | `target` 參數 | 職責邊界 |
| --- | --- | --- | --- |
| **實驗模式跑題與唯讀復盤** | Pi DeepSeek V4.1 Flash High | `providerInstanceId: "pi"`, `model: "huoshan1/deepseek-v4.1-flash"`, `options: { thinking: "high" }` | 執行授權的實驗模式批次（預檢比對受審快照→起題目容器→執行 run→清理→撰寫報告），或在離線 CLI 不足時執行去敏唯讀復盤；**對倉庫與驗收清單一律唯讀**。 |
| **批次主控與獨立驗收** | 使用者指定之主控會話（不參與實驗子任務） | 不固定模型；與實驗角色必須是不同會話、不同職責 | 確認授權範圍、鎖定受審快照、派發實驗角色、做批次分診、執行獨立核對與解決後成效校驗。實驗角色不得驗收自己執行的結果，由主控依原始結構化證據核對。 |

> **註（兩種模型識別碼）**：上表是 T3 派單用的識別碼。實驗 run 內部的求解模型另由 `config/pi.*.example.json` 設定（例如 `volcano-plan/deepseek-v4.1-flash#high`），兩者不可混用。首次派發前先經 `orchestrator_capabilities` 核對 `pi` 實例仍提供上列模型與選項；不可用時停下詢問使用者，不私自更換模型或推理強度。

## 2. 派單聲明、邊界授權、獨立審計與安全拒絕規則

### 2.1 工程派單強制聲明
本手冊的實驗模式角色固定為 §1 的 Pi 實驗角色，不負責工程改碼。若做題流程需要修改程式碼、測試或設計文件，一律轉入 [多模型開發工作流手冊](multi-model-arch-dev-workflow.md)；派發給 Claude／Codex 時依其 §2.1 在派單開頭附上符合事實的**《強制工程邊界聲明》**，九項事實核對適用全部角色。不得由實驗角色改碼或繞過開發流程的審核與回退規則。

### 2.2 工具／權限邊界變更與分級審查規則
1. **A 級（安全／邊界／網路／沙箱／預算擴張）——必經雙重放行**：級別的判定見 [開發手冊的分級表](multi-model-arch-dev-workflow.md#審計門檻與分級)。凡涉及擴張受管工具能力、網路／callback／執行環境邊界（例如新增並發請求、回寫型 callback、突破既有設計限制或改寫歷史否定決議），**必須同時記錄「使用者明確授權」與「獨立技術安全審計結果」**，才能進入實驗批次：
   - **產品能力範圍決策（Policy）**：是否開放該項受管能力或修訂既有設計規格，由**使用者明確授權**拍板並同步更新規格；
   - **獨立技術安全審計（Engineering / Security Audit）**：由開發手冊定義的審計角色執行，首選 Claude Opus 5.6 High；不可用時，替代者的資格、適用範圍與逐次授權依 [替代審計](multi-model-arch-dev-workflow.md#替代審計)。審計者在「能力範圍已獲使用者明確授權」的前提下，做 **1 輪聚焦的技術與安全缺陷核對**（防越界讀檔、防注入、撤銷競態、資源與記憶體上限、預設關閉護欄、本地與遠端部署隔離、契約測試覆蓋），**不以舊版文件條文反過來否決使用者的新授權**，亦**不要求模型簽發「整體求解器放行許可」**；凡列出的技術／安全阻斷項皆修至閉環並補齊測試即可放行。
2. **其他改動**：是否需要實作前、實作後審計，一律依 [開發手冊的分級表](multi-model-arch-dev-workflow.md#審計門檻與分級)，本手冊不另設豁免。
3. **禁止自審充數與開關代授權**：A 級變更中，**作者自審不能填寫為獨立審計**；加上 `opt-in` 或預設關閉開關**不能代替**使用者授權與獨立技術安全審計。工作包的 `boundary_change` 授權只放行修改程式，**不能代替**真實執行授權；後者須由使用者給出對象、環境、用途、模型與 token 預算，且單次有效。
4. **派單前內容分流**：將純宿主架構工程（`apps/`、`packages/`、契約測試、領域中立角色契約）與領域教學／配置邊界參考檔分開派單，避免無關上下文混在一起。

### 2.3 服務故障降級 vs 供應商安全拒絕（嚴格區分）
兩類中斷不可混用同一套處置。下表只適用於本手冊的**實驗模式跑題與唯讀復盤**角色；工程實作、設計與審計的中斷，一律依 [開發手冊 §3](multi-model-arch-dev-workflow.md#3-中斷處置與實作回退)。

| 中斷類型 | 處置規則 |
| --- | --- |
| **服務故障／超時／額度耗盡／連線中斷** | 先核對評測 worktree 與批次目錄無半成品殘留，再依原授權範圍、剩餘預算與 §4 批次防空轉閘門的補跑上限（同題同 commit 與純環境補跑合併至多補跑 1 次）由主控決定重試或停止。該角色的模型固定，不擅自切換模型或擴大授權。 |
| **供應商安全過濾器拒絕（safeguard block／policy refusal）** | **立即停止受影響操作並向使用者回報原因**；不以改措辭、拆字或拆單再試，該角色也沒有預先授權的替代模型。先檢查工作區零殘留（`git status --porcelain`；評測 worktree 預期的 `external_labs` 連結除外），再與使用者確認任務內容是否越界或需重定設計方向。 |
| **無法分辨** | 依安全拒絕處理。 |

## 3. 強制合規紅線

1. **反過擬合與反洩露紅線**：
   - 絕不向 `apps/`、`packages/`、`product/`、`tests/` 或設計文件寫入任何單題名稱、類名、方法名、偏移量或專屬解法提示。
   - 實作完成後務必對 `apps/`、`packages/` 與 `product/` 執行關鍵詞反洩露掃描（0 命中才放行），並遵守 `method-index-and-prior-skills.test.ts` 的 hygiene 禁用字串與體積上限檢查。
   - `external_labs/*/solution`、`tests/` 或 flag 檔在 run 期間嚴禁讀取；僅在 run 徹底結束且容器清理完成後，為未解出題目撰寫離線 `post-run-diagnosis.md` 時才可對照流程缺口（已解出則全程不讀）。
2. **憑證與倉庫安全**：
   - run 由 `.env` 載入 `VOLCANO_PLAN_BASE_URL` 等設定，**嚴禁在終端、報告或對話中印出任何 API key、token 或 upstream URL**。
   - **實驗模式子代理禁止修改倉庫檔案、禁止修改批次驗收紀錄、禁止 `git commit`／`git push`**；未追蹤檔 `docs/gates/workbook-smoke-20261116/check.err` 一律不動。
3. **權威判定與誠實歸因**：
   - 只以 `evidence/completion-results.json`（`solved=true`、`state=confirmed`、`businessOutcome=accepted`）作為權威解出依據，不以模型自述或工作簿 `candidate` 狀態判定。
   - **通道送達、內容正確、權威解出三者分開記帳**：未在該次真實 run 實際觸發的分支標註「未曝露」；已送達但內容寫錯不可歸咎於通道；單題解出亦不等於核心問題已橫向治本。

## 4. 雙模式滾動迭代閉環（邊跑題邊修復）

為避免堆積題庫時「每跑一題就停下來改框架」，本手冊區分兩種批次模式。兩者都須先依 [AGENTS.md](../AGENTS.md)「边界」取得當次授權，本節的數值只是建議預算，不是執行授權。

- **模式 A：摸底清庫批（Discovery / Triage Batch）**：目標是快速解出可解題並累積失敗分母。
  - **不改碼，但仍鎖定快照**：跳過 Step 2 與 Step 3 的實作部分；Step 3 的驗收、worktree 與快照照做。manifest 的 `independentAudit` 引用涵蓋該 commit 的既有審計（填 `author`、`reviewer` 與 `reference`）；沒有獨立審計涵蓋的 commit 不得用於模式 A。
  - **建議預算**：每題 15 分鐘、1,000,000 observable tokens，並發 2，依 §5.1 滾動補位**在當次授權與先前既有批次中均無已計次 run 的新題**，並嚴格受本節「批次防空轉閘門」約束（未解題跨批跨重啟至多計次 1 次、每滿 1 輪或每 4 個完成 run 停下來分診、整輪 0 解出且 0 提交即熔斷）。依 Step 3 產生批次時用 `--eval-tier current --deadline-min 15 --max-observable-tokens 1000000`，其餘限制沿用該檔。不用 `eval-smoke`：它的 80 次模型呼叫與 400,000 tokens 會截斷正常解題。
  - **結果解讀**：`current` 檔會保留結尾時間收束（沒有候選時 2 分鐘，有候選或已發布成果時 5 分鐘），無候選時實際探索約 13 分鐘。因時限或預算截斷的未解題只記為「短預算未解」，不當作能力缺口的證據；要深究時另行授權較長的預算。
- **模式 B：修復驗證批（Fix-Verify Batch）**：走完整 Step 1–5，專用於驗證已收斂的共性修復，每批固定搭配「受對準的失敗題＋2 題已解金絲雀題（防退化）」。
- **Pi 引擎首跑門檻（一次性）**：放開模式 A 前，先以**單並發**各跑一次 2 題 Web 金絲雀題，從 [本機題目清單](local-challenges.md) 選有 exact judge 且最近一次為已解的題目，並在授權派單列明。
  - **通過條件**：兩個 run 都沒有供應商錯誤與宿主錯誤（Pi Worker 異常退出、control RPC 逾時、`ProviderGate` 誤拒）。未解出但無上述錯誤時照實記錄，不算門檻失敗。
  - **callback 與學習**：run 沒有觸發回連時記「未曝露」。評測設定預設關閉題後學習，須另行授權驗證，不併入本門檻。

### 批次防空轉閘門（模式 A／B 共用）

**適用範圍**：以下四條閘門（依序稱閘門 1–4）適用於模式 A 與模式 B 的所有批次。一次性的「Pi 引擎首跑門檻」**只豁免閘門 2 與閘門 4**（因門檻只跑 2 題即結算，且未解出但無宿主／供應商錯誤不算門檻失敗），**仍受閘門 1 與閘門 3 約束**。首跑門檻與模式 B 的**已解金絲雀題**照常計次，但不受未解題 1 次上限限制；每次門檻或每個模式 B 批次中每題只跑 1 次，且須在派單標明金絲雀用途。

1. **未解題至多計次 1 次（禁止無修復重刷，新 commit 不自動重置）**：
   - **計次口徑**：run 一旦啟動即計 1 次（不論終態為何）；僅完全符合 §6「啟動前暫時錯誤、確認 `runs/` 為空（並發批次中指該題無 run 目錄）且零副作用、零額度消耗」者不計次。次數**跨批次、跨會話與跨重啟累計**，查核來源與預檢見 Step 3 與 Step 4。
   - **新 commit 本身不重置次數**（例如 Step 5c 更新 `docs/local-challenges.md` 或其他無關改動產生的 commit 均不得重置）。已計次過的未解題禁止以滾動補位、剩餘預算尚足或長時循環名義再跑（如 `r2`／`r3`／`r4`），只能經以下三條路徑再跑：
     1. **閘門 3 的修復復測路徑**：每項已審的實質修復對每題**只放行 1 次**模式 B 復測，派單須記錄修復 ID 與引入 commit；該修復之後的後代 commit 不另行解鎖，復測仍未解時須有新的實質修復或明文例外才能再跑。同一受審 commit 含多項修復時，一次復測即消費該受審 commit 內所有適用於該題的修復，不得只登記其中一個修復 ID 再以相同程式碼重跑。漏斗 1 純環境修復的補跑規則見閘門 3；
     2. **啟動後服務故障／純環境補跑上限**：run 啟動後依 §2.3 確認為服務故障／超時／額度耗盡／連線中斷導致異常中止（run 自身的時限或 token 預算截斷不屬於服務故障），或符合閘門 3 的漏斗 1 純環境修復條件時，**同一題在同一受審 commit 下，服務故障補跑與純環境補跑合併計算至多補跑 1 次（不可疊加）**，無關的新 commit 不重置補跑次數，且須記於派單與批次紀錄（不擴大原授權預算）；同一故障再現即停手回報；
     3. **使用者明文例外**：使用者於當次授權明文指定**題目、允許次數與目的**（例如穩定度波動量測，或模式 A「短預算未解」後的加長預算深究），寫入派單與批次紀錄。籠統的「繼續」「再跑一輪」不構成例外。

2. **每滿 1 輪或每 4 個完成 run 強制分診停點**：
   - 每當「本批全部題目各完成 1 次（滿 1 輪）」或「自上次分診以來累計滿 4 個已結束 run」（兩者先到者為準），**立即暫停滾動補位**（等待在途 run 自然收束與清理，不強制中斷正常執行中的 run，亦不再補新槽位）。
   - 本次分診涵蓋停點前**全部已結束的 run**（含等待收束後完成的 run，數量可能大於 4，例如 5 個），分診完成後停點計數歸零重新起算。
   - 主控須用 Step 1 確定性 CLI（`scripts/run-query.ts summary`／`events`）核對終態、停止原因、用量與拒絕紀錄，並核對 `evidence/completion-results.json`（及必要時 `post-fix-verify.py check`）取得權威解出數與有效提交嘗試數，完成跨題四漏斗彙整後，再決定是否繼續補位**在當次授權與先前既有批次均無已計次 run 的新題**、轉開發軌修復，或停手回報。

3. **命中四漏斗修復門檻後，未落實質修復禁再開受影響／命中題下一輪**：
   - 一旦分診命中 Step 1 的**漏斗 1**（環境／引擎故障，1 題）、**漏斗 2**（宿主控制流缺陷，可重現 1 題或累積 2 題以上）或**漏斗 3**（通用解題能力缺口，累積 2 題以上），立即停止對**命中該漏斗的未解題**再開下一輪（若為漏斗 1 阻塞整批，則涵蓋本批全部題目並同時停止新題補位）。
   - **解鎖條件**：
     - **需改動倉庫者（漏斗 1 改碼類、漏斗 2、漏斗 3）**：須先依 [開發手冊 §4 Step 0](multi-model-arch-dev-workflow.md#step-0根源審查先決定該不該修這個機制再決定怎麼修) 完成根源審查，將針對已識別根源的實質修復合入新的已審 commit（通過 `npm run check` 與所需審計）後，再改以**模式 B**（修復驗證批）復測受對準未解題與 2 題金絲雀題。**每項已審實質修復對每題只放行 1 次模式 B 復測**，派單須記錄修復 ID 與引入 commit；後代 commit 不另行解鎖，復測仍未解時須有新的實質修復或明文例外才能再跑。同一受審 commit 含多項修復時，一次復測即消費該受審 commit 內所有適用於該題的修復。
     - **漏斗 1 純環境問題（未改動倉庫，如重建映像、修復容器網路或本機埠／relay 故障）**：須記錄故障證據、具體環境修復動作與修復後無模型檢查結果（如映像 ID、連通性驗證），僅允許**受該故障影響的題目**在同 commit 補跑 1 次（與閘門 1 的服務故障補跑合併計算至多 1 次，不可疊加；無關的新 commit 不重置補跑次數）；若同一故障再現，立即停手回報使用者，不得再補跑。
   - **數值參數禁令**：**只改數值參數（不論同時修改幾個、調大或調小，例如重試次數、grace 步數、時限或 token 上限）預設不視為實質修復**，不得據此解鎖對已計次未解題的重跑；唯一例外是開發手冊 Step 0 已以結構化證據判定該數值本身就是根源，且該結論已通過獨立審計核對。

4. **整輪 0 解出且 0 提交強制熔斷**：
   - **適用範圍與防拆批**：同一次使用者授權下拆出的多個子批次**合併計算**；僅使用者明文授權的單題 run（總授權題數為 1 題，本就不補位）除外。模式 B 計算時**排除 2 題已解金絲雀題**，僅計受對準的未解題。
   - **結構化口徑**：
     - 解出數以 `evidence/completion-results.json` 的權威解出條件（`solved=true`、`state=confirmed`、`businessOutcome=accepted`，見 §3 第 3 條）為準；
     - 有效提交嘗試數以 `evidence/completion-results.json` 中**排除 `state` 為 `not_sent` 與 `candidate_only` 後的紀錄筆數**為準（與宿主額度消耗口徑一致，含 `intent`、被拒或結果未知者）。`post-fix-verify.py check` 的 `submissions` 欄位屬未排除上述兩種狀態的總筆數，若大於 0 須核對 `evidence/completion-results.json` 的 `state` 欄位確認實際計入筆數；
     - 若 `evidence/completion-results.json` 缺失或不可讀（此時 `post-fix-verify.py check` 會輸出 `solved: null`、`submissions: 0`），`solved` 為 `null` 時其 `submissions` 的 0 **一律視為「未知」**、不可計作 0，並立即依漏斗 1 排查宿主異常退出或落盤失敗；結算含未知時，未釐清前不得繼續補位。
   - **觸發與處置**：當任一完整輪次（或首個分診停點）結算為**權威解出數為 0 且有效提交嘗試數為 0**時，立即觸發熔斷——停止所有滾動補位（不再消耗剩餘預算開新輪或補新題），主控完成本輪所有 run 的離線結構化歸因後直接向使用者回報根源證據與建議，待修復合入新 commit 或取得使用者明確新指示後再繼續。**使用者的新指示不自動解除閘門 1 與閘門 3**；若欲在未修復下重跑已計次題，仍須符合閘門 1 的明文例外條件。

### Step 1：離線 CLI 快篩與四漏斗分診
- **先跑確定性 CLI**：對每筆結束的 run，先用離線查詢工具讀取終態、停止原因、用量與拒絕紀錄，需要時間軸時再用 `events`，不把整段 raw transcript 讀入工程會話：
  ```bash
  npx --no-install tsx scripts/run-query.ts summary <runDir>
  npx --no-install tsx scripts/run-query.ts events <runDir> --tail --limit 200
  ```
  單筆結束即用 `run-query.ts summary` 讀終態／停止原因／用量／拒絕紀錄，並搭配 `evidence/completion-results.json` 核對權威解出與有效提交嘗試數（排除 `not_sent`／`candidate_only`）；到達「批次防空轉閘門」的每輪／每 4-run 停點時強制暫停補位並彙整全批四漏斗統計。
- **診斷順序**：未解題按 [未解題診斷手冊 §1](unsolved-challenge-diagnosis-playbook.md#1-五步診斷流程先結構後機制防止事後歸因偏差) 的五步由外而內核對。
- **按需派唯讀模型**：只有在 `run-query.ts`、`run-report.md` 與 `post-run-diagnosis.md` 仍無法判定語意細節時，才派一個唯讀 Pi 復盤子任務抽取去敏流程事實。
- **四漏斗修復觸發門檻（防止一題一修）**：「立即／累積」是處置時機，與診斷手冊的失敗模式編號 `P1–P12` 無關。

  | 漏斗類別 | 典型訊號 | 處置與觸發門檻 |
  | --- | --- | --- |
  | **1. 環境／引擎故障（立即）** | 容器連不通、callback 無法回連、`ProviderGate` 誤拒、Pi Worker 異常退出、工具映像缺包 | 命中 **1 題**即處置；阻塞整批時同時暫停全批補位：需改倉庫者轉開發軌處理（分級與審計照開發手冊），純環境問題依本節「批次防空轉閘門」第 3 條記錄檢查並僅准受影響題補跑 1 次 |
  | **2. 宿主控制流缺陷** | 長子會話漂移未介入、壓縮後重讀原檔、`static-analyst` 結論未送達 | **立即**：可用 `createStateMachineScenario` 或契約測試穩定重現，或違反 Step 5 的必成立契約，**1 題**即進入 Step 2。**累積**：只有統計或漂移訊號、無法穩定重現時，批次內命中 **2 題以上**（或跨批再現同一模式）才進入 |
  | **3. 通用解題能力缺口（累積）** | 缺通用診斷工具、多步 session／OOB 探測效率低 | 命中 **2 題以上**才沉澱為通用工具或 `product/skills/` 條目（嚴守零單題解法紅線） |
  | **4. 模型或供應商的偶發失誤（不改碼）** | 方向正確但 payload 寫錯、供應商網路錯誤或超時 | 只登記進批次報告與 `docs/local-challenges.md`，不因此轉開發軌；仍受本節「批次防空轉閘門」的停點、補跑上限與熔斷約束。供應商錯誤在同批反覆出現時暫停補位並查連線，由主控依原授權範圍、剩餘預算與防空轉閘門決定繼續或停止，不換模型、不擴大預算；證據顯示是宿主誤判時改歸第 1 類 |

- 涉及機制取捨前，先查 `docs/superpowers/analysis/` 既有開源調研，標明來源等級。
- **達到修復門檻、撰寫修復設計前**，依 [開發手冊 §4 Step 0](multi-model-arch-dev-workflow.md#step-0根源審查先決定該不該修這個機制再決定怎麼修) 做根源審查，先用 [診斷手冊 §1.1](unsolved-challenge-diagnosis-playbook.md#11-根源審查訊號何時不該繼續修補) 的訊號判斷是否需要完整審查；404、登入失敗或單條路線被否定屬正常解題回饋，不進入這項審查。命中漏斗 1–3 時，依本節「批次防空轉閘門」第 3 條停止對命中該漏斗的未解題再開下一輪；只改數值參數（不論數量與方向）預設不視為實質修復，唯一例外是 Step 0 已以結構化證據判定該數值本身就是根源且經獨立審計核對。

### Step 2：驗收預期與修正設計定稿（僅模式 B）
- 主控將分析結論與設計初稿寫入不入庫的 `.devloop/<WP-ID>/design-draft.md`，並**為每項修復事先留下一行可被推翻的驗收預期**（Step 5 須用同一行回填）：

  | 修復 ID（對應模式） | 根源類別與引入來源 | 原失敗訊號 | 有效觀察條件（分母） | 預期改變 | 不應回歸項 |
  | --- | --- | --- | --- | --- | --- |
  | 例：`r24-ref-diff`（`P2`） | `<Step 0 類別>`；`<引入 commit／spec>` | `refsDeliv == 0` 或換路後漏送新 ref | 存在活躍工作簿且發生換路／redirect 的 run | 對應 run 均觸發送達且 `refsDeliv >= 1` | 既有 `method_index` 體積上限與首輪正常路徑 |

- 「不應回歸項」須包含原機制當初要防止的問題。根源類別為「證據不足」時，本輪只補觀測或探針，不寫修復。
- 方案設計、審核與實作一律依 [多模型開發工作流手冊](multi-model-arch-dev-workflow.md) 執行，角色、分級、事實核對與中斷處置以該手冊為準；屬 A 級變更時，送審前另須確認使用者授權。
- 吸收審查或核對意見、砍掉過擬合與低依據改動，寫入定稿規格 `.devloop/<WP-ID>/design-final.md`。

### Step 3：工程實作驗收與評測 Worktree 快照鎖定
- **模式 B** 先在主開發目錄依開發手冊完成實作、契約測試與規格同步。**兩種模式**的目標 commit 都必須已通過驗收命令與反洩露掃描：
  ```bash
  npm run check
  ```
- 評測 worktree 只跑已提交的版本。模式 B 的修復須先取得使用者的 commit 授權；未授權時停在這一步，不以未提交內容代替。
- 由**主控**依序準備評測 worktree、批次與快照，順序不可調換：
  - **跨批計次核對（產生批次前）**：主控先掃描已列明的歷史批次根目錄，以每個 run 內的 `evidence/challenges.json`（run 準備階段即寫入，即使 0 提交也可歸戶）作為題目與 run 對應的主要來源，搭配 `audit-manifest.json`（受審 commit）、`state/run.json` 與 `evidence/completion-results.json` 彙整本批每題的**跨批次、跨會話、跨重啟累計已計次數、所用 commit 與最近分診結論**，連同已掃描的批次根目錄清單寫入實驗派單（或 `.devloop/<WP-ID>/experiment-prompt.md`）。`batch-meta.json` 只用來核對計畫題目，不能當作已啟動 run 的證據。**0 次判定條件**：批次根目錄掃描完整且無該題已啟動 run 時，記為 `0`；若歷史批次目錄缺失、不可讀或無法確認掃描完整（run 目錄存在但缺 `evidence/challenges.json` 即屬無法確認完整），則保守視為已達上限並由主控人工核實，不得推定為 `0`。
  1. 將常駐的評測 worktree（準備方式見 §5.2）切至目標 commit 並執行 `npm run build`。
  2. 用**評測 worktree 內的**產生器建立新的批次目錄（須在該 worktree 之外且尚未存在；題目、預算與其他參數依當次授權）。產生器會把自己所在的倉庫路徑寫進 `run-one.mts` 與 judge；誤用主開發目錄的那一份，快照校驗仍會通過，實際執行的卻是主開發目錄的程式。產生後確認 `run-one.mts` 匯入的 `launch.ts` 位於 `<evalWorktree>`：
     ```bash
     python3 -B -I <evalWorktree>/tests/manual/alibaba-batch-config.py --batch <batch> --challenges <k1,k2,...> <其他參數> --check
     grep -n 'launcher/src/launch.ts' <batch>/run-one.mts
     ```
  3. 在批次目錄落地唯讀驗收紀錄（`<batch>/audit-manifest.json`），鎖定**完整執行快照**（`HEAD`、[腳本](../tests/manual/post-fix-verify.py)的 `SNAPSHOT_PATHS` 與 `dist/` 的實際位元組摘要；涵蓋與未涵蓋範圍見 [V28 規格](superpowers/specs/2026-12-25-design-v28-deterministic-eval-and-snapshot-fixes.md) §2.3），並填入授權範圍、獨立審計參考、測試結果與反洩露狀態。先做這一步會建立批次目錄，使產生器以 `batch_must_be_new` 失敗：
     ```bash
     python3 -B -I <evalWorktree>/tests/manual/post-fix-verify.py snapshot --repo <evalWorktree> --out <batch>/audit-manifest.json
     ```
  > 註：不得以 `git diff` 代替上述快照：它看不到被忽略的檔案、`assume-unchanged` 的改動與符號連結的目標內容。涵蓋路徑內若有符號連結、特殊檔案、不可讀檔案或 `.env`，工具會直接失敗；先排除該項目再重新鎖定。`independentAudit` 須為物件並填 `author` 與 `reviewer`，不接受字串；舊格式的 manifest 須重新產生。

### Step 4：派發 Pi 實驗角色執行（對受審快照唯讀）
- 將授權邊界（模式 A／B、題目清單、並發數、單題時間與 token 上限、模型／provider、每題跨批計次上限、已掃描批次根目錄與歷史計次／最近分診清單（依 §4 批次防空轉閘門，未解題至多計次 1 次、新 commit 不自動重置；若有模式 B 修復復測（記修復 ID 與引入 commit）、金絲雀用途、服務故障／純環境補跑或使用者明文例外，須列明對應依據；與設定檔內單次模型請求的 `maxProviderRetries` 無關）、不可改倉庫與驗收紀錄）寫入實驗派單或 `.devloop/<WP-ID>/experiment-prompt.md`。
- 實驗角色使用 §1 的 **Pi DeepSeek V4.1 Flash High**；未經使用者指示不得改派其他模型。
- 離線預檢（在評測 worktree 執行，任一項不符或驗收紀錄缺授權／獨立審計／測試／反洩露欄位即停）：
  1. 派單附有已掃描批次根目錄與本批每題的歷史計次／最近分診清單，且清單內無超限題目（若為已解金絲雀用途、尚未消費的閘門 3 修復復測、補跑上限內之服務故障／純環境補跑，或使用者明文例外，須附對應依據）；缺清單或超限無依據即停；
  2. 執行版本鎖定校驗通過，且 `run-one.mts` 匯入的 `launch.ts` 位於評測 worktree：
     ```bash
     python3 -B -I tests/manual/post-fix-verify.py verify --repo <evalWorktree> --manifest <batch>/audit-manifest.json
     ```
  3. `docker image inspect ctf-tool-image:dev --format '{{.Id}}'` 一致；
  4. 引擎版本一致：`npm ls @earendil-works/pi-coding-agent @earendil-works/pi-ai @earendil-works/pi-agent-core` 列出的版本與 `package.json` 宣告的一致，且 `node --version` 符合 `package.json` 的 `engines`（`>=24`）；
  5. 所需目標埠空閒：`ss -ltnH 'sport = :<port>'` 沒有輸出（該命令的退出碼不代表是否占用；macOS 用 `lsof -iTCP:<port> -sTCP:LISTEN`）；
  6. **只在該批使用 provider relay 時**：relay 埠空閒，啟動後 `GET http://127.0.0.1:<relayPort>/healthz` 回 200。倉庫不提供 relay 腳本，預設由 Pi Worker 直連 `.env` 設定的端點與代理。
- **實驗角色對 `audit-manifest.json` 與評測 worktree 只讀**；嚴禁改碼後自行重算摘要放行。
- 執行完畢立即清理題目容器與網路（`docker compose ... -p <project> down -v --remove-orphans`），有 relay 時一併停止，確認無殘留容器／監聽埠，撰寫 `run-report.md`（僅未解出時另寫 `post-run-diagnosis.md`）。

### Step 5：主控獨立核對與「解決後成效校驗」
- **步驟 5a（結果與邊界核對）**：主控直接核對 `evidence/completion-results.json`、`evidence/gate-ledger.json`（`ProviderGate` 拒絕碼與逾時；Pi Worker 異常退出時可能沒有此檔，記「未知」）、`state/run.json`、`docker ps -a`、監聽埠，並重跑一次 `post-fix-verify.py verify` 確認實驗期間評測 worktree 與 `dist/` 未被改動。
- **步驟 5b（離線成效校驗）**：對本批（及必要時前序對照批）執行唯讀離線核對腳本，取得機械化的分子／分母、異常例外與最小反例 `seq`：
  ```bash
  python3 -B -I tests/manual/post-fix-verify.py check <runDir1> [<runDir2> ...] --manifest <batch>/audit-manifest.json --repo <evalWorktree>
  ```
- **步驟 5c（更新題庫與回填驗收表）**：兩種模式都在主開發目錄同步更新 [本機題目清單](local-challenges.md) 的結構化解題狀態（不寫 flag 或解法）。模式 B 另用 Step 2 的同一行回填本批結果（直接附在既有 `run-report.md`／`report.md`，不另建獨立 gate）：
  - **有效分母**：只計實際遇到原壓力／觸發條件的次數；沒遇到記「未曝露」，缺日誌記「未知」。同題多輪分開計，跨題結論只計遇過相同條件的題。
  - **按條目去重與例外抽核**：對非阻擋警語（如 `P6` `tested_non_exec`）須按條目去重，區分「首次提醒／已更正／直到終態仍被引用」；對允許的例外出口（如 `closures > 0` 且 `critic == 0` 附 `skip_review_reason`）須人工抽核當時有無應審條目與紀錄依據。
  - **橫向無回歸**：確認 2 題金絲雀已解題沒有出現回歸。
- **升級與回退判準**：
  - **原失敗訊號再現**：在有效分母內再次出現時，先回到 Step 0 重新審查原機制的前提與補丁史，不直接在同一位置加下一個補丁；分母為 0 記「未曝露」，不能據此判定修復有效或無效。
  - **必成立契約**（如版本一致、Critic 視圖不截斷）：出現 **1 筆可重現反例**即判定未成立。
  - **非阻擋警語**（如 `tested_non_exec`）：反覆再現先觸發成效復核；**僅當同時滿足「宿主可信欄位可精準判定＋正當例外可辨識＋合成測試同時覆蓋原失敗與合法反例」**時，才提議升格為硬約束；涉及語義判斷保留人工抽核。
  - **確認既有契約回歸或超出授權版本**：立即停用該版本作為驗收基準，保留原始紀錄並退回上一個已審版本。
- 僅在用戶明確授權時才執行 `git commit`（不含 `check.err`，提交署名見 [開發手冊 §4 Step 4](multi-model-arch-dev-workflow.md#step-4主控獨立驗證反洩露檢查與收尾)）或 `git push`。

## 5. 隔離規範：多題並發與「邊跑題邊開發」

### 5.1 並發多題實驗隔離（預設並發 2 題）
同時跑多題時，每道題目**必須完全資源隔離**，避免容器、埠號、日誌與進程互相干擾。提高並發須在當次授權寫明，並先確認主機記憶體與 swap 有餘裕：曾有 5 並發批次因整台主機停頓而全部失敗。

| 隔離維度 | 規定做法 | 避免的衝突 |
| --- | --- | --- |
| **子代理線程** | 每題獨立一個 `delegate_task`（並行送出 N 個 async 任務）；單題完成清理後，**僅在未觸發 §4 批次防空轉閘門（分診停點、漏斗 1–3 停止條件、整輪零成果熔斷與未解題跨批計次上限）的前提下**，才於該空出槽位補位下一道**在當次授權與先前既有批次均無已計次 run 的新題** | 互不阻塞、縮短整批牆鐘時間 |
| **批次目錄與設定** | 同批題目以**單次** `alibaba-batch-config.py --batch <batch> --challenges <k1,k2,...>` 產生，共用 `<batch>/`；設定、compose override 按題命名，每題報告另以題名區分。不要逐題分次產生：腳本看不到尚未啟動的題目，會重複分配埠與網段。不用該腳本的批次才按 `<batch>/<challenge>/` 分目錄，並手動錯開埠與網段 | 避免覆寫 `batch-meta.json` 與報告、埠或 `/24` 網段相撞 |
| **Docker Compose 專案名** | `-p ctf-<batchShort>-<challengeLower>` | 避免 `down -v` 誤刪其他並發題目的容器與網路 |
| **題目目標本機埠** | 使用腳本分配的埠；手動批次依 `docs/local-challenges.md` 錯開（如 `18000`–`18008`） | 避免 Docker port binding 衝突 |
| **Provider Relay（僅在使用時）** | 每題獨立 relay 埠（如 `8031`、`8032`）與獨立 `logs/relay.jsonl`，Pi 設定的 `baseUrl` 指向該題專屬 relay 埠 | 避免一題結束停掉 relay 時把其他並發題的在途模型呼叫打斷 |
| **清理檢查** | 每題只清理自己的 `-p <project>` 與自己啟動的進程 PID，**不得**執行會影響他題的全局 `docker` 或 `pkill` | 避免誤殺同批進行中的題目 |

### 5.2 雙軌隔離：常駐評測 Worktree 與主開發目錄分離
- **常駐評測 Worktree（跑題軌）**：建立一個獨立的 `git worktree`（如 `../ctf-eval-runner`）專責鎖定受審快照與執行在途實驗；批次進行中嚴禁於此目錄改碼、切換 commit 或重跑 `npm run build`。
- **首次準備**：新 worktree 沒有依賴、`.env` 與題目目錄，由主控在主倉庫根目錄執行：
  ```bash
  git worktree add --detach ../ctf-eval-runner <commit>
  ln -s "$PWD/.env" ../ctf-eval-runner/.env
  ln -s "$PWD/external_labs" ../ctf-eval-runner/external_labs
  (cd ../ctf-eval-runner && npm ci --legacy-peer-deps && npm run build)
  ```
  兩個連結都在快照涵蓋路徑之外，不影響鎖定；`git status` 會把 `external_labs` 連結列為未追蹤，屬預期；`.env` 只連結不複製，避免多一份憑證。
- **主倉庫目錄（開發修復軌）**：供主控與開發角色在背景跑題時歸因上一批、修改代碼、跑 `npm run test:fast` 與審計，不改動評測 worktree。兩軌仍共用主機資源，記憶體不足時先延後完整驗收。
- **匯合更新**：開發軌有新 commit 通過 `npm run check` 與所需審計，且當前批次已跑完時，在評測 worktree 執行 `git switch --detach <commit>`；`package-lock.json` 有變時重跑 `npm ci --legacy-peer-deps`。再依 Step 3 的順序建置、產生批次並鎖定快照。若要對已計次未解題復測，須先確認該新 commit 含有**尚未用於該題復測的**實質修復（每項已審實質修復對每題只放行 1 次模式 B 復測，後代 commit 不另行解鎖；且只改數值參數不論數量與方向預設不視為實質修復，除非 Step 0 已以結構化證據判定該數值本身就是根源且經獨立審計核對），並依 §4 改以模式 B 執行。

## 6. 非輪詢等待與暫時錯誤恢復

- **被動等待**：派發 async `delegate_task` 後禁止 `sleep`／輪詢；在需要保持會話等待（例如 `/goal`）時，使用 `schedule(DurationSeconds=..., TimerCondition="any")` 等待子任務自動喚醒，喚醒後先取消未觸發的舊 timer 再安排下一個。
- **暫時連線中斷恢復**：若子代理在啟動 run 前遇暫時網路／TLS 錯誤（如 `SELF_SIGNED_CERT_IN_CHAIN`），先檢查 `runs/` 是否為空、容器與監聽埠是否空閒，確認零副作用與零額度消耗後，再按原授權與範圍恢復執行。
