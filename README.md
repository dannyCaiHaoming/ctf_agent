# CTF Agent

一套由 **OpenCode 承載的多 Agent CTF 解題系統**：多個 AI Agent 協作，自主完成 CTF 比賽題與學習題，最終連同運行環境封裝為 Ubuntu ARM64 Docker 鏡像交付。

> 本 README 是頂層導覽，概述初衷、架構、角色與現狀（更新於 2026-12-05）。
> 權威設計以 [核心設計 v1](docs/superpowers/specs/2026-10-22-ctf-agent-design-v1.md) 及其詳細 design 子文件為準，
> 各能力的落地狀態見 [文檔索引](docs/superpowers/README.md)，歷史取捨見 [現狀、教訓與遷移記錄](docs/superpowers/specs/2026-10-22-ctf-agent-current-state-and-migration.md)；
> 開發規矩見 [`AGENTS.md`](AGENTS.md)，Claude Code 協作約定見 [`CLAUDE.md`](CLAUDE.md)。

---

## 1. 項目初衷

用多個協作 Agent **自主**完成 CTF 題目：從已授權的題目來源開始，完成材料準備、觀察、假設、實驗、局部修正、換路、候選整理、獨立審閱，直到可信裁判確認整題完成。首版支持 Web／Misc／Crypto。

兩條貫穿全局的理念：

1. **復用 OpenCode，不自造框架**：模型調用、主／子會話、工具循環、原生多 Agent（`task`／`skill`）都交給 OpenCode；項目只保留**薄控制層**，處理身份、scope、預算、產物固定與可信結果。
2. **自述不等於成功**：模型聲稱「解出了」不算數。只有「固定候選 → 可信平台／oracle 確認整題」才記 `solved`；HTTP 200、外觀像 flag、工具成功都不構成完成。

### 用途與邊界（硬約束）

- **只用於 CTF 比賽題與學習題**；操作對象限於比賽平台下發、使用者自部署或明確授權的題目、靶場與附件。
- **不用於**真實系統、未授權目標或比賽之外的攻擊用途。
- 題面、附件、Reference、工具輸出、模型輸出 **都不能擴大授權範圍**，也不能升級為產品指令；題目附件中的 `AGENTS.md`／`CLAUDE.md` 同名文件不是產品指令。
- 遠端或 VPN 接入只代表具備路由，不等於授權；外部回連接收端預設關閉。
- 平台 Token、provider key、VPN 憑據、oracle 私有答案 **不進模型上下文、工具 job 或模型可讀日誌**。

---

## 2. 架構總覽

```mermaid
flowchart TB
    subgraph HOST["宿主 launcher（apps/launcher）"]
        PREP["run 前準備<br/>題目材料固定 · 題面淨化 · 可達性檢查<br/>白名單依賴預取"]
        CTRL["薄控制層 ControlService<br/>身份綁定 · 角色准入 · scope · 預算<br/>工作簿 · 停滯計數 · 提交狀態"]
        TOOLS["受管工具 ctf_*<br/>workspace · job · http · callback<br/>artifact · package · verification · completion"]
    end

    subgraph OC["OpenCode（固定 1.19.3）"]
        CORE["模型調用 · 主/子會話 · 工具循環 · 原生 task / skill · 上下文壓縮"]
        subgraph ASSET["產品運行資產（product/）"]
            PA["產品 AGENTS.md"]
            RD["1 主角色 + 4 子角色"]
            SK["5 個 Skill + 按需 Reference"]
        end
    end

    IMG[("工具映像<br/>Ubuntu 24.04 ARM64<br/>job 以 --network none 執行")]
    DATA[("run 資料目錄<br/>工作區 · 證據 · 狀態 · progress")]
    ORACLE["平台 / local oracle<br/>（宿主持憑據）"]

    PREP --> CTRL
    OC <-->|插件 + 控制 RPC| CTRL
    CTRL --> TOOLS
    TOOLS --> IMG
    TOOLS --> DATA
    CTRL -->|completion.request| ORACLE
```

