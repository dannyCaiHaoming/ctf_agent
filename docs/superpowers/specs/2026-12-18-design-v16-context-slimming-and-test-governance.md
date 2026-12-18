# 上下文瘦身、文案鎖鬆綁與測試治理設計 V16

狀態（2026-12-18）：V16-1～V16-3 已離線實作並通過無模型驗收（120 檔／2,131 項）；§2 的 L3 對照基線未執行（使用者選擇先離線實作），V16-4 須另行授權；真實模型收益尚未實測。

## 1. 背景、原則與非目標

本設計承接 [V14 並發地基與 V14.1 增補](2026-12-17-design-v14-concurrency-foundation-and-intra-agent-parallelism.md) 和 [V15 OpenCode 遷移](2026-12-17-design-v15-opencode-v2-5-1-migration.md)。V15 已通過 L1 無模型驗收及 L2 真實引擎 loopback mock 探針（12/12），尚未實測遷移後的真實模型行為。量測口徑與程式依據見[宿主控制、測試鎖與上下文預算分析](../analysis/2026-12-18-host-control-test-locks-and-context-budget-analysis.md)。

V16 有三條主線。

1. **測試治理**。保留宿主行為、角色權限、安全邊界與體積限制的檢查，解除一般引導句與 Markdown 排版的綁定。
2. **共用規則與角色提示詞精簡**。宿主負責執行限制，角色保留必須主動判斷的事項、能力入口、拒絕後的處置與交接責任。
3. **Skill 按需載入**。`SKILL.md` 保留分診、共用安全規則與參考檔索引。先刪重，再將必要細節移到既有參考檔，核對實際送達量。

### 非目標

- 不換模型、provider 或 OpenCode 版本，不改公開 client、plugin、server 接線、宿主狀態機、工具、角色、權限、設定或預設值。不新增 `budget.*`、`context.*` 或流程開關。
- 不改宿主的身分綁定、隔離、去敏、預算、獨立驗證與可信提交。只有宿主可依關聯的權威回執判定 `solved`。提交結果未知時不盲目重發。
- 不全面重寫既有測試，不調高 `docs-lint`、`repo-boundaries`、工具描述或產品檔案的任何既有上限。不增刪或改名 Skill 與參考檔，不加入單題資料。
- 本文只定義實作與驗收條件，不授權啟動真實 run。

## 2. 啟動前置條件與對照設計

本設計的離線盤點與文檔審訂可先行。修改測試或產品資產前，須在未套用 V16 變更的 `b614725` 上完成以下基線並核對資料可比性。

1. 由使用者明確授權對象、環境、用途、模型／provider 與 token 預算。固定題組、模型對應、OpenCode v2.5.1、其餘 profile、時限、初始經驗狀態及計費口徑，記錄版本及有效設定。
2. 基線 A 省略下列四個 `budget` 布林開關或設為 `false`。基線 B 僅將 `allowParallelStaticAnalysis`、`allowAsyncJobs`、`allowCriticSettledOutputRead`、`allowIsolationSalvageSummary` 一起設為 `true`。兩組都省略 `staticAnalystMaxModelCalls`（啟用時預設每次執行 12 次），`minDispatchRemainingMs` 兩組保持一致。此對照只能觀察四項能力合併啟用的差異。
3. 以 `python3 -B -I tests/manual/post-fix-verify.py check <runDir> --diagnostics --format json` 逐次記錄報表與診斷 v2，保留品質標記、失敗與中止消耗。按 §6 核對對照資料，缺少授權或尚未取得可比基線時維持草案。

**2026-12-18 執行紀錄**：使用者選擇先離線實作 V16-1～V16-3；本節 L3 基線未執行，V16-4 另行授權。以下驗收僅涵蓋無模型契約與體積上限，不代表真實模型收益。

## 3. V16-1 測試分層與文案鎖鬆綁

### 3.1 必須保留的契約

