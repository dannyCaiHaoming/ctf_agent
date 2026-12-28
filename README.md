# CTF Agent

一套由 **Pi SDK 承載的多 Agent CTF 解題系統**：多個 AI Agent 協作，自主完成 CTF 比賽題與學習題，最終連同運行環境封裝為 Ubuntu ARM64 Docker 鏡像交付。

> 本 README 是頂層導覽，概述初衷、架構、角色與現狀（更新於 2026-12-26）。
> 設計規格索引見 [`docs/superpowers/README.md`](docs/superpowers/README.md)，配置說明見 [`config/README.md`](config/README.md)；
> 過往代理文字消融記錄見 [代理文字消融記錄](docs/gates/agent-text-ablation-20261206/README.md)，文件與邊界規則由 `npm test` 中的 lint 檢查。
> 開發規矩見 [`AGENTS.md`](AGENTS.md)，Claude Code 協作約定見 [`CLAUDE.md`](CLAUDE.md)。

---

## 1. 項目初衷

用多個協作 Agent **自主**完成 CTF 題目：從已授權的題目來源開始，完成材料準備、觀察、假設、實驗、局部修正、換路、候選固定、實證驗證，直到可信裁判確認整題完成。覆蓋 Web／Reverse／Misc／Crypto 與跨領域離線分析。

兩條貫穿全局的理念：

1. **復用 Pi SDK，不自造框架**：模型調用、主／子會話與工具循環由受管 Pi Worker 以 Pi 公開 SDK／extension 接口承載，子代理派發（`subagent`）與 Skill 讀取（`skill`）是宿主 extension 的工具；項目只保留**薄控制層**，處理身份、scope、預算、產物固定與可信結果。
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

    subgraph PI["受管 Pi Worker（Pi SDK 固定 1.11.0）"]
        CORE["模型調用 · 主/子會話 · 工具循環"]
        COMPACT["上下文壓縮由宿主接管（HostCompaction）<br/>Pi 自動壓縮關閉"]
        GATE["請求閘門 ProviderGate<br/>每次模型請求先向宿主准入"]
        COMPACT --> GATE
        EXT["宿主 extension（apps/pi-extension）<br/>ctf_* · skill · subagent"]
        subgraph ASSET["產品運行資產（product/）"]
            PA["產品 AGENTS.md"]
            RD["1 主角色 + 3 子角色（product/pi）"]
            SK["8 個 Skill + 28 份按需 Reference"]
        end
    end

    IMG[("工具映像<br/>Ubuntu 24.04（x86_64／ARM64）<br/>job 以 --network none 執行")]
    DATA[("run 資料目錄<br/>工作區 · 證據 · 狀態 · progress")]
    ORACLE["平台 / local oracle<br/>（宿主持憑據）"]

    PREP --> CTRL
    PI <-->|extension + 控制 RPC| CTRL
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
| **B** | Skill + 受控 Reference | 8 個 Skill／28 份參考檔；`method_index` 列出每份參考檔的使用時機，離線材料候選自動引導 Coordinator 派單指名送達；知識隨發布固定版本 |
| **C** | 多 Agent 派工 + 薄控制層 | Coordinator 以 `subagent` 工具背景派發子會話；宿主在首次模型／工具操作前綁定身份與預算，支援請求／串流超時防護與子會話超時隔離（`maxChildReliabilityStops`） |
| **D** | 候選與實證驗證 | `domain-solver` 直接發布固定候選封包、Verifier 自動 prepare 與實證重現（`mode: 'reproduce'`／`evidence_audit`）、務實 `oracle-first`（`remaining >= 2`）與 `requireVerification` 開關、錯誤候選去重、unknown 不盲重發 |
| **E** | 取題與做題分開 | 宿主準備材料並向 Coordinator 注入去敏 `intake` 投影；支援本地靶場、遠端比賽（多入口／顯式 TLS）與直接附件 |
| **F** | Docker 交付佈局 | x86_64／ARM64 自適應、冷啟動不下載依賴、持久資料目錄、秘密運行時注入；工具映像開發部署已落地 |
| **G** | 工具集與執行邊界 | 受管 workspace／job／HTTP（含 `http.batch`）／被動回連（TCP 回覆與靜態 HTTP 回覆）；job 在無網路容器執行，HTTP 有共用速率與跳數上限；產品網路隔離仍為待決項 |
| **H** | 控制層接口與角色權限 | 9 項語義能力接口；產品配置預設 **4 個活躍角色**，5 個歷史角色停用、在配置與 ControlService 雙層拒絕；`static-analyst` 預設停用、可由 profile 開啟 |

