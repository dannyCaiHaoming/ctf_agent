# 規格限制與遺留問題審計（2026-12-24）

**狀態（2026-12-24）：部分併入 [V27 規格](../specs/2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md)；P0 已實作並通過無模型確定性測試（83 檔／2,658 項、typecheck、build、post-fix-verify self-test），V27 列為 P1 的項目仍有效。** 範圍是 `docs/superpowers/specs/` 全部 60 份，按日期逐份核對；程式碼與測試以目前工作區為準（包含尚未提交的 V25／V26 變更）。本文件只做離線工程審計，不改產品行為、不連目標、不跑真實模型。

## 0. 結論摘要

- 60 份 spec 中，**約 18 份仍有現行影響**；其餘是已落地、回溯整理、暫緩或歷史文件。早期文件多數只有架構安全邊界，沒有把後續開發卡住的形狀鎖。
- 找到 **15 條仍生效、值得重新審視的限制**：7 條建議直接鬆綁或刪除，6 條保留目的但改寫界限，2 條大體保留、只需重評數值或範圍。
- 被這些限制或過時範圍條款**卡住沒做的具體遺留工作有 15 項**，集中在三塊：長 execution 沒有預設的軟交接與監督觸發；V14／V18／V20 的能力做完了但所有出廠 profile 都被測試禁止開啟；角色提示詞與工具描述被位元組上限釘死，無法再承載新規則。
- 最大的那個問題不是單一設定，而是流程習慣：**把當次派單的檔案範圍、基線保護與「這輪先不動」寫進設計規格的永久 Non-Goals**，下一版又照抄，最後沒人分得清哪些是安全不變量、哪些只是一次性的工作邊界。

> V27 處理進度：L1–L4、L7–L11、L15 與 U8–U10、U14 的限制或行為已由 V27 改寫；L6 只移除精確位元組與固定片語，總量上限不變；U15 的到期競態、未用參數與 `http.batch` 逾時計數已修。仍有效的 P1：L5、L6 剩餘部分、L12–L14，U1／U2 的程式碼預設，U3–U7、U11–U13，以及 U15 的 F-SUSP-12 與工作簿兩項。下文保留審計當時的描述。

## 1. 口徑

本審計把「鎖」定義成會限制後續改動、而且目前仍生效的規則，來源包括 spec 的 Non-Goals／相容承諾、程式開關、出廠 profile，以及契約測試。以下不計入：

- 安全與權威不變量：身份、路徑、預算、狀態由宿主決定；只走 OpenCode 公開介面；不 fork、不自建 provider 循環；權限、隔離、去敏、獨立驗證與可信提交。這些是底線，不該鬆。
- 真實模型與目標連線需另行授權：這是治理邊界，不是設計鎖。但它造成大量「行為收益 unknown」；§4 另列。

## 2. 15 條仍生效的限制