- `product/opencode/opencode.json` 採 v2 `agents`、`permissions` 規則陣列及 `disabled: true`。保留角色 frontmatter 的模式、禁止固定模型、預設停用與有效權限檢查。只有 Coordinator 可用原生 `subagent`，一律背景執行。保留 `static-analyst` 預設停用與啟用條件。
- 保留 33 個受管工具的清單、公開必填／選填鍵、嚴格物件的未知鍵處理、角色專用鍵、開關與宿主准入測試。29 個專屬描述合計須在 6,000–11,264 B 內，Solver 可用的專屬描述合計不超過 6,800 B。保留其餘 4 個通用描述、`challenge.assign` 固定 608 B、`http.batch` 最多 294 B 及描述中的安全語義檢查。
- 保留狀態轉移、交付去重、預算、授權範圍、收束、隔離、驗證、提交與診斷測試。保留產品資產反洩漏、非空、體積、索引、參考檔結構與連結檢查。根目錄開發指令的測試與 `product/AGENTS.md` 分開處理。

### 3.2 逐檔處理

下表皆為 `tests/contract/` 下的檔案。P1 沿用現行有效上限，P2 才與角色改寫一起收緊。只替換依賴固定句子的檢查，保留同檔的其他行為與設定斷言。

| 測試 | 現況及處理 |
| --- | --- |
| `v9-reliability-critic-and-guidance.test.ts` | 解除 Coordinator 零筆記重派及 Critic `nextCursor` 所在行的固定措辭。保留隔離、提醒、預設未發布資源拒絕與去敏測試，另核對 V14 選用讀取範圍。 |
| `v10-stream-retry-and-tool-activity.test.ts` | 解除 Solver `## 交回`、行首和批次發布片語比對。保留串流、重試、工具活動與 profile 檢查。批次交回的回合數屬角色指引。 |
| `v11-turn-pacing-and-critic-batching.test.ts` | 解除 Critic、Solver 的段名、指定行、逐句及拉丁識別字精確集合。保留 Critic 唯讀、不執行實驗、工具權限與通用性檢查，避免以刪除定位句讓檢查空過。Critic 原上限 7,680 B。 |
| `v12-body-pacing-closure-cap-and-visibility.test.ts` | 只處理 V12-4 三角色的六條規則定位、措辭及識別字比對。保留 Critic 7,680 B 上限及 pacing、寬限、帳本、毫秒邊界、`required_checks` 等行為測試。 |
| `v14-tool-contract-matrix.test.ts` | 無角色文案鎖。完整保留工具矩陣、描述契約、角色檔非空與上限。Critic、Solver、Coordinator、Static Analyst 依次為 6,800、9,800、7,800、2,500 B。 |
| `v14-1-visibility-and-critic-reminder.test.ts` | 解除 Coordinator、Solver 兩條指定行及 `background=true`、`wait_ms` 範圍等文字比對。保留 7,800／9,800 B、開關投影與版本、零筆記提醒及時間邊界。 |
| `v14-parallel-static-analyst.test.ts`、`opencode-config.test.ts`、`mvp2-plugin-descriptions.test.ts`、`v15-opencode-v2-migration.test.ts` | 保留角色結構、權限、工具描述及 v2 遷移回歸，無須為角色改寫鬆綁。 |

P1 須逐項標明替代保障。可執行的限制由正反例覆蓋，角色工具引用依有效權限核對，安全底線及反洩漏檢查須能拒絕違規樣本。僅屬模型判斷的指引列入 P2 人工核對及 V16-4 觀察，不能用宿主拒絕測試推論模型會主動遵循。現有角色上限若集中維護，取同一檔案的最嚴值，保留非空檢查。

### 3.3 增量治理

基線有 108 份 `tests/contract/*.test.ts`，共 34,922 行。新增測試按功能歸檔，不再建立跨領域的 `vN-*.test.ts`。沿用 `eval-profile-expectations.ts` 與 `helpers/v2-plugin-test-harness.ts` 的共用方式，期望值須獨立於受測實作。只在接觸相同功能時合併等價案例，保留原失敗條件、負向樣本與邊界值。

## 4. V16-2 共用規則與角色提示詞精簡

### 4.1 檔案預算

以下按完整檔案的 UTF-8 位元組計算，含 frontmatter 與換行。角色檔位於 `product/opencode/agents/`。總量用於追蹤資產體積，各角色分屬不同會話，不能據此計算單次請求或 token 降幅。