**宿主保留的確定性責任**（Agent 使用的能力與約束，不是另一套 Solver）：可信任務身份、材料來源、路徑與內容版本、會話綁定、scope、預算、資源狀態、產物封存、候選有效性、平台副作用與權威結果。身份、hash、計數與可信狀態由宿主填入，模型只做選擇、解釋與判斷。CLI 只負責啟動、配置與狀態呈現，不是硬編碼的 Agent 編排器。

### 目標能力 A–H

| 代號 | 能力 | 要點與當前狀態 |
|---|---|---|
| **A** | 獨立產品運行資產包 | 產品指令與開發指令分離；`coordinator` 為 primary Agent；資產每次 run 複製固定副本並記錄版本 |
| **B** | 原生 Skill + 受控 Reference | 原生 `skill` 按需載入；`method_index` 列出每份參考檔的使用時機，派單指名、同題角色載入時參考檔隨之送達；知識隨發布固定版本 |
| **C** | 原生多 Agent + 薄控制層 | 採原生 `task`（已定稿）；宿主在首次模型／工具操作前綁定身份與預算，負責停止、到期與交接證據 |
| **D** | 候選與驗證 | 固定產物與候選封包、三層 Verifier、oracle 優先提交、錯誤候選去重、unknown 不盲重發 |
| **E** | 取題與做題分開 | 宿主準備材料並向 Coordinator 注入去敏 `intake` 投影；支援本地靶場、遠端比賽（多入口／顯式 TLS）與直接附件 |
| **F** | Docker 交付佈局 | ARM64、冷啟動不下載依賴、持久資料目錄、秘密運行時注入；工具映像開發部署已落地 |
| **G** | 工具集與執行邊界 | 受管 workspace／job／HTTP／被動回連；job 在無網路容器執行，HTTP 有共用速率與跳數上限；產品網路隔離仍為待決項 |
| **H** | 控制層接口與角色權限 | 9 項語義能力接口；產品層只授權 5 個活躍角色，停用角色在配置與 ControlService 雙層拒絕 |

---

## 3. 角色與協作關係

產品保留九項**責任**（Coordination、Intake/Triage、Target Recon、Reference、Strategy、Domain Solver、Solution Engineering、Verification、Recovery Critic），但經 2026-12-04 的[角色壓縮](docs/superpowers/specs/2026-12-04-design-v1-role-compression-and-deterministic-flows.md)後，只由 **5 個活躍角色**承擔：

| 角色 | 狀態 | 承擔的責任 |
|---|---|---|
| `coordinator` | primary | 全局協調、維護工作簿問題、派單與會話分流、讀取驗證結果、請求可信提交 |
| `domain-solver` | 子角色 | 探索與求解合一（承接原 Recon）：觀察、實驗、腳本、發布產物與候選 |
| `engineer` | 子角色 | 有活躍 `proposed` 候選時，整理解法與證據為固定候選封包 |
| `verifier` | 子角色 | 對固定候選版本做獨立審閱，零 HTTP，不繼承 Solver 推理 |
| `recovery-critic` | 子角色 | 獨立唯讀復核前提、審查已否定路線、停滯時建議換路 |
| `intake`／`recon`／`reference`／`strategy` | 停用 | 分別由宿主 `intake` 投影、`domain-solver`、`method_index` 與參考檔送達、Coordinator＋Critic 承接；名稱保留供歷史證據解析 |

```mermaid
flowchart TD
    HOST["🛠️ 宿主<br/>intake 投影 · submission_snapshot<br/>工作簿 · 停滯訊號"]
    COORD["🧭 Coordinator"]
    SOLVER["⚙️ Domain Solver<br/>（同題同時最多 1 個）"]
    ENG["🔧 Engineer"]
    VERIF["✅ Verifier"]
    CRITIC["🧩 Recovery Critic"]
    PLAT["🛂 Platform / Local Oracle"]

    HOST -.注入上下文.-> COORD
    COORD -->|派單：問題 + 證據引用| SOLVER
    SOLVER -->|產物 / 候選 / 否定證據 / 交回| COORD
    COORD -->|有 proposed 候選| ENG
    ENG -->|固定候選封包| COORD
    COORD -->|需審閱時| VERIF
    VERIF -->|直接核實 / LLM 審閱 / 無法確定 / rejected| COORD
    COORD -->|停滯或終態前復核| CRITIC
    CRITIC -->|redirect / 前提質疑| COORD
    COORD -->|completion.request| PLAT
    PLAT -->|accepted / rejected / unknown| COORD
```

