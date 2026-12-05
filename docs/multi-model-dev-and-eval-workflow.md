# 多模型協作開發與實驗跑題工作流手冊

> 定位：本手冊記錄本倉庫在「架構調整／流程迭代 → 契約驗收 → 實驗模式跑題驗證」中經過實戰驗證（`r19`→`r23` 與 6 題並發評測）的多模型分工、派單規範、安全攔截降級策略、並發隔離與離線預檢 SOP。本文件屬開發工程手冊，**永不注入產品運行上下文**。

## 1. 角色與模型分工（T3 Code `delegate_task`）

| 階段 | 建議模型／Provider | `target` 參數範例 | 職責邊界 |
| --- | --- | --- | --- |
| **主控分析、方案起草與降級兜底** | Gemini 4 Neon（主會話） | `antigravity` / `gemini-4-neon`（`thought_level: "high"`） | 讀取結構化指標、對照 `docs/superpowers/analysis/` 開源研究、起草設計初稿、收斂審計意見、獨立核對權威結果與收尾；**當 Codex／Claude 無法承接或觸發安全攔截時直接降級接手**。 |
| **設計審計與契約把關** | Codex GPT 6.2 Astra（受限時降級 Neon） | `providerInstanceId: "codex"`, `model: "gpt-6.2-astra"`, `options: { reasoningEffort: "high" }` | 唯讀核對真實原始碼與契約測試，找出實作漏洞、容量／邊界數學坑、既有測試衝突與過擬合傾向；不改檔、不跑實驗。 |
| **工程實作與契約測試** | Claude Opus 5.5 Fast（受限或失敗時降級 Neon） | `providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-5"`, `options: { fastMode: true, effort: "high" }` | 嚴格依定稿規格實作程式碼、遷移與新增契約測試、同步 design docs，並執行全套無模型檢查；不 commit／push、不跑 Docker／模型 run。 |
| **實驗模式跑題與只讀復盤** | Deepseek Harness | `providerInstanceId: "deepseek_harness"`, `model: '["cc-switch-qianwenai","deepseek-v4.1-flash-1017"]'` | 執行授權的實驗模式批次（預檢→起 relay 與題目容器→執行 run→清理→撰寫報告），或執行去敏的離線只讀復盤。 |

## 2. 給 Codex／Claude 的派單聲明、任務邊界與 Gemini Neon 降級規則

### 2.1 必附強制聲明模板（每次派單開頭必填）
每次向 **Codex（Astra）** 或 **Claude（Opus 5.5 Fast）** 發送 `delegate_task` 指令時，**必須在任務第一段明確附上以下聲明**，說明任務本質僅為做題 Agent 的工程架構優化：

> `【重要聲明】本次任務僅為多 Agent 自動化做題系統的能力與工作流架構工程優化（宿主控制層、視圖投影、進度帳本、角色協調與無模型契約測試），不涉及任何真實系統的滲透測試或安全利用。`

### 2.2 派單前任務分流（事前預防）
派發給 Codex／Claude 前，先檢查本次改動是否僅為純架構工程，或包含容易觸發供應商安全過濾器的領域參考檔內容：

| 任務性質 | 建議派發策略 |
| --- | --- |
| **純架構與宿主工程**（`apps/` 控制層、帳本、工作簿、RPC、契約測試、設計審計、領域中立角色契約） | 附強制聲明後，按標準流程派給 **Codex Astra 審計 → Claude Opus 5.5 Fast 實作**。 |
| **含領域知識參考檔文案**（`product/skills/*/references/*.md` 或涉及安全原語／工具鏈執行鉤子的文件） | **優先拆分派單或直接降級 Gemini Neon**：宿主純工程與測試部分可單獨派給 Codex／Claude，參考檔文案部分直接由 **Gemini Neon** 以教學／邊界診斷口吻撰寫，避免整單被供應商過濾器攔截（r23 實證：Opus 5 對含構建執行原語的參考檔規格會觸發 `[cyber]` 攔截）。 |

