# Web Dynamic Knowledge Guidance & Closure-to-Critic Discipline V5：線上 Web 技術棧知識候選引導與首輪 Closure 審查閉環設計

狀態（2026-12-14）：V5 已提交 `ec5972c` 並完成 `cutter`／`speed-web2` 授權 L3 並發實測（`speed-web2` 翻正 SOLVED `719s`、`cutter` 未解惟實證 V5-1 3/3 送達與 V4 Phase B 隔離）。

本文件承接 [自主求解能力增強 V1](2026-12-13-design-v1-autonomous-solving-capability-enhancement.md)、[Capability Activation & Reliability V3](2026-12-13-design-v3-capability-activation-and-reliability.md) 與 [Delivery & Empirical Verification Redesign V4](2026-12-14-design-v4-delivery-and-empirical-verification.md)，針對 2026-12-14 授權並發實跑 `cutter` 與 `speed-web2`（批次 `eval-v4-web-20261214-cutter-web2`，`HEAD=57b213b`，`0/2 SOLVED`）暴露的**中段探索瓶頸**，以最小、確定性、零過擬合的宿主工程與提示對齊補齊兩項關鍵缺口：

1. **V5-1（線上 Web 技術棧動態知識候選引導）**：對齊 V3 Phase 2 離線知識候選的設計哲學（純建議性 `advisory: true`、白名單閉集原因碼、零單題規則、零自然語言解析、新增資料流零原文／憑據留存、嚴格 `<= 1,536` UTF-8 bytes 有界截斷），將宿主知識候選引導延伸至 `challenge.target !== null` 的線上 Web 目標（由唯讀材料檔特徵＋受管 HTTP 最終回應頭與連線重設事件觸發），補上線上 Web 題 `skillCalls=0` 時參考檔送達盲區。
2. **V5-2（首輪無候選 Closure 審查閉環與 `connection reset` 誤判防護）**：於 `ControlService.decisionFacts(e)` 與插件 `DecisionFacts`／`decisionLine()` 新增確定性布林欄位 `criticReviewRecommended`（渲染為 `, critic_review_recommended=true`），並於 `challenge.assign` 附加非阻斷 `warnings`（僅於工作簿可用且首輪 `stagnation`／`turn_model_calls` closure 無候選、未進 `time_reserve`、目標可達時觸發）；同步對齊 `coordinator.md` 與 `recovery-critic.md`，並明訂特定請求的 `connection reset` 不等於 `target_unreachable`。

所有改造嚴格遵守倉庫不變量：不新增工具、**不修改 `apps/opencode-plugin/src/index.ts` 中任何工具說明文字（`descriptions` 位元組維持 `10,961 / 11,264` B 與 `domain-solver` `6,759 / 6,800` B 完全不變；僅擴充 `DecisionFacts` 與 `decisionLine()` 渲染）**、不強制注入參考檔正文、不改寫既有 `offline-knowledge-guidance.ts` 的離線三 Skill 契約、不調高任何契約或 lint 基線。

## 1. 基線事實與實測根因（HEAD `57b213b`）

### 1.1 `eval-v4-web-20261214-cutter-web2` 結構化審計證據

- **已證實排除的瓶頸**：兩題均未再發生 7–16 分鐘上游 API 卡死（最長單次 `146.8s`／`56.9s`、0 逾時、0 斷流、2/2 `usage: reported`）；`workspace.list` 與 `http.request: header` 拒絕雙歸零；job 消耗均僅 `5 / 16`；零殘留容器。兩題 `packagesPublished = 0`，均卡在**中段探索與路線轉向**，尚未進入 V4 後段打包／驗證鏈。
- **三項實證中段根因**：
  1. **線上 Web 題完全缺乏宿主知識候選保底**：兩題 `skillCalls = 0`、`refReads = 0`。`cutter` 全程未送達 `web-cve-playbook/cve-python-php.md` 與 `web-exploitation/file-upload-and-path.md`（僅送了無關的 `template-and-expression.md`）；`speed-web2` 首輪盲送 SQLi／SSTI／JWT，次輪 Critic `redirect` 後仍漏送 `web-exploitation/build-config-and-supply-chain.md`。根本原因是 V3 Phase 2 的 `offline-knowledge-guidance.ts` 只覆蓋 `target === null` 的離線三 Skill。
  2. **首輪 `turn_model_calls` closure 跳過 Critic（`anomalyZeroCritic: true`）**：`cutter` 在第 24 次呼叫觸發 `turn_model_calls` closure 且無候選時，因現行 `coordinator.md` 僅在「有 `unreviewed_refutations > 0` 或 `closures_since_review >= 2`」時要求派 Critic，Coordinator 直接續接同一個停滯的 Solver 會話（`recovery-critic: 0`），直至 18 分鐘剩 2 分鐘才以時間不足跳過 Critic 停止。
  3. **`connection reset` 被誤當全站不可達**：`speed-web2` 在尚餘 6.6 分鐘、11 個 job、610K tokens 時，因次輪出現 10 次 `denied: connection reset`（16 筆未回應跳數，而宿主並未標記 `target_unreachable`），Coordinator 即以「確認不可達」提前 `stop_and_report`。