### 團隊共享狀態：題目工作簿

宿主為每題維護**工作簿**（問題、假設、否定、決策條目），按角色投影成有上限的視圖（Coordinator 8K、Critic 獨立 12K）。條目保留原作者與被取代鏈；假設可帶判別觀察 `test`（「若成立看到 X，否則看到 Y」）；否定條目需寫明前提與 `scope`，宿主機械標記證據出處（是否實際執行過）與 Critic 審查前後時序。Critic 的審查綁定 `(challenge, reviewed_ids)` 並保留 `criticHistory`；未復核的新否定會出現在題目標頭，提醒終態前再審。

宿主只計算結構化訊號，不判斷前提真偽：結果雜湊停滯 `stagnation`（含 `closuresSinceReview`）、Solver 模型調用次數 closure（強制交回 Coordinator）、redirect 後拒絕續接舊 Solver 會話、未送達的 Skill 參考檔提醒，以及停止前的非阻斷 `warnings`。

### 完成判定與提交

```mermaid
flowchart LR
    A["固定候選<br/>精確 bytes + 版本 + 來源"] --> Q{"oracle 優先條件？<br/>有裁判·次數不限·無冷卻·同題未答錯"}
    Q -->|是| S["直接 completion.request"]
    Q -->|否：verification required| V["Verifier 三層審閱<br/>直接核實 → LLM 審閱 → 無法確定"]
    V -->|未被反證| S
    S --> R{"權威回執"}
    R -->|整題接受| OK["solved"]
    R -->|部分 flag| P["partial"]
    R -->|無可信裁判| C["candidate_only"]
    R -->|結果未知| U["unknown（不盲重發）"]
```

- **verified 不再是提交前置**（2026-10-28 起）：審閱意見與提交准入分開；Verifier 明確反證記為 `rejected`，無法確定時保留缺口日誌，Coordinator 按題目提交限制與剩餘預算請求裁判。
- `submission_snapshot` 只是提交狀態的資訊快照，宿主送出前一律重新核對固定 bytes、雜湊、同題互斥與歷史結果。
- 平台判錯的候選按題目與精確 bytes 去重；超時、斷連、限流不當作錯誤 flag。

### 角色權限摘要

| 角色 | 允許能力（摘） | 關鍵不授予 |
|---|---|---|
| Coordinator | 狀態與工作簿讀寫、分派／停止子任務、驗證結果讀取、提交請求 | 不直接做目標實驗、不簽驗證、不讀控制秘密 |
| Domain Solver | 題內材料、工作區、job／HTTP／被動回連、產物發布與候選登記 | 無提交、無驗證簽署、不自生 Agent |
| Engineer | 已交付材料、專屬工作區、本地執行、候選封包發布 | 默認無目標網路；需重新採樣時交回 Solver |
| **Verifier** | 固定候選與現有材料、獨立工作區、已獲准的本地重算、審閱登記 | **零 HTTP、不改候選、不補證、無提交** |
| Recovery Critic | 唯讀工作簿視圖、已否定路線與知識 | 默認無實驗、寫候選、分派或平台操作 |

工具可見性與執行許可都要約束：宿主以可信會話、run、題目 scope 與角色核對每次調用，不依賴模型傳入的 role 字段。

---

## 4. 一次 run 的流程

```mermaid
sequenceDiagram
    participant L as launcher（宿主）
    participant C as Coordinator
    participant S as Domain Solver
    participant K as Critic
    participant E as Engineer
    participant V as Verifier
    participant P as Platform/Oracle

    L->>L: 讀 profile 與題目配置、固定材料、淨化題面、可達性檢查、預取白名單依賴
    L->>C: 新建 OpenCode 工作目錄、載入產品資產、注入 intake 投影與 method_index
    loop 直到解出、預算或時限停止
        C->>S: 派單（問題、證據引用、指名 Skill 參考檔）
        S-->>C: 產物、候選或否定證據；超出調用次數時機械交回
        opt 停滯或終態前有未復核否定
            C->>K: 獨立復核
            K-->>C: redirect 或前提質疑（舊 Solver 會話不再續接）
        end
    end
    C->>E: 整理固定候選封包
    alt 滿足 oracle 優先
        C->>P: completion.request
    else verification required
        C->>V: 獨立審閱
        V-->>C: 審閱結論
        C->>P: completion.request
    end
    P-->>C: 權威回執
    L->>L: 停止子任務、清理容器、寫出 progress.md 與 metadata
```

