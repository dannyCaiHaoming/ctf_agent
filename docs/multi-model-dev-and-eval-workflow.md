# 多模型協作開發與實驗跑題工作流手冊

> 定位：本手冊記錄本倉庫「架構調整／流程迭代 → 契約驗收 → 實驗模式跑題驗證 → 解決後成效校驗」的多模型分工、授權與獨立審計邊界、版本快照鎖定、並發與開發隔離及離線核對 SOP。本文件屬開發工程手冊，**永不注入產品運行上下文**。
>
> **職責切分**：本手冊管「**含實驗跑題循環的何時核對、誰能放行、怎麼隔離**」；純代碼／程式架構優化（無跑題循環、Opus 5.5 High 優先實作與安全攔截回退 Gemini Neon）見 [多模型架構優化與實作開發工作流手冊](multi-model-arch-dev-workflow.md)；具體失敗模式目錄（`P1–P11`）、結構化訊號定義與誤判案例見 [未解題診斷與能力缺口復盤手冊](unsolved-challenge-diagnosis-playbook.md)，三份手冊互指而不重複維護。

## 1. 角色與模型分工（T3 Code `delegate_task`）

| 階段 | 建議模型／Provider | `target` 參數範例 | 職責邊界 |
| --- | --- | --- | --- |
| **主控分析、方案起草與收口** | Gemini 4 Neon（主會話；備援：DeepSeek V4.1 Flash High，見下一行） | `antigravity` / `gemini-4-neon`（`thought_level: "high"`） | 讀取結構化指標、對照 `docs/superpowers/analysis/` 開源研究、起草設計與反證預期、收斂審計意見、獨立執行解決後成效校驗與收尾；遇**服務故障或容量受限**時可降級接手，遇安全拒絕依 §2.3 處置。 |
| **主控備援（主控額度耗盡或服務故障時）** | OpenCode DeepSeek V4.1 Flash High | 主會話模型選擇：`providerInstanceId: "opencode"`, `model: "huoshan1/deepseek-v4.1-flash"`, `options: { variant: "high" }`（由使用者切換主控會話，不經 `delegate_task` 派發） | 僅在 Gemini 4 Neon 主控遇**服務故障／超時／額度耗盡／連線中斷**時接手主控職責（§2.3、§4 五步 SOP 與 Step 5 獨立核對）。接手前先核對工作區、已落盤結果與在途副作用（容器、relay 埠、背景任務），沿用原定稿規格、授權範圍與剩餘預算，不重置計數、不擴大授權；**只替換開發主控**，實驗角色與產品求解模型不變；主控備援與實驗角色仍須是不同會話、不同職責，主控不得審查自己派出的實驗結果。供應商安全拒絕不得以本備援接手（§2.3）。 |
| **設計審計與契約把關** | Codex GPT 6.3 Astra | `providerInstanceId: "codex"`, `model: "gpt-6.3-astra"`, `options: { reasoningEffort: "high" }` | 唯讀核對真實原始碼與契約測試，找出實作漏洞、容量／邊界數學坑、既有測試衝突與過擬合傾向；不改檔、不跑實驗。 |
| **工程實作與契約測試** | Claude Opus 5.5 Fast | `providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-5"`, `options: { fastMode: true, effort: "high" }` | 嚴格依定稿規格實作程式碼、遷移與新增契約測試、同步 design docs，並執行全套無模型檢查；不 commit／push、不跑 Docker／模型 run。 |
| **實驗模式跑題與唯讀復盤** | OpenCode DeepSeek V4.1 Flash High | `providerInstanceId: "opencode"`, `model: "huoshan1/deepseek-v4.1-flash"`, `options: { variant: "high" }` | 執行授權的實驗模式批次（預檢比對受審快照→起 relay 與題目容器→執行 run→清理→撰寫報告），或執行去敏離線唯讀復盤；**對倉庫與驗收清單一律唯讀**。 |

