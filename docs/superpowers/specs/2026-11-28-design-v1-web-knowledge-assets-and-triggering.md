# design v1 B 詳細 design：Web 解題知識資產與觸發機制

**狀態（2026-11-28）：已落地並經 r7 實測修正；2026-11-30 送達邊界二修與 `method_index` 使用時機同步落地。** `method_index` 觸發已在 `EspressoCoffee` r7 觀察到生效（點名並載入 2 次），同時發現 OpenCode 1.19.3 `<skill_files>` 10 檔抽樣截斷；已拆為 5 個 Skill（單 Skill ≤ 10 份參考檔）並補強 `read` 指引、通過無模型驗收，解題收益待實測；r8 顯示參考檔讀取仍為 0、r10 顯示 `skill` 載入本身為裁量門，子檔[Skill 參考檔隨載入送達](2026-11-29-design-v1-skill-reference-delivery.md)已升級為「派單指名即送達」並為 `method_index` 補每檔一行使用時機（見該檔 §2/§3，2026-11-30）。

本文是 [B 通用解題方法與耗時優化](2026-10-26-design-v1-b-method-generalization-and-efficiency.md) 的詳細子文件，並對齊 [Skill 找得到、用得對](2026-10-24-design-v1-skill-discovery-and-use.md) §10–11 與 [A／B 資產設計](2026-10-22-design-v1-ab-product-assets.md)。Web 領域知識資產結構、高頻 CVE 組織、`method_index` 與 `prior_skills` 產品接線及離線驗收標準，均以本文為準。

## 1. 目標、設計決策與邊界

**目標。** 在不膨脹常駐上下文、維持薄宿主與離線邊界的前提下，同步補齊 Web 滲透利用／高頻 CVE 知識資產與 Skill 觸發可見性，解決歷史上「既有知識庫偏薄」與「Solver 觸發基礎率極低（56 個 run 僅 2 次調用、384 次派單僅點名 3 次）」互相牽制的問題。

**五項已定決策（2026-11-28 確認）。**