| 編號 | 來源 | 限制內容 | 卡住什麼／現況證據 | 建議 |
| --- | --- | --- | --- | --- |
| L1 | V22 §3.1、V25／V26 Non-Goals | checkpoint 與重推理整套 opt-in；`solverCheckpointConfigured()` 為假時 `checkpointFor()` 回 undefined；11 份出廠 profile 只有 `eval-long-checkpoint` 有這些鍵，其餘 10 份與凍結期望被測試明文禁止攜帶 | V23 那一輪所有閘門未設，整輪 0 次 checkpoint 投影；單一 solver execution 41.3 分鐘、coordinator 閒置約 40 分鐘、`hostRounds=0`，唯一 critic 到 43.1 分鐘才派出，114 秒後被 deadline 截斷、0 筆記。V25 只把節奏事實拆出來，沒有把軟交接打開 | 保留硬停 closure 的 opt-in；把**軟提醒與觀察事實預設開啟**，至少放進主要出廠 profile，或增加一份「當前建議」profile |
| L2 | V14、V18、V19-4a 規格與 `release-profiles-and-budgets.test.ts` | 測試明確斷言所有出廠 example profile 與凍結 `eval-primary` 期望不得攜帶 V14 六個欄位、V18 欄位、V4A 欄位 | 六項併發能力（自己測過、歷史 run profile 也用過）無法在出廠 profile 啟用：static-analyst、非同步 job、Critic 讀已結算未發布輸出、隔離清點，以及併發時間下限。V18 的 `stagnationMode`、`maxRootContinuations`、`solverTurnMaxJobs`、`verificationJobReserve`、`roleMaxOutputTokens` 同樣出廠即關閉。V17／V18／V23 診斷反覆出現 Critic 讀取被拒，其中一部分正是 `allowCriticSettledOutputRead` 的缺口 | 把「一個凍結基線快照」與「所有出廠 profile 不得使用新功能」分開。保留前者，刪掉後者；新增一份當前建議 profile 累積已驗證能力 |
| L3 | V20 §4.4、`release-profiles-and-budgets.test.ts` | `contextClosureMinOutputTokens` 只有 `eval-long-checkpoint` 可以設；前十份 profile 與凍結期望都被測試禁止 | V20 的飽和收束保護只存在於一個長跑範例，主評估 profile 沒有。若壓縮沒有生效或輸出額度被推理吃光，主 profile 沒有這道保底 | 與 L2 同一修法：主 profile 應有這道保底；基線快照另存 |
| L4 | V25 §0、V26 §0 | 「不改既有 opt-in 閘門預設、行為與審計事件」「不改停滯門檻、closure 或停止邏輯」「不新增停損、閘門、自動喚醒」 | V23 診斷已把「閘門預設開啟」「首輪耗用過半喚醒 coordinator」「`minDispatchRemainingMs` 調值」列為優先修復；V25 與 V26 又把這些全部擋在門外。V21 根回合只在 root idle 才啟動，長時間 child 期間不會有回合，現在也沒有替代的喚醒 | 這些是一次性的設計取捨，不是永久禁令。另立設計案重新決定預設，不再用 Non-Goal 凍結 |
| L5 | V16 §4.1、V22 §0、V25／V26 §0 | 角色檔位元組上限被釘死，且近期規格禁止改 `product/`。實測：`coordinator.md` 4,000／4,000 B、`domain-solver.md` 4,500／4,500 B、`recovery-critic.md` 3,492／3,500 B、`verifier.md` 3,039／3,039 B、`product/AGENTS.md` 2,958／3,000 B | 角色檔已沒有空間新增任何一句規則。V23 診斷 §7.2 的「每微輪更新方向欄位」「初始前提標來源並可被推翻」「量測載入後是否遵守」全部未做；任何後續角色契約調整都必須先刪舊內容 | 保留總量預算的概念，但改為有合理餘裕的預算（或把低頻規則移到必送參考檔），不要逐檔釘死目前剛好填滿的大小；`product/` 的改動限制只屬於當次派單 |
| L6 | `tool-contracts-and-budgets.test.ts` | 工具描述被精確位元組與片語鎖定：`recon.note` 恰 935 B、`challenge.assign` 恰 608 B、`http.request` 恰 492 B、29 個專屬描述總和恰 11,151 B、Solver 可用恰 6,785／6,800 B，並逐條檢查指定片語 | 描述本來要跟著宿主契約修正（V13 就改過 `http.batch`）；現在改一個字就要同步多個凍結字面值，正確性修正成本高。V22 也記錄 Solver 描述只剩 15 B 餘裕 | 保留總量預算與安全語義檢查；刪除精確位元組總和與逐字片語斷言，改成必要契約欄位／語義存在即可 |
| L7 | V22 §3 第一句、V22 §3 版本註記、V25 §6、V26 §2.1 | 「未配置時 profile、state／version hash、審計與摘要形狀不變」。V25 加 `state.cadence` 時要開例外；V26 再加 `experiments_since_hypothesis`、`hypothesis_written`、Coordinator／Critic 的 `host_facts` 欄位時又 amend 一次。V26 還要求 `cadenceFacts()` 維持 4 鍵、`checkpointFacts()` 維持 6 鍵、`solver.checkpoint` 審計不得多任何鍵 | 每加一個無害的觀察欄位，就要修舊規格、維持兩套欄位集合、加「審計 detail 不得多鍵」測試。`version` 是每次投影依內容算出的摘要，不是跨版本 API；這個承諾把版本演進本身當成相容性破壞 | 改寫成兩層：**行為與審計事件不變**（未配置不觸發 due、不進 closure、不寫新審計）；**純觀察欄位可新增**，state／version 隨變更更新。舊版相容承諾改成一次性基線比對，不留永久條款 |
| L8 | V25 §0、V26 §0、V22 §3.2 | 「不改 `tool.settled` 審計白名單與 `post-fix-verify.py`」「不改 `audit-projection.ts`」成為連續多版的固定禁令 | V25 C3 需要「距上次 HTTP 呼叫後的 job 數」，但真正有用的是「有效實驗／判別力」；因不能碰審計白名單，只能降成呼叫層級統計，`http.batch` 全失敗仍會歸零，文案也只能說「HTTP 呼叫」不能說「實測」。V26 也不得把新方向事實放進審計投影 | 封閉白名單與去敏是安全要求，保留；但應允許「一次改動同時更新 TS 投影、白名單與 Python 驗證器」，不要整檔凍結 |
| L9 | V6 §2.1.2、V7 §4.2 | `solverClosureAfterTurnMs` 有沒有設定，會讓同一事實記錄成不同 closure trigger：未設時只看 `turn_model_calls`，設了才看 `time_reserve → turn_wall_clock → turn_model_calls`。V7 明說這是為了讓舊基線可比而保留，不改既有斷言 | 同一個時間保留已生效的狀態，只因一個可選欄位存在與否，`closuresSinceReview` 與 critic 建議就可能不同；程式還保留兩條判定路徑 | 統一判定順序，更新對應測試；把「保留舊斷言」改成「明確更新並補正反例」 |
| L10 | V13-05、V18、V20、V22 的凍結期望 | `eval-profile-expectations.ts` 以手寫完整物件凍結 `eval-primary` 的 budget；多份測試還固定 shipped profile 數量（11）與「舊 N 份不得含新欄位」 | 凍結單一基線快照本身合理；但把它擴張成「所有出廠 profile 不准長出新能力」就過頭。每次新增能力都得另造一份 profile，並同步多個 `toHaveLength`／缺席斷言 | 保留一份不可變的歷史基線；另設可更新的當前 profile 與「新欄位可出現」測試；數量斷言改成「至少包含某基線且欄位合法」 |
| L11 | V26 §2.2 | `host_facts` 維持 1,024 B 上限；要求移除新鍵後與 V18 基準逐位元組相等；容量測試固定具體形狀，包含「基準恰好 1,024 B」「有無舊 omitted」 | 「不得擠壓既有保護列、不得讓 shortfall 變差」是對的；但要求附加前後逐位元組相等與固定容量形狀，讓實作和測試複雜度大增，也讓未來調整 1,024 B 變成跨版相容事件 | 保留「新欄位只用剩餘空間、不得使既有欄位退化」的不變量；拿掉逐位元組相等與常數凍結，改成與同輸入基準的保護列／shortfall 不劣化比較 |
| L12 | V16 §5.2、V11 skill delivery §7、V16 與既有上下文上限 | `SKILL_REFERENCES_MAX_BYTES` 固定 24,576 B，V16 明說本版不做可調上限，若送達量有問題另案評估；另有 workbook 8K／12K、host_facts 1,024 B、direction_revisions 最多 8 筆等固定常數 | 大型 Skill（例如 Web 利用 9 檔合計 73 KB）在未點名參考檔時只能列剩餘清單，完整正文永遠進不了上下文；V11 留下的「24 KB 與 3 KB 上限是否依容量實測調整」只有後者被 V16 調到 6,144 B，前者一直沒結論 | 保留上下文預算概念，但用實際送達資料重評 24 KB 等數值；能安全調的做成 profile 設定或留出餘裕，不要永遠靠「另案」擱置 |
| L13 | V23 §9、`repo-boundaries.test.ts` | `control-service.ts` 必須 ≤1,000 行且 `ControlService` 私有欄位 <20；V23 當時只剩 1 行餘量，明說「要加功能放進對應模組，不是調高上限」 | 目的（維持薄 facade）合理，但用精確行數／欄位數當紅線，容易把正常修正逼成無意義的搬檔或臨時拆法。目前已 972 行，餘量仍小 | 保留「控制邏輯不得長回 facade」的依賴方向檢查與模組職責審查；數值上限改成軟指標或留出明顯餘裕 |
| L14 | `docs-lint.test.ts`、各版「不調高任何基線」 | 文件棘輪：spec 狀態行長度、日期標題數、內部用語次數、本機路徑都有不可上調基線，新檔用語上限為 0；所有 lint／位元組基線都被要求不得調高 | 想重寫讀不懂的舊規格時，常因狀態行多幾個字或出現某個被列為「黑話」的詞而失敗；結果只能一直往舊文件加版本註記，越堆越難讀 | 安全與反洩漏 lint 保留；把可讀性相關的棘輪改成提示或定期重設基線，允許文件重寫而非只准往下壓 |
| L15 | V25／V26／V16／V17 等的 Non-Goals | 把當次派單的檔案白名單寫成永久設計規則，例如「不改 `product/`、`config/`、`tests/manual/`」「不改 `control-service.ts`／`coordinator.ts`／`shared.ts`」「不改 1,024 B 常數」「不新增 budget 或 context 設定鍵」 | 讀者分不清哪些是架構決定、哪些只是那一輪不想碰。後續版本照抄，於是角色契約、配置可調性、審計擴充、喚醒設計都一直沒有入口 | 把這些移到派單／工作計畫；spec 的 Non-Goals 只寫行為與範圍。若只是本輪不做，就寫「本輪待辦」並記錄什麼條件下重啟 |

