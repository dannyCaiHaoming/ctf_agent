# V28：批次產生器解析依賴、eval-current 分檔與受審快照範圍修正

**狀態（2026-12-25）：已實作並通過無模型驗收（typecheck、build、npm test 86 檔／2,887 項、三支 Python self-test）；真實模型行為未驗證，本輪不安排真實 run。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 2026-12-25 架構與流程檢討的 A1、A2、A5 三項，Codex GPT 6.3 Astra 對初稿的唯讀審計，以及 Gemini 4 Neon High 對修訂稿的唯讀覆核（處置見 §8）。行號以 `83d3e06` 為準。
- **本次做：**
  1. **A1：** 直接宣告 `yaml` 依賴，驗證實際解析來源，並讓環境故障與題目資料錯誤有不同的錯誤碼。
  2. **A2：** `tests/manual/alibaba-batch-config.py` 可明選 `--eval-tier current`，產物與 [V27](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) 的範例一致。
  3. **A5：** `tests/manual/post-fix-verify.py` 的受審快照改為固定路徑的實際位元組摘要；不能證明內容的項目一律拒絕。
- **前置條件：** V25–V27 已提交（`f3b4127` 至 `83d3e06`）。
- **Non-Goals：**
  - 不改 `apps/`、`packages/`、`product/` 與任何 `config/release-profile.*` 的內容。
  - 不改既有分檔（`baseline`、`smoke`、`standard`、`long`、`long-soft`）與自訂批次的產物，也不改鎖住它們的既有斷言。
  - 不把 `current` 設為預設；不授權任何真實 run。
  - 不核對 `node_modules` 的已安裝內容，不鎖定批次目錄內的產生結果（見 §6）。
  - 不改 CI 的安裝與驗收命令；那屬於 [V29](2026-12-25-design-v29-devloop-mvp.md) 步驟 1。本規格只同步 `yaml` 的 lockfile 條目。
  - 不調高任何 lint 基線。

以上 Non-Goals 只界定本規格的工作範圍，不是後續設計的永久限制。部分規則由 [V30](2026-12-25-design-v30-audit-hardening.md) 修訂，修訂結果直接寫在本規格的對應章節。

## 1. Step 0 根源審查