| 檔案 | V15 實測 | V16 上限 | 核心責任 |
| --- | ---: | ---: | --- |
| `product/AGENTS.md` | 5,665 B | 3,000 B | 不可信輸入、隔離與去敏、工作簿與證據、驗證和回執權威、未知結果處置 |
| `domain-solver.md` | 9,797 B | 4,500 B | 判別實驗、早期查證、工作簿寫入、候選打包、收束與交回 |
| `coordinator.md` | 7,797 B | 4,000 B | 派發與續接、複核、獨立驗證與可信提交 |
| `recovery-critic.md` | 6,791 B | 3,500 B | 唯讀複核、批讀後交付、證據範圍、歷史與待查事項 |
| `verifier.md` | 3,039 B | 3,039 B | 維持原檔與獨立驗證職責 |
| `static-analyst.md` | 1,947 B | 2,000 B | 維持原檔、預設停用、唯讀，單列預算 |

P2 改寫前四檔，合計由 **30,050 B 降至最多 15,000 B**。加上未改動的 Verifier，共用規則與四個預設啟用角色由 **33,089 B 降至最多 18,039 B**。選用角色不計入這兩項小計。逐檔測試一律採 `0 < bytes <= 上限`，並核對上述兩項小計。

### 4.2 刪減前核對的責任邊界

| 主題 | 可刪減的重述 | 必須保留的判斷或承接位置 |
| --- | --- | --- |
| 工作簿 | Solver 的 `text/scope/test/premises[].statement` 四欄上限 300／160／200／80 | 保留精簡條目、長輸出發布為工件、拒絕後修正再送。Effect Schema 與 `experience-store.ts` 驗證長度。插件僅透傳長度不超過 400 的控制錯誤字串，超長時回通用拒絕。 |
| 低頻工具 | Solver 的 callback 參數展開、Critic 的能力例舉與 Solver 的 HTTP 長表 | 保留核對宿主開關的要求，禁止自行開埠或直接在宿主執行附件。既有 `ssrf-and-http-parsing.md` 涵蓋 callback，`source-version-and-behavior-comparison.md` 涵蓋連線重置。四個 phase 為 `connect`、`write`、`response_head`、`response_body`。`body_pacing` 由 schema 和宿主校驗，Solver 保留必要前提摘要。 |
| 派發與並行 | 舊式背景參數與等待範圍表 | 保留先宣告適用角色、使用 v2 `subagent`、依 `intake.parallel_static_analysis` 與 `state.async_jobs` 判斷、被拒不重試、靜態意見須查證。無須傳 `background=true`。 |
| Critic 抽查 | 把預設讀取限制寫成無條件禁令的句子 | 預設只讀已發布工件。僅在 `ctf_progress_read` 回報 `criticSettledOutputRead=true` 時，才可按宿主規則讀取同一 run、指定題目且正常結算的 HTTP／job 輸出。保留唯讀、去敏、分頁與證據完整性判斷。 |
| 複核與停止 | `skip_review_reason` 反例清單及重複的寬限說明 | 保留首次與再次複核條件、零筆記不算完成、處理 `warnings`、收束後停止探索並批次交回。`coordinatorNoteWarnings` 與派發提醒不阻止操作。宿主按設定在下一次模型准入檢查寬限，不保證模型在指定回合內交付。 |

後續新增宿主能力時，先核對 schema、錯誤訊息、角色可見投影及參考檔。只把必須事先知道或需要跨步判斷的資訊留在角色檔，不將內部設定鍵與個別評測反例逐項寫入。

## 5. V16-3 Skill 分診與參考檔預算

### 5.1 分診入口

八份 `product/skills/*/SKILL.md` 共 36,879 B。以十進位 5 KB（5,000 B）計，前四份超過門檻。V16 對八份均設 **2,500 B／檔** 上限，含 frontmatter。前七份須縮減，最後一份已達標。保留適用與排除條件、共用安全規則、必要的 `read` 提示及完整參考檔路由。