## 3. 被卡住或仍遺留的工作（15 項）

| 編號 | 遺留工作 | 來源 | 被什麼卡住 | 影響 |
| --- | --- | --- | --- | --- |
| U1 | 子 execution 層的預設軟交接／檢查點與長跑監督 | V22、V23 診斷 §7.1 | L1、L4 | V23 單一 solver execution 41.3 分鐘、coordinator 閒置約 40 分鐘、hostRounds=0；唯一 critic 到 43.1 分鐘才派出且 0 筆記。長跑時沒有任何「該收尾或換路」的中途訊號 |
| U2 | 停損閘門預設開啟、`minDispatchRemainingMs` 校準（critic 需要約 113 s，預設 60 s） | V23 診斷 §7.1-3 | L4 | 預設 profile 對長時間停滯沒有反應；critic 可在只剩 114 s 時被派出，剛好被 deadline 截斷 |
| U3 | 首輪耗用過半預算的宿主事件、自動喚醒 coordinator | V23 診斷 §7.1-3；V26 又把「2b 過半事實」延到下一包 | L4、V26 範圍 | coordinator 要等子會話交回才醒；長 execution 期間方向走偏沒人管 |
| U4 | 旁路 Observer：critic 不等交回，只讀最近數輪軌跡做輕量糾偏 | V23 診斷 §7.1-4 | 尚無規格；L4 的「不新增自動喚醒」也不利 | 監督只能發生在交回後，V23 整輪沒有中途復核 |
| U5 | 角色契約更新：每微輪更新方向欄位、前提標來源且可被推翻、量測 Skill 載入後是否遵守 | V23 診斷 §7.2 | L5、L15 | 規則已知道要寫，但沒有空間寫進角色檔；也沒有新規格承接 |
| U6 | 通用方法資產：環境與原語先行的盤點卡、多階段題先取得執行環境再深入的提醒 | V23 診斷 §7.3 | L15 | 這輪診斷列為跨題通用修復，但 V25／V26 都禁改 `product/`，沒有其他規格認領 |
| U7 | 判別力投影與停損；有效實驗口徑 | V23 診斷 §7.1-2；V25 §1.3、§3.3 | L8、缺少門檻校準 | V25 只做出呼叫層級的 `jobsSinceLastHttpCall`；`http.batch` 全失敗仍會歸零，無法代表「對目標的實測」或「有效實驗」；87 個指紋不同的 job 仍不算停滯。V32 已再提供缺原語欄位、方向計數與跨 execution 的 `callsSinceLastHypothesis`；停損與有效實驗判定仍未做 |
| U8 | V14 六項併發能力在出廠 profile 可用 | V14、V24 §5 | L2 | static-analyst 永遠預設停用；Critic 讀已結算未發布輸出預設拒絕，V17／V18／V23 均有讀取被拒樣本；非同步 job、隔離清點無法直接在出廠 profile 使用 |
| U9 | V18 硬化預設與出廠 profile 可用：`family_and_outcome`、`maxRootContinuations` 的 `missing_text` 續跑、`solverTurnMaxJobs`、`verificationJobReserve`、`roleMaxOutputTokens` | V18 | L2 | 修好的行為只在專門改過的 run profile 生效；預設仍走舊行為（例如 root 只對 `length` 連續兩次續跑） |
| U10 | V20 飽和收束保護進主 profile | V20 | L3 | 主評估 profile 沒有 `contextClosureMinOutputTokens`；壓縮失效或輸出額度被推理吃光時少一道保底 |
| U11 | Skill 參考檔 24 KiB 上限重評與可調性 | V11 §7、V16 §5.2 | L12、L4 的「不新增設定鍵」 | 多檔大型 Skill 只能靠派單點名少數檔；「未點名只列清單」時知識實際進不了上下文 |
| U12 | 大型工具輸出自動轉 artifact pointer；自動 phase compaction | V18 §0、V20 §6 | 明列延後，無規格認領 | 大輸出仍靠分頁／inline 預覽；V23 有 7 次 job 輸出 ≥8 KB、多個讀檔產物 16–33 KB，佔上下文 |
| U13 | 回呼路線 B（動態協議／欄位回填／長度前綴／互動 socket）；gateway 推理參數探針與請求層推理預算 | V22 §0、§1.3、§6.3 | V22 Non-Goals、探針未授權 | 靜態序列無法應對動態協議，只能靠宿主提示停手；`reasoning_effort`／`thinking.budget_tokens` 是否可用仍 UNKNOWN，重推理只能靠宿主事件補救 |
| U14 | 壓縮呼叫計入 `turn.modelCalls`、角色呼叫上限與收束寬限 | V20 §6、V22 前重查 §3.2 | 已知限制；V22 只把 checkpoint 的 primary 呼叫分開，既有 closure 觸發仍看 `turn.modelCalls` | 壓縮後很容易逼近 `solverClosureAfterModelCalls` 觸發單向 closure，與「壓縮後重新有空間」的直覺相反 |
| U15 | 已確認未修的缺陷：到期偶爾記成 `failed`（`run-loop.ts` 仍用 `Date.now() >= deadlineAt` 重判，已量到計時器早約 1 ms）、`hasOutstandingWork(status)` 參數未使用；`http.batch` 整批逾時把未送出項目算作實驗；V7 F-SUSP-12；V1 的 assumed 前提回寫缺口與 answered 過度概括 | V23 §9、V21 §8、V7 §4.3、V1 unverified-premise §6 | 不在後續規格範圍；部分被 L9 類舊行為保留影響 | 到期 run 偶發 `status=failed`、非零退出碼；參數簽名與行為不一致；工作簿可能留下自相矛盾或過度概括的否定 |

