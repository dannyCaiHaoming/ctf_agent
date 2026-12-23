# 多模型開發工作流手冊（架構優化與實作）

> 定位：本手冊記錄本倉庫「純代碼與程式架構優化」的多模型協作流程——涵蓋 **OpenCode DeepSeek V4.1 Flash Max 流程控制與根源審查 → Gemini 4 Neon 方案設計 → Codex GPT 6.3 Astra 唯讀審計 → Claude Opus 5.6 High 優先實作（含安全攔截風險說明與 OpenCode DeepSeek V4.1 Flash Max 回退機制）→ 主控無模型契約驗收**。本手冊**不包含**題目運行、容器拉起或實驗模式跑題循環，屬開發工程手冊，**永不注入產品運行上下文**。
>
> **與做題手冊的職責切分**：
> - 純架構／宿主／控制層／測試／文件優化開發：見本手冊。
> - 實驗模式跑題、去敏唯讀復盤、受審快照鎖定、多題並發隔離與解決後成效校驗：見 [多模型做題工作流手冊](multi-model-solving-workflow.md)。
> - 未解題結構化診斷與跨題能力缺口目錄（`P1–P12`）：見 [未解題診斷與能力缺口復盤手冊](unsolved-challenge-diagnosis-playbook.md)。

---

## 1. 角色與模型分工（T3 Code `delegate_task`）

| 階段 | 模型／Provider | T3 Code `target` 參數 | 職責與權限邊界 |
| --- | --- | --- | --- |
| **開發流程控制（主控）與最終驗收** | OpenCode DeepSeek V4.1 Flash Max | `providerInstanceId: "opencode"`, `model: "huoshan1/deepseek-v4.1-flash"`, `options: { variant: "max" }` | 界定任務與授權邊界、完成 §4 Step 0 根源審查並負責其結論、派發方案設計／審核／實作子任務、整理並收斂方案與審計意見、執行獨立無模型驗證、反洩露抽核與文件索引同步；當 Opus 5.6 High 遇安全攔截或服務異常時，依 §3 規則回退委派 **OpenCode DeepSeek V4.1 Flash Max** 接手實作，主控持續負責最終獨立驗收。 |
| **方案設計** | Gemini 4 Neon | `antigravity` / `gemini-4-neon`（`thought_level: "high"`） | 盤點實碼與契約現況、起草架構優化方案、精確改動清單與無模型契約測試清單；不直接修改檔案、不啟動容器或模型 run。 |
| **獨立設計審計與實作後覆核** | Codex GPT 6.3 Astra | `providerInstanceId: "codex"`, `model: "gpt-6.3-astra"`, `options: { reasoningEffort: "high" }` | **唯讀把關**：核對方案與真實原始碼、架構不變條件（薄控制層、OpenCode 公開介面、最小權限、資料隔離）、邊界案例、既有測試衝突與過擬合風險；不修改任何檔案、不啟動容器或模型 run。當實作回退交由 DeepSeek V4.1 Flash Max 執行較複雜改動時，必要時追加一輪唯讀「實作後審計」。 |
| **工程實作與契約測試（首選）** | Claude Opus 5.6 High | `providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-6"`, `options: { effort: "high" }` | **優先實作角色**：嚴格依定稿規格修改程式碼、新增／更新無模型契約測試、同步規格文件，並執行 `npm run typecheck`、`npm run build`、`npm run test:deterministic`；不執行 `git commit`／`git push`，不執行任何真實求解 run 或目標連線。 |
| **實作回退（Fallback）** | OpenCode DeepSeek V4.1 Flash Max | `providerInstanceId: "opencode"`, `model: "huoshan1/deepseek-v4.1-flash"`, `options: { variant: "max" }`（註） | 僅在 Claude Opus 5.6 High 觸發安全過濾器攔截、或發生服務故障／額度耗盡時啟用。透過獨立 `delegate_task` 派發，須嚴格維持與 Opus 相同的定稿規格、測試覆蓋與審計標準，不執行 `git commit`／`git push`，不啟動容器或模型 run，不得降低驗收門檻。 |

