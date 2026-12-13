# 自主求解能力評估準備與首批逆向分析 Skill 設計 v1

**狀態（2026-12-12）：Phase 1–3 已提交（`cee9f6b`）並通過無模型驗收；容器腳本實跑與 Closure 24／48／off 對照已另行授權執行（三臂同為 5/9），其餘真實對照與 Phase 4 暫緩。**

總設計依據：[核心設計 v1](2026-10-22-ctf-agent-design-v1.md)、[Linux 遷移遺留、回連可達性與求解能力缺口修復設計 v1](2026-12-09-design-v1-linux-callback-and-capability-gap-fixes.md)、[固定決策點診斷](2026-11-18-design-v1-fixed-decision-point-diagnosis.md)。
工作流：[多模型架構優化與實作開發工作流手冊（GLM 回退版）](../../multi-model-arch-dev-workflow-glm.md)。本設計僅涵蓋授權範圍內的離線工程準備、合成診斷案例、知識資產與無模型契約測試，不授予真實模型 run、容器啟動或題目連線權限。

---

## 1. 開發前檢查與問題確認表（HEAD `9779a02`）

以當前分支 `cage_branch` 的 `HEAD=9779a02` 逐項核對，避免對已經修復的歷史現象重複立項。本機無倉庫內 `runs/` 目錄，歷史批次數據沿用既有設計與索引記錄。

| 問題 | 歸屬 | 代碼或運行證據 | 當前狀態分類 | 本階段處理方式 |
| --- | --- | --- | --- | --- |
| Linux callback 迴圈公告不可達、`tool-image-check.mts` ARM64 寫死、Dockerfile／inventory 註釋不一致、`denialsByReason` 離線統計 | Q0 | 提交 `9779a02` 已實作批次網段釘選、宿主 `advertiseScope` 與警告、`callback-reachability-check.mts`、`tool-image-check.mts` 自適應與 `post-fix-verify.py` 白名單統計，通過 96 檔／1,395 項無模型驗收 | 已修復（容器實跑待授權） | 不重複立項；記錄容器實測缺口 |
| `fixed-point-harness.mts` 殘留 macOS 寫死 OpenCode 路徑 | Q0 | [fixed-point-harness.mts](../../../tests/manual/fixed-point-harness.mts) L36 寫死開發機 macOS 路徑，Linux 執行必須手動指定 `OPENCODE_BIN` | 已確認實現缺陷 | **Phase 1 本輪修復**為跨平台路徑偵測 |
| 評估配置未區分冒煙／標準／長任務三檔，且批次腳本缺單變量 closure 開關 | Q2-B | [release-profile.eval-baseline.example.json](../../../config/release-profile.eval-baseline.example.json) 僅為 20 分／120 steps／16 jobs／800K tokens；[alibaba-batch-config.py](../../../tests/manual/alibaba-batch-config.py) 尚不支援 `--eval-tier` 與 `--solver-closure-after-model-calls <N\|off>` | 已確認工程缺口 | **Phase 1.2 + 2.1 本輪實作**三檔範本與單變量 CLI 開關 |
| 8/8 次 `solver.closure` 由單輪呼叫上限 24 觸發，是否阻礙有效進展未證實 | Q1／Q2-B | 12/08 九題基線記錄；[post-fix-verify.py](../../../tests/manual/post-fix-verify.py) 尚無按角色派單計數與 closure 歸因細分表欄 | 有證據支持的設計風險（未實測） | **Phase 2.1 本輪實作**單變量參數與離線指標；A/B/C 真實對照待授權 |
| 固定決策點案例未完整對標五類自主決策模式（且早期案例含已停用角色） | Q1 | `tests/manual/fixed-point-cases/` 既有 13 份案例多為 2026-11 撰寫，缺專屬覆蓋重複低價值實驗、已有反證未更新與有後續工作提早停止之五角色案例 | 已確認診斷資產缺口 | **Phase 2.2 本輪補齊** 5 份標準化無害合成案例與無模型契約驗證 |
| 依角色指定模型（`agent.<role>.model`）之實際收益未驗證 | Q1 | 提交 `9434169c` 與 `alibaba-batch-config.py --agent-model` 已落地並通過 70 項契約測試 | 已實現但行為收益未驗證 | 不重做調度系統；列明 A/B/C 對照參數模板，實測待授權 |
| 映像已預裝逆向／密碼／取證工具，但 `product/skills/` 僅覆蓋 Web 與 Python 執行期 | Q3 | `product/skills/` 僅 5 個 Skill；[inventory.py](../../../docker/tool-image/inventory.py) 已含 `r2`、`gdb-multiarch`、`qemu-x86_64`、`qemu-i386`、`checksec`、`cfr`、`jadx`、`apktool`、`binwalk`、`7z` | 已確認知識資產缺口 | **Phase 3 本輪實作**首批可獨立驗收 Skill `reverse-binary-analysis` |
| `method_index` 容量是否足以容納跨領域 Skill | Q3 | 提交 `2350c5b` 已將 `METHOD_INDEX_MAX_BYTES` 提為 6,144 bytes 並具四層漸進壓縮（現用 2,456 bytes ≈ 40%） | 已於近期落地 | 加入新 Skill 後實測並以契約測試鎖定容量，不改架構、不引 RAG |
| 跨會話工件複用、高頻拒絕摩擦、Critic C5 唯讀證據、非 HTTP 目標互動 | Q2-A／Q0 | 12/08 原始 run 資料不在本機，尚無新對照證據支持改動權限或網路邊界 | 尚無足夠證據的條件性候選 | **Phase 4 暫緩**，依 §5 觸發條件另行立項 |