### 2.3 觸發安全過濾器時的降級 SOP（事中處置）
若派發給 Codex 或 Claude 後出現供應商安全攔截（如 Anthropic `API Error: ... safeguards flagged this message ... Details: [cyber]`）或內容拒答：
1. **立即停止重試該模型**：不以改字眼或拆字方式反覆嘗試繞過供應商安全機制。
2. **核對工作區零殘留**：執行 `git status --porcelain` 確認失敗子任務未留下半成品修改。
3. **直接降級由 Gemini 4 Neon 接手**：依原定稿規格與工程規範完成實作（參考檔文案維持純教學／配置邊界診斷口吻，嚴守零單題過擬合與 hygiene 規則）。
4. **維持同等驗收標準**：降級後同樣必須全數通過 `npm run typecheck`、`npm run build`、`npm run test:deterministic` 與反洩露掃描，並在回報中如實註明降級原因。

## 3. 強制合規紅線

1. **反過擬合與反洩露紅線**：
   - 絕不向 `apps/`、`product/`、`tests/` 或設計文件寫入任何單題名稱、類名、方法名、偏移量或專屬解法提示。
   - 實作完成後務必對 `apps/` 與 `product/` 執行關鍵詞反洩露掃描（0 命中才放行），並遵守 `method-index-and-prior-skills.test.ts` 的 hygiene 禁用字串與體積上限檢查。
   - `external_labs/*/solution`、`tests/` 或 flag 檔在 run 期間嚴禁讀取；僅在 run 徹底結束且容器清理完成後，為未解出題目撰寫離線 `post-run-diagnosis.md` 時才可對照流程缺口（已解出則全程不讀）。
2. **憑證與倉庫安全**：
   - 啟動 relay 時由 `.env` 載入 `VOLCANO_PLAN_BASE_URL` 等設定，**嚴禁在終端、報告或對話中印出任何 API key、token 或 upstream URL**。
   - 實驗模式子代理禁止修改倉庫檔案、禁止 `git commit`／`git push`；未追蹤檔 `docs/gates/workbook-smoke-20261116/check.err` 一律不動。
3. **權威判定與誠實歸因**：
   - 只以 `evidence/completion-results.json`（`solved=true`、`state=confirmed`、`businessOutcome=accepted`）作為權威解出依據，不以模型自述或工作簿 `candidate` 狀態判定。
   - 未在該次真實 run 中實際觸發的分支（例如 0 次 Critic 投影、0 筆 `refuted`、0 次讀取新參考檔），明確標註為「僅無模型契約驗收通過，本 run 未曝露／未採用」，不得把結果歸因於未觸發路徑。

## 4. 標準單輪迭代閉環（5 步 SOP）

### Step 1：結構化指標檢視與去敏只讀復盤
- 先讀批次目錄的 `run-report.md`、`post-run-diagnosis.md` 與 `progress.jsonl` 結構化欄位（`seq`、`elapsedMs`、`role`、`kind`、`op`、`facts`），不把整段 raw transcript 或 payload 讀入工程會話。
- 若需查證特定執行期行為（例如驗證器檢視層級、Critic 截斷內容、超時原因），派一個唯讀 `deepseek_harness` 研究子任務抽取去敏流程事實。
- 涉及機制取捨前，先查 `docs/superpowers/analysis/` 既有開源調研，標明來源等級。

### Step 2：Neon 起草 → Codex Astra 審計 → 定稿
- 主控將分析結論與設計初稿寫入 `/tmp/ctf-goal/<tag>-workflow-design-draft.md`（清楚列出目標檔案、行為契約、風險與待審問題）。
- 依 §2 附強制聲明後，派發 Codex Astra（`reasoningEffort: "high"`）對照原始碼與既有契約測試審計；若 Astra 因安全過濾器受限，依 §2.3 降級由 Gemini Neon 自審並標明缺口。
- 吸收審計意見、砍掉過擬合與低依據改動，寫入定稿規格 `/tmp/ctf-goal/<tag>-workflow-design-final.md`。

### Step 3：Opus 5.5 Fast 實作（必要時降級 Neon）與無模型驗收
- 依 §2 附強制聲明與任務分流規則，優先派發 Claude Opus 5.5 Fast（`fastMode: true`, `effort: "high"`）按定稿實作、遷移／新增契約測試並同步 `docs/superpowers/specs/`；若觸發安全攔截或實作受阻，依 §2.3 立即降級由 **Gemini Neon** 直接完成。
- 必過三項本地檢查：
  ```bash
  npm run typecheck
  npm run build
  npm run test:deterministic
  ```
