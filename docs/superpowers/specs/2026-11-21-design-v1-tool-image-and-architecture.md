# design v1 解題工具映像與架構詳細 design

**狀態（2026-11-27）：開發部署已落地（`--tool-image` 與 Rust `Cargo.lock` 預取可用），§2.1 Web 離線核心層補齊表、§5 緊湊環境短表直接呈現與 §7.2 方案 B 預取皆已選定方向，尚未建置／實作與驗證。** 無模型檢查、腳本化整題 run 與獨立 Linux arm64 Docker Engine 均通過既有限定檢查；產品部署與 job 網路仍歸 G §5.4–5.5。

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
| Misc／取證 | 格式辨識、解包、中繼資料、影像處理、檔案系統取證 | 59 MB |
| Pwn／Reverse | 跨架構反組譯（binutils、radare2）、保護屬性檢查、gdb-multiarch、QEMU user-mode 與 x86 sysroot、交叉編譯器與標頭檔、pwntools | 494 MB＋235 MB＋46 MB |
| Mobile | APK 解包與 smali（apktool）、JDK | 396 MB |

整個映像在磁碟上約 3.82 GB，下載內容約 0.9 GB；最大的是編譯工具鏈與 Mobile 的 JDK。**需自建、尚未納入：** Ghidra、jadx、dex2jar、smali 獨立工具、SageMath，都沒有 Ubuntu arm64 套件，出現實際缺口時再補。

**版本固定。** ARM64 的 Ubuntu ports 套件庫不套用 apt snapshot，所以版本靠鎖底座 digest，加上建置時寫出的已安裝套件清單（`/opt/ctf-tools/packages.txt`、`python-packages.txt`）；重建時新的套件更新仍可能進來，這是目前的重現性限制。每次 run 以映像 id（不是可移動的標籤）啟動容器，並記入 evidence。

**兩個建置時才發現的細節：** Ubuntu 的 `python3-pycryptodome` 只提供 `Cryptodome` 命名空間，常見寫法 `from Crypto ...` 要另從 PyPI 裝 pycryptodome；pwntools 會在 `PATH` 較前的位置裝一個同名的 `checksec`，Ubuntu 版要用完整路徑 `/usr/bin/checksec`，工具清單兩者都列。

**單一映像維持。** 冷建容器約 0.1–0.16 秒（映像已在本機），與映像大小無關，代價集中在首次下載，沒有拆分的理由。

### 2.1 Web 離線核心層與可維護環境表