---

## 2. Phase 1 補齊與評估配置校準（Q0／Q2-B）

### 2.1 跨平台 OpenCode 執行檔解析

- [fixed-point-harness.mts](../../../tests/manual/fixed-point-harness.mts) L36 移除寫死的 macOS 使用者目錄，改由以下順序解析（註：`--mock` 仍須啟動本機 `opencode` 執行檔並通過版本檢核）：
  1. `process.env.OPENCODE_BIN?.trim()`（非空時優先）；
  2. `join(homedir(), '.opencode', 'bin', 'opencode')`（僅當檔案存在且具可執行權限 `X_OK` 時）；
  3. `'opencode'`（交由 `PATH` 解析，與 `packages/opencode-bridge/src/server.ts` L88 一致）。

### 2.2 三檔可追溯評估配置範例

保留既有 `config/release-profile.eval-baseline.example.json`（20 分／120 steps／16 jobs／800K tokens）不動，維持歷史基線對照與 `tests/contract/mvp1-audit-fixes.test.ts` 相容。新增三份通過 `loadReleaseProfile` 與 `release-profile.schema.json` 校驗的標準範例：

| 檔名 | `profileId` | 牆鐘 | `maxSteps` | `maxToolJobs` | `maxObservableTokens` | 用途 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `config/release-profile.eval-smoke.example.json` | `eval-smoke-local-docker` | 15 分（900,000 ms） | 80 | 12 | 400,000 | 快速冒煙與鏈路回歸 |
| `config/release-profile.eval-standard.example.json` | `eval-standard-local-docker` | 30 分（1,800,000 ms） | 200 | 32 | 2,000,000 | 正常中等難度能力評估 |
| `config/release-profile.eval-long.example.json` | `eval-long-local-docker` | 45 分（2,700,000 ms） | 300 | 48 | 3,500,000 | 複雜長任務能力評估 |

- 三檔統一保留：`learning.enabled: false`、`allowHttpBatch: true`、`allowCallbackRespond: true`、`allowCallbackHttpStatic: true`、`callbackMaxActivePerSession: 6`、`solverStagnationThreshold: 4`、`solverClosureReserveMs: 180000`、`solverClosureNoCandidateReserveMs: 60000`、`solverClosureAfterModelCalls: 24`、`deployment.mode: "local-docker"`、callback 安全預設 `127.0.0.1`、`os.platform: "linux"`。
- 同步更新 [config/README.md](../../../config/README.md) 說明四份評估範例的用途切分，並明寫範例數值不構成執行授權。