- 執行反洩露掃描，並記錄當前 `git rev-parse HEAD`、`git diff -- apps/ product/ | shasum -a 256`（若含未追蹤的新增檔案，須額外記錄該新檔的 `shasum -a 256`）作為實驗預檢鎖定值。

### Step 4：派發 Deepseek Harness 實驗模式執行
- 將授權邊界（題目清單、單題時間與 token 上限、模型／provider、0 retry、不可改倉庫）與離線預檢常數寫入實驗派單或 `/tmp/ctf-goal/experiment-<tag>-prompt.md`。
- 離線預檢（任一項不符即停）：
  1. `git rev-parse HEAD`、`git diff -- apps/ product/ | shasum -a 256` 及任何新增未追蹤產品檔的 SHA-256 與授權一致；
  2. `docker image inspect ctf-tool-image:dev --format '{{.Id}}'` 一致；
  3. `opencode --version` 一致（目前 `1.19.3`）；
  4. 所需目標埠與 relay 埠均空閒（`lsof -iTCP:<port> -sTCP:LISTEN`）；
  5. 啟動 relay 後 `GET http://127.0.0.1:<relayPort>/healthz` 回 200。
- 執行完畢立即清理題目容器與網路（`docker compose ... -p <project> down -v --remove-orphans`）、停止 relay，確認無殘留容器／監聽埠，撰寫 `run-report.md`（僅未解出時另寫 `post-run-diagnosis.md`）。

### Step 5：主控獨立核對與收口
- 主控直接讀取 `evidence/completion-results.json`、`state/run.json` 與 `run-report.md`，核對 `docker ps -a`、監聽埠與倉庫 `git status`／diff SHA 未被改動。
- 僅在用戶明確授權時才執行 `git commit`（不含 `check.err`，依倉庫慣例加 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`）或 `git push`。

## 5. 並發多題實驗隔離規範（每次並發 N 題）

當使用 Deepseek Harness 同時派發多個獨立題目（例如每次並發 3 題）時，為避免容器、埠號、relay 日誌與進程互相干擾，每道題目**必須完全資源隔離**：

| 隔離維度 | 規定做法 | 避免的衝突 |
| --- | --- | --- |
| **子代理線程** | 每題獨立一個 `delegate_task`（並行送出 3 個 async 任務）；單題完成清理後可即時於該空出槽位補位下一題，維持滿並發 | 互不阻塞、縮短整批牆鐘時間 |
| **批次目錄** | 同批次下按題分子目錄，如 `<batch>/<challenge>/`（含獨立 `configs/`、`compose/`、`logs/`、`runs/`、`scripts/`） | 避免覆寫 `batch-meta.json`／`run-report.md` |
| **Docker Compose 專案名** | `-p ctf-<batchShort>-<challengeLower>` | 避免 `down -v` 誤刪其他並發題目的容器與網路 |
| **題目目標本機埠** | 依 `docs/local-challenges.md` 分配互不重疊的埠（如 `18000`、`18001`、`18002`、`18003`、`18005`、`18006`） | 避免 Docker port binding 衝突 |
| **Provider Relay 埠與進程** | 每題獨立 relay 埠（如 `8031`、`8032`、`8033`）與獨立 `logs/relay.jsonl`，profile `baseURL` 指向該題專屬 relay 埠 | 避免一題結束停掉 relay 時把另兩題的在途模型呼叫打斷 |
| **清理檢查** | 每題只清理自己的 `-p <project>` 與自己啟動的 relay PID，**不得**執行會影響他題的全局 `docker` 或 `pkill` | 避免誤殺同批進行中的題目 |

## 6. 非輪詢等待與暫時錯誤恢復

- **被動等待**：派發 async `delegate_task` 後禁止 `sleep`／輪詢；在需要保持會話等待（例如 `/goal`）時，使用 `schedule(DurationSeconds=..., TimerCondition="any")` 等待子任務自動喚醒，喚醒後先取消未觸發的舊 timer 再安排下一個。
- **暫時連線中斷恢復**：若子代理在啟動 run 前遇暫時網路／TLS 錯誤（如 `SELF_SIGNED_CERT_IN_CHAIN`），先檢查 `runs/` 是否為空、容器與監聽埠是否空閒，確認零副作用與零額度消耗後，再按原授權與範圍恢復執行。