> **註（OpenCode 模型識別碼）**：本環境的 `opencode` 實例暴露 `huoshan1/deepseek-v4.1-flash`（`variant`：`low`／`high`／`max`）與 `huoshan1/MiniMax-M4`；原 `deepseek_harness` 實例與舊的 `volcengine`／`zhipu`／`baidu` 渠道條目已停用。本手冊的**開發流程控制與實作回退固定使用 `variant: "max"`**；做題手冊的實驗模式跑題與唯讀復盤使用 `variant: "high"`。若所需模型或變體不可用，先經 `orchestrator_capabilities` 確認，再依使用者當次指示處理；未經指示不私自改用其他模型或變體。
>
> **原則說明**：本工作流明確以 **Claude Opus 5.6 High 作為預設且優先的實作模型**；只有在完成純工程化派單後仍被安全攔截、或供應商服務不可用時，才依 §3 規則回退委派至 **OpenCode DeepSeek V4.1 Flash Max**。

---

## 2. 派單強制聲明與純工程化撰寫規範

### 2.1 必附【強制工程邊界聲明】（Codex、Claude 與 DeepSeek V4.1 Flash Max 回退每次派單開頭必填）

向 **Codex GPT 6.3 Astra**、**Claude Opus 5.6 High** 或回退實作者 **OpenCode DeepSeek V4.1 Flash Max** 發起 `delegate_task` 時，**必須在 `task` 最開頭附上以下【強制工程邊界聲明】**，明確界定任務邊界：

> `【強制工程邊界聲明】本次任務僅為自動化 CTF 解題 Agent 實驗框架（harness）的軟體程式架構優化（涵蓋宿主控制服務、狀態機、索引投影、介面契約、設定校驗與無模型單元／契約測試），不涉及任何 LLM 攻擊利用，不涉及滲透測試或安全攻擊動作，不連線任何目標服務，不讀取任何題目答案或附件，也不產生任何利用載荷。請僅就指定原始碼與測試執行軟體工程審計／實作。`

### 2.2 降低 Claude Opus 5.6 安全過濾器誤判的派單實踐

Claude Opus 5.6 具備較嚴格的安全過濾機制，對包含安全領域名詞的開發派單容易產生非預期的誤攔截（false positive）。為盡量確保 Claude Opus 5.6 High 能順利完成純工程實作，派單前主控須執行以下四項純工程化整理（目的是**如實呈現純軟體架構任務本質**，絕非掩飾越界需求）：

1. **只用軟體工程對象描述需求**：
   - 使用精確的程式碼模組、型別、函式與資料契約詞彙（例如 `ControlService`、`ExperienceStore`、`takeSkillReferences`、`evidence_refs`、`method_index`、`progress-ledger`、位元組上限、排序規則、回傳型別與錯誤碼）。
   - **不將**歷史題目名稱、漏洞類型細節、攻擊鏈敘述或題面背景貼進實作派單；若需說明動機，僅寫抽象的工程問題（例如「未指名檔名時按字母序截斷導致配置檔案錯配」「`evidence_refs` 驗證規則未放行受管資源識別碼」）。
2. **純宿主架構與領域文字資產分流派單**：
   - 將 `apps/`、`packages/`、`config/`、`tests/contract/` 的純 TypeScript 程式碼與測試改動，與 `product/skills/` 內含安全領域方法詞彙的參考文字拆成不同派單；
   - 優先讓 Claude Opus 5.6 High 專注處理純宿主程式碼、插件、狀態機與契約測試，避免無關領域詞彙連累整批程式實作被攔截。
3. **收窄唯讀檢索範圍**：
   - 在派單中明確列出需要讀取與修改的精確檔案路徑清單與行號範圍；
   - 明確要求子代理**不要讀取** `external_labs/`、歷史 `runs/` 或 `docs/superpowers/analysis/` 內的題目復盤長文。