**現狀：已選定方向，尚未建置與驗證。** 產品首版主軸為 Web／Misc／Crypto（[核心設計 §1.1](2026-10-22-ctf-agent-design-v1.md#11-產品目標與首版範圍)）；先前為單題需求在基礎映像納入 Rust（528 MB）及 Pwn／Reverse／Mobile，卻讓 Web 層僅餘 3 個 Python 套件與附帶的單一 OpenJDK 21，結構失衡。既有的 Rust／Pwn／Reverse／Mobile 層保留不拆（冷建容器仍 0.1–0.16 秒），往後停止「撞到單題就往基礎 `Dockerfile` 硬塞專屬重型工具鏈」，改依四項準則維護基礎映像：**跨多題高頻、離線可用、體積與維護可控、不帶利用鏈與通用字典**。

**與 §7.2 方案 B 及禁令的邊界：** 單題鎖定版本的第三方依賴與小眾專屬執行環境（如 Espresso JDK 24.1.1）走 §7.2 方案 B；瀏覽器／DOM 維持獨立延後（[核心設計 §2 G](2026-10-22-ctf-agent-design-v1.md#g-首版工具集領域入口與執行邊界)）；開源 CTF 容器常見的聯網掃描／爆破器（`nmap`、`gobuster`、`ffuf`、`nikto`、`sqlmap` 整包）與現成利用鏈工具（如 `ysoserial`）因 `--network none` 隔離與 2026-11-18 內容邊界不納入（見[執行環境調研](../analysis/2026-11-21-job-tool-environment-survey.md)與[工具接入分析](../analysis/2026-10-29-ctf-tooling-analysis.md)）。後續依[逐題題解分析](../analysis/2026-11-26-ctf-challenge-analyses.md)確認屬於跨題高頻環境缺口時，再回頭追加至下表：

| 能力類別 | 納入目標與理由 | 現行已有 | 候選補齊（優先度） | 歸入 §7.2 方案 B 預取的項目 |
| --- | --- | --- | --- | --- |
| JVM / Java Web | 反序列化、SSTI、JSP/Spring 等高頻題型對 JDK 版本與反編譯敏感 | `openjdk-21-headless`、`apktool`（`jadx` 實測 `failed_to_start`） | **P0**：多版本標準 JDK（OpenJDK 8／17／21 headless，預設維持 JDK 21，各 `JAVA_HOME` 入清單）；純 JVM 反編譯器（`cfr` 與上游純 JVM `jadx`）；`maven`（替離線倉庫打底） | 單題 `pom.xml` 依賴與小眾專屬 JDK（如 Espresso JDK 24.1.1） |
| PHP Web | `unserialize`、Phar 構造、弱型別與亂數復現須本機 CLI 驗證 | 無 | **P0**：`php-cli` 與少量常用離線擴展（如 `mbstring`、`xml`、`sqlite3`、`zip`；不裝 Web Server） | Composer 單題依賴（出現真實缺口後） |
| Node.js / JS Web | Express／Next.js 原型鏈污染、混淆／bundle 本地檢視與復現 | `node` v18.19.1（無 `npm`） | **P1**：補 `npm` 並核對 LTS 版本可用性 | `node_modules` 單題依賴（出現真實缺口後） |
| Python Web 格式與編解碼 | JWT、Session、YAML／MessagePack／Protobuf／X.509 本機驗證 | `requests`、`bs4`、`lxml` 等 | **P1**：`pyjwt`、`itsdangerous`、`pyyaml`、`msgpack`、`protobuf`、`cryptography` | 特定框架與特殊套件版本 |
| Web 原始碼與資料格式 CLI | 還原 `.git`、讀 SQLite `.db`、檢視憑證與大源碼 tree 搜尋 | `file`、`xxd`、`jq`、歸檔工具 | **P0**：`git`、`sqlite3` CLI、`ripgrep`（`rg`），將 `openssl` CLI 納入探測清單；**P2**：`protoc`、WASM／`pyc` 反編譯（遇缺口再補） | — |

**待建置核對：** 上表候選項的 Ubuntu 24.04 ARM64 套件名、發佈版號、下載量與增量磁碟大小目前來自離線規格核對與外部調研摘要，須於建置期實測確認後再寫入第 2 節實測表，不以搜尋摘要代替建置驗收。

## 3. x86 程式的處理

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

**已落地部分：建映像時由 `inventory.py` 機械產生 `/opt/ctf-tools/inventory.json`，隨映像固定。** 每項列能力、入口命令、版本行、架構與狀態；探測要求 Python 匯入成功、其他工具不得回報「找不到」。目前 39 項已安裝、5 項需自建，另附 x86 的執行與除錯用法和 sysroot 位置。launcher 啟動時把映像 id、清單 SHA-256 與清單內容寫入 `evidence/tool-image.json`，事後可核對該次 run 實際有哪些工具。

**既有做法缺口：** 目前只在啟用 `--tool-image` 時於 `job.run` 說明附加 `/opt/ctf-tools/inventory.json` 路徑指引，清單本身不入常駐 context。第 6 節記錄的 4 個真實 run 中有 3 個從未讀取清單，`manual-spotcheck-20261126/ms26-ac5a1bc0-01` 亦未查清單就直接呼叫 `jadx` 而報 `failed_to_start`。

**選定改進（尚未實作與驗證）：採兩層分離，以機械生成的緊湊環境短表為主，不把工具清單手工寫進按需 Skill。**

1. **第一層（單一事實來源＋緊湊短表直接呈現）：** 建映像時由 `inventory.py` 同時輸出完整 `/opt/ctf-tools/inventory.json` 與緊湊環境摘要表（按領域分組、約 6–10 行、~300–500 字元，含已裝核心版本、多版本 `JAVA_HOME` 路徑與明確未裝項）；run 啟動時由 host 動態併入本次 §7 實際掛載點（`/opt/ctf-crates`、`/opt/ctf-deps/*`），直接注入 `job.run` 工具說明或會話首輪 host 環境欄。角色無須額外呼叫工具或記得載入 Skill 即可看見完整且與映像同步的環境邊界，同時避免在 [Skill 發現與使用 §10](2026-10-24-design-v1-skill-discovery-and-use.md#10-常駐原則與跨-session-的方法承接) 低載入率下漏讀或與 `Dockerfile` 漂移。
2. **第二層（極短離線用法指引，選配）：** 不重複套件版本清單，僅保留少數非顯而易見的操作慣例（切換多版本 `JAVA_HOME` 或 `--release`、反編譯大 JAR 指定目標 package 輸出至 `work/`、用 `mvn -o` 讀取掛載倉庫），優先寫入 `inventory` 的短用法欄位（沿用現有 `rust_crates`／`x86` 欄位格式）；只在真實 run 反覆出現誤用且篇幅過長時才另拆按需 Reference。

**無模型驗收要求：** 實作後須在無模型檢查中驗證 §2.1 新增工具離線可執行、多版本 JDK 切換編譯與 `cfr`/`jadx` 反編譯自寫無害樣本通過，並確認緊湊環境短表確實出現在模型收到的 `job.run` 說明／host 環境欄且內容與 `evidence/tool-image.json` 一致。

## 6. 驗證結果

全部只用自寫的無害樣本與既有的合成 fixture，不用題目材料；檢查經 launcher 同一條容器路徑（`ToolContainers`＋`JobManager.run`）在兩個會話容器內執行（[檢查腳本](../../../tests/manual/tool-image-check.mts)），28 項全部通過；確定性測試 845 項通過，其中 3 項覆蓋預設關閉、`--tool-image` 參數與工具說明。

| 問題 | 結果 |
| --- | --- |
| 工具能否離線使用 | Rust、Cargo、C、Go、Python 樣本離線編譯並執行；Crypto、Web 解析、影像中繼資料、歸檔、binwalk、radare2、checksec、pwntools、apktool 的功能檢查通過；清單無缺失項 |
| x86 能否執行與除錯 | amd64 靜態／動態、i386 動態都正確；兩種架構的 gdb 斷點、讀值、正常結束都成立 |
| 工具容器能否保住 job 契約 | 環境只含白名單（外加 shell 自設的 `PWD`）、`PATH` 為映像固定值、cwd 正確、非 root；`work/` 可寫、材料與已發布不可改；兩會話檔案與程序互不可見；退出碼、增量輸出、截斷統計正確；取消與逾時只清目標組、容器可重用；找不到程式報 `failed_to_start`；run 收尾後不留容器 |
| 代價 | 下載內容約 0.9 GB、磁碟 3.82 GB；冷建容器約 0.1–0.16 秒；每筆 job 約 0.2 秒；QEMU 慢 1.9–2.7 倍 |
| 清單能否讓角色讀到 | `job.run` 讀到的清單雜湊與 launcher 寫入 evidence 的雜湊一致；工具說明在啟用時指向清單、未啟用時不變 |
| 整題 run | 以腳本化 provider（0 次真實模型呼叫）跑 [G 團隊接線 fixture](../../../tests/manual/g-team-integration.ts)，工具映像模式與宿主模式對照：兩種模式都走完 13 個階段，job 結果與輸出一致（Solver 先失敗後修正、Engineer 讀材料重算並固定候選包、Verifier 綁定該包版本、在準備好的輸入上重算）；工具映像模式為三個用到 job 的會話各建一個容器、以映像 id 啟動、run 結束時全部回收；evidence 有映像 id 與清單雜湊；模型收到的 20 份 `job.run` 說明都指向清單（宿主模式 0 份）。fixture 不走 `verification.report` 與完成判定 |
| Linux arm64 Docker Engine | 見第 3 節 |
| 真實模型是否先讀清單、工具缺口停止是否改變（Q5） | 新映像（Rust 1.100、預取題目 lockfile 的 crate）同題 2 個 run，對照舊映像（Rust 1.75、無預取）與宿主基線各 2 個 run。預取兩次都完成並掛載，量測見第 7 節。清單：1 個 run 由 recon 在第 1 次 job 讀了 `/opt/ctf-tools/inventory.json`；另 1 個 run 已記錄的 job 參數、控制層記錄與 Solver 推理都沒有清單路徑。建置：1 個 run 有 6 個 job 呼叫 `cargo build`，對象是 7 個模型自寫、沒有直接依賴的專案；這 6 個 job 的外層退出碼都是 0，其中 2 個的輸出含編譯錯誤，命令把輸出接進管道，外層 shell 的退出碼不代表 cargo 的結果。7 個 `target/` 中 4 個有 ELF，3 個沒有。沒有辨識到在題目自帶專案目錄執行的 cargo，該處也沒有 `target/`；另 1 個 run 沒有執行 cargo。停止歸因：新映像 environment 1、tool 1，最後的缺口描述都沒提到 Rust、crate、編譯或網路；舊映像 skill 1、tool 1；宿主基線 tool 2。新映像 2 個 run 都沒有提交。只作觀察，不改角色提示；token 與時間見 [gate](../../gates/tool-image-rust-run-20261121/summary.json) |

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

**驗證結果（無模型、不用題目專案，[檢查腳本](../../../tests/manual/crate-prefetch-check.mts)，8 項通過）：** 自建樣本專案依賴 serde_json，lockfile v4 共 11 個 crates.io 套件，含 proc-macro 與 `build.rs`。直接放置時預取全數下載並核對（約 0.96 MB、4 秒）；同一專案放在 zip 內也找得到，全部命中快取（0.5 秒）；竄改一個 checksum 時預取失敗、不掛載；沒有 lockfile 時跳過。掛載後，無網路容器內一般的 `cargo build`（不帶 `--offline`）建置並執行成功，不掛載則失敗。原有 28 項映像檢查與 G 團隊 fixture 在新映像上仍通過（清單的 crate 說明改字後重建映像，28 項與上述 8 項再跑一次都通過），fixture 的 run 寫出「跳過」的預取記錄。契約測試另覆蓋 lockfile 解析、選取與去重、checksum 衝突、設定內容與參數。整題 run 也走過掛載路徑：G 團隊 fixture 的 crate 變體把同一樣本專案以 zip 放進材料，launcher 在計時前從歸檔找到 lockfile、11 個套件全部命中快取並掛載，Engineer 在無網路容器內建置並執行成功，run 照常走完。**真實題目的量測（2 個 run，只作觀察）：** RustAction 的 `Cargo.lock`（v4，在附件 zip 內）選出 194 個 crates.io 套件、23.3 MB；冷快取時預取全程 78.5 秒（逐一下載），第二次全部命中快取 4.4 秒；兩次都寫出 2 個掛載點。這 2 個 run 只建置了模型自寫、沒有直接依賴的專案，沒有用到掛載的 crate；真實 run 裡題目專案能否靠預取建置，仍未觀察到。

### 7.2 通用依賴與白名單官方執行環境預取

**現狀：已選定方向（方案 B），尚未實作與驗證。** [逐題題解分析](../analysis/2026-11-26-ctf-challenge-analyses.md) 確認 `EspressoCoffee` 並非模型推理或知識缺口，而是缺少題面所指的 Espresso JDK 24.1.1（`org.graalvm.continuations.*`）導致無法編譯並序列化合法物件。把小眾專屬執行環境直接預裝進基礎 `Dockerfile` 會使映像持續膨脹且難以預判下一題；開放 job 連網安裝則違反 `--network none` 與「run 中不安裝依賴」。[執行環境調研](../analysis/2026-11-21-job-tool-environment-survey.md) 所列開源專案（EnIGMA、Cybench、D-CIPHER、PentestGPT、HackSynth、InterCode-CTF、CAI）多採建置期改映像或容器內直連安裝，與本專案隔離邊界不相容，不能照搬。

**選定方案 B：在 run 計時開始前，由可信宿主執行兩層預取並唯讀掛載進無網路容器。** 失敗不阻擋 run，只寫入證據並略過掛載，不計入模型 deadline 與 token 預算。

1. **按缺口擴展的生態清單／鎖定檔預取：** 沿用 §7.1 模式，先針對已證實缺口的 Java／Maven（`pom.xml`）設計；PyPI／npm 等待真實缺口出現再補，不同時鋪開。因 `pom.xml` 本身不帶 SHA-256 且須傳遞依賴解析，預取端僅向官方白名單倉庫（如 `repo1.maven.org`）解析 POM 並下載檔案，核對倉庫校驗檔（`.sha256`／`.sha1`），快取於 run 目錄外並整理為離線本地倉庫，唯讀掛載至 `/opt/ctf-deps/maven` 並附離線設定（如 `settings.xml`）。
2. **題面／材料白名單官方執行環境 URL 預取：** 宿主在材料固定後掃描 `statement.md` 與材料中的下載 URL，**僅提取**命中可信官方網域白名單的連結（初版如 `gds.oracle.com` 與官方套件／發行倉庫；一律排除題目目標主機、搜尋引擎、writeup 站與一般第三方網域），並依工具容器架構（如 `linux-aarch64`）擇一對應下載。

**強制安全與隔離邊界：**
- 僅允許 `https://`；每一跳重定向都須重核白名單網域；DNS 解析後一律拒絕私有、loopback、link-local 與 metadata 位址，防止題面誘導 SSRF。
- 單檔大小、總位元組、提取連結數、解包檔數與下載超時皆設硬上限。
- 下載歸檔僅在 `--network none`、非 root、零 capability 的短命工具容器內解包，拒絕路徑遍歷、絕對路徑、符號連結與特殊裝置檔，且不執行任何安裝或建置腳本。
- 產物唯讀掛載至 `/opt/ctf-deps/runtime/<name>`，透過環境變數 `CTF_DEPS` 與工具說明告知角色可用路徑；來源 URL、白名單判定、雜湊、快取命中與掛載點寫入 `evidence/dep-prefetch.json`（保留並相容既有 `crate-prefetch.json`）。
- 維持[核心設計 §1.5](2026-10-22-ctf-agent-design-v1.md#15-工具知識資料與隔離) 其餘原則不變：題面連結絕不擴大求解階段的 HTTP／網路 scope，也不升級為產品指令。

**待實作與驗收要求：** 實作前須通過無模型確定性檢查，覆蓋白名單網域放行、非白名單／私網 IP／跨網域重定向拒絕、大小與數量超限拒絕、無網路容器安全解包邊界、唯讀掛載驗證與離線 Java／Maven 樣本建置執行；真實題目效果待另行授權的 run 驗證。

## 8. 不做的事

- 不以整套 Kali 套件代替能力選擇，不承諾「全領域工具齊備」。
- 產品容器內不註冊宿主的跨架構解譯器。
- 不為 Pwn、Reverse、Mobile 建角色、Skill 或方法內容。
- 不在容器內提供 Windows 或 Android 的動態執行環境。
