---
spec_schema_version: 1
spec_ids: [multi-model-dev-workflow]
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-28T13:05:00+09:00"
---

# 當前開發交接

主會話／協調負責人：T3 開發主控會話
項目根與主工作區：`ctf_agent` 專案根（本倉庫根目錄），分支 `cage_branch`
本文件由主會話維護；子會話返回本區結果和狀態，不更新此處。

## 當前焦點

- **最新修復包 `c1e2f11d` 與批次 `eval-pi-web-20261228-watchdog-4web-25m`**：檢查點牆鐘寬限、`recovery-critic` 推理 watchdog、知識漏斗角色口徑；Opus 前後 APPROVE，`npm run check` 108 檔／4,530 項通過。四題各 1 次：0 解出、0 提交、無 provider／engine 錯誤；四題 checkpoint_grace_exhausted 皆曝露、MHGA／next-challenge critic watchdog 隔離各 1 次；gate 4 熔斷停批。
- **前一批修復包 `6ce853db` 與四題復測批 `eval-pi-web-20261228-protocolfix-4web-25m`**：修復 redirect resume 認定、HTTP transport 封閉投影與 `httpBatch` 失敗計數；Opus 5.6 High 前後審計 `APPROVE`，`npm run check` 108 檔／4,490 項通過。四題（`wee1`、`Fileury`、`MHGA`、`next-challenge`）各跑 1 次：全部 `time_exhausted`、0 提交、0 解出；無 provider／engine 錯誤；清理完成，快照 verify/check 通過；依閘門 4 停批回報。
- **前一批 `d88e14da` 修復包與 `eval-pi-web-20261228-readfix-4web-25m`**：27 檔文件／程式修復，Opus 實作前後 APPROVE，`npm run check` 108 檔／4,454 項；新樣本批四題中 `Jtools` 解出（1 confirmed 提交），`bypassit2`／`ezbean`／`Easy_Login` 未解；無 provider／engine 錯誤。
- **使用者已記錄常設授權（2026-12-28，`/goal` 解出所有 Web 中等難度題）**：目標題目為四道歷史未解 medium：`2023-web-wee1`、`2026-web-Fileury`、`2026-web-MHGA`、`2026-web-next-challenge`；**不加入 `Easy_Login` 回歸**；環境 local Docker、Pi SDK；求解模型 `volcano-plan/deepseek-v4.1-flash`（thinking high）；每題 25 分鐘（1,500,000 ms）／3,000,000 observable tokens；最多 2 並發；按單題預算、不另設總額上限。使用者同意「先修復再復測」並明確表示此授權記錄起來、下次不用再問；在此目標範圍內沿用（除使用者另有指示）。排除邊界：`bytecode_ballet` 實為 reverse 且無映像／端口、`seizure cipher` 無本機資產／映像／已核對 judge，皆排除。
- 上一輪已完成[模式 C 能力歸因](../multi-model-solving-workflow.md#模式-c歷史復盤與工程分流)（四筆 Part A＋Part B 對照）；本輪以獨立 Step 0 與使用者選定的新樣本批接續，原工作流文件仍保留。
- 模式 B 修復驗證批 `eval-pi-web-20261227-modeb-lengthfix-4web-2canary-35m` 已於閘門 4 熔斷後停止，不再滾動補位。
- 受審 commit：`74f26de4`；修復 ID：`length-turn-boundary-compaction`（`docs/superpowers/specs/2026-12-27-design-host-compaction-length-turn-boundary.md`）。
- 批次證據：`eval-pi-web-20261227-modeb-lengthfix-4web-2canary-35m` 批次目錄下的 `report.md`、`audit-manifest.json`、各題 `*.run-report.md`／`*.post-run-diagnosis.md`；主控 `post-fix-verify.py verify` 與 `check` 均 PASS，5 個完成 run 清理完成，所有目標埠已釋放。
- 上批題庫與交接已由 `a090b317` 提交。本次主控已依每次執行的結構化紀錄，向[題庫批次表](../local-challenges.md#22-批次記錄)補登原先漏列的 R2–R4 共 23 次。六批均納入計次，未變更題目狀態。

## 本輪檢查點／Critic watchdog 修復包（2026-12-28）

- **protocolfix 後窄 Step 0（唯讀）**：`dispatch.resume` 與 `httpBatch` 投影生效，但四題仍 0 提交。`next-challenge` `turn_wall_clock` checkpoint 後 Solver 再燒 613.4s（10.2m），Critic 單次 183.7s／32k reasoning tokens／output=0；知識漏斗 `read` 未排除非求解角色（3/4 題 read 全來自 static-analyst）；重度推理佔 next-challenge 67% 牆鐘，四題 token 僅用 22–46%。主要剩餘限制為模型策略與時間交互，無安全宿主捷徑。
- **使用者裁決**：2026-12-28 選 A（不改模型與 25m／3M，先做窄宿主修復再復測）。
- **修復包**：commit `c1e2f11d`（`fix(control): add checkpoint wall-clock grace and critic reasoning watchdog`，20 檔）。新增 `solverCheckpointGraceMs`（`eval-current` 240000 ms；檢查點 presented 後與呼叫數寬限先到者進 closure；`post_compaction` 牆鐘只在 `model.call` 准入判定，避免同批平行工具造成不可逆收束）、`roleReasoningTimeoutMs`（`eval-current` 僅 `recovery-critic` 120000 ms；host watchdog 於 stream_activity／checkDetailed／timingReason 一致套用）、知識漏斗 `delivered`／`read` 統一排除七個非求解角色；補 `grace_remaining_min` 投影、schema／loader／launch 透傳、文件與契約測試。設計與審計見 `.devloop/checkpoint-watchdog-fix-20261228/`。
- **驗收**：Opus 5.6 High 實作前（三輪至 APPROVE）與實作後審計 `APPROVE`；主控 `npm run check` 108 檔／4,530 項全過（首次 devloop-write-verify 計時 flake，單檔重跑 25/25 過）、`devloop index --check`、`devloop leak-scan`、`git diff --check` 通過。未 push。
- **批次**：`eval-pi-web-20261228-watchdog-4web-25m`（受審 `c1e2f11d`；25m／3M；2 並發；四題各 1 次；快照與 `post-fix-verify.py check` PASS；清理完成）。四題 0 解出、0 提交、無 provider／engine 錯誤，gate 4 熔斷停批：`wee1` `run_49bc0945`（deadline，141 calls，1,333,380 tokens；checkpoint_grace_exhausted 1、time_reserve 1；funnel delivered 2、read 0）；`Fileury` `run_15144659`（time_exhausted，128 calls，775,028 tokens；checkpoint_grace_exhausted 1／elapsed 304.6s、time_reserve 1；funnel delivered 2、read 0）；`MHGA` `run_a065237c`（time_exhausted，144 calls，848,874 tokens；recovery-critic reasoning_timeout 121.6s 隔離 1；checkpoint_grace_exhausted 1、time_reserve 1；funnel delivered 2、read 0）；`next-challenge` `run_36d3f3a9`（time_exhausted，99 calls，617,269 tokens；recovery-critic reasoning_timeout 123.4s 隔離 1；checkpoint_grace_exhausted 1／elapsed 311.5s、time_reserve 1；funnel suggested 6、delivered 4、read 3）。合計 3,574,551 observable tokens。四題皆未形成 candidate／提交；修復機制已曝露但未改變本批判決。gate 4 熔斷，暫不開新批、不重跑；下一步先做離線 Step 0 或由使用者裁決（模型／預算／能力邊界）。

## 本輪 protocolfix 復測批（2026-12-28）

- **修復包**：commit `6ce853db`（`fix(control): count resumed redirects and project HTTP transport failures`，11 檔）。`domainDispatchedSince` 接受 Critic redirect 後同題 domain-solver 的 `dispatch.register`／`dispatch.resume`；`http.request` 失敗的 `phase/durationMs/bytesReceived/statusCode` 封閉投影與 `http.batch` 七欄計數（`total/ok/failed/connectionReset/timeout/cancelled/other`）寫入結構化紀錄；`denialCategory` 只留 `progress.jsonl`，不進模型 digest。設計與審計見 `.devloop/protocol-turn-fix-20261228/`。
- **驗收**：Opus 5.6 High 實作前（v2）與實作後審計均 `APPROVE`；`npm run check` 通過 108 檔／4,490 項；索引、反洩露、diff 檢查通過；快照鎖定 `6ce853db`，`post-fix-verify.py verify`／`check` 通過；四題容器與埠已清理，無 provider／engine 錯誤。
- **授權**：使用者 2026-12-28 常設授權：四道歷史未解 medium（`wee1`、`Fileury`、`MHGA`、`next-challenge`），不加入 `Easy_Login` 回歸；local Docker、Pi SDK、`volcano-plan/deepseek-v4.1-flash#high`；每題 25 分鐘／3,000,000 observable tokens；2 並發；按單題預算；此目標下不再重問。
- **結果**（四題各 1 次，全部 `time_exhausted`、0 有效提交、0 解出）：`run_5028b723`（`wee1`，185 calls，1,390,254 tokens，read 2、delivered 5，2 closure）；`run_28ff8bde`（`Fileury`，129 calls，1,009,185 tokens，read 5、suggestedRead 2/2，1 closure）；`run_98f592da`（`MHGA`，158 calls，1,114,507 tokens，read 2、suggestedRead 1/2，5 host rounds）；`run_ce984bef`（`next-challenge`，65 calls，646,968 tokens，suggested 6、delivered 0，read 2）。四題皆有終態、providerErrorCounts={}、engine-errors 不存在；gate 4 熔斷停批，未重跑。
- **新觀察**：`httpBatch` 投影已生效（Fileury 3、wee1 4、next-challenge 10 筆），無 HTTP reset 因此 `transport` facts 0；但 `next-challenge` 有 suggested 6／delivered 0（`skill_references` 未送達），且 65 calls 耗 25 分鐘；四題仍 0 提交，顯示協議／知識投影修復未改變本批解題收斂結果，未解主因仍需下一個離線 Step 0（不先重跑）。
- **收口**：本批無補跑、無重跑；工作區 `docs/local-challenges.md` 與本交接已更新。`6ce853db` 以前的 d88e14da 批次紀錄亦已納入題庫表。未 push。

## 本輪修復包與新樣本批（2026-12-28）

- **修復包**：commit `d88e14da`（`fix(skill): align reference reads with skill tool and audit knowledge funnel`，27 檔）。內容：模型可見指引統一改 `skill({name, file})` 與 `references/<檔名>.md`；coordinator/static-analyst 只記 `knowledge.signal`，不改 V14 送達與 peer 角色；`assignment.ts` 保留提交順序並另記 `assign.recommended`；`audit-projection.ts` 放行 `context.presented`／`knowledge.signal`／`assign.recommended` 封閉鍵；`progressDigest` 對三事件清空 facts；前提驗證等重複規則收斂至 `product/AGENTS.md`。設計與審計見 `.devloop/knowledge-contract-fix-20261227/`。
- **修復驗收**：`npm run check` 108 檔／4,454 項、`devloop index --check`、`leak-scan`、`git diff --check` 通過；Claude Opus 5.6 High 實作前（v2）與實作後審計均 `APPROVE`。`product/AGENTS.md` 2,993/3,000 B、`static-analyst.md` 1,996/2,000 B、最大 `SKILL.md` 2,480/2,500 B；未調高任何基線。
- **批次**：`eval-pi-web-20261228-readfix-4web-25m`，受審 commit `d88e14da`，Pi SDK 1.11.0，求解模型 `volcano-plan/deepseek-v4.1-flash#high`，25 分鐘／2,000,000 observable tokens／題，最多 2 並發，每題 1 次。使用者原選 5 題，`seizure cipher` 因本機無題目資產、映像或已核對 judge 已排除且不替換；實際執行 4 題（2 道先前未解復測＋2 道從未在 Pi 跑過的 medium 對照）。`bypassit2`／`ezbean` 先前 2026-12-26 Pi runs 各 2 次均為 engine/provider/deadline 錯誤，本批依使用者明文指定各 1 次。
- **批次核對**：`post-fix-verify.py verify` 與 `check` 通過（4 個 run 均有終態，清理完成，無殘留容器／埠，無 provider／engine 錯誤）；`audit-manifest.json` 已鎖定 `d88e14da` 與核對紀錄；四份 `*.run-report.md` 已落盤（實驗角色連線中斷前完成 4 次 run 與清理，主控以結構化資料核對並由唯讀子任務補寫兩份缺漏報告，未重跑）。

| run 前綴 | 類型 | 終態 | admitted calls | observable tokens | 提交／解出 | 知識漏斗（read；suggestedRead；suggestedDelivered） | 行為摘要 |
| --- | --- | --- | ---: | ---: | --- | --- | --- |
| `run_0e36a3df` | 未解復測 | time_exhausted | 145 | 1,125,248 | 0／0 | 5；2/2；2/2 | 45 experiments；2 closures（grace、time_reserve）；3 completions；後段未形成提交 |
| `run_a0483341` | 未解復測 | no_progress | 164 | 902,017 | 0／0 | 3；2/2；2/2 | 7 host rounds、10 completions、20 progress notes、4 checkpoints、53 experiments；重複交回與續開 |
| `run_626b2cb4` | medium 對照 | solved | 42 | 99,735 | 1／confirmed／accepted | 1；0/4；2/4 | 4 分 17 秒；無 critic；15 experiments；正常解出 |
| `run_b980ef9b` | medium 對照 | no_progress | 136 | 371,421 | 0／0 | 2；0/5；4/5 | 2 rounds、剩餘 916,640 ms（約 15 分）；僅 7 experiments、7 job／20 HTTP、11 次 connection reset 拒絕；coordinator 48／critic 20 呼叫 |

- **三項觀察**：
  1. 參考檔讀取契約修復生效：四筆 run 都出現 `knowledge.signal` 的 `read`（5／3／1／2 次），`suggestedRead` 在兩道未解復測均為 2/2；不再依賴原生 `read`。注意 `usedSignals.skillCalls` 與 funnel `suggested` 自本版起涵蓋更多來源，跨版本不可直接比較。
  2. medium 對照為 1/2 解出：`run_626b2cb4` 在 4 分 17 秒、42 calls 解出，顯示 Pi／DeepSeek 在此題未受協議稅拖垮；另一題在剩餘約 15 分時以 `no_progress` 結束（僅 7 次 job、20 次 HTTP、11 次 connection reset），需另做結構化 Step 0，不能由 provider／engine（0 錯誤）解釋。
  3. 中後段停擺／協議負擔仍是跨題候選：`run_b980ef9b` 136 calls 僅 7 experiments、2 rounds 即收束且剩 15 分；`run_a0483341` 7 rounds／10 completions／20 progress notes；`run_0e36a3df` 2 closures 後時間耗盡且未提交。下一輪若要改善解題能力，優先做「協議減負與中後段實驗推進」的窄 Step 0（含 connection reset 與 `no_progress` 停止路徑），不先疊提示詞或再開老題重跑。
- **本批未完成／後續**：`seizure cipher` 待本機具備資產、映像與已核對 judge 才可執行；本批 4 題無重跑、無補位。修復包已提交本機 `d88e14da`（未 push）；批次紀錄與交接尚在工作區未提交。
- **新樣本批後的窄 Step 0（協議減負與中後段推進）**：Gemini 4 Neon High 只讀結構化資料完成，主控已核對重點：
  - `run_b980ef9b`（medium 對照）在剩餘 916,640 ms 時 `no_progress`：宿主 `noProgressRounds=2`；Round 1 只派 Critic（10 calls）、Round 2 的 `http.batch` 2 項全 `response_head` reset（0 實驗），再派 Critic/stop；全 run 21 次 HTTP 皆 0 回應、11 次 `response_head` reset。`target-reachability` 只認 `ECONNREFUSED`，沒有「連續 0 回應 reset」宿主事實；`audit-projection` 也丟掉 `tool.execute` 的 transport 診斷與 `http.batch` 全失敗細節。reset 的服務端／容器根因仍未知，需執行期日誌或隔離檢查，不能先猜。
  - `run_a0483341` 的 7 rounds／10 completions／20 progress notes 是 `stop_and_report(capability_gap, skip)` → 宿主開新回合 → `dispatch.resume` 同一 Solver（每輪 1–4 實驗）的拉鋸；`audit-view.domainDispatchedSince` 只認 `dispatch.register`，resume 後已執行 36 次實驗仍掛 `critic_redirect_unexecuted=1`（已證實的宿主要件錯位）。
  - `run_0e36a3df` 的 2 closures 分別是 `checkpoint_grace_exhausted`／`time_reserve` 後寬限耗盡觸發 cap；`recon.note` 缺 `slot` 被拒 2 次、duplicate completion 2 次屬既有機制；45 次實驗未收斂成候選仍屬策略／能力，不是宿主阻擋。
  - 可觀測性：新批 4 筆都已出現 `knowledge.signal`／`context.presented` facts／`assign.recommended`／`knowledge.funnel`；但 11 次 `read` 全部來自 `static-analyst`，`domain-solver` `read=0`（部分可能因參考正文已隨 `skill_references` 內聯送達），`knowledge.funnel` 不分角色會使 read rate 易被誤讀；`progress.jsonl` 仍看不到 `context.presented.mode/bytes/workbook`、transport 診斷與 `http.batch` 單項錯誤。
  - 下一步候選（未改碼）：(A) HTTP 0 回應 reset 的宿主事實與封閉投影（需先查清 Easy_Login 服務端／容器根因）；(B) 修正 `dispatch.resume` 的 redirect 執行認定，並審查 `stop_and_report`→新回合→resume 的無效回合（需先抽查 `run_a0483341` Round 1–5 實驗語意與既有契約測試）。在真實 run 授權前不改碼、不開批。

## 本輪工作流修訂與能力歸因狀態

- **修訂文件**：[做題手冊](../multi-model-solving-workflow.md)、[診斷手冊](../unsolved-challenge-diagnosis-playbook.md)（新增 §1.2）、[工作流設計](designs/workflow/multi-model-dev-workflow.md)、[索引](README.md)、[本機題目清單](../local-challenges.md)。內容新增受控參考流程對照、能力歸因 `A1–A6`、Part A／Part B 分離、去敏邊界、完成條件與改進分流；工程閘門 1–4、評測隔離與有限比較保留。規則全文只在診斷手冊 §1.2。
- **選樣（主控在讀參考前完成）**：依 §1.2 每題至多 1 筆代表性 run；取最新受審版本中未權威解出、時限設定 ≥ 30 分鐘、有實際派發、已排除漏斗 1 者。四筆如下，均已凍結 Part A（暫存 `.devloop/solving-capability-eval-20261227/parta/`，不入庫；均標記「非盲，已讀舊診斷」）。
- 對照狀態：**四筆皆已對照**。授權依據：使用者明示「授權以上四筆唯讀對照，單題目 token 上限 3M」；由 Pi 唯讀復盤角色（DeepSeek V4.1 Flash High）執行，只讀各題 `solution/solve.sh` 與該 run 結構化欄位。主控已核對引用 `seq` 存在與宿主事件一致，並將 Part A（凍結）＋Part B（去敏整理）寫入各批次目錄的 `modec-flow-gap-<runShort>.md`（倉庫外，不覆寫原檔）。原始回傳較具體的機制詞未落盤；僅主控會話與 T3 紀錄曾見，屬已登錄的殘餘風險。

| 代表性 run | 受審版本 | 首個實質斷點 | 能力歸因摘要（去敏） | 處置 |
| --- | --- | --- | --- | --- |
| `run_b7d8f39f` | `74f26de4` | 構造/驗證階段 seq 1788（2037 該路徑被否定） | 主 A5 構造未收斂原因未定；次 A4 方法紀律訊號；A2 無可重現缺陷；A6 保留於未實測後段 | 觀察，不改碼 |
| `run_079a6a32` | `74f26de4` | 推進下一階段前提 seq 1698 | 主 A3 通用知識/工具內容缺口；次 A4；A1／A2 已排除 | 單題觀察（未達跨 ≥2 同類缺口） |
| `run_3d91b8d1` | `74f26de4` | 互動序列收斂 seq 2445 | 主 A5；次 A4；A6 部分（A3／A4 分界未能定案） | 觀察，不改碼 |
| `run_5103c35b` | `0f47ddfa` | 內部可達面→條件改寫交界 seq 1036 | 主 A5；A3／A4 候選；A6 保留 | 單題觀察／局部停點 |

- 跨題結論：四筆均無 A1 環境／供給故障，無可證實的 A2 宿主控制流缺陷；首個斷點都在中後段構造、前提或收斂階段，最後以 `time_exhausted`（約 112–119 秒保留量）結束且 0 權威解出。各筆 A3／A4 訊號不是「同一具體缺口」，未達漏斗 3 的跨 ≥2 題門檻，因此**不修改產品方法資產、不新增提示詞、不開新實驗、不重跑**。
- 後續可離線處理的候選（未達立即改碼門檻）：(1) A4 相關規則在 `product/pi/agents/` 與既有 Skill 已有同義條文，任何改動須先做 Step 0 審查，不得原地疊加提示詞；(2) 三筆 run 的知識漏斗顯示建議知識 delivered/read 轉化偏低（其中一筆建議未送達、兩筆 read 為 0），內容相關性未證實，先作觀察；(3) 工作簿摘要截斷（≤120 字）使 A3／A4 邊界多次無法判定，屬復盤證據缺口，後續若改資料呈現須另走開發流程。
- 本次四筆代表性能力歸因完成；全批工程分診的未查文字主張與舊停點依下節保留，未重掃已核實的計數與通知。

## 模式 C 的跨批核對

範圍為 2026-12-27 六個本機評測批次，按批次目錄 `eval-pi-web-20261227-` 後綴定位。主控核對各批 `audit-manifest.json` 的受審版本，以 `evidence/challenges.json` 歸戶，依 `state/run.json`、`evidence/completion-results.json` 和 `progress.jsonl` 分開計算。下表按 run 計數，含異常退出，不扣除失敗消耗。對照題單列。

| 批次後綴 | 受審版本 | 原未解題啟動 | 已知終態 | 有效提交／權威解出 | 對照題解出／執行 |
| --- | --- | ---: | --- | --- | --- |
| `4web-35m` | `3e5528b6` | 4 | 3 超時、1 無進展 | 0／0 | — |
| `4web-35m-r2` | `3e5528b6` | 2 | 2 錯誤 | 0／0 | — |
| `4web-35m-r3` | `3e5528b6` | 13 | 10 超時、3 無進展 | 1 次被拒／0 | — |
| `4web-35m-r4` | `0f47ddfa` | 8 | 6 超時、1 錯誤、1 未知 | 已知 7 次為 0／0，另 1 次未知 | — |
| `modeb-fix-4web-2canary-35m` | `370967b4` | 3 | 3 超時 | 0／0 | 2／2 |
| `modeb-lengthfix-4web-2canary-35m` | `74f26de4` | 3 | 3 超時 | 0／0 | 2／2 |

- 原未解題 33 次中，32 次有終態。R4 的 `run_3dc042a3` 最後可見 `seq=511`（`model.settled`，當次呼叫 `cancelled`）。`progress.md`、`control-audit.json`、`completion-results.json` 和 `state/run.json` 均缺，無法由呼叫取消判定整個 run 的終態或中斷原因。保留計次，不能推斷未提交或自行重試。已解對照題 4 次不能抵銷原題結果。
- 兩次模式 B 的原未解題中，`post_compaction` 檢查點解除事件與觸發事件分別為 5／6 和 5／5。各批均有 3 次超時，不能由事件計數推論任務收益。最新一批的原始壓縮反例未曝露，不能藉此重跑。
- 兩次模式 B 各 3 次原未解題的 `control-audit.json` 中，獲准的 `task.completion` 分別有 25、22 筆。逐 run 以父會話、`ref`、`messageID` 配對，每筆都有且僅有一筆後續 `task.delivered`。各批另有一筆取消後的送達，`solver.closure.cap.wake` 記作 `already_delivered`（`run_b4972646` 的 1400→1401、`run_079a6a32` 的 663→664），不併入一般完成通知。依 [consumeNotices](../../apps/launcher/src/control/dispatch-state.ts) 與 [父請求准入](../../apps/launcher/src/control-service.ts)，在同一父會話用 `admitNo` 對照 `model.call` 和 `model.settled`。47 筆都進入完成通知後首個獲准的父請求（`primary`），通知到送達的稽核時間差為 20–199 毫秒，這些請求均為 `completed`。可排除這批通知漏送或跳過首個父請求，仍無從判定內容完整或處置正確。
- 36 份已落盤的 `evidence/learning.json` 均記錄零次學習請求，缺檔者未知。跨批復盤留在開發側，不改寫執行期學習或隔離設定。

## 逐組核對原始未達標範圍

上輪只核實缺檔和通知，漏查主群。本次以六批各 run 的 `challenges.json` 歸戶，用 `run-query.ts summary --json`、`progress.jsonl`、`state/run.json` 及 `completion-results.json` 核對。六批 37 個相異 run，原題 4 題共 33 次，對照 2 題共 4 次，未啟動者不計。36 份狀態檔均為 35 分、3M tokens 上限，缺檔者的實際設定與用量未知。表中題數只在組內去重。

| 受審版本 | 終態 | 題數／run 數 | 舊診斷配對 | 其中有寬限耗盡事件的 run | 有效提交 |
| --- | --- | ---: | ---: | ---: | ---: |
| `3e5528b6` | 時間收尾 | 4／13 | 13 | 13 | 1 次被拒 |
| `0f47ddfa` | 時間收尾 | 4／6 | 6 | 6 | 0 |
| `370967b4` | 時間收尾 | 3／3 | 3 | 1 | 0 |
| `74f26de4` | 時間收尾 | 3／3 | 3 | 1 | 0 |
| `3e5528b6` | 無進展 | 3／4 | 4 | 3 | 0 |
| `3e5528b6` | 引擎異常 | 2／2 | 0 | 0 | 0 |
| `0f47ddfa` | 引擎異常 | 1／1 | 0 | 0 | 0 |
| `0f47ddfa` | 缺終態 | 1／1 | 0 | 未知 | 未知 |

- **診斷核對範圍**。29 份 `*.post-run-diagnosis.md` 均有同名 `*.run-report.md` 可唯一對應 run，其中 25 份診斷本身也有 run 短識別碼。29 份首個終態代碼均與同 run 的 `run.end` 一致。有一份同時提到兩種終態，`run_d976518b` 以 seq 2137 為準。可精確抽取的 `checkpoint_grace_exhausted=N`（20 份）及 `submissions=N`（13 份）逐一核對同一 run 的事件與提交紀錄，未見數字衝突。兩欄可重疊。另抽取 `post_compaction` 21 份、`turn_model_calls` 14 份、`time_reserve` 11 份的明確計數，分別對照同一 run 的檢查點或收尾觸發事件，均吻合。主控已逐筆比對這五項計數、終態與派發時序。未抽取的文字主張仍屬**未查**，不以這些欄位吻合宣告完整歸因。
- **時間收尾**。25 次均為 `stopReason=completed`、`endReason=time_exhausted`，`run.end.remainingMs` 介於 30,437 與 221,686。依 [decideRound](../../apps/launcher/src/run-lifecycle.ts)，這是下一輪時間或預留條件的判斷，不能當成程序逾時。24 次未提交，`run_b6599cb5` 在 seq 1874 已有被拒的提交，之後才在 2164 結束。兩次復測各有 2 次未觸發寬限耗盡仍時間收尾，例如 `run_3d91b8d1`（seq 2497）與同版有觸發的 `run_079a6a32`（595、1226 → 1756）。此訊號不是所有時間收尾的必要條件。不同題目與版本不能據此比較修復收益。
- **無進展**。4 次均有兩輪連續未記到[宿主認定的進展](../../apps/launcher/src/control/solver-lifecycle.ts)。`run_cb5342f2` 沒有 `task.execution`，seq 30 開下一輪，seq 63 在 28.261 秒結束。另三次有 8–14 筆派發，約 1,900–1,970 秒才結束。早停與多次派發後停滯需分開判斷。停止代碼本身無法確認能力缺口。
- **引擎異常**。R2 的 `run_6d146d88`、`run_b5fc2493` 和 R4 的 `run_7220d24d` 均在各自 `state/run.json` 的 `timeline` 先記 `engine_exited`（`signal=SIGKILL`），再記 `error`。同一時間軸的毫秒值分別為 272124 → 272225、279663 → 279965、198431 → 198752。[啟動器](../../apps/launcher/src/launch/run-state.ts)從啟動計時，[稽核](../../apps/launcher/src/control/audit-log.ts)從控制層建立時計時，[進度事件](../../apps/launcher/src/progress/audit-projection.ts)沿用後者。不能直接比較兩者的相對毫秒值。依漏斗 1 處置，這只能確認引擎中斷，沒有發訊者或原因的證據。不能延伸到缺檔者或其餘 29 次。

<details>
<summary>29 份診斷的逐筆定位與可核實的工程欄位</summary>

按「模式 C 的跨批核對」表的批次順序定位。前四項計數分別取自 `solver.checkpoint` 的 `post_compaction`、`turn_model_calls`，以及 `solver.closure` 的 `checkpoint_grace_exhausted`、`time_reserve`。提交取自同一 run 的權威紀錄。數字是宿主計數，✓ 表示舊診斷也有可抽取的相同數值。無標記表示未抽到明確數值，不能據此說舊診斷記了零次。事件位置為 seq。

五項計數中，26 份至少有一項可直接比對。`run_cb5342f2`、`run_079a6a32`、`run_b7d8f39f` 沒有抽到明確計數，宿主端仍有事件可查。

| 批次 | run 前綴 | 壓縮後 | 回合呼叫 | 寬限耗盡 | 時間預留 | 有效提交 | 派發 | 最後工作簿事件 | 終態事件 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `run_66bf13a6` | 1 | 2 | 2✓ | 0 | 0 | 10 | 2076 | `time_exhausted` 2111 |
| 1 | `run_6c22cda8` | 1✓ | 0 | 2✓ | 0 | 0✓ | 14 | 1510 | `no_progress` 1604 |
| 1 | `run_de85f86b` | 5✓ | 0 | 4✓ | 0 | 0✓ | 12 | 2601 | `time_exhausted` 2705 |
| 1 | `run_ec2f01a3` | 3✓ | 1✓ | 2✓ | 0 | 0✓ | 10 | 2166 | `time_exhausted` 2225 |
| 3 | `run_0693192e` | 3✓ | 1✓ | 2✓ | 1✓ | 0 | 10 | 2067 | `time_exhausted` 2102 |
| 3 | `run_1acdca61` | 2✓ | 0 | 1✓ | 0 | 0 | 11 | 1299 | `no_progress` 1321 |
| 3 | `run_2773a09e` | 1✓ | 1✓ | 2✓ | 0 | 0 | 13 | 1524 | `time_exhausted` 1615 |
| 3 | `run_49694c96` | 5✓ | 1✓ | 3✓ | 0 | 0✓ | 12 | 1964 | `time_exhausted` 2016 |
| 3 | `run_8746cffc` | 3✓ | 0 | 2✓ | 0 | 0 | 10 | 2291 | `time_exhausted` 2321 |
| 3 | `run_8bec5b33` | 3 | 1 | 3✓ | 1✓ | 0✓ | 10 | 2086 | `time_exhausted` 2119 |
| 3 | `run_9cddbd2b` | 3✓ | 0 | 3✓ | 1✓ | 0✓ | 9 | 2063 | `time_exhausted` 2097 |
| 3 | `run_9e10ea4a` | 3✓ | 1✓ | 3 | 0 | 0 | 11 | 2243 | `time_exhausted` 2266 |
| 3 | `run_ad20c86e` | 2✓ | 1✓ | 2✓ | 1✓ | 0 | 9 | 1842 | `time_exhausted` 1865 |
| 3 | `run_b6599cb5` | 2✓ | 1✓ | 3✓ | 1✓ | 1 | 9 | 2121 | `time_exhausted` 2164 |
| 3 | `run_cb5342f2` | 0 | 0 | 0 | 0 | 0 | 0 | — | `no_progress` 63 |
| 3 | `run_d976518b` | 4✓ | 1✓ | 3✓ | 0 | 0✓ | 8 | 2107 | `no_progress` 2137 |
| 3 | `run_eeb9bee3` | 3✓ | 1✓ | 4✓ | 1✓ | 0✓ | 11 | 2285 | `time_exhausted` 2513 |
| 4 | `run_415eb469` | 3✓ | 1✓ | 3✓ | 0 | 0 | 10 | 1969 | `time_exhausted` 2058 |
| 4 | `run_5103c35b` | 4 | 0 | 1 | 0 | 0✓ | 11 | 1336 | `time_exhausted` 1470 |
| 4 | `run_53e29dda` | 3✓ | 1✓ | 1✓ | 1✓ | 0✓ | 9 | 2358 | `time_exhausted` 2381 |
| 4 | `run_66086c4e` | 3✓ | 1✓ | 2✓ | 1✓ | 0 | 10 | 1837 | `time_exhausted` 1875 |
| 4 | `run_87360c3e` | 3✓ | 0 | 2✓ | 1✓ | 0 | 7 | 1638 | `time_exhausted` 1669 |
| 4 | `run_8aadfb20` | 2✓ | 0 | 2✓ | 1✓ | 0 | 9 | 1917 | `time_exhausted` 1940 |
| 5 | `run_92a158ab` | 4✓ | 3✓ | 2 | 0 | 0 | 10 | 2088 | `time_exhausted` 2186 |
| 5 | `run_b4972646` | 1✓ | 1✓ | 0 | 1✓ | 0✓ | 6 | 1384 | `time_exhausted` 1412 |
| 5 | `run_e174ab5f` | 1 | 2 | 0 | 1 | 0✓ | 10 | 2149 | `time_exhausted` 2172 |
| 6 | `run_079a6a32` | 1 | 2 | 2 | 0 | 0 | 6 | 1700 | `time_exhausted` 1756 |
| 6 | `run_3d91b8d1` | 1 | 5 | 0 | 0 | 0✓ | 8 | 2445 | `time_exhausted` 2497 |
| 6 | `run_b7d8f39f` | 3 | 2 | 0 | 0 | 0 | 9 | 2207 | `time_exhausted` 2230 |

</details>

## 交叉核對的補充證據

- 如只看結束標籤，會漏掉 `run_de85f86b` 和 `run_5103c35b` 的 `noProgressRounds=2`。[判斷順序](../../apps/launcher/src/run-lifecycle.ts)先檢查時間，故仍歸入時間收尾，不重複計次。
- 同 25 份 `state/run.json` 都設定 `budget.minDispatchRemainingMs=120000`。其中 24 次在結束時低於該值。另 1 次有提交的 `run_b6599cb5` 剩 221,686 毫秒，依序記錄提交（1874）、預留時間觸發（2062）、收尾回合（2152）和終態（2164）。主會話已核實同一筆 `completion-results.json` 為 `sent=true`、`state=confirmed`、`businessOutcome=rejected`、`solved=false`。結束時的剩餘量不能單獨還原每次決策的全部輸入。
- 28 次有派發的長程未解均出現壓縮後檢查點，4 次成功對照的執行時間較短，缺乏相同壓力的成功對照。不能由共現推定壓縮造成未解。另 1 次早停（`run_cb5342f2`）未發生派發，有 8 筆工具拒絕，其中 6 筆為 `state`。是否屬宿主誤拒仍未證實。

## 流控接手與停點

OpenCode 主控依模式 C 接手了 33 次原未解執行和 4 次對照。主控與 Gemini 分別核對後，均未找到可將原題失敗歸於同一宿主異常的證據，沒有追加追問。主會話再按回傳清單核對同一 run 的結構化欄位。下表「事件已查／未查」只計本輪工程事件與計數，含已核實的缺檔範圍。題後診斷其餘文字主張未逐項審核，不能宣告原題原因已查清。

| 組別 | 事件已查／未查 | 主控處置 | 負責人與恢復條件 |
| --- | ---: | --- | --- |
| 引擎中斷 | 3／0 | 優先按漏斗 1 登記。三份同 run 的 launcher 回執都是 `code=1`、`status=failed`。這是啟動器回執，不能據此判定 Worker 的訊號來源。 | 主控取得同次程序退出來源或資源事件後區分環境中斷與宿主異常。若無模型測試可重現宿主缺陷，轉開發角色做 Step 0。 |
| 未派發即停止 | 1／0 | `run_cb5342f2` 的拒絕中，seq 7、8、17、20、35、38 與受審版本的[角色與版本欄位檢查](../../apps/launcher/src/control/dispatch-state.ts)一致。42 為來源拒絕，52 為[角色欄位限制](../../apps/launcher/src/control/tools/progress.ts)。不能只憑拒絕數指認宿主誤拒。 | 主控保留為獨立個案。缺當次完整、去敏的參數與狀態配對。若可證實合法輸入遭誤拒，交開發角色依漏斗 2 核對，維持現有權限。 |
| 長程無進展 | 3／0 | 末兩輪無符合條件的結算，見下方重算。尚未發現漏計。 | 主控只在同一輪有合格結算卻未計入的反例時重查計數。更早為何停滯仍需獨立證據。 |
| 缺終態 | 1／0 | 計次保留，提交與解出未知。缺檔停點限該筆。 | 主控依下方 R4 恢復條件查證。 |
| 時間收尾 | 25／0 | 四個版本的收尾觀察均已核對。收尾邏輯不能說明收尾前為何未達成原始目標，暫無據此改動宿主的依據。 | 主控僅在有同次決策的預留、候選與收尾回合狀態等新證據時重查具體分支。其餘未查主張另列，不能套用此停點。 |
| 成功對照 | 4／0 | 均有一次成功提交，只支持當次鏈路可用。 | 主控維持獨立計算，不用短程成功推斷長程行為。 |

**逐輪重算**。主會話按同一 run 的 `control-audit.json` 核對[回合結算](../../apps/launcher/src/control-service.ts)。最後一筆 `run.round.previousExperiments` 是倒數第二輪計數，最後一輪以 `run.end.experiments` 減去各次 `previousExperiments` 加總。三筆長程無進展的總數分別為 `run_6c22cda8` 29、`run_1acdca61` 29、`run_d976518b` 69。這三次、早停的一次，以及同時命中時間條件的兩次，末兩輪計數均為 0、0。另以相同輪界逐筆核對 `tool.settled`，未見符合[結算條件](../../apps/launcher/src/control/solver-lifecycle.ts)的事件。此處只核對已記錄的事件，不能排除紀錄本身缺漏。

**仍待處理**。主控接續時，先從 29 份診斷尚未核對的工程主張中，找能對應到同次宿主事件的去敏主張與證據引用，逐項核對支持和反例。優先核對 24 次時間收尾前未提交的紀錄是否有共同缺口，單獨處理一次提交被拒。不得以已查的停止路徑代替未達標歸因，亦不因這些未查項自動啟動實驗。已核實的計數和通知無須重掃。

- **R4 查證結果**。在受審版本 `0f47ddfa`，[主迴圈](../../apps/launcher/src/launch/run-loop.ts)正常離開時會記錄 `run.end` 並嘗試寫入 `task-executions.json`，之後才進入[收尾匯出](../../apps/launcher/src/launch/finalize.ts)。上述未知樣本的 `progress.jsonl` 共 511 行，序號連續、可解析、末行完整。沒有 `stop_marked`、`run.end` 或 `model.usage`，也沒有 `task-executions.json`、`episode-inputs.json` 或 `learning.json`。同批另 7 次均有這三類事件和三個檔案。批次端 7 份可讀的 launcher 回執都對應其他 run，另一份為空，沒有可歸屬此 run 的退出碼或訊號。
- **停止判斷**。[單檔寫入失敗測試](../../tests/contract/launch-and-run-prep.test.ts)顯示已捕捉的寫檔錯誤會繼續收尾。單一末段寫檔失敗或只在 `closeExperience()` 拋錯，都解釋不了更早的紀錄也缺失。無法區分外部中斷、宿主例外或多處寫入失敗。保留 1 次計次，解出與提交均未知。這一例不能解釋另外 32 次有終態的原未解題執行。
- **恢復條件**。主控僅在取得同一 run 的程序退出訊號、例外或落盤證據時重查歸因。若有無模型合成案例能重現相同的早期紀錄缺失，由開發角色依 Step 0 審查宿主契約，主控以原失敗案例、清理與記帳回歸測試及 `npm run check` 驗收。合成重現本身無法證明歷史中斷原因。現階段不開修補工作包，不以新實驗補證。

## 交接與恢復

| 原始目標 | 已確認的證據與判斷 | 剩餘工作與負責人 |
| --- | --- | --- |
| 依最新做題工作流驗證 `74f26de4` 修復並推進 web/medium 未解題 | 受對準未解題實際完成 3 題：0 解出、0 有效提交（皆 `time_exhausted`、無 provider／engine 錯誤）；第 4 題因累計 4 run 分診停點後閘門 4 熔斷未跑，不記失敗。已解金絲雀 2/2 解出（各 1 次提交、confirmed／accepted），橫向無回歸 | 使用者判據「受對準未解題取得權威解出」未達成；本批已停手 |
| 判定修復機制是否生效 | 原訊號為 `length` 含工具呼叫續跑且達壓縮門檻的 `turn_end` 跳過壓縮；本批實際有效分母 0（**未曝露**）：唯一 `length` 未伴隨工具呼叫續跑，execution 直接結束，隨後係 `dispatch.resume` 的 idle 壓縮；其餘 4 題 `length=0`。不能判修復有效或無效，也不解鎖再跑 | 若要再跑同題需新已審實質修復或使用者明文例外，且不自動解除閘門 1／3 |
| 交叉歸因剩餘未解 | 3 題受對準未解題再次呈現 0 候選／0 提交；共同訊號偏向探索收斂、交接與時間配置的累積缺口（漏斗 3 訊號），無新的可重現宿主控制流缺陷；`post_compaction` 5/5 satisfied、0 `context_pressure`、無 provider／engine 錯誤 | 主控已按組比對反例。共同原因仍是假設，下一步依「流控接手與停點」的未查項續接 |
| 長子會話監督 | [WP-20261225-01](work/WP-20261225-01.json) 停在 `OBSERVE_ONLY` | 由原工作包主控依既有恢復條件處理 |

## 收口邊界

- 本批已依閘門 4 熔斷並向使用者回報；不消耗剩餘預算開新題或補位，不重跑同碼。
- 本輪修復包已提交本機 `d88e14da`（未 push）；批次 `eval-pi-web-20261228-readfix-4web-25m` 已完成 4 次執行與清理，題庫批次表與本交接尚在工作區未提交。`seizure cipher` 未執行；任何新真實驗證、提交與推送均須依原授權與防空轉規則另行取得明確指示。
- 前項工作流文件交付已由 `5c257b7a` 提交；保留其他會話的 `.handoff/`、`.devloop/` 資料與未提交差異。