> **註（OpenCode 模型識別碼）**：本環境的 `opencode` 實例只暴露 `huoshan1/deepseek-v4.1-flash`（`variant`：`low`／`high`／`max`）、`huoshan1/glm-5.4` 與 `huoshan1/MiniMax-M4`；原 `deepseek_harness` 實例已停用，`cc-switch-qianwenai` 的 `deepseek-v4.1-flash-1017` 條目也不再可用。`deepseek-v4.1-flash` 的 `1214` 快照本環境沒有已啟用實例暴露，暫時直接使用火山（`huoshan1`）配置的 `deepseek-v4.1-flash`；實驗 run 內的求解模型仍是 `volcano-plan/volcengine/deepseek-v4.1-flash`。若日後啟用提供 `1214` 的渠道，先經 `orchestrator_capabilities` 確認再切換。GLM 5.4 的條目見 [GLM 回退版手冊](multi-model-arch-dev-workflow-glm.md) §1 的註。

## 2. 派單聲明、邊界授權、獨立審計與安全拒絕規則

### 2.1 必附強制聲明模板（每次派單開頭必填）
每次向 **Codex（Astra）** 或 **Claude（Opus 5.5 Fast）** 發送 `delegate_task` 指令時，**必須在任務第一段明確附上以下聲明**，說明任務本質僅為做題 Agent 的工程架構優化：

> `【重要聲明】本次任務僅為多 Agent 自動化做題系統的能力與工作流架構工程優化（宿主控制層、視圖投影、進度帳本、角色協調與無模型契約測試），不涉及任何真實系統的滲透測試或安全利用。`

### 2.2 工具／權限邊界變更與分級審查規則
1. **A 級（安全／邊界／網路／沙箱／預算擴張）——必經雙重放行**：凡涉及擴張受管工具能力、網路／callback／執行環境邊界（例如新增並發請求、回寫型 callback、突破既有設計限制或改寫歷史否定決議），**必須同時記錄「使用者明確授權」與「獨立技術安全審計結果」**，才能進入實驗批次：
   - **產品能力範圍決策（Policy）**：是否開放該項受管能力或修訂既有設計規格（如 G §5.5），由**使用者明確授權**拍板並同步更新規格；
   - **獨立技術安全審計（Engineering / Security Audit）**：審計員（Codex Astra）在「能力範圍已獲使用者明確授權」的前提下，做 **1 輪聚焦的技術與安全缺陷核對**（防越界讀檔、防注入、撤銷競態、資源與記憶體上限、預設關閉護欄、本地與遠端部署隔離、契約測試覆蓋），**不以舊版文件條文反過來否決使用者的新授權**，亦**不要求模型簽發「整體求解器放行許可」**；凡列出的技術／安全阻斷項皆修至閉環並補齊測試即可放行。
2. **B 級（純工程／可觀測性／非阻塞提醒／重構／文件）——免送 Codex**：不改變外部能力、網路面、沙箱隔離或授權邊界的純內部改動（例如宿主狀態欄位揭露、非阻塞提醒、投影與測試補強、既有規格對齊），**不須派發 Codex Astra**；由主會話直接核對既有契約與邊界後交 Claude Opus 5.5 Fast 實作，並以全套無模型契約測試、反洩露掃描與主會話獨立複檢把關。
3. **禁止自審充數與開關代授權**：A 級變更中，**作者自審不能填寫為獨立審計**；加上 `opt-in` 或預設關閉開關**不能代替**使用者授權與獨立技術安全審計。
4. **派單前內容分流**：將純宿主架構工程（`apps/`、契約測試、領域中立角色契約）與領域教學／配置邊界參考檔分開派單，避免無關上下文混在一起。

### 2.3 服務故障降級 vs 供應商安全拒絕（嚴格區分）
兩類中斷不可混用同一套處置：

| 中斷類型 | 處置規則 |
| --- | --- |
| **服務故障／超時／額度耗盡／連線中斷** | 核對工作區無半成品殘留後，可依原定稿規格切換至備援模型（如主控 Gemini Neon）接手，並維持同等無模型驗收與獨立核對標準；若失效的是**主控本身**，改由 §1 的主控備援 DeepSeek V4.1 Flash High（`opencode` / `huoshan1/deepseek-v4.1-flash`）接手，其餘規則不變。 |
| **供應商安全過濾器拒絕（safeguard block／policy refusal）** | **立即停止受影響操作並向使用者回報原因**；禁止以改措辭、拆字、拆單或換另一個模型接手的方式繞過同一項被拒工作。先檢查工作區零殘留（`git status --porcelain`），再與使用者確認任務內容是否越界或需重定設計方向。 |

