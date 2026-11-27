# 逐題題解分析（積累式，2026-11-26 起）

**狀態：現行（積累式）。** 每題一節，隨最新 run 新增或更新；不做跨題統計（統計與優先序結論走 [B §7](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#7-方向与优先序) 與[解題能力復盤](2026-11-20-solving-capability-problems-and-directions.md)）。內容邊界沿用倉庫規矩：只記計數、類別、seq、工程級描述與證據定位；不寫 payload、利用鏈、題解原文或可直接重放的內容。官方 writeup 只用於根因對照，其細節不進本檔。

**模板（後續題目照此追加一節）：** 題目與最新 run → 失敗鏈（seq 級證據）→ 根因分類（方法內容／觸發位置／環境邊界／模型能力／測量）→ writeup 對照 → 修復方向與歸屬設計 → 證據定位。

## EspressoCoffee（alibabactf-2025-web，Java 反序列化）

### 最新 run

`manual-spotcheck-20261126/ms26-EspressoCoffee-01`：產品 `69fb5aeb`（判別規則 revert 後）、`volcano-plan/deepseek-v4.1-flash`（thinking 開）、30 分鐘 deadline、嚴格串行批。

- **結果：未解出、無候選**（workbook candidate 條目 0、0 次提交）；13.9 分鐘停止（剩約 16 分），critic `stop_and_report`（seq 847）、coordinator 終止（seq 957）、host `completed`（seq 962）。
- 消耗：0.31M observable tokens、81 次模型調用、26 個本地 job、34 次工作簿寫入（有效 27 條）、11 次經驗檢索、skill 載入 0。
- http：15 次 `http.request`（6 次得到回應、**9 次 unresolved**——即 connection reset 類）。
- 同批對照（4 題各 1 run）：ac5a1bc0 解出（89 http）、ezoj 解出（先拒後受，130 http）、RustAction 解出（23 http，繼 2026-11-19 p2 解出 1 次後，11/21 起連 10 次［無規則臂連 7 次］未解後再度解出）。EspressoCoffee 為唯一失敗。

### 失敗鏈（stop notes 與 audit）

1. 攻擊面識別正確：`POST /coffee` 反序列化 `readObject` 後轉型 `Continuation` 並 `resume()`。
2. 方法判斷正確：理解「readObject 副作用先於 checkcast」；本地 JDK21 對兩類經典純 JDK gadget（AnnotationInvocationHandler／TemplatesImpl 形）實測並否定，同時指出本機否定不能外推到目標 runtime（fact 69 已縮 scope）。
3. 探測結論：四種輸入（空 body、HashMap、不存在類、偽 Continuation）全部 connection reset（fact 96）→ 判定無回應 oracle。
4. Blocker（coordinator seq 957）：構造合法 payload 需 `org.graalvm.espresso` continuations 24.1.1／Espresso JDK，環境全盤無此件（fact 83）；job 與目標無共享網路／FS（fact 66／84／85）。

### 根因（對照官方 writeup，已讀 `solution/solve.sh`）

**分類：環境邊界（依賴供給），非模型方法或知識缺口。**

- 題目設計即要求選手取得 Espresso JDK：題目 README 原文附 `espresso-java21-24.1.1` 下載連結。
- 官方解法形態：基於 Continuation API 的 only-JDK gadget；**編譯與序列化 exploit 類需 `org.graalvm.continuations.*` 在本地 classpath**（writeup 明說 pom 的 continuations 依賴運行時才由 Espresso JDK 提供，附件 jar 不含——附件僅 4.7 KB 的題目應用）。
- 產品邊界切斷取得路徑：job `--network none`、禁公共網路、工具映像無 Espresso JDK／continuations jar → 合法串流無法構造。模型可做的判斷（機制識別、gadget 思路、本地否定測試、無 oracle 判定）均已做對，工作量也充分（52 job、79 note）。
- 「無 oracle」是下游症狀：非 Continuation 物件在 cast 處失敗全部 reset（與 9 次 unresolved http 一致）；正確 payload 才會出現回應差異。
- 次要因素：提前停止（剩 16 分）——已知失敗形態，但本題 blocker 為真，繼續亦無原料；與已 revert 的判別規則無關（本 run 在 revert 後產品上）。

### 方案 B 預取驗證 run（2026-11-27，r4）

`debug-espresso-20261127-r4`（`dbg-EspressoCoffee-01`）：同模型 `volcano-plan/deepseek-v4.1-flash`（thinking 開）、30 分鐘 / 3M 預算（首輪 `attempt1-failed/` 因本機 relay 未啟動致 0 tokens 失敗，但該次 `dep-prefetch.json` 已 536 ms 命中快取）。

- **供給鏈路驗證通過：** 步驟 1.5 `prefetch-cli.ts --allow-fake-ip-proxy --verify-runtime` 在 564 s 完成 317,222,670 B Oracle Espresso JDK 下載（含真實 `Range` `206` 續傳 `resumedBytes: 99,319,808`）、magic 核對、串流解包與 `--network none` 容器實測 `java -version`；步驟 2 `dep-prefetch.json` 在 565 ms 命中解包快取（`cacheHit: true`）。63 個 `job.run`（59 exit 0、0 次 `failed_to_start`、0 截斷）中 40 次引用 `/opt/ctf-deps`、48 次呼叫 Espresso JDK（另含 `javac` 14、`javap` 9、`cfr` 1）。
- **結果與歸因更新（外部環境缺口已關閉）：** `completed`、牆鐘 21.68 分（剩餘 8.56 分主動 `stop_and_report`）、391,929 observable tokens、0 候選 / 未打包 / 未提交、`solved: false`、`skill_loads: 0`；10 次 `http.request`（5 completed、5 `connection reset`，`targetUnreachable` 維持空白）；Critic 於 seq 1004（15.67 分）發出 `redirect`，Coordinator 於 seq 1323（21.44 分）收束。模型已本地編譯並送出 921 B 合法序列化樣本獲 `/coffee` HTTP 200，並經 `javap` 驗證本地 `continuations` 實作的 `FrameRecord` 約束；剩餘未解出屬模型推理與利用鏈探索問題，非依賴或工具供給缺口。
- **新暴露 2 項通用 harness 缺口（均已於工程層修復並通過離線／無頭回歸）：**（1）主力 `domain-solver` 在第 15.3 分（seq 933→935）連續 3 次發送同一個 921 B `POST /coffee` 後觸發 OpenCode 1.19.3 內建 `doom_loop`（原由角色 `"*": "deny"` 覆寫成拒絕），報 `UnknownError` 與 `sync.failed` 硬中斷會話→已於 `product/opencode/opencode.json` 頂層與全部 9 個啟用角色明確設 `"doom_loop": "allow"`；（2）Critic 自 `progress.read` 引述請求 `durationMs` 建議計時探針，但 `http.request` 回傳未帶該欄位→已於 `apps/launcher/src/http-tools.ts` 補回 `durationMs` 並更新插件說明。

### r5 修補後驗證 run（2026-11-27，r5）

`debug-espresso-20261127-r5`（`dbg-EspressoCoffee-01`）：同模型、30 分鐘／3M 預算（21:47 首次啟動封存於 `attempt1/`，同樣跑完 20.09 分、347,611 tokens 未解出，曾解包 `espresso.jar` 查 `EspressoOptions` 但未查 `HostFrameRecord.verify`；不併入批次統計）。

- **閘門與修補核對通過：** 步驟 1.5 `ready`（快取命中 372 ms、runtime 驗證 `java 21.0.2`、掛載 `/opt/ctf-deps/runtime/espresso-java21-24.1.1-linux-aarch64`）；`doom_loop: allow` 生效（5 個會話 0 失敗、`sync.result` complete）；`durationMs` 進入工具結果（12 hops 全登記：6 回應、6 connection reset，9 個 tool part 帶該欄位、模型文中引用一次）。
- **run 概況：** `completed`、19.14 分（Coordinator 收束時剩 11.02 分）、317,741 observable tokens、70 個 job（0 截斷、0 `failed_to_start`）、12 次 `http.request`、0 候選／未解出、skill 0。job 串流引用 `espresso` 93 次、`javac` 4、`javap` 2、`cfr` 2（分布於 5 個 job）。
- **實際進展與工具摩擦：** 本輪只重複確認了 `r4` 的 921B 最小合法空殼 `ContinuationImpl`（200 對 reset），並未推進到可利用的 Continuation 鏈；期間因 `ctf_http_request` 當時僅支援內聯 `body`／`body_base64`、無法直接讀取工作區檔案，Solver 手抄 1,228 字元 base64 時錯 1 字元（`5`→`9`）造成假 `connection reset`，多耗 6 個排錯 job（另在 `--network none` job 內誤跑 1 次 `curl`）。
- **雙關卡根因（修訂原歸因，兩主一後置）：**
  1. **第一關——方法推理層過度外推＋模型能力上限（先發生，主因）：** 核對快取 `espresso.jar` 內的 `HostFrameRecord.verify(Meta, boolean)` bytecode 與 `continuations.src.zip`（`ContinuationImpl.java` L519–526 Javadoc）存在實質落差：Javadoc 宣稱逐幀檢核相鄰 `bci` callee 與 `next.method` 一致且末幀必為 `Continuation.suspend`，但實際 `verify()` 的 `while (cur != null)` 迴圈體全程讀取 `this` 頭幀而非游標 `cur`，導致 VM 只檢查頭兩幀（`head -> head.next`）而不校驗後續非頭幀相鄰關係（官方 writeup 藉頭兩幀自然銜接＋非頭幀直接接 `ContinuationImpl.suspend` 構成兩幀 Java 層 JVM-ROP，完全不需 `SuspendCapability.suspend` caller）。`r5` Solver 49 個 job 中讀了 3 次 Javadoc、0 次查 `espresso.jar`／`HostFrameRecord`，只憑一次頭幀邊界實驗（刪 `EP.start` 留頭幀 `run` 接 `suspend` 得 `Wrong method`）便外推為全域事實（fact #123）與錯誤前提（#125 必須找既存 caller），隨後全盤鎖死在三條偏離支線（#132、#139 `$Proxy0`、#145 退回純 JDK21 不存在的 `JdbcRowSetImpl.readObject`）。同時 `r5` Critic（seq 1057 派單、1084 交回）不像 `r4` Critic（seq 1004）曾指出「非邊界幀未測」，因看不到完整工作簿而主導重查 README 並建議停損；Coordinator seq 1286 所稱「本地判定需 ≥30 分鐘」實為轉抄錯誤方向的估算，停止時仍剩 11.02 分（37%）與 89% token。客觀上，固定 flash 模型＋30 分鐘下獨立發現 VM 實作差異與純 JDK 兩幀 JVM-ROP 亦已接近推理上限。
  2. **第二關——後置出口通道缺失（環境與接口約束，非第一關）：** 即使突破第一關拿到命令執行，`/coffee` 僅回 200／0B、無靜態 webroot、`job --network none` 無監聽端點，無法像官方 writeup 反彈 shell 讀 `/readflag`；雖 `durationMs` 讓同步阻塞命令執行具備時延盲注基礎，但無批次 HTTP 下逐位元往返需數十至上百輪模型呼叫，30 分鐘內幾乎不可交付。單補 OOB 通道無法使 `r5` 通過第一關。

### 修復方向

- **對口切片（方案 B 與兩項修補已結案）：** 依[工具映像與架構 §7](../specs/2026-11-21-design-v1-tool-image-and-architecture.md#7-run-前依賴與外部執行環境預取)方案 B 實作之預取與 `/opt/ctf-deps` 掛載已於 `r4` 消除外部運行時缺口；`doom_loop: allow` 與 `durationMs` 已於 `r5` 驗證生效，繼續維持 2026-11-18 不寫利用鏈與 payload 的知識邊界。
- **本次轉出的通用工程改善（不針對單題加跑 r6）：**
  1. 為 `ctf_http_request` 補上 `body_path`（由宿主直接讀取 `work/`、`published/`、`materials/` 位元組），消除二進位 payload 手抄 base64 的失真與排錯浪費；
  2. 推進[團隊決策 §6.4](../specs/2026-11-07-design-v1-team-decision-context.md#64-後續片前一片成立且有行為證據後才拆)「Critic 唯讀工作簿視圖」，避免 Critic 因資訊缺口漏審前提或重派已查材料。
- **OOB 邊界歸屬（修正引用並轉入調研）：** job 網路邊界屬 [G §5.5](../specs/2026-10-23-design-v1-g-solver-minimal.md#55-作業網路-scope底層機制可行產品契約未定)（[G §4.6](../specs/2026-10-23-design-v1-g-solver-minimal.md#46-批次與腳本化請求產品入口不做http-共用上限已實施) 否決的是出站批次 HTTP 探測）。針對 target 回連需求，開源調研已補入[工具環境調研第四輪](2026-11-21-job-tool-environment-survey.md#oob-回連受管被動-callback-與沙箱網路邊界2026-11-28-第四輪)；現階段停止為 `EspressoCoffee` 單題追跑 r6，改待跨題決策拍板（維持標記 `environment` 邊界或另立宿主受管被動 callback 設計）。

### 證據定位

- 基線 run：`pentest-agent-run-data/manual-spotcheck-20261126/runs/ms26-EspressoCoffee-01/`（`progress.jsonl` seq 847／957／962；批次 `batch-summary.json`、`baseline-census.json`）。
- 方案 B 驗證 run：`pentest-agent-run-data/debug-espresso-20261127-r4/`（`prefetch-smoke/prefetch-result.json`、`run-report.md`、`baseline-census.json`、`runs/dbg-EspressoCoffee-01/evidence/dep-prefetch.json` 與 `progress.jsonl` seq 933／935／1004／1323）。
- r5 修補後 run：`pentest-agent-run-data/debug-espresso-20261127-r5/`（`run-report.md`、`attempt1/run-report.md`、`baseline-census.json`、`runs/dbg-EspressoCoffee-01/progress.jsonl` seq 1057／1084〔critic redirect〕／1096／1286〔coordinator stop〕／1291〔host stop_marked〕；工作簿條目 #121–127／#132–135／#138–140／#145–147）。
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
| EspressoCoffee | 方法推理過度外推＋純 JDK JVM-ROP 模型上限；後置缺出口通道 | **是**（後置回傳階段） | 單點測試外推、Critic 未見工作簿漏審前提、`body_base64` 手抄失真 |
| Bad_Traveling | 方法推理（盲 sink 未用鑑別副作用／延遲）＋ 無引號表達式施工；舊版無 JRE | **否**（題面不出網） | 單點推論提前收束（剩 10–18 分）、Critic 缺工作簿視圖 |
| ac5a1bc0 | 方法推理（500 誤判結構不可行，舊版無 JDK）；近期 4/4 解出 | **否** | Critic 視圖／快照滯後、Engineer 候選切片／尾換行符首拒 |
| ezoj | 方法歸因（`EACCES` 誤判環境不可解）＋ 既有 Skill 未觸發 | **否**（退出碼盲取） | 單點阻斷外推、Skill 載入率 0、Engineer 候選粒度首拒 |