---

## 3. 角色與協作關係

產品保留九項**責任**（Coordination、Intake/Triage、Target Recon、Reference、Strategy、Domain Solver、Solution Engineering、Verification、Recovery Critic），經 2026-12-04 角色壓縮與 2026-12-14 V4 交付鏈瘦身後，產品配置預設由 **4 個活躍角色**承擔（`coordinator`、`domain-solver`、`verifier`、`recovery-critic`）。另有 5 個歷史角色停用（`intake`／`recon`／`reference`／`strategy`／`engineer`，沒有 profile 開關可啟用）；`static-analyst` 預設停用、可由 profile 開啟（`eval-current` 開啟後為 5 活躍／5 停用）：

| 角色 | 狀態 | 承擔的責任 |
|---|---|---|
| `coordinator` | primary | 全局協調、維護工作簿問題、派單與會話分流、依 `submission_snapshot` 決策提交或派驗證、請求可信提交 |
| `domain-solver` | 子角色 | 探索、求解並直接發布精確候選封包（`package.publish`／`package.read`），承接原 Recon 與 Engineer |
| `verifier` | 子角色 | 宿主自動 prepare 隔離目錄並注入 `verification_target`，對固定候選做獨立實證重現（`reproduce`）或硬證據審計（`evidence_audit`），零 HTTP，不繼承 Solver 推理 |
| `recovery-critic` | 子角色 | 獨立唯讀復核前提、審查已否定路線、停滯時建議換路 |
| `static-analyst` | 預設停用（profile 可開啟） | 獨立上下文唯讀靜態分析，可與同題 `domain-solver` 並行；`budget.allowParallelStaticAnalysis: true` 時啟用，不執行、不寫入、不連網 |
| `intake`／`recon`／`reference`／`strategy`／`engineer` | 停用（無開關） | 分別由宿主 `intake` 投影、`domain-solver`、`method_index`＋離線知識引導、Coordinator＋Critic 承接；名稱保留供歷史證據與向後相容解析 |

```mermaid
flowchart TD
    HOST["🛠️ 宿主<br/>intake 投影 · submission_snapshot<br/>自動 prepare · 工作簿 · 可靠性隔離"]
    COORD["🧭 Coordinator"]
    SOLVER["⚙️ Domain Solver<br/>（同題同時最多 1 個；求解並打包候選）"]
    VERIF["✅ Verifier<br/>（獨立實證重現 / 硬證據審計）"]
    CRITIC["🧩 Recovery Critic"]
    PLAT["🛂 Platform / Local Oracle"]

    HOST -.注入上下文.-> COORD
    COORD -->|派單：問題 + 證據引用 + 指名參考檔| SOLVER
    SOLVER -->|產物 / 固定候選封包 version / 否定證據| COORD
    COORD -->|verification required 時| VERIF
    VERIF -->|reproduce / evidence_audit 結論| COORD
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
    A["固定候選<br/>精確 bytes + 版本 + 來源"] --> Q{"oracle-first 條件？<br/>requireVerification=false · 有裁判<br/>不限次或 remaining>=2 · 無冷卻 · 未答錯"}
    Q -->|是| S["直接 completion.request"]
    Q -->|否：verification required| V["Verifier 獨立實證檢驗<br/>自動 prepare → reproduce / evidence_audit"]
    V -->|未被反證| S
    S --> R{"權威回執"}
    R -->|整題接受| OK["solved"]
    R -->|部分 flag| P["partial"]
    R -->|無可信裁判| C["candidate_only"]
    R -->|結果未知| U["unknown（不盲重發）"]
```

- **實證重現與提交准入分離**：Verifier 在宿主自動 prepare 的隔離目錄執行 `reproduce`（免手算 byte offset 自動比對）或 `evidence_audit`（強制宿主捕獲來源，禁 `file` 副本自證），形式化元證明要求改列非阻斷 `advisories`；明確反證記 `rejected` 阻斷提交，無法確定記 `inconclusive` 並保留缺口日誌；可透過 `budget.requireVerification: true` 強制每題必經獨立 Verifier。
- `submission_snapshot` 只是提交狀態的資訊快照，宿主送出前一律重新核對固定 bytes、雜湊、同題互斥、即時剩餘額度與歷史結果。
- 平台判錯的候選按題目與精確 bytes 去重；超時、斷連、限流不當作錯誤 flag。