| Skill | V15 入口 | 既有參考檔數 | V15 參考檔合計 |
| --- | ---: | ---: | ---: |
| `web-session-diagnosis` | 7,431 B | 2 | 15,247 B |
| `recon-investigation` | 6,220 B | 1 | 4,628 B |
| `web-exploitation` | 5,429 B | 9 | 73,926 B |
| `misc-forensics-analysis` | 5,095 B | 3 | 18,281 B |
| `crypto-mathematics-analysis` | 4,417 B | 3 | 17,339 B |
| `reverse-binary-analysis` | 4,211 B | 3 | 18,815 B |
| `web-cve-playbook` | 2,617 B | 4 | 36,489 B |
| `python-runtime-diagnosis` | 1,459 B | 1 | 5,044 B |

### 5.2 參考檔與送達契約

- 保留名稱、分類、描述、參考檔清單及雙向對應，每個 Skill 最多 10 份參考檔。原有五份入口的 120 行上限與 `read` 提示檢查繼續有效。保留參考檔標題、標籤、frontmatter、內容與反洩漏檢查。實際產品完整索引與 `formatMethodIndex` 輸出的 JSON 陣列均須在 6,144 B 內。
- P3 將 10,240 B 設為全體參考檔的共同上限，保留更嚴限制。Web exploitation 與 CVE 的每檔範圍為 3,072–10,240 B。Reverse、Misc、Crypto 各三檔，每檔 3,072–8,192 B，每組合計最多 22 KiB。`clue-map.md` 最多 5,120 B，現僅餘 492 B。無空間時先整併重複內容，不機械搬移或放寬限制。
- `context.skillReferences` 是布林開關。`SKILL_REFERENCES_MAX_BYTES` 維持 **24,576 B**，計算單一 `skill_references` 區塊內所有完整檔案的正文。保留點名、未點名超限只列清單、`remaining`、去重及重新送達規則。比較改前改後各組總量及同一組測試輸入的實際送達清單，防止移文使原本可送達的檔案落到上限之外。
- 本版不實作或試跑可調上限。若後續授權資料顯示送達量確有問題，另案評估設定、校驗、投影與相容性。

## 6. 串行派單與終驗

§2 完成後依序執行 P1、P2、P3。每單獨立通過 `npm run typecheck && npm run build && npm test`，包含 `docs-lint` 與 `repo-boundaries`。不得依賴下一單修復本單失敗。

| 階段 | 派單與範圍 | 驗收 |
| --- | --- | --- |
| V16-1 | `V16-P1-RELAX-TEXT-LOCKS`，僅 §3 涉及的 `tests/contract/` 測試與共用輔助 | 以原產品檔通過，保留現行最嚴上限、負向樣本、工具矩陣與 v2 回歸，列出解除的文案鎖及替代保障。 |
| V16-2 | `V16-P2-SLIM-AGENT-PROMPTS`，§4 前四檔及對應體積契約測試 | 六檔逐一核對，前四檔合計 ≤ 15,000 B，含 Verifier ≤ 18,039 B。逐項核對角色責任與安全底線。 |
| V16-3 | `V16-P3-SKILL-ROUTER-SLIMMING`，七份超標入口、必要的既有參考檔及對應體積契約測試 | 八入口全數達標，26 份參考檔及索引符合 §5。通過 `method-index-and-prior-skills.test.ts`、`r36-refs-evidence-method-index.test.ts`、送達與反洩漏回歸。 |
| V16-4 | 另行授權的 L3 終驗，無程式改動 | 固定 §2 條件，分別比較 A 前後、B 前後。逐題列出有效配對、差異與資料缺口，不能跨組拼接或將合併效果歸因於單一改動。 |

基線與終驗均採下列口徑。

- 逐 run 列出 `solved`、終態與停止原因、`usage.observableTokens`、`availability`、`lowerBound`、`denialsByReason` 與 `skillDelivery.refsDeliveredEvents`。後者包括只列清單的事件，正文量另核對同一 run 的 `context.presented` 中 `skill_references.count` 與 `bytes`。保留原始缺值與下界，usage 不可得標為 `unavailable`，不補零、不估算或剔除失敗消耗。
- 核對 `diagnostics.quality`、`timing.coverageRatio`、`concurrency.modelPeakInFlight`、`modelAvgInFlight`、`lifecycle.byRole` 與 `termination`。Critic 筆記覆蓋率只在資料完整且派發數大於零時，以 `executionsWithNote / dispatched` 計算。另列 Solver 收束與寬限拒絕次數。
- 報表未直接提供單回合 token、通用遵循度或收束品質分數。拒絕次數亦不能直接當作拒絕率。缺少可比欄位或有效分母時列為未判定，安全或權限回歸須先修復。