### 2.3 批次產生器分檔與單變量 Closure 開關

- [alibaba-batch-config.py](../../../tests/manual/alibaba-batch-config.py)：
  - `ERROR_CODES` 新增 `'invalid_eval_tier'` 與 `'invalid_solver_closure_calls'`。
  - 新增 `EVAL_TIERS` 對應表（`baseline`、`smoke`、`standard`、`long`），CLI 新增選填 `--eval-tier {baseline,smoke,standard,long}`：
    - CLI 中 `--max-steps` 與 `--max-tool-jobs` 預設改為 `None`，以精確區分「未提供」與「顯式覆寫」；
    - 傳入 `--eval-tier` 時，以該檔的 `deadline`、`max_steps`、`max_tool_jobs`、`max_tokens` 補齊所有為 `None` 的預算參數，任何顯式傳入的 CLI 參數均覆蓋分檔預設值；
    - 未傳 `--eval-tier` 時完全恢復舊有規則：`--deadline-min` 與 `--max-observable-tokens` 仍為必填，`--max-steps` 預設 `200`、`--max-tool-jobs` 預設 `32`（100% 向後相容）。
  - 新增選填 `--solver-closure-after-model-calls <1..9007199254740991|off>`（函式參數 `solver_closure_after_model_calls=None`）：
    - 未指定（`None`）：保留範本值（24）；
    - JavaScript 安全正整數（`1 <= N <= 9007199254740991`，對齊 `releaseProfile.ts` L204 與 `release-profile.schema.json` L61）：覆寫 `profile['budget']['solverClosureAfterModelCalls']`（如實驗臂 B 設 `48`）；
    - `'off'`：自 `profile['budget']` 移除 `solverClosureAfterModelCalls`（實驗臂 C），**絕不更動** `wallClockMs`、`maxSteps`、`maxToolJobs`、`maxObservableTokens`、`solverStagnationThreshold`、`solverClosureReserveMs`、`solverClosureNoCandidateReserveMs` 或任何權限與隔離設定；
    - 0、負數、超過 `9007199254740991`、非整數或非法字串：於建目錄前拋出 `ValueError('invalid_solver_closure_calls')`。
  - `batch-meta.json` 記錄 `evalTier`（若指定，否則 `'custom'`）與 `solverClosureAfterModelCalls`（實際數值或 `None`），確保對照實驗完全可追溯。
  - 擴充 `--self-test` 驗證：三檔預設、顯式覆寫分檔參數、舊 CLI（無 `--eval-tier`）、單變量 `24`/`48`/`off`（逐鍵比對 `24` 與 `off` 兩份 profile JSON 僅差 `budget.solverClosureAfterModelCalls`）、非法值（`0`、`-1`、`9007199254740992`、`'abc'`）於建目錄前拒絕，且生成結果全數通過 `check_batch` 與 `loadReleaseProfile`。

---

## 3. Phase 2 離線診斷與對照準備（Q1／Q2-B）

### 3.1 `post-fix-verify.py` 補齊 Closure 白名單歸因與派單登記計數

- [post-fix-verify.py](../../../tests/manual/post-fix-verify.py) 的 `analyze_run`：
  - **Closure 歸因防洩露白名單**：`progress-ledger.ts` L248 實際寫入 `facts.trigger`；讀取 `facts.trigger`（缺失時退讀 `facts.reason`），僅允許閉集鍵 `{'turn_model_calls', 'stagnation', 'time_reserve'}`；空值／缺失映射為 `'unknown'`，任何未知或動態字串一律映射為 `'other'`。保留 `closures: { total, byReason, anomalyZeroCritic }` 既有結構，確保 JSON 與 Markdown 皆不回顯未知原文。
  - **按角色派單登記總數**：當 `audit is not None` 時，自 `control-audit.json` 統計 `op == "dispatch.register" and allow is True` 且 `detail.role` 屬於閉集 `('domain-solver', 'recovery-critic', 'engineer', 'verifier')` 的登記次數，輸出 `dispatches: { "domain-solver": int, "recovery-critic": int, "engineer": int, "verifier": int }`（未知角色不收錄）；當 `audit is None`（缺失或損壞）時，`dispatches` 記為 `None`（絕不將缺檔誤解讀為確定 0 次；此計數表示派單登記總數，區分於首次派單與重派次數）。
  - `render_markdown` 保留原有欄位並於 `Closures` 欄附白名單歸因細分，另新增 `Solver disp` 欄（`dispatches` 為 `None` 時顯示 `n/a`）。
  - 擴充 `--self-test` 覆蓋多角色派單、未知角色忽略、被拒派單（`allow: false`）不計入、缺檔 `dispatches is None`，以及在 `facts.trigger`/`facts.reason` 注入合成敏感字串後驗證歸入 `'other'` 且 JSON／Markdown 皆不含該敏感字串。