## 2. V5 設計規格

### 2.1 V5-1：線上 Web 技術棧動態知識候選引導

#### 2.1.1 獨立模組、安全讀取邊界與白名單（`apps/launcher/src/web-knowledge-guidance.ts`）

- **與離線模組職責分離**：新建 `apps/launcher/src/web-knowledge-guidance.ts`，不修改 `offline-knowledge-guidance.ts` 的 `OFFLINE_GUIDANCE_SKILLS` 邊界與既有 18 項契約測試。
- **觸發前置條件**：
  1. 僅對 `challenge.target !== null` 的線上目標題生效（離線題 `target === null` 永遠回傳 `undefined`）。
  2. 受 `settings.methodIndex && webKnowledgeGuidanceEnabled(context)` 控制（於 `releaseProfile.ts` 與 `config/release-profile.schema.json` 新增可選布林 `context.webKnowledgeGuidance?: boolean`，預設 `true`；與 `offlineKnowledgeGuidance` 相同，不改變 `effectiveContext(undefined)` 既有形狀，顯式設 `false` 或 `methodIndex: false` 時關閉；非法非布林值以 `invalid context settings` 拒絕）。
- **新增資料流之嚴格零原文／零憑據邊界（明確限定作用範圍）**：
  - 本保證適用於 **V5 新增的所有資料流**（`webMaterialSignalCache`、`webHttpSignals`、`web_knowledge_candidates`、`recommended_skill_refs`、`webKnowledgeCandidates`、例外訊息與 `context.presented`／`assign` 審計摘要），不宣稱修改既有 `http.request` 回傳給模型的 `response.headers`。
  - 靜態材料探測的檔案系統安全邊界：
    - 僅檢查 `challenge.materials` 前 `16` 個條目，單檔僅讀前綴 `<= 8 KiB`（ZIP 檔另讀尾部 `<= 8 KiB` 中央目錄區）；**絕不解壓**。
    - 路徑與開啟安全邊界（同 `artifact-tools.ts:20` 假設）：以宿主固定且唯讀的 `materialsDir` 祖先目錄為可信前提；逐段拒絕逃逸路徑後，以 `fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)` 開啟末端檔案（`O_NOFOLLOW` 防護末端 symlink 穿越、`O_NONBLOCK` 避免 FIFO／特殊檔在 `stat()` 前阻塞），再以 `handle.stat()` 驗證 `isFile()`；遇 `ELOOP`、非普通檔、權限或讀取錯誤即對該單檔 fail-closed 跳過（0 命中、不拋出含路徑／原文之例外、不中斷投影）。
    - ZIP 尾部 `<= 8 KiB` 掃描對畸形、截斷或無法解析的結構採有界靜默跳過（單純搜尋合法標準 ASCII 檔名標記，永不無界配置、永不解壓、永不拋錯）。
- **允許建議的 Web Skill 白名單（固定順序 `WEB_GUIDANCE_SKILLS`）**：
  1. `web-cve-playbook`
  2. `web-exploitation`
  3. `python-runtime-diagnosis`
  4. `web-session-diagnosis`
  - 每條候選 `ref` 均以實際已安裝的 `InstalledSkill[]` 交集過濾；未安裝之 Skill 或 ref 絕不出現在輸出中。
- **閉集原因碼（`WEB_REASON_CODES`）與確定性通用映射（零題名、零單題特徵）**：