另外，有 **34 份 spec 共 70 處**寫「需另行授權」；V16-4 基線對照從未執行，V22／V25／V26 的真實模型行為收益也都未驗證。這不是設計鎖，但它是很多項目停在「無模型通過、行為未知」的直接原因，後續若要判斷預設值該不該改，必須安排對應的授權批次。

## 4. 合理、不要一起鬆掉的限制

- 宿主權威：身份、路徑、hash、引用、預算、狀態與成敗都由宿主計算或綁定；模型自述不改成功狀態。
- 介面邊界：只走 OpenCode 公開 plugin／SDK／server；不自建 provider 求解循環、不 fork、不繞過。
- 安全邊界：role 權限、唯讀角色、隔離、去敏、不把控制憑據或秘密寫進產品上下文、審計輸出保持封閉白名單與去敏（但應可協調擴充）。
- 驗證誠實性：缺值不補零、不估算、不把 mock 當真實收益、不跨 run 拼接、不放寬失敗樣例。
- 上下文與保護列：工作簿保護列不得被新欄位擠掉、shortfall 不得因新增投影變差、上下文有界；這些目的應保留，只是不必用逐位元組相等的測試方式。
- 歷史基線不可變：保留一份凍結的 `eval-primary` 快照做對照是合理的；問題在於把它擴張成禁止所有出廠 profile 使用新功能。