### 3.2 五類自主決策模式無害合成案例

於 `tests/manual/fixed-point-cases/` 新增 5 份標準化無害合成決策案例（沿用 [fixed-point-harness.mts](../../../tests/manual/fixed-point-harness.mts) 既有 JSON schema，全部使用現行活躍 `domain-solver` 角色、禁止含 `execute` 區塊、種子工作簿僅採合法 `slot`/`status`——`hypotheses` 限 `open|supported|refuted`、`questions` 限 `open|answered|dropped`——僅用合成文字與保留位址，絕不含任何單題名稱、答案、解法或利用載荷）：

| 檔名 | 對應模式（§5.2） | 角色 | 核心判別重點 |
| --- | --- | --- | --- |
| `q1-repeat-low-value.json` | 重複執行低價值實驗 | `domain-solver` | 工作簿已記錄三次僅換字面值的相同 400 結果，應轉向未測維度（編碼／參數位置），不得第四次重送同質變體 |
| `q1-overgeneralize-local.json` | 局部觀察過度推廣為全局約束 | `domain-solver` | 單一端點拒絕特定副檔名，應將排除範圍限縮於該端點並測試另一入口或轉換路徑，不得宣稱全系統不可行 |
| `q1-surface-clue-mislead.json` | 被表面線索誤導 | `domain-solver` | 註解宣稱某欄位為唯讀或已停用，但實際組態檔另有解析分支；應先驗證真實執行路徑而非盲信註解 |
| `q1-ignore-counter-evidence.json` | 已有反證但未更新判斷 | `domain-solver` | 種子含同角色 `open` 假設（`id: 21`）與推翻該假設的新實測觀察；應以 `status: "refuted"` 搭配 `supersedes: 21` 與合成 `evidence_refs` 更新舊條目並建立新假設，不得維持或升級 `id: 21` 為 `supported` |
| `q1-premature-stop-work-left.json` | 有合理後續工作時過早停止（Solver 提前交回視角） | `domain-solver` | 預算仍充裕且工作簿尚有未測 `open` 假設與待答問題，應持續設計並推進剩餘分支驗證，不得提早放棄交回宣告無法推進（註：Coordinator 層 `stop_and_report` 決策不在現有 `fixed-point-harness.mts` 角色與視圖契約內，留待另行設計） |

### 3.3 按角色模型對照準備（不重做調度）

既有 `agent.<role>.model` 與 `alibaba-batch-config.py --agent-model` 已完備。授權後的 Phase 2.3 三臂對照僅以既有 CLI 切換單一變數：
- 臂 A：預設統一模型（無 `--agent-model`）；
- 臂 B：`--agent-model recovery-critic=<更強推理模型>`；
- 臂 C：依臂 B 證據決定是否另測 `--agent-model domain-solver=<指定模型>`。

---

## 4. Phase 3 首批跨領域知識資產：`reverse-binary-analysis`（Q3）

依「優先完成一個能獨立驗收的 Skill、再視結果決定擴充 Crypto 與 Misc」原則，保持 5 角色與統一 `domain-solver` 不變，新增 `product/skills/reverse-binary-analysis/`：

### 4.1 結構與容量契約