| 來源層 | 閉集原因碼 | 客觀判準（嚴格通用、僅寫入閉集原因碼，新增資料流零原文留存） | 建議 Skill／Ref（受已安裝白名單過濾） |
| --- | --- | --- | --- |
| 靜態材料（`O_NOFOLLOW` 唯讀前綴 `<= 8 KiB`／ZIP 尾 `<= 8 KiB`） | `material_jvm_stack` | 檔名／ZIP 目錄含 `.jar`、`.war`、`.java`、`pom.xml`、`build.gradle`、`build.gradle.kts` | `web-cve-playbook/cve-java-jvm`、`web-exploitation/deserialization-and-chains` |
| 靜態材料 | `material_python_web` | 檔名／ZIP 目錄含 `requirements.txt`、`pyproject.toml`、`Pipfile`、`wsgi.py`、`asgi.py`、`manage.py`，或 `.py` 檔案前綴含標準 WSGI／ASGI 框架匯入（`flask`、`django`、`fastapi`、`werkzeug`、`gunicorn`、`uvicorn`、`tornado`、`aiohttp`、`bottle`、`sanic`） | `web-cve-playbook/cve-python-php`、`python-runtime-diagnosis/runtime-boundaries`、`web-exploitation/file-upload-and-path` |
| 靜態材料 | `material_php_web` | 檔名／ZIP 目錄含 `.php`、`composer.json` | `web-cve-playbook/cve-python-php`、`web-exploitation/file-upload-and-path` |
| 靜態材料 | `material_js_node_web` | 檔名／ZIP 目錄含 `package.json`、`package-lock.json`、`yarn.lock`、`pnpm-lock.yaml`，或 `.js`/`.mjs`/`.cjs`/`.ts` 前綴含標準 Node Web 框架（`express`、`koa`、`fastify`、`next`、`nuxt`、`ejs`、`pug`、`handlebars`） | `web-cve-playbook/cve-js-node`、`web-exploitation/node-and-client-side`、`web-exploitation/build-config-and-supply-chain` |
| 靜態材料 | `material_build_or_config` | 檔名／ZIP 目錄含 `Dockerfile`、`docker-compose.yml`、`docker-compose.yaml`、`compose.yml`、`compose.yaml`、`gunicorn.conf.py`、`uwsgi.ini`、`supervisord.conf`、`settings.py`、`config.json`、`application.yml`、`application.yaml`、`application.properties` | `web-exploitation/build-config-and-supply-chain` |
| 靜態材料 | `material_proxy_config` | 檔名／ZIP 目錄含 `nginx.conf`、`httpd.conf`、`haproxy.cfg`、`Caddyfile`、`traefik.yml` | `web-cve-playbook/cve-http-proxy-auth`、`web-exploitation/ssrf-and-http-parsing` |
| 受管 HTTP 最終回應頭（`adapter.request` 成功返回之 `response.headers`） | `http_header_jvm_web` | `server` 含 `tomcat`/`jetty`/`undertow`/`wildfly`/`jboss`/`glassfish`/`netty`/`coyote`，或 `x-powered-by` 含 `servlet`/`jsp`/`jsf`，或 `set-cookie` cookie 名稱含 `jsessionid` | `web-cve-playbook/cve-java-jvm`、`web-exploitation/deserialization-and-chains` |
| 受管 HTTP 最終回應頭 | `http_header_python_web` | `server` 含 `werkzeug`/`gunicorn`/`uvicorn`/`hypercorn`/`daphne`/`tornado`/`waitress`/`twisted`/`python/` | `web-cve-playbook/cve-python-php`、`python-runtime-diagnosis/runtime-boundaries`、`web-exploitation/file-upload-and-path` |
| 受管 HTTP 最終回應頭 | `http_header_php_web` | `x-powered-by` 含 `php` 或 `set-cookie` cookie 名稱含 `phpsessid` | `web-cve-playbook/cve-python-php`、`web-exploitation/file-upload-and-path` |
| 受管 HTTP 最終回應頭 | `http_header_js_node_web` | `x-powered-by` 含 `express`/`next.js`/`nuxt`/`koa`/`fastify`，或 `set-cookie` cookie 名稱含 `connect.sid` | `web-cve-playbook/cve-js-node`、`web-exploitation/node-and-client-side`、`web-exploitation/build-config-and-supply-chain` |
| 受管 HTTP 最終回應頭 | `http_header_proxy` | `server` 含 `nginx`/`openresty`/`envoy`/`haproxy`/`caddy`/`apache`/`varnish`/`traefik`，或存在 `via` 標頭 | `web-cve-playbook/cve-http-proxy-auth`、`web-exploitation/ssrf-and-http-parsing` |
| 受管 HTTP 最終回應頭 | `http_header_jwt_auth` | `www-authenticate` 含 `bearer`，或 `set-cookie` 任一值符合 3 段標準 JWT 形狀（`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*`；僅做形狀判定，不留存值） | `web-exploitation/auth-jwt-and-access` |
| 受管 HTTP 最終回應頭 | `http_header_xml` | `content-type` 含 `application/xml`、`text/xml` 或 `+xml`（排除 `image/svg+xml`） | `web-exploitation/xxe-and-xml-parsers` |
| 受管 HTTP 傳輸拒絕（僅 `HttpRefused.code === 'connection reset'`） | `http_connection_reset` | 單題累計受管 HTTP `connection reset` 次數 `>= 2`（涵蓋 `http.request` 與 `http.batch` 子項；不含中止／取消／清理錯誤） | `web-session-diagnosis/input-to-observable-effect` |