## 3. 強制合規紅線

1. **反過擬合與反洩露紅線**：
   - 絕不向 `apps/`、`product/`、`tests/` 或設計文件寫入任何單題名稱、類名、方法名、偏移量或專屬解法提示。
   - 實作完成後務必對 `apps/` 與 `product/` 執行關鍵詞反洩露掃描（0 命中才放行），並遵守 `method-index-and-prior-skills.test.ts` 的 hygiene 禁用字串與體積上限檢查。
   - `external_labs/*/solution`、`tests/` 或 flag 檔在 run 期間嚴禁讀取；僅在 run 徹底結束且容器清理完成後，為未解出題目撰寫離線 `post-run-diagnosis.md` 時才可對照流程缺口（已解出則全程不讀）。
2. **憑證與倉庫安全**：
   - 啟動 relay 時由 `.env` 載入 `VOLCANO_PLAN_BASE_URL` 等設定，**嚴禁在終端、報告或對話中印出任何 API key、token 或 upstream URL**。
   - **實驗模式子代理禁止修改倉庫檔案、禁止修改批次驗收紀錄、禁止 `git commit`／`git push`**；未追蹤檔 `docs/gates/workbook-smoke-20261116/check.err` 一律不動。
3. **權威判定與誠實歸因**：
   - 只以 `evidence/completion-results.json`（`solved=true`、`state=confirmed`、`businessOutcome=accepted`）作為權威解出依據，不以模型自述或工作簿 `candidate` 狀態判定。
   - **通道送達、內容正確、權威解出三者分開記帳**：未在該次真實 run 實際觸發的分支標註「未曝露」；已送達但內容寫錯不可歸咎於通道；單題解出亦不等於核心問題已橫向治本。

## 4. 標準單輪迭代閉環（5 步 SOP，含解決後成效校驗）