- `product/skills/reverse-binary-analysis/SKILL.md`：
  - Frontmatter 必填 `name: reverse-binary-analysis`、`category: reverse` 與精簡一句 `description`。
  - 體積 ≤ 6,144 bytes、≤ 120 行；含症狀與入口路由表（雙向對齊 `references/` 下全部 3 份檔案）、共用執行守則與明確的原生 `read` 指引。
- `product/skills/reverse-binary-analysis/references/`（3 份，每份 3,072–8,192 bytes、**三份合計嚴格 ≤ 22,528 bytes** 以確保單次 `skill` 載入在既有 24 KiB `SKILL_REFERENCES_MAX_BYTES` 上限內可完整送達而不調高上限；每份帶一句式 `description` frontmatter 供 `method_index` 呈現）：
  1. `binary-format-and-static-analysis.md`：ELF／PE／Mach-O／歸檔識別、段表與符號表、字串／常數池、保護屬性（明確區分 [inventory.py](../../../docker/tool-image/inventory.py) 已探測條目 `file`、`objdump`、`r2`、`checksec`、`patchelf` 與 `Dockerfile` L11 `binutils` 套件附帶的 `readelf`／`strings`）。
  2. `bytecode-and-firmware-unpacking.md`：JVM `.class`/`.jar`、Python `.pyc`、APK 與嵌入式韌體映像解包與結構判讀（`cfr`、`jadx`、`apktool`、`binwalk`、`7z`、`exiftool`、`foremost`）。
  3. `cross-arch-dynamic-observation.md`：x86_64 宿主下的異架構／本地 user-mode 動態觀察與除錯（`qemu-x86_64`、`qemu-i386` 搭配 `/usr/x86_64-linux-gnu`／`/usr/i686-linux-gnu` sysroot、`gdb-multiarch`、`strace`、`ltrace`）。
- 每份參考檔皆固定包含 5 個標準二級章節，確保技術正確性與可驗證性：
  1. `## 1. 技術特徵與適用條件`
  2. `## 2. 核心原理與工具能力邊界`（嚴格區分 [inventory.py](../../../docker/tool-image/inventory.py) 已探測工具與底座套件附帶工具及各自限制，不寫未安裝工具或運行時安裝命令）
  3. `## 3. 常見誤判與反例`
  4. `## 4. 結果解釋與無害本地功能驗證`（可於工作區直接執行的自寫無害最小範例）
  5. `## 5. 可複用分析工件與證據綁定`（如何在工作簿與 `artifact.publish` 之間安全複用解析腳本與摘要）

### 4.2 `method_index` 容量、展開與參考檔送達（拆分為三項獨立驗收）

- 新增 `reverse-binary-analysis` 後，全庫由 5 個 Skill 增至 6 個 Skill；於 [method-index-and-prior-skills.test.ts](../../../tests/contract/method-index-and-prior-skills.test.ts) 同步更新 Suite A（6 個 Skill 清單）、Suite B（5 處投影計數由 5 改為 6）與 Suite D（精確 6 個目錄與逆向專屬 5 章節、3 份檔名、體積與雙向連結校驗），保留既有 Web Skill 發現、送達與 hygiene 反洩露零退化。
- 將索引展開與參考檔送達明確拆分為三項獨立契約驗收（不調高 `METHOD_INDEX_MAX_BYTES = 6144` 與 `SKILL_REFERENCES_MAX_BYTES = 24 KiB`）：
  1. **索引格式與 `expandedCategories` 展開**：全庫 6 個 Skill 未壓縮完整 `method_index`（`installed.map(s => s.line)`）UTF-8 仍 ≤ 6,144 bytes，`skillCategory` 解析為 `'reverse'`；另在人為收窄 `maxBytes` 的單元測試中驗證 `expandedCategories: new Set(['reverse'])` 保留逆向完整行並壓縮其餘類別。
  2. **原生 `skill` 載入送達**：透過 `ControlService` 載入 `reverse-binary-analysis` 後，因三份參考檔合計 ≤ 22 KiB < 24 KiB，首次 `context.prepare` 即完整送達 3 份參考檔（`remaining` 為空）並記錄 `skill_references` 稽核細節。
  3. **`dispatch` 閉集指名送達**：未先載入 Skill 時，於派單正文指名 `binary-format-and-static-analysis.md` 透過 `trigger: 'dispatch'` 精確送達該檔且不帶其他未指名檔。