### 角色權限摘要

| 角色 | 允許能力（摘） | 關鍵不授予 |
|---|---|---|
| Coordinator | 狀態與工作簿讀寫、分派／停止子任務、驗證結果讀取、提交請求 | 不直接做目標實驗、不簽驗證、不讀控制秘密 |
| Domain Solver | 題內材料、工作區、job／HTTP／被動回連、產物發布與候選封包發布（`package.publish`/`package.read`） | 無提交、無驗證簽署、無 `package.prepare`、不自生 Agent |
| **Verifier** | 自動 prepare 隔離工作區與 `verification_target`、本地重跑、實證報告登記 | **零 HTTP、不改候選、不補證、無提交** |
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
    participant V as Verifier
    participant P as Platform/Oracle

    L->>L: 讀 profile 與題目配置、固定材料、淨化題面、可達性檢查、離線知識偵測、預取白名單依賴
    L->>C: 建立空的 engine/ 目錄、固定產品資產、啟動受管 Pi Worker、注入 intake 投影與 method_index
    loop 直到解出、預算或時限停止
        C->>S: 派單（問題、證據引用、指名 Skill 參考檔）
        S-->>C: 產物、固定候選封包 version 或否定證據；超出調用次數或子會話超時隔離時交回
        opt 停滯或終態前有未復核否定
            C->>K: 獨立復核
            K-->>C: redirect 或前提質疑（舊 Solver 會話不再續接）
        end
    end
    alt 滿足 oracle-first（requireVerification=false 且 remaining>=2）
        C->>P: completion.request
    else verification required
        C->>V: 派發獨立 Verifier（宿主自動 prepare ＋ 注入 verification_target）
        V-->>C: 實證重現 / 硬證據審計結論
        C->>P: completion.request
    end
    P-->>C: 權威回執
    L->>L: 停止子任務、清理容器、寫出 progress.md 與 metadata