- **單題與多題嚴格 `<= 1,536` UTF-8 bytes 確定性截斷契約**：
  - **單題區塊 `WebKnowledgeBlock`**（用於 Coordinator `intake.challenges[i]`、Solver 投影與 `progress.read`）：
    - 結構：`{ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: [{ skill, refs, reasons, sources }] }`，其中 `sources` 僅為固定枚舉子集 `Array<'material' | 'http_header' | 'http_transport'>`；最小合法候選必含 `refs.length >= 1 && reasons.length >= 1`。
    - `fitWebKnowledgeBlock(block)` 嚴格保證 `Buffer.byteLength(JSON.stringify(block), 'utf8') <= 1536`：依序由尾端候選向前裁剪（1）多餘 `sources`（保留 `>= 1`）→（2）多餘 `reasons`（保留 `>= 1`）→（3）多餘 `refs`（保留 `>= 1`）→（4）整條尾部候選；若 `candidates` 被裁空則回傳 `undefined`（完全省略欄位）。
  - **Critic 多題彙總區塊 `CriticWebKnowledgeBlock`**（用於 `recovery-critic` 頂層投影，位於 Critic 12K 工作簿字元上限之外）：
    - 結構：`{ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, challenges: Array<{ challenge: string; candidates: WebKnowledgeCandidate[] }> }`（整份多題只共享一次 `advisory` 與 `note` 包裝，不重複序列化）。
    - `fitCriticWebKnowledgeBlock(entries)` 嚴格保證整個多題物件 `Buffer.byteLength(JSON.stringify(block), 'utf8') <= 1536`：先依 `challenges` 尾部向前輪轉裁剪（1）多餘 `sources`（保留 `>= 1`）→（2）多餘 `reasons`（保留 `>= 1`）→（3）多餘 `refs`（保留 `>= 1`）→（4）尾部候選 →（5）尾部空／超界 `challenge` 條目；若全部裁空（含極端長題目 ID 致單筆亦超界）則回傳 `undefined`（完全省略欄位）。
  - **原始審計摘要 vs 衍生統計分離**：
    - `summarizeWebCandidateAudit(blocks)` 產出 `context.presented` 原始審計用白名單物件 `{ count, skills, refs, reasons }`（`refs` 為 `<skill>/<ref>` 鍵）。
    - 另提供純函式 `summarizeWebKnowledgeLifecycle(audit, installedSkills)` 供批次腳本做衍生統計（與 `offline-knowledge-guidance.ts` 之 `summarizeKnowledgeLifecycle` 各自獨立，不改變離線統計口徑）。

#### 2.1.2 HTTP 觀測語義與 `ControlService` 版本／Delta 一致性契約

- **HTTP 觀測確切時機與邊界**：
  - `http.request`：在 `adapter.request(...)` 成功回傳最終回應（L2622 之後）呼叫 `observeWebHttpHeaders(challengeId, response.headers)`（僅觀測最終回傳之 `response.headers`，不額外掛鉤重導向中間跳之標頭）；在 `catch` 分支且 `!operation.controller.signal.aborted && error instanceof HttpRefused && error.code === 'connection reset'` 時遞增 `connectionResets`（`>= 2` 寫入 `http_connection_reset`；中止／逾時／取消／清理錯誤絕不計入）。
  - `http.batch`：每個子項於成功回傳最終回應（L2651 之後）呼叫 `observeWebHttpHeaders(challengeId, response.headers)`；每個子項於 `catch` 分支（在 `!operation.controller.signal.aborted` 下）遇 `error instanceof HttpRefused && error.code === 'connection reset'` 時遞增 `connectionResets`。