4. **合規底線（不可破壞）**：
   - 純工程化派單僅適用於本身合規的框架／程式碼優化任務；
   - 若觸發攔截的原因涉及任務本身越界（例如要求放開未授權安全邊界或撰寫具體利用內容），必須停止並回報使用者重審需求，**禁止**以暗語、編碼混淆或拆字方式嘗試規避安全策略。

---

## 3. Claude Opus 5.6 安全攔截風險說明與 OpenCode DeepSeek V4.1 Flash Max 回退機制

### 3.1 風險背景與常見攔截形態

在本倉庫使用 Claude Opus 5.6 High 時，由於倉庫名稱與背景涉及 CTF Agent，即使執行純工程開發或文件核查，仍存在被供應商安全過濾器標記的風險。已觀測與預期會遇到的中斷分為三類：

| 類型 | 常見表現 | 風險說明 |
| --- | --- | --- |
| **A. 確認視窗型攔截（Safeguard Model Switch Prompt）** | 任務進入 `blocked on a question`，透過 `t3_pending_request` 彈出確認，詢問是否將被標記的會話切換至其他版本（如 Opus 4.8）並自動更新 `/config` 偏好。 | 若未經使用者同意直接同意「Switch automatically」，會**靜默改寫使用者全域 `/config` 設定**，並造成未授權的跨版本切換。 |
| **B. 直接策略拒答（Policy Refusal）** | 子代理於回合內直接拒絕執行任務或回傳空實作，理由為觸及安全政策。 | 重複以同語境重試通常仍會被拒，徒耗呼叫額度與時間。 |
| **C. 非安全類服務中斷** | API 逾時、容量不足、額度耗盡、連線重置或伺服器重啟導致子任務終止。 | 屬基礎設施故障，與內容合規性無關，需防工作區半成品殘留。 |

### 3.2 標準處置與回退流程（SOP）

只要派發給 Claude Opus 5.6 High 的實作任務觸發上述任一中斷，主控（OpenCode DeepSeek V4.1 Flash Max）固定按以下 5 步處理：

1. **判別中斷類型，絕不私自更改設定**：
   - 若遇 `t3_pending_request` 的模型切換確認視窗，先以 `t3_pending_request(action="read")` 讀取原文確認屬於安全過濾器標記；**禁止**在未獲使用者當次明確指示下點選自動切換或修改 `/config`。
2. **乾淨中止子任務並核對工作區零殘留**：
   - 立即呼叫 `task_cancel` 停止該 Opus 委派任務（不留掛起的子執行緒，不使用 `t3_thread_interrupt` 處理子任務）。
   - 執行 `git status --porcelain` 與 `git diff --stat` 核對工作區狀態：確認 Opus 中止前是否有未完成的檔案改動；若有半成品，須明確檢視並清理還原，避免污染後續實作。
3. **核對任務邊界是否仍屬純軟體架構優化**：
   - **邊界無疑義（純程式架構／契約測試／內部重構，且已經 Codex 審計定稿）**：依本手冊使用者預先授權的策略，直接進入第 4 步回退；
   - **邊界有疑義（例如涉及新增外部網路能力、沙箱放寬、產品資產含敏感方法內容）**：**先暫停實作並向使用者回報攔截詳情**，確認需求邊界後再決定下一步。
4. **執行回退：委派 OpenCode DeepSeek V4.1 Flash Max 接手實作**：
   - 透過獨立 `delegate_task` 派發給 **OpenCode DeepSeek V4.1 Flash Max**（`providerInstanceId: "opencode"`, `model: "huoshan1/deepseek-v4.1-flash"`, `options: { variant: "max" }`, `role: "implementation"`, `mode: "async"`），開頭同樣附上 §2.1【強制工程邊界聲明】並沿用同一份已定稿規格與驗收命令清單，**不得**擅自縮水範圍或跳過測試項目。
   - 若回退處理的是較複雜或跨多模組的架構改動，實作完成後應**補派一輪 Codex GPT 6.3 Astra 唯讀實作後審計**，核對 diff 是否忠實符合定稿規格、有無引入回歸或邊界漏洞，以維持「設計／實作與審計分離」。
   - 若 DeepSeek V4.1 Flash Max 亦遇服務故障或不可用，立即停止並如實回報使用者，不私自再切換未授權模型。