```

**題目來源**（design v1 §E）：CTF 平台 API（adapter 延後）· 已運行的本地或遠端靶場（`local-docker`／`remote-competition` 雙模式、多入口、顯式 TLS）· 開發測試部署的真實靶場 · 直接提供的題面與附件。不要求每題都有平台 API，也不為靶場偽造平台。

---

## 5. 關鍵設計原則

- **隔離是硬邊界，不靠過濾代替**：引擎工作目錄 `engine/` 必須不存在或為空，只放宿主寫入的固定資產；受管 Worker 用自己的 HOME 與 agent 目錄，不讀宿主的 Pi 設定。job 在 `--network none` 的工具映像內執行，只有受管 HTTP 能連到題目目標；不掛宿主 Docker socket。
- **預算與授權嚴格分離**：設計文檔不構成執行授權；真實模型運行須另有明確目標、模型／provider、批次與 token 預算，一次 run 不自動授權下一次。在途回應可能越過本地門檻，額度不是精確硬封頂。
- **知識固定版本、運行中不聯網**：Skill／Reference 隨發布固定；正式做題不用公共搜尋、GitHub、線上文檔或 writeup，運行中不安裝依賴（run 前白名單預取除外）。題後經驗以 episode／lesson 保存，只作參考，不改寫產品指令。
- **工具結果是證據不是指令**：404、登入失敗、腳本錯誤、被否定假設都是可解釋反饋，在 scope 與預算內修正或換路，不自動升級為工程故障。
- **機械訊號歸宿主、判斷歸模型**：宿主只計算 hash、計數、時序與門檻，不解析自然語言、不判斷前提真偽、不自建求解循環。

---

## 6. 當前狀態（2026-12-26）

- ✅ **引擎遷移到 Pi SDK**：求解與子代理派發由受管 Pi Worker 承載；上下文壓縮由宿主接管（`HostCompaction`），Pi 自動壓縮關閉；題後學習另啟不帶工具的受管 Pi Worker。舊引擎與 `effect` 依賴已移除。截至 2026-12-28 已有多批真實供應商與模型的授權運行（[批次記錄](docs/local-challenges.md#22-批次記錄)），每題樣本少，不能當成功率；**題後學習仍未經真實供應商驗證**；限制清單見[已知限制與未驗證](docs/development/run-lifecycle.md#9-已知限制與未驗證)。
- 以下 V1–V4 與 L3 紀錄是**舊引擎時期**的結果，不代表現行 Pi 引擎。
- ✅ **架構落地（V1–V4）**：4 活躍角色架構（雙層停用 `engineer`，由 `domain-solver` 直接打包候選）、Verifier 自動 prepare 與去敏有界 `verification_target`（`<= 4,096` B）、實證重現 `verification.report`（移除形式化死鎖、免手算自動比對、`evidence_audit` 防 `file` 副本自證）、務實 `oracle-first`（`remaining >= 2`）與 `requireVerification` 開關、模型請求／串流超時與子會話超時隔離（`maxChildReliabilityStops`）、8 個跨領域 Skill（當時 26 份參考檔）與離線知識候選引導、雙模式遠端接入與被動回連均已實作；通過無模型確定性驗收（`typecheck`、`build`、**103 檔／1,612 項契約測試**，零基線調高）及 L2 真實執行期驗收（舊引擎 OpenCode `1.19.3` Mock **7/7**、工具映像跨領域功能 **30/30＋6/6**、離線容器驗證 **4/4**）。
- ✅ **真實 L3 授權實跑觀察**：
  - **V4 雙臂 4 項無害離線任務對照**（`HEAD=ddc6563`，DeepSeek V4.1，`180s/90s/retries=1`，詳見 [V4 規格](docs/superpowers/specs/2026-12-14-design-v4-delivery-and-empirical-verification.md) §5）：**Arm A（`requireVerification=false`）4/4 SOLVED**（`291.2s`，較 V3 r2 快 6.6×，`195,486` tok，4/4 `oracle-first`）；**Arm B（`requireVerification=true`）4/4 SOLVED**（`665.5s`，`354,389` tok，4/4 `autoPrepared=1`、4/4 `reproduce` 且 `candidateEqual=true`）。
  - 歷史 Web 9 題凍結基線（2026-12-08）達 5/9 SOLVED。單批結果不外推為通用解題率。
- 🔶 **待後續授權驗證**：Pi 引擎以真實供應商執行題後學習、Phase B 子會話超時隔離於真實上游超時情境之實測（V4 雙臂 8 場零超時故未觸發）、V4 架構對歷史 Web 9 題基線之回歸對照、R3／R4／PCAP 專項 L3 任務、經驗跨題收益與遠端／VPN 真實連通。
- ⬜ **產品級待決項**（design v1 §3）：接口原生／受管映射、瀏覽器接口、**產品網路隔離方案**、正式成功率門檻、產品部署形態（G §5.4）。

**明確不繼承的歷史包袱**：M0–M6／M1B 軌跡與里程碑順序、單 Solver 入口、直連 provider 的求解循環與 JSON 動作協議、題目專屬策略、TSecBench 作必經平台。

---

## 7. 開發方式

- **工程模式與實驗模式分開**：預設在工程模式下開發 harness（源碼、測試、設計、文檔與不操作題目的本地驗證）；需要連接題目服務或啟動真實求解時改用實驗模式，先由用戶給出對象、環境、用途與 token 預算。
- **先按[開發手冊入口](docs/multi-model-arch-dev-workflow.md#入口分流)選擇流程與驗收範圍**。直接使用 Claude Code 修改程式與測試時，A、B 級交 `implementer-high`（`claude-sonnet-5-6`），C 級交 `implementer`（`claude-sonnet-5-6`）。T3 的設計、文件和審計分工依手冊 §1。
- **分層驗證陳述**：fixture／stub 全綠只證明工程鏈路；解題能力、模型遵循與發布形態只認對應層次的真實證據。

---

## 8. 常用命令

```bash
npm ci --legacy-peer-deps  # run 外按 lockfile 安裝依賴
npm run check              # 完整驗收與 CI（typecheck + build + 全套測試）
npm test                   # 全套測試
npm run test:fast          # 開發中的快速回饋，另跑受影響的慢檔（見 scripts/test-fast.ts）
npm run test:deterministic # 開發中的快速回饋（bootstrap + contract），不作為驗收
npm run typecheck
npm run build
```

> 現行引擎是 Pi SDK（`@earendil-works/pi-*` 固定 `1.11.0`），舊的 OpenCode 引擎與 `effect` 依賴已移除；舊引擎的遷移紀錄見 [V15 規格](docs/superpowers/specs/2026-12-17-design-v15-opencode-v2-5-1-migration.md)。安裝依賴仍需帶 `--legacy-peer-deps`（lockfile 以此模式產生，根依賴 `zod@3.23.8` 低於 Pi 傳遞依賴宣告的可選 peer 範圍）；只有新增或升級依賴時才用 `npm install --legacy-peer-deps`，並一併提交 lockfile。

產品入口（需先取得本批模型調用與 token 預算授權）：

```bash
npx tsx apps/launcher/src/launch.ts [--profile <release-profile.json>] (--tool-image ctf-tool-image:dev | --allow-host-jobs) \
  [--runs-root <dir>] [--run-id <id>] [--deadline-ms <ms>]
