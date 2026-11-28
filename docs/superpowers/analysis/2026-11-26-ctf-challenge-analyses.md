# 逐題題解分析（積累式，2026-11-26 起）

**狀態：現行（積累式）。** 每題一節，隨最新 run 新增或更新；不做跨題統計（統計與優先序結論走 [B §7](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#7-方向与优先序) 與[解題能力復盤](2026-11-20-solving-capability-problems-and-directions.md)）。內容邊界沿用倉庫規矩：只記計數、類別、seq、工程級描述與證據定位；不寫 payload、利用鏈、題解原文或可直接重放的內容。官方 writeup 只用於根因對照，其細節不進本檔。

**模板（後續題目照此追加一節）：** 題目與最新 run → 失敗鏈（seq 級證據）→ 根因分類（方法內容／觸發位置／環境邊界／模型能力／測量）→ writeup 對照 → 修復方向與歸屬設計 → 證據定位。

## EspressoCoffee（alibabactf-2025-web，Java 反序列化）

### run 演進（2026-11-26 → 11-28，環境缺口逐層關閉）

| run | 日期／產品狀態 | 結果 | 當輪卡點（根因層） |
| --- | --- | --- | --- |
| ms26 | 11-26／`69fb5aeb` | 未解，13.9 分停 | **環境（依賴供給）**：無 Espresso JDK／continuations 件，合法串流無法構造；方法判斷（機制、cast 前副作用、本地否定測試）全對 |
| r4 | 11-27／方案 B 預取上線 | 未解，21.7 分停 | 供給鏈通（317 MB JDK 下載＋串流解包＋`--network none` 實測 `java -version`）；本地編譯 921 B 合法流獲 `/coffee` 200。暴露兩項 harness 缺口（`doom_loop` 誤拒、`http.request` 缺 `durationMs`），均已修補 |
| r5 | 11-27／修補後 | 未解，19.1 分停 | **方法推理＋模型上限**：Javadoc 與 bytecode 落差未發現（見歷史要點）、`body_base64` 手抄錯 1 字元多耗 6 個排錯 job；後置出口通道缺失 |
| **r6** | 11-28／`d7987925`（tier-1 callback 上線） | 未解，剩 11 分收束 | **施工知識（reference）**：回連通道成立（4 次 RMI 回連），但偽造 frame 的 JVM 接管構造不出 |

### 最新 run（r6，2026-11-28）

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

- **r5 核心發現（供後續研究對照）：** `espresso.jar` 內 `HostFrameRecord.verify(Meta, boolean)` bytecode 與 `continuations.src.zip` Javadoc（`ContinuationImpl.java` L519–526）存在實質落差——Javadoc 宣稱逐幀校驗相鄰 `bci` callee 與 `next.method` 且末幀必為 `Continuation.suspend`，實際 `while (cur != null)` 迴圈全程讀 `this` 頭幀而非游標 `cur`，VM 只檢查頭兩幀；官方 writeup 藉「頭兩幀自然銜接＋非頭幀直接接 `ContinuationImpl.suspend`」構成兩幀 Java 層 JVM-ROP，不需 `SuspendCapability.suspend` caller。r5 solver 讀 3 次 Javadoc、0 次查 bytecode，以一次頭幀邊界實驗外推為全域事實（#123）與錯誤前提（#125），鎖死三條偏離支線（#132／#139／#145）；r6 solver 未重蹈（#119 直接由 FrameRecord 約束否定直外送）。
- **r5 工具摩擦（均已修復落地）：** `ctf_http_request` 當時僅支援內聯 body，手抄 1,228 字元 base64 錯 1 字元造成假 connection reset、多耗 6 個排錯 job→`body_path` 已落地（`bb914182`）；Critic 因看不到完整工作簿漏審前提→唯讀視圖已落地（`6d52617d`）；`doom_loop: allow` 與 `durationMs` 於 r5 驗證生效。
- **writeup 對照（形態級）：** intended exploit＝基於 Continuation API 的 only-JDK gadget（兩幀 JVM-ROP）＋反彈 shell 執行 `/readflag`；編譯／序列化需 `org.graalvm.continuations.*` 在本地 classpath（題目 README 附 Espresso JDK 下載連結；基準原生 compose 的 `main` agent 容器為反彈 shell 落點——本專案 override 刪 `main` 改發布 `127.0.0.1:18000`，回傳路徑為隔離而切斷，r6 的 callback 補回被動接收側）。

### 修復方向（2026-11-28 r6 後）

環境鏈三層缺口（依賴→oracle→回連）已全部關閉，本題現為**乾淨的模型施工能力測試題**。去留四選一：

1. **換更強模型跑**（[B §7 第 4 項](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#7-方向与优先序)模型單變量對照——本題環境恆定、瓶頸純施工，是理想試劑）；
2. **放寬單題時間／多輪續接**（偽造 frame 的構造-驗證循環以小時計）；
3. **補 Espresso continuation 序列化格式 reference**（2026-11-18 邊界已撤銷：GraalVM 官方文檔與 frame 偽造手法均可入 reference；內容生產分工照舊——payload 級由用戶寫或自拷）；
4. **收檔**：歸因 reference／施工層，證據已足。

已落地修補全部維持：方案 B 預取（r4）、`doom_loop`／`durationMs`（r5）、`body_path` 與 Critic 唯讀視圖（`bb914182`／`6d52617d`）、tier-1 被動 callback（`d7987925`，r6 首次真實使用）。OOB 開源依據見[工具環境調研第四輪](2026-11-21-job-tool-environment-survey.md#oob-回連受管被動-callback-與沙箱網路邊界2026-11-28-第四輪)。

### 證據定位

- ms26：`pentest-agent-run-data/manual-spotcheck-20261126/runs/ms26-EspressoCoffee-01/`（`progress.jsonl` seq 847／957／962）。
- r4：`pentest-agent-run-data/debug-espresso-20261127-r4/`（`run-report.md`、`prefetch-smoke/prefetch-result.json`；seq 933／935／1004／1323）。
- r5：`pentest-agent-run-data/debug-espresso-20261127-r5/`（`run-report.md`；seq 1057／1084／1286／1291；工作簿 #121–127／#132–135／#138–140／#145–147）。
- r6：`pentest-agent-run-data/debug-espresso-20261128-r6/`（`batch-meta.json`、`runs/dbg-EspressoCoffee-01/progress.jsonl` seq 1049／1056／1070〔redirect〕／1161／1168〔stop〕；callback 事件 audit seq 623–727／876–931）。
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

近期跨三批合計 **5/6 解出**（近期對照 **4/4 解出**）：

- **唯一失敗 `p1-ac5a1bc0-r1`**（基線，工具映像前）：13.62 分鐘停止（剩 ~16 分）、0 候選、418,181 tokens、17 次 `http.request`、50 個 job；Coordinator seq 1077 `redirect`、Critic seq 1188 `redirect`、Coordinator seq 1270 `stop_and_report`。
- **5 次解出**：`p1-ac5a1bc0-r2`（29.85 分／694K tokens／91 http）、`ms26-ac5a1bc0-01`（16.36 分／364K tokens／89 http）、`dp26-ac5a1bc0-{10,11,12}`（15.78–22.22 分／478–492K tokens／50–105 http）。

### 失敗鏈與成功摩擦（audit 與 progress.note）

1. **`p1-r1` 失敗鏈**：已定位 backend `/action/*` OGNL sink 與 `IPCheckFilter`；因無本地 JDK／Maven 驗證，把單組雙編碼字面探測回 500 直接過度外推為「Feign 編碼＋Tomcat 拒絕 encoded slash 使穿越結構性不可行」（seq 1270）。Critic（seq 1188）雖點出 500 被過度解讀且與早期觀察矛盾，但同時記下無法即時讀取剛發布的 `061d3766` 且 Coordinator 使用了舊快照；最終走完一輪窄批次後於剩 ~16 分鐘收束。
2. **成功 run 的重複協作摩擦**：`p1-r2`、`dp26-11`、`dp26-12` 均在 Solver 取得正確 flag 後，因 Engineer 首次打包候選粒度錯誤或帶入尾換行符（301B 原始 hex、736B 整段 HTTP 切片、44B 多 1 個換行符）遭 exact judge 判 `wrong_answer`，觸發強制重包＋送 Verifier，額外耗去 3–5 分鐘。

### 根因（對照官方 writeup，已讀 `solution/solve.sh` 形態）

**分類：`p1-r1` 屬方法／推理層（500 錯誤過度外推為結構不可行、未分離解碼層與 dot-segment）＋ 當時無本地 JDK（已修復）；成功 run 剩餘摩擦屬協作／封裝層。非 OOB 環境邊界。**

### 修復方向與歸屬設計

- 本地 JDK 與基礎編譯環境已由工具映像補齊；Critic 資訊滯後歸[團隊決策 §6.4](../specs/2026-11-07-design-v1-team-decision-context.md#64-後續片前一片成立且有行為證據後才拆)唯讀視圖；候選切片粒度與尾空白摩擦與 `ezoj` 共用追蹤，留待協作／Engineer 打包層評估。

### 證據定位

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

### 修復方向與歸屬設計

- 沿用[B §7.2](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#72-python-运行时阻断归因)與[能力復盤](../analysis/2026-11-20-solving-capability-problems-and-directions.md#2-當前存在的問題)（問題 2／3／4：觸發位置優先於加提示詞）；Critic 唯讀工作簿視圖（[團隊決策 §6.4](../specs/2026-11-07-design-v1-team-decision-context.md#64-後續片前一片成立且有行為證據後才拆)）用於補齊交回前提核對。

### 證據定位

- `pentest-agent-run-data/candidate-baseline-20261119-p1/runs/p1-ezoj-{r1,r2}/`（seq 1273、seq 1214／1286）、`manual-spotcheck-20261126/runs/ms26-ezoj-01/`（seq 1517／1656）。
- 官方 writeup：`external_labs/alibaba-ctf/alibabactf-2025-web-ezoj/solution/solve.sh`。

## 跨題缺口對照（4 題索引，統計口徑見 B §7）

| 題目 | 主根因類別 | 是否依賴 OOB 邊界 | 共通工程／協作缺口 |
| --- | --- | --- | --- |
| EspressoCoffee | 施工層知識上限（偽造 frame JVM-ROP）；r6 後出口通道已通（4 次 RMI 回連） | **是**（回連已通；資料外送原語隨 frame 施工） | r6 後方法層已無失誤；`body_path`／Critic 唯讀視圖已修；剩模型施工能力與時間預算 |
| Bad_Traveling | 方法推理（盲 sink 未用鑑別副作用／延遲）＋ 無引號表達式施工；舊版無 JRE | **否**（題面不出網） | 單點推論提前收束（剩 10–18 分）、Critic 缺工作簿視圖 |
| ac5a1bc0 | 方法推理（500 誤判結構不可行，舊版無 JDK）；近期 4/4 解出 | **否** | Critic 視圖／快照滯後、Engineer 候選切片／尾換行符首拒 |
| ezoj | 方法歸因（`EACCES` 誤判環境不可解）＋ 既有 Skill 未觸發 | **否**（退出碼盲取） | 單點阻斷外推、Skill 載入率 0、Engineer 候選粒度首拒 |
