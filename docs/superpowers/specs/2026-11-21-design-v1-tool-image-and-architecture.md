# design v1 解題工具映像與架構詳細 design

**狀態（2026-12-12）：已建置並通過無模型驗證（含 §2.1 Web 離線核心層、§5 緊湊環境短表進 `job.run` 說明、§7.2 方案 B run 前預取）；方案 B 與新映像已在 `EspressoCoffee` r4 真實 run 證實外部運行時供給鏈路成立（預取 317 MB JDK 含 `Range` `206` 續傳、40/63 job 引用 `/opt/ctf-deps` 且 0 次 `failed_to_start`），該題仍因模型推理未解出。映像改為 x86_64 建置後，已在 Linux x86_64 宿主通過 40 項容器檢查（§6 末列）。多題跨批解出率收益及產品部署／job 網路（G §5.4–5.5）仍尚未驗證。**

本文是 [design v1](2026-10-22-ctf-agent-design-v1.md) 第 2 節 F（Docker 可交付佈局）與 G（首版工具集）的子文件，承接第 3 節待決項「工具套件、版本與 ARM64 可用性」，工具供給的細節以本文為準。job 的契約（工作目錄、環境變數白名單、程序組、輸出上限、不臨時安裝）沿用 [G 詳細 design §5.3](2026-10-23-design-v1-g-solver-minimal.md#53-執行環境)，隔離方向與部署責任沿用 §5.4，網路以 §5.5 為準。調研原文與來源等級見[執行環境調研](../analysis/2026-11-21-job-tool-environment-survey.md)，驗證數字見 [gate 摘要](../../gates/tool-image-20261121/summary.json)。

## 1. 要解決的問題

**受管 job 原本用的是開發機上的工具，執行環境既不固定也不可交付。** job 在 launcher 所在環境直接啟動，沿用 launcher 的 `PATH`，G §5.3 要求的「`PATH` 採鏡像固定值」不成立。基線中 RustAction 的 4 次未解 run 都以工具缺口結束，其中可確認開發機沒有 Rust 工具鏈，但 4 次停止原因各不相同，不能據此推算換環境能多解幾題（[B §7](2026-10-26-design-v1-b-method-generalization-and-efficiency.md#7-方向与优先序)）。

本文回答四件事：映像裝什麼、ARM64 宿主上怎樣處理 x86 程式、job 在哪裡跑、角色怎樣事先知道環境裡有什麼。範圍決定（2026-11-21 用戶）：Pwn、Reverse、Mobile 的工具也預裝，但不為它們建角色、Skill 或方法內容，只觀察模型能否自行選用；design v1 §1.1 已同步。

## 2. 映像構成

**以 Ubuntu 24.04 LTS ARM64 為底，按能力分層建置成單一工具映像（[Dockerfile](../../../docker/tool-image/Dockerfile)）。** design v1 §1.6 只指定 Ubuntu ARM64，24.04 是本文的選擇。不用 Kali 作底座：空的 Kali 底座同樣不帶工具，未固定來源時滾動更新容易讓重建結果漂移；有工具只在 Kali 套件庫方便取得時再個別引入。工具映像與產品映像合併還是分開，隨 G §5.4 的部署決定。

| 層 | 已實測的能力 | 未壓縮大小 |
| --- | --- | ---: |
| 通用執行 | Python、Node、shell 與文字工具、歸檔與編碼、curl、socat | 304 MB |
| 編譯工具鏈 | C／C++、Go 1.22；Rust 1.100 與 Cargo 離線建置（官方穩定版，第三方 crate 見第 7 節） | 510 MB＋528 MB |
| Web 與 Crypto | HTML 解析、大數與模運算（gmpy2、PARI/GP）、符號計算、約束求解（z3）、`Crypto` 命名空間 | 172 MB＋17 MB |
| Web 離線核心與反編譯 | OpenJDK 8／17（預設 21）、Maven 3.8.7、PHP 8.3.6 CLI 與離線擴展、npm 9.2.0、git／sqlite3／ripgrep；`cfr` 0.152 與 `jadx` 1.5.7（SHA-256 鎖定）；Python Web 格式庫 | 667 MB＋83 MB＋8.61 MB |
| Misc／取證 | 格式辨識、解包、中繼資料、影像處理、檔案系統取證 | 59 MB |
| Pwn／Reverse | 跨架構反組譯（binutils、radare2）、保護屬性檢查、gdb-multiarch、QEMU user-mode 與 x86 sysroot、交叉編譯器與標頭檔、pwntools | 494 MB＋235 MB＋46 MB |
| Mobile | APK 解包與 smali（apktool）、JDK | 396 MB |

最新建置的映像在磁碟上約 4.89 GB，內容大小約 1.26 GB（原未加 Web 層版約 3.82 GB／0.9 GB）；最大的是編譯工具鏈、Web 核心 JDK／Maven／npm 層與 Mobile 層。**需自建、尚未納入：** Ghidra、dex2jar、smali 獨立工具、SageMath，都沒有 Ubuntu arm64 套件，出現實際缺口時再補（`jadx` 1.5.7 已改用官方純 JVM 發行包納入）。

**版本固定。** ARM64 的 Ubuntu ports 套件庫不套用 apt snapshot，所以版本靠鎖底座 digest，加上建置時寫出的已安裝套件清單（`/opt/ctf-tools/packages.txt`、`python-packages.txt`）；重建時新的套件更新仍可能進來，這是目前的重現性限制。每次 run 以映像 id（不是可移動的標籤）啟動容器，並記入 evidence。

**兩個建置時才發現的細節：** Ubuntu 的 `python3-pycryptodome` 只提供 `Cryptodome` 命名空間，常見寫法 `from Crypto ...` 要另從 PyPI 裝 pycryptodome；pwntools 會在 `PATH` 較前的位置裝一個同名的 `checksec`，Ubuntu 版要用完整路徑 `/usr/bin/checksec`，工具清單兩者都列。

**單一映像維持。** 冷建容器約 0.1–0.16 秒（映像已在本機），與映像大小無關，代價集中在首次下載，沒有拆分的理由。

### 2.1 Web 離線核心層與可維護環境表

**現狀：已建置並通過無模型驗證（2026-11-27）；`EspressoCoffee` r4 實測已觀察到 `javac`／`javap`／`cfr` 與掛載執行環境使用且 0 次 `failed_to_start`，多題解出收益仍待後續觀察。** 產品首版主軸為 Web／Misc／Crypto（[核心設計 §1.1](2026-10-22-ctf-agent-design-v1.md#11-產品目標與首版範圍)）；先前為單題需求在基礎映像納入 Rust（528 MB）及 Pwn／Reverse／Mobile，卻讓 Web 層僅餘 3 個 Python 套件與附帶的單一 OpenJDK 21，結構失衡。既有的 Rust／Pwn／Reverse／Mobile 層保留不拆（冷建容器仍 0.11–0.14 秒），往後停止「撞到單題就往基礎 `Dockerfile` 硬塞專屬重型工具鏈」，改依四項準則維護基礎映像：**跨多題高頻、離線可用、體積與維護可控、不帶利用鏈與通用字典**（第四項原引 2026-11-18 內容邊界；該邊界已於 2026-11-28 撤銷，準則改以離線隔離與體積可控為由維持，暫不變動）。

**與 §7.2 方案 B 及禁令的邊界：** 單題鎖定版本的第三方依賴與小眾專屬執行環境（如 Espresso JDK 24.1.1）走 §7.2 方案 B；瀏覽器／DOM 維持獨立延後（[核心設計 §2 G](2026-10-22-ctf-agent-design-v1.md#g-首版工具集領域入口與執行邊界)）；開源 CTF 容器常見的聯網掃描／爆破器（`nmap`、`gobuster`、`ffuf`、`nikto`、`sqlmap` 整包）與現成利用鏈工具（如 `ysoserial`）因 `--network none` 隔離與體積可控準則暫不納入（原引 2026-11-18 內容邊界已撤銷；是否重新評估另待用戶）（見[執行環境調研](../analysis/2026-11-21-job-tool-environment-survey.md)與[工具接入分析](../analysis/2026-10-29-ctf-tooling-analysis.md)）。後續依[逐題題解分析](../analysis/2026-11-26-ctf-challenge-analyses.md)確認屬於跨題高頻環境缺口時，再回頭追加至下表：

| 能力類別 | 納入目標與理由 | 實測已納入版本（Ubuntu 24.04 ARM64） | 保留至 §7.2 方案 B 或後續按需項目 |
| --- | --- | --- | --- |
| JVM / Java Web | 反序列化、SSTI、JSP/Spring 等高頻題型對 JDK 版本與反編譯敏感 | OpenJDK 8、17 與預設 21.0.13.1（`java_homes` 全入清單）、Apache Maven 3.8.7、純 JVM `cfr` 0.152 與 `jadx` 1.5.7 | 單題 `pom.xml` 依賴與小眾專屬 JDK（如 Espresso JDK 24.1.1） |
| PHP Web | `unserialize`、Phar 構造、弱型別與亂數復現須本機 CLI 驗證 | `php-cli` 8.3.6 及 `mbstring`、`xml`、`pdo_sqlite`、`zip` 擴展 | Composer 單題依賴（出現真實缺口後） |
| Node.js / JS Web | Express／Next.js 原型鏈污染、混淆／bundle 本地檢視與復現 | `node` v18.19.1、`npm` 9.2.0 | `node_modules` 單題依賴（出現真實缺口後） |
| Python Web 格式與編解碼 | JWT、Session、YAML／MessagePack／Protobuf／X.509 本機驗證 | `requests`、`bs4`、`lxml`、`pyjwt`、`itsdangerous`、`pyyaml`、`msgpack`、`protobuf`、`cryptography` | 特定框架與特殊套件版本 |
| Web 原始碼與資料格式 CLI | 還原 `.git`、讀 SQLite `.db`、檢視憑證與大源碼 tree 搜尋 | `git`、`sqlite3`、`ripgrep`（`rg`）、`openssl` | `protoc`、WASM／`pyc` 反編譯（遇缺口再補） |

**建置實測結果（2026-11-27）：** 上表所有 apt 套件、SHA-256 驗證的純 JVM `cfr`/`jadx` 與 Python Web 套件皆於最新映像一次建置通過，新增 3 層未壓縮共約 759 MB（667 MB + 83 MB + 8.61 MB），`/opt/ctf-tools/inventory.json` 回報 49 項已安裝、0 項缺失；JDK 8/17/21 編譯位元組碼版本（major 52/61/65）、`cfr`/`jadx` 離線反編譯、PHP 擴展、Maven 與 Python Web 匯入皆已通過無模型功能驗證。

## 3. x86 程式的處理

**2026-12-12 補記：** 映像其後改為 x86_64 建置（`b340a51`），在 Linux x86_64 宿主上 amd64 程式與工具原生執行；同一組 x86 執行與除錯檢查同樣通過，實跑結果見 §6 末列。以下為 arm64 時期的設計與量測。

**工具一律用 ARM64 原生版本；需要執行的 x86 Linux 程式交給映像內的 QEMU user-mode。** 不依賴 Rosetta、宿主特權或 Docker socket。已驗證：自寫加法程式的 amd64 靜態、amd64 動態、i386 動態三版都輸出正確並載入 sysroot 內的 glibc 2.39；QEMU 的 gdb 介面接 gdb-multiarch，amd64 與 i386 都能命中具名函式、讀到參數值並讓程式正常結束。

**Linux ARM64 宿主。** 除了 Docker Desktop，同一組 x86 檢查（三版執行、amd64 與 i386 的 gdb 斷點讀值）與程序組取消，也在獨立的 Linux arm64 Docker Engine 29.10（`docker:dind`，不經 Docker Desktop 的整合）上以相同容器設定通過。QEMU 由 job 明確啟動，不依賴 binfmt 或 Rosetta。兩者共用 Docker Desktop 的 6.12 核心，實體伺服器的核心版本與引擎設定差異到部署時再核對。

| 工作 | 做法 | 不支援時 |
| --- | --- | --- |
| 靜態分析 x86 ELF／Windows PE | 原生跨架構工具 | — |
| 執行 x86-64／i386 Linux 程式 | `qemu-x86_64`／`qemu-i386 -L /usr/<triplet>` 指向映像內 sysroot | 需要其他 glibc 版本時回報缺能力，不臨時下載 |
| 動態除錯 x86 程式 | `qemu-* -g <port>` 接 gdb-multiarch | 需要原生 `ptrace`、精確核心或時序行為時，記為環境邊界 |
| Windows 程式動態執行 | 不支援 | 記為環境邊界 |
| Android 動態執行 | 不在容器內（官方說明模擬器在 Docker 等虛擬機內不支援加速） | 記為環境邊界；arm64 模擬器若需要，另案在宿主評估 |

**模擬代價比調研時擔心的小。** 同一個 3 億次迴圈的 C 程式，QEMU 執行 amd64 版是原生 ARM64 的 1.9–2.7 倍（兩次測量）。本地題目的 amd64 映像在這台 Docker Desktop 上由 Rosetta 執行（容器內可見 Rosetta 解譯器），自寫 HTTP 服務的請求中位數約 4 毫秒，原生約 1 毫秒，就緒時間都約 0.15 秒。這些都遠小於 job 的 60 秒預設期限，不需要因模擬調整期限。另備 amd64 工具映像只在出現「多個 x86 工具必須一起運作、或工具只有 x86 版」的實際缺口時再議。

## 4. job 執行位置

**launcher 留在宿主，每個解題會話一個工具容器，job 經 `docker exec` 在容器內執行。** launcher 以 `--tool-image <image>` 啟用；不給這個參數時，launcher、控制服務與 plugin 的行為和以前相同，既有 run 與配對對照不受影響。實作在 [job-tools.ts](../../../apps/launcher/src/job-tools.ts) 的 `ToolContainers` 與 `JobManager` 容器模式。

- **容器設定：** `--init`、`--network none`、`--cap-drop ALL`、`no-new-privileges`、以 launcher 的 uid 執行；工作區、材料與已發布目錄以相同絕對路徑掛載，後兩者唯讀。
- **生命週期：** 會話的第一筆 job 時建立，同一 run 內重用；會話中途停止不回收（之後可能續派），run 收尾時全部回收。刪除成功或 Docker 回報容器不存在才算回收；仍存在或無法查詢的容器保留記錄，run 記 `tool_container_cleanup_error` 並標為失敗，附仍存在與未知的數量。
- **程序組：** 容器內一段固定開場程式以 `setsid` 開新程序組並記下組號，取消、逾時與存活檢查都在容器內對這個組號執行，同容器其他 job 不受影響。**容器必須有會回收孤兒程序的 init**：沒有 `--init` 時，被終止的子程序會留成殭屍、仍掛在原程序組裡。
- **找不到程式：** 開場程式先確認 argv[0] 存在，不存在時宿主報 `failed_to_start`（與 G §5.3 一致）；程式自己以 127 結束時照實回報。
- **代價：** 每筆 job 多約 0.2 秒的 `docker exec` 往返（宿主直接執行約 3 毫秒）。

**網路目前關閉。** G §5.5 的 job 網路 scope 尚未定案，工具映像模式下 job 一律不能連網；受管 `http.request` 不經容器，照常可用。需要以腳本直連題目服務的題目，在網路契約定案前應以宿主模式執行。`ToolContainers` 的網路設定已留成參數，由 G §5.5 決定後接上。

另一個做法是 launcher 與 job 同在一個容器：所有會話共用檔案與程序視圖，不滿足會話隔離，不採用。產品部署由哪個可信元件建立與回收工具容器，仍是 G §5.4 的待決問題；開發部署由宿主端 launcher 負責，不把這個權限帶進產品容器。

## 5. 角色可見的工具清單

**已實作並通過無模型驗證：建映像時由 `inventory.py` 機械產生 `/opt/ctf-tools/inventory.json` 並附帶緊湊環境摘要表，run 啟動時由 host 與動態掛載摘要一同注入 `job.run` 說明。** 每項列能力、入口命令、版本行、架構與狀態；探測要求 Python 匯入成功、其他工具不得回報「找不到」。現行最新映像為 49 項已安裝、4 項待自建（0 項缺失），另附 `java_homes`（8/17/21）、`usage`（JDK 切換、反編譯、`mvn -o` 慣例）、`rust_crates` 與 x86 sysroot／除錯用法。launcher 啟動時把映像 id、清單 SHA-256 與清單內容寫入 `evidence/tool-image.json`，並透過 [launch.ts](../../../apps/launcher/src/launch.ts) `formatToolSummary`（讀取 `inventory.summary` 並僅呈現容器側掛載目標 `/opt/ctf-crates`、`/opt/ctf-deps/*`，不洩漏宿主路徑；舊映像格式亦具降級統計摘要）經插件 `toolSummary` 直接附加至 `ctf_job_run` 工具說明，同時維持未啟用工具映像時不變。

- **為何改採直接呈現：** 先前僅在 `job.run` 說明指向 `/opt/ctf-tools/inventory.json` 路徑時，第 6 節記錄的 4 個真實 run 中有 3 個從未讀取清單，`manual-spotcheck-20261126/ms26-ac5a1bc0-01` 亦直接呼叫 `jadx` 而報 `failed_to_start`。改以機械生成 5 行緊湊短表直接隨 `job.run` 說明送達後，角色無須額外呼叫讀取或記憶按需 Skill（避免 [Skill 發現與使用 §10](2026-10-24-design-v1-skill-discovery-and-use.md#10-常駐原則與跨-session-的方法承接) 漏讀或與 `Dockerfile` 漂移）。
- **無模型驗證與單題實測：** 腳本化 G 團隊整合檢查與契約測試均已驗證 `ctf_job_run` 說明同時含 `/opt/ctf-tools/inventory.json`、`inventory.summary` 與掛載路徑摘要且內容與 `evidence/tool-image.json` 一致；`EspressoCoffee` r4 真實 run 已正面觀察到模型直接發現並使用 `/opt/ctf-deps`（40/63 次 job）與 `javac`／`javap`／`cfr`，且全程 0 次 `failed_to_start`（見[逐題題解分析](../analysis/2026-11-26-ctf-challenge-analyses.md)）。跨題目類型與長期減少錯估的效果仍待累積批次觀察。
- **可選非 x86 `qemu-user`（[V26.5](2026-12-24-design-v26-5-tool-inventory-qemu-probes.md)）：** 盤點另列 `qemu_user_emulators`，分開三層：`available` 只代表該入口的 `--version` 嚴格探測成功；`bundled_sysroot: null` 表示未預裝對應 sysroot（只有 x86_64／i386 預裝）；`runtime_verified: false` 表示未驗證實際執行或除錯。有可用項且整段摘要仍少於 1500 個 UTF-16 code unit 時，短表才附加第六行，否則仍為 5 行。這些項目不計入 `tools` 的缺失統計；舊映像未重建，不含此欄位。

## 6. 驗證結果

全部只用自寫的無害樣本與既有的合成 fixture，不用題目材料；檢查經 launcher 同一條容器路徑（`ToolContainers`＋`JobManager.run`）在會話容器內執行。[映像檢查腳本](../../../tests/manual/tool-image-check.mts) 37 項全數通過；[依賴與執行環境預取檢查腳本](../../../tests/manual/prefetch-check.mts) 21 項與 [Rust crate 檢查腳本](../../../tests/manual/prefetch-check.mts) 8 項全數通過；確定性測試 59 檔 914 項通過，覆蓋 `--tool-image`／`--dep-cache`／`--dep-proxy`／`--dep-timeout-ms`／`--allow-fake-ip-proxy` 參數、獨立預熱入口 [prefetch-cli.ts](../../../apps/launcher/src/prefetch-cli.ts)、`toolSummary`／`formatToolSummary`、`CTF_DEPS` 僅容器白名單與方案 B 解析／真實串流續傳／安全邊界。

| 問題 | 結果 |
| --- | --- |
| 工具能否離線使用 | 37 項檢查全數通過：Rust、Cargo、C、Go、Python、OpenJDK 8／17／21（major 52／61／65）、`cfr` 0.152 與 `jadx` 1.5.7 離線反編譯、Maven、PHP CLI 四項擴展、npm／git／sqlite3／rg／openssl、Crypto／Web 解析與格式庫、Misc／Reverse／Pwn／apktool 全部通過；49 項已安裝、0 項缺失 |
| x86 能否執行與除錯 | amd64 靜態／動態、i386 動態都正確；兩種架構的 gdb 斷點、讀值、正常結束都成立 |
| 工具容器能否保住 job 契約 | 環境只含白名單（容器側僅在 `/opt/ctf-deps/*` 存在時額外允許 `CTF_DEPS=/opt/ctf-deps`，宿主模式不轉發，外加 shell 自設 `PWD`）、`PATH` 為映像固定值、cwd 正確、非 root；`work/` 可寫、材料與已發布不可改；兩會話檔案與程序互不可見；退出碼、增量輸出、截斷統計正確；取消與逾時只清目標組、容器可重用；找不到程式報 `failed_to_start`；run 收尾後不留容器 |
| 代價 | 最新映像內容大小約 1.26 GB、磁碟約 4.89 GB；冷建容器約 0.11–0.14 秒；每筆 job 中位數約 0.21 秒（宿主約 3 毫秒）；QEMU 慢約 2 倍 |
| 清單與環境短表能否送達角色 | `job.run` 讀到的清單雜湊與 launcher 寫入 evidence 的雜湊一致；工具說明在啟用時同時附帶清單路徑與緊湊環境摘要、未啟用時不變 |
| 方案 B 預取與新映像單題實測（r4） | `EspressoCoffee` 預熱閘門 564 s 完成 317 MB 官方 Espresso JDK 真實下載（含 `Range` `206` 續傳 99.3 MB）並通過無網路容器實測；真實 run 開場 565 ms 命中解包快取並掛載 `/opt/ctf-deps`，40/63 次 `job.run` 直接引用該路徑、0 次 `failed_to_start`，成功編譯測試合法序列化樣本；該題因模型推理限制仍未解出，外部運行時供給缺口已確認關閉（見[逐題題解分析](../analysis/2026-11-26-ctf-challenge-analyses.md)） |
| 整題 run | 以腳本化 provider（0 次真實模型呼叫）跑 G 團隊接線 fixture（`tests/manual/g-team-integration.ts`，已移除，原檔見 commit `6a6c214`） 接新映像 `sha256:7f412f9f9a7b...`（13 個階段全部完成、`gWiring: passed`）：工具映像模式為 3 個用到 job 的會話各建容器、以映像 id 啟動、run 結束後殘留容器為 0；模型收到的所有 `ctf_job_run` 說明均含 `inventoryPath` 與 `inventory.summary`。fixture 不走 `verification.report` 與完成判定 |
| Linux arm64 Docker Engine | 見第 3 節 |
| 真實模型是否先讀清單、工具缺口停止是否改變（Q5） | 新映像（Rust 1.100、預取題目 lockfile 的 crate）同題 2 個 run，對照舊映像（Rust 1.75、無預取）與宿主基線各 2 個 run。預取兩次都完成並掛載，量測見第 7 節。清單：1 個 run 由 recon 在第 1 次 job 讀了 `/opt/ctf-tools/inventory.json`；另 1 個 run 已記錄的 job 參數、控制層記錄與 Solver 推理都沒有清單路徑。建置：1 個 run 有 6 個 job 呼叫 `cargo build`，對象是 7 個模型自寫、沒有直接依賴的專案；這 6 個 job 的外層退出碼都是 0，其中 2 個的輸出含編譯錯誤，命令把輸出接進管道，外層 shell 的退出碼不代表 cargo 的結果。7 個 `target/` 中 4 個有 ELF，3 個沒有。沒有辨識到在題目自帶專案目錄執行的 cargo，該處也沒有 `target/`；另 1 個 run 沒有執行 cargo。停止歸因：新映像 environment 1、tool 1，最後的缺口描述都沒提到 Rust、crate、編譯或網路；舊映像 skill 1、tool 1；宿主基線 tool 2。新映像 2 個 run 都沒有提交。只作觀察，不改角色提示；token 與時間見 [gate](../../gates/tool-image-rust-run-20261121/summary.json) |
| Linux x86_64 宿主（2026-12-12 補記） | 映像改為 x86_64 建置後，同一腳本 40 項全數通過（只跑 1 次）：inventory 為 x86_64、49 項已安裝／4 項待自建；amd64 靜態／動態與 i386 動態執行正確，amd64 與 i386 的 gdb 斷點、讀值、正常結束都成立；amd64 服務原生執行，未經模擬。代價高於 arm64 環境：冷建容器約 0.63–0.69 秒、每筆 job 中位數約 0.72 秒（宿主約 3 毫秒），QEMU 執行 amd64 版迴圈為原生的 1.8 倍。arm64 服務檢查因宿主架構略過 |

**尚未定論：** 清單：舊映像 2 個 run 的指引已送達、也被注意到，卻沒有 job 讀；新映像有 1 個 run 由 recon 讀了 1 次，之後有沒有作用未定。crate：掛載能否供應題目專案的依賴，已有合成樣本有／無掛載的對照（第 7 節）；真實模型會不會去建置題目專案，這 2 個 run 沒有出現，照樣多跑也未必遇到，要先定出能分辨這一點的量測。停止歸因是否改變同樣樣本不足，不據此加角色提示（B §7 已停止提示位置補丁）。

## 7. Run 前依賴與外部執行環境預取

### 7.1 Rust 工具鏈與第三方 crate

**現狀：已落地（開發部署）。兩層缺口如下：** Ubuntu 24.04 自帶的 Rust 1.75 讀不了 lockfile version 4（Cargo 1.78 起支援，新專案的預設格式），題目附帶的 Rust 專案在解析階段就失敗；即使版本夠新，job 沒有網路，crates.io 依賴也下載不到。兩點都以自寫空專案在映像內重現過（[gate](../../gates/tool-image-run-20261121/summary.json)）。

**工具鏈改用官方穩定版，固定版本。** 建置時下載官方 aarch64 獨立安裝包，以官方 channel manifest 的 SHA-256 核對，只裝 rustc、cargo 與本機標準庫，取代 Ubuntu 的 rustc／cargo 套件。版本與雜湊寫在 Dockerfile 參數，升級時一起改。不用 rustup：少一個會自行更新的管理程式，固定方式與映像其他部分一致。

**第三方 crate 由 launcher 在 run 開始前，依題目自帶的 lockfile 預取。** job 仍然沒有網路、run 內不安裝；版本由題目的 lockfile 決定並逐一核對雜湊；預取只下載資料、不執行建置腳本，`build.rs` 只在 job 的隔離容器內離線執行。

1. **尋找：** 只在啟用工具映像、且題目材料含 `Cargo.lock`（直接放置，或在 zip／tar 歸檔內）時進行。讀歸檔在工具映像的無網路容器內完成，只取名為 `Cargo.lock` 的項目，單檔與總量都有上限。
2. **選取：** 只取來源為 crates.io 且帶 checksum 的套件；路徑依賴與 git 依賴不取，只計數。多份 lockfile 合併去重。
3. **下載與核對：** 宿主從 crates.io 的靜態下載點取 `.crate`，SHA-256 必須等於 lockfile 的 checksum；任何一項不符或下載失敗，整次預取標為失敗、不掛載部分結果。已核對的檔案以 checksum 為鍵存在 run 目錄以外的共用快取，重跑同題不重下。
4. **組成來源目錄：** 在無網路容器內把每個 `.crate` 解成「名稱-版本」目錄，附上只記套件 checksum 的 `.cargo-checksum.json`（Cargo vendor 目錄格式）。
5. **交給 job：** 來源目錄唯讀掛在 `/opt/ctf-crates`，另唯讀掛一份 Cargo 設定在 `/.cargo/config.toml`，把 crates.io 換成該目錄並設離線。Cargo 會沿目錄往上找到根目錄的設定，一般的 Cargo 呼叫在任何工作目錄都讀得到；專案自己的 `.cargo/config.toml`、環境變數或命令列設定仍可覆寫個別值。沒有預取時兩者都不掛，行為不變。
6. **記錄：** `evidence/crate-prefetch.json` 記 lockfile 在材料內的位置、套件數、下載與快取命中數、位元組、略過的路徑與 git 依賴數、耗時與結果。

**時間與失敗。** 預取在 run 計時開始前完成，不計入 deadline 與 token；失敗不阻擋 run，只記錄並不掛載。

**範圍邊界。** 可用的第三方 crate 只有本次預取成功並掛載的套件與版本。來源目錄對 job 內所有專案可見，模型自寫的程式也只能用到這些版本，其他 crate 不可得；預取失敗或跳過時只有標準庫。工具清單照此寫明：第三方 crate 只有 `/opt/ctf-crates` 裡的那些，目錄只在預取核對成功時存在，不存在時只有標準庫。git 依賴不處理。宿主模式不變。已否決：映像預置常用 crate（難以對上題目 lockfile 的確切版本，映像變大）；job 經代理連套件來源（等於 run 內安裝，要先定 G §5.5 的網路契約）。

**驗證結果（無模型、不用題目專案，[檢查腳本](../../../tests/manual/prefetch-check.mts)，8 項通過）：** 自建樣本專案依賴 serde_json，lockfile v4 共 11 個 crates.io 套件，含 proc-macro 與 `build.rs`。直接放置時預取全數下載並核對（約 0.96 MB、4 秒）；同一專案放在 zip 內也找得到，全部命中快取（0.5 秒）；竄改一個 checksum 時預取失敗、不掛載；沒有 lockfile 時跳過。掛載後，無網路容器內一般的 `cargo build`（不帶 `--offline`）建置並執行成功，不掛載則失敗。原有 28 項映像檢查與 G 團隊 fixture 在新映像上仍通過（清單的 crate 說明改字後重建映像，28 項與上述 8 項再跑一次都通過），fixture 的 run 寫出「跳過」的預取記錄。契約測試另覆蓋 lockfile 解析、選取與去重、checksum 衝突、設定內容與參數。整題 run 也走過掛載路徑：G 團隊 fixture 的 crate 變體把同一樣本專案以 zip 放進材料，launcher 在計時前從歸檔找到 lockfile、11 個套件全部命中快取並掛載，Engineer 在無網路容器內建置並執行成功，run 照常走完。**真實題目的量測（2 個 run，只作觀察）：** RustAction 的 `Cargo.lock`（v4，在附件 zip 內）選出 194 個 crates.io 套件、23.3 MB；冷快取時預取全程 78.5 秒（逐一下載），第二次全部命中快取 4.4 秒；兩次都寫出 2 個掛載點。這 2 個 run 只建置了模型自寫、沒有直接依賴的專案，沒有用到掛載的 crate；真實 run 裡題目專案能否靠預取建置，仍未觀察到。

### 7.2 通用依賴與白名單官方執行環境預取

**現狀：方案 B 已實作並通過無模型驗證（[dep-prefetch.ts](../../../apps/launcher/src/dep-prefetch.ts)），並於 `EspressoCoffee` r4 實測通過外部運行時供給鏈路（見[逐題題解分析](../analysis/2026-11-26-ctf-challenge-analyses.md)）；Maven／多題解題收益仍待後續觀察。** [逐題題解分析](../analysis/2026-11-26-ctf-challenge-analyses.md) 確認 `EspressoCoffee` 基線失敗並非模型知識缺口，而是缺少題面所指的 Espresso JDK 24.1.1（`org.graalvm.continuations.*`）導致無法編譯並序列化合法物件。把小眾專屬執行環境直接預裝進基礎 `Dockerfile` 會使映像持續膨脹且難以預判下一題；開放 job 連網安裝則違反 `--network none` 與「run 中不安裝依賴」。[執行環境調研](../analysis/2026-11-21-job-tool-environment-survey.md) 所列開源專案（EnIGMA、Cybench、D-CIPHER、PentestGPT、HackSynth、InterCode-CTF、CAI）多採建置期改映像或容器內直連安裝，與本專案隔離邊界不相容，不能照搬。

**選定方案 B：在 run 計時開始前，由可信宿主執行兩層預取並唯讀掛載進無網路容器。** 失敗不阻擋 run，只寫入證據並略過掛載，不計入模型 deadline 與 token 預算。

1. **按缺口擴展的生態清單／鎖定檔預取：** 沿用 §7.1 模式，實作已覆蓋 Java／Maven（`pom.xml`，直接與 zip／tar 歸檔內皆可掃描，並支援多模組本地 `<parent>`、屬性與 BOM）；PyPI／npm 待真實缺口出現再補，不同時鋪開。因 `pom.xml` 本身不帶 SHA-256 且須傳遞依賴解析，預取端僅向 `repo1.maven.org` 解析並下載檔案，逐一核對 `.sha256`（缺省時回退 `.sha1`），快取於 `--dep-cache`（預設 `~/.ctf-agent/dep-cache`）並整理為離線本地倉庫，唯讀掛載至 `/opt/ctf-deps/maven`，同時把離線全域設定掛載至 `/etc/maven/settings.xml`（映像內 `/usr/share/maven/conf` 實測符號連結至該目錄，Maven 3.8.7 實測可讀該離線 `<localRepository>`）。
2. **題面／材料白名單官方執行環境 URL 預取：** 宿主在材料固定後掃描 `statement.md` 與材料文字檔中的下載 URL，**僅提取**命中可信官方網域白名單的連結（預設 `gds.oracle.com`，可配置白名單；一律排除題目目標主機、搜尋引擎、writeup 站與一般第三方網域），並依工具容器作業系統與架構（如 `linux`/`arm64` 匹配 `aarch64`/`arm64`）過濾對應歸檔下載。

**強制安全與隔離邊界（已實作並驗證）：**
- `safeOfficialFetch` 僅允許 `https://`、拒絕內嵌帳密與非 443 埠；題面 URL 與初始第 0 跳嚴格限於白名單主機，手動重定向（上限 5 跳）支援分層對象儲存規則（`gds.oracle.com` 重定向至 `objectstorage.<region>.oraclecloud.com`，不得再跳往任意第三方主機）。DNS 解析後預設拒絕 loopback、私網、link-local、metadata、CGNAT（含 `198.18.0.0/15`）、未指定與 IPv4-mapped IPv6 位址並固定連線 IP，防止題面誘導 SSRF；僅在顯式傳入開發期參數 `--allow-fake-ip-proxy` 時對 IPv4 放行本機 TUN fake-IP 網段 `198.18.0.0/15`，另支援 `--dep-proxy`（透過 HTTP `CONNECT` 隧道＋端到端目標 TLS `servername` 核驗，拒絕原始 IP 主機字面量），兩者預設皆關並記入 `evidence/dep-prefetch.json`。
- 單 POM 數（16）、單 POM 大小（1 MiB）、Maven 構件數（200）／深度（8）／單檔（64 MiB）／總量（512 MiB）、執行環境 URL 數（4）／單檔（1 GiB）／總量（1.5 GiB）、解包檔數（50,000）／解包位元組（2 GiB，以 `2 * 1024 ** 3` 避開 JS 32 位元位移溢位）與無活動閒置逾時（60 秒，**於暫停串流消費側重設**——回應到達時即呼叫 `res.pause()`，嚴禁預掛 `data` 監聽器導致進入 flowing 模式丟失首尾位元組）皆設硬上限。白名單執行環境改為串流落盤 `.part`＋HTTP `Range`（`206`）斷點續傳（連續零進度失敗上限 4 次、單檔總嘗試上限 20 次，支援 `429/502/503/504` 指數退避與 `Retry-After`，預設總時限 60 分鐘、可由 `--dep-timeout-ms` 覆寫），並以串流 `sha256File` 及檔頭 magic 核對防止損壞檔進入快取。
- 下載歸檔僅在 `--network none`、非 root、零 capability 的短命工具容器內以兩階段解包（不執行任何安裝或建置腳本；`.tar.gz`／`.tar.xz` 採單趟串流 `r|gz`／`r|xz` 讀取）：第一階段先解目錄與常規檔、檢查絕對／越界符號連結、硬連結與特殊節點；第二階段建立符號連結並在單層頂目錄剝除前後複核 `realpath`，僅允許嚴格留在解包根目錄內的相對符號連結。同 URL 下載採獨占 `.lock` 鎖定；通過完整解包驗證後快取唯讀樹於 `unpacked/<sha256>`（含 `.ctf-ready` 標記）供後續 run 直接重用掛載，任一步失敗即清除暫存且不寫入 URL 快取索引。
- 產物唯讀掛載至 `/opt/ctf-deps/runtime/<slug>`，透過容器白名單環境變數 `CTF_DEPS=/opt/ctf-deps`（宿主模式不轉發）與 `job.run` 摘要告知角色可用路徑；來源 URL、快取命中與掛載點連同 `crates` 摘要寫入 `evidence/dep-prefetch.json`（並保留原有 `evidence/crate-prefetch.json`）；另提供獨立 0-token 預熱與容器測通入口 [prefetch-cli.ts](../../../apps/launcher/src/prefetch-cli.ts)（`--verify-runtime`）。
- 維持[核心設計 §1.5](2026-10-22-ctf-agent-design-v1.md#15-工具知識資料與隔離) 其餘原則不變：題面連結絕不擴大求解階段的 HTTP／網路 scope，也不升級為產品指令。

**驗證結果：** [單元契約測試](../../../tests/contract/dep-prefetch.test.ts)（8 項）與 [容器檢查腳本](../../../tests/manual/prefetch-check.mts)（21 項）全數通過，涵蓋直接／zip 內 `pom.xml` 預取與二次快取命中、`.sha256`／`.sha1` 核對與竄改拒絕、容器內 `CTF_DEPS` 與 `javac`/`mvn -o` 讀取掛載倉庫／`settings.xml`、`--allow-fake-ip-proxy` 預設封鎖與顯式放行 `198.18.0.0/15`、分層重定向放行與二跳／非授權域拒絕、真實本機 socket 的 `defaultHttpsStreamTransport` 暫停串流不丟位元組與閒置逾時回歸、有進度續傳／指數退避／`503 Retry-After`、archive magic 核對、已解包快取樹 `unpacked/` 重用、單趟串流 tar 解包以及絕對／越界／剝除逃逸符號連結歸檔拒絕與容器完全回收。`EspressoCoffee` r4 真實驗證進一步證實真實網路 `Range` `206` 續傳 317 MB 歸檔、無網路容器執行與真實 run 565 ms 命中快取且被解題模型正常使用；真實 Maven 多模組預取與跨題解出收益仍待後續觀察。

## 8. 不做的事

- 不以整套 Kali 套件代替能力選擇，不承諾「全領域工具齊備」。
- 產品容器內不註冊宿主的跨架構解譯器。
- 不為 Pwn、Reverse、Mobile 建角色、Skill 或方法內容。
- 不在容器內提供 Windows 或 Android 的動態執行環境。
