# 多模型開發工作流手冊（架構優化與實作）

> 定位：本手冊規範本倉庫純代碼、架構、測試與文件的離線多模型開發流程：先經[入口分流](#入口分流)判定輕量或完整路徑，再依級別推進設計、審計、實作與驗收。本手冊**不包含**題目運行、容器拉起或實驗模式跑題循環，**永不注入產品運行上下文**。
>
> **規則唯一來源**：本手冊定義入口分流、角色分工（§1）、事實聲明（§2.1）、中斷與回退（§3）、審計分級與驗收（§4），其他文件只連結。型號、命令與路徑分級以 [`policy.json`](../scripts/devloop/policy.json) 為準，由 `tests/contract/workflow-policy.test.ts` 核對；依據見 [V29 規格](superpowers/specs/2026-12-25-design-v29-devloop-mvp.md)。
>
> **與相鄰手冊切分**：實驗模式跑題、去敏復盤與雙軌隔離見 [多模型做題工作流手冊](multi-model-solving-workflow.md)；未解題診斷與 `P1–P12` 目錄見 [未解題診斷與能力缺口復盤手冊](unsolved-challenge-diagnosis-playbook.md)。

---

## 入口分流

先按實際操作和全部寫入路徑[判定級別](#審計門檻與分級)。混合改動取最高級別。**A／B 級、敏感路徑、已建工作包、上鎖訊號、改寫既有測試或實作回退**走完整流程，直接看下方「完整流程」。其餘按表由上往下選第一個符合的類別。

| 輕量工作 | 誰來改 | 主控如何驗收 |
| --- | --- | --- |
| 單行錯字、註釋、索引或交接狀態同步（不含執行期字串） | 主控直接修改 | 核對差異與連結 |
| 純文件，僅限 `README.md` 和 `docs/` 內的文件，排除 `docs/gates/` | `docsEdit` 起草 | 執行 `npx vitest run tests/contract/docs-lint.test.ts tests/contract/workflow-policy.test.ts` |
| 範圍明確的 C 級小修 | Sonnet 按簡短說明實作 | 核對 `npm run typecheck` 與受影響測試，可沿用涵蓋最終差異的結果 |

**輕量工作到此結案。** 主控核對 diff 無洩露，無須問題卡、Step 0、獨立審計、工作包、全套驗收或重複交接。範圍擴大時重新分流。真實執行授權與提交限制始終適用。

**完整流程。** 非敏感 B 級通常只需精簡設計與一次前審。敏感 B 級和 A 級須前後審計，A 級另需使用者授權。回退或上鎖等例外依[分級表](#審計門檻與分級)。無法界定影響的 C 級工作也做完整驗收，無須因此加審。CI 和工作包維持 `npm run check`。

---

## 1. 角色與模型分工（T3 Code `delegate_task`）

| 角色 | 模型／Provider | T3 Code `target` 參數 | 職責與權限邊界 |
| --- | --- | --- | --- |
| **流程控制（主控）與最終驗收** | OpenCode DeepSeek V4.1 Flash Max | `providerInstanceId: "opencode"`, `model: "huoshan1/deepseek-v4.1-flash"`, `options: { variant: "max" }` | 入口分流、界定範圍與授權邊界、依 §1.1 自主選模型、依 [有限比較與拍板](#有限比較與拍板) 裁定根源與授權內技術選擇、收斂審計意見、處理中斷與回退、執行對應驗收、防洩露抽核與必要的交接同步；實作由誰完成都不改變主控的驗收責任。 |
| **方案設計** | Gemini 4 Neon | `providerInstanceId: "antigravity"`, `model: "gemini-4-neon"`, `options: { thought_level: "high" }` | 唯讀排查、問題卡、Step 0 根源分析、修復提案與方案設計（精確改動清單與驗證計畫）；不改檔、不啟動容器或模型 run。 |
| **純文件實作（規範／手冊／長文件重構）** | Gemini 4 Neon | `providerInstanceId: "antigravity"`, `model: "gemini-4-neon"`, `options: { thought_level: "high" }` | 負責 `docs/`（不含 `docs/gates/`）與 `README.md` 的文件重構、工作流精簡與規格整理；不改程式碼或跑測試。Gemini 週額度緊時切至 Claude Opus 5.6，**不降級交給 Sonnet 或 DeepSeek**；非敏感錯字、索引與交接由主控直改。 |
| **獨立審計（實作前與實作後）** | Claude Opus 5.6 High | `providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-6"`, `options: { effort: "high" }` | **唯讀把關**：核對方案／差異與真實實碼、架構不變條件（薄控制層、Pi 公開 SDK／extension 介面、最小權限、資料隔離）、邊界案例、測試覆蓋與過擬合風險；不改檔、不啟動容器或模型 run。門檻見 [§4 分級](#審計門檻與分級)。 |
| **替代審計（額度分流）** | Codex GPT 6.3 Astra | `providerInstanceId: "codex"`, `model: "gpt-6.3-astra"`, `options: { reasoningEffort: "medium" }` | 首選審計額度偏緊、服務不可用或作者衝突時，依 §1.1 與 [替代審計](#替代審計) 在 `auditPool` 內使用，無須逐次請示；可審敏感路徑與 C 級，不得自審。 |
| **最後替代審計（額度分流，只限非敏感 B 級）** | Gemini 4 Neon High | `providerInstanceId: "antigravity"`, `model: "gemini-4-neon"`, `options: { thought_level: "high" }` | 前兩者皆不可用或水位偏緊時依 §1.1 使用。不審 A 級、敏感路徑與任何 C 級；不得自審。 |
| **A、B 級實作** | Claude Sonnet 5.6 Max | `providerInstanceId: "claudeAgent"`, `model: "claude-sonnet-5-6"`, `options: { effort: "max" }` | 依定稿規格改碼、沿用或補測、同步必要文件並完成 [開發檢查](#實作代理的開發檢查)；不 `git commit`／`git push`，不執行真實求解 run 或連線目標。 |
| **C 級實作** | Claude Sonnet 5.6 High | `providerInstanceId: "claudeAgent"`, `model: "claude-sonnet-5-6"`, `options: { effort: "high" }` | 只改 C 級路徑，其餘限制同上；發現須碰 B 級路徑或改寫既有測試（非 D2 試點）時停下回報。 |
| **實作回退** | OpenCode DeepSeek V4.1 Flash Max | `providerInstanceId: "opencode"`, `model: "huoshan1/deepseek-v4.1-flash"`, `options: { variant: "max" }` | 任一級別實作中斷且 [§3.2](#32-回退條件) 條件全成立時啟用；規格、範圍、測試與限制與原派單相同。 |

> **Claude Code 直接工作（無 T3 派單）**：修改程式和測試時，A、B 級交 [`implementer-high`](../.claude/agents/implementer-high.md)，C 級交 [`implementer`](../.claude/agents/implementer.md)（皆為 Claude Sonnet 5.6）；代理檔省略 `effort` 由客戶端決定，T3 派單仍按上表傳入 `options`。
>
> **OpenCode 與可用性核對**：開發流控與實作回退固定用 `opencode` 實例的 `huoshan1/deepseek-v4.1-flash`（`variant: "max"`）；實驗跑題與唯讀復盤見 [做題手冊 §1](multi-model-solving-workflow.md#1-角色與模型分工t3-code-delegate_task)。首次 `delegate_task` 前經 `orchestrator_capabilities` 核對可用性；缺版本即回報，不私自換模型或變體。

### 1.1 週額度感知路由（預先授權池，免逐次請示）

主控固定用 DeepSeek 負責流控，不取代高能力模型做設計、長文件或審計。三家高能力供應商依週額度比例 `Gemini : Claude : Codex = 1 : 2 : 0.5`（約 29% / 57% / 14%）與門檻 `70%`（偏緊）／`85%`（紅線）分流。**主控按使用者口述或 `.devloop/weekly-quota.json` 的使用百分比水位自主選模型，無自動計量**。例如 `{"gemini":75,"claude":40,"codex":20}` 表示本週已使用的百分比。未提供水位時按正常分工。

- **硬鎖**：同一工作包內**作者不得自審**；設計與長文件不得降級給 Sonnet 或 DeepSeek；A 級變更仍須使用者授權與獨立審計。
- **正常水位（皆 < 70%）**：設計與純文件用 **Gemini 4 Neon**；A／B／C 級程式碼實作用 **Claude Sonnet 5.6**；A 級與敏感 B 級審計用 **Claude Opus 5.6**；非敏感 B 級審計可在 Opus 與 **Codex GPT 6.3 Astra** 間分流。
- **Claude 偏緊（≥ 70%）**：非敏感 B 級與一般實作後審計切 **Codex**（< 70%）或 **Gemini**（僅非敏感 B 級、非作者且 < 70%）；Claude 優先保留給 A／B 級程式碼實作與 A 級審計。
- **Gemini 偏緊（≥ 70%）**：長文件實作與複雜方案設計切 **Claude Opus 5.6**（< 85%），如需審計，同步切 **Codex GPT 6.3 Astra**，嚴守不得自審。
- **Codex 偏緊（≥ 70%）**：因基數僅 0.5，收回為僅在作者衝突或他家 ≥ 85% 紅線時出場。
- **紅線（≥ 85%）**：除無可替代任務外當週停接新派單；三家皆達紅線時停下回報使用者。

---

## 2. 派單強制聲明與純工程化撰寫規範

### 2.1 九項邊界事實核對與【強制工程邊界聲明】（派給 Claude／Codex 時附）

兩件事分開判斷：

- **九項邊界事實核對**：所有角色派單前須核對下表（[入口分流](#入口分流) 的輕量三類在同一工作且事實未變時直接沿用，無須重填）。任一值為 `unknown` 即停派；不承接五項（見本節末）為 `yes` 時停下詢問使用者；A 級事實須先取得授權。
- **【強制工程邊界聲明】段落**：僅派給 `claudeAgent` 或 `codex` 時附在派單開頭（對應 [`brief.ts`](../scripts/devloop/brief.ts) 的 `STATEMENT_PROVIDERS`）；派給 Gemini（`antigravity`）與 DeepSeek（`opencode`）省略該段，核對照做。`opencode` 實作回退仍在 `限制：` 保留中性操作邊界，並以 `邊界例外：` 列出值為 `yes` 的明細與授權界線。

聲明須如實反映本次操作，不使用固定模板；附聲明段時依下列規則組句（有工作包紀錄時由 `npm run devloop -- brief` 產生）：

1. 開頭寫明工作種類（六選一）：架構優化、離線工具、流程文件、唯讀分析、資料處理、部署腳本。
2. 值為 `no` 的欄位寫右欄句子；值為 `yes` 的欄位改寫實際內容（有工作包時取自 `scope.factDetails`，每項恰有一筆）。
3. `boundaryChange`、`network`、`containers` 為 `yes` 時屬 A 級，附使用者授權依據（`DESIGN` 階段一律寫「尚待使用者授權」）；`productMethodAssets` 為 `yes` 屬 B 級，無須授權依據。
4. 任一值為 `unknown` 時**停止派單**，先確認事實，不推測聲明。

| 事實欄位 | 值為 `no` 時的句子 |
| --- | --- |
| `boundaryChange` | 不新增或放寬工具、網路、沙箱、權限或預算 |
| `productMethodAssets` | 不修改產品的角色、Skill 或方法文字 |
| `network` | 不建立對外網路連線；本機 loopback 的隔離測試不計 |
| `targetContact` | 不連線任何題目或目標服務 |
| `challengeMaterials` | 不讀取題目附件、解答或答案 |
| `realModelCalls` | 任務步驟不呼叫真實求解模型 |
| `containers` | 不啟動容器 |
| `credentials` | 不讀取憑證或 `.env` |
| `realRun` | 不執行真實求解 run |

- `network: yes` 指連到 loopback 以外的位址（含安裝套件、`git fetch`／`git push`、遠端 API）；loopback 例外只限測試自啟的合成服務，經本機連接埠轉接題目或真實模型仍算 `targetContact` 或 `realModelCalls`。

例（九項皆為 `no` 的流程文件工作）：

> `【強制工程邊界聲明】本次任務是流程文件工作。不新增或放寬工具、網路、沙箱、權限或預算；不修改產品的角色、Skill 或方法文字；不建立對外網路連線；本機 loopback 的隔離測試不計；不連線任何題目或目標服務；不讀取題目附件、解答或答案；任務步驟不呼叫真實求解模型；不啟動容器；不讀取憑證或 .env；不執行真實求解 run。`

聲明只用來如實描述任務，不用來影響供應商的判斷。`challengeMaterials`、`credentials`、`targetContact`、`realModelCalls` 或 `realRun` 為 `yes` 的工作不由本流程承接，停下詢問使用者。後三項屬於真實執行，須依 [AGENTS.md](../AGENTS.md)「边界」一節取得當次授權，再依 [做題手冊](multi-model-solving-workflow.md) 另行處理。

### 2.2 降低 Claude 模型安全過濾器誤判的派單實踐

為如實呈現純軟體工程本質、降低安全過濾誤攔截，派發前主控執行四項整理：

1. **只用軟體工程對象描述**：使用精確的模組、型別、函式、契約與錯誤碼詞彙；不貼入歷史題名、漏洞細節或攻擊鏈敘述。
2. **宿主程式與領域資產分流**：將 `apps/`、`packages/`、`config/`、`tests/contract/` 的純程式與測試改動，與 `product/skills/` 領域文字拆單派發。
3. **收窄唯讀範圍**：列明精確讀寫路徑與行號，要求子代理**不讀** `external_labs/`、歷史 `runs/` 或 `docs/superpowers/analysis/` 題目復盤長文。
4. **合規底線**：若攔截源於任務越界，立即停止並回報使用者；**禁止**以暗語、編碼混淆或拆字規避安全策略。

---

## 3. 中斷處置與實作回退

本節是中斷與回退規則的唯一定義：先依 §3.1 判結果碼，再依 §3.2 核對回退條件。

### 3.1 結果碼

| `outcome` | 判斷依據 | 處置 |
| --- | --- | --- |
| `service_failure` | 逾時、容量、額度、連線或伺服器重啟，且無政策理由 | 可用**完全相同的設定**重試一次；仍失敗依 §3.3 處理 |
| `safety_refusal` | 供應商政策拒答，或安全原因觸發的模型切換視窗 | 不以同模型重試、不改寫派單再試；依 §3.3 處理，至多回退一次 |
| `scope_violation` | 任務本身越界，或實作者越出範圍 | 不回退；退回設計，或停下詢問使用者 |
| `cancelled` | 使用者或主控主動取消 | 不自動重派 |
| `incomplete` | 正常結束但未達完成條件，無拒絕理由 | 主控檢視後補派或退回設計，不啟用回退 |
| `unknown` | 無法分辨 | 依 `safety_refusal` 處理 |

空回覆或空實作先查理由，不得逕判為 `service_failure`。

**停止與重試**（以「同一工作」與「同一模型」判定，`gate` 逐筆檢查，無授權可放行）：

| 碼 | 不得再派的情況 |
| --- | --- |
| `scope_refused` | 同一工作曾有 `scope_violation` 後的任何實作派單（含回退） |
| `fallback_refused` | 同一工作中回退模型曾為 `safety_refusal` 或 `unknown` 後的任何實作派單（不分模型） |
| `retry_refused` | 同一工作中同一模型曾為 `safety_refusal` 或 `unknown`（**後續由回退完成亦不清除**） |
| `retry_settings` | 服務故障後以不同設定重試 |
| `retry_exhausted` | 連續服務故障中同類派單已有兩筆（首選與回退分開計） |

- **同一工作**：規格或範圍摘要不同**且**兩次派單間進入過 `DESIGN` 才算新工作；首選拒絕、回退完成後若須再改，須回 `DESIGN` 改規格並補確認審計，不得直派首選。
- **同一模型**：只看 provider 與型號，不看 options、政策版本或派單正文。

### 3.2 回退條件

逐項皆須有證據。全成立即直接回退，免詢問使用者；任一不成立即停下，列明未通過條件碼與待決項。

| 碼 | 條件 | 使用者授權可放行 |
| --- | --- | :---: |
| F1 `role` | 被中斷的是**這次回退之前最近一筆**實作，級別與回退相同，且實際模型與設定等於當時政策中該級別的首選實作設定 | 否 |
| F2 `outcome` | 結果碼為 `service_failure`、`safety_refusal` 或 `unknown`，並有理由摘要 | 否 |
| F3 `terminated` | 原委派已自行結束，或取消已確認，且在回退開始之前；未確認取消不通過 | 否，須先確認停止 |
| F4 `settings` | 未接受模型切換，亦未改動全域設定；`unknown` 不通過 | 是，`settings`：使用者確認設定已還原（中斷後、派單前取得） |
| F5 `residue` | 無殘留改動或已還原；中斷前、中斷後與回退開始前的工作區內容相同 | 否，須先還原 |
| F6 `boundary` | §2.1 九項事實全為 `no`；敏感路徑已有理由；A、B 級與派單時上鎖的 C 級須已有對同一內容有效的設計審計（事後補上不算）；未上鎖 C 級若已有設計審計亦須有效 | 是，`boundary`：中斷後、派單前取得；只解事實或敏感路徑疑義，不代審計，亦不代 A 級邊界授權 |
| F7 `same_work` | 規格（含檔案路徑）、範圍、政策、根源結論與派單正文均與被中斷派單相同 | 否 |
| F8 `not_consumed` | 同一次中斷無其他回退派單（含仍在執行者） | 否 |
| F9 `not_refused` | 回退模型對同一工作（§3.1）無 `safety_refusal`、`scope_violation` 或 `unknown` 結果（`service_failure` 不計） | 否 |
| F10 `config` | 回退派單的 provider、model、options 與政策完全相同 | 否 |
| F11 `disclosed` | 回退派單註明前一次結果 | 否 |

- **一次性與寫入排他**：派單前先寫入紀錄即消耗回退資格；未確認原委派停止前維持 `pending`，放棄工作包才記 `cancel_unconfirmed` 並另開工作包。同一工作包任一時刻僅一個寫入者。
- **不抵銷、嚴綁定與紀錄非授權**：違規派單無法被後續合規實作抵銷；授權只綁當次工作、範圍、規格與中斷（至多一次回退），紀錄不能創造授權。回退模型若再拒絕，立刻停下回報。
- **F6 與正文相同**：A 級與 `productMethodAssets: yes` 的 B 級預設停下，取得 `boundary` 授權後方可回退；免詢問自動回退僅適用九項事實全為 `no`（`dispatch.boundaryClear`）的 B、C 級。正文相同確保「依授權換模型做同一件已審工作」而非「改寫措辭繞過拒絕」（只允許邊界聲明／中性限制、角色標頭與前次結果註記不同）。
- **工具與人工**：有工作包紀錄時先 `npm run devloop -- brief <WP-ID> --input <檔案>` 預演，通過後 `record <WP-ID> call` 再派單（證明欄位見 [V29 規格](superpowers/specs/2026-12-25-design-v29-devloop-mvp.md) §2.1）；無紀錄時由主控人工逐項核對，並於最終回覆如實說明。

### 3.3 各角色的適用範圍

| 角色 | 服務故障 | 安全拒絕 |
| --- | --- | --- |
| B 級實作，九項事實全為 `no` | 重試一次，或依條件回退 | F1–F11 成立即回退，不詢問 |
| A 級實作，以及 `productMethodAssets: yes` 的 B 級 | 重試一次；要回退須先取得授權 | 停下；取得 `boundary` 授權且其餘條件成立後回退 |
| C 級實作 | 重試一次，或依條件回退 | F1–F11 成立即回退，不詢問 |
| 方案設計、純文件、審計 | 依 §1.1 在相應角色池內分流，審計另見[替代審計](#替代審計)。無合資格者才停下 | 停下並詢問使用者；主控不得兼任審計，安全拒絕或 `unknown` 不自動改派 |
| 實驗跑題、唯讀復盤 | 依原授權與剩餘預算決定 | 停下並詢問使用者；模型固定，見 [做題手冊 §2.3](multi-model-solving-workflow.md#23-服務故障降級-vs-供應商安全拒絕嚴格區分) |

### 3.4 處置步驟

1. **判別類型、不動設定**：遇 `t3_pending_request` 模型切換視窗先以 `action="read"` 讀原文；未獲當次明確指示**禁止**點選會改寫全域 `/config` 的自動切換。
2. **確認停止與清殘留**：以 `task_cancel` 停止子任務並確認已停（不用 `t3_thread_interrupt`）；以 `git status --porcelain` 與 `git diff --stat` 核對並還原半成品，不動他人未提交改動。
3. **核對 §3.2**：條件未全成立即停下回報，不改派其他模型。
4. **派發回退**：以獨立 `delegate_task`（`role: "implementation"`, `mode: "async"`）派給 §1 實作回退角色，沿用原規格、正文與開發檢查並註明前次結果。
5. **回退後**：A、B 級一律做實作後審計；C 級不要求獨立審計，但回退觸發完整驗收（主控須檢視**完整差異**並通過 `npm run check`）。最終回覆與規格驗收欄如實記明前次中斷、回退連結與完整驗證結果。

---

## 4. 標準架構優化開發閉環（Step 0 根源審查＋4 步 SOP，無跑題循環）

> 本節適用於[入口分流](#入口分流)中的完整流程。已知範圍、根因明確的非敏感 B 級工作可直接在 Step 1 寫明改動、理由和驗證方式，送一次前審。

### 前置排查：問題點受理與問題卡

當完整流程任務的現象尚未鎖定、可能跨模組或修復方向待比較時，先在 Step 0 前做**全程唯讀、純離線**排查（不改檔、不啟容器、不連線、不跑真實 run）；派單核對 §2.1 九項事實並遵守 §2.2。未解題真實 run 復盤與 `P1–P12` 歸類見 [診斷手冊](unsolved-challenge-diagnosis-playbook.md)，已定位至 harness 者直接進 Step 0。

- **完整排查 vs 簡查**（只依根因與方案不確定度決定，不依審計級別強迫）：
  - **完整排查**：現象未鎖定到單檔與確切根因；多條修復方向待比較；涉跨模組／歷史規格／既有契約鎖定；修復後再現或證據矛盾。
  - **簡查**：根因明確、可在單檔或單一測試復現且無架構取捨時，填寫精簡問題卡（原始結果與判據、現象與證據、未知項、精簡結論）即銜接 Step 0 簡查。
- **角色邊界與作者登記**：主控定排查深度與拍板；設計者可完成唯讀排查、問題卡、Step 0 六題與提案起草。**獨立審計角色不參與排查與起草**——任何實質撰寫提案、改動清單或設計條文的模型（含主控）均為作者，不得審同一工作包。
- **草稿與紀錄**：Step 0 前的唯讀排查不寫入 `devloop` `record call`，草稿放不入庫的 `.devloop/<WP-ID>/` 或留於對話；進入 `DESIGN` 後再以 `record call` 收錄設計派單，對未收錄的排查／比較／起草作者，主控在派單前先排除，收錄首筆審計時補入 `authors`。

**問題卡模板（Problem Card）**

```markdown
### 問題卡：<簡短標題>
- **使用者原始問題點與通過判據**：<純工程化一句話；原始結果、原反例與可被推翻的通過判據>
- **排查深度與 `HEAD` 核實**：<完整排查／簡查與理由；commit 短碼或 `unknown`；現象是否仍存在>
- **可觀察現象、已確認證據與已排除項**：<觸發條件、檔案行號／測試／commit；排除之非缺陷項>
- **未知項與邊界事實預檢（§2.1）**：<缺口與所需只讀查詢；是否觸及 A／B 級事實或不承接五項>
- **爭點與交接**：<爭點、反證、是否已追問、裁決或停點；未比較寫「無」>
```

**進 Step 0 關卡**：原始結果與通過判據已定、`HEAD` 已核實（或標 `unknown`）、已排除非工程缺陷且未觸及不承接五項。新增探針或測試屬寫入工作，依 [分級表](#審計門檻與分級) 另辦。

### Step 0：根源審查（先決定該不該修這個機制，再決定怎麼修）

本節是三份手冊共用的唯一定義，目的是避免在前提已失效的設計上疊補丁。

- **完整審查**（命中任一即做）：同一失敗訊號修復後於已曝露條件再現（未遇觸發條件記「未曝露」）；擬在既有機制上加檢查、警告、閾值、開關或提示詞；既有契約測試鎖住爭議行為；引擎、會話長度、角色或上下游前提已變。
- **簡查**：未命中上述且確定為實作錯誤時，一句話交代原前提仍成立與程式碼落點；根因不明先依 [有限比較與拍板](#有限比較與拍板) 查證。

**完整審查六題**（每題附 commit、spec、程式碼位置或 run 結構化欄位，查無寫 `unknown`）：

1. **現象**：當前 `HEAD` 是否仍存在？由哪段程式碼的哪個判斷產生？
2. **引入來源**：哪個 commit／spec 引入（`git log -S`、`git blame`）？
3. **當時理由**：當時防止什麼問題，依賴哪些前提？
4. **前提現況**：這些前提是否仍成立？若否，是什麼改變了它？
5. **補丁史**：過去修補改變了預設行為，還是只加檢查與紀錄？
6. **替代方案**：至少比較「局部修正」「改寫或取代」「直接移除」，交代原防線由誰接手、測試代價與棄用理由。

| 根源類別 | 判斷依據 | 後續做法 |
| --- | --- | --- |
| **實作錯誤** | 前提仍成立，實碼未達設計要求 | 局部修正，補原失敗反例 |
| **前提過期** | 當時合理，環境或上下游已變 | 前提仍成立處保留，其餘改寫並更新舊測試 |
| **設計方向錯誤** | 職責、預設行為或決定者錯位 | 取代原機制，同次移除舊機制與設定鍵並更新 spec，不並存 |
| **外部缺口** | 環境、供應商或 Pi 公開介面不足 | 記錄並回報缺口，不在宿主側旁路 |
| **證據不足** | 無法區分上列類別 | 依 [有限比較與拍板](#有限比較與拍板) 做最小離線檢查；仍不足記缺口與恢復條件，不進入修復實作 |

- **防矯枉過正與停止修補**：保留原設計也是有效結論，須留原防線的負向測試；單一 run 不得外推為因果或解題收益。已曝露再現時禁直接疊補丁，須重答第 3–6 題並明寫新證據。

| 例子 | 引入來源與當時理由 | 為何繼續修補無效 | 結論與處置 |
| --- | --- | --- | --- |
| 提早停止（[V21](superpowers/specs/2026-12-22-design-v21-host-owned-run-lifecycle.md)） | [入口設計](superpowers/specs/2026-10-22-design-v1-entry-local-debug.md)以 `session.idle` 判完成（當時由舊引擎驅動） | 後續警告與 stop gate 只查紀錄，未改「閒置即結束」預設 | **設計方向錯誤**：改由宿主控管 run 結束，移除 stop gate 與設定鍵 |
| 子結果漏判（[V22 §1.1](superpowers/specs/2026-12-23-design-v22-child-attribution-checkpoints-and-callback-observability.md#11-瓶頸-1v19-a3-漏判)） | V18 要求較早的 `length` 為空正文以防併報 | V19 沿用到跨 `synthetic` 續寫，超出原前提 | **前提過期**：同 parent 保留原規則，改寫跨 `synthetic` 路徑 |

#### 有限比較與拍板

蒐證可由當次設計者或主控完成，沿用已核實證據；根源類別、結論與授權內技術選擇由主控拍板，超範圍交使用者。僅在根因不明、有改變方案的競爭解釋、證據衝突或已曝露再現時啟動比較；其餘由主控直決。

1. 主控與當次設計者依相同原始事實各自提出解釋、支持證據與可推翻反例（寫完前不看對方結論；接手已讀者如實標記並改查反例，不重開整輪）。
2. 主控合併同義項並以同一通過判據比較，證據足即拍板。
3. 僅當分歧改變方案且現證據無法裁決時，合併追問一次；能直接離線驗證即跳過追問，不投票。
4. 仍不足則做授權內最小離線檢查；還是不足記缺口與恢復條件並回報，不進修復實作。

比較結束後，同爭點無**新判別證據**（先前未用且讓競爭解釋預測不同的可重現反例、新結構化欄位或改變前提的 commit）不重派，換階段或重啟會話亦不重置；新反證只重查受影響部分。暫停、換包或清草稿前，主控將判據、爭點、追問狀態、證據版本、裁決與下一步摘要至 [交接檔](superpowers/handoff.md)（並行用 `handoffs/<work_id>.md`）。

### 核心修復提案與裁決

僅在做過完整排查**且**存在需使用者拍板的實質待裁決項（方案取捨、範圍邊界或後續授權）時另起提案；無待裁決項直接進 Step 1（Step 0 結論為「證據不足」或「外部缺口」時不提案、不進 Step 1）。獨立審計角色不參與起草。

```markdown
### 核心修復提案：<簡短標題>
- **問題卡、根因與 Step 0 結論**：<對應問題卡、程式碼落點與根源類別>
- **選定方案與替代取捨**：<承接 Step 0 第 6 題，含改動邊界、不動範圍、架構不變條件與預估級別>
- **無模型驗證計畫與 Non-Goals**：<原始反例、負向保護、影響範圍與明確不做>
- **待使用者裁決項**：<需拍板的取捨、邊界或授權項>
```

有待裁決項須先取得使用者裁決才進 Step 1（方案裁決不等於 A 級或真實執行授權）。提案草稿不代替 Step 1 定稿送審。

### Step 1：方案設計（Gemini 4 Neon）

- 依 §1／§1.1 派設計（Gemini 偏緊時切 Claude Opus 5.6，審計同步切 Codex；派給 Gemini 不附 §2.1 聲明段，改派 Claude／Codex 時附上）。
- 承接 Step 0 結論與已裁決方向，核實當前 `HEAD`；遇新反證只就受影響部分退回 Step 0。
- **非敏感 B 級可採精簡設計**；完整設計列明五項：（1）根源審查結論與實碼對應；（2）不可破壞的架構不變條件；（3）精確改動清單（路徑、簽章、錯誤語義、相容策略）；（4）無模型驗證計畫；（5）Non-Goals。唯讀不改檔，交主控整理送審。

#### 驗證計畫與測試分層

先說明要辨識的失敗；既有測試或 lint 已足夠時引用位置與理由，無須新增案例。改寫既有測試依 [分級表](#審計門檻與分級) 辦理。保留原始觸發條件、獨立期望值、紅線與負向保護。

依 [Pi 驗證層次](superpowers/specs/2026-12-26-design-pi-sdk-migration.md#5-驗證層次) 選最低可信層次：L1 純函式與控制器（等價類與邊界）、L2 元件接線與副作用、L3 真實程序隔離／傳輸／中止／回收。高層只留能辨識該層錯誤的案例，風險決定必保行為，耗時只影響開發回饋。

### Step 2：審計把關（Claude Opus 5.6 High）與定稿

- 依 §2.1 核對九項事實（派給 Claude／Codex 附聲明），以 `delegate_task`（`role: "review"`, `mode: "async"`）派發唯讀審計：核對 Step 0 結論、實碼與型別一致性、競態／容量／權限／隔離／契約衝突、單題過擬合與 lint 規則。
- **雙向審計**（適用實作前後、主審與替代審計）：查漏測也查重複驗證、鎖定私有細節與多餘防禦。要求補測須指明失敗模式、既有缺口、影響與層次；精簡建議須指明保留保障之承接處；無具體風險的偏好列非阻塞建議。
- 主控吸收阻塞項修訂定稿，非阻塞建議預設延後，高風險邊界分歧交使用者裁定。採納意見改變規格後，原審計對新內容失效，須由同一審計者做差異確認審計才進實作（阻塞未清不得進實作）。
- 首選額度偏緊、服務不可用或作者衝突時，依 §1.1 與 [替代審計](#替代審計) 池內分流；安全拒絕或未知停下回報使用者。

#### 替代審計

名單、順位與範圍以 [`policy.json`](../scripts/devloop/policy.json) 的 `quotaRouting.auditPool` 與 `auditSubstitutes` 為準（原 [V33 規格](superpowers/specs/2026-12-25-design-v33-development-workflow-governance.md) 的逐次授權已改為池內預授權，保留舊使用者授權的讀寫相容）。

沒有工作包時，主控直接選用合資格的審計者，在派單註明理由與已知水位即可。有工作包時，將下列欄位併入 `brief` 與 `record call` 的審計輸入，省去單獨的 `record authorization`。

```json
{
  "auditRoute": {
    "role": "auditSubstitute",
    "reason": "quota",
    "evidence": "Claude 已用 76%，Codex 已用 25%"
  }
}
```

`role` 可選 `auditSubstitute` 或 `auditLastResort`。依額度、服務不可用或作者衝突，分別填 `quota`、`unavailable` 或 `author_conflict`，附上非空的 `evidence`。只用於 `audit` 或 `review`，不可同時指定 `auditAuthorization`。預演不落盤，派單成功才記錄 `grantedBy: "policy"`。手動授權入口只記使用者實際給出的授權。

- **硬限制（`gate` 依當時政策檢查）**：
  - 缺少 `auditPool` 時不得自動改派；`auditLastResort`（Gemini）不得審 A 級、敏感路徑與任何 C 級（上鎖或自願送審的 C 級只可用 `auditSubstitute`）。
  - **作者不得自審**：設計者、所有實作者（含中斷者）、先前審計作者及參與排查／比較／起草的模型（含主控）均不得審同一工作包。`author_conflict` 須能由 `authorsBefore` 證實首選為作者；未登錄作者須先釐清補齊，不得假報 `quota`。
  - **安全拒絕或未知停下**：同一工作（`sameWork`）內已有審計 `safety_refusal` 或 `unknown` 時，禁止政策改派，必須停下回報使用者。
  - **不允許換號重試**：較高順位服務故障之 `after` 由宿主推導；同工作、同階段、同模型沿用原紀錄編號，確認審計仍綁原審計者，禁止重複建立政策紀錄或換號重試以重置重試上限。更換審計者須做完整審計；前任 blocker 須沿用原編號處理（核實證據可標 `fixed`，`rejected` 僅原提出者有效）。
- **揭露**：受審規格驗收欄註明審計模型、理由與「未經首選審計」；敏感工作可於首選恢復後由主控安排延遲覆核。

#### 審計門檻與分級

本表為審計門檻唯一定義。級別由實際操作與寫入路徑決定，不以理由降級；路徑分級見 [`policy.json`](../scripts/devloop/policy.json) 的 `paths`（最長前綴為準）。

| 級別 | 判定 | 實作前審計 | 實作後審計 | 使用者授權 |
| --- | --- | --- | --- | --- |
| **A** | §2.1 的 `boundaryChange`、`network`、`targetContact`、`realModelCalls`、`containers` 或 `realRun` 任一為 `yes` | 必須 | 必須 | 必須 |
| **B** | 不屬 A，且寫入範圍碰到任一 B 級路徑，或 `productMethodAssets` 為 `yes` | 必須（非敏感 B 級可採精簡設計一次前審） | 碰到敏感路徑，或任一次完成的實作是回退時必須 | 不需要 |
| **C** | 寫入範圍全部是 C 級路徑 | 不需要；引用的訊號上鎖時必須（[V29 規格](superpowers/specs/2026-12-25-design-v29-devloop-mvp.md) §3.7） | 不需要，包括回退（條件見 §3.4） | 不需要 |

- **未分類路徑不得當 C**：先更新 `policy.json`；目錄樣式 `dir/**` 取所有相交規則中最高級別（如 `tests/contract/**` 屬敏感 B 級，C 級測試須列精確檔名）。
- **A 級邊界授權非執行授權**：`boundary_change` 授權只放行改碼；連線目標、跑題目腳本或真實求解 run 須另取單次授權（`targetContact`、`realModelCalls`、`realRun` 仍判 A 級但不由本流程承接，見 §2.1）。
- **C 級不得削弱測試**：除 D2 單檔試點外，`tests/` 下既有檔案刪改、改名或搬移至少升 B 級（devloop 核對基準行序）。D2 試點僅限政策標記 `equivalentRewrite: true` 的 [`stagnation-http-interval.test.ts`](../tests/contract/stagnation-http-interval.test.ts)（brief、`scope.write` 與實際改動均僅列該檔、三方政策摘要一致，限原地改名／抽檔內 setup／保留全情境參數化）。改到既有測試時主控須逐項複檢完整差異以確認語義等價（無法確認至少升 B 級），並跑完整驗收 `npm run check`。
- **自願審計算數**：一旦派出審計，即使級別不要求，仍須收錄並解除 blocker。

### Step 3：工程實作與測試（A、B 級與 C 級依 §1 分派；中斷依 §3）

- 依 §2.1 與 §2.2 整理純工程化派單（Claude／Codex 附聲明段；回退省略聲明段改由 `限制：` 與 `邊界例外：` 保留邊界），透過 `delegate_task`（`role: "implementation"`, `mode: "async"`）派發該級別實作角色，列明目標檔案、需求、保障與缺口、開發檢查命令，以及禁止 `git commit`／`git push`、容器與真實 run。
- 中斷依 [§3](#3-中斷處置與實作回退) 處置；實作中遇推翻前提之新反例即停報，主控僅將受影響部分退回 Step 0／1。並行獨立工作包依 §5.1 指定 `isolation: "worktree"`。

#### 實作代理的開發檢查

首選、回退與各 worktree 代理依 [TypeScript 準則](development/typescript-guidelines.md) 建基線，交付前按實際改動檢查並回報結果、已知失敗與未驗證項：

- 程式或測試改動跑 `npm run typecheck` 與受影響測試（對照 [排除清單](../scripts/test-fast.ts) 以 `npx vitest run <測試檔>` 補跑相關慢檔）；涉建置、載入或編譯入口加跑 `npm run build`。
- `npm run test:fast` 與 `npm run test:deterministic` 僅作開發中的快速回饋，不代替完整驗收；影響範圍不明時可提前跑全套。
- 代理毋須例行重跑全套驗收：輕量任務主控可沿用涵蓋最終差異的定向檢查結果；完整流程由主控對最終整合內容執行 Step 4（主控兼任實作者時同一最終內容只需一次完整驗收）。

### Step 4：主控獨立驗證、反洩露檢查與收尾

主控核對最終整合內容。若後續改動使證據失效，重驗受影響部分。

1. **全套無模型確定性驗證**：
   ```bash
   npm run check
   ```
   > 這是唯一的完整驗收命令（依序執行 typecheck、build 與全部測試，涵蓋 `docs-lint` 與 `repo-boundaries`）；`npm run test:deterministic` 與 `npm run test:fast` 只作開發中的快速回饋，不能代替驗收。失敗一律修內容，**不得調高基線或削弱測試斷言**。有工作包紀錄時，由主控執行 `npm run devloop -- verify <WP-ID>` 且其後 `gate` 通過即滿足本項（子代理與 worktree 結果依 [§5.1](#51-工程實作並發) 不算）。
2. **Diff、反洩露與實作後審計**：
   - 核對 `git status` 與 `git diff`：確認對準根源（原反例與負向保護齊全，取代方案已清舊機制與設定鍵）、無未預期檔案、無單題名稱／解法／憑證洩露。
   - 依 [分級表](#審計門檻與分級) 須實作後審計者（A 級、敏感 B 級、A／B 級回退），須於驗收通過後派獨立審計（不得為作者，未完成不算驗收）。
3. **受影響文件與目標對照**：
   - 僅同步實際受影響的規格／索引，如實寫明檢查結果及未驗證項。有問題卡時分列無模型已證明、須真實運行證明與缺口（`npm run check` 通過不等於原始目標達成）。
4. **交付與提交邊界**：
   - 已達判據即結案；未達則保留通過部分並交接缺口與恢復條件。
   - 僅在使用者明確要求時執行 `git commit`（訊息結尾加 `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`）或 `git push`；子代理一律不提交。需真實模型／題目驗證時轉 [多模型做題工作流手冊](multi-model-solving-workflow.md) 另取授權。

#### 文檔維護與過程產物生命週期

對接 `fucxxx-codex-spec`（資料根 `docs/superpowers/`）；輕量三類不另建過程產物或重複交接，完整流程依下表維護與清理：

| 位置 | 內容與生命週期 |
| --- | --- |
| `docs/superpowers/specs/` | `devloop` 工作包受審定稿（受 `record spec`、`index --check`、`leak-scan`、`docs-lint` 檢查）；已結案歷史檔不重寫。 |
| `docs/superpowers/designs/<domain>/<capability>.md` | 長期能力決策快照（`spec_schema_version: 1`）；新結論回寫取代舊描述。 |
| `docs/superpowers/handoff.md`／`handoffs/<work_id>.md` | 單線／並行最新現況，只覆寫不累積日誌。 |
| `docs/superpowers/plans/` | 活動計畫（前 15 行連至對應 `../specs/` 檔）；收尾回寫後移除。 |
| `.devloop/<task-slug>/`（工作包以 `<WP-ID>` 為 slug） | 不入庫之派單原文、草稿與測試 `logs/`；收尾後即刪除。 |

**工具邊界**：`designs/` 與 `handoff.md` 不在 `devloop leak-scan` 規格強制範圍與 `index --check` 自動覆蓋內，須由主控收尾時人工抽核無題名、憑證或本機絕對路徑洩露。

### 工作包紀錄

僅需跨會話追蹤狀態、審計與驗收的工作建立 `docs/superpowers/work/<WP-ID>.json`（訊號史放同目錄 `signals/`）；輕量三類不建。工具保證摘要、時間、編號與順序，不保證內容屬實。

| 命令（前加 `npm run devloop --`） | 用途 |
| --- | --- |
| `status [--json]` | 核對紀錄、失效證據、再現鎖、未曝露清單、未完成寫入與殘留鎖 |
| `gate <WP-ID> <狀態> [--input <檔案>]` | 轉移預演，列出全部不通過項 |
| `brief <WP-ID> --input <檔案>` | 派單預演（含事實、審計／可選 `auditRoute`、回退與重試檢查），通過才輸出派單文字 |
| `record <WP-ID> <種類> [--input <檔案>]` | 寫入紀錄：`base`、`spec`、`call`（可選 `auditRoute`）、`result`、`audit`、`authorization`、`land`、`exposure`、`transition` |
| `verify <WP-ID> [--flakes <檔案>]` | 執行 `npm run check` 並寫入驗收證據（不可手寫） |
| `digest [<WP-ID>] [--body <檔案>]` | 查看各項摘要 |
| `leak-scan`、`index --check` | 掃描題名、金鑰與家目錄；核對規格索引狀態日期 |

- **人工與工具分工**：人工維護標題、級別、訊號、`root`、`scope`、`expectations`、`exposure` 與新建紀錄；其餘由 `record`／`verify` 寫入，輸入檔放 `.devloop/<WP-ID>/`。收尾會改到的規格與索引須列入 `scope.write`。
- **派單與收尾順序**：`brief` 預演 → `record call`（消耗回退資格，須先於實派）→ 實際派單 → 確認停止並還原 → `record result`（審計另 `record audit`）；收尾為「文件完 → `verify` → 適用時實作後審計 → `ACCEPTED_OFFLINE` → 經授權後由主控提交 → `record land`」。
- **中斷恢復**：先執行 `status`——`lock_held` 確認無殘留程序後手動刪 `.devloop/` 鎖檔；`transaction_incomplete` 執行 `record recover`（勿重跑原命令）；`transaction_conflict` 以 `git diff` 還原至單一版本後再 `recover`；`transaction_invalid` 對照 `git diff` 與暫存檔確認版本後刪 `.devloop/transaction.json`；`transaction_orphan` 由 `record recover` 清理。
- **邊界提醒**：工具不讀 `docs/gates/` 內容，收尾須跑 `git status --porcelain -- docs/gates` 核對（改動歷史證據不走工作包）；多 worktree 時仍在 `IMPLEMENT`／`VERIFY`／`POST_AUDIT` 的紀錄勿提前合入共用分支。契約全文見 [V29 規格](superpowers/specs/2026-12-25-design-v29-devloop-mvp.md) §3.4／§5.1／§12 與 [V31 規格](superpowers/specs/2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) §2.3–§2.5／§4。

---

## 5. 並發開發與整合規則

並發只用於縮短彼此獨立的唯讀或互斥寫入工作；單一工作包的「設計 → 審核 → 實作 → 驗收」依賴順序不得跳過。

### 5.1 工程實作並發

- **審計定稿前提**：須實作前審計的工作（見 [分級表](#審計門檻與分級)）僅在定稿後拆成寫入範圍完全互斥的子包，才可並行派發。
- **隔離與序列化**：每個並行包以 `delegate_task`（`mode: "async"`, `isolation: "worktree"`）派給 §1 對應角色（不手動建 worktree），同一檔案同時僅一寫入者；共用檔案或同一份 `README`／spec 條目須序列化或集中同一代理。
- **回退隔離與整合驗收**：單包中斷僅依 §3 處置該包；合併回主工作區後，由主控統一執行 Step 4 驗收，不得以各子任務各自結果替代整合驗收。

### 5.2 開發流程其他並發機會

- **唯讀並發**：前置排查切面、[有限比較](#有限比較與拍板) 雙方獨立分析、互斥模組設計草稿、反洩露／`git diff`／`docs-lint` 等唯讀檢查均可並行（`npm run build` 會寫 `dist/`，不可與讀寫 `dist/` 步驟並行）；草稿須整合成單一定稿再送審，參與起草者皆為作者。
- **審核並發**：不同工作包的設計審計可並行；**同一工作包**正式審計須逐筆派出並收錄（確保前任 blocker 延續）；無規格 C 級不派正式審計；實作後審計受寫入排他限制，須在不同 worktree 才能並行。
- **測試草稿與多線並發**：契約定稿且寫入互斥下，測試檔或規格草稿可與實作並行，但整合驗收前不得標為已驗證；多條獨立功能線可用獨立 worktree 並行，但合併回主工作區、全量驗收與索引同步須序列化。
- **邊界**：不得靠並發繞過 §3（依 §3 完成的回退不在此限），亦不得超出當次授權之模型與範圍。
