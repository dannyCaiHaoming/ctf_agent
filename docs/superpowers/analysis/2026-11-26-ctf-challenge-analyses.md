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

### 修復方向

- **對口切片：依賴與執行環境預取擴展（2026-11-27 選定方案 B，待實作）**——依[工具映像與架構 §7](../specs/2026-11-21-design-v1-tool-image-and-architecture.md#7-run-前依賴與外部執行環境預取)方案 B，在 run 計時前由可信宿主執行兩層預取並唯讀掛載至 `--network none` 的 job 容器：（1）按缺口擴展的生態清單預取（首個候選 Java／Maven `pom.xml`，僅向官方白名單倉庫解析核對）；（2）掃描題面與材料中命中官方白名單網域的外部執行環境下載連結（如 `gds.oracle.com`、對應 `linux-aarch64`），經防 SSRF 檢查與無網路容器安全解包後唯讀掛載。相關邊界並見 [G §5.3](../specs/2026-10-23-design-v1-g-solver-minimal.md#53-執行環境)、[E §2–§3](../specs/2026-10-23-design-v1-e-intake-minimal.md) 與[工具供給調研](2026-11-21-job-tool-environment-survey.md)；同時維持 2026-11-18 不寫施工層／利用鏈的知識邊界。
- 不修復時的處置：歸因標 `environment`（與 ezoj DAC 同類），證據已足。
- 知識資產討論（反序列化族方法參考、症狀路由）只能加速診斷數分鐘，不解除本 blocker；CVE 蒸餾與開源倉庫內容與本題無關。

### 證據定位

- run 根目錄：`pentest-agent-run-data/manual-spotcheck-20261126/runs/ms26-EspressoCoffee-01/`；stop notes 見該 run `progress.jsonl` seq 847／957／962；計數見批次 `batch-summary.json`、`baseline-census.json`。
- 官方 writeup：`external_labs/alibaba-ctf/alibabactf-2025-web-EspressoCoffee/solution/solve.sh`（本檔只記形態級結論）。