## 7. 風險與結論邊界

移入參考檔的內容可能隨 Skill 一同送達，也可能因未點名而只列檔名。P3 要核對兩種情形。若必要指引變得不可見，先修正入口或保留最小提示。無模型驗收可證明受測契約與位元組預算，實際消耗、遵循情況及解出結果須等 V16-4。未取得終驗授權時，分開標示工程驗收結果與尚未驗證的模型收益。

## 8. 實作與驗收紀錄

2026-12-18 依 `multi-model-arch-dev-workflow.md` 派 Claude Opus 5.5 High 串行實作 V16-1～V16-3，主控獨立驗收；未使用回退模型，未執行 git commit／push、容器或真實模型 run。每單完成後 `npm run typecheck && npm run build && npm test` 全綠；最終為 120 檔／2,131 項，含 `docs-lint`、`repo-boundaries`、`method-index-and-prior-skills` 與 v2 遷移回歸。

### 8.1 V16-1 移除的文案鎖與替代保障

| 測試 | 移除的固定文案鎖 | 替代保障或明示邊界 |
| --- | --- | --- |
| V9 | Coordinator 零筆記重派行、Critic `nextCursor` 行片語 | 宿主提醒／去敏／預設拒絕與 V14 選用讀取測試；Coordinator 專屬 subagent 權限、Critic 唯讀與不可發布的權限及宿主拒絕測試；重派與否列 V16-4 觀察 |
| V10 | Solver `## 交回` 行首與批次發布片語 | profile 與串流／重試行為測試；Solver 的 `artifact.publish`／`recon.note` 有效權限；1–2 回合交回列 V16-4 觀察 |
| V11 | Critic／Solver 段名、指定行、逐句片語與拉丁識別字精確集合 | Critic 有效工具僅三項唯讀工具、宿主拒絕所有執行工具、文件中每個 `ctf_*` 均在權限內、Critic 3,500 B 上限；方法指引列 V16-4 觀察 |
| V12 | V12-4 三角色六條規則定位、措辭與識別字集合 | pacing／寬限／進度帳本／毫秒邊界／required_checks 行為測試；Critic 3,500 B 上限；其餘判斷列 V16-4 觀察 |
| V14.1 | Coordinator／Solver 兩條指定行與背景參數、wait_ms 範圍文字 | 開關投影、版本、零筆記提醒與時間邊界；Coordinator 專屬 subagent 且強制背景、Solver 執行工具權限、4,000／4,500 B 上限 |

V14 工具矩陣無角色文案鎖；V14 平行分析、opencode-config、工具描述與 V15 遷移測試均保留。

### 8.2 V16-2 與 V16-3 體積結果

| 檔案／群組 | V15 實測 | V16 實測 | 上限 |
| --- | ---: | ---: | ---: |
| `product/AGENTS.md` | 5,665 B | 2,958 B | 3,000 B |
| `domain-solver.md` | 9,797 B | 4,144 B | 4,500 B |
| `coordinator.md` | 7,797 B | 3,948 B | 4,000 B |
| `recovery-critic.md` | 6,791 B | 3,148 B | 3,500 B |
| 上述四檔合計 | 30,050 B | 14,198 B | 15,000 B |
| 加 Verifier（3,039 B） | 33,089 B | 17,237 B | 18,039 B |
| 八份 `SKILL.md` | 36,879 B | 18,194 B | 每檔 2,500 B（最大 2,466 B） |
| 26 份參考檔 | 189,769 B | 192,965 B | 每檔 10,240 B（既有更嚴限制保留） |

`method_index` 維持 4,002 B（上限 6,144 B）；static-analyst 維持 1,947 B（上限 2,000 B）。Skill 名稱、參考檔數量與雙向連結不變；web-session 與 clue-map 的必要細節移入既有參考檔，其餘入口以刪重與壓縮為主。

### 8.3 未執行範圍

§2 的 L3 對照基線（基線 A／B）與 V16-4 終驗均未執行；本節只證明無模型契約、安全邊界與體積上限，不代表真實模型遵循度、token 消耗或解出率有任何變化。