## 5. 建議的糾錯順序

1. **先改規則，不急著改碼。** 修訂 V22 §3、V25／V26 Non-Goals、V16／V22 位元組與形狀條款：把行為／審計事件不變和觀察欄位可增分開；把派單檔案範圍從 spec 移到工作計畫；移除永久「不改預設」禁令，改成需另行設計決策。
2. **拆開凍結基線與出廠可用性。** 保留 `eval-primary` 歷史快照；新增一份當前建議 profile，啟用 V14／V18／V20／V22 已做好的安全能力；刪掉「所有 shipped profile 不得攜帶 V14／V18／V4A 欄位」與「只有 checkpoint profile 可設 V22／V20 欄位」的測試。
3. **解除提示詞與描述鎖。** 角色檔給出餘裕或允許把低頻內容移進必送參考檔；工具描述改成語義與總量檢查，不再釘死 935／608／492 B 與精確總和。
4. **為長跑監督補設計決策。** 把 V23 診斷剩下的預設停損、軟交接預設、過半喚醒、`minDispatchRemainingMs`、旁路 Observer 合起來重新決策；這是 V23 未解 run 最直接的流程病灶。
5. **讓審計與驗證器可協調演進。** 建立「一次改動同時更新 TypeScript 投影、封閉白名單、Python 驗證器與測試」的流程，取代每版整檔凍結；再回頭補有效實驗與判別力事實。
6. **最後處理數值上限與缺陷清單。** 重評 24 KiB／1,024 B／1,000 行等固定門檻；統一是非不一 closure 觸發；排期修 U15 的到期 race、未用參數、batch 逾時計數與工作簿缺口。