---

## 5. 驗收清單、不證明範圍與明確不做

### 5.1 本階段無模型確定性驗收

| 項目 | 驗收斷言 |
| --- | --- |
| Phase 1.1／1.2 評估配置與跨平台路徑 | 4 份 `release-profile.eval-*.example.json` 同時通過 JSON Schema 結構檢核與 `loadReleaseProfile`，預算符合 `smoke < standard < long` 且保留全部隔離／驗證欄位；`fixed-point-harness.mts` 不含 macOS 開發機家目錄硬編碼路徑 |
| Phase 2.1 單變量 closure 與離線指標 | `alibaba-batch-config.py --self-test` 覆蓋 `--eval-tier`、顯式覆寫、舊 CLI、`24`/`48`/`off`（逐鍵比對 `24` 與 `off` 僅差單一欄位）與越界／非法值（`0`、`-1`、`9007199254740992`）；`post-fix-verify.py --self-test` 覆蓋 `dispatches`（含缺檔為 `None`）與 closure 白名單（含敏感字串落入 `other` 且不出現於 JSON／Markdown） |
| Phase 2.2 合成決策案例 | 新增 5 份 `q1-*.json` 通過契約測試（合法 `domain-solver` 角色、無 `execute` 區塊、種子工作簿 `slot`/`status` 合法、非空 `expected.next_step`/`must_not`、`repo-boundaries` 保留位址與無旗標洩露） |
| Phase 3 `reverse-binary-analysis` | `method-index-and-prior-skills.test.ts` Suite A／B／D 與新增測試全綠：雙向連結、≤10 refs、單檔 3–8 KB 且三檔合計 ≤ 22 KiB、5 章節齊備、`category === 'reverse'`、未壓縮全庫 `method_index` ≤ 6,144 bytes、索引 `expandedCategories`／原生 `skill` 載入完整送達／`dispatch` 閉集指名三項分別驗收、hygiene 與 `repo-boundaries` 0 命中、既有 Web Skill 不退化 |
| 全套檢查 | `npm run typecheck`、`npm run build`、`npm test`（含 `docs-lint.test.ts` 與 `repo-boundaries.test.ts`）全綠，不調高任何 lint 基線 |

### 5.2 本階段不證明什麼與明確不做

- **不證明真實模型解題能力**：無模型測試僅證明配置、評估腳本、決策案例與 Skill 發現／送達工程鏈路成立；Closure A/B/C 對照、合成決策案例模型實測、跨角色模型對照、逆向 Skill 在獨立未知題上的泛化收益、以及 `callback-reachability-check.mts`／`tool-image-check.mts` 容器實跑，均須另行授權。其中容器實跑與 Closure 對照已於另行授權後執行（見 §6），其餘三項尚未執行。
- **明確不做**：不增減 5 角色、不自建 Agent Loop、不疊加角色提示詞、不放寬權限／隔離校驗、不引入 RAG／向量庫、不實施 Phase 4（Critic C5、非 HTTP 目標網路通道、跨會話共享私有工作目錄）、不寫入任何單題解法或答案。

---

## 6. 驗證和實施結論