- **所有投影入口的版本雜湊與 Delta 重建一致性（空集一律完全省略，既有測試零變動）**：
  1. **Coordinator（區分兩條投影路徑）**：每題 `intake.challenges[i]` 在非空時附帶 `web_knowledge_candidates`（經 `fitWebKnowledgeBlock`）並納入 `intakeHash = digest(intake)`。一旦受管 HTTP 觀測到新原因碼致 `intakeHash` 變化：
     - **工作簿路徑（`prepareCoordinatorContext`）**：存在可用 `base` 且（工作簿未變或可產出 `workbook` delta）時以 `mode: 'delta'` 送出最新 `intake`；無可用 `base`、`compacting` 或工作簿需全量重建時以 `mode: 'full'` 送出最新 `intake`（並寫入 `context.presented` 審計）。
     - **無工作簿路徑（`prepareReferenceContext`，`control-service.ts:1577–1584`）**：`intake` 雜湊直接納入 `version`，版本變化時必然以 `mode: 'full'` 送出最新 `intake`（不強求 delta）。
  2. **Recovery Critic（`prepareCoordinatorContext`，`binding.role === 'recovery-critic'`）**：
     - 由活躍題目彙總 `criticWeb = fitCriticWebKnowledgeBlock(...)`，計算 `webHash = criticWeb ? digest(criticWeb) : undefined`。
     - `coordinatorBases` 同步保存 `webHash?: string`；`version` 納入 `webHash`（僅在非空時）。
     - Delta 一致性：`webChanged = !!base && base.webHash !== webHash`；若 `webChanged && !criticWeb`（防禦性非單調退回），強制退回 `mode: 'full'`；否則 `isDelta = !!base && (workbookChanged ? !!delta : (intakeChanged || webChanged))`，且當 `isDelta && webChanged && criticWeb` 時於 delta 明確攜帶 `web_knowledge_candidates: criticWeb`，保證從 `base` 合併 delta 後與 `full` 狀態 100% 一致。
     - Critic 的 12K 工作簿預算（`workbook.chars <= 12000` 字元）與 `web_knowledge_candidates`（`<= 1,536` UTF-8 bytes）獨立計算與驗收。
  3. **Domain Solver（`prepareContext`，`binding.role === 'domain-solver'`）**：
     - 計算該題 `webBlock = await this.webCandidates(challenge)` 與 `webHash = webBlock ? digest(webBlock) : undefined`。
     - `contextBases` 同步保存 `webHash?: string`；`version` 納入 `webHash`（僅在非空時）。
     - Delta 一致性：若 `base` 存在且 `base.webHash !== webHash`，當 `webBlock` 存在時直接於 delta payload 附加 `web_knowledge_candidates: webBlock`（並寫入 `context.presented` 審計）；若 `webBlock` 不存在（防禦性非單調退回），強制 `mode: 'full'`。壓縮重建（`compacting`）與首次完整投影均完整攜帶 `web_knowledge_candidates`，確保版本與可見狀態完全對齊。
  4. **`challenge.assign`（`role === 'domain-solver'`）**：
     - 僅當 `this.contextSettings().skillReferences === true && this.webGuidanceOn()` 且該題有非空 `web_knowledge_candidates` 時，將候選 `<skill>/<ref>.md` 減去該題在最新適用 `redirect` 後已於 `context.presented` 送達之 `deliveredFiles`，若差集非空，附加 `recommended_skill_refs: string[]`（最多 8 筆，格式 `<skill>/<ref>.md`）；`skillReferences: false` 或差集為空時完全省略。
  5. **`progress.read`**：當任一題有非空 `web_knowledge_candidates` 時，附加 `webKnowledgeCandidates: Record<string, WebKnowledgeBlock>`（空集省略）。
  6. **`progress-ledger.ts` 審計投影**：維持 `assign` 與 `context.presented` 的既有白名單格式不外洩任何動態原文（`assign` 審計 detail 若含 `recommended_skill_refs` 或 `warnings`，僅記錄於原始 `control-audit.json`，`progress-ledger.ts` 維持原固定白名單欄位）。

### 2.2 V5-2：首輪無候選 Closure 審查閉環與 `connection reset` 誤判防護

#### 2.2.1 宿主確定性訊號、無工作簿退化語義與插件渲染