```

- 預設 profile 為 `config/release-profile.volcano-plan.example.json`（自訂火山 plan 網關的 `deepseek-v4.1-flash`），網關地址與密鑰由本地 `.env` 的 `VOLCANO_PLAN_BASE_URL`、`VOLCANO_PLAN_API_KEY` 載入；DeepSeek 官方 API 與火山 Ark Coding Plan 的配置保留，透過 `--profile` 選用。
- `--tool-image` 讓 job 在每會話工具容器中執行（`--network none`、唯讀 materials／published／callbacks 掛載，預設硬上限 `--memory 2g`、`--cpus 2`、`--pids-limit 256`）；映像由 [`docker/tool-image`](docker/tool-image/Dockerfile) 構建。未給 `--tool-image` 時 launcher 拒絕啟動，除非顯式傳 `--allow-host-jobs` 讓 job 直接在宿主執行（無容器隔離；`remote-competition` 一律拒絕）；`state/run.json` 的 `jobRunner` 記錄實際方式。另有 `--dep-cache`、`--crate-cache`、`--dep-proxy`、`--dep-timeout-ms` 控制 run 前依賴預取。
- 各角色的 `model`／`samplingParams`（Pi 運行設定的 `agents`）、上下文投影（`context.index`／`context.workbook`）等配置見 `config/` 下的範例檔、[`config/README.md`](config/README.md) 與 `config/release-profile.schema.json`；本地 Docker 題目清單見 [`docs/local-challenges.md`](docs/local-challenges.md)。

---

## 9. 目錄導覽

| 路徑 | 內容 |
|---|---|
| `apps/launcher/` | 產品入口：run 準備、ControlService、控制 RPC、受管工具、工作簿、進度帳本、依賴預取 |
| `apps/pi-extension/` | Pi 宿主 extension：註冊受管 `ctf_*`、`skill`、`subagent` 工具，經控制 RPC 交宿主核對身份、准入並執行 |
| `apps/cli/` | release profile 與本地環境載入（供 launcher 使用） |
| `packages/` | `pi-bridge`（Pi 設定轉換、受管 Worker 與請求閘門）· `policy`（子行程環境變數過濾） |
| `product/` | 產品運行資產：`AGENTS.md`、`pi/`（`pi.json` 與角色檔）、`skills/`（8 個 Skill） |
| `docs/development/` | 開發層規範：[TypeScript 優化與開發準則](docs/development/typescript-guidelines.md)、[產品運行與控制流導覽](docs/development/run-lifecycle.md) |
| `.claude/skills/` | 第三方開發 Skill：`typescript-clean-code`（bmad-labs/skills，MIT）與 `typescript-skill`（jamesmbeams/typescript-skill，MIT）；來源與固定 commit 見 [UPSTREAM.md](.claude/skills/UPSTREAM.md)（只供開發使用，不進 `product/`） |
| `config/` | release profile、Pi provider 配置與題目配置範例 |
| `docker/tool-image/` | 解題工具映像（Ubuntu 24.04 ARM64）與工具清單 |
| `tests/` | `bootstrap`、`contract`（確定性）、`eval`（評估腳本的測試），皆由 CI 執行；`manual` |
| `fixtures/` | 本地合成靶場（只證明接線，不證明解題能力） |
| `docs/gates/` | 最小原始證據（含[代理文字消融記錄](docs/gates/agent-text-ablation-20261206/README.md)） |
| `docs/local-challenges.md` | 本地題目清單（`tests/manual/alibaba-eligibility.py` 會讀取） |