| 維度 | 定稿決定 | 否決的替代方案與理由 |
| --- | --- | --- |
| 入口切分（A1，r7 後細分為 5 Skill） | 保留 `web-session-diagnosis` 專做會話／源碼／響應診斷；將 `web-exploitation`（8 份技術族）與 `web-cve-playbook`（4 份高頻 Web CVE）拆為兩個入口以滿足 OpenCode 1.19.3 單 Skill ≤ 10 檔上限；另為 `recon-investigation` 補 `references/clue-map.md`。全產品共 5 個 Skill | A2（全塞進 `web-session-diagnosis`）：職責混雜；單一 12 檔 `web-exploitation`：r7 實證觸發 OpenCode `<skill_files>` 10 檔抽樣截斷，漏列 `deserialization-and-chains.md`；細拆 15+ 微 Skill：增加 frontmatter 與選錯成本 |
| 觸發與承接（2b＋`prior_skills`） | 宿主從本 run 固定副本機械生成 `method_index`（每 Skill 一行摘要＋每參考檔一行使用時機〔各檔 frontmatter `description`，2026-11-30 起〕，全庫 ≤ 3 KB），於首輪與 compaction 後注入 `recon`、`domain-solver`、`reference`、`coordinator`；同題同角色新 session 首輪附加 `prior_skills` | 2a（不列 reference 檔名）：單句摘要看不出技術棧覆蓋。宿主按關鍵詞打分自動路由（VulnClaw 做法）：違反薄宿主與 [B §7.2](2026-10-26-design-v1-b-method-generalization-and-efficiency.md#72-python-运行时阻断归因)；使用時機為作者預寫靜態內容、無條件注入，不屬宿主路由 |
| 高頻 Web CVE 組織 | 按技術棧拆 4 份短檔（Java／JVM、JS／Node、Python／PHP、HTTP／Proxy／Auth），由 `web-exploitation/SKILL.md` 檔頭指紋路由表指路；選題限通用 CTF／Web 高頻來源 | 合併成單一大型 `cves.md`：單次讀取將大量無關技術棧灌入上下文。按本倉題目挑選 CVE：屬注題解，破壞泛化評估 |
| 驗證路徑 | `method_index` 與 `prior_skills` 直接依本文實作進產品，以無模型契約測試＋離線靜態與路由檢查驗收；取消 [Skill §10](2026-10-24-design-v1-skill-discovery-and-use.md#10-常駐原則與跨-session-的方法承接) 先跑兩批合成模型對照的前置門檻，將真實模型預算留給整題配對 run | 先跑約 6M token 合成對照再決定是否進產品：合成短上下文與真實長任務差異大，成本效益低於直接實作加整題配對驗證 |
| 內容分工與語言 | 2026-11-28 撤銷不寫利用鏈邊界（[B §7.1](2026-10-26-design-v1-b-method-generalization-and-efficiency.md#71-配对批次无候选复盘2026-11-17)）後，由開發側參考已核 MIT 來源直接撰寫完整技術族與 CVE reference（含原理、判別觀察、失敗→改法範例與核心利用原語，不堆大字典）；統一繁體中文，保留英文專有名詞、組件名、錯誤特徵字串與 CVE ID | 保留空白 payload 槽待人工填補：造成結構與範例斷層，無法直接驗收；直接複製上游大字典：稀釋注意力且含違規外部工具指示 |

**不可逾越的邊界。** 運行時維持禁用公共搜尋、禁止 writeup 檢索、禁止安裝依賴與禁止使用外部公共回連服務（如 `webhook.site`、`interact.sh`）。不強制每題載入 Skill，不新增工具、角色、向量庫或獨立檢索服務；資產內容不得包含本倉 7 題或 `external_labs/` 的專屬路由、憑據或題解答案。「不向上下文注入 Skill 正文」已於 2026-11-29／11-30 兩度修訂（見[Skill 參考檔隨載入送達](2026-11-29-design-v1-skill-reference-delivery.md) §3）：**未被派單閉集指名且未經載入的 Skill 不注入正文；指名或已載入的參考檔以有界區塊隨投影送達**（宿主僅做閉集字串比對，語義選擇仍由 Coordinator 點名承擔）。

## 2. 產品資產佈局與內容契約

本設計完全沿用現有載入鏈：`apps/launcher/src/launch.ts` 的 `collectLayer` 已遞歸複製 `product/skills/<name>/**`（含任意子層 `references/*.md`）、驗證 frontmatter `name`／`description` 與目錄名一致並寫入 `assets.json` 的 SHA-256；`apps/launcher/src/control-service.ts` 的 `checkReadPath` 已放行整個 `skillRoot` 內的唯讀 `read`。無需新增工具、改權限或另開第二條 `product/references/` 讀取路徑。

### 2.1 五個產品 Skill 分工（單 Skill ≤ 10 份參考檔硬上限）

`EspressoCoffee` r7 實測證實 OpenCode 1.19.3 原生 `skill` 工具對 `<skill_files>` 有 **10 檔抽樣上限**（`Note: file list is sampled`），超過 10 份會靜默漏列檔案路徑。因此產品約束每個 Skill 目錄下 `references/*.md` 不得超過 **10 份**（由契約測試 `MAX_SKILL_REFERENCES = 10` 強制把關），並將原 12 份拆為 `web-exploitation`（8 份）與 `web-cve-playbook`（4 份）：

| Skill 目錄 | 定位與變更 | 附屬 `references/` |
| --- | --- | --- |
| `web-session-diagnosis` | **維持既有定位**：登入／會話狀態、附件源碼與部署行為比對、HTTP 回應完整性與業務後置條件。開頭補一句與 `web-exploitation`／`web-cve-playbook` 的邊界區分 | `source-version-and-behavior-comparison.md`、`input-to-observable-effect.md`（2 份，既有） |
| `python-runtime-diagnosis` | **不變**：Python 運行時審計／權限阻斷歸因 | `runtime-boundaries.md`（1 份，既有） |
| `recon-investigation` | **維持定位＋補 1 份參考檔**：`SKILL.md` 指向 `references/clue-map.md`，整理常見線索的調查方向與低成本判別並明示呼叫原生 `read` 讀取 | `clue-map.md`（1 份，新增） |
| `web-exploitation` | **新增技術族入口 Skill**：Web 漏洞利用原語與繞過手法路由表，正文開頭明確要求命中後立即呼叫原生 `read` 讀取 `<skill_files>` 對應 `<file>` 絕對路徑 | 8 份技術族短檔（見 §2.2） |
| `web-cve-playbook` | **新增高頻 CVE 入口 Skill**：Web 框架、代理與元件版本指紋路由表，同樣要求命中後立即呼叫原生 `read` 讀取對應生態檔 | 4 份 CVE 生態短檔（見 §2.2） |

### 2.2 `web-exploitation`（8 份）與 `web-cve-playbook`（4 份）清單

兩個入口 `SKILL.md` 皆控制在 ≤ 120 行（上限 6 KB），開頭皆加「必讀步驟」提醒模型本檔僅為路由表、命中後必須接著呼叫原生 `read` 讀取對應 `<file>` 絕對路徑，並保留共用守則（先判別再組鏈、區分過濾阻擋與機制不存在防過早 `refuted`、無回顯只用受管 `ctf_callback_*`）。

| 檔名（9 份位於 `web-exploitation/references/`，4 份 `cve-*` 位於 `web-cve-playbook/references/`） | 覆蓋範圍 |
| --- | --- |
| `injection-sql-nosql-cmd.md` | SQLi（聯合、報錯、布林、時間盲注、二次注入）、NoSQL（MongoDB 運算符與正則 oracle）、OS 命令注入與常見過濾繞過原語 |
| `template-and-expression.md` | SSTI（Jinja2、Twig、Freemarker、Velocity、Pebble、Pongo2）、EL／SpEL／OGNL（含成員存取、靜態呼叫與版本差異如 OGNL 3.x） |
| `deserialization-and-chains.md` | Java 原生與框架反序列化（入口識別、依賴與 **bytecode vs Javadoc 實核**、常見 gadget 鏈觸發前提與執行驗證）、PHP 反序列化與 `phar://`、Python `pickle`／YAML |
| `file-upload-and-path.md` | 檔案上傳（前端／MIME／副檔名／魔術字節／二次渲染拆解、落地路徑與執行前提）、路徑遍歷／LFI／Zip Slip／Symlink |
| `build-config-and-supply-chain.md` | 設定檔／Manifest 格式注入（TOML／YAML／INI／JSON）與主流構建／套件管理器（Node／Python／Rust／Java／Make／CMake／Go／Git）官方編譯／安裝期生命週期鉤子邊界（r23 補缺） |
| `ssrf-and-http-parsing.md` | SSRF（協議、轉向、IP 表示繞過、盲打與被動 callback 觀察）、反向代理／Gateway 與後端路徑解析差異（path normalization、URL 重編碼、Host／Forwarded 頭）、HTTP Request Smuggling |
| `auth-jwt-and-access.md` | JWT／JWS／JWE（`alg:none`、對稱／非對稱密鑰混淆、`kid`／`jku` 注入、弱密鑰）、OAuth／OIDC／SAML 邏輯邊界、水平／垂直越權與業務邏輯競爭條件（Race Condition） |
| `node-and-client-side.md` | Prototype Pollution（server-side 轉模板／RCE 與 client-side）、JS 沙箱逃逸、DOM／反射／儲存型 XSS、CSP 繞過與 Admin Bot 觸發檢查 |
| `xxe-and-xml-parsers.md` | XXE（回顯、報錯帶外、盲打與本地 DTD 覆寫）、SVG／PDF／Office 文件解析器入口 |
| `cve-java-jvm.md` | Spring（Spring4Shell、Spring Cloud Function／Gateway SpEL）、Log4j2、Struts2／OGNL、Fastjson／Jackson／SnakeYAML、Tomcat／Jetty／Shiro／WebLogic 等高頻 Web CVE |
| `cve-js-node.md` | Next.js（Middleware 權限繞過等）、React Server Components／Flight、EJS／Pug／Handlebars 模板與常見 Node Web 元件高頻 CVE |
| `cve-python-php.md` | Flask／Werkzeug／Django／Jinja2、aiohttp／FastAPI／Starlette、PHP CGI／PHP-FPM／Laravel／Symfony／ThinkPHP／WordPress 高頻 Web CVE |
| `cve-http-proxy-auth.md` | Nginx／Apache HTTPd（路徑遍歷、alias、mod_proxy）、HAProxy／Envoy／Traefik、經 SSRF 觸達之 Redis／MySQL 協議原語、Grafana／GitLab／Jenkins／MinIO／Keycloak 等高頻基礎設施 Web CVE |

### 2.3 單檔格式、體積與授權契約

- **技術族短檔固定五段**：① 適用症狀與排除條件；② 維度拆解與判別表（每維度寫明「若 A 會看到…／若 B 會看到…」）；③ 核心利用原語與繞過形態（只收具代表性的語法與鏈結構，不堆大字典）；④ 1–2 個「失敗觀察 → 診斷 → 改法」短範例（取自 EnIGMA demonstration 結構）；⑤ 常見誤判與反例（明寫過濾層阻擋不等於機制不存在）。
- **CVE 生態短檔每條固定五欄**：① 元件指紋與影響版本範圍；② 觸發前提（配置、依賴或暴露端點）；③ 最小判別信號（低成本確認受影響）；④ 核心利用原語／鏈形態；⑤ 常見限制與反例（修補版特徵或常見誤報）。選題依據 CISA KEV、Nuclei HTTP CVEs（MIT）與已核 MIT 來源的 CTF／Web 高頻項，嚴格不為單一本地題目塞專屬題解。
- **體積護欄**：`SKILL.md` ≤ 6 KB；每份 `references/*.md` 目標 3–8 KB、硬上限 10 KB；`recon-investigation/references/clue-map.md` ≤ 5 KB。控制在模型單次 `read` 即可完整消費且不擠壓主歷史的尺度。
- **授權與去敏紀律**：僅可參考第三批開源調研已核 MIT 來源改寫；禁止搬運 `Dest1ny-Sec/Des-CTF-Knowledge`（第三方混合授權且含 WP）、`galact-byte/galact-Skills`（非商業授權）、無 License 倉庫及任何 AGPL 內容。全資產禁止出現外部公共回連網域（對齊 `releaseProfile.ts` 的 `BLOCKED_PUBLIC_OAST_HOSTS`）、運行時安裝指令或 writeup 搜尋指令。

## 3. 觸發與承接機制：`method_index`（2b）與 `prior_skills`

本節將 [Skill §10](2026-10-24-design-v1-skill-discovery-and-use.md#10-常駐原則與跨-session-的方法承接) 的兩項觸發候選正式落進產品控制層（`apps/launcher/src/control-service.ts`、`apps/launcher/src/launch.ts`、`apps/cli/src/composition/releaseProfile.ts`），全程由宿主機械計算與注入，不引入任何語義路由或關鍵詞打分。

### 3.1 `method_index`（2b 形態）

- **資料來源**：宿主從本 run 已複製並通過 `collectLayer` 校驗的 `skillRoot` 讀取已安裝 Skill，按目錄名字母序遍歷，對每個 `<name>/SKILL.md` 提取 frontmatter `name` 與 `description` 首句（正規化空白、截斷上限 72 字元），再機械列出 `<name>/references/*.md` 去掉 `.md` 副檔名且按字母排序的檔名清單。單次 run 內讀取一次並快取，同時記錄每個 Skill `SKILL.md` 的副本 SHA-256 前 12 碼供 `prior_skills` 使用。
- **呈現格式**：每條以單行緊湊字串呈現，例如：
  `web-exploitation — <description 首句> [refs: auth-jwt-and-access, deserialization-and-chains, ...]`
  若該 Skill 無 `references/*.md`，則省略 `[refs: ...]`。全產品 5 個 Skill＋17 份 reference 含一行用途註記的總序列化約 2,456 bytes UTF-8（靜態檢查硬上限 `METHOD_INDEX_MAX_BYTES = 3072` bytes，對齊 `method-index.ts`）。
- **角色覆蓋與呈現時機**：

| 角色 | 注入 `method_index` | 注入位置與去重 | 理由 |
| --- | --- | --- | --- |
| `recon`、`domain-solver` | 是 | `prepareContext` 的 `mode: 'full'` payload（首次與 compaction 後）；`delta` 不重送 | 執行調查與求解的主要角色 |
| `coordinator` | 是 | `prepareCoordinatorContext` 的 `mode: 'full'` payload（首次與 compaction 後）；`delta` 不重送 | 補齊 `coordinator.md` 派單時點名 Skill 的可見性 |
| `reference` | 是 | 新增精簡 `prepareReferenceContext`（只含 `mode: 'full'`、`version`、`method_index` 及適用時的 `prior_skills`，不含工作簿與步驟索引）；同 session 以 `visibleVersion` 去重（後續回 `unchanged: true`），compaction 後重送 | `reference` 負責離線查閱知識，目前 `prepareContext` 直接回傳 `{}` 導致其缺少索引 |
| `engineer`、`verifier`、`recovery-critic`、`intake`、`strategy` | 否 | 維持現狀（`recovery-critic` 保留精簡唯讀工作簿，不附加 `method_index`） | 減少非方法選擇角色的常駐雜訊 |

### 3.2 `prior_skills`（跨 session 方法承接）

- **宿主記錄來源**：插件層 `apps/opencode-plugin/src/index.ts` 已在 `message.part.updated` 將原生工具事件送至 `control-service.ts` 的 `process.event`，並在 `tool.execute.after` 呼叫 `tool.after`。宿主對原生 `skill` 工具的成功完成記錄（須驗證 `name` 屬於本 run `skillRoot` 的已安裝 Skill；失敗或被拒絕的調用不計入）按 `(challengeId, role)` 記錄該 `sessionID` 載入過的 Skill 名稱清單（去重、保持載入序），並由宿主直接從固定副本元資料綁定 `version`（`sha256:<12hex>`，缺則 `unknown`）與 `source: 'product'`。
- **呈現條件（四項全滿足才注入）**：
  1. 目標角色屬於 `recon`、`domain-solver` 或具備 `challengeId` 綁定的 `reference`；
  2. 當前為該 session 的首次 `full` 投影（`placement !== 'compacting'` 且無 `visibleVersion`），避免同 session 後續回合或 compaction 重複出現；
  3. 本 run 中同 `(challengeId, role)` 存在至少一個「不同於當前 `sessionID`」的前序 session 曾成功載入 Skill（取最近一個有載入記錄的前序 session）；
  4. 跨題（不同 `challengeId`）、跨角色（不同 `role`）、同 session 續接、無前史或無 `challengeId` 時，一律不附帶 `prior_skills` 欄位。
- **呈現格式**：
  `{ note: "上一輪同題同角色曾載入；是否重新載入由你判斷。", records: [{ name, version, source }] }`
  只傳記錄不傳正文；`context.presented` 審計事件補記 `method_index_count` 與 `prior_skills_names`，便於事後投影分析，不寫入完整索引正文。

### 3.3 配置開關與角色檔最小對齊

- **配對對照開關**：在 `ReleaseProfile.context`（`apps/cli/src/composition/releaseProfile.ts`）與 `ControlOptions.context` 擴充可選布林欄位 `methodIndex` 與 `priorSkills`，缺省均為 `true`；設為 `false` 時對應欄位完全不進入投影與版本計算，供後續同版本配對實驗使用。
- **角色檔最小更新**：在 `coordinator.md`、`recon.md`、`domain-solver.md`、`reference.md` 各只補 1–2 句，說明上下文 `method_index` 列出本 run 可用 Skill 與 reference 名稱（需要時可按名載入或派單點名），`prior_skills` 僅作承接參考、是否重載自決。不在角色檔抄錄漏洞清單或路由表。

## 4. 開源借鑑結論與不照搬項

詳細一手核對紀錄見 [開源調研 §7.10](../analysis/2026-11-12-open-source-ctf-skill-survey.md#710-第三批新增與一手補核存取-2026-11-28)。

- **採納的結構做法**：借鑑 `ljagiello/ctf-skills`（MIT）的單入口檔頭路由表＋按主題分檔與三層離線評測框架（`routing`／`rules`／`solve`）；借鑑 `SnailSploit/Claude-Red`（MIT）核對 Web 技術族覆蓋面；借鑑 `projectdiscovery/nuclei-templates`（MIT）作為高頻 Web CVE 指紋與最小檢測前提篩選基準；借鑑 `Salman0x01/ctf-ai-agent-skills`（MIT）的「指紋／錯誤特徵 → 檔名」對應表（放進 `SKILL.md` 正文而非宿主程式）；借鑑 `cskwork/superhacker-skill`（MIT）的單檔控上下文與靜態同步檢查腳本；僅借鑑 `Dest1ny-Sec/Des-CTF-Knowledge` 的「觀察信號 → 步驟 → 適用差異 → 陷阱」卡片結構。
- **因架構、邊界或授權不照搬**：不搬 `VulnClaw` 的關鍵詞打分路由器（違反薄宿主）；不搬 `ljagiello` 正文中的 `webhook.site`、運行時 `git clone`、Tavily 搜 writeup 與 `apt/pip` 裝工具（違反離線與隔離邊界）；不搬 `PayloadsAllTheThings` 大字典與非高頻 CVE；不複製 `Des-CTF-Knowledge` 的 WP 與混合授權內容、`galact-Skills` 的非商業授權內容及無 License 倉庫內容。

## 5. 驗收標準與分層驗證邊界

實作驗收嚴格區分「工程與資產契約」與「真實模型解題收益」，不得以前兩項通過宣稱模型能力已提升。

1. **無模型契約測試（Vitest，併入 `npm run test:deterministic`）**：
   - `method_index` 生成：驗證自 `skillRoot` 固定副本讀取、frontmatter 摘要截斷、按字母序輸出 `references/*.md` 檔名、無 `references/` 正常處理、總長度 ≤ 1024 bytes。
   - 角色覆蓋與去重：`recon`、`domain-solver`、`coordinator`、`reference` 於首輪 `full` 與 compaction 收到 `method_index`，`delta` 不重送；`reference` 同 session 次輪回 `unchanged: true`；`engineer`、`verifier`、`recovery-critic` 不收到；`context.methodIndex: false` 時省略。
   - `prior_skills` 邊界：同題同角色新 session 首輪呈現正確 `name`／`sha256:<12hex>`／`source`；同 session 續接、跨題、跨角色、無前史、`skill` 執行失敗、`context.priorSkills: false` 六種反例均不呈現。
   - 資產複製與受控讀取：新增 `web-exploitation`（含 12 份 reference）與 `recon-investigation/references/clue-map.md` 通過 `collectLayer`、`assets.json` hash 校驗與 `checkReadPath`（`skillRoot` 內放行、根外拒絕）。
2. **離線靜態與路由自檢（無模型）**：
   - 結構一致性：frontmatter `name` 與目錄同名；`SKILL.md` 路由表與實際 `references/*.md` 雙向對齊（無死鏈、無孤兒檔）；體積符合 §2.3 上限；技術族五段與 CVE 五欄齊備。
   - 邊界禁詞檢查：掃描全產品資產，確認不含 `BLOCKED_PUBLIC_OAST_HOSTS` 公共回連網域、運行時安裝指令、writeup 外部搜尋指令，以及本倉既有題目名／專屬路由／真實位址。
   - 靜態路由覆蓋審查：以脫敏通用情境矩陣（涵蓋 8 大技術族、4 類 CVE 指紋、純會話診斷、純離線計算、過濾阻擋誤判反例）人工核對入口切分與路由唯一定位，不消耗模型 token。
3. **真實模型觀察與後續配對驗證（另行授權）**：
   - 2026-11-28 初版（`da50fef4`，4 Skill）通過 `typecheck`、`build` 與全套 61 檔／938 項確定性測試。同日 `EspressoCoffee` r7 實測觀察到 `method_index` 正常注入（3 角色各 1 次 full）、Coordinator 兩度精準點名並促成 `recon`／`domain-solver` 各成功調用 1 次 `skill`；但同時揭露 OpenCode 1.19.3 `<skill_files>` 10 檔抽樣截斷（漏列 `deserialization-and-chains.md`）且全 run 0 次 `read` 參考檔，該題未解出（17.0 分、401K tokens，屬特化 JVM `Continuation` 機制＋Solver 0 次 HTTP／callback 早收束）。
   - 2026-11-28 依 r7 發現拆出 `web-cve-playbook`（5 Skill，單 Skill ≤ 10 份參考檔並寫入契約測試）、補強 `SKILL.md` 與角色檔 `read` 參考檔指令；`npm run typecheck`、`npm run build` 與 5 組受影響契約測試（101 項）全過。參考檔讀取率與跨題解題收益仍待後續獲授權之通用 Web 題配對 run 驗證（沿用 [B §8.2](2026-10-26-design-v1-b-method-generalization-and-efficiency.md#82-路线优先级的-skill-内容增量) 防退化否決門檻）。

## 6. 已知限制與未決項

- **模型行為收益未驗證**：開源調研至今沒有靜態方法索引或技術 reference 的獨立消融數據；模型即使在首輪看見 `method_index`，仍可能忽略、漏讀 reference 或未能將其轉化為正確實驗。
- **領域範圍暫限 Web 與 Recon**：Misc、Crypto、Pwn、Reverse 不在本批範圍，待 Web 批實測後再決定是否按同一單入口＋按需短檔結構擴展。
- **CVE 時效維護**：4 份高頻 Web CVE 短檔屬靜態離線快照，隨新年度高頻 CVE 出現會逐漸過時，需於開發側定期離線增修，不引入運行時聯網更新。
- **參考檔讀取在拆檔後仍為 0（切片已實作，待行為驗證）**：`5449a20e`（拆檔＋`read` 指引）之後，EspressoCoffee r8 仍是 1 次 skill 載入、0 次成功原生 `read`。承接鏈第三步（讀參考檔）的 host 側機制已實作並通過無模型驗收——「Skill 參考檔隨載入送達」：載入後隨下次投影送達有界（≤24 KB）參考正文、compaction 後重送、`context.presented` 機械量測，見[子文件](2026-11-29-design-v1-skill-reference-delivery.md)；行為效果（方法消費是否提升）待授權 run。
- **工作簿配對腳本相容性**：若後續重啟工作簿開／關配對批次，須先從 commit `8714610` 取回配對腳本，並確認 `paired-control-product.py` 複製新增的 `web-exploitation` 與 `clue-map.md` 並在兩臂保持逐字節一致。