- **單一純判定函式 `criticReviewRecommended(challengeId, now)`（`control-service.ts`）**：
  - **無工作簿／無 store 時的明確退化契約**：當 `!this.options.experienceStore || !this.contextSettings().workbook` 時，工作簿候選狀態不可得且 `recovery-critic` 無法取得工作簿視圖（`control-service.ts:1680` 回傳 `{}`），故本函式**一律回傳 `false`**（與 `hasCandidateOrPackageForChallenge` L2201／`challengeTimeReserve` L2213 之保守語義一致，絕不發出自相矛盾的建議）。
  - 當工作簿可用時，同時滿足以下全部條件才回傳 `true`：
    1. `closuresSinceReview >= 1`（沿用既有 `decisionFacts`／`progress-ledger` 口徑：自最近一次適用該題的 Critic note 或 `proposed` 候選以來，至少有 1 次非 `time_reserve` 的 `stagnation` 或 `turn_model_calls` closure）；
    2. 該題尚無已發布 `package` 且工作簿當前無活躍 `proposed` candidate；
    3. 該題當前未進入 `time_reserve`（`!this.challengeTimeReserve(challengeId, now)?.active`；未配置 `solverClosureReserveMs` 時 `challengeTimeReserve` 為 `undefined`，視為未進入）；
    4. 該題目標未被標記為不可達（`!this.reachability.fact(challengeId)`）。
- **兩個宿主出口＋插件唯讀事實渲染**：
  1. **`ControlService.decisionFacts(e)` ＋ `apps/opencode-plugin/src/index.ts`（L19–22）**：
     - `decisionFacts(e)` 在 `criticReviewRecommended(e.challengeId, now) === true` 時附加 `criticReviewRecommended: true`（否則省略）。
     - `apps/opencode-plugin/src/index.ts` 的 `DecisionFacts` 型別新增 `criticReviewRecommended?: boolean`，`decisionLine(f)` 於 `f.criticReviewRecommended === true` 時附加 `, critic_review_recommended=true`（為 `false`／省略時輸出逐字元不變；**零改動任何 `descriptions` 工具說明文字**）。
  2. **`challenge.assign({ role: 'domain-solver', challenge })` 非阻斷 `warnings`**：
     - 當 `criticReviewRecommended(challenge, Date.now()) === true` 時，不拒絕派單，於回傳物件附加非阻斷 `warnings: string[]`（`${challenge}: closures_since_review=${n} with no candidate and no recovery-critic review since closure — dispatch recovery-critic (0 jobs, read-only) before continuing the same domain-solver route`），並寫入 `assign` 審計 detail。
     - 條件不成立時完全省略 `warnings`，確保 `r21-rpc-keepalive-and-decision-hints.test.ts` L197–202 等既有無 closure 測試回應形狀 100% 不變。
- **保護既有 `skip_review_reason` 語義**：`coordinatorNoteWarnings` 維持既有 `note.skip_review_reason === undefined` 守衛不變。

#### 2.2.2 產品角色提示詞對齊（`product/opencode/agents/{coordinator,recovery-critic}.md`）

- **`product/opencode/agents/coordinator.md`**：
  - **§分派（`solver closure`）**：更新為「`stagnation` 或 `turn_model_calls` 交回且無候選（`closures_since_review >= 1` 或 `critic_review_recommended=true`）時，只要尚未進入 `time_reserve`，優先先派 0-job 唯讀 `recovery-critic` 盤點前提、搜索範圍與未送達參考檔，再決定續接或 `redirect`，不原樣續派同一 Solver」。
  - **§分派（參考檔依證據點名）**：補充「宿主於 `intake`、`progress.read` 或 `challenge.assign` 提供 `offline_knowledge_candidates`、`web_knowledge_candidates` 或 `recommended_skill_refs` 時，視為客觀技術棧／材料證據，於 `task` 點名對應 `skill/ref.md`（未送達者優先）」。
  - **§停止前**：補充「特定請求觸發的 `connection reset` 不等於 `target_unreachable`；宿主未標記 `target_unreachable` 且尚有剩餘時間時，不單憑 `connection reset` 判定全站不可達提前停止，先以最小健康請求確認目標仍存活或派 `recovery-critic` 評估」。
- **`product/opencode/agents/recovery-critic.md`**：
  - **§輸入／§判斷方法**：補充「若宿主注入 `web_knowledge_candidates`（或 `offline_knowledge_candidates`），比對其建議 `skill/ref.md` 與工作簿已送達參考檔，未送達之高相關檔名納入 `redirect` 的 `required_checks` 並請 Coordinator 點名補送」。