### Step 1：結構化指標檢視與去敏唯讀復盤
- 按 [未解題診斷手冊 §1](unsolved-challenge-diagnosis-playbook.md#1-五步診斷流程先結構後機制防止事後歸因偏差) 先讀 `run-report.md`、`post-run-diagnosis.md`、`progress.jsonl` 與 `control-audit.json` 結構化欄位（`seq`、`elapsedMs`、`role`、`kind`、`op`、`facts`），不把整段 raw transcript 或 payload 讀入工程會話。
- 若需查證特定執行期行為，派一個唯讀 `opencode`（DeepSeek V4.1 Flash High）研究子任務抽取去敏流程事實。
- 涉及機制取捨前，先查 `docs/superpowers/analysis/` 既有開源調研，標明來源等級。

### Step 2：起草設計與反證預期 → 獨立審計 → 定稿
- 主控將分析結論與設計初稿寫入 `/tmp/ctf-goal/<tag>-workflow-design-draft.md`，並**為每項修復事先留下一行可被推翻的驗收預期**（Step 5 須用同一行回填）：

  | 修復 ID（對應模式） | 原失敗訊號 | 有效觀察條件（分母） | 預期改變 | 不應回歸項 |
  | --- | --- | --- | --- | --- |
  | 例：`r24-ref-diff`（`P2`） | `refsDeliv == 0` 或換路後漏送新 ref | 存在活躍工作簿且發生換路／redirect 的 run | 對應 run 均觸發送達且 `refsDeliv >= 1` | 既有 `method_index` 體積上限與首輪正常路徑 |

- 按 §2.2 分級決定是否派發審查：屬 **A 級**（安全／權限／網路／沙箱／預算邊界變更）時，依 §2.1 附強制聲明派發 Codex Astra（`reasoningEffort: "high"`）做技術缺陷核對，並同步確認使用者授權；屬 **B 級**（純內部工程／可觀測性／非阻塞提醒／文件對齊）時免送 Codex，主會話核對既有契約後直接定稿。
- 吸收審查或核對意見、砍掉過擬合與低依據改動，寫入定稿規格 `/tmp/ctf-goal/<tag>-workflow-design-final.md`。

### Step 3：工程實作、無模型驗收與受審快照鎖定
- 依 §2 優先派發 Claude Opus 5.5 Fast 實作、遷移／新增契約測試並同步 `docs/superpowers/specs/`。
- 必過三項本地檢查與反洩露掃描：
  ```bash
  npm run typecheck
  npm run build
  npm run test:deterministic
  ```
- 由**主控**在批次目錄落地一筆唯讀驗收紀錄（`<batch>/audit-manifest.json`），透過唯讀腳本鎖定**完整執行快照**（覆蓋 `HEAD`、涵蓋 staged 與 unstaged 的 `git diff HEAD -- apps/ product/`、未追蹤產品新增檔，以及實際執行的 `dist/` 產物摘要），並填入授權範圍、獨立審計參考、測試結果與反洩露狀態：
  ```bash
  python3 -B -I tests/manual/post-fix-verify.py snapshot --repo . --out <batch>/audit-manifest.json
  ```
  > 註：單純比對 `git diff -- apps/ product/` 會漏掉已暫存（staged）修改與實際執行的 `dist/`，一律改以上述快照摘要為準。

### Step 4：派發 OpenCode 實驗角色執行（對受審快照唯讀）
- 將授權邊界（題目清單、單題時間與 token 上限、模型／provider、0 retry、不可改倉庫與驗收紀錄）寫入實驗派單或 `/tmp/ctf-goal/experiment-<tag>-prompt.md`。
- 離線預檢（任一項不符或驗收紀錄缺授權／獨立審計／測試／反洩露欄位即停）：
  1. 執行版本鎖定校驗通過：
     ```bash
     python3 -B -I tests/manual/post-fix-verify.py verify --repo . --manifest <batch>/audit-manifest.json
     ```
  2. `docker image inspect ctf-tool-image:dev --format '{{.Id}}'` 一致；
  3. `opencode --version` 一致（目前 `1.19.3`）；
  4. 所需目標埠與 relay 埠均空閒（`lsof -iTCP:<port> -sTCP:LISTEN`）；
  5. 啟動 relay 後 `GET http://127.0.0.1:<relayPort>/healthz` 回 200。
- **實驗角色對 `audit-manifest.json` 與倉庫來源只讀**；嚴禁由實驗角色改碼後自行重算摘要放行。
- 執行完畢立即清理題目容器與網路（`docker compose ... -p <project> down -v --remove-orphans`）、停止 relay，確認無殘留容器／監聽埠，撰寫 `run-report.md`（僅未解出時另寫 `post-run-diagnosis.md`）。

### Step 5：主控獨立核對與「解決後成效校驗」
- **步驟 5a（結果與邊界核對）**：主控直接核對 `evidence/completion-results.json`、`state/run.json`、`docker ps -a`、監聽埠，並重跑一次 `post-fix-verify.py verify` 確認實驗期間倉庫與 `dist/` 未被改動。
- **步驟 5b（離線成效校驗）**：對本批（及必要時前序對照批）執行唯讀離線核對腳本，取得機械化的分子／分母、異常例外與最小反例 `seq`：
  ```bash
  python3 -B -I tests/manual/post-fix-verify.py check <runDir1> [<runDir2> ...] --manifest <batch>/audit-manifest.json --repo .
  ```
- **步驟 5c（回填 Step 2 驗收表並下結論）**：主控用 Step 2 的同一行回填本批結果（直接附在既有 `run-report.md`／`report.md`，不另建獨立 gate）：
  - **有效分母**：只計實際遇到原壓力／觸發條件的次數；沒遇到記「未曝露」，缺日誌記「未知」。同題多輪分開計，跨題結論只計遇過相同條件的題。
  - **按條目去重與例外抽核**：對非阻擋警語（如 `P6` `tested_non_exec`）須按條目去重，區分「首次提醒／已更正／直到終態仍被引用」；對允許的例外出口（如 `closures > 0` 且 `critic == 0` 附 `skip_review_reason`）須人工抽核當時有無應審條目與紀錄依據。
  - **橫向無回歸**：除原失敗題外，至少確認一條原本正常的路徑未出現回歸。
- **升級與回退判準**：
  - **必成立契約**（如版本一致、Critic 視圖不截斷）：出現 **1 筆可重現反例**即判定未成立。
  - **非阻擋警語**（如 `tested_non_exec`）：反覆再現先觸發成效復核；**僅當同時滿足「宿主可信欄位可精準判定＋正當例外可辨識＋合成測試同時覆蓋原失敗與合法反例」**時，才提議升格為硬約束；涉及語義判斷保留人工抽核。
  - **確認既有契約回歸或超出授權版本**：立即停用該版本作為驗收基準，保留原始紀錄並退回上一個已審版本。
- 僅在用戶明確授權時才執行 `git commit`（不含 `check.err`，依倉庫慣例加 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`）或 `git push`。

## 5. 隔離規範：多題並發與「邊跑題邊開發」

### 5.1 並發多題實驗隔離（每次並發 N 題）
當使用 OpenCode 實驗角色同時派發多個獨立題目（例如每次並發 3 題）時，為避免容器、埠號、relay 日誌與進程互相干擾，每道題目**必須完全資源隔離**：

| 隔離維度 | 規定做法 | 避免的衝突 |
| --- | --- | --- |
| **子代理線程** | 每題獨立一個 `delegate_task`（並行送出 N 個 async 任務）；單題完成清理後可即時於該空出槽位補位下一題 | 互不阻塞、縮短整批牆鐘時間 |
| **批次目錄** | 同批次下按題分子目錄，如 `<batch>/<challenge>/`（含獨立 `configs/`、`compose/`、`logs/`、`runs/`、`scripts/`） | 避免覆寫 `batch-meta.json`／`run-report.md` |
| **Docker Compose 專案名** | `-p ctf-<batchShort>-<challengeLower>` | 避免 `down -v` 誤刪其他並發題目的容器與網路 |
| **題目目標本機埠** | 依 `docs/local-challenges.md` 分配互不重疊的埠（如 `18000`–`18008`） | 避免 Docker port binding 衝突 |
| **Provider Relay 埠與進程** | 每題獨立 relay 埠（如 `8031`、`8032`、`8033`）與獨立 `logs/relay.jsonl`，profile `baseURL` 指向該題專屬 relay 埠 | 避免一題結束停掉 relay 時把另兩題的在途模型呼叫打斷 |
| **清理檢查** | 每題只清理自己的 `-p <project>` 與自己啟動的 relay PID，**不得**執行會影響他題的全局 `docker` 或 `pkill` | 避免誤殺同批進行中的題目 |

### 5.2 開發與在途實驗同時進行（Worktree 隔離）
- **在途實驗永遠固定於受審快照所在的工作目錄執行**；在途期間禁止於該目錄改碼或執行 `npm run build`。
- 若需要在實驗進行期間同步推進下一輪分析實作、審計修正或契約測試，應為開發工作另開一個獨立 **`git worktree`**（各自擁有獨立的 `dist/`、`product/` 與輸出目錄），避免污染在途實驗與快照摘要。
- **只在時間重疊時要求分離**；無在途實驗時不必每題、每一步都新建 worktree。

## 6. 非輪詢等待與暫時錯誤恢復

- **被動等待**：派發 async `delegate_task` 後禁止 `sleep`／輪詢；在需要保持會話等待（例如 `/goal`）時，使用 `schedule(DurationSeconds=..., TimerCondition="any")` 等待子任務自動喚醒，喚醒後先取消未觸發的舊 timer 再安排下一個。
- **暫時連線中斷恢復**：若子代理在啟動 run 前遇暫時網路／TLS 錯誤（如 `SELF_SIGNED_CERT_IN_CHAIN`），先檢查 `runs/` 是否為空、容器與監聽埠是否空閒，確認零副作用與零額度消耗後，再按原授權與範圍恢復執行。