三項都對照 [開發手冊 Step 0](../../multi-model-arch-dev-workflow.md#step-0根源審查先決定該不該修這個機制再決定怎麼修)。

### 1.1 A1：`yaml` 未宣告 — 實作錯誤

1. **現象：** 產生器對每題會啟動三次 Node 解析，三次都 `require('yaml')`，失敗時各走各的路：

   | 次序 | 位置 | 缺套件時的結果 |
   | ---: | --- | --- |
   | 1 | `inspect_task()` 內的 `compose_structure()`（`alibaba-eligibility.py:88`） | 回 `reason: yaml_parser_unavailable`，但呼叫端不讀，改報 `primary_service_missing` |
   | 2 | `inspect_task()` 內的 `metadata_and_consistency()`（`:118` 起的內嵌腳本） | 結束碼非零，靜默回 `unknown` |
   | 3 | `generate()` 自己的 `compose_structure()`（`alibaba-batch-config.py:1472-1474`） | 只看 `ok`，改報 `task_or_compose_incomplete` |

   Node 不存在或逾時則由 `subprocess.run` 直接拋出 `FileNotFoundError`／`TimeoutExpired`；第 2 次的 `except (OSError, ValueError, TypeError)` 還會把前者當成 `task.toml` 損壞。目前 `node_modules`、`package.json` 與 `package-lock.json` 都沒有 `yaml`。
2. **引入來源：** 解析腳本由 `a823877` 加入；當時 lockfile 已有 `yaml`（`15bab94` 起），但 `package.json` 從未直接宣告。`b614725`（V15 遷移到 OpenCode 2.5.1）更換依賴後，間接帶入的 `yaml@2.9.1` 從 lockfile 消失。
3. **當時理由：** `compose_structure()` 的說明寫「already-installed YAML package」，即依賴別的套件順帶安裝。為何不直接宣告：unknown。
4. **前提現況：** 「順帶安裝」已不成立，改變者是 `b614725`。
5. **補丁史：** 沒有修正。V26.4 §6 記錄 self-test 以 `NODE_PATH` 借用他處套件才通過，並列為另案。`tests/eval/alibaba-batch-config.test.ts:23-34` 以 `fake_compose` 取代解析器，因此全綠不能證明解析可用。
6. **只宣告依賴還不夠：** Node 找不到倉庫內的套件時，會繼續找 `NODE_PATH`、`$HOME/.node_modules`、`$HOME/.node_libraries` 與安裝前綴下的全域目錄。已在隔離的臨時目錄實測：倉庫內沒有套件時，`createRequire(...).resolve('yaml')` 解析到 `$HOME/.node_modules/yaml`。所以必須驗證實際解析到的檔案。
7. **替代方案：**

| 方案 | 原問題由誰接手 | 代價 | 結論 |
| --- | --- | --- | --- |
| 直接宣告 `yaml`、固定版本並驗證來源 | lockfile 與解析器檢查 | 多一個開發依賴 | **採用** |
| 改用 Python `yaml` 模組 | 系統 Python | 依賴移到倉庫鎖不住的環境；需重寫兩段白名單投影 | 不採用 |
| 改用 `docker compose config --format json` | Docker | 產生階段變成必須有 Docker；會展開環境變數，擴大輸出的敏感面 | 不採用 |
| 移除解析，要求人工填服務與埠 | 操作者 | 失去回連網路拓撲檢查（`alibaba-batch-config.py:559-594`） | 不採用 |

### 1.2 A2：`eval-current` 沒有執行路徑 — 設計方向錯誤

1. **現象：** 產生器固定讀 `eval-baseline` 為範本（`alibaba-batch-config.py:22,1492`），`EVAL_TIERS`（`:46-52`）沒有 `current`。`config/README.md:35` 明寫產生器不提供此檔。實際批次一律由產生器組 profile，所以 V27 啟用的能力在批次中不會出現。
2. **引入來源：** 固定範本來自 `6a3e554`（2026-12-09）；三個分檔由其後的 `cee9f6b` 依[能力評估準備](2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md) §2.2 加在這個範本上；疊加鍵 `EVAL_TIER_EXTRA_BUDGETS` 來自 V26.4（`cb6312b`）；`eval-current` 來自 V27（`a86ab2e`）。
3. **當時理由：** 分檔只差四個數值，共用同一範本最簡單，也便於單變量對照。
4. **前提現況：** 「只差四值」對 `baseline`、`smoke`、`standard`、`long` 成立。`long-soft` 已另加四個鍵，靠疊加機制處理。`current` 比 `eval-baseline` 多 31 個 budget 鍵、改動 6 個共同鍵，且**少了** `solverClosureAfterModelCalls`；疊加機制只能加鍵，不能表達「不得有此鍵」。
5. **補丁史：** V14、V18、V20、V22 的能力都以 opt-in 加入，出廠範例與產生器沒有跟上；V27 補了範例，產生器仍未接上。
6. **替代方案：**

| 方案 | 代價 | 結論 |
| --- | --- | --- |
| 分檔可指定自己的範本檔，四個限制也由範本推導 | 產生器多一張小表與一個推導函式 | **採用**：範例檔是唯一來源 |
| 指定範本檔，但在 `EVAL_TIERS` 手抄四個限制 | 仍有兩份數值，須靠測試偵測失步 | 不採用 |
| 在 `EVAL_TIER_EXTRA_BUDGETS` 手抄全部鍵，另加刪除清單 | 每次調整改兩處 | 不採用 |
| 移除分檔，改傳任意 profile 路徑 | 失去封閉選項與 `evalTier` 追溯；可能誤用未審 profile | 不採用 |

### 1.3 A5：受審快照不能證明執行內容 — 實作錯誤

1. **現象：** `compute_snapshot()`（`post-fix-verify.py:76-95`）有三類漏洞，鎖定後改動內容，`verify` 仍回 `ok`：
   - **範圍不足：** 只看 `apps/`、`product/` 與 `dist/`。執行入口直接匯入 `apps/launcher/src/launch.ts`，由 `tsx` 執行，會載入 `packages/`；profile 與 provider 範本來自 `config/`；工具映像來自 `docker/`；批次內容由 `tests/manual/` 產生。
   - **以 Git 差異代替內容：** 已在臨時倉庫實測，符號連結的目標內容改變、或檔案設了 `assume-unchanged` 後再改動，`git diff HEAD` 的摘要都不變。`:81-88` 以換行切割 `git ls-files`，預設設定下中文檔名會變成跳脫字串，`p.is_file()` 為假而靜默漏列。
   - **`hash_tree()` 不完整：** `os.walk` 把指向目錄的連結放在 `dirnames`，現行程式只處理 `filenames`；檔案連結只摘要連結文字，不含目標內容；無法讀取的子目錄會被 `os.walk` 靜默略過。
2. **引入來源：** `bd20d46`（邊界審查規則與本工具）。[做題手冊](../../multi-model-solving-workflow.md) Step 3 逐字寫明只涵蓋 `apps/ product/`。
3. **當時理由：** 防止漏掉已暫存的修改與實際執行的 `dist/`。為何不含 `packages/`、`config/`：unknown。
4. **前提現況：** 「實際執行的是 `dist/`」對目前批次入口不成立；鎖定目的仍成立。
5. **補丁史：** 無。`860eb9a` 只抽出 self-test。
6. **替代方案：**

| 方案 | 代價 | 結論 |
| --- | --- | --- |
| 固定路徑逐檔讀取實際位元組；另存 Git 狀態作證據 | 清單需維護，由測試核對 | **採用** |
| 擴大 `git diff HEAD` 的路徑並加旗標 | 仍受連結目標、`assume-unchanged`、`.gitignore` 影響 | 不採用（初稿方案，已被審計否定） |
| 對整個倉庫取摘要 | run 期間更新文件或跑題紀錄就會失效 | 不採用 |
| 要求乾淨工作樹、只比 `HEAD` | 與現行「未提交也可受審」的做法衝突 | 不採用 |
| 移除快照鎖定 | 無法證明受審內容與執行內容一致 | 不採用 |

## 2. 設計

### 2.1 A1：依賴、解析來源與錯誤語義

**依賴：** `package.json` 的 `devDependencies` 新增 `"yaml": "2.9.1"`（精確版本，取自 `b614725` 之前 lockfile 的紀錄）。以 `npm install --save-dev --save-exact --legacy-peer-deps yaml@2.9.1` 更新 lockfile。lockfile 的 diff 只應出現根項目的 `devDependencies` 與 `node_modules/yaml` 條目；若有其他變動，停下回報。此步需要連到套件來源，屬 run 外安裝，實作者須確認環境允許。

**共用執行器：** `_candidate_common.py` 新增 `run_yaml_script(script, args=(), stdin=None, *, validate)`，兩段內嵌腳本都經由它執行。

1. 子程序環境移除 `NODE_PATH` 與 `NODE_OPTIONS`。
2. 固定前置碼依序執行，任何一步不符都不載入：
   - **信任根：** `root = realpath(<repo>/node_modules)`，且 `realpath(<repo>/node_modules/yaml)` 必須恰好等於 `root/yaml`。套件目錄連到倉庫外或相鄰套件都不接受，即使版本相同。若以 `yaml` 自己的實際路徑為根，任何外部套件都會「位於自己的目錄內」。
   - **先確認位置再讀：** `realpath(root/yaml/package.json)` 在 `root/yaml` 之內，才讀取它，並要求 `version` 等於倉庫 `package.json` 宣告的精確版本。Node 的模組解析也會讀這個檔案，所以排在這一步之後。
   - **入口：** 以 `createRequire(<repo>/package.json)` 解析 `yaml`，取實際路徑，同樣必須在 `root/yaml` 之內。
   - **邊界判斷：** 以 `path.relative(根目錄, 檔案)` 判斷：結果為空、等於 `..`、以 `..` 加分隔符開頭，或是絕對路徑，都不接受。不用字串前綴比較，否則 `node_modules/yaml-evil` 會被當成在目錄內。worktree 把整個 `node_modules` 連到主工作區仍可用；落在全域目錄則不接受。
3. 前置碼的每一步都收斂成同一個結果：倉庫或套件的 `package.json` 不存在、不可讀或不是合法 JSON，`node_modules/yaml` 不存在，解析失敗，或上述條件不符。此時子程序以結束碼 0 輸出封閉的 `{"environment":"yaml_parser_unavailable"}`。結束碼因此只代表程序是否正常結束。收斂範圍只到前置碼為止；前置碼通過後腳本自己的例外仍是非零結束，歸 `node_failed`。
4. 通過後才以解析到的檔案 `require`，不使用替身，也不另寫解析器。
5. **封閉的輸出值域：** `validate(output)` 必填，逐欄檢查鍵集合、型別與值域；回傳假值或拋出例外都是 `node_failed`，不附輸出內容。鍵集合必須完全相同，多出的鍵也拒絕；型別以 `type()` 判斷，避免 `True` 被當成 `1`。各呼叫端的值域見 [V30](2026-12-25-design-v30-audit-hardening.md) §2.11。壞 YAML 的固定輸出符合值域，仍屬題目資料錯誤。

**錯誤分類：** 環境故障以 `class ParserEnvironmentError(RuntimeError)` 拋出，訊息就是固定碼。它不是 `ValueError` 或 `OSError`，不會被 `metadata_and_consistency()` 的既有 `except` 吞掉。

| 情況 | 固定碼 | 類別 |
| --- | --- | --- |
| 找不到或不能執行 Node | `node_unavailable` | 環境 |
| 子程序逾時（15 秒，不變） | `node_timeout` | 環境 |
| 套件或任一 `package.json` 不存在或損壞、來源在倉庫套件目錄外、版本不符 | `yaml_parser_unavailable` | 環境 |
| 子程序非零結束、被訊號終止、輸出不是 JSON 或不在值域內 | `node_failed` | 環境 |
| YAML 語法錯誤，或結構無法投影 | 無新碼；`compose_structure()` 仍回 `ok: false` 且不帶 `reason` | 題目資料 |

最後一列維持現有相容行為：產生器仍報 `task_or_compose_incomplete`，普查仍給該列原本的 `compose_reason`。`yaml_parser_unavailable` 不再以回傳值的 `reason` 出現。

**入口與優先序：** 新增 `require_yaml_parser()`，以空白文件跑一次同一執行器。環境狀態在讀任何題目之前判定一次，結果不受題目順序影響。

| 入口 | 判定順序 | 失敗輸出 |
| --- | --- | --- |
| 直接呼叫 `generate()` | 參數與預算 → 環境 → 題目資料 | 拋出原例外；批次目錄不建立 |
| 產生器 `main()` | argparse（結束碼 2）→ 同上 | 結束碼 1，`{"error":"ParserEnvironmentError","reason":"<固定碼>"}` |
| 普查 `main()` | argparse → 環境 → 逐題普查 → 寫檔 | 結束碼 1，格式同上 |

- 四個環境碼都加入 `ERROR_CODES`。產生器的既有例外出口已會輸出 `reason`；普查的出口目前只印例外型別，改為對 `ParserEnvironmentError` 另附 `reason`，其他例外維持原輸出。
- 前置檢查通過後，任一題的任一次解析仍可能發生環境故障，例如逾時。此時同樣拋出，整批停止，不略過該題。
- **普查不寫檔判準：** 只有全部題目都沒有環境故障，才執行 `dump(result, args.output)`。停止時既有輸出的位元組不變；原本不存在的輸出檔與上層目錄也不建立。
- `check_batch()` 不解析 compose 的 YAML，不受影響。

### 2.2 A2：分檔範本與前置檢查

```python
# 未列出的分檔與自訂批次用 PROFILE_TEMPLATE；列在這裡的分檔，四個限制也由範本推導，不另抄數值。
EVAL_TIER_TEMPLATES = {'current': REPO / 'config/release-profile.eval-current.example.json'}
EVAL_TIER_NAMES = (*EVAL_TIERS, *EVAL_TIER_TEMPLATES)
```

- **唯一來源：** `tier_limits(tier)` 對 `EVAL_TIERS` 內的分檔直接回傳原值；對 `EVAL_TIER_TEMPLATES` 內的分檔讀取範本，回傳 `wallClockMs // 60000`、`maxSteps`、`maxToolJobs`、`maxObservableTokens`，四者都是 `int`。五個舊分檔維持手抄數值，因為它們是凍結的歷史對照。
- **範本型別：** 四個限制先以 `_is_safe_positive_int()` 檢查；輸出下限（有此鍵時）另須在 1024–16384 之內，與 loader 的 `CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS` 相同。`wallClockMs` 另須能被 60000 整除，否則整數除法會悄悄改變時限。任一不符拋 `invalid_budget`；CLI 以既有例外出口回報，不建立目錄。
- **兩層契約：**

| 層 | 契約 |
| --- | --- |
| CLI（`resolve_cli_budgets()`） | 分檔提供四個預設限制；命令列明給的值優先 |
| Python（`generate()`） | `eval_tier` 只決定範本與疊加鍵，**不**解析限制。未傳 `max_steps`、`max_tool_jobs` 時仍是函式預設的 200 與 32，與既有分檔相同。需要分檔限制的呼叫端先呼叫 `tier_limits()` |

- **未知分檔：** 函式層拋 `invalid_eval_tier`；CLI 由 argparse 的 `choices=EVAL_TIER_NAMES` 以結束碼 2 拒絕，標準輸出為空。
- **範本快照：** `load_profile_template(tier)` 一次讀入位元組，回傳不可變的 `ProfileTemplate(tier, raw, sha256)`；內容由 `raw` 每次重新解析，修改解析結果不影響快照。
  - `tier_limits(tier, snapshot=None)`、`resolve_cli_budgets(args, snapshot=None)`、`generate(..., profile_template=None)` 都可接受快照。快照的分檔與要求不符時一律拋 `invalid_eval_tier`，不改為自行讀取。
  - `main()` 使用分檔範本時只載入一次並傳給後兩者，因此預設限制、產物與 `profileTemplate.sha256` 來自同一份位元組。
  - 不傳快照時由函式自行讀取一次，行為與預設值不變。直接呼叫 `tier_limits()` 再呼叫 `generate()` 的程式，須自行傳同一份快照才有一致性保證。
- **讀取時機：** `generate()` 的讀取移到檢查分檔之後、環境檢查之前。`EVAL_TIER_EXTRA_BUDGETS` 的疊加順序不變；`current` 不使用它。
- **前置檢查：** 改以合成後 budget 實際有的鍵判斷，取代只看疊加鍵的寫法（`:1441-1446`）。有該鍵才檢查，不符一律 `invalid_budget`，且不建立目錄：

| budget 鍵 | 條件 | 對應的 loader 規則 |
| --- | --- | --- |
| `minDispatchRemainingMs` | 此鍵在 1000–600000 之內，換算後的毫秒時限是安全正整數，且時限嚴格大於此鍵 | `concurrencyBudgetError()`、`dispatchReserveFits()` |
| `verificationJobReserve` | `max_tool_jobs` 與此鍵都是安全整數，且 `0 <= 此值 <= max_tool_jobs - 1` | `hardeningBudgetError()` |
| `solverTurnMaxJobs` | `max_tool_jobs` 與此鍵都是安全整數，且 `1 <= 此值 <= max_tool_jobs` | `hardeningBudgetError()` |

  - 安全整數一律用既有的 `_is_safe_positive_int()`（保留值為 0 的情況另行允許），所以 `16.5`、`True` 與超過 `9007199254740991` 的值在 `current` 都被拒絕，與 loader 的 `jobsKnown` 一致。
  - `eval-baseline` 沒有這三個鍵，因此舊分檔與自訂批次的接受範圍不變，包括既有測試鎖住的布林與超大時限。`long-soft` 只有第一個鍵，結果與現行相同。
  - `current` 的邊界：時限 120000 ms 拒絕、120001 ms 接受；`--max-tool-jobs` 15 拒絕、16 接受。
- **輸出下限：** 現行規則在 `:1534-1537`，輸出上限大於 4096 才寫 `contextClosureMinOutputTokens`。改為 `floor = 範本自帶值，沒有則用既有常數`；輸出上限大於 `floor` 時寫入 `floor`，否則移除此鍵。範本日後調整下限時，產物隨之改變。舊分檔的範本沒有此鍵，結果不變。
- **收束鍵：** 未給 `--solver-closure-after-model-calls` 時，`current` 沒有 `solverClosureAfterModelCalls`，`batch-meta.json` 對應值為 `null`；明給數值時照寫，視為使用者選擇的變體。
- **追溯：** 只在使用分檔範本時，`batch-meta.json` 另寫 `profileTemplate: {"file": "release-profile.eval-current.example.json", "sha256": "<範本位元組摘要>"}`。其他分檔的欄位集合與順序不變；`check_batch()` 不比對此摘要，避免日後調整範例使舊批次失效。
- **說明文字：** `--eval-tier` 的 help 註明 `current` 使用自己的範本，並保留既有 `long-soft` 字樣。

**與範例一致的定義：** 四個限制採分檔值、輸出上限大於範本下限、未覆寫收束鍵時，產出的 `budget` 與範例深相等；其餘頂層欄位除 `profileId`、`opencode`、`challenges`、`os` 與 Linux 回連綁定位址外也相等。

### 2.3 A5：固定路徑的內容快照

#### 2.3.1 承諾與排除

**承諾：** 在執行 `snapshot` 與 `verify` 期間工作區沒有其他寫入者的前提下，`verify` 通過，代表 `head`、下列路徑與 `dist/` 的檔案集合、實際位元組和**擁有者**可執行位元，與建立 manifest 時相同。

- 不含群組與其他人的權限，也不含時間。
- 每個檔案在讀取前後核對，但整棵目錄不是同一瞬間的快照：期間若有其他寫入者，結果可能混合不同時刻的內容。

```python
SNAPSHOT_PATHS = (
    "apps/", "packages/", "product/", "config/", "docker/", "tests/manual/",
    "package.json", "package-lock.json", "tsconfig.json",
)
SNAPSHOT_NOT_EXECUTED = (
    ".claude/", ".github/", "docs/", "fixtures/", "scripts/", "tests/bootstrap/", "tests/contract/", "tests/eval/",
    ".env.example", ".gitignore", ".nvmrc", "AGENTS.md", "CLAUDE.md", "README.md", "tsconfig.build.json", "vitest.config.ts",
)
NOT_COVERED = ("node_modules", "environment_variables", "env_files", "tool_image", "opencode_binary", "node_version", "batch_directory")
```

- `SNAPSHOT_NOT_EXECUTED` 只供完整性測試使用：每個受版本控制的路徑都必須落在兩份清單之一。`tests/` 以第二層目錄分類。出現新的路徑時測試失敗，由作者決定是否納入。`tsconfig.build.json` 只影響 `dist/`，而 `dist/` 已直接摘要。
- `NOT_COVERED` 原樣寫入 manifest，讓讀者看到快照沒有證明什麼。工具映像與 OpenCode 版本仍由做題手冊 Step 4 的預檢核對；`.env` 與環境變數是外部條件，只由操作者確認，工具不讀取、不記錄其內容。

#### 2.3.2 列舉與摘要

1. 直接走訪檔案系統，不靠 Git 列舉，因此不受 `core.quotePath`、`.gitignore`、屬性、過濾器與 `assume-unchanged` 影響。
2. 每一項先 `lstat`，再依下表處理。路徑本身、中間目錄與葉節點適用同一規則。不得先呼叫 `Path.exists()` 或 `is_file()`：它們會跟隨連結，失效連結因此回 `False`，被誤記為「不存在」。只有 `lstat` 回報 `FileNotFoundError` 才算不存在：

| 項目 | 處置 |
| --- | --- |
| 一般檔案 | 以不跟隨連結的方式開啟，讀取全部位元組；讀取前後的大小、修改時間與 inode 不同時回 `snapshot_unstable` |
| 目錄 | 遞迴；空目錄不記錄 |
| 名為 `__pycache__`、`node_modules` 的目錄與 `.DS_Store` | 略過，屬明列排除 |
| 名為 `.env` 或 `.env.*` 的檔案（`.env.example` 除外） | 不讀內容，回 `snapshot_unsupported_entry:credential_file` |
| 任何符號連結：指向檔案、目錄或已失效 | `snapshot_unsupported_entry:symlink` |
| FIFO、socket、裝置 | `snapshot_unsupported_entry:special` |
| 無法 `lstat`、開啟或列目錄 | `snapshot_unreadable` |
| 檔名不是有效 UTF-8 | `snapshot_unsupported_entry:name_encoding`。Python 會以替代字元表示這種檔名而不報錯，所以對每個名稱主動執行 `name.encode('utf-8', 'strict')`；錯誤只附上層目錄路徑 |

3. 上述錯誤一律使 `snapshot` 與 `verify` 失敗，不產生部分結果。目前涵蓋路徑與 `dist/` 內沒有符號連結，也沒有特殊檔案，所以這項政策不影響現有工作區。
4. 每個路徑的摘要輸入為依位元組排序的紀錄序列，每筆是 `[相對路徑, 可執行與否, 大小, 內容 SHA-256]` 的正規化 JSON 加換行。以 JSON 編碼，檔名含空格、換行或引號也不會產生歧義。

工具防的是受審後的意外改動與遺漏，不宣稱能抵抗有權限改寫 manifest 或工具本身的人。

#### 2.3.3 Git 證據

`gitEvidence` 另記 staged、unstaged、untracked 三個數量與各自的路徑清單摘要，取自：

```text
git --no-optional-locks -c core.fsmonitor=false status --porcelain=v2 -z --untracked-files=all --no-renames -- <SNAPSHOT_PATHS>
```

執行時移除 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE` 等 `GIT_*` 環境變數。`--no-optional-locks` 避免 `git status` 順手更新 index，維持工具「不寫倉庫」的承諾。這份證據說明受審當時的暫存狀態；`verify` 發現不同時只在結果加 `gitEvidenceChanged: true`，不算失敗，因為 `git add` 不改變執行內容。內容是否一致只由位元組摘要決定。

#### 2.3.4 manifest 第 2 版

| 欄位 | 型別與限制 | 不符時 |
| --- | --- | --- |
| `schemaVersion` | 整數 `2`（布林與 `2.0` 不接受） | `manifest_schema_unsupported`，立即停止 |
| `snapshot` | 物件 | `snapshot_missing`（沿用既有碼） |
| `snapshot.head` | 40 或 64 位十六進位 | `manifest_invalid:snapshot.head` |
| `snapshot.content` | 物件；鍵集合恰為 `SNAPSHOT_PATHS` | 缺少：`manifest_invalid:snapshot.content.missing:<path>`；多出：`manifest_invalid:snapshot.content.unknown` |
| `snapshot.content[*]` 與 `snapshot.dist` | `{exists, fileCount, sha256}`；不存在時為 `false`、`0`、`null` | `manifest_invalid:snapshot.content.type:<path>`／`manifest_invalid:snapshot.dist` |
| `snapshot.gitEvidence` | 三類各為 `{count, sha256}` | `manifest_invalid:snapshot.gitEvidence` |
| `snapshot.notCovered` | 等於 `NOT_COVERED` | `manifest_invalid:snapshot.notCovered` |
| `authorization` | 非空白字串，或非空物件 | 缺少、`null`、空白字串或 `{}`：`field_missing:authorization`；其他型別：`manifest_invalid:authorization` |
| `independentAudit` | 物件；`author`、`reviewer` 為非空白字串；`selfAudit` 省略或為 `false`；可另帶 `reference` 字串 | 只有缺少、`null` 與 `{}` 算空值：`field_missing:independentAudit`；任何字串（包括 `""`）、其他型別或子欄位不符：`manifest_invalid:independentAudit` |
| 自審 | `selfAudit: true`，或 `author` 與 `reviewer` 去空白、忽略大小寫後相同 | `invalid_independent_audit:self_audit_disallowed` |
| `deterministicTestsPassed`、`antiLeakClean` | 恰為 `true` | `check_not_true:<field>`（不變） |
| `boundaryChange` | 布林 | `manifest_invalid:boundaryChange` |
| `notes` | 字串 | `manifest_invalid:notes` |
| 其他頂層或 `snapshot` 鍵 | 不接受 | `manifest_invalid:unknown_field`，不回顯鍵名 |

- `independentAudit` 不再接受字串：第 1 版對字串不檢查自審，等於可以繞過該規則。
- **判定順序：** 檔案存在（`manifest_missing`，不變）→ JSON 可解析且沒有重複鍵（`manifest_invalid_json`）→ 是物件（`manifest_not_object`）→ 版本 → 結構 → 審查欄位 → 內容比對。物件鍵的順序不影響結果。
- **錯誤分兩類：**

| 類別 | 錯誤碼 | 是否仍做內容比對 |
| --- | --- | --- |
| 結構 | `manifest_missing`、`manifest_invalid_json`、`manifest_not_object`、`manifest_schema_unsupported` | 否；立即停止，只回這一項 |
| 結構 | `snapshot_missing`、`manifest_invalid:*` | 否；累積全部結構與審查錯誤後停止。欄位不可信時，比對結果沒有意義 |
| 審查 | `field_missing:*`、`check_not_true:*`、`invalid_independent_audit:*` | 是；與內容錯誤一起回報，讓操作者一次看到全部問題 |

  任何一類錯誤都使結果為 `ok: false`。做過內容比對時才輸出 `actual`。
- **內容錯誤：** `snapshot_mismatch:head`、`snapshot_mismatch:content:<path>`、`snapshot_mismatch:dist`。走訪失敗時回 §2.3.2 的錯誤碼，並附倉庫相對路徑。
- **CLI：** `verify` 以及 `check --manifest` 對以上任何錯誤都以結束碼 1 結束並輸出 JSON；`snapshot` 遇走訪錯誤也以結束碼 1 結束，且不寫 `--out`。
- **相容性：** 不讀取第 1 版 manifest。它缺少涵蓋範圍的證據，放行等於保留原缺陷；舊批次的 `HEAD` 也早已不同。`check <runDir>` 不帶 `--manifest` 時不受影響，仍可分析舊 run。

## 3. 精確改動清單

| 檔案 | 改動摘要 |
| --- | --- |
| `package.json`、`package-lock.json` | 新增 `yaml@2.9.1` 開發依賴 |
| `tests/manual/_candidate_common.py` | `ParserEnvironmentError`、`run_yaml_script()`、`require_yaml_parser()`；`compose_structure()` 改用共用執行器並更新說明 |
| `tests/manual/alibaba-eligibility.py` | `metadata_and_consistency()` 改用共用執行器；`main()` 前置檢查與固定 JSON |
| `tests/manual/alibaba-batch-config.py` | 四個環境碼；前置檢查；`EVAL_TIER_TEMPLATES`、`tier_limits()`；依鍵的預算檢查；輸出下限；`profileTemplate`；help；self-test 加入 `current` |
| `tests/manual/post-fix-verify.py` | §2.3 全部；更新檔首說明 |
| `tests/manual/_post_fix_verify_selftest.py` | §4.3 的正反案例；`:988` 的舊錯誤名改為新名 |
| `tests/contract/manual-script-dependencies.test.ts` | 新增，見 §4.1 |
| `tests/eval/alibaba-batch-config.test.ts` | 新增 V28 群組，見 §4.2；既有案例不改 |
| `config/README.md` | 第 12 行：分檔說明加入 `current`，保留 `--eval-tier {baseline,smoke,standard,long}` 字樣。第 29 行：「只有明示 `alibaba-batch-config.py --eval-tier long-soft` 才會寫入下列鍵，其他分檔與自訂批次不變」改為「在共用 `eval-baseline` 範本的分檔中，只有明示 `alibaba-batch-config.py --eval-tier long-soft` 才會寫入下列鍵；`current` 用自己的範本，其餘分檔與自訂批次不變」。必須保留完整的 `--eval-tier long-soft`，同段其他文字不改。第 35 行：「不提供此檔」改為須明選 `--eval-tier current` |
| `docs/multi-model-solving-workflow.md` | 第 76–80 行的涵蓋範圍改為引用 `SNAPSHOT_PATHS` 與本規格 §2.3，不再抄路徑；該手冊的標題不改，避免既有引用失效 |
| `docs/superpowers/README.md` | 新增本規格索引列 |
| V26.4、V27 規格 | 各補一行版本註記，連到本規格。兩檔不在 `docs-lint-baseline.json`，適用新檔標準：註記不得用帶日期的標題、內部用語或本機路徑 |

**不改動：** `apps/**`、`packages/**`、`product/**`、`config/*.json`、`docker/**`、`.github/**`、lint 基線與兩份 lint 測試。

## 4. 無模型契約測試清單

全部使用合成資料，不啟動容器、不連線、不呼叫模型。

### 4.1 A1（`tests/contract/manual-script-dependencies.test.ts`）

放在 `tests/contract/`，因為目前 CI 只跑 `test:deterministic`，不含 `tests/eval/`。

- **宣告檢查：** 掃描 `tests/manual/*.py` 內嵌腳本引用的套件，涵蓋 `require('x')`、`require.resolve('x')`、`createRequire(…)` 產生的函式及其 `.resolve('x')`、`import … from 'x'`、`import 'x'` 與 `import('x')`。排除 `node:` 前綴、相對路徑與 `__REPO__/`。其餘名稱必須出現在 `package.json` 的直接依賴且為精確版本，lockfile 有同版本的 `node_modules/<pkg>`。
- **掃描器不得空轉：** 對真實檔案的掃描結果必須包含 `yaml`。解析集中到共用執行器後，若掃描器認不得新寫法，會因 0 命中而假性通過。純函式另以合成字串自檢：上述每種寫法的未宣告套件都要被抓到，被排除的三類不得誤報。
- **正向，核對來源：** 以真正的 `compose_structure()` 解析合成 compose，核對服務名、`expose` 與 `ports` 的埠、`network_mode: service:`、命名網路與 `has_ipam`；並斷言實際解析到的檔案在倉庫 `node_modules/yaml` 內、版本等於宣告值。
- **不外流：** 合成環境變數值與 `command` 內容帶標記字串，輸出不得出現標記；環境變數名稱可以出現。
- **缺套件反例：** 把腳本複製到沒有 `node_modules` 的臨時佈局，得到 `yaml_parser_unavailable`。
- **全域污染反例：** 同一佈局，分別在臨時 `HOME` 的 `.node_modules/yaml`、`NODE_PATH` 與上層目錄放入可載入的合成 `yaml`，三者都仍回 `yaml_parser_unavailable`，且合成模組沒有被執行。先以不經執行器的對照程序確認 Node 本來會解析到它，證明反例有效。
- **版本不符反例：** 倉庫佈局內放入版本不同的合成 `yaml`，回 `yaml_parser_unavailable`。
- **目錄邊界反例：** `node_modules/yaml` 的入口解析到相鄰的 `node_modules/yaml-evil`，回 `yaml_parser_unavailable`，且該模組沒有被執行。
- **信任根反例：** 只有 `node_modules/yaml` 連到倉庫外的同版本套件，或連到相鄰套件；`package.json` 單獨是外部連結時，以讀檔紀錄與具名管線確認它沒有被讀取。都回 `yaml_parser_unavailable`，合成套件沒有被執行。
- **輸出值域：** 以假 `node` 對三個呼叫端各輸出多鍵、缺鍵、型別不符與超出範圍的值，例如 `{"ready":false}`、`ok` 與 `services` 不一致、字串或 65536 的埠、不在五個值內的 `category`、未排序的 `names`，都回 `node_failed`；產生器不建立目錄，普查不改既有輸出。正向涵蓋壞 YAML 的固定輸出，以及小寫與大小寫混用的 `flag` 變數名。
- **缺檔收斂：** 分別移除倉庫 `package.json`、套件 `package.json`，以及把兩者改成壞 JSON，都回 `yaml_parser_unavailable`，不是 `node_failed`。
- **程序故障：** `PATH` 沒有 Node → `node_unavailable`；以假 `node` 執行檔分別模擬逾時、非零結束、被訊號終止與非 JSON 輸出 → `node_timeout`、`node_failed`。逾時案例注入較短的時限。
- **語法錯誤：** 壞掉的 YAML 回 `ok: false`、不帶 `reason`；產生器報 `task_or_compose_incomplete`。
- **三次解析各自失敗：** 以計數的假 `node`，分別讓前置檢查、第 1、2、3 次解析單獨失敗，`generate()` 每次都回同一環境碼且批次目錄不存在。第 2 次單獨失敗不得再變成 `unknown` 或 `task_toml_ok: false`。
- **優先序：** 參數錯誤與缺套件並存時報參數錯誤；缺套件與壞 YAML 並存時報環境碼；題目順序對調結果相同。
- **普查：** 多題混合正常、壞 YAML 與中途逾時。環境故障時結束碼 1、輸出含固定碼，預先放置的輸出檔位元組不變；輸出檔原本不存在時仍不存在。沒有環境故障時照常寫檔，壞 YAML 只影響該列。

### 4.2 A2（`tests/eval/alibaba-batch-config.test.ts`）

- **一致性：** 產出的 `budget` 與範例深相等；非 budget 欄位依 §2.2 的定義比較；`solverClosureAfterModelCalls` 不存在且 meta 為 `null`。
- **唯一來源：** 在臨時倉庫副本分別修改範例的四個限制、一個一般鍵與輸出下限，CLI 解析值與產物都隨之改變。
- **兩層契約：** CLI 選 `current` 得到範本的四個限制，明給值優先。直接呼叫 `generate(eval_tier='current')` 而不傳步數與作業數時，產物為 200 與 32，證明函式層不解析限制。
- **未知分檔：** 函式層拋 `invalid_eval_tier`；CLI 結束碼 2、標準輸出為空。
- **作業規則分開證明：** 用兩份合成範本，各只含一個鍵。只有 `verificationJobReserve: 4` 時，4 拒絕、5 接受；只有 `solverTurnMaxJobs: 16` 時，15 拒絕、16 接受。直接以 `current` 測 4 或 15 都會落入單輪上限，不能區分兩條規則。
- **安全整數：** `current` 對 `16.5`、`True`、`9007199254740992` 作業數與時限 120000 ms 拒絕，120001 ms 接受；同樣的值再交給真正的 `loadReleaseProfile()`，接受與拒絕必須一致。拒絕案例使用不存在的題目目錄，證明檢查早於讀題，且目錄未建立。
- **範本型別：** 合成範本的四個限制、`minDispatchRemainingMs` 與輸出下限，分別改成浮點數、布林、字串、0 與超過安全整數的值，都回 `invalid_budget` 且目錄未建立；`wallClockMs` 不能被 60000 整除時同樣拒絕。`tier_limits('current')` 四個值的型別都恰為 `int`。
- **範圍：** `minDispatchRemainingMs` 的 1、999、1000、600000、600001 與 `contextClosureMinOutputTokens` 的 1、1023、1024、16384、16385，產生器與真正的 `loadReleaseProfile()` 逐值結果一致；拒絕時不讀題、不建立目錄。
- **單次快照：** 執行一次 `main()` 只開啟範本一次；在解析限制之後、產生之前改寫臨時副本的範例檔，產物與摘要仍來自第一份位元組。其他分檔的快照在三個函式都回 `invalid_eval_tier`；快照的欄位不能改寫，修改解析結果不影響快照。
- **輸出上限：** 4096 時沒有 `contextClosureMinOutputTokens`，4097 時為 4096。launch 對輸出上限的檢查不在 `check_batch()` 內，由既有 `release-profiles-and-budgets.test.ts` 的 `eval-current` 案例覆蓋，這裡不重複也不宣稱已覆蓋。
- **覆寫與追溯：** 明給 `48` 時寫入，`off` 與未給的產物相同；`profileTemplate.sha256` 等於範例檔位元組摘要。
- **負向：** 五個舊分檔與自訂批次沒有 `profileTemplate`；既有「every other tier and custom…」案例不改且仍通過。
- **真實完整路徑：** 另建獨立的 Python 入口，**不**沿用 `PY_HARNESS`，因為它會同時替換 `_candidate_common.compose_structure` 與 `mod.compose_structure`。新入口只注入埠、網路列舉與 compose 渲染結果，走真實的 YAML 解析、`generate()`、`check_batch()` 與 loader。一個成功案例；一個把產物的 `verificationJobReserve` 改成等於作業數的失敗案例，loader 必須拒絕。測試斷言兩處 `compose_structure` 都是原函式。

### 4.3 A5（`_post_fix_verify_selftest.py`，由 `tests/eval/eval-diagnostics.test.ts` 執行）

- **正向：** 未改動時通過；修改 `docs/`、`tests/contract/` 仍通過；`git add` 後仍通過且 `gitEvidenceChanged` 為真；重排 manifest 的鍵仍通過。
- **逐路徑反例：** 對 `SNAPSHOT_PATHS` 每一項分別新增、修改、刪除檔案，各自回 `snapshot_mismatch:content:<path>`，還原後通過；另測變更可執行位元、檔案改為目錄。
- **Git 盲點：** 對設了 `assume-unchanged` 的檔案、被忽略但位於涵蓋路徑內的檔案改動內容，都要被抓到。
- **檔名：** 中文、空格與換行檔名在 `core.quotePath` 為 `true` 與 `false` 時，新增、修改、刪除都被抓到，且兩種設定的摘要相同。
- **連結與特殊項目：** 檔案連結、目錄連結、失效連結、路徑根本身是連結（包括失效連結，不得記為不存在）、FIFO，各回固定碼且不產生 manifest；無效 UTF-8 檔名回 `name_encoding`，檔案系統不允許建立時標為略過，不算通過；鎖定後把一般檔案換成內容相同的連結也要失敗。
- **不可讀：** 移除檔案或子目錄的讀取權限回 `snapshot_unreadable`；以 root 執行時此案例標為略過，不算通過。
- **憑證檔：** 涵蓋路徑內出現合成 `.env` 時失敗，輸出不含其內容。
- **結構：** §2.3.4 每個欄位各一個缺失案例與至少一個型別錯誤案例；`true`、`2.0`、`"2"` 與缺少的 `schemaVersion`；第 1 版 manifest；把版本改成 `2` 但仍用第 1 版 `snapshot` 的檔案；少一個路徑、多一個路徑；重複鍵；頂層為陣列。
- **自審：** 字串形式的 `independentAudit`、大小寫或空白不同的同一人都被拒。
- **空值：** `independentAudit` 為缺少、`null`、`{}` 時回 `field_missing`；為 `""`、空白字串、`[]`、`false` 時回 `manifest_invalid`。
- **錯誤分界：** 只有審查錯誤而內容也改變時，兩類錯誤同時回報；加入一個結構錯誤後，不再出現任何 `snapshot_mismatch`，也沒有 `actual`。
- **CLI：** `verify` 與 `check --manifest` 對內容、結構與版本錯誤都以結束碼 1 結束；`snapshot` 失敗時 `--out` 不存在或原內容不變。
- **清單完整性：** 每個受版本控制的頂層項目，以及 `tests/` 的第二層目錄，都在兩份清單之一；`apps/`、`packages/` 的相對匯入不離開 `SNAPSHOT_PATHS`。此項讀取真實倉庫，只比對路徑。
- **既有案例：** 已暫存修改與 `dist/` 漂移的案例保留。

## 5. 既有測試影響

- 產生器 self-test 目前逐一對 `EVAL_TIERS` 呼叫 `resolve_cli_budgets()`；`current` 不在該表，須另加案例。self-test 本來就用真實解析器，A1 完成後應能在預設環境執行；結果須實測後填寫。
- `tests/eval/alibaba-batch-config.test.ts:838` 起的案例把三個腳本複製到沒有 `node_modules` 的佈局，並預期 `invalid_budget`。因為參數與預算先於環境檢查，結果不變。
- `:781-795` 的案例鎖住歷史分檔的布林、超大時限與 meta 鍵順序，本次不改。
- `PY_HARNESS` 只替換 `compose_structure`，`metadata_and_consistency()` 仍會執行真實解析。A1 完成後，該測試檔需要已安裝的 `yaml`，否則會回環境碼；這是預期行為。
- `release-profiles-and-budgets.test.ts` 核對 README 的 `eval-current` 段落（「當前建議範本」「不是執行授權」「歷史凍結基線」與檔名）、`eval-long-soft` 排在它之前、以及分檔清單行的字樣。`:1100-1108` 另對 `eval-long-soft` 到 `eval-current` 之間的段落，逐字斷言範例檔名、`eval-long-soft-local-docker`、`--eval-tier long-soft`、「不是執行授權」、`180000 ms`、`invalid_budget` 與四個鍵名；§3 的第 29 行改字已依此保留。
- 全倉搜尋 `diffHeadAppsProductSha256`，只有驗證工具與它的 self-test 使用。

## 6. 風險與已知缺口

| 項目 | 處置 |
| --- | --- |
| `node_modules` 的已安裝內容未鎖定 | 已決定本輪不做；`yaml` 只核對來源與版本字串，不核對內容 |
| 批次目錄內的 profile、入口腳本與裁判未被快照鎖定 | 已知缺口，另案；本次只保證產生它們的倉庫檔案被鎖定 |
| `tests/manual/` 整目錄納入 | 改動無關探針也會使快照失效，可接受。普查 self-test 會在該目錄建立暫存目錄，兩者不可同時執行 |
| 日後在涵蓋路徑加入符號連結 | `snapshot` 直接失敗；屆時再設計可驗證的政策，不預先放寬 |
| CI 能否安裝依賴 | 目前 `npm ci` 不帶 `--legacy-peer-deps`；lockfile 缺少 `@effect/platform-node` 必要 peer `redis` 的條目，預期會失敗，但未實測。由 V29 步驟 1 統一。在那之前，新契約測試只有本機證據 |
| 輸出上限低於 6000 時，`heavyReasoningStepTokens: 6000` 不可能達到 | 不增加檢查；毫秒門檻仍有效，loader 也不拒絕此組合 |

## 7. 實施順序與驗收

1. **A1**，單獨提交：先寫會失敗的缺套件、全域污染與宣告測試，再加依賴。
2. **A5**，單獨提交：先寫 §4.3 的連結與逐路徑反例。
3. **A2**，單獨提交：完整路徑測試依賴 A1。

A1 與 A2 都改產生器，不可並行；A5 與 A1 沒有共用檔案。

```bash
npm run typecheck
npm run build
npm test
python3 -B -I tests/manual/alibaba-batch-config.py --self-test
python3 -B -I tests/manual/alibaba-eligibility.py --self-test
python3 -B -I tests/manual/post-fix-verify.py --self-test
git diff --check
```

- 三個 self-test 不得借用 `NODE_PATH`。產生器 self-test 在有 Docker 時只做靜態 compose 渲染，不啟動容器；結果欄須如實寫明是否略過該渲染。
- 完成後的狀態只能寫「已通過無模型驗收」。`eval-current` 在真實模型上的行為、token 用量與解題率仍為**未驗證**，曝露狀態維持「未曝露」，須另行取得對象、環境、模型與預算授權。

## 8. 審計意見處置

### 8.1 初稿審計（Codex GPT 6.3 Astra）

「Gemini 覆核」欄是第二輪對同一項目的判定；殘留部分的處置見 §8.2。屬於 V29 的項目只列去向，內容見 [V29](2026-12-25-design-v29-devloop-mvp.md) §11。

| 項目 | 處置 | 章節 | Gemini 覆核 |
| --- | --- | --- | --- |
| **B1–B6** 回退證明、驗收綁定、分級、基準、再現鎖、結構閉合 | 不屬本規格 | V29 §11 | B5 已解；其餘部分殘留，見 V29 §11.2 |
| **B7** 內容改變而快照相同 | 採納：改為走訪固定路徑、摘要實際位元組；連結、特殊檔與不可讀一律失敗；staged／unstaged 另存證據；`.env` 列為外部條件。未採用「追蹤連結目標內容」，因為目前沒有連結，直接拒絕較簡單且可證明 | §1.3、§2.3、§4.3 | 已解 |
| **M1** 全域模組污染 | 採納，並以臨時目錄重現；驗證實際來源與版本，區分四種環境故障 | §1.1、§2.1、§4.1 | 已解；補強見 MJ-5 |
| **M2** 三次解析與優先序 | 採納：共用執行器、單一前置檢查、三個入口的順序表、普查不寫檔判準 | §2.1、§4.1 | 已解 |
| **M3** 安全整數未對齊 loader | 採納：只對相關鍵檢查；以合成範本分開兩條規則 | §2.2、§4.2 | 已解；補強見 MJ-7 |
| **M4** 唯一來源與 CLI／Python 差距 | 採納：四個限制與輸出下限由範本推導；明訂兩層契約；摘要取自同一份位元組。保留 `generate()` 的 200／32 預設，因為改動會影響所有既有呼叫端 | §2.2、§4.2 | 已解；補強見 MJ-7 |
| **M5** 完整路徑仍用替身 | 採納：獨立入口，斷言原函式未被替換；註明 `check_batch()` 的邊界 | §4.2 | 已解 |
| **M6** manifest 結構驗證不足 | 採納：欄位表、錯誤碼、判定順序、逐欄反例與 CLI 結束碼；`independentAudit` 不再接受字串 | §2.3.4、§4.3 | 已解；補強見 MJ-6 |
| **M7–M9** 流程工具必要性、邊界聲明、離線隔離 | 不屬本規格 | V29 §11 | 已解 |
| **M10** 安裝不一致 | 部分屬本規格：只同步 `yaml` 的 lockfile 條目；CI 安裝與驗收命令由 V29 步驟 1 處理 | §0、§2.1、§6 | 已解 |
| **M11–M13** 洩漏掃描、索引日期、首個工作包 | 不屬本規格 | V29 §11 | 已解 |
| **N1** 引入提交與分檔描述 | 採納：固定範本為 `6a3e554`，早於 `cee9f6b`；說明 `long-soft` 已多四個鍵 | §1.2 | 已解 |
| **N2** README 第 29 行、既有鎖定、輸出下限行號 | 採納：行號改為 `:1534-1537`，既有歷史案例不改 | §2.2、§3、§5 | 部分殘留，見 BL-1 |
| **N3** 規格互連與入庫順序 | 採納：兩份規格互相連結，須在同一次文件提交加入 | §3 | 已解 |
| **N4–N5** 提交拆分 | 已完成，提交為 `73ccf29` 至 `83d3e06` | — | 已解 |
| **N6** 跨檔清單 | 不屬本規格 | V29 §11 | 已解 |

### 8.2 修訂稿覆核（Gemini 4 Neon High）

全部採納，沒有不同意見。修訂稿經 Gemini 4 Neon High 聚焦複核確認原阻塞全部解決。

| 項目 | 處置 | 章節 |
| --- | --- | --- |
| **BL-1** README 改字刪掉被斷言的旗標 | 採納：第 29 行保留完整的 `--eval-tier long-soft`；列出既有斷言的逐字內容 | §3、§5 |
| **BL-2 至 BL-5** 審計不變量、結構漏洞、上鎖 C 級、回退授權 | 不屬本規格 | V29 §11.2 |
| **MJ-1 至 MJ-4** 曝露期、敏感路徑、改動集合、確認審計 | 不屬本規格。MJ-2 把本規格新增的 `manual-script-dependencies.test.ts` 列為 B 級敏感 | V29 §11.2 |
| **MJ-5** 來源邊界、缺檔收斂、掃描器空轉 | 採納：以 `path.relative` 判斷；前置碼全部失敗都收斂為 `yaml_parser_unavailable`；掃描六種寫法並斷言真實命中 `yaml` | §2.1、§4.1 |
| **MJ-6** 結構與審查錯誤分界 | 採納：以表格列出每個碼的類別與是否比對內容。審查錯誤仍做比對，結構錯誤不做；空字串算型別錯誤；先 `lstat`；主動檢查檔名編碼 | §2.3.2、§2.3.4、§4.3 |
| **MJ-7** 型別防禦 | 採納：整數除法；`minDispatchRemainingMs` 自身也檢查。另加整除檢查，避免整數除法悄悄截短時限 | §2.2、§4.2 |
| **NT-1** 行號 | 不屬本規格 | V29 §7 |
| **NT-2、NT-3** 註記與錨點 | 採納為實作注意事項 | §3 |
| **NT-4** 靜態核對通過 | 無須改動 | — |

## 9. 實作與驗收結果

- 提交：A1 `47b50e34`、A5 `6a248652`、A2 `21b27178`（皆在本工作分支）。
- 主控獨立驗收（2026-12-25）：`npm run typecheck`、`npm run build`、`npm test`（86 檔／2,887 項）、`python3 -B -I tests/manual/alibaba-batch-config.py --self-test`、`alibaba-eligibility.py --self-test`、`post-fix-verify.py --self-test` 全部通過；`git diff --check` 無誤；`yaml` lockfile diff 僅根 devDependencies 與 `node_modules/yaml` 條目。
- 無模型邊界：所有契約與 self-test 使用合成資料，未啟動容器、未連線、未呼叫模型、無真實 run。`eval-current` 在真實模型上的 token、收束與解題率影響仍為未驗證。
- 觀察到的既有偶發失敗：A5 期間 `tests/contract/eval-diagnostics.test.ts` 曾於整套負載下因 1 ms 時序差異偶發失敗，單檔重跑與整套重跑通過；與本規格無關，未修改該測試。