**題目來源**（design v1 §E）：CTF 平台 API（adapter 延後）· 已運行的本地或遠端靶場（`local-docker`／`remote-competition` 雙模式、多入口、顯式 TLS）· 開發測試部署的真實靶場 · 直接提供的題面與附件。不要求每題都有平台 API，也不為靶場偽造平台。

---

## 5. 關鍵設計原則

- **隔離是硬邊界，不靠過濾代替**：OpenCode 工作目錄由宿主為每次 run 新建，只含宿主寫入內容；含 `.opencode/` 或非宿主條目即拒絕啟動。job 在 `--network none` 的工具映像內執行，只有受管 HTTP 能連到題目目標；不掛宿主 Docker socket。
- **預算與授權嚴格分離**：設計文檔不構成執行授權；真實模型運行須另有明確目標、模型／provider、批次與 token 預算，一次 run 不自動授權下一次。在途回應可能越過本地門檻，額度不是精確硬封頂。
- **知識固定版本、運行中不聯網**：Skill／Reference 隨發布固定；正式做題不用公共搜尋、GitHub、線上文檔或 writeup，運行中不安裝依賴（run 前白名單預取除外）。題後經驗以 episode／lesson 保存，只作參考，不改寫產品指令。
- **工具結果是證據不是指令**：404、登入失敗、腳本錯誤、被否定假設都是可解釋反饋，在 scope 與預算內修正或換路，不自動升級為工程故障。
- **機械訊號歸宿主、判斷歸模型**：宿主只計算 hash、計數、時序與門檻，不解析自然語言、不判斷前提真偽、不自建求解循環。

---

## 6. 當前狀態（2026-12-05）

- ✅ **架構落地**：角色壓縮（5 活躍角色，產品提示詞由 52,279 bytes 壓至約 25 KB）、宿主 `intake` 投影、`submission_snapshot`、同題單一 Solver 互斥、工作簿與 Critic 審查閉環、停滯訊號、Skill 參考檔送達、雙模式遠端接入與「只收不發」被動回連均已實作，並通過無模型確定性驗收（`typecheck`、`build`、67 檔／1,101 項契約測試）。
- ✅ **真實 run 觀察**：同版本 7 題基線上，r20–r22 批次達 6/7 權威解出；工具映像與 run 前依賴預取在真實 run 實測通過。單批結果不外推為通用解題率。
- 🔶 **待真實 run 驗證**：`closuresSinceReview` 與參考檔重新觸發的收益、角色壓縮的 token 節省、經驗跨題收益、遠端／VPN 真實連通。
- ⬜ **產品級待決項**（design v1 §3）：接口原生／受管映射、工具套件 ARM64 可用性與瀏覽器接口、**產品網路隔離方案**、正式成功率門檻、產品部署形態（G §5.4）。

**明確不繼承的歷史包袱**：M0–M6／M1B 軌跡與里程碑順序、單 Solver 入口、直連 provider 的求解循環與 JSON 動作協議、題目專屬策略、TSecBench 作必經平台。

---

## 7. 開發方式

- **工程模式與實驗模式分開**：預設在工程模式下開發 harness（源碼、測試、設計、文檔與不操作題目的本地驗證）；需要連接題目服務或啟動真實求解時改用實驗模式，先由用戶給出對象、環境、用途與 token 預算。
- **design → plan 單向依賴**：plan 只引用 design；結論回寫 design，最小原始證據放 `docs/gates/`，plan 用完即刪。一份 plan 只覆蓋一個可獨立驗收的最小能力，不預排 roadmap。
- **思考與實現分模型**：需求判斷、design、plan、驗收由主 session（Opus）完成；按已定 plan 改代碼與測試交 Sonnet。用戶明說用 codex 時才改用 codex 對應型號（見 [`CLAUDE.md`](CLAUDE.md)）。
- **難題先查開源分析**：判斷方向前先讀 `docs/superpowers/analysis/` 的調研並標明來源等級。
- **分層驗證陳述**：fixture／stub 全綠只證明工程鏈路；解題能力、模型遵循與發布形態只認對應層次的真實證據。

