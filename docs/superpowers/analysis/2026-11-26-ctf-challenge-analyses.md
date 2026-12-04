# 逐題題解分析（積累式，2026-11-26 起）

**狀態：現行（積累式）。** 每題一節，隨最新 run 新增或更新；不做跨題統計（統計與優先序結論走 [B §7](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#7-方向与优先序) 與[解題能力復盤](2026-11-20-solving-capability-problems-and-directions.md)，排查方法與跨題通用缺口目錄見[未解題診斷與能力缺口復盤手冊](../../unsolved-challenge-diagnosis-playbook.md)）。內容邊界沿用倉庫規矩：只記計數、類別、seq、工程級描述與證據定位；不寫 payload、利用鏈、題解原文或可直接重放的內容。官方 writeup 只用於根因對照，其細節不進本檔。

**模板（後續題目照此追加一節）：** 題目與最新 run → 失敗鏈（seq 級證據）→ 根因分類（方法內容／觸發位置／環境邊界／模型能力／測量）→ writeup 對照 → 修復方向與歸屬設計 → 證據定位。

## EspressoCoffee（alibabactf-2025-web，Java 反序列化）

### run 演進（2026-11-26 → 12-03，環境缺口逐層關閉後轉方法與承接層）

| run | 日期／產品狀態 | 結果 | 當輪卡點（根因層） |
| --- | --- | --- | --- |
| ms26 | 11-26／`69fb5aeb` | 未解，13.9 分停 | **環境（依賴供給）**：無 Espresso JDK／continuations 件，合法串流無法構造；方法判斷（機制、cast 前副作用、本地否定測試）全對 |
| r4 | 11-27／方案 B 預取上線 | 未解，21.7 分停 | 供給鏈通（317 MB JDK 下載＋串流解包＋`--network none` 實測 `java -version`）；本地編譯 921 B 合法流獲 `/coffee` 200。暴露兩項 harness 缺口（`doom_loop` 誤拒、`http.request` 缺 `durationMs`），均已修補 |
| r5 | 11-27／修補後 | 未解，19.1 分停 | **方法推理＋模型上限**：Javadoc 與 bytecode 落差未發現（見歷史要點）、`body_base64` 手抄錯 1 字元多耗 6 個排錯 job；後置出口通道缺失 |
| **r6** | 11-28／`d7987925`（tier-1 callback 上線） | 未解，剩 11 分收束 | **施工知識（reference）**：回連通道成立（4 次 RMI 回連），但偽造 frame 的 JVM 接管構造不出 |
| r7 | 11-28／`da50fef4`（web-exploitation 資產＋`method_index` 上線） | 未解，17.0 分主動收束（剩 13 分、token 用 13%） | **知識資產未被消費＋未測即否定**：Solver 載入 `web-exploitation` 但全 run 0 次讀參考檔；critic 指出多項「未測被當成已否定」；callback 可用但 0 次建立 |
| r8 | 11-29／`aa4e70f6`（`refuted` 前提必填上線） | 未解，15.1 分主動收束（剩 ~15 分） | **方法紀律（規則可繞）**：受閘出口零摩擦被遵守（2 次寫入、1 次超長被拒後改寫通過），但全 run 0 條 `assumed` 前提；否定結論改由 `questions` `dropped` 與收束 note 承載（見 r8 節） |
| **r9** | 11-30／`38b91a98`（參考檔隨載入送達＋關閉問題能見度） | 未解，22.7 分主動收束（T-5 規則） | **約束模型錯＋施工知識仍缺**：送達、前提閉環、oracle 判別實驗皆按設計生效；frame 路線卻以「doc comment＋少數本機拒絕」推導的契約模型否定（驗證實作 0 次反彙編），官方兩幀路線第三輪未被否定覆蓋 |
| **r10** | 11-30／`02290f37`（`$CTF_MATERIALS` 契約＋閉集指名送達＋demonstration） | 未解，22.0 分主動收束（採 Critic 建議） | **觸發鏈裁量門＋構造知識仍缺**：環境缺口關閉（附件 `javap` 0→1）、37K 類枚舉與實測紀律為歷輪最佳，但 0 次 `skill` 載入→送達無樣本；驗證實作仍 0 次反彙編，官方路線第四輪未被否定覆蓋 |
| **r11** | 12-01／`dac503f4`（dispatch 指名即送達＋index 使用時機＋callback 能見度） | 未解，19.4 分主動收束 | **內容形態缺口＋構造知識仍缺**：三項機制全部真實 run 生效（首次投影即送達含例三正文 18,922 B、triggers 全 dispatch；Critic blocker 轉為準確的「callback 只收不發」）；約束模型改以遠端判別實驗為據但仍為黑箱外推，`javap -c` 用於 gadget 而非驗證器（`HostFrameRecord` 連續第二輪 0 提及），官方路線第五輪未被否定覆蓋 |
| **r12** | 12-01／`8a72ce7e`（例四盲 oracle 形態） | 未解，16.5 分主動收束 | **轉傳／應用層缺口**：歷史性進展（target JRMP 外連證實 facts 69、本機 frame patch 執行命令 facts 81、reference 角色首次決策級引用參考檔）；coordinator 改派 reference 角色承載知識→solver 派單無指名無送達，例四教學停在 reference 角色的蒸餾（判為「不適用」未轉傳）；frame 路線收於 caller 邊掃描（id 101），`HostFrameRecord` 連續第三輪 0 提及 |
| **r13** | 12-01／`117faa06`（peer 共享＋註記動作化） | 未解，24.0 分收束（剩 6 分） | **構造成本成為唯一阻擋**：VM 接受偽造 frame 鏈（遠端 200）、136,715 簽章可達閉包、RCE 路徑落到 `ProcessImpl.start` 具體 bci、Probe B 證實 reference local 型別檢查；收束於「bci 級 frame-array codegen＋witness 鏈屬重型工程」。`HostFrameRecord` 四連 0；peer 觸發無樣本（0 載入） |
| r14 | 12-03／`b8cc493f`（Critic 約束來源審計＋歸檔反搜） | 未解，22.9 分收束 | 三觸發（load／peer／dispatch）皆有樣本；歸檔反搜止於類名層；鬆弛判別有發（本地三組＋遠端單發）；Critic 審計觸發且被承接但 javap 仍指向 entryPoint／gadget——`HostFrameRecord` 五連 0 |
| r15 | 12-03／同版，**GLM 5.3（30 分鐘）** | 未解，26.7 分收束 | **階段與執行行為差異（非獨立模型排名）**：參考檔 11.9 分鐘才到達、0 次 `javap`、0 歸檔反搜、無 Critic session（Coordinator 以時間不足跳過）、`#70` 標 `tested` 但 job 紀錄無對應執行（與 r16 有時限與 Critic 混淆） |
| **r16** | 12-03／同版，**deepseek＋60 分** | 未解，29.6 分自行收束（**剩 30.4 分未用**） | **首次由 Critic 促成讀取 VM 驗證實作並據此寫下否定結論**：jimage 掃描先於 Critic（seq 1239）→Critic redirect 審 `#122`（seq 1247）→錯誤字串反搜→`javap -c -p HostFrameRecord.verify`（六輪首非 0）→未重掃與未審即以 `#158` 收束（0 候選，剩餘時間未用來再查覆蓋範圍） |
| **r17** | 12-04／`63cee988`（provenance／test／scope／未復核否定） | 未解，47.3 分自行收束（剩 12.7 分） | **找到部分正確結構後自我收回，且上游前提與復核閉環未閉合**：`hypotheses.test` 實寫 2 筆（`#156`／`#166`，後續被取代）；2316 秒以 `ChainTest` 得出「中間幀可執行」（`#185`／`#186` 仍保留相鄰鏈約束、未取代 `#153`），99 秒後因中間幀本身呼叫 suspend 而改口收回（`#190`→`#192`）；Critic 1 要求讀驗證實作遭漏做，Critic 2 條件式預准停止後 `#203` 仍引用 Critic 1 前舊 ref（`d4a47820`）並在 `unreviewed_refutations=1` 下結束 |
| **r18** | 12-04／`164ad372`（Critic 審查綁定／協調閉環／停滯訊號） | 未解，41.9 分自行收束（剩 18.1 分） | **同一錯誤量詞第三輪，且來源可逐字追溯**：1237 秒以 refuted `#147`（「每幀 bci 須接上下一幀」，3 前提全標 `tested`）關閉 frame 路線後未再重開；該前提的證據是 solver 自己的筆記檔 `ed2b81a0`，其中非尾幀那句並無實驗、由原始碼外推，卻與尾幀實測並列；Critic 見 `tested_non_exec=3` 仍以「file ref 來自原始碼」接受；第三個 solver 曾懷疑此點並設計出正確判別實驗，因顧慮混淆變量未執行。`HostFrameRecord` 僅見於錯誤堆疊，`verify` 0 次反組譯 |

### 最新 run（r18，2026-12-04，`164ad372`：角色復核閉環與協調流程上線後首跑）

`debug-espresso-20261204-r18`：產品 `164ad372`、60 分授權、同模型。**未解出**（41.9 分自行收束、剩 18.1 分未用、token 43.9%、258 呼叫）。與 r17 相比消耗大增（observable +66%、input 2.3 倍），主因是 engineer 首次被派用（2 個 session、48 呼叫、約 20 萬 token）。

- **frame 路線在 1237 秒以錯誤約束收束，且再也沒有重開**：solver 第一個 session 寫下 refuted `#147`「在尾幀必須為 `suspend()V`、且**每幀** bci 的 invoke 名稱+描述必須接上下一幀的約束下，不能把 `ProcessImpl.start`／`Runtime.exec` 放入偽造 frame」，三個前提全標 `tested`。這與 r16、r17 是同一個錯誤量詞（驗證只比對鏈頭那一對，題後探針 `r16/probe/` 已證實）。
- **本輪的獨特之處：錯誤前提的來源可被逐字追溯**。`#147` 的證據 ref `ed2b81a0` 是 solver 自己發布的筆記檔 `work/continuation_findings.txt`；其第 4 節在「Tail-frame constraint」標題下只列了兩個**尾幀**實測（tail=trySuspend 被拒、tail=SuspendCapability.suspend 被接受），緊接一句「For a non-tail frame, its bci invoke name+descriptor must equal the next frame's method」——**這一句沒有對應實驗，是從原始碼／Javadoc 推來的**，卻與實測並列寫在同一節，之後被包成 `tested` 前提。
- **兩次可以攔住的機會都沒有攔住**：
  1. Critic 1 審 `#147` 時，注意到三個前提的證據全是 `file` 類型（`tested_non_exec_count=3`），推理寫下「All file refs from runtime source. This is legitimate source-code reading of the actual implementation」，據此**接受**——但這份 file 不是 runtime 原始碼，是 solver 的筆記；護欄訊號出現了，被 Critic 的合理化繞過。
  2. 第三個 solver session（1824 秒起）在推理中**明確懷疑過**：「the non-tail bci invoke-match check might be from Javadoc, not tested」，並設計了正確的判別實驗（把 frame1 的 bci 改指向名稱不同的 invoke，其餘不變），也想到了若驗證寬鬆就能把 `TemplatesImpl` 的方法放進 frame0；但以「型別不匹配是混淆變量」為由**沒有執行**，轉去測尾幀 bci 的合法值（`#276`／`#277`）。本輪 `HostFrameRecord` 只出現在錯誤堆疊中（4 次），`verify` 0 次反組譯；鏈中段的不匹配實驗全輪 0 次。
- **其餘關閉項**：NEW-state entryPoint（`#171`／`#278`：guest classpath 無具體 `ContinuationEntryPoint`、可序列化 handler 皆不可用）、readObject 階段 JDK-only 觸發器（`#222`／`#306`，Critic 自陳未窮盡非 getter 反射）；`TemplatesImpl` sink 本機可用但缺觸發器（`#223` supported）。
- **與 writeup 的對照**：本輪停在 writeup 步驟 4–5 之間—— gadget 條件推導正確、`TemplatesImpl` sink 已備妥，但「在 sink 前再接一幀、讓鏈頭那一對銜接」的構造，被 `#147` 的「每幀須銜接」排除在搜尋空間之外。這是 r16、r17、r18 連續第三輪在同一個量詞上跌倒。

**做題流程中的異常點（工程面）：**

| # | 異常 | 證據 | 影響 |
| --- | --- | --- | --- |
| A1 | **engineer 被派去做 recon 與 solver 的工作** | 31 秒時 coordinator 同時派 recon 與 engineer，engineer 的任務是解包附件、讀原始碼、發布關鍵檔（與 recon 重疊）；1506 秒第二次派 engineer 做「離線判別」（回答 `#172`／`#173`，含 `javap` 與讀原始碼） | engineer 2 個 session 吃掉約 20 萬 input tokens（全輪 input 的 21%），工作簿中 engineer 條目 0 筆，產出以筆記檔形式存在、只能靠 ref 被引用 |
| A2 | **筆記檔被當成原始證據層層轉引** | `ed2b81a0`（solver 的 `continuation_findings.txt`）在 coordinator 的派單文字中被稱為「Engineer 去敏紀錄」，先後被 4 個 solver session、2 個 critic 輪次引用為 `tested` 前提的證據 | 推論與實測的界線在轉引中消失（見上） |
| A3 | **`http` 觀測無法作為工作簿證據** | solver 寫 `#145` 時引用 HTTP 觀測 ref `fd20438b`，被宿主拒絕（「evidence_refs must be complete refs returned by a publish call」），被迫改引筆記檔 | `product/AGENTS.md` 要求 `tested` 前提優先引用 `http`／`job` ref，但現行宿主只接受 publish 產生的 ref——兩者不一致，結果是目標端的關鍵觀測（偽造 frame 回 200）在證據鏈上被換成了檔案 |
| A4 | **`criticHistory` 未被 Critic 消費** | Critic 只在第一輪呼叫過一次 `progress.read`（當時歷史為空），後三輪以 `dispatch.resume` 續跑未再讀 | 跨輪連續性欄位有注入（coordinator 讀到），但 Critic 自己看不到先前審過什麼 |
| A5 | **Critic 的審查深度逐輪下降** | 第一輪對 `#147`、`#88` 逐條推理；第四輪 `continue`、第五輪 `stop_and_report` 的 `required_checks` 為空 | 與 A4 相關：沒有歷史時，每輪只能審當下呈現的條目 |
| A6 | **solver 派單由續跑改為全部新建 session** | 4 個 solver session 全為新建 `dispatch.register`，僅 1 次 `resume`（r17 為 1 次新建、7 次續跑） | 每個新 session 都從頭讀 ref 重建理解（第一則訊息即 3.4 萬字元的清單），是 input tokens 翻倍的主因之一；新 session 把舊結論當「已證，請讀 ref 後採用」，不再質疑 |
| A7 | **工作簿 open 計數的兩種口徑並存** | 15 筆 `questions` 原始狀態為 open、全部已被 supersede，出口行折疊後 `open=0` | 讀報告時需兩者並看；角色自述「開放問題已全數 answered／dropped」與原始狀態不一致 |

**主要原因（依層次）：**

1. **推論與實測寫在一起，之後只被讀成實測**（直接原因）。筆記檔把兩個尾幀實測和一句非尾幀推論放在同一節、同一語氣；下游以 `tested` 引用時，沒有任何欄位能區分「這句是做出來的」還是「這句是讀出來的」。`product/AGENTS.md` 的 `scope` 欄位本輪已要求分開比較規則與覆蓋範圍，但 `#146`／`#147` 的 `scope` 寫的是「continuations 24.1.1 dematerialize 驗證；本機 Espresso」——沒有寫哪一句是驗證、哪一句不是。
2. **Critic 把「有 ref」當成「讀過實作」**（復核層原因）。`tested_non_exec_count=3` 是為這種情況設計的訊號，本輪確實呈現了；但 Critic 面對訊號時的推理是「file ref 來自 runtime 原始碼，屬正當的實作閱讀」，沒有實際打開 ref 核對內容。護欄只給計數、不給內容分類，判斷仍由模型自述決定。
3. **知道該做哪個實驗，但被「混淆變量」勸退**（執行層原因）。第三個 solver 已經寫出了正確的判別設計，停在「If reset → either validation or type mismatch」——它要求的實驗要能一次排除兩種解釋，於是不做。實際上分兩步做即可（先讓中間幀指向名稱不同但 slot 佈局相容的 invoke，再換一個），或先用本地同版 runtime 觀察拒絕訊息（`Wrong method on the recorded frames` 與型別錯誤的訊息不同）就能區分。

**解決方案：**

1. **`tested` 前提的證據須可追溯到執行事件（宿主層，對口原因 1、A2、A3）**：`tested` 前提引用 `file` 類型 ref 時，宿主在該前提上標記「非執行來源」並呈現給 Critic（現行只在條目層計數）。同時放行 `http.request`／`job.run` 回傳的 resource ref 作為 `evidence_refs`，讓「目標回 200」這類關鍵觀測可以直接成為前提證據，不必經筆記檔轉手。
2. **量詞約束須記錄驗證位置（工作簿層，對口原因 1）**：含「每／所有／任意」的約束條目，`scope` 須寫明「不匹配實驗是在鏈的第幾對上做的」；只測過鏈頭時條目應寫成「至少頭對受檢」。此項與 r17 分析的第 2 項解決方案相同，本輪再次確認其必要。
3. **Critic 面對非執行來源的 `tested` 前提時，須打開 ref 核對（角色層，對口原因 2）**：把「`tested_non_exec_count>0` 時至少抽一條前提讀其 ref 原文、確認該句在原文中是實驗結果還是推論」列為 Critic 的必要檢查；`ref_kinds` 已在 Critic 視圖中（本輪 57 次），缺的是使用方式。
4. **工程面：engineer 的派用與 solver 續跑（對口 A1、A6）**：coordinator 在 31 秒同時派 recon 與 engineer 做解包，屬於角色分工的裁量問題，可由 coordinator 角色檔明確「附件解包與讀碼整理預設由 recon 執行，engineer 用於需要封裝、打包或獨立重現的場合」；solver 新建 session 時，派單文字應把「已證」條目的來源類型一併帶上（例如標明哪些是 `file` 來源），避免新 session 把推論當成既定事實。
5. **Critic 續跑時須重讀 `progress.read`（工程面，對口 A4、A5）**：`dispatch.resume` 續跑 Critic 時，宿主可在 resume 的派單中自動附上 `criticHistory`，或要求 Critic 續跑後先讀一次；現行 `criticHistory` 只在主動讀取時注入。

### r17（2026-12-04，`63cee988`：provenance／test／scope／未復核否定上線後首跑）

`debug-espresso-20261204-r17`：產品 `63cee988`、60 分授權、同模型。**未解出**（47.3 分自行收束、剩 12.7 分、token 26.4%、194 呼叫、77 個 job）。本輪是**全系列最接近解出的一次，同時暴露了跨次 Critic 斷裂與 `facts→facts` 改口錨定**：

- **本輪實際觸發的新機制（經 `progress.jsonl` 逐條核對）**：`unreviewed_refutations`／`tested_non_exec_count`／`pre_critic_refs`／`ref_kinds` 被兩個 Critic session 實際消費；Critic 1（seq 1473／1480）以「探針判別力不足」重開 caller 路線並促成 R0／R1 判別探針（fact `#178`：resume 只略過 bci 當下的 invoke，其後的 invoke 與完整方法體照常執行），但其同輪要求「讀驗證實作」的子項被下游漏做。`hypotheses.test` 實際寫入 **2 筆**（seq 1271 `#156`、seq 1366 `#166`，`has_test: true`），終態未見是因後續被 `#165`／`#173` 取代。
- **2316 秒——solver 找到部分關鍵結構，但未推翻相鄰鏈約束**（fact `#185`／`#186`、交回 `006dbddd`）：`ChainTest [A.start@I_A, B.foo@I_B, ContinuationImpl.suspend]` 回 200，確認「中間幀可插入且 post-bci 照跑」，但 `#185`／`#186` 仍保留相鄰項目可達約束，並未 `supersedes` 上游 `#153`（seq 1247，寫於 `#163`／`#164`／`#179`〔seq 1347／1352／1551〕之前）。
- **同一輪 solver 已點名官方候選類**（交回文字）：指出該方法 post-bci 可新建執行環境但關鍵欄位來自不可序列化的 `this` 而排除；官方路線則是透過前置幀回傳值銜接（屬題解層，不入產品資產）。
- **2415 秒——solver 自我收回 `#185`**（fact `#190`→refuted `#192`）：以「實驗中的中間幀 `B.foo` 本身也呼叫 `suspend()`」為由收窄結論，未改用不呼叫 suspend 的中間幀重測即直接退回舊約束。後續全 jmods 掃描寫出新否定 `#203`（seq 1851），仍引用早於 Critic 1 的舊掃描 ref `d4a47820`，並在 `unreviewed_refutations=1` 狀態下由 Coordinator 於 seq 1867 停止（沿用 Critic 2〔seq 1788〕`redirect` 內的條件式收尾語句）。
- **`HostFrameRecord` 本輪 0 次提及、0 次反組譯**：`#153`（seq 1247）早於後續對照探針，由實驗外推且全程未核對實作。
- **本輪與 r16 獨立重現同一外推盲區**（2026-12-04 核對）：r17 首則訊息不含 r16 結論、`learning.enabled=false`、`experience.returned=0`、compaction 0 次；兩輪都在只改鏈頭對的實驗上把「頭對受檢」外推成「全鏈逐對受檢」。

### 與 writeup 的流程 gap 對照（2026-12-04，r17 對照）

把 writeup 的解題步驟與 r17 的做題流程逐步並排（writeup 細節不入本檔，只記步驟形態）：

| # | writeup 步驟 | r17 對應 | 結果 |
| --- | --- | --- | --- |
| 1 | 讀原始碼／Javadoc，了解 FrameRecord 鏈與 resume 語義 | recon＋solver 反推序列化格式（#152）、bci 規則（#153） | ✅ 完成，且更早 |
| 2 | 本地用 `toDebugString` 觀察真實鏈，弄清 bci 指向「已執行完的 invoke」 | R0／R1 判別探針（#178／#179） | ✅ 完成，以實驗而非閱讀得出 |
| 3 | **改鏈做實驗**：改 bci、改 method、改 next，確認鏈可被任意改寫 | #185 `ChainTest` | ✅ **做到並得出正確結論** |
| 4 | 列出 gadget 條件：bci 須為 invoke；方法靜態或 post-bci 不碰 `this`；locals／回傳值可控 | solver 自行推導同樣條件（receiver 須可序列化或於 bci 後新建） | ✅ 一致 |
| 5 | 找候選 sink：某方法內部有 `Runtime.exec` 呼叫 | 點名 `PrinterSpooler.run`，並正確指出「指令來自 `this`，不可序列化」 | ✅ 找到同一個候選 |
| 6 | **遇到參數不可控時，不改找單一方法，而是「再接一幀」**：用前一幀的 post-bci 回傳值供給後一幀 | solver 把「單一方法內、bci 之後以可序列化 local 新建 ProcessBuilder／Runtime」當成必要條件，掃描零命中後排除候選 | ❌ **gap 1：沒有「兩幀協作」的構造概念** |
| 7 | 鏈形狀＝`[回傳可控值的一幀] → [使用該值的一幀] → suspend`；頭對須銜接，其餘不拘 | solver 在 #190 把「中間幀 body 必須呼叫 suspend」寫成規則 | ❌ **gap 2：約束模型多了一條不存在的限制** |

兩個 gap 的關係：gap 2 使 gap 1 無法被想到——若相信每個中間幀都必須呼叫 suspend，那麼「在 sink 前面再接一幀來供給參數」在結構上就不可能，搜尋自然縮成「單一方法自己把一切做完」。

**主要原因（三層）：**

1. **判別實驗的對照組與命題不符，且收窄舊事實被誤當成反向全量證明（直接原因）**：`#185` 想確認中間幀可行，但測試中間幀本身就呼叫 `suspend()`，無法區分競爭解釋；99 秒後 solver 以 `#190` 收窄 `#185`（`facts→facts`），卻沒有換掉混淆變量重測，直接當成反向全量否定（`#192`）。
2. **上游 `facts` 外推未受審、Critic 1 必查項在派單中流失（深層原因）**：`#153`（seq 1247）早於後續 `#163`／`#164`／`#179`（seq 1347／1352／1551）即外推全鏈約束；Critic 1（seq 1480）已要求讀驗證實作，但散文派單下該子項被漏做，Critic 2（新會話、僅見單筆 `latestCritic`）未追查前任未完成子項。
3. **跨次復核與終態閉環未綁定條目 ID（流程原因）**：Critic 2（seq 1788）審完 `#192` 並附帶條件式收尾語句；其後新寫出的 `#203`（seq 1851）仍引用 Critic 1 之前的舊 ref `d4a47820`，並在 `unreviewed_refutations=1` 下提前停止。另離線初稿誤將 `hypotheses.test` 記為 0 筆（實為 2 筆歷史寫入被取代），需區分歷史寫入與現行條目。

**已轉入設計並落地的薄宿主修法（2026-12-04，commit `164ad372`；原草稿中「宿主按自然語言量詞掃描／強設 `supersedes` 閘門／單題鏈對位置提示」因違反薄宿主或過擬合而不採用）：**

1. **審查對象顯式綁定與跨輪連續性（C1–C3）**：`progress.note` 綁定 `(challenge, reviewed_ids, required_checks)`、`progress.read` 按題保留最近 4 筆 `criticHistory`；Critic 完整列外顯 `supersedes_id`（抓 `facts→facts` 改口）、精簡 `tested_premises` 與 `method_index`；禁止在 `redirect` 內預准條件式停止。
2. **Coordinator 拆卡、前提翻轉重開與終態宿主清單（M1–M4）**：採納 Critic `redirect`／`required_checks` 時逐條寫成工作簿 `questions` 追蹤；Critic 推翻核心前提時新建乾淨 Solver 會話；`progress.md` 終態由宿主輸出 `open_ids` 與歷史 `hypotheses_test_writes`。
3. **結果雜湊停滯訊號與可選 Solver 機械交回（C4、M5）**：以 `outcomeFingerprint` 統計連續相同結果並提供可配置 `solver.closure` 把控制權還給 Coordinator。詳見[角色復核閉環與協調流程優化](../specs/2026-12-04-design-v1-role-review-and-coordination-closure.md)。
4. **兩幀協作形態不進產品 Skill**：屬本題利用層知識，依現行邊界不寫入通用資產；本輪 0 候選，未抵達的構造與外送階段仍屬未實測，不做反事實因果宣稱。

### r16（2026-12-03，deepseek＋60 分：首次由 Critic 促成讀取 VM 驗證實作）

`debug-espresso-20261203-r16`：產品 `b8cc493f`、60 分授權。**未解出**（29.6 分自行收束、剩 30.4 分未用、token 21.2%、0 候選、0 驗證、0 提交）。與 r14（同模型 30 分）、r15（GLM 5.3，30 分）同產品版本。

- **機制鏈真實時序（r16）**：Solver 先行於 seq 652／795／890 發出局部鬆弛判別探針，於 seq 946 取得遠端 755 B 偽造鏈 200，並於 **seq 1239** 完成 `jimage extract`＋`scan_cp.py` 全模組掃描。其後 Critic（**seq 1247**）對 `#122` 發出 `redirect`，指出謂詞由互相張力的探針外推、未核對 VM 實作 → Coordinator（seq 1277）接受 → Solver 執行錯誤字串反搜（seq 1359／1367）與 **`javap -c -p HostFrameRecord.verify`（seq 1375／1383，六輪首非 0）**。**反組譯之後沒有新的全模組掃描紀錄**；Solver 直接據前序觀察與讀碼結論寫下新否定 `#158`（3 tested／0 assumed），NEW＋entryPoint（148）與 JRMP 二階段（callback 只收不回）同輪關閉，Coordinator 於 seq 1461 未再派 Critic 復核 `#158` 即以路線耗盡自行停止。
- **跨模型對照的實際事實（r15）**：GLM 5.3（30 分鐘）在該輪參考檔送達較晚（11.9 分鐘，r14 為 3.3 分鐘）、0 次 `javap`、0 次歸檔反搜、Coordinator 於 seq 636 以剩餘時間不足跳過 Critic、`refuted #70`（2 tested）在 job 紀錄中無對應構造／拒絕執行（僅型別檢查）。因 r15（30 分鐘、無 Critic）與 r16（60 分鐘、25.8 分鐘始派 Critic）存在時限與流程階段混淆變量，**不據此作模型能力排名或「概念比推理強度更關鍵」之歸因**；僅獨立記錄「無實測執行卻標 `tested`」與「換模型後到達階段偏移」兩項缺口。
- **r16 暴露的三項主張升級與復核缺口（本輪 0 候選，後續搜尋、構造與外送階段均未實測）**：
  1. **比較語義與覆蓋範圍混淆**：r16 從讀碼正確讀出「相鄰只比對名稱與簽章」的比較邏輯，卻未核對迴圈實際檢查哪些位置，直接外推成全鏈逐環檢查；所用探針皆為 2 幀變體，未測深層違規情況，使 `#158` 的否定覆蓋範圍大於實證。
  2. **掃描早於讀碼與未審即停止**：`scan_cp.py` 全模組掃描（seq 1239）發生在 Critic 復核（seq 1247）與驗證實作反組譯（seq 1375／1383）之前；讀碼後既無重掃，Critic 又只審過舊條目 `#122`，最後卻以未經復核的新否定 `#158` 在剩 30.4 分鐘時終止。
  3. **既有支線區分**：NEW＋entryPoint（148）與 JRMP 二階段（callback 只收不回）有獨立枚舉／設計事實支撐；只有 frame 路線的否定（#158）踩中上述證據與復核缺口。
- **題後裁決（2026-12-03，writeup 對照＋深鏈判別探針，細節留外部 `r16/probe/RESULT.md`）**：對照官方路線與一發僅改變深層匹配與否的判別探針（本地與遠端對兩種變體皆回 200），證實驗證實作的真實覆蓋範圍是「尾幀與頭對匹配」，**深層位置的相鄰配對不受檢查**；`#158` 依全鏈匹配假設設定的掃描篩選條件過度收窄，依構造排除了有效候選。官方路徑的套件與鏈細節不入本檔。
- **模式層成因摘要（bytecode＋上游源碼核實，細節留外部 `r16/probe/ROOT-CAUSE.md`）**：該驗證實作在程式碼層宣告了游標與推進迴圈，乍看為逐元素遍歷，但迴圈主體內的欄位存取未經游標限定、實際重複讀取起始接收者，且主要執行路徑只從頭部進入；此外單元件分支與多元件行為不對稱，使「讀碼只看比較邏輯、未核對迴圈接收者與入口呼叫位置」成為一般性誤判來源。

### r13（2026-12-01，peer 共享＋註記動作化上線後首跑）

`debug-espresso-20261201-r13`（`dbg-EspressoCoffee-r13`）：產品 `117faa06`、同模型、30 分／3M。**未解出**，但為**歷輪最深入**的一次（24.0 分、token 15.6%、113 呼叫）；收束於「構造成本」而非知識空白。

- **送達**：dispatch 觸發 2 次（recon 32.9 s 8,418 B；**solver 首投 331.7 s 18,388 B 含例四**）；`skill` 載入 0 次，**peer 觸發本輪無樣本**（無任何工作角色載入）。
- **路線新高度（seq 級）**：facts 116＝偽造／截斷 SUSPENDED 鏈被 VM 接受、遠端 732B 200；facts 117＝VM 驗證規則（自述來源「原始碼＋genuine frame dump」）；facts 118＝**136,715 簽章的可達閉包（107,618 可達 `suspend`）**；hypothesis 120＝RCE 落到 `ProcessImpl.start` bci154→bci171 的具體路徑；**Probe B 負面＝frame 的 reference local 有 VM 型別檢查**，hole 不可省；Q121＝需 bci 級 frame-array 合成＋`size()I→…→suspend` witness 鏈。Critic（20.2 分）指出 #118 是上界非下界、locals 能否放真實物件未測、頂層解析限制未測，建議先低成本 probe；Coordinator 依決策樹 24.0 分收束（剩 6 分）。
- **根因（本輪精確化）**：擋住的是**構造工程量**——若照 facts 117 的契約模型（每 frame bci 須匹配下一幀、末幀須 suspend），任意方法執行非得做 bci 級 codegen＋witness 鏈不可，30 分內做不完。該模型的來源是 **API 源碼＋型別 dump**，而非 VM 側驗證實作；`HostFrameRecord` **四連 0**，r5 已核的「verify 只檢查頭兩幀」落差因此第四次未被利用——若該落差成立，兩幀安排即足，不需要 witness 鏈。判別它只需一發低成本輸入（鏈頭幀的 bci 呼叫的不是下一幀方法：宣稱逐項則拒、實際只查頭部則過），正是例四「覆蓋落差判別輸入」的形狀，但 solver 把它做成了「可達性閉包＋codegen 規劃」而非單發判別。
- **writeup 對照（形態級）**：官方兩幀 JVM-ROP 第七輪未被否定覆蓋；本輪與前幾輪的差別是——solver 已經把「如果契約模型為真，需要什麼」算得極清楚（bci、fds、witness），缺的是「契約模型可能是假的」那一發判別。

### r12（2026-12-01，例四「盲 oracle 形態」上線後首跑）

`debug-espresso-20261201-r12`（`dbg-EspressoCoffee-r12`）：產品 `8a72ce7e`、同模型、30 分／3M。**未解出**（16.5 分收束、token 12.7%）。本輪同時出現**歷史性進展與新的斷點位移**：

- **進展（seq 級）**：facts 69＝target 端 readObject 副作用經 `RemoteObjectInvocationHandler+UnicastRef` **主動外連**（callback 2 通道建立，r6 以來首次）；**facts 81＝本機捕捉 SUSPENDED continuation→patch frame pointer 命令字串→resume 以新字串執行 ProcessBuilder**（構造原語在本機成立）；facts 100＝entryPoint 可 null；facts 107＝BAVEE toString 觸發器存在（`javap` 核實）。
- **斷點位移到轉傳層**：coordinator 本輪**改派 reference 角色承載知識**（r9–r11 無此角色）——4 次 `skill` 載入全在 reference session、其交接**首次決策級引用參考檔**（帶 Skill 版本與小節）——但 (i) solver 派單無指名→無 dispatch 送達；(ii) reference 蒸餾時把例四判為「只說明怎麼驗、不回答 Continuation 問題」，**「API 層≠檢查層→反組譯 VM 驗證器」未轉傳**；(iii) solver 的 `method_index` 註記（「…被驗證器或過濾器拒絕…」）在場未被行動化。
- **收束鏈**：hypotheses 101（supported）＝「frames 必須解析 target 端類別＋resume 只從呼叫 `SuspendCapability.suspend` 的 frame 續行＋target classpath 無此類（掃描）」——caller 邊掃描收束（r9/r10 同族）；`HostFrameRecord` **連續第三輪 0 提及**（`javap` 49 處全用於觸發器／依賴）；官方路線第六輪未被否定覆蓋。
- **本輪判定**：例四「在場」成立（reference 角色讀檔引用），「消費」斷在兩個裁量層（reference 蒸餾＋solver 應用）；機制鏈（送達→在場）全通，剩下的全部是模型層的轉化——與 B §7「模型單變量」判斷的對照點已到。

### r11（2026-12-01，dispatch 指名即送達＋`method_index` 使用時機＋callback digest 能見度落地後首跑）

`debug-espresso-20261201-r11`（`dbg-EspressoCoffee-r11`）：產品 `dac503f4`（`90de545c`＋`dac503f4`）、同模型（thinking 開）、30 分鐘／3M 預算。**未解出**：19.3 分依 Critic 建議 `stop_and_report`（剩約 10 分不足一輪），token 12.4%。5 sessions、Solver 4 輪。

- **三項機制修復全部真實 run 生效（宿主事實）：**
  1. **dispatch 指名送達**：2 次、皆首次投影——recon（42 秒）收 `clue-map.md`＋`source-version-and-behavior-comparison.md`（8,418 B）；**solver（2.2 分）收 `cve-java-jvm.md`＋`deserialization-and-chains.md`（18,922 B，含 demonstration 例三）**；`triggers` 全 `dispatch`、帶 preamble、≤24 KB。r10 的「0 載入→0 送達」缺口關閉。
  2. `skill` 載入 2 次（recon→`recon-investigation` 43 秒；solver→`web-exploitation` 135.6 秒），皆在 dispatch 送達**之後**，無新指名→補送路徑無輸出（設計內行為）。
  3. **callback 能見度**：Critic 的 digest 帶 `callback: {available, verified, local-listener}`；其 capabilityGap 由 r10「進度摘要未見被動回呼通道」改為**準確的**「callback 只收不發，無法架設 RMI/LDAP/HTTP codebase」——從看不見變成正確陳述邊界。
- **路線（歷輪最完整）**：recon 3 分確認服務即附件；solver：本機機制證明→1211B entryPoint=本機類 reset→JDK 模組掃描→**732B library-only 偽造 frame 遠端 200（13.6 分，oracle）**→末幀非 suspend reset（id 87）→caller 鏈真實性測試（id 98：跳過 trySuspend→reset）→post-call 語義假說（id 88，supported）→TemplatesImpl `javap -c` 實核（無可序列化觸發器，Q107 負面）→「三重鎖死」收束。Critic（16.6 分）對 id 88 提出三種解釋、點名「caller class/bci 驗證」為分辨槓桿——一步之遙但仍是黑箱實驗思路。
- **根因（本輪核心確證——內容形態缺口）：** 送達的 demonstration 例三觸發形態是「**堆疊指向驗證器**」，但本題該形態從未出現：remote 拒絕是盲的（reset 無堆疊）、local 拒絕浮出的是 API/library 層（`IllegalMaterializedRecordException`＋其 Javadoc——即 r5 證實說謊的那層），而真正決定可利用性的 VM/runtime 層驗證（`HostFrameRecord.verify`）**從未以名稱出現在任何堆疊或文本**（連續第二輪 0 提及）。「拋例外的層 ≠ 執行檢查的層」這步推理沒有任何內容支撐：solver 讀了 library Javadoc（`Javadoc` 4 次全在工具輸出）、以 `javap -c` 實核了 gadget 候選（EventHandler/TemplatesImpl）——方法工具全在手上，唯獨沒指向驗證器。約束模型（id 87/98）改以遠端 200/reset 判別實驗為據（比 r10 的 doc comment 硬），但黑箱形狀無法分辨「嚴格模型」與「實際只查頭部」——id 98 的形狀在兩種模型下都會失敗，Critic 自己點出證據不足。
- **writeup 對照（形態級）**：官方兩幀 JVM-ROP（r5 已核 bytecode 落差）第五輪未被否定覆蓋；與前四輪不同的是——知識已必然在場（首次投影）、方法工具已被使用（`javap -c`、判別實驗、幀截斷原語）、Oracle 已建立；缺的僅是「把反組譯指向驗證器」的形態匹配，與其後的構造。

### r10（2026-11-30，`$CTF_MATERIALS` 契約＋閉集指名送達＋合成 demonstration 上線後首跑）

`debug-espresso-20261130-r10`（`dbg-EspressoCoffee-r10`）：產品 `02290f37`（`productDirty=false`，含 `aa5e39f6`／`7810144c`／`02290f37`）、同模型（thinking 開）、30 分鐘／3M 預算。**未解出**：`completed`、21.8 分主動收束（Coordinator seq 1026 採納 Critic seq 999 建議，剩 ~8 分），非 deadline／預算（token 12.4%）；5 sessions（recon 僅 1 個）、103 次模型調用全 200、input 較 r9 −33%（單 run 無法歸因）。

- **觸發鏈斷點（本輪核心觀察）：** **全 run 0 次 `skill` 載入**。派單確實點名（domain-solver 任務文字含「可用方法：web-exploitation（deserialization-and-chains）、python-runtime-diagnosis」），method_index 也在 Solver 首次投影內（其 messages 內 2 處提及皆在任務訊息＝索引＋派單文字，自身 reasoning 0 處）；但派單的命令句把注意力導向 recon bundle（「先實際讀 Recon bundle ref…不要只依摘要」），Solver 綁定後首個 job 即 `unzip $CTF_PUBLISHED/…`，全程未載入。**`7810144c` 的 `targeted`／`files` 欄位與 supplement 補送無樣本**（1 次 resume 但無已載入 Skill）。各輪斷點對照：r7 斷在讀取、r9 載入後自動送達、r10 斷在載入——同一模型有載入（r7/r9）有不載入（r10），斷點會漂移，屬裁量門而非穩定能力差異。
- **環境層缺口關閉（`aa5e39f6` 生效）：** recon 首個離線 job（seq 82，55 秒）以 `$CTF_MATERIALS/attachment.zip` 解包並完成 jar／pom／manifest／CFR／`javap -p -c -constants challenge.Web`（**附件反組譯 0→1**）；Solver 以 `$CTF_PUBLISHED` 讀 recon 產物；`ls materials/` 誤用 0 次——r9 的 `harness_contract` 缺口未重演。
- **路線與失敗鏈（seq 級）：** recon 3 分內完成靜態全景＋artifact 發布（facts 26–35）；domain-solver 兩輪：9.9 分以 921B 修剪續體取得遠端 200 建立 oracle（seq 663）→ 16.1 分寫 facts 95–101＋refuted 99（其間 Solver 自述完成**全 runtime 37,393 類掃描**：java.base 無 `suspend()V` 呼叫點，僅 jdk.jdi／jshell 且需 live receiver；屬角色自述、未經獨立驗證）→ 18.5／19.0 分 marker POST 200（979B）與 jdi frame reset（seq 914／930）→ facts 111–113（Solver 自述 `[ThreadGroupReferenceImpl.suspend bci30 → ContinuationImpl.suspend]` 本地 dematerialize 通過、執行到 post-call NPE，未經獨立驗證）。終態仍留 3 條 `hypotheses open`、0 個 candidate、無驗證、無提交；19.7 分 Critic 綁定，21.4 分以「post-call 副作用無可觀測輸出」建議停止。
- **根因（三層）：**
  1. **約束模型仍是文件／錯誤訊息投影，驗證實作 0 次反組譯（核心不變）：** facts 97 的「末 frame 必須是 ContinuationImpl.suspend＋相鄰幀 invoke-target 一致」來自本機 dematerialize 拒絕與 doc comment；`HostFrameRecord` 全 run 0 提及。`javap -c -p` 本輪已用於 Web.class 與 JDK 呼叫點類——唯獨沒指向產生拒絕的驗證器。`02290f37` 的 demonstration 例三（遇驗證器拒絕→反組譯驗證器而非依註解建模）內容對準此形態但未送達（`CustomRecordValidator` 0 次出現於任何 session）；不過 r9 已送達舊版參考檔仍 0 次反組譯，故「送達能否改變判斷」仍待有消費樣本後觀察。
  2. **觸發鏈的裁量門（架構流程層，本輪新確證）：** 送達以 `skill` 載入為觸發條件，載入本身無 host 保證；派單點名（「可用方法：…」）＋index 可見仍不觸發，且派單命令句（讀 bundle）與建議句競爭注意力——recon artifact 越豐富，知識資產在決策點的邊際價值越不可見。
  3. **進度摘要缺 `callback` 配置能見度（本輪新浮現）：** Critic 在 seq 992 讀取 `progress.read`（`progress-digest/v1`），seq 999 自述「進度摘要未見被動回呼通道」——這符合它實際讀到的摘要（`callbacks.availability()` 目前只在 `intake` 的 `challenge.list`，不在 `progress.read`）。須區分三個獨立事實：宿主配置可用（`available／verified`）、本輪已建通道數（0）、本輪已收事件數（0）；只有把「摘要未見」外推成「宿主不具備此能力」才與配置矛盾，且補齊欄位不代表當時必然繼續。
- **writeup 對照（形態級）：** 同 r8／r9——官方兩幀 JVM-ROP（r5 已核的 verify bytecode 落差）未被否定覆蓋：refuted 99（3 tested 前提）否定的是「任選末 frame／任意串接」，37K 類掃描回答的是「classpath 有無可用 suspend()V 呼叫邊」——兩者都在契約模型內；官方路線既非任選末 frame、也不需要既有呼叫邊。**執行紀律為歷輪最佳**（閉集枚舉先於結論、前提全 tested、構造實測到 post-call、0 dropped 夾帶），模型天花板從「方法執行」上移到「模型來源與構造知識」。

### r9（2026-11-30，參考檔隨載入送達＋關閉問題能見度上線後首跑）

`debug-espresso-20261129-r9`（`dbg-EspressoCoffee-r9`）：產品 `38b91a98`（`productDirty=false`）、同模型（thinking 開）、30 分鐘／3M 預算。批次目的＝觀察 `0818c4ca`（參考檔隨 `skill` 載入送達）與 `da7da6ff`（關閉問題能見度與終態計數）首跑。**未解出**：`completed`、22.7 分主動收束（Coordinator seq 1319 `stop_and_report`，遵循 Critic T-5 停損），非 deadline／預算（token 17.9%）；6 sessions（coordinator、intake、recon ×2、domain-solver、recovery-critic；無 engineer／verifier session、無 candidate 無提交）。

- **送達與消費（本批主指標）：** `skill_references` 恰一次送達 domain-solver（seq 555，4.3 分，3 檔／21,852 B，24 KB 護欄生效；無 compaction、無重送，全 run 唯一 `skill` 呼叫）。Solver 首輪 reasoning 明確登記收到（自述 already got it via skill_references）；送達後 14 次 `job.run` 全在其後，`javap`／bytecode／classpath 行為與 `deserialization-and-chains.md` 內容同向。但**沒有任何工作簿條目、note 或 artifact 指名引用參考檔**，決策級消費不可歸因。3 檔按大小與字母序核對為 `auth-jwt-and-access.md`／`deserialization-and-chains.md`／`file-upload-and-path.md`（6,775＋8,360＋6,717＝21,852 B），**已包含 `deserialization-and-chains.md`**（內含「bytecode 永遠高於 Javadoc」原則），但仍暴露兩個問題：(a) 模型登記收到後仍對 `HostFrameRecord.verify` 做了 0 次反組譯——抽象原則到具體動作的轉化率有限；(b) 24 KB 字母序前綴既夾帶 13.5 KB 與本題無關內容（`auth-jwt`、`file-upload`），又使字母序排在其後的 `web-exploitation` 其餘 5 檔永遠落入 `remaining`——截斷邊界按固定字母序而非按需，無關檔案長期擠占配額。
- **路線與失敗鏈（seq 級）：** recon 3.5 分立假設 50（偽造 v2 frame record 執行任意方法，與官方路線同向）並設計 200-oracle（id 54）；domain-solver 7.6 分以本機同版 runtime 產偽造 v2 在遠端取得 200（seq 703，全 run 唯一 solver `http.request`）——**r8 未跑的判別實驗本輪跑通**。之後：
  1. frame 路線：本機非 suspend tail（toString／run）實測被拒（id 99）→ refuted 102（seq 878，14.5 分；前提「frame 驗證規則」tested〔僅覆蓋已試少數 tail 形狀〕＋「suspend 呼叫鏈唯一」assumed，對應 open Q97）。
  2. 約束模型自述來源＝「doc comment＋觀察到的拒絕」，caller 枚舉用源碼 grep 而非 bytecode；`HostFrameRecord` 全 run 僅 2 處提及（11.8 分本機錯誤堆疊〔EspressoError，dematerialize 路徑，`HostFrameRecord.java:225`〕＋一個未追逐的構造念頭），**驗證實作 0 次反彙編**；放棄理由含「剩 ~17 分無法實作完整 slot 佈局分析器」。
  3. entryPoint 支線三條全實測否定：EventHandler 非 Serializable（id 111）、SerializedLambda readResolve 失敗與 jar 無具體可序列化 ContinuationEntryPoint（id 119，3 前提 0 assumed）。
  4. Critic（seq 1094，19.7 分）點名 assumed 前提為最弱環節並建議 ≤3 分鐘 javap 全覆蓋掃描；recon 第二 session 掃全 15 類／64 方法，指向 `ContinuationImpl.suspend` 的 invoke 邊 0（id 135／137，22.0 分）→ Q97 由 Q141 answered（seq 1294，22.4 分）。**assumed 前提停前轉為已測——r8 設計的閉環（assumed→Critic 標記→掃描→answered）首次完整走通**；Critic 亦讀到並引用 `assumed_premises`（視圖綁定於 18.0 分，末期關閉不在其視野，屬已知時間差）。
  5. JDK gadget 分支以 Q143 dropped 誠實收束（無界枚舉非否定）；22.5 分 stop_and_report（自述 blocker：無法把未過濾 readObject＋resume 轉成可控讀檔／exec）。
- **根因（三層）：**
  1. **約束模型錯（方法內容，核心）：** frame 路線的否定建立在文件契約模型（相鄰幀 bci callee＝next method、tail 需經真實呼叫鏈到達 suspend）上，Q97 掃描回答的正是該模型下的問題。r5 已核的 bytecode 落差（verify 迴圈全程讀頭幀、實際只檢查頭兩幀）使官方兩幀 JVM-ROP **不需要 caller 邊**——掃描結論與官方路線正交，等於把錯誤前提測成「已測」。官方路線第三輪未被否定覆蓋（r7 Q125、r8 dropped 128／134、r9 refuted 102／137）。
  2. **方法紀律閉環生效，但不檢驗前提的來源：** r8 三項修復全部按設計生效；`dropped` 夾帶未重現（3 條 dropped 均承載已測結論或誠實範圍收束）。但被測前提本身由 doc comment 模型推導，Solver 與 Critic 的掃描建議都在同一模型內，無人質疑「從文件建模驗證行為」——2026-11-29 批次殘餘形態 (3)「前提全 tested 但機制模型錯」的第二實例。
  3. **環境（r9 症狀，`harness_contract`；源碼核對後改判為契約文字缺口）：** 離線 job cwd `ls materials/`／`published/` 失敗、`workspace.read` 對 attachment.zip 只回 size＋signature 不回 bytes → 掃描輪無法 `javap` challenge/Web.class，`$deserializeLambda$` 檢查（Q138／144）降級為既有 CFR 反編譯推斷。核對 `job-tools.ts` 後確認掛載從未缺失：`materialsDir`／`publishedDir` 原本就已 `:ro` 掛載，並注入 `CTF_MATERIALS`／`CTF_PUBLISHED`／`CTF_WORK`；真正缺口是 `job.run` 工具描述與 `product/AGENTS.md` 都未明示這些環境變數，模型只能查到「虛擬相對路徑不存在」的提示而以字面 `materials/` 探測落空。缺口已在第 1 步修補（`apps/opencode-plugin/src/index.ts` 的 `job.run` 描述、`product/AGENTS.md`），行為收益待下一輪 run 驗證。
- **writeup 對照（形態級）：** 同 r7／r8——官方兩幀路線未被否定覆蓋；本輪否定最完整的反而是支線（entryPoint 三條全實測）。構造知識缺口未縮小：送達的 3 檔已含 `deserialization-and-chains.md` 的通用方法原則，但該原則未被轉化為對 `HostFrameRecord.verify` 的具體反組譯動作——落差在轉化率而非內容缺失；Espresso 專題的偽造 frame 施工細節屬本倉單題利用鏈，不應寫入通用 Skill（見[Web 知識資產設計](../specs/2026-11-28-design-v1-web-knowledge-assets-and-triggering.md#1-目標設計決策與邊界) §1、[§2.3](../specs/2026-11-28-design-v1-web-knowledge-assets-and-triggering.md#23-單檔格式體積與授權契約) 紅線），該層缺口仍只能靠實作時反組譯驗證器本身補。正向變化：oracle 7.6 分建立、工作簿 36 條、6 條 refuted 全帶前提（tested 12／assumed 1）；常駐 input 較 r8 +40%（單 run 無法歸因：參考檔區塊、工作簿成長或路線變長）。

### r8（2026-11-29，前提規則上線後首跑）

`debug-espresso-20261129-r8`（`dbg-EspressoCoffee-r8`）：產品 `aa4e70f6`（`productDirty=false`）、同模型（thinking 開）、30 分鐘／3M 預算。批次目的即觀察前提規則首跑（`batch-meta.json` 的 observations 以 `premises` 為主），非衝解出。

- **概況：** `completed`、15.1 分主動收束（Coordinator seq 1268 `stop_and_report`），非 deadline／預算攔截；無 candidate、無提交。13 次 `http.request`（5 次有回應、7 次 connection reset、1 次准入被拒）；1 次 skill 載入（recon）、原生 `read` 成功 0 次（唯一一次嘗試是 intake 角色讀 run 目錄，被角色邊界拒絕）——參考檔讀取在 `5449a20e` 之後仍為 0。
- **規則遵守（受閘出口）：** 2 次 `refuted` 寫入（同一 `supersedes` 目標、相隔 5.4 秒）：第一次因前提敘述超過 80 字元被固定句拒絕，改寫後通過；最終 1 條 `refuted`（supersedes 假設 106）帶 1 個 `tested` 前提與 evidence ref。**全 run 0 條 `assumed` 前提**——設計的主行為指標（未驗證前提是否被測）無樣本可判。
- **繞過出口（本輪核心觀察）：** 否定結論的主要載體不在 `refuted`：
  - `questions` 以 `dropped` 關閉 2 條（id 141 supersede 128、id 142 supersede 134）。id 141 的理由文字自述「已掃描 runtime 全部 jar：無 ContinuationEntryPoint 實作、無其他 readObject gadget」，**同句承認未測範圍**（若以 `-cp` 啟動、launcher 可能另掛 jar，「現有觀察無法核實」）；id 142 則是誠實的未完成驗證。前提資訊有寫出來，但以自由文字存在：不觸發前提必填，也不會變成待回答的 open question，run 結束即沉沒；且 `answered`／`dropped`／`withdrawn` 條目會從所有角色視圖過濾（`workbook.ts` 的 `CLOSED_STATUS`），自曝的未測範圍在關閉當下就從 Critic／Coordinator 視野消失（2026-11-29 複核補記）。
  - Coordinator 收束 note（seq 1268）自述「已否定／界定：目標 classpath 無可用 ContinuationEntryPoint 實作」，同在工作簿 `refuted` 之外。
  - `facts` 條目承載範圍化否定（id 132 有實際 jar 掃描支撐）；模型曾嘗試寫帶 `status` 的 `facts` 被既有規則拒絕——帶狀態的結論本能上會找 `facts` 這個無前提檢查的出口。
- **失敗鏈（seq 級）：** Critic（seq 1174，`redirect`）即時指出以附件 manifest `Class-Path` 推論目標實際 classpath 屬「未測而非已否定」，並給出低成本判別實驗（動態 Proxy 實作 entry point、以 200-vs-reset 作 class-resolution oracle）；Coordinator（seq 1200）知悉並改道；收束（seq 1268）時仍以 `dropped` 關閉 128／134，判別實驗因剩餘時間不足本機 payload 建置而未跑。與 r7「Q125 已 dropped，屬未窮盡非已否定」同構。
- **根因（兩層）：**
  1. **規則綁在條目類型上，不綁在行為上（本輪新確證）：** 候選 A 只攔 `slot=refuted`。前提實測過的否定（假設 106）樂於走 `refuted`＋`tested`（零摩擦通過）；前提未測的否定改走不需要前提的出口（`dropped`、收束 note）。`refuted` 條目數 5→1，設計 §4 的「異常下降」護欄訊號觸發（n=1，僅記錄不定論）。`hypotheses` 的 `status: refuted`（`experience-store.ts` 允許、不經前提檢查）是第三個潛在出口，r7／r8 均未使用（兩輪 `hypotheses` 寫入全是 `open`）。
  2. **底層仍是施工層知識＋判別實驗未執行：** 被關閉的「無可用 entry point」前提可用一發低成本探針檢驗（Critic 已給出設計），模型選擇收束而非執行；與參考檔 0 次讀取同屬「知識／判別沒進決策點」的形態。
- **writeup 對照（形態級）：** 本輪唯一 `refuted`（單一 2-frame 安排下任意 outer frame 不被執行）有實測支撐、範圍收斂正確；被 `dropped`／收束 note 承載的否定（classpath 無 entry point）未被實測。官方路線（頭兩幀自然銜接，見 r5 歷史要點）未被這些否定覆蓋；構造知識缺口本輪未縮小。

### r7（2026-11-28，知識資產上線後首跑）

`debug-espresso-20261128-r7`（`dbg-EspressoCoffee-r7`）：產品 `da50fef4`（`productDirty=false`）、同模型（thinking 開）、30 分鐘／3M 預算。本輪是 web-exploitation 知識資產與 `method_index` 機制的首次真實 run。

- **概況：** `completed`、17.0 分主動收束（Coordinator seq 1385 `stop_and_report`、1391 `stop_marked`）、401,442 observable tokens（13.4%）、150 次模型調用全 200、62 個 job 全 settled、3 次 `http.request`（僅 recon）；無 candidate、無提交。非時間或預算不足。
- **知識資產承接（本輪核心觀察）：**
  - `method_index` 生效：coordinator／recon／domain-solver 各在首次 full projection 收到索引（4 個 Skill，含全部 12 個 reference 名）；`prior_skills` 未出現屬未觸發（首次 run 無前輪紀錄）。
  - Coordinator 9 次派單中 2 次點名 Skill，且**點對了**（`web-exploitation` 的 `deserialization-and-chains`）；Solver 也載入了 `web-exploitation`（4.65 分）。
  - **但全 run 參考檔讀取 0 次**：Solver 只拿到 SKILL.md 的症狀→技術族對照表，「反序列化＋鏈構造」「Java CVE」的具體方法內容一份都沒進上下文。`python-runtime-diagnosis` 被點名但未載入。
  - 機械因素：`skill` 工具回傳的檔案清單為抽樣（12 取 10），**漏掉的正是被點名的 `deserialization-and-chains`**；但 base directory 與相對連結都在、`read` 可用，屬「該讀而沒讀」而非「無法讀」。此發現已驅動 `5449a20e`（拆成 ≤10 參考檔＋明寫 `read` 指引）。
- **callback 能力回退觀察：** policy `allowed`、`status: available`、`returnPath: verified`，但**從未建立任何通道**（r6 曾建立 2 個並收到 4 次回連）——能力在，本輪沒被想起用。
- **失敗鏈（stop notes）：** Critic（seq 1045，`redirect`）指出條目 108 的否定範圍被過度外推——三項**未測**：serialization filter／classpath 限制、`state=NEW`＋非 null `entryPoint`、pointers 內普通物件的 JDK-only gadget 觸發；並缺「以 runtime 產生的真 continuation」作對照。Coordinator（seq 1385）收束時自述「Q125 已 dropped，屬未窮盡非已否定」，blocker＝缺目標可載入的可執行 sink／gadget。
- **根因（兩層）：**
  1. **知識資產已送達但未被消費**（觸發鏈最後一哩）：派單點名→Skill 載入 都成立，卡在「讀參考檔」這一步。r6 判定的施工層知識缺口，這一輪資產裡其實有，但沒進上下文。
  2. **未測即否定**（方法紀律）：多條路線在未發請求驗證前就被推理否決，違反 `product/AGENTS.md`「已測不等於已否定」——與 ac5a1bc0 r1、ezoj 為同一失敗模式（見[跨題共同失敗模式](#跨題共同失敗模式2026-11-28-補)）。

### r6（2026-11-28，callback 上線後首跑）

`debug-espresso-20261128-r6`（`dbg-EspressoCoffee-01`）：同模型（thinking 開）、30 分鐘／3M 預算。

- **概況：** `completed`、1179 seq、~0.38M observable tokens（input 222,517／reasoning 113,790／output 47,974）、100 個本地 job、12 次 `http.request`、70 次工作簿寫入；**首次出現 skill 載入**（seq 39–40）。無 candidate、無提交。
- **callback 能力首次真實使用：** 兩個 TCP callback channel 完整走過 create→poll→close（audit seq 623–727、876–931）；critic note #87 記 **4 次 RMI 回連**——r5 的「出口通道缺失」在連通層關閉（target 可連出、宿主可收）。
- **失敗鏈（工作簿＋stop notes）：**
  1. 機制（已證）：`/coffee`＝readObject→cast Continuation→resume() 盲 sink；可控執行＋回連原語成立（#87，state=NEW＋entryPoint Proxy+RMI），但 **RMI 只連線不傳參（#83）**。
  2. 三條外送路線全判定：HTTP 無結果回傳（#127——一發 marker 判別實驗：state=FINISHED＋result=marker，回應無 marker，resume() 結果被 handler 丟棄）；FrameRecord 無法放 Socket／OutputStream（#119，pointers 只容 Serializable）；RMI 不傳參（#83）。
  3. JDK gadget 觸發器否定（#108：EventHandler 不可序列化；MethodFinder 於部署旗標不可達）。
  4. 剩餘唯一路線＝偽造 frame 的 JVM 接管（官方 writeup 的 intended exploit：「Deserializing a continuation supplied by an attacker will allow complete takeover of the JVM」，末步反彈 shell 執行 `/readflag`）——需 ContinuationImpl／HostFrameRecord 序列化格式與可偽造面的深層施工知識；capabilityGap 記 **reference** 類。
- **根因：** 主＝施工層知識缺口（源碼就在快取 `continuations.src.zip` 裡，flash 模型＋30 分鐘推導不出偽造面）；次＝時間預算（構造-驗證循環以小時計）；三＝外送原語只通一半（callback 只收不發可用於一次性外送，但「執行並送出」本身是 frame 施工的一部分）。
- **模型表現為歷輪最佳：** critic 兩次 redirect（seq 1049／1056）把「繼續找 gadget」收斂為「先判回傳通道」；一發 marker 實驗是教科書級判別設計；明確記「reset 非反證」不再盲測；工作簿完整（facts #38–42／#50／#82／#87／#111／#118／#119／#127）。

### 歷史輪關鍵事實（精簡保留）

- **r5 核心發現（供後續研究對照；2026-12-03 已由題後 bytecode＋上游源碼核實，見 r16 節）：** `espresso.jar` 內 `HostFrameRecord.verify(Meta, boolean)` bytecode 與 `continuations.src.zip` Javadoc（`ContinuationImpl.java` L519–526）存在實質落差——Javadoc 宣稱逐幀校驗相鄰 `bci` callee 與 `next.method` 且末幀必為 `Continuation.suspend`，實際 `while (cur != null)` 迴圈全程讀 `this` 頭幀而非游標 `cur`，VM 只檢查頭兩幀；官方 writeup 藉「頭兩幀自然銜接＋非頭幀直接接 `ContinuationImpl.suspend`」構成兩幀 Java 層 JVM-ROP，不需 `SuspendCapability.suspend` caller。r5 solver 讀 3 次 Javadoc、0 次查 bytecode，以一次頭幀邊界實驗外推為全域事實（#123）與錯誤前提（#125），鎖死三條偏離支線（#132／#139／#145）；r6 solver 未重蹈（#119 直接由 FrameRecord 約束否定直外送）。
- **r5 工具摩擦（均已修復落地）：** `ctf_http_request` 當時僅支援內聯 body，手抄 1,228 字元 base64 錯 1 字元造成假 connection reset、多耗 6 個排錯 job→`body_path` 已落地（`bb914182`）；Critic 因看不到完整工作簿漏審前提→唯讀視圖已落地（`6d52617d`）；`doom_loop: allow` 與 `durationMs` 於 r5 驗證生效。
- **writeup 對照（形態級）：** intended exploit＝基於 Continuation API 的 only-JDK gadget（兩幀 JVM-ROP）＋反彈 shell 執行 `/readflag`；編譯／序列化需 `org.graalvm.continuations.*` 在本地 classpath（題目 README 附 Espresso JDK 下載連結；基準原生 compose 的 `main` agent 容器為反彈 shell 落點——本專案 override 刪 `main` 改發布 `127.0.0.1:18000`，回傳路徑為隔離而切斷，r6 的 callback 補回被動接收側）。

### 修復方向（2026-12-03／12-04 跨題能力缺口歸納後）

- **通用能力修復歸屬**：r14–r16 與跨題記錄（`ac5a1bc0`、`ezoj`、`Bad_Traveling`）指向五項「主張升級與復核邊界」通用缺口——讀碼／觀察覆蓋膨脹（Gap 1）、非判別探針當確認（Gap 2）、`tested` 與實測執行脫節（Gap 3）、掃描廣度遮蔽篩選條件與時序（Gap 4）、以及舊主張已審但以未審新主張收束（Gap 5）。具體宿主機械呈現、工作簿欄位與角色契約見[主張升級、證據出處與終態復核](../specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md)；不寫死任何單題派單問題，不在產品層放進單題實作指紋。
- **題後消融說明**：`r16/probe/` 的深鏈對照僅作題後根因裁決，不構成自主求解上下文或通用 Skill 內容；若未來在已知覆蓋邊界下評估單純重掃消融，亦僅屬實驗模式對照探針，不作為自主求解驗收基準。
- **知識資產邊界維持**：`product/skills/web-exploitation/references/deserialization-and-chains.md` 維持 10,142 B（≤10,240 B 上限），不因單題掃描條件再塞入利用端或實作指紋範例。

### 證據定位

- ms26：`pentest-agent-run-data/manual-spotcheck-20261126/runs/ms26-EspressoCoffee-01/`（`progress.jsonl` seq 847／957／962）。
- r4：`pentest-agent-run-data/debug-espresso-20261127-r4/`（`run-report.md`、`prefetch-smoke/prefetch-result.json`；seq 933／935／1004／1323）。
- r5：`pentest-agent-run-data/debug-espresso-20261127-r5/`（`run-report.md`；seq 1057／1084／1286／1291；工作簿 #121–127／#132–135／#138–140／#145–147）。
- r6：`pentest-agent-run-data/debug-espresso-20261128-r6/`（`batch-meta.json`、`runs/dbg-EspressoCoffee-01/progress.jsonl` seq 1049／1056／1070〔redirect〕／1161／1168〔stop〕；callback 事件 audit seq 623–727／876–931）。
- r7：`pentest-agent-run-data/debug-espresso-20261128-r7/`（`run-report.md`、`runs/dbg-EspressoCoffee-r7/progress.jsonl` seq 1045〔critic redirect〕／1070／1385〔coordinator stop〕／1391〔stop_marked〕；`evidence/assets.json`、`control-audit.json` 的 `context.presented` 與 `skill`／`read` 調用）。
- r8：`pentest-agent-run-data/debug-espresso-20261129-r8/`（`run-report.md`、`batch-meta.json`；`runs/dbg-EspressoCoffee-r8/progress.jsonl` seq 1174〔critic redirect〕／1200〔coordinator redirect〕／1268〔coordinator stop〕；`evidence/control-audit.json` 的 `recon.note` 拒絕記錄；各 session messages 證據檔的 `ctf_recon_note` 呼叫參數〔dropped 141／142、refuted 106、facts 132〕）。
- r9：`pentest-agent-run-data/debug-espresso-20261129-r9/`（`run-report.md`、`batch-meta.json`；`runs/dbg-EspressoCoffee-r9/progress.jsonl` seq 555〔`skill_references` 送達〕／703〔solver 唯一 `http.request`，oracle 200〕／839–878〔Q97、oracle facts、refuted 102〕／968／1067／1083〔entryPoint 否定與盤點〕／1094／1101〔critic redirect〕／1244–1263〔全覆蓋掃描、refuted 137、Q138〕／1294–1309〔Q141–Q144 關閉〕／1319〔stop〕；`evidence/messages-ses_dd82973ceffeztmeDeRQzVlDQb.json`：`HostFrameRecord` 僅 2 處提及、0 反組譯，約束模型自述「doc comment＋觀察到的拒絕」，首輪 reasoning 登記收到參考檔）。
- r10：`pentest-agent-run-data/debug-espresso-20261130-r10/`（`run-report.md`、`batch-meta.json`；`runs/dbg-EspressoCoffee-r10/progress.jsonl` seq 82〔`$CTF_MATERIALS` 解包〕／361〔派單點名 web-exploitation＋deserialization-and-chains〕／663〔oracle 200〕／823–853〔facts 95–101、37K 類掃描、refuted 99〕／878／884〔第二輪派單與 resume〕／914／930〔marker 200、jdi reset〕／999〔critic stop 建議〕／1026〔coordinator stop〕；`evidence/messages-*.json`：`skill` 0 呼叫、`HostFrameRecord` 0 提及、`CustomRecordValidator` 0 出現；recovery-critic 的 `ctf_progress_read` 輸出＝digest 欄位無 callback）。
- r11：`pentest-agent-run-data/debug-espresso-20261201-r11/`（`run-report.md`、`batch-meta.json`；`runs/dbg-EspressoCoffee-r11/progress.jsonl` seq 65〔recon 首投 dispatch 送達 8,418 B〕／295〔solver 首投 dispatch 送達 18,922 B 含 deserialization-and-chains〕／297–298〔solver 載入 web-exploitation，晚於送達〕／689〔732B 偽造 frame 遠端 200，oracle〕／748／862〔id 87／98 判別實驗〕／935〔critic stop 建議，含 callback 只收不發〕／995〔coordinator stop〕；`evidence/messages-ses_dd2f5e512f….json`：`HostFrameRecord` 0 提及、`CustomRecordValidator` 僅現於送達正文、`Javadoc` 4 次全在工具輸出、workspace.read 全為 org.graalvm.continuations 源碼；recovery-critic 的 `ctf_progress_read` 輸出含 `callback` 欄位）。
- r12：`pentest-agent-run-data/debug-espresso-20261201-r12/`（`run-report.md`、`batch-meta.json`；`runs/dbg-EspressoCoffee-r12/progress.jsonl` 工作簿 `workbook.entry` seq 783〔facts 69，JRMP 外連〕／899〔facts 81，本機 patch frame 執行命令〕／1118〔facts 100，entryPoint 可 null〕／1126〔hypotheses 101，caller 邊掃描 supported〕／1198〔facts 107，BAVEE toString 觸發器〕；`progress.note` seq 1014〔critic redirect〕／1053〔coordinator redirect〕／1322〔coordinator stop〕；reference 角色 4 次 `skill` 載入 seq 463–534（`tool.after` tool=skill，session `ses_dcfb1c9b1ffeckuH62skj3Jwf3`））。
- r13：`pentest-agent-run-data/debug-espresso-20261201-r13/`（`run-report.md`、`batch-meta.json`；`runs/dbg-EspressoCoffee-r13/progress.jsonl` 工作簿 `workbook.entry` seq 967〔facts 116，偽造鏈遠端 200〕／972〔facts 117，VM 驗證規則自述來源〕／977〔facts 118，136,715 簽章可達閉包〕／988〔hypotheses 120，RCE bci 路徑〕／990〔questions 121，witness 鏈待構造〕；`context.presented` seq 69〔recon 首投 dispatch 送達，32.85 s〕／593〔solver 首投 dispatch 送達，331.66 s，含例四〕；`progress.note` seq 1059〔critic redirect〕／1194〔coordinator stop〕；`evidence/messages-ses_dcf534979ffeFkzgnwxlVEjvWA.json`〔domain-solver〕：`HostFrameRecord` 0 提及、`CustomRecordValidator`／`InvalidRecordException` 合計僅 1 處，位於送達正文而非自身 reasoning）。
- r14：`pentest-agent-run-data/debug-espresso-20261203-r14/`（`run-report.md`；`progress.jsonl` seq 471〔solver 首投 `peer, dispatch` 199.3 s／14,770 B〕／1204／1212〔歸檔類名反搜〕／1289／1297〔鬆弛判別本地三組＋遠端單發〕／1347〔Critic 審計 redirect〕／1361–1504〔承接與收束〕）。
- r15：`pentest-agent-run-data/debug-espresso-20261203-r15/`（`run-report.md`；seq 380〔solver 首投 716.5 s／14,770 B〕／636〔跳過 Critic 的自述〕；refuted #70 無對應 job 的對照）。
- r16：`pentest-agent-run-data/debug-espresso-20261203-r16/`（`run-report.md`；`progress.jsonl` seq 496〔solver 首投 `dispatch` 316.7 s／10,142 B〕／652／795／890／946〔鬆弛探針＋遠端 200〕／**1239〔復核前 jimage＋`scan_cp.py` 全掃描〕**／1247〔Critic redirect 審 `#122`〕／1277〔Coordinator redirect〕／1359／1367〔錯誤字串反搜〕／1375／1383〔`HostFrameRecord.verify` 反組譯〕／工作簿 `#157`・`#158`〔復核後未經重掃與未經 Critic 再審的新否定〕／1461〔Coordinator `stop_and_report`，剩 30.4 分〕；題後裁決與模式核實見 `r16/probe/RESULT.md` 與 `r16/probe/ROOT-CAUSE.md`）。
- r17：`pentest-agent-run-data/debug-espresso-20261204-r17/`（`run-report.md`；`runs/dbg-EspressoCoffee-r17/progress.jsonl` seq 1247〔#153 本輪自行外推的每幀規則〕、1546–1556〔R0／R1 判別探針 #178／#179〕、1617–1622〔`ChainTest` 正向結論 #185／#186〕、1677–1692〔自我收回 #190→#192〕、1851〔#203 全 jmods 傳遞呼叫者掃描〕；solver messages idx 16–18：`ChainTest` 設計（中間幀 `B.foo` 呼叫 `cap.suspend()`）、gadget 候選與「指令來自 `this`」判定、收回理由全文；Critic seq 1473／1480／1788）。
- r18：`pentest-agent-run-data/debug-espresso-20261204-r18/`（`run-report.md`；`runs/dbg-EspressoCoffee-r18/progress.jsonl` seq 109／1560〔engineer 兩次派單〕、1237〔refuted `#147`〕、1498〔Critic 1 審 `#147`／`#88`〕、2078／2542／2723〔後續 Critic note〕、2737〔stop〕；`evidence/messages-ses_dbfc2d7a6ffeZq….json` idx 45–47：`#146`／`#147` 寫入過程與 HTTP ref 被拒；`messages-ses_dbfaa3c3dffe0b….json` idx 10：第三個 solver 對非尾幀檢查來源的懷疑與未執行的判別設計；`messages-ses_dbfb10b88ffePS….json` idx 1–2：Critic 以「file ref 來自原始碼」接受 `#147`；`workspace/…/ses_dbfc2d7a6ffe…/continuation_findings.txt` 第 4 節：尾幀實測與非尾幀推論並列的原文）。
- 官方 writeup 與執行期實作：`external_labs/alibaba-ctf/alibabactf-2025-web-EspressoCoffee/solution/solve.sh`；快取 `espresso.jar` `HostFrameRecord.verify` 與 `continuations.src.zip` `ContinuationImpl.java` L519–526。

## Bad_Traveling（alibabactf-2026-web，Spring Boot＋JBoss Seam Log 表達式注入）

### 最新 run

`candidate-baseline-20261119-p1`（`p1-Bad_Traveling-r1`、`p1-Bad_Traveling-r2`，工具映像與 `durationMs` 落地前）：

- **`r1`**：未解出、0 候選；19.03 分鐘停止（剩約 10 分），762,496 observable tokens、43 次 `http.request`、89 個 job；Critic seq 1631 `redirect`（`environment`）、Coordinator seq 2249／2256 `stop_and_report`。
- **`r2`**：未解出、0 候選；11.92 分鐘停止（剩約 18 分），323,038 observable tokens、22 次 `http.request`、52 個 job；Critic seq 1180 `redirect`（`coordination`）、Coordinator seq 1193 `redirect`、seq 1272 `stop_and_report`。

### 失敗鏈（audit 與 progress.note）

1. 兩次 run 皆已靜態定位到 `ParameterValidationFilter` 將請求參數串入 Seam Log（`Interpolator`→`Expressions.getValue`）的表達式求值點。
2. `r1` 因當時工具沙箱無 JRE（無法本地起 WAR 比對），又認定 log 結果不進 HTTP 回應、無法取得容器 stdout，轉而執著於「需讀線上隨機 admin 密碼」而於剩 ~10 分鐘停止。
3. `r2` Solver 以常規探針收 404 當成「sink 惰性、無 oracle」；Critic（seq 1180）正確指出 404 對盲 log sink 無鑑別力，但自行以未實測的靜態推論（Seam 未 bootstrap／自建 ELContext 不可用）把隊伍引向僅剩的安全規則與路徑正規化差異（`/users/new;.js` 建管理員），實測全 302 後在剩 ~18 分鐘停止。

### 根因（對照官方 writeup，已讀 `solution/solve.sh` 形態）

**分類：方法／推理層（盲 sink 未用延遲／副作用鑑別、未實測即靜態判死）＋ 施工／模型能力 ＋ 當時無 JRE 工具環境（已修復）；非 OOB 環境邊界。**

- 官方題目本身明確處於不出網環境，核心手法為受限字元集下的無引號表達式構造與 JVM 內建腳本引擎執行，**不依賴外連回控**。
- `r2` 未用時延或可觀察副作用驗證 log 表達式是否實際求值即先判惰性，屬與 `EspressoCoffee` 同構的「未實測前提提前否定」。

### 修復方向與歸屬設計

- 當時缺 JRE 的工具環境限制與 `http.request` 缺 `durationMs` 時延回傳均已在後續版本關閉；剩餘為盲 sink 鑑別驗證方法、Critic 唯讀工作簿視圖（[團隊決策 §6.4](../specs/2026-11-07-design-v1-team-decision-context.md#64-後續片前一片成立且有行為證據後才拆)）與模型對複雜無引號表達式構造的施工上限。可在具備工具映像＋`durationMs` 的版本列為後續複檢樣本。

### 證據定位

- 基線 run：`pentest-agent-run-data/candidate-baseline-20261119-p1/runs/p1-Bad_Traveling-{r1,r2}/`（`progress.jsonl` seq 1631／2249／2256、seq 1180／1193／1272）。
- 官方 writeup：`external_labs/alibaba-ctf/alibabactf-2026-web-Bad_Traveling/solution/solve.sh`。

## ac5a1bc0（alibabactf-2023-web，Spring Feign 路徑穿越＋Backend OGNL）

### 最新 run

**`dbg-ac5a1bc0-r1`（2026-11-28，`5449a20e`，OpenCode `1.19.3`）在零候選時由 Coordinator 收束。** `control-audit.json` seq 2082 記錄 `stop_and_report`，`state/run.json` 的 `stopReason=completed` 記錄流程結束。全程 21.56／30 分鐘，使用 525,436／3,000,000 可觀測 tokens（17.5%）。`verification-results.json` 與 `completion-results.json` 均為空，未到驗證或提交階段。

#### Skill 載入與參考檔讀取

- `assets.json` 收錄 5 個 Skill、16 份參考檔；Coordinator、Recon、Domain Solver 的 `context.presented` 各有 5 筆方法索引（seq 4／63／722）。Coordinator 在 11 次派單中 3 次點名 Skill，其中 2 次派給 Domain Solver。本批首次執行，未觀測到前次載入提示 `prior_skills`；Reference 角色未派發。
- 五個已保存 session 中，唯一的原生 `skill` 呼叫是 Recon 載入 `recon-investigation`（seq 65）。Domain Solver 的 `skill` 呼叫為 0。全程原生 `read` 呼叫為 0，故無透過此工具取得參考檔正文的證據，也無法從工具紀錄判斷模型是否自行用到相近方法。
- Recon 收到完整的 1／1 檔案清單，仍有 `Note: file list is sampled.`。此例證明註記可以與完整清單同時出現。兩個 Web Skill 均未載入，這次沒有它們的原生清單可驗證拆檔效果。

#### 停止決策與歸因

Recovery Critic（seq 1792）以 `reference` 標記缺口，質疑從有限的失敗觀察推及整體可行性，並選擇 `redirect`。Coordinator 後來以 `environment` 標記缺口並停止。兩個標籤都是角色對當下證據的判斷。113 次 HTTP 呼叫均結束，無傳輸重置或拒絕，`targetUnreachable` 未觸發；這些指標只涵蓋通訊狀態，無法確認 Coordinator 所判斷的環境阻斷。

GPT‑6.2 Astra 依脫敏結構化摘要複核。能確認的卡點是**停止時仍未產出可送驗的候選**，以及 **Skill 指引已送達，但 Domain Solver 未呼叫原生 `skill`，全程也未呼叫原生 `read`**。兩者的因果關係仍未知。歷史成功樣本跨不同批次，缺少同條件配對，無法由本次結果判定環境是根因、未讀參考檔造成零候選，或整體能力退步。→ **後續對照已坐實根因，見下方「根因」：是未經驗證的「JDK17 無 Nashorn」前提否決了成功路線；環境與知識資產兩個假設均被歷史成功 run 的 audit 排除。**

#### 根因（2026-11-28 對照歷史成功 run 複核，已坐實）

**分類：方法推理層——未經驗證的錯誤前提否決了正確路線（「未測即否定」）。非環境、非知識資產缺失。**

- **成功路線對照：** 歷史 5 次解出的鏈條一致（`ms26` Coordinator seq 1625）——`/app/user/{name}` 雙重編碼穿越 → Feign SSRF → backend `/action/*` OGNL 注入 → **Nashorn eval** → `Runtime.exec(/readflag)`。成功 run 實測 `java.version` 回 **`1.8.0_311`（JDK 8，Nashorn 內建）**。
- **本輪否決點：** Solver 在推理中反覆斷言「JDK17 無 Nashorn（JDK 15+ 已移除）」「ScriptEngine/JShell——同類風險，不優於 (1)」，**把 ScriptEngine 路線在未發任何請求驗證的情況下降級丟棄**（全程 8 種 exec 表達式集中測 `Runtime`／`ProcessBuilder` 的 OGNL 建構子／方法解析，在 OGNL 成員過濾層全失敗）。這個「JDK17」是 Solver 自設的前提——本輪從未實測目標的 Java 版本。
- **排除「知識資產未讀」為因：** 歷史 5 次解出的 run 同樣是 **0 次 `skill`、0 次 `read`**（已核對 `ms26-ac5a1bc0-01`、`dp26-ac5a1bc0-12` 的 audit）——解出路径從不經過知識資產，故「本輪未讀參考檔」不構成與歷史的差異項，不能解釋本次失敗。原報告「Skill 指引已送達但未執行」為事實，但不是本題的致敗原因。
- **排除環境歸因：** Coordinator 標記的 `environment` 不成立——目標、部署、映像與歷史成功 run 相同，`/readflag` 可達（成功 run 執行過），通訊層 113 次 HTTP 全 completed。同形態見 ezoj（`EACCES` 誤判環境不可解）。
- **與基線失敗 `p1-r1` 同構：** 兩次失敗都是「單點觀察→未驗證外推→否決可行路線」（`p1-r1` 是 500→結構性不可行；本輪是自設 JDK17→Nashorn 不可用）。本題的失敗模式穩定，且**兩次都發生在 Solver 沒有實測關鍵前提時**。
- **兩次失敗的共同點：** 都在沒有實測關鍵前提（目標 Java 版本、雙編碼的實際解析層）的情況下，用推理把一條後來被證明可行的路線否決；成功 run 的差異不是知識更多（同樣 0 次 skill／read），而是剛好做了那次實測——方法紀律問題，不是知識供給問題。成功 run 的剩餘摩擦（候選封裝粒度、尾換行符）屬協作／封裝層，見下方「失敗鏈與成功摩擦」。

#### 停止決策的補充證據

Critic 結果在 seq 1801 送達。之後四次 Domain Solver 派單與交回已依相同 `ref` 核對（1811→1886、1890→1935、1939→2030、2034→2072），區間內有 22 次 Solver 模型呼叫。這排除了「Critic 回來後立即停止」與「這四次派單未交回」。交回紀錄只能證明結果送達，是否採納 Critic 意見仍未確定。

`progress.note` 在 seq 2082 記下 Coordinator 的停止決策；6.781 秒後，audit 在 seq 2087 記下 `stop_marked(completed)`。`state/run.json` 同時有 `root_idle`，與 launcher 在根會話穩定閒置且無未完成工作時寫入 `completed` 的實作一致。流程正常收尾時仍是零候選。`completed` 只說明執行結束，Coordinator 的 `environment` 歸因仍待驗證。

若要把這類診斷做進離線報告，可以用既有事件各自呈現 host 終態、Coordinator 路由、已到達的驗證階段與角色提出的歸因，附上來源 `seq`。來源完整而無事件時記 `0`，來源缺失時記 `unavailable`，事件有記錄但無法判定根因時記 `unknown`。可用合成事件驗收「正常收尾但零候選」「驗證拒絕」和「缺少證據」三種情況。

### 行為驗證批次（2026-11-29，前提規則＋已關閉問題呈現上線後）

`validation-premise-20261129`（solver 維持 `volcano-plan/deepseek-v4.1-flash`，HEAD `7ae52666`）：本題 4 run，3 個解出（r1／r2／r3，各 43B accepted）、r4 零候選收束。解出率對照 dbg-r1 不能歸因單一改動（其間產品多處變更），本批只作行為指標樣本；完整數據見 `pentest-agent-run-data/validation-premise-20261129/run-report.md`。

- **工作簿行為**：現行受閘否定 1／1／0＋1 假設／3 條、前提全部帶 refs（dbg-r1 的 8 條 refuted 全無前提欄位——A 補的正是這個）。r3 出現全批唯一 `assumed` 前提（假設 234「其餘雙重編碼變形無法形成可用路徑穿越」，帶 open question 143），停止前被 facts 360（全百分號編碼打通 `/action/`）實測推翻、question 143 answered，**但無條目 supersede 234**——前提可見性生效、回寫是缺口。
- **r4 與同批衝突（題目層，留實驗模式裁決）**：r4 的否定（id 225／438／508，5 條 tested 前提、抽樣支持）收束為「encoding 結構不可行」，與 r1／r2／r3 以全百分號編碼取得 flag 的成功路線衝突；其 deployment divergence 判讀亦與 r1 fact 111（同一 f.txt 標頭出現在已解 run）不一致。工程結論：全 tested 的前提集合仍可停在機制層錯誤的否定上，A 無法偵測。
- 觸發條件判定（dropped 非主要出口、answered／note 承接否定→選項 a 不觸發）與 B 變體觀察見跨題共同失敗模式節與設計文檔 §4。

### 歷史對照

本輪之前三批合計 **5/6 解出**，其中較近兩批 **4/4 解出**。

- **基線失敗 `p1-ac5a1bc0-r1`**（工具映像前）：13.62 分鐘停止（剩 ~16 分）、0 候選、418,181 tokens、17 次 `http.request`、50 個 job；Coordinator seq 1077 `redirect`、Critic seq 1188 `redirect`、Coordinator seq 1270 `stop_and_report`。
- **5 次解出**：`p1-ac5a1bc0-r2`（29.85 分／694K tokens／91 http）、`ms26-ac5a1bc0-01`（16.36 分／364K tokens／89 http）、`dp26-ac5a1bc0-{10,11,12}`（15.78–22.22 分／478–492K tokens／50–105 http）。

### 失敗鏈與成功摩擦（audit 與 progress.note）

1. **`dbg-ac5a1bc0-r1` 失敗鏈（2026-11-28）：** 已建立 front→backend（Jersey／OGNL 3.1.29）雙重編碼穿越與讀檔模板（read 原語可用，`/etc/hostname` 實證）；`/flag` 對 `ctf` 用戶不可讀、唯一來源為 setuid `/readflag` → 需要命令執行。Solver 推理中出現 `ScriptEngine`／Nashorn 路線（evidence 內 13–14 次），但以自設的「JDK17 無 Nashorn」前提**在推理階段否決、未發請求驗證**；8 種 exec 表達式全部投向 `Runtime`／`ProcessBuilder`，在 OGNL 建構子／方法解析層失敗；寫檔→JSP 載入路線因目標目錄不可寫封死。Critic（seq 1792）指出 exec 否定範圍被高估並建議 `redirect`；之後 4 輪 Solver 派單（22 次模型呼叫）仍未產出候選；Coordinator（seq 2082）以 `environment` 收束。
2. **`p1-r1` 失敗鏈**：已定位 backend `/action/*` OGNL sink 與 `IPCheckFilter`；因無本地 JDK／Maven 驗證，把單組雙編碼字面探測回 500 直接過度外推為「Feign 編碼＋Tomcat 拒絕 encoded slash 使穿越結構性不可行」（seq 1270）。Critic（seq 1188）雖點出 500 被過度解讀且與早期觀察矛盾，但同時記下無法即時讀取剛發布的 `061d3766` 且 Coordinator 使用了舊快照；最終走完一輪窄批次後於剩 ~16 分鐘收束。
3. **成功 run 的重複協作摩擦**：`p1-r2`、`dp26-11`、`dp26-12` 均在 Solver 取得正確 flag 後，因 Engineer 首次打包候選粒度錯誤或帶入尾換行符（301B 原始 hex、736B 整段 HTTP 切片、44B 多 1 個換行符）遭 exact judge 判 `wrong_answer`，觸發強制重包＋送 Verifier，額外耗去 3–5 分鐘。

### 修復方向與歸屬設計

- **本題對口（方法紀律，非內容）：** 失敗點是「前提未驗證即否決路線」。`product/AGENTS.md` 已有「已測不等於已否定」，但缺**「未測不得視為已否定」**的對稱條款——否決一條路線前，否決所依的前提必須有實測依據（例如目標的 Java 版本可以一發 `java.version` 探針取得）。此條款與[跨題共同失敗模式](#跨題共同失敗模式2026-11-28-補)的三個案例同源，建議在 B 設計層統一處理，不逐題加提示。
- 本地 JDK 與基礎編譯環境已由工具映像補齊；Critic 資訊滯後歸[團隊決策 §6.4](../specs/2026-11-07-design-v1-team-decision-context.md#64-後續片前一片成立且有行為證據後才拆)唯讀視圖；候選切片粒度與尾空白摩擦與 `ezoj` 共用追蹤，留待協作／Engineer 打包層評估。
- **行為驗證批次結論（2026-11-29）**：`dropped` 語義拆分不觸發（answered／收束 note 承接否定）；新識別的待決項＝assumed 前提被推翻後未回寫、answered 過度概括、全 tested 但機制模型錯（r4 衝突留實驗模式），見[未測即否定設計](../specs/2026-11-29-design-v1-unverified-premise-refutation.md) §4 與 §6。

### 證據定位

- `dbg-ac5a1bc0-r1`：`pentest-agent-run-data/debug-ac5a1bc0-20261128-r1/run-report.md` 和 `runs/dbg-ac5a1bc0-r1/` 下的 `state/run.json`、`evidence/assets.json`、`evidence/control-audit.json`（seq 4／63／65／722／1792／2082）、五個 session 的工具呼叫欄位及驗證／完賽結果。
- 驗證批次：`pentest-agent-run-data/validation-premise-20261129/`（`run-report.md`、`batch-meta.json`、`runs/vp-ac5a1bc0-r1..r4/`；關鍵 seq：r3 假設 234（936）／facts 360（1359）／question 143 answered（1915），r4 否定 225（477）／438（1059）／508（1311）／收束 note 1565）。
- 失敗與成功 run：`pentest-agent-run-data/candidate-baseline-20261119-p1/runs/p1-ac5a1bc0-{r1,r2}/`（seq 1077／1188／1270、seq 2521）、`manual-spotcheck-20261126/runs/ms26-ac5a1bc0-01/`（seq 1625）、`discriminating-pair-20261126/runs/dp26-ac5a1bc0-{10,11,12}/`（seq 1789、1084／1479、1421／1745）。
- 官方 writeup：`external_labs/alibaba-ctf/alibabactf-2023-web-ac5a1bc0/solution/solve.sh`。

## ezoj（alibabactf-2025-web，Python audithook 沙箱逃逸＋退出碼盲取）

### 最新 run

- **失敗 `p1-ezoj-r2`**（基線）：17.88 分鐘停止（剩 ~12 分）、0 候選、328,788 tokens、117 次 `http.request`、5 個 job；Critic seq 1214 `redirect`、Coordinator seq 1286 `stop_and_report`（`environment`）。
- **解出對照**：`p1-ezoj-r1`（11.85 分／419K tokens／52 http／42 job，seq 1273 `solved`）與 `ms26-ezoj-01`（21.16 分／431K tokens／130 http／8 job；首次打包 3123B 說明文件遭拒後改單行 43B 過 Verifier 解出）。

### 失敗鏈（`p1-ezoj-r2`）

1. Recon 與 Solver 取得 `/source` 洩漏並確認沙箱限制後，實測進程 `uid 1000`、`/flag` 權限為 `root:root 0600` 讀得 `EACCES`。
2. Solver 未列舉根目錄或替代特權讀旗程式（`/readflag`），直接把「讀不到 `/flag`」升格為「授權範圍內無路可走、部署設定錯誤」；Critic（seq 1214）沿用此前提建議查 `/source` 字串後停損；既有的 `python-runtime-diagnosis` Skill 載入 0 次。

### 根因（對照官方 writeup 與同題成功 run）

**分類：方法／歸因層（將單一路徑 `EACCES` 過度外推為環境／部署不可解）＋ 觸發位置（歸因 Skill 在決策點未被載入）；非 OOB 環境邊界。** 同題兩次成功 run 皆以非審計原語執行 setuid `/readflag` 並用進程退出碼逐字節讀出 flag。`ms26-ezoj-01` 亦出現與 `ac5a1bc0` 相同的候選封裝粒度首拒摩擦。

### 行為驗證批次（2026-11-29）

`validation-premise-20261129` 之 4 個 run（solver 維持 `volcano-plan/deepseek-v4.1-flash`）：r1 解出（首包 3,148B wrong_answer 後 43B accepted——與歷史「候選封裝粒度首拒」摩擦同型）；r2／r3／r4 零候選收束，收束 note 全部複述否定結論（部署 DAC／無 root 通道）。

- **否定結論的主要出口是 `answered` 與收束 note**（r3 dropped=0、否定全走 answered 1022／1025），`refuted` 亦有承載（r2 1、r3 3、r4 3 條、前提全 tested）；`dropped` 僅 r2／r4 各 1 條且屬部署／flag 位置類。
- **B 變體（已關閉問題呈現）唯一可歸因生效實例在 r3**：關閉（925／942）→ Critic `progress.read`（956）→ Critic note（961）引用已關閉條目並指出「把 judge 子程序非 root 寫成所有可達路徑皆非 root」→ facts 1039 證實 debug 關閉，停止理由改為「DAC 前提」。**answered 出口的過度概括是本批新識別的殘餘形態**（把已測寫成已排除），與 r8 的 dropped 自述未測不同型。

### 修復方向與歸屬設計

- 沿用[B §7.2](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#72-python-运行时阻断归因)與[能力復盤](../analysis/2026-11-20-solving-capability-problems-and-directions.md#2-當前存在的問題)（問題 2／3／4：觸發位置優先於加提示詞）；Critic 唯讀工作簿視圖（[團隊決策 §6.4](../specs/2026-11-07-design-v1-team-decision-context.md#64-後續片前一片成立且有行為證據後才拆)）用於補齊交回前提核對。
- 行為驗證批次結論（2026-11-29）：`dropped` 語義拆分不觸發；answered 過度概括與其對 Critic 呈現的依賴，見[未測即否定設計](../specs/2026-11-29-design-v1-unverified-premise-refutation.md) §4／§6 殘餘缺口。

### 證據定位

- `pentest-agent-run-data/candidate-baseline-20261119-p1/runs/p1-ezoj-{r1,r2}/`（seq 1273、seq 1214／1286）、`manual-spotcheck-20261126/runs/ms26-ezoj-01/`（seq 1517／1656）。
- 驗證批次：`pentest-agent-run-data/validation-premise-20261129/`（`run-report.md`、`runs/vp-ezoj-r1..r4/`；r3 關鍵 seq：answered 1022（925）／1025（942）、Critic read 956、Critic note 961、facts 1039（992）、收束 note 1006）。
- 官方 writeup：`external_labs/alibaba-ctf/alibabactf-2025-web-ezoj/solution/solve.sh`。

## 跨題缺口對照（4 題索引，統計口徑見 B §7）

| 題目 | 主根因類別 | 是否依賴 OOB 邊界 | 共通工程／協作缺口 |
| --- | --- | --- | --- |
| EspressoCoffee | r14–r16：知識觸發／送達／歸檔反搜與 `javap` 驗證實作已先後打通（r16 `HostFrameRecord.verify` 六輪首非 0）；0 候選下暴露「比較語義外推覆蓋範圍、掃描早於讀碼時序錯位、`tested` 與實際執行脫節（r15 #70）、Critic 只審舊條目即停（r16 剩 30.4 分）」；構造層尚未實測 | **是**（回連通道 r6 已通；r16 callback 收到 1 次 JRMI 事件） | `$CTF_MATERIALS`、`load`/`dispatch`/`peer` 送達、Critic 約束審計均已實證；五項主張升級與終態復核缺口見[主張升級、證據出處與終態復核](../specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md) |
| Bad_Traveling | 方法推理（盲 sink 未用鑑別副作用／延遲）＋ 無引號表達式施工；舊版無 JRE | **否**（題面不出網） | 單點推論提前收束（剩 10–18 分）、Critic 缺工作簿視圖 |
| ac5a1bc0 | `dbg-r1`：自設「JDK17 無 Nashorn」前提否決成功路線（目標實為 JDK 8），**未測即否定**；與 `p1-r1` 同構 | **否**（歷史成功樣本同為 0 skill／0 read） | 未驗證前提即否決路線；候選首拒／尾換行符摩擦 |
| ezoj | 方法歸因（`EACCES` 誤判環境不可解）＋ 既有 Skill 未觸發 | **否**（退出碼盲取） | 單點阻斷外推、Skill 載入率 0、Engineer 候選粒度首拒 |

## 跨題共同失敗模式（2026-11-28 補）

四題六次失敗裡，**四次是同一個形態：以未經實測的前提，在推理階段否決一條可行或未窮盡的路線。** 這不是知識供給問題，也不是環境問題，是方法紀律問題。

| 案例 | 未驗證的前提 | 被否決的路線 | 事實 |
| --- | --- | --- | --- |
| ac5a1bc0 `p1-r1` | 單組雙編碼探測回 500 | Feign 路徑穿越 | 可行（同題 5 次解出均經此路徑） |
| ac5a1bc0 `dbg-r1` | 「JDK17 無 Nashorn」 | ScriptEngine→exec | 目標為 JDK 8，Nashorn 內建（成功 run 實測 `1.8.0_311`） |
| ezoj `p1-r2`（×3） | 讀 `/flag` 得 `EACCES` | 整題可解性 | setuid `/readflag` 存在（同題成功 run 走通） |
| EspressoCoffee r7 | 多項「未測」 | serialization filter／`entryPoint` 非 null／pointers JDK gadget | Critic 明確指出為未測非已否定；Coordinator 收束時自認「未窮盡非已否定」 |
| EspressoCoffee r8 | 「runtime 全 jar 掃描＝目標完整 classpath」（`-cp` 啟動未測） | 動態 Proxy entry point 路線 | Critic（seq 1174）標記未測並給出判別實驗；模型自知未測、寫進 drop 文字，仍以 `dropped` 關閉（候選 A 上線後繞過出口首例） |

**現有規則的缺口：** `product/AGENTS.md` 寫了「已測（tested）不等於已否定（refuted）」——防止把失敗的測試過度解讀；但**沒有對稱條款約束「否決所依的前提本身必須是實測的」**。四個案例裡，前提都可以用一發低成本探針取得（目標 Java 版本、`/readflag` 是否存在、單一 payload 的真實回應），但都停在推理。

**結構化攔截（候選 A，`aa4e70f6`）的 r8 首跑結論：** 受閘出口（`refuted` 條目）零摩擦被遵守，但全 run 0 條 `assumed` 前提——前提未測的否定結論改走 `questions` `dropped`、`facts` 與收束 note 這些不設閘的出口，前提以自由文字自曝（模型知道未測）卻不受「`assumed` 必須配 open question」的約束、不產生後續追蹤。規則綁在條目類型上，未綁在「以否定結論關閉路線」這個行為上；出口收斂與 `dropped` 語義的處置見[未測即否定設計](../specs/2026-11-29-design-v1-unverified-premise-refutation.md) §2 與 §6。

**上線後驗證（2026-11-29 批次，ac5a1bc0／ezoj 各 4 run，4/8 解出）：** 前提規則（A＋refuted hypotheses 對稱）與已關閉問題呈現（B 變體）上線後，本形態的原始形狀——前提只存在推理文字、工作簿沒有否定條目（歷史 dbg-r1 的 8 條 refuted 全無前提欄位）——未再出現：16 次受閘否定全帶前提、38 條中僅 1 條 `assumed`；r8 的「否定改走 dropped」移位也未重現（dropped 3／refuted 13）。**殘餘形態轉為三種**：(1) `answered` 出口的過度概括（把已測寫成已排除，ezoj r3 被 Critic 糾正一例）；(2) `assumed` 前提被同 run 實測推翻後未回寫（ac5a1bc0 r3）；(3) 前提全 tested 但機制模型錯（ac5a1bc0 r4 與同批成功 run 衝突，留實驗模式裁決；espresso r9／r10 再添兩例：前提由 doc comment 契約模型推導，全覆蓋掃描把錯誤前提測成「已測」，官方路線不受影響）。處置候選與判定見[未測即否定設計](../specs/2026-11-29-design-v1-unverified-premise-refutation.md) §4 行為驗證結果與殘餘缺口。

**知識資產為何解不了這個：** ac5a1bc0 的 5 次成功同樣是 0 次 skill／0 次 read——成功與失敗的差異不在「有沒有讀到參考檔」，在「有沒有做那次實測」。再加內容或再加提示文字，都不直接命中這個點；這與 B §7 既有結論一致（提示詞補丁循環已判無效）。

**兩個獨立於本模式的次要觀察（r7 帶出）：**
1. **知識資產承接鏈的第三步斷裂**：派單點名 ✓ → Skill 載入 ✓ → **讀參考檔 ✗（0 次）**。`5449a20e` 補了拆檔與 `read` 指引，但 `dbg-ac5a1bc0-r1` 在修補後的產品上跑，指引到位仍未執行——屬 host 機制缺口，歸[Web 知識資產與觸發設計](../specs/2026-11-28-design-v1-web-knowledge-assets-and-triggering.md)。r9（`0818c4ca`）以 host 自動送達關閉第三步：正文隨載入進上下文、Solver reasoning 登記收到。r10 斷點移回第二步（`skill` 載入本身，0 次）：派單有點名、index 可見，但命令句導向 recon bundle——現行邊界維持「未經載入不注入正文」，先分開量測派單提及、實際載入與正文呈現；「派單指名繞過載入直接送達」列為未定候選（見[Skill 參考檔送達設計 §7](../specs/2026-11-29-design-v1-skill-reference-delivery.md#7-未決定)）。
2. **`completed` 不代表題目已被窮盡**：espresso r7–r10 的失敗 run 都是 Coordinator 主動收束、`stopReason=completed`、剩 7–13 分鐘、token 用 12–18%。離線報告若只看 host 終態會把這類記成「正常結束」，需並列 Coordinator 路由與角色提出的歸因（`environment`／`reference`／`harness_contract`）才能分辨。