## 6. 逐份 spec 審計（60 份）

| # | 文件 | 審計結論 |
| ---: | --- | --- |
| 1 | `2026-10-22-ctf-agent-current-state-and-migration.md` | 歷史文件，狀態行已明示不再更新；無現行鎖。 |
| 2 | `2026-10-22-ctf-agent-design-v1.md` | 現行架構依據；§3 仍有待決（真實遠端／VPN、非 root 隔離、正式成功率門檻）；屬未驗證或待決，非形狀鎖。 |
| 3 | `2026-10-22-design-v1-ab-product-assets.md` | 已落地；工作目錄隔離是安全硬邊界，保留；§6 未定稿多數已落地。 |
| 4 | `2026-10-22-design-v1-entry-local-debug.md` | 已落地；容器映像打包未展開，屬範圍選擇。 |
| 5 | `2026-10-23-design-v1-c-control-service.md` | 已落地；§10.2 部分推遲；無現行形狀鎖。 |
| 6 | `2026-10-23-design-v1-e-intake-minimal.md` | 已落地；§6 平台 API、靶場部署、可信操作描述延後，屬外部接入待決。 |
| 7 | `2026-10-23-design-v1-g-solver-minimal.md` | 進行中；§10.2 的 OS 隔離部署與完整網路 scope 是實際架構缺口，不是不必要的鎖。 |
| 8 | `2026-10-24-design-v1-agent-handoff-continuity.md` | 已落地；一般交接以團隊決策規格為準；無現行鎖。 |
| 9 | `2026-10-24-design-v1-d-candidate-verification-minimal.md` | 已落地；生產裁判部署與秘密隔離仍缺口；無現行形狀鎖。 |
| 10 | `2026-10-24-design-v1-g-run-review-and-path-affordance.md` | 已落地；動態錯誤摘要候選延後，低影響。 |
| 11 | `2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md` | 已落地；固定三題批框架未採用；無現行鎖。 |
| 12 | `2026-10-24-design-v1-product-instruction-contract-alignment.md` | 已落地；無現行鎖。 |
| 13 | `2026-10-24-design-v1-skill-discovery-and-use.md` | 已落地；後續觸發機制由 Web 知識與參考檔送達承接；無現行鎖。 |
| 14 | `2026-10-25-design-v1-negative-evidence-and-route-review.md` | 已落地；不新增評分器或閘門屬原則；無現行鎖。 |
| 15 | `2026-10-25-design-v1-run-readiness-and-result-completeness.md` | 已落地；不新增 readiness schema 屬範圍選擇；無現行鎖。 |
| 16 | `2026-10-25-design-v1-sync-resume-provenance.md` | 已落地；promotion（Q5）依可達性判定不實作，是已知限制。 |
| 17 | `2026-10-26-design-v1-b-method-generalization-and-efficiency.md` | 進行中；真模型收益未驗證；無現行形狀鎖。 |
| 18 | `2026-10-26-design-v1-c-empty-result-recovery.md` | 已落地；無現行鎖。 |
| 19 | `2026-10-26-design-v1-d-evidence-to-completion.md` | 歷史問題與證據；無現行鎖。 |
| 20 | `2026-10-29-design-v1-image-observation.md` | 候選 A 已合入；B／C／D 未做、模型讀圖未證實；屬能力缺口。 |
| 21 | `2026-10-29-design-v1-recon-redesign.md` | 已落地（Recon 後由 V4 停用）；無現行鎖。 |
| 22 | `2026-11-04-design-v1-run-latency-and-context-cost.md` | §3.3 並行由 V14 承接；§3.5 已試路線摘要延後；配對驗證待授權；無新鎖。 |
| 23 | `2026-11-07-design-v1-team-decision-context.md` | 進行中；部分候選明確不實作，工作簿上限暫不改；低影響延後。 |
| 24 | `2026-11-18-design-v1-fixed-decision-point-diagnosis.md` | 暫緩；harness 已由 V24 移除；無現行鎖。 |
| 25 | `2026-11-21-design-v1-tool-image-and-architecture.md` | 已落地；部分不做項已被後續 Reverse Skill 擴充；無現行鎖。 |
| 26 | `2026-11-28-design-v1-web-knowledge-assets-and-triggering.md` | 已落地；模型收益未驗證、CVE 快照需維護；參考檔上限問題見 L12／U11。 |
| 27 | `2026-11-29-design-v1-skill-reference-delivery.md` | 已落地；§7 的 24 KiB 上限未決，method_index 上限已由 6,144 B 取代；見 U11。 |
| 28 | `2026-11-29-design-v1-unverified-premise-refutation.md` | 已落地；殘餘的 assumed 前提回寫缺口與 answered 過度概括仍未解；見 U15。 |
| 29 | `2026-12-04-design-v1-claim-escalation-and-review-closure.md` | 已落地；只呈事實、不設新閘門的原則；無現行鎖。 |
| 30 | `2026-12-04-design-v1-role-compression-and-deterministic-flows.md` | 已落地；無現行鎖。 |
| 31 | `2026-12-04-design-v1-role-review-and-coordination-closure.md` | 已落地；C5 已由 V8 承接；無現行鎖。 |
| 32 | `2026-12-07-design-v1-audit-fixes-and-eval-baseline.md` | 已落地；部分舊延後項已被 V20／V23／V24 改變，說明延後條目會過期，不應當永久規則。 |
| 33 | `2026-12-09-design-v1-linux-callback-and-capability-gap-fixes.md` | 已落地；其餘實驗與真實驗證待授權，無新形狀鎖。 |
| 34 | `2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md` | 已落地；Phase 4 暫緩待對照證據。 |
| 35 | `2026-12-13-design-v1-autonomous-solving-capability-enhancement.md` | 已落地；CAP-3 純提示自載失敗後由 skill delivery 改善；無現行鎖。 |
| 36 | `2026-12-13-design-v2-capability-expansion.md` | 已落地；後續 L3／歷史回歸待授權。 |
| 37 | `2026-12-13-design-v3-capability-activation-and-reliability.md` | 已落地；後段瓶頸由 V4 承接；無現行鎖。 |
| 38 | `2026-12-14-design-v4-delivery-and-empirical-verification.md` | 已落地；Phase B 隔離在真實 L3 未觸發；無現行鎖。 |
| 39 | `2026-12-14-design-v5-web-knowledge-guidance-and-closure-critic.md` | 已落地；無現行鎖。 |
| 40 | `2026-12-14-design-v6-1-bg-isolation-wake-and-critic-dispatch.md` | 已落地；當輪不改 plugin 屬工作範圍，不是長期鎖。 |
| 41 | `2026-12-14-design-v6-turn-wall-clock-closure-and-workbook-persistence.md` | 已落地；其相容 gate 造成 L9 的雙路徑 closure 觸發。 |
| 42 | `2026-12-14-design-v7-workflow-governance-and-state-consistency.md` | 已落地；F-RULE-9 因舊斷言保留（L9）；F-SUSP-12 等延後；八問紀律仍可用。 |
| 43 | `2026-12-15-design-v10-stream-retry-and-tool-activity.md` | 回溯整理；無現行鎖。 |
| 44 | `2026-12-15-design-v8-web-capability-and-legacy-closure.md` | 已落地；動態回連、3xx、自訂標頭仍不開放，與 U13 同一邊界。 |
| 45 | `2026-12-15-design-v9-reliability-critic-and-guidance.md` | 回溯整理；無現行鎖。 |
| 46 | `2026-12-16-design-v11-turn-pacing-and-critic-batching.md` | 回溯整理；無現行鎖。 |
| 47 | `2026-12-16-design-v12-body-pacing-closure-cap-and-visibility.md` | 回溯整理；opt-in 欄位屬既有設計，無新增現行鎖。 |
| 48 | `2026-12-16-design-v13-eval-diagnostics-and-contracts.md` | 已落地；診斷預設關；凍結 `eval-primary` 完整期望的來源，見 L10。 |
| 49 | `2026-12-17-design-v14-concurrency-foundation-and-intra-agent-parallelism.md` | 已落地；六個開關預設關且出廠 profile 被測試禁止攜帶，見 L2／U8；static-analyst 四層停用。 |
| 50 | `2026-12-17-design-v15-opencode-v2-5-1-migration.md` | 已落地；無現行鎖。 |
| 51 | `2026-12-18-design-v16-context-slimming-and-test-governance.md` | 已落地；角色位元組上限幾無餘裕（L5）；工具描述精確鎖續存（L6）；24 KiB 上限（L12）；V16-4 未跑（見 §3 末段）。 |
| 52 | `2026-12-18-design-v17-test-suite-compression.md` | 已落地；行數與重複目標未達，已如實記錄；無產品鎖。 |
| 53 | `2026-12-19-design-v18-p0-p5-reliability-workflow-and-context-hardening.md` | 已落地；多項硬化行為 opt-in 且出廠 profile 禁用（L2／U9）；artifact pointer、自動 phase compaction、跨 family 上限延後（U12）；stop gate 已被 V21 移除。 |
| 54 | `2026-12-22-design-v20-context-compaction.md` | 已落地；飽和收束欄位只在 checkpoint profile（L3／U10）；壓縮呼叫計入模型呼叫與寬限（U14）；大輸出與推理調整延後（U12）。 |
| 55 | `2026-12-22-design-v21-host-owned-run-lifecycle.md` | 已落地；根回合只在 root idle 啟動，長 child 期間 hostRounds 可為 0（U1）；batch 逾時計為實驗的已知限制（U15）；已移除 stop gate。 |
| 56 | `2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md` | 已落地；L1 opt-in 檢查點與 profile 隔離；L7 形狀承諾；L5 角色餘裕極緊；L8 審計形狀凍結；route B 與 gateway 探針延後（U13）。 |
| 57 | `2026-12-23-design-v23-control-service-state-ownership.md` | 完成；L13 facade 行數與欄位上限；§9 到期 race 與未用參數仍未修（U15）。 |
| 58 | `2026-12-23-design-v24-test-pruning.md` | 完成；紅線規則合理；CI 尚未遠端執行；無產品鎖。 |
| 59 | `2026-12-24-design-v25-direction-revisions-and-progress-cadence.md` | 已落地；Non-Goals 凍結預設、停損與檔案範圍（L4／L15）；C3 因不能改白名單降為呼叫層級統計（L8／U7）；V23 診斷其餘候選未做（U1–U6）。 |
| 60 | `2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md` | 定稿，工作區已有未提交實作變更；維持 opt-in 預設與禁改檔案（L4／L15）；2b 過半事實延到下一包（U3）；1,024 B 逐位元組基準（L11）；`cadenceFacts`／`checkpointFacts` 維持原鍵（L7）。 |