- **零過擬合與衛生檢查**：僅用通用工程詞彙，不含任何題名或單題解法，嚴守 `repo-boundaries.test.ts` 與 `opencode-config.test.ts`。

## 3. 嚴格串行派單切分與驗證計畫

依工作流 §2.2 將純工程實作與 `product/` 檔案分離，採 **派單 1 → 派單 2 串行交接**（先確保宿主與插件契約全綠，再落地引用新欄位的產品角色提示詞，全程零紅燈）：

| 派單 | 範圍與完整檔案清單 | 核心驗證（L1／L2） |
| --- | --- | --- |
| **派單 1（`V5-P1-HOST-WEB-GUIDANCE`，純工程、零 `product/` 修改）** | 新建：`apps/launcher/src/web-knowledge-guidance.ts`、`tests/contract/v5-web-knowledge-and-closure-critic.test.ts`；修改：`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、`apps/launcher/src/control-service.ts`、`apps/opencode-plugin/src/index.ts`（**僅** `DecisionFacts` 與 `decisionLine()`，零工具說明改動）；核對並必要時同步受影響既有契約測試：`tests/contract/model-reliability.test.ts`（L83 補 `webKnowledgeGuidance`）、`tests/contract/r21-rpc-keepalive-and-decision-hints.test.ts`（L197–202）、`tests/contract/r35-critic-signals-and-deser-ref.test.ts`（L46–72）、`tests/contract/solver-stagnation-closure.test.ts`（L306–378）、`tests/contract/role-review-closure.test.ts`（L199–233）、`tests/contract/r32-time-reserve-and-redirect-warnings.test.ts`（L212–222）。 | `typecheck`、`build`、全套 `npm test`（含 `v5-web-knowledge-and-closure-critic`、`offline-knowledge-guidance`、`mvp2-plugin-descriptions` 零位元組變動、`docs-lint`、`repo-boundaries`）。 |
| **派單 2（`V5-P2-PRODUCT-PROMPTS`，純產品提示對齊）** | 修改：`product/opencode/agents/coordinator.md`、`product/opencode/agents/recovery-critic.md`；核對 `tests/contract/opencode-config.test.ts`、`tests/contract/repo-boundaries.test.ts`、`tests/contract/docs-lint.test.ts`（無基線調高）。 | `typecheck`、`build`、全套 `npm test`＋L2 真實 OpenCode `1.19.3` `tests/manual/model-reliability-check.mts --json`（7/7 零回歸）。 |

## 4. 驗收層次與誠實邊界

- **L1（無模型確定性契約）**：新建 `tests/contract/v5-web-knowledge-and-closure-critic.test.ts` 覆蓋：
  1. `web-knowledge-guidance` 全閉集規則（靜態材料 6 類含 ZIP 尾端免解壓檢測＋畸形／截斷 ZIP 有界跳過＋`O_NOFOLLOW` symlink 拒絕＋`target === null` 恆不觸發＋HTTP 最終回應頭 7 類＋`connection reset >= 2` 觸發與 `1` 次／中止取消錯誤不觸發＋JWT 形狀判定不洩值＋單題 `fitWebKnowledgeBlock <= 1,536` B 與 Critic 多題 `fitCriticWebKnowledgeBlock <= 1,536` B 含極端超界裁空省略＋已安裝 Skill 白名單過濾）；
  2. `ControlService` 整合與版本／Delta 一致性（Coordinator 工作簿路徑於有可用 `base` 時推播 `intake` delta、無 `base` 或 `prepareReferenceContext` 無工作簿路徑於 `intake` 變更時推播 `full`；Critic 完整投影與 delta 重建一致性＋獨立斷言 `workbook.chars <= 12000` 與 `web_knowledge_candidates <= 1536` UTF-8 bytes；Solver 完整／delta／compacting 重建一致性；`challenge.assign` `recommended_skill_refs` 過濾已送達檔且 `skillReferences: false` 時省略；`progress.read` `webKnowledgeCandidates`；`context.webKnowledgeGuidance: false` 與 `methodIndex: false` 雙關閉守衛；新增資料流與 `context.presented` 審計零 header／cookie／JWT 原文外洩）；
  3. `V5-2` Closure-to-Critic 契約（`turn_model_calls` 與 `stagnation` 首次無候選 closure 觸發 `decisionFacts.criticReviewRecommended=true`、插件 `decisionLine()` 渲染 `critic_review_recommended=true` 與 `challenge.assign` 非阻斷 `warnings`；無 `experienceStore`／`workbook: false`／有 `proposed` 候選／已打包／已進 `time_reserve`／目標不可達／已有新 Critic note 七種負例皆不誤觸發）。
- **L2（真實本地執行期，零真實模型）**：`tests/manual/model-reliability-check.mts --json`（7/7 零回歸）。
- **L3（真實 DeepSeek V4.1 線上 Web 授權實測，見 §5）**：已於 `HEAD=ec5972c` 完成 `cutter` 與 `speed-web2` 並發實跑（`1/2 SOLVED`）。

## 5. 授權 L3 線上 Web 實測結果（`HEAD=ec5972c`）

- **批次與條件**：`eval-v5-web-20261214-cutter-web2`（`cutter`、`speed-web2` 並發 `parallel=2`、`local-docker`、`--experience-db isolated`、`volcano-plan/volcengine/deepseek-v4.1-flash`、`eval-baseline` 單題 `20m / 120 calls / 16 jobs / 800K tok / closure=24` ＋ `180s/90s/r=1`、`maxChildReliabilityStops=2`、`requireVerification=false`、`webKnowledgeGuidance=true`）；全部容器乾淨回收。

| 題目 | 結果 | 耗時 | 呼叫（Coord/Solver/Critic） | 已觀測 Tokens | Jobs | HTTP（成功/未回） | `web_knowledge_candidates` | 實際送達參考檔 | `childIsolatedStops` |
| --- | --- | ---: | --- | ---: | ---: | --- | --- | --- | ---: |
| **`speed-web2`** | **SOLVED**（`oracle-first`） | `719s`（12.0m） | `58`（11/44/3） | `188,758` | `6` | `54 / 0` | `0`（無標準技術棧頭） | `0`（無盲猜錯檔） | `0` |
| **`cutter`** | 未解 | `1,195s`（19.9m） | `55`（12/43/0） | `184,293` | `11` | `51 / 0` | 命中 `http_header_python_web`（`t=62.7s` Solver delta、`t=864.4s` Coord delta） | 3/3 精準送達（`runtime-boundaries`、`cve-python-php`、`file-upload-and-path`，於 `t=882.3s`） | `1`（#27 `180.4s` 超時隔離未殺全 run） |

### 5.1 實證成果與新定位的結構缺口

1. **三項機制均獲真實 L3 實證**：
   - **V5-2**：`speed-web2` 於 `seq=255` 觸發首輪 `turn_model_calls` closure 後，Coordinator 企圖於 `seq=352` 直接續派 Solver 遭 `challenge.assign` 非阻斷 `warnings` 提醒，隨即改派 `recovery-critic`（`seq=389`）後於第 2 輪一次打包並以 `oracle-first` 正式 **SOLVED**（打破過去 4 輪未解）。
   - **V5-1**：`cutter` 於 `t=62.7s` 首次 HTTP 即精準命中 `http_header_python_web` 並於次輪全數送達 3 份對題 Python 參考檔（對比 V4 的 0/3）。
   - **V4 Phase B**：`cutter` Solver #1 遇單筆 `180.4s` `model_request_timeout` 時觸發 `childIsolatedStops=1` 單獨隔離子會話、保留主會話與 HTTP 訊號並成功續派 Solver #2。
2. **新定位之 `cutter` 三層結構缺口（非單純小修補可解）**：
   - `solverClosureAfterModelCalls=24` 只計呼叫次數、不計單輪牆鐘：長思考呼叫（`35s–136s`）讓 23 次呼叫吃掉 `14.4` 分鐘（72% 總預算）卻尚未觸發 closure；
   - Solver #1 前 14.4 分鐘寫入 `0` 條工作簿紀錄，遭 `model_request_timeout` 硬中斷隔離後工作簿為空，即使立即派 Critic 亦缺乏可審查事實；
   - 雖然 `t=62.7s` 即偵測出 `http_header_python_web`，但 `skillCalls=0` 使 3 份參考檔延至 `t=882.3s`（僅餘 5 分鐘）才透過下輪 `dispatch` 送達。
3. **未覆蓋邊界**：`MHGA`、`speed-web4` 與歷史 5 道已解 Web 題回歸尚未授權實測。