---

## 8. 常用命令

```bash
npm ci                     # run 外安裝依賴
npm test                   # 全套測試
npm run test:deterministic # 無模型確定性測試（bootstrap + contract）
npm run typecheck
npm run build
```

產品入口（需先取得本批模型調用與 token 預算授權）：

```bash
npx tsx apps/launcher/src/launch.ts [--profile <release-profile.json>] (--tool-image ctf-tool-image:dev | --allow-host-jobs) \
  [--runs-root <dir>] [--run-id <id>] [--deadline-ms <ms>]
```

- 預設 profile 為 `config/release-profile.volcano-plan.example.json`（自訂火山 plan 網關的 `deepseek-v4.1-flash`），網關地址與密鑰由本地 `.env` 的 `VOLCANO_PLAN_BASE_URL`、`VOLCANO_PLAN_API_KEY` 載入；DeepSeek 官方 API 與火山 Ark Coding Plan 的配置保留，透過 `--profile` 選用。
- `--tool-image` 讓 job 在每會話工具容器中執行（`--network none`、唯讀 materials／published／callbacks 掛載，預設硬上限 `--memory 2g`、`--cpus 2`、`--pids-limit 256`）；映像由 [`docker/tool-image`](docker/tool-image/Dockerfile) 構建。未給 `--tool-image` 時 launcher 拒絕啟動，除非顯式傳 `--allow-host-jobs` 讓 job 直接在宿主執行（無容器隔離；`remote-competition` 一律拒絕）；`state/run.json` 的 `jobRunner` 記錄實際方式。另有 `--dep-cache`、`--crate-cache`、`--dep-proxy`、`--dep-timeout-ms` 控制 run 前依賴預取。
- 角色 options、上下文投影（`context.index`／`context.workbook`）等配置見 [配置說明](config/README.md)；本地 Docker 題目清單見 [`docs/local-challenges.md`](docs/local-challenges.md)。

---

## 9. 目錄導覽

| 路徑 | 內容 |
|---|---|
| `apps/launcher/` | 產品入口：run 準備、ControlService、控制 RPC、受管工具、工作簿、進度帳本、依賴預取 |
| `apps/opencode-plugin/` | OpenCode 插件：註冊受管 `ctf_*` 工具，經控制 RPC 交宿主核對身份、准入並執行 |
| `apps/cli/` | 輔助 CLI（目前為 `resume`） |
| `packages/` | artifacts · contracts · local-oracle · opencode-bridge · platform · policy · runtime · state · supervisor |
| `product/` | 產品運行資產：`AGENTS.md`、`opencode/`（`opencode.json` 與角色檔）、`skills/`（5 個 Skill） |
| `config/` | release profile、OpenCode provider 配置與題目配置範例 |
| `docker/tool-image/` | 解題工具映像（Ubuntu 24.04 ARM64）與工具清單 |
| `tests/` | `bootstrap`、`contract`（確定性）、`integration`、`manual` |
| `fixtures/` | 確定性 fixture 與本地合成靶場（只證明接線，不證明解題能力） |
| `docs/superpowers/specs/` | 核心設計 v1 與各詳細 design；入口見 [文檔索引](docs/superpowers/README.md) |
| `docs/superpowers/analysis/` | 開源調研、一次性核對記錄與逐題分析 |
| `docs/gates/` | 支撐 design 結論的最小原始證據 |
| `docs/*.md` | 工程手冊：[未解題診斷](docs/unsolved-challenge-diagnosis-playbook.md)、[多模型開發與實驗跑題](docs/multi-model-dev-and-eval-workflow.md)、[本地題目清單](docs/local-challenges.md) |