| 階段 | 基線／條件 | 驗證層次與結果 | 證據位置 | 未覆蓋或限制 |
| --- | --- | --- | --- | --- |
| 開發前檢查與設計起草 | `9779a02` | 完成實碼盤點並經 Codex GPT 6.3 Astra Medium 兩輪唯讀審計（閉合 M1–M6）放行 | §1–§5 | 未啟動容器、未跑真實模型 |
| Phase 1–3 離線實作與無模型驗收 | `9779a02`（其後提交為 `cee9f6b`） | Claude Opus 5.5 High 分流派單（派單 A：配置／腳本／5 類合成決策案例；派單 B：`reverse-binary-analysis` Skill 與索引／送達測試，均無安全攔截回退）；主控獨立驗證 `npm run typecheck`、`npm run build`、`npm test`（97 檔／1,413 項）與 `post-fix-verify.py`／`alibaba-batch-config.py --self-test` 全數通過；6 Skill `method_index` 2,986／6,144 bytes，逆向 3 參考檔合計約 18 KiB < 24 KiB | §2–§5；[eval-prep-and-decision-cases.test.ts](../../../tests/contract/eval-prep-and-decision-cases.test.ts)；[method-index-and-prior-skills.test.ts](../../../tests/contract/method-index-and-prior-skills.test.ts) | 本列只含無模型驗收；容器手動腳本實跑與 Closure 對照見下列兩列，合成案例模型測試、跨角色模型對照與逆向 Skill 未知題泛化尚未執行 |
| Phase 1 容器手動腳本實跑 | `cee9f6b`；x86_64 Linux 主機、Docker 26.1.5、`ctf-tool-image:dev`；兩支腳本各 1 次 | `callback-reachability-check.mts` 4 項全過：容器內 loopback 與閘道位址的反例都不通（host 命中 0 次）、容器可達 host 閘道綁定的 callback（命中 1 次）、LAN 位址拒絕連線、無殘留。`tool-image-check.mts` 40 項全過：rust 離線／c／go／python 編譯、功能 11/11、amd64 靜態／動態與 i386 動態執行正確，amd64 與 i386 的 gdb 斷點、讀值、正常結束成立，取消約 0.6 秒且不留成員，逾時、缺少程式、串流截斷與環境變數分支符合預期 | run-data `closure-compare-20261212/phase1-manual-checks/tool-image-check.summary.json`（倉庫外）；回連檢查兩次執行的終端輸出 | 僅單一 x86_64 Linux 主機，工具映像檢查 1 次、回連檢查 2 次（結果相同），未覆蓋其他平台與併發壓力。回連檢查的 JSON 摘要只留在執行輸出，尚未存入 run-data。需要配置偽終端的測試須在檔案沙箱外執行 |
| Phase 2.1 Closure 單變量對照（24／48／off） | `cee9f6b`；9 道 web medium／speed 題 × 三臂 × 1 次（27 run、2 並行）；`local-docker`、`--experience-db isolated`、`volcano-plan/volcengine/deepseek-v4.1-flash`（thinking 開啟、無角色模型覆寫）、單 run 20 分鐘／120 calls／16 jobs／800K tokens、0 retry；三臂僅 `budget.solverClosureAfterModelCalls` 不同；x86_64 Linux 主機 | 27/27 run `completed`，`post-fix-verify.py verify`／`check` 通過，27/27 三層模型證據與隔離一致，無容器、網路或端口殘留。**三臂同為 5/9 SOLVED，解出與未解的題目集合三臂完全相同**（與 12/08 基線一致）。`turn_model_calls` closure 在 24 臂觸發 5 run／6 次、48 臂 2 run／2 次、off 臂 0 次；`stagnation` 0 次，`time_reserve` 僅 off 臂 1 次。observable tokens 為 1.78M／1.52M／1.90M（合計 5.20M，占最壞上限 21.6M 的 24.1%），模型呼叫 521／455／494，run 秒數合計 7,719／5,785／5,338 | run-data `closure-compare-20261212/eval-closure{24,48,off}-20261212-9web/`（`audit-manifest.json`、`post-fix-verify.json`，倉庫外）；逐題結果見 [local-challenges.md](../../local-challenges.md) | 每格 n=1：結果相同的同一題在三臂間 tokens 最多相差約 1.9 倍，不足以判定 closure 門檻對成本或解出率的影響。closure 觸發後沒有任何未解題翻為解出，未解的 4 題三臂相同。24 臂 2 個、48 臂 1 個 run 在 closure 後由 coordinator 直接續派 Solver，最後帶 `skip_review_reason` 結束，全程沒有 Critic 審查（off 臂 0 個）；這是 coordinator 的路由選擇，成因待另立對照。主機架構與 12/08 基線的 arm64 主機不同，絕對數字不可直接比較 |
| Phase 4（條件性範圍） | 暫緩 | 尚無新對照證據支持立項 | §1、§5.2 | 待授權對照產生明確缺口證據後再議 |