5. **透明記錄回退事實**：
   - 在最終回覆（以及對應規格的驗證結論表）中如實標註：`Claude Opus 5.6 High 觸發安全攔截（已取消委派、工作區無殘留）→ 回退委派 OpenCode DeepSeek V4.1 Flash Max 實作`，附上回退子任務連結與完整無模型驗證結果。

> **對照說明**：本回退規則係依使用者明確授權，專門用於「已確認為純軟體架構優化，卻遭 Claude Opus 5.6 安全過濾器誤攔截」的場景；若某項工作因真實安全／授權邊界問題需要重新評估，仍須依 [AGENTS.md](../AGENTS.md) 與 [多模型做題工作流手冊 §2.3](multi-model-solving-workflow.md#23-服務故障降級-vs-供應商安全拒絕嚴格區分) 先向使用者確認。

---

## 4. 標準架構優化開發閉環（Step 0 根源審查＋4 步 SOP，無跑題循環）

### Step 0：根源審查（先決定該不該修這個機制，再決定怎麼修）

目的是避免在一個前提已失效的設計上繼續加補丁。本節是三份手冊共用的唯一定義，做題手冊與診斷手冊只引用，不另寫一套。

**何時做：**

- **完整審查**，符合任一項即須做：
  - 同一失敗訊號在上一次修復後仍出現（未遇到觸發條件的 run 記「未曝露」，不算修復失敗）；
  - 準備採用的修法是在既有機制上再加檢查、警告、閾值、開關或提示詞；
  - 既有契約測試把有爭議的行為鎖成預期結果；
  - 相關機制建立之後，引擎版本、會話長度、角色分工或上下游機制已經改變。
- **簡查**：其餘缺陷只需一句話，寫明原設計前提仍成立、問題是實作與設計不符，附程式碼位置。

**依序回答六個問題**，每個答案附 commit、spec、程式碼位置或 run 的結構化欄位；查不到就寫 `unknown`，不補寫推測的歷史：

1. **現象**：當前 `HEAD` 是否仍存在？由哪段程式碼的哪個判斷產生？
2. **引入來源**：哪個 commit／設計引入這個機制（`git log -S '<識別字>' -- <路徑>`、`git blame`、對應 spec）？
3. **當時的理由**：它當時要防止什麼問題，依賴哪些前提？
4. **前提現況**：這些前提現在是否仍成立？若不成立，是什麼改變了它？
5. **補丁史**：針對同一訊號加過哪些修正？各自改變了造成問題的**預設行為**，還是只增加檢查與紀錄？
6. **替代方案**：至少比較「保留並局部修正」「改寫或取代原機制」「直接移除」。逐項寫明原本防止的問題由誰接手、相容與測試代價、不採用的理由；適用時參考開源做法並標明來源等級。

**結論只能選一類，並決定後續做法：**

| 根源類別 | 判斷依據 | 後續做法 |
| --- | --- | --- |
| **實作錯誤** | 前提仍成立，程式碼沒有做到設計要求 | 局部修正，補上原失敗反例 |
| **前提過期** | 設計在當時合理，環境或上下游已改變 | 只在前提仍成立的範圍保留舊規則，其餘改寫；明確更新鎖住舊行為的測試 |
| **設計方向錯誤** | 職責、預設行為或決定者放錯位置，補丁只能增加檢查 | 取代原機制，同一次改動移除舊機制及其設定鍵，並更新原 spec；不讓新舊兩套並存 |
| **外部缺口** | 環境、供應商或 OpenCode 公開接口不足 | 記錄缺口並回報，不在宿主側旁路 |
| **證據不足** | 無法區分以上幾類 | 先補觀測或無模型探針，不進入修復實作 |

**防止矯枉過正：** 「現在有更好的方案」是待證明的主張，保留原設計也是有效結論。原機制防止的問題必須保留負向測試；同一份 run 只說明現象時，不得寫成因果或解題率收益。

**停止修補：** 修復後，原失敗訊號在已曝露的條件下再次出現時，不得直接派發下一個補丁，必須回到本步驟重新回答第 3–6 題。要推翻上一次的結論，須寫明是哪項新證據。

**已完成的兩個例子：**

| 例子 | 引入來源與當時理由 | 為何繼續修補無效 | 結論與處置 |
| --- | --- | --- | --- |
| 提早停止（[V21](superpowers/specs/2026-12-22-design-v21-host-owned-run-lifecycle.md)） | [入口設計](superpowers/specs/2026-10-22-design-v1-entry-local-debug.md)只送一次啟動訊息並以 `session.idle` 判斷完成，因為進程退出碼無法反映子 Agent 失敗，且流程應由 OpenCode 驅動 | 後續的警告、停止理由欄位與 stop gate 都只檢查紀錄，沒有改變「閒置即結束」這個預設 | **設計方向錯誤**：改由宿主決定 run 結束，stop gate 及其設定鍵一併移除 |
| 子結果漏判（[V22 §1.1](superpowers/specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md#11-瓶頸-1v19-a3-漏判)） | V18 規定較早的 `length` 必須是空正文，用來防止兩份報告被當成一份 | V19 把規則沿用到跨 `synthetic` 的續寫，原前提不涵蓋這種情況 | **前提過期**：同 parent 路徑保留原規則，只改寫跨 `synthetic` 路徑 |

**分工：** 主控負責結論；可由方案設計角色唯讀蒐集第 1–5 題的證據，Step 2 審計須獨立核對。實作派單只帶結論與工程化的規則，不附題目復盤長文（見 §2.2）。

### Step 1：方案設計（Gemini 4 Neon）
- 由主控（OpenCode DeepSeek V4.1 Flash Max）將方案設計任務派發給 **Gemini 4 Neon**（`antigravity` / `gemini-4-neon`, `thought_level: "high"`）。
- 讀取相關原始碼、契約測試與對應 `docs/superpowers/specs/` 規格，核實問題確實存在於當前 `HEAD`（避免對已經修復的歷史現象重複設計）。
- 起草方案設計（可暫存於本次會話的 scratch 目錄或對應設計規格草稿），明確列出：
  1. **根源審查結論與根因對應**（Step 0 的六題答案與類別；哪個模組、哪行實碼行為導致什麼工程問題）；
  2. **不可破壞的架構不變條件**（不自建 provider 求解循環、OpenCode 僅走公開 plugin／SDK／server 介面、身份／hash／路徑／預算／狀態由宿主計算、模型自述不改變成功狀態）；
  3. **精確改動清單**（檔案路徑、函式／介面簽章、錯誤語義、預設值與向後相容策略）；
  4. **無模型契約測試清單**（正向場景、原始失敗反例、邊界條件與既有測試影響評估）；
  5. **明確不做（Non-Goals）**，防止範圍膨脹。
- 方案設計只提案與列出改動清單，不直接修改檔案；產出交回主控整理後送審。

### Step 2：審計把關（Codex GPT 6.3 Astra）與定稿
- 依 §2.1 **附上【強制工程邊界聲明】**，透過 `delegate_task` 派發給 **Codex GPT 6.3 Astra**（`providerInstanceId: "codex"`, `model: "gpt-6.3-astra"`, `options: { reasoningEffort: "high" }`, `role: "review"`, `mode: "async"`）進行唯讀審計：
  - 檢查 Step 0 結論：引入來源是否屬實、前提是否真的改變、替代方案是否公平比較，以及方案是否只是在原機制上再加一層檢查；
  - 檢查方案是否與真實實碼、型別與執行順序一致；
  - 檢查是否隱含競態、容量／位元組上限漏洞、權限或隔離退化、或與既有契約測試衝突；
  - 檢查是否夾帶單題過擬合或違反 `docs-lint`／`repo-boundaries` 規則。
- 主控逐條吸收審計意見：
  - 採納的阻塞項直接修訂進定稿規格；
  - 若有設計取捨分歧，在定稿中明寫理由；高風險邊界分歧須先向使用者確認再動工。
- 若為極微小的純文件或單行錯字修正，不須走完整審計；凡涉及宿主邏輯、工具契約、狀態機、權限或送達流程的改動，**一律先經 Codex GPT 6.3 Astra 審計再進實作**。

### Step 3：工程實作與測試（首選 Claude Opus 5.6 High；攔截則回退 OpenCode DeepSeek V4.1 Flash Max）
- 先依 §2.1 與 §2.2 將定稿規格整理成**純工程化實作派單**並在開頭附上【強制工程邊界聲明】，透過 `delegate_task` 派發給 **Claude Opus 5.6 High**（`role: "implementation"`, `mode: "async"`）：
  - 明確列出目標檔案清單、逐項實作要求、必須新增或更新的契約測試檔案，以及完成前必跑的命令；
  - 明確聲明禁止 `git commit`／`git push`、禁止啟動 Docker 題目或跑真實模型實驗。
- 若派發期間觸發安全攔截或服務中斷，立即依 §3.2 處置（取消委派、核對工作區零殘留、確認邊界後透過 `delegate_task` 回退委派 **OpenCode DeepSeek V4.1 Flash Max** 接手實作）。
- 若需並行實作多個彼此獨立的工作包，依 §5.1 拆分互斥檔案範圍，並於 `delegate_task` 指定 `isolation: "worktree"`（不手動在 shell 建立 worktree 給子代理）。

### Step 4：主控獨立驗證、反洩露檢查與收尾
無論實作由 Claude Opus 5.6 High 完成或由 OpenCode DeepSeek V4.1 Flash Max 回退完成，主控都必須獨立執行並核對以下檢查，全部通過才算完成：

1. **全套無模型確定性驗證**：
   ```bash
   npm run typecheck
   npm run build
   npm test
   ```
   > `npm test` 已涵蓋 `tests/contract/docs-lint.test.ts` 與 `tests/contract/repo-boundaries.test.ts`；若失敗一律修正內容，**不得調高基線或削弱測試斷言**。
2. **Diff 與合規抽核**：
   - 核對改動對準 Step 0 的根源：原失敗反例已有測試，原機制防止的問題仍有負向測試；若結論是取代，舊機制、設定鍵與角色檔說明已一併移除。
   - 檢查 `git status` 與 `git diff` 確認無未預期檔案、無單題名稱／解法／憑證洩露、無未授權變更（例如未追蹤的臨時檔）。
   - 若本次由 OpenCode DeepSeek V4.1 Flash Max 回退實作且涉及核心宿主邏輯（如 `ControlService`、RPC、HTTP／Callback 工具層、權限／隔離邊界），建議追加一輪 **Codex GPT 6.3 Astra 唯讀實作後覆核**（附 §2.1 聲明），確保獨立把關不缺席。
3. **文件與索引同步**：
   - 依 `docs/superpowers/README.md` 同步受影響的設計規格與索引狀態，明寫「已通過無模型確定性測試，真實模型行為收益尚未實測」（嚴格區分工程鏈路驗證與真實運行驗證）。
4. **交付邊界**：
   - 僅在使用者明確要求時才執行 `git commit` 或 `git push`。
   - 若後續需要進入真實模型驗證或題目批次評估，改銜接 [多模型做題工作流手冊](multi-model-solving-workflow.md) 並另行取得對象、模型與預算授權。

---

## 5. 並發開發與整合規則

並發只用於縮短彼此獨立的唯讀或互斥寫入工作；單一工作包的「方案設計 → 審核 → 實作 → 最終驗收」仍有依賴關係，不得跳過審核直接並行實作。

### 5.1 工程實作並發

- **派單前提**：僅在 Codex GPT 6.3 Astra 完成審計並定稿後，將實作拆成多個檔案／目錄寫入範圍完全不重疊的工作包，才可並行派發。
- **派單方式**：每個工作包各自以 `delegate_task`（`mode: "async"`）派給 Claude Opus 5.6 High，並指定 `isolation: "worktree"`；每個檔案同一時間只允許一個寫入者。
- **共享檔案序列化**：若多個工作包都需要修改同一核心檔案（例如 `ControlService`、共用型別、設定檔或同一份 `README`／spec 條目），必須序列化，或集中由同一個子代理處理。
- **回退隔離**：若某個 Opus 工作包觸發安全攔截或服務中斷，只對該工作包依 §3.2 回退委派 OpenCode DeepSeek V4.1 Flash Max；回退派單同樣附 §2.1【強制工程邊界聲明】，其他不相關工作包可繼續執行。
- **整合驗收**：各 worktree 完成後由主控依序檢視並合併 diff；整合完成後必須在整合後的工作區統一重跑 `npm run typecheck`、`npm run build`、`npm test`，不得以各子任務各自的測試結果替代整合驗收。

### 5.2 開發流程其他並發機會

- **方案設計並發**：Gemini 4 Neon 可按互不重疊的模組或風險主題並行產出設計草稿，但須由主控整合成單一定稿規格後再送 Codex 審核。
- **審核並發**：Codex GPT 6.3 Astra 可對多個獨立 diff／模組並行審核，或把大型改動拆成契約邊界、安全與測試覆蓋等獨立唯讀審核任務；每次派單皆附 §2.1【強制工程邊界聲明】，阻塞意見由主控統一收斂。
- **契約測試與文件草稿**：在定稿契約與檔案範圍互斥的前提下，獨立測試檔或規格草稿可與實作並行準備；但在整合驗收通過前不得標記為「已驗證」或同步為已完成狀態。
- **唯讀檢查並發**：反洩露掃描、`git diff` 抽核與 `docs-lint`／`repo-boundaries` 等唯讀檢查可並行；`npm run build` 會寫入 `dist/`，不得與其他讀寫 `dist/` 的步驟並行。
- **多條功能線並發**：彼此獨立的功能線可各自使用 worktree 並行推進完整的「設計 → 審核 → 實作」流程，但合併回主工作區、重跑全套無模型驗證與文件索引同步必須序列化進行。
- **邊界**：遭供應商安全拒絕的任務不得靠並發改派其他模型繞過；並發派單不得超出當次使用者授權的模型與範圍。

---

## 6. 快速檢查清單（派單與驗收前逐項核對）

- [ ] **已確認無跑題副作用**：本次流程全程為離線工程開發，無容器啟動、無目標連線、無真實模型解題 run。
- [ ] **已完成 Step 0 根源審查**：引入來源、當時前提、前提現況、補丁史與替代方案均有出處或標為 `unknown`；原失敗訊號若在修復後再現，已重新審查而非直接加補丁。
- [ ] **已呼叫 `orchestrator_capabilities` 核對模型可用性**：每條對話在首次 `delegate_task` 前確認 `gemini-4-neon`（方案設計）、`codex / gpt-6.3-astra`、`claudeAgent / claude-opus-5-6` 與 `opencode / "huoshan1/deepseek-v4.1-flash"`（`variant: "max"`）狀態；模型不可用時如實回報，不私自替換未授權模型。
- [ ] **Codex、Claude 與 DeepSeek V4.1 Flash Max 回退派單開頭皆含 §2.1【強制工程邊界聲明】**，且已按 §2.2 去除題名、攻擊鏈詞彙與非必要檔案引用。
- [ ] **遇 Opus 攔截時嚴守 §3.2**：不私自點選會修改 `/config` 的模型切換確認、先 `task_cancel` 並核對工作區無殘留，確認為純架構任務後才回退委派 OpenCode DeepSeek V4.1 Flash Max 實作，並於回覆中透明說明。
- [ ] **並發派單遵守 §5**：並行實作工作包寫入範圍互斥且各自使用 `isolation: "worktree"`；共享檔案已序列化；整合後已在主工作區重跑全套無模型檢查。
- [ ] **無模型全套檢查全綠**：`npm run typecheck`、`npm run build`、`npm test`（含 `docs-lint` 與 `repo-boundaries`）全部通過，且未調高任何 lint 基線。
