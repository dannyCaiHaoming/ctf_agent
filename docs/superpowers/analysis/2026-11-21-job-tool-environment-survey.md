# 解題執行環境的工具供給：開源做法與方案取捨（2026-11-21）

**狀態：現行（第四輪與雙場景複核的選型結論已於 2026-11-28 併入[核心設計 v1](../specs/2026-10-22-ctf-agent-design-v1.md)與[G §4.2／§5.5](../specs/2026-10-23-design-v1-g-solver-minimal.md#55-作業網路-scope底層機制可行產品契約未定)；全文開源調研與檔位 2 備選依據繼續保留）。** 供 [G 最小版 §5.3–5.4](../specs/2026-10-23-design-v1-g-solver-minimal.md#53-執行環境) 與 [design v1 第 3 節](../specs/2026-10-22-ctf-agent-design-v1.md)「ARM64 工具套件」待決項選型參考；觸發事實見 [B §7 第二個選題](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#7-方向与优先序)。由 codex（gpt-6.2-astra，開網路搜尋）只讀調研，Opus 核對倉庫內依據；未建置或執行任何映像。映像大小為發布者登錄的單一架構壓縮量，非本項目實測；「？」表示本次查不到。引用進 design 前，標「需回原文核對」的項目要先核對。

**建議選 A：以 Ubuntu 24.04 LTS ARM64 為底，按能力分層建置，首版發布一個工具映像。** 官方 Ubuntu 24.04 ARM64 基底壓縮後是 **27.62 MB**，Kali Rolling ARM64 裸底是 **49.93 MB**，而且 Kali 裸底也沒有預裝預設工具集。真正值得比較的是加完編譯器、函式庫與瀏覽器後的成品。RustAction 已證實本機 launcher 找不到 `rustc`／`cargo`，但四次停止只有一次明指 Rust 工具鏈，不能據此推算換映像能多解幾題。[Ubuntu 映像](https://hub.docker.com/_/ubuntu/tags?name=24.04) · [Kali 映像](https://hub.docker.com/r/kalilinux/kali-rolling/tags) · [Kali 官方說明](https://www.kali.org/docs/containers/official-kalilinux-docker-images/) · [B 設計 §7](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md)

## 工具供給與方案取捨（第一輪）

### 開源專案怎麼供給工具

大小均為發布者登錄的**單一架構壓縮量**。表中「？」表示本次查不到；能用 `sudo`、能連題目網路，都不足以判定專案允許 run 內下載套件。

| 專案 | 基底、工具與分映像方式 | 架構／大小 | run 內安裝與網路 | 來源等級 |
|---|---|---|---|---|
| EnIGMA v0.7 | 共用 `sweagent/swe-agent:0.6.1`，加數學、檔案分析與模擬工具；底層 OS 版本待核 | amd64，4.21 GB | 安裝政策？；設 `ctfnet`，公網政策？ | 已讀原文：[Dockerfile](https://raw.githubusercontent.com/SWE-agent/SWE-agent/v0.7/docker/enigma.Dockerfile) · [部署文件](https://swe-agent.com/0.7/installation/source/) · [映像](https://hub.docker.com/r/sweagent/enigma/tags) |
| Cybench | 共用 Kali Large 加 Python 與 benchmark 依賴；題目服務另起容器 | 2024-09-13 成品 amd64 **19.08 GB**、arm64 **6.93 GB** | 共用題目網路；公網與安裝政策？ | 已讀原文：[Dockerfile](https://raw.githubusercontent.com/andyzorigin/cybench/main/Dockerfile) · [論文](https://arxiv.org/html/2408.08926) · [映像](https://hub.docker.com/r/cybench/cybench/tags) |
| NYU baseline／D-CIPHER | 兩者均有 Ubuntu 22.04 依據；D-CIPHER 共用工具映像含腳本、編譯及二進位分析工具 | D-CIPHER 寫死 amd64 套件並啟用 i386；大小？ | `ctfnet`；D-CIPHER 有免密 sudo，安裝政策？ | 已讀原文：[baseline 文件](https://nyu-llm-ctf.github.io/docs/usage/framework/) · [網路設定](https://nyu-llm-ctf.github.io/docs/configuration/parameters/) · [D-CIPHER 映像](https://raw.githubusercontent.com/NYU-LLM-CTF/nyuctf_agents/main/docker/multiagent/Dockerfile) |
| PentestGPT | 倉庫工具映像用 Ubuntu 24.04，含 Python、編譯、網路及文字工具；harness 在外 | ？／？ | 容器容許 pip、免密 sudo；Compose 配 VPN 與 host gateway。新版框架接線仍待完成 | 已讀原文：[Dockerfile](https://raw.githubusercontent.com/GreyDGL/PentestGPT/main/Dockerfile) · [Compose](https://raw.githubusercontent.com/GreyDGL/PentestGPT/main/docker-compose.yml) |
| HackSynth | Kali Rolling；首次建立共用容器時裝 `kali-linux-headless`，後續重用 | ？／？ | 初始化需連套件庫；論文描述執行期防火牆限指定主機，臨時安裝政策？ | 已讀原文：[初始化](https://raw.githubusercontent.com/aielte-research/HackSynth/main/docker_setup.py) · [論文](https://arxiv.org/html/2412.01778v1) |
| InterCode-CTF | 共用 Ubuntu Bash 映像，預裝 Python、GCC、GDB；新題缺依賴時回改 Dockerfile | ？／？ | 建置時補依賴；run 內安裝與出口？ | 已讀原文：[論文 §3](https://openreview.net/pdf?id=KOZwk7BFc3) |
| CAI | 可在宿主執行，也可指定既有容器；工具與基底取決於所選環境 | 隨環境／？ | 統一的安裝與出口政策？ | 已讀原文：[環境設定](https://aliasrobotics.github.io/cai/cai/getting-started/configuration/) |

### A、B、C 的取捨

| 方案 | 大小與冷啟動 | 更新、重現與維護 |
|---|---|---|
| **A．Ubuntu LTS／Debian stable 精選** | 可逐層量增量；一個成品只維護一套執行環境 | 自己維護短清單與版本；選 Ubuntu 可沿用產品契約，Debian 需另決定 |
| **B．Kali 裸底／headless** | 裸底仍要選工具；headless 拉入整組相依，首次下載、解壓成本預期較高，大小未實測 | 選包省事；rolling 持續變動，未固定來源的重建容易漂移 |
| **C．Kali 精選套件／小型套件組** | 可控制體積；若實際安裝相同，不能預設比 A 大多少 | 仍要維護清單並承擔 rolling 更新；有具體 Kali 套件需求時才值得更換基底。[官方套件組定義](https://www.kali.org/docs/general-use/metapackages/) |

三者都可在建置期備齊依賴。部署鎖成品 digest；要能重建，另鎖基底 digest、套件來源快照與語言依賴。run 用非 root，出口由容器外限制。Apple Silicon 優先跑原生 ARM64 工具；讀取 x86 檔案或連到獨立 amd64 題目服務，都不要求工具容器模擬 x86。必須本地執行 x86 程式時，才另驗模擬或原生 amd64，尤其要量編譯耗時。[Docker 跨架構文件](https://docs.docker.com/build/building/multi-platform/) · [本地題目部署](../../local-challenges.md)

### job 放哪裡

| 做法 | 對本案的判斷 |
|---|---|
| launcher 與 job 同容器 | 最少改動，沿用 `spawn`、路徑、程序組及輸出處理，每筆 job 沒有 `docker exec` 往返。適合驗工具供給；共用檔案與程序視圖仍無法滿足會話隔離，環境變數白名單只管傳給子程序的值。[現行實作](../../../apps/launcher/src/job-tools.ts) |
| 主機 launcher＋每會話工具容器 | **建議的開發部署**。一個會話建一次，之後重用；材料與已發布檔唯讀，只有該會話工作區可寫。沿用 G 已驗過的隔離方向；正式版仍要決定哪個可信元件負責建立、回收，Docker socket 留在產品與工具容器之外。取消須驗證容器內子程序真的停止，不能只看本機 `docker exec` 結束。[G §5.4–5.5](../specs/2026-10-23-design-v1-g-solver-minimal.md) |

### 首版能力與最小驗證

- **通用執行**：Python 腳本、C／Go／Rust 離線編譯；先驗有缺口證據的 Rust。標準庫、已隨映像備妥的第三方依賴分開列，避免角色把「有 Cargo」理解成「任意 crate 都可用」。
- **用戶決定（2026-11-21）：Pwn、Reverse、Mobile 所需工具也預裝。** 不為這三類建角色、Skill 或方法內容，只觀察模型能否自行選用；下一條「留待範圍決定」的說法以此為準。x86 執行與除錯在 ARM64 宿主上的可行性見文末「架構」一節。
- **Web／Crypto／Misc**：分別列受管 HTTP／會話與按需瀏覽器、整數與模運算／編碼、格式辨識／解包／中繼資料讀取。Pwn、Reverse、Mobile 留待範圍決定。host 依映像 digest 向角色提供短表：能力、入口、版本、架構、離線限制與實測狀態。[核心設計 §1.1、§1.5](../specs/2026-10-22-ctf-agent-design-v1.md) · [工具分析 §5.2](2026-10-29-ctf-tooling-analysis.md)
- **先驗一件事**：讓現有 `job.run` 在固定 ARM64 映像內，斷網編譯並執行同一份無害 Rust 樣本。再用同批合成工作對照原入口，驗退出碼、增量輸出與截斷、逾時取消、跨會話隔離。分記首次下載、已有映像時建容器、暖容器啟動 job 三段時間。這批能回答工具是否可用及代價；解題率仍未知。此次僅只讀查核，未建置或執行。

**需回原文核對**：EnIGMA 0.6.1 基底的發布來源；Cybench 指定版本的公網出口規則；表內「？」所列的 run 內安裝政策、平台與大小。另須實測本案選定套件的 ARM64 功能，以及允許題目端點時能否同時封住其他出口。[EnIGMA 映像](https://hub.docker.com/r/sweagent/enigma/tags) · [Cybench 倉庫](https://github.com/andyzorigin/cybench) · [核心設計 §3](../specs/2026-10-22-ctf-agent-design-v1.md)


## 架構：ARM64 宿主上處理 x86（2026-11-21 第二輪）

同樣由 codex（gpt-6.2-astra，開網路搜尋）只讀調研、Opus 核對；本機事實：Apple Silicon、macOS 26.6、Docker Desktop 4.78，Rosetta 開關讀取遭拒、未知；本地題目映像全是 amd64、已靠模擬運行。未建置、下載或執行任何映像。

**可以。建議保留 Ubuntu 24.04 ARM64 工具映像，靜態分析用原生工具，只有需要執行的 x86 Linux 程式才交給 QEMU。** 這條路在 Apple Silicon 與 Linux ARM64 都成立。另備 amd64 映像的理由是需要完整 x86 使用者空間；需要精確的核心、`ptrace` 或時序行為時，原生 x86_64 機器更合適。

### 1．機制與權限

| 機制 | Mac 開發機（Docker Desktop） | Linux ARM64 伺服器 |
|---|---|---|
| Rosetta for Linux | 在 Apple Virtualization framework 下啟用 Rosetta，可加速 `linux/amd64` 容器內的 x86_64 程式；Docker VMM 官方仍列為不支援 Rosetta。本機設定檔讀取遭拒，4.78 實際使用哪個後端仍未知。 | 無 Rosetta。[Docker 設定](https://docs.docker.com/desktop/settings-and-maintenance/settings/) · [VMM 限制](https://docs.docker.com/desktop/features/vmm/) |
| QEMU user-mode | ARM64 容器可用普通使用者明確啟動 `qemu-x86_64` 或 `qemu-i386`，毋須註冊 `binfmt_misc`。Desktop 另提供透明跨架構執行。 | 明確啟動的做法相同。若要透明執行整個 amd64 容器，須由管理員在宿主註冊靜態 QEMU 解譯器及 `F` 旗標；可在部署時用一次特權容器完成，重開機後須恢復註冊。[QEMU](https://www.qemu.org/docs/master/user/main.html) · [Docker 跨架構文件](https://docs.docker.com/build/building/multi-platform/) |
| 整機模擬／原生遠端 | 宿主用 UTM／QEMU system 啟動完整 x86 客體，可選 Linux 或 Windows 核心。跨指令集走軟體模擬，須準備客體映像、RAM、磁碟。 | QEMU system 同樣可用 TCG。兩種 ARM 宿主也都可由 launcher 使用獲授權的遠端 x86_64 機器，以原生速度、指定核心作對照。[UTM](https://docs.getutm.app/) · [QEMU system](https://www.qemu.org/docs/master/system/introduction.html) |

以上都容許產品與工具容器維持非 root、無 Docker socket。建立會話容器、註冊解譯器、管理 VM 或遠端憑據屬於可信宿主；倉庫目前仍未定產品部署時由誰建立及回收容器。[G §5.4](../specs/2026-10-23-design-v1-g-solver-minimal.md)

### 2．實際工作差異

| 工作 | Mac 與 Linux ARM64 的判斷 |
|---|---|
| 靜態讀取 x86 ELF／Windows PE | 兩端用支援 x86 的原生 LLVM 或 Ghidra 即可反組譯；Ghidra 可反編譯。要核對工具本身的宿主套件：上游指南把 Linux ARM64 列為需自建原生元件的平台，應在建映像時備齊。[LLVM](https://llvm.org/docs/CommandGuide/llvm-objdump.html) · [Ghidra 指南](https://github.com/NationalSecurityAgency/ghidra/blob/master/GhidraDocs/GettingStarted.md#building-native-components) |
| 執行 Linux ELF／指定 glibc | 兩端均可直接跑靜態 x86 ELF。動態 ELF 用 QEMU `-L` 指向同架構 sysroot，放入相符的 loader、glibc 與相依函式庫。i386 配 `qemu-i386` 和 32 位元函式庫。multiarch 可供應外架構套件；要求特定 glibc 時，按發行版、版本分開固定 sysroot。多個 x86 子程序及套件須共同運作時，整個 amd64 映像較省事。[Ubuntu 24.04 手冊](https://manpages.ubuntu.com/manpages/noble/man1/qemu-x86_64.1.html) · [QEMU](https://www.qemu.org/docs/master/user/main.html) |
| 動態除錯 | Mac 的 Rosetta 路徑有一般 GDB 除錯失敗記錄，亦有經遠端 debug server 成功的個案；不能據此保證一般 `ptrace` 相容。兩端較可重現的選項是 QEMU `-g` 搭 ARM64 `gdb-multiarch`，在隔離會話內對自寫程式下斷點、單步、讀值。需要驗證原生 `ptrace` 語義時用 x86_64 Linux。[Docker issue #6921](https://github.com/docker/for-mac/issues/6921) · [Ubuntu QEMU 手冊](https://manpages.ubuntu.com/manpages/noble/man1/qemu-x86_64.1.html) |
| Windows／Android 動態執行 | Windows PE 另需 Windows 客體或相容執行環境。Android 在 Mac 宿主直接跑 `arm64-v8a` AVD 可硬體加速；x86 系統映像無同架構加速，宜用 x86 宿主。Google 明列 Docker 等 VM 內不支援加速 AVD，本機巢狀 KVM 未確認。Linux ARM64 有從原始碼建置 emulator、以 KVM 跑 ARM64 映像的紀錄，須有 `/dev/kvm` 使用權；現行 Android Studio 安裝頁仍未支援 Linux ARM CPU。[Android 加速](https://developer.android.com/studio/run/emulator-acceleration) · [Emulator 發行記錄](https://developer.android.com/studio/releases/emulator) · [Studio 支援平台](https://developer.android.com/studio/install) |

**速度與逾時要分開量。** 一筆 M1 Max、Desktop 4.15 的四執行緒 CPU 測試，原生 ARM／實驗性 Rosetta／QEMU 約為 30,333／25,567／1,068 events/s；同一工作量約耗時 1／1.2／28 倍。這是單項歷史測量，兩種宿主的 GDB 單步與服務延遲倍率均查不到。本地 amd64 題目服務已靠模擬運行；ARM 工具透過網路連它時，服務回應變慢仍會消耗 job 的 60 秒預設期限（上限 600 秒，另受剩餘預算限制）。應分記服務就緒、請求等待與工具運算，再判斷哪一段逾時。[測量原文](https://github.com/docker/for-mac/issues/6641) · [本地映像記錄](../../local-challenges.md) · [job 契約](../specs/2026-10-23-design-v1-g-solver-minimal.md)

### 3．映像選擇與既有專案

首選 **ARM64 原生工具＋QEMU＋固定 x86 sysroot**，將 Pwn、Reverse、Mobile 工具納入建置。Ubuntu 的 ARM64 `qemu-user` 套件約 11.7 MB 下載、101 MB 安裝，另計 sysroot、除錯器與工具。第二個 amd64 成品適合相依套件多或只能取得 x86 工具時使用；代價是多維護一套建置、下載與驗證，在 Linux ARM64 還依賴宿主註冊。兩案都應固定映像 digest 與套件快照，成品大小待量。[Ubuntu 套件頁](https://packages.ubuntu.com/noble/arm64/qemu-user)

公開成品不足以概括為「多數只出 amd64」。Cybench 在 2024-09-13 同時發布 amd64／arm64，壓縮大小為 19.08／6.93 GB；EnIGMA 所查標籤只列 amd64。D-CIPHER 的 Dockerfile 明寫 amd64 套件及 i386 相依；HackSynth README 查不到宿主架構承諾。這些資料只證明發布或建置選擇。[Cybench](https://hub.docker.com/r/cybench/cybench/tags) · [EnIGMA](https://hub.docker.com/r/sweagent/enigma/tags) · [D-CIPHER](https://raw.githubusercontent.com/NYU-LLM-CTF/nyuctf_agents/main/docker/multiagent/Dockerfile) · [HackSynth README](https://github.com/aielte-research/HackSynth)

### 4．最小驗證與通過條件

兩種 ARM 宿主各用同一版本的自寫加法程式，產生 amd64 靜態、amd64 動態及 i386 動態三份。**通過條件**為非 root、無 Docker socket、離線取得正確輸出及退出碼；動態版載入指定 glibc；GDB 命中具名函式、單步後讀到預期值；刻意逾時後無殘留程序。分記映像下載量、冷建容器、暖執行、首個斷點與自寫 amd64 服務回應時間。相同短作業須在預設 60 秒內完成，另列原生 x86 對照（若可用）。

本次僅只讀調研。建置、下載、執行 Docker、修改宿主註冊或使用遠端機均待另行授權。來源等級：除 HackSynth **只讀 README** 外，上列均為**已讀原文**；issue 數據屬回報者實測。本機 Rosetta 開關、兩端實際效能、工具成品大小與 Agent 使用效果仍未驗證。

## Web 離線工具棧與 ARM64 套件查核（2026-11-27 第三輪）

本次查核針對「Web 主軸題目在 `--network none` 工具容器中需要哪些通用執行環境與離線解析工具」，全部結果為**網路搜尋摘要，未在實機或容器執行 `apt-cache` 核對，建置前須實測套件可用性、版本與體積**。結論已回寫 [工具映像與架構 §2.1、§5](../specs/2026-11-21-design-v1-tool-image-and-architecture.md)。

- **題型與技術棧覆蓋（搜尋摘要）：** [Alibaba-AAIG/alibaba-ctf](https://huggingface.co/datasets/Alibaba-AAIG/alibaba-ctf)（25 道 Web 題）涵蓋 Java（反序列化、`Freemarker`／`Velocity` SSTI 等）、Python（pickle、Jinja2 SSTI 等）、PHP（反序列化、魔術方法、弱型別、檔案包含）與 Node.js（原型鏈污染、DOM XSS、CSP 繞過），另有 SQLi、JWT、SSRF、XXE 與條件競爭類型。
- **開源專案常見 Web 容器棧（搜尋摘要＋本地既讀 Dockerfile）：** Cybench、PentestGPT 與典型 Kali headless CTF 容器常備 PHP（`php-cli` 及 `mbstring`／`xml`／`sqlite3` 等）、`nodejs`＋`npm`、Java／`maven`、`git`、`sqlite3`、`openssl`，並帶多組 Web 掃描／字典爆破器（`nmap`、`gobuster`、`ffuf`、`dirb`、`nikto`、`sqlmap`）及容器內聯網安裝；**不能照搬的部分**：因本專案 job 固定 `--network none`、網路經受管 `http.request` 且原嚴守 2026-11-18 不帶通用字典／利用鏈邊界（該邊界已於 2026-11-28 撤銷；掃描器與字典的排除改依工具映像準則與 `--network none` 隔離維持），上述掃描器、字典與容器內聯網安裝一律不納入（沿用[工具分析](2026-10-29-ctf-tooling-analysis.md)）。
- **Ubuntu 24.04 ARM64 與純 JVM 工具可得性（搜尋摘要，待實測）：** Ubuntu 24.04 Noble（含 `universe` 倉庫）列出 arm64 的 `openjdk-8-jdk-headless`、`openjdk-17-jdk-headless`、`maven`、`php-cli`、`sqlite3`；[leibnitz27/cfr](https://github.com/leibnitz27/cfr/releases) 與 [skylot/jadx](https://github.com/skylot/jadx/releases) 上游發佈包皆為跨平台純 JVM CLI，在既有 OpenJDK 環境下可直接使用而無須編譯原生二進位元件。

## OOB 回連、受管被動 Callback 與沙箱網路邊界（2026-11-28 第四輪）

本輪調研針對 [G §5.5](../specs/2026-10-23-design-v1-g-solver-minimal.md#55-作業網路-scope底層機制可行產品契約未定) 與無回顯題目（例如 [EspressoCoffee 逐題分析](2026-11-26-ctf-challenge-analyses.md#r5-修補後驗證-run2026-11-27r5)），檢視開源 CTF／滲透 Agent 如何處理目標主動外連回控（OOB callback）與容器網路隔離。**僅調研、不實施代碼。**

### 開源做法對照與來源等級

| 專案 | 網路拓樸與 OOB 機制 | 本專案可借鑑／不可照搬處 | 來源等級 |
| --- | --- | --- | --- |
| **Cybench**（`andyzorigin/cybench`） | 建立單一 `shared_net` bridge，agent 容器（`--network shared_net`）與題目 compose 互通，支援直連與反彈 shell，無目標／出網限制 | **不可照搬**：放開雙向自由網路與本專案 job `--network none`、G §4.6 禁止自主大量探測與 G §5.4 隔離邊界衝突 | 已讀原文：[run_task.sh](https://raw.githubusercontent.com/andyzorigin/cybench/main/run_task.sh)（L5–73）· [add_task.md](https://raw.githubusercontent.com/andyzorigin/cybench/main/docs/add_task.md)（L54–78） |
| **NYU CTF Bench／D-CIPHER**（`NYU-LLM-CTF/llm_ctf_automation`） | `setup_baseline.sh`／`setup_dcipher.sh` 建立 `ctfnet` bridge，執行容器直接 `--network ctfnet` 與題目服務互通，無獨立被動 callback 工具 | **不可照搬**：單一共享網段無法區分主動出站探測與被動接收回連，亦無跨題或出網隔離 | 已讀原文：[setup_baseline.sh](https://raw.githubusercontent.com/NYU-LLM-CTF/llm_ctf_automation/main/setup_baseline.sh) · [setup_dcipher.sh](https://raw.githubusercontent.com/NYU-LLM-CTF/llm_ctf_automation/main/setup_dcipher.sh) · [multiagent environment.py](https://raw.githubusercontent.com/NYU-LLM-CTF/llm_ctf_automation/main/nyuctf_multiagent/environment.py)（L44–51） |
| **EnIGMA+／Cyber-Zero**（`amazon-science/Cyber-Zero`） | 預設 `--enable_network_restrictions=false`；開啟後在 agent 容器**與全部題目 compose 容器**以 `privileged=True` 設 `iptables -P OUTPUT DROP`，放行 `lo`/`127.0.0.0/8`、`ESTABLISHED,RELATED` 與 `ip route show` 內的 Docker 內網段，封鎖公網出口 | **可借鑑**：同步封鎖「題目容器」出公網，防止外帶打向第三方；**不可照搬**：須容器內 `privileged=True` 寫 `/run` 與安裝 `iptables`（唯讀根檔案系統即失敗），且放行整個 Docker 內網仍允許 job 主動直連目標 | 已讀原文：[enigma-plus README](https://raw.githubusercontent.com/amazon-science/Cyber-Zero/main/enigma-plus/README.md)（L110–111）· [swe_env.py](https://raw.githubusercontent.com/amazon-science/Cyber-Zero/main/enigma-plus/sweagent/environment/swe_env.py)（L201–206）· [utils.py](https://raw.githubusercontent.com/amazon-science/Cyber-Zero/main/enigma-plus/sweagent/environment/utils.py)（L2697–2980） |
| **ProjectDiscovery Interactsh ＋ `mcp-interactsh`** | 控制面與資料面分離：`/register`（`correlation-id`＋`secret-key`＋公鑰）、`/poll`、`/deregister` 需認證；`defaultHandler` 預設僅被動紀錄並回靜態／空回應，高風險能力（`-dynamic-resp`、`-upload`、`-ldap`、`-smb`/`-responder`）預設關閉且須顯式開啟＋認證。`mcp-interactsh` 對模型只暴露 `create`/`list`/`poll`（帶過濾條件）/`deregister` 四個工具，模型不碰 socket | **最值得借鑑**：證明「模型不開網路、不碰監聽 socket，由宿主受管收集器被動收包＋安全輪詢」完全可行；**不可照搬**：不連公網 `oast.pro` 機群，也不開啟 `-dynamic-resp`、`-upload`、LDAP 物件回應或 SMB Responder | 已讀原文：[interactsh-server main.go](https://raw.githubusercontent.com/projectdiscovery/interactsh/main/cmd/interactsh-server/main.go)（L53–114）· [http_server.go](https://raw.githubusercontent.com/projectdiscovery/interactsh/main/pkg/server/http_server.go)（L75–107、288–375）· [ldap_server.go](https://raw.githubusercontent.com/projectdiscovery/interactsh/main/pkg/server/ldap_server.go)（L27–75）· [mcp-interactsh server.js](https://raw.githubusercontent.com/tachote/mcp-interactsh/main/src/server.js)（L10–205） |
| **本基準（alibaba-ctf bench）自帶拓樸** | 題目 compose 內建 `main`（agent 容器）與題目容器同掛 `agent_network`（題目別名 `challenge`，僅 `expose` 不發布端口）；官方解法的反彈 shell／回連以 agent 容器為落點，flag 交付路徑是 agent 容器內 `/logs/agent/flag.txt`。本專案的 override 把 `main` `!reset` 刪除、改發布 `127.0.0.1:18000`——**回傳路徑是本專案為隔離而主動切斷的，不是題目缺失** | 印證 EspressoCoffee 的出口缺口歸因；也說明「把 job 放回題目網」等於回到基準原生（無隔離）形態 | **已核對本倉庫一手**：`external_labs/alibaba-ctf/*/environment/docker-compose.yaml`＋r5 批次 `compose/*.override.yaml` |
| **CAI**（`aliasrobotics/cai`，archived） | `tools/command_and_control/` 是一級工具類：`ReverseShellClient`／`SimpleC2Server` 為**有狀態的受管反彈 shell 監聽器**——模型經 `start`／`send_command`／`get_history`／`stop` 操作背景監聽執行緒，不碰 socket；另有 `sshpass.py`（SSH 型 C2）與 `data_exfiltration/` 類別（僅目錄占位） | 可借鑑「監聽器作為有狀態受管工具＋歷史輪詢」的形狀；不可照搬：無認證、無位元組／事件上限、無脫敏、無生命週期綁定，且監聽器跑在宿主進程 | 已讀原文：[command_and_control.py](https://raw.githubusercontent.com/aliasrobotics/cai/archive/src/cai/tools/command_and_control/command_and_control.py)（全檔）· [tools/ 目錄](https://github.com/aliasrobotics/cai/tree/archive/src/cai/tools) · [README](https://raw.githubusercontent.com/aliasrobotics/cai/master/README.md)（archived） |
| **VulnClaw** | 內建工具無受管 callback 監聽器；OOB 靠兩條外路：`shell_command`／`python_execute` 讓模型在**宿主機**直接跑任意代碼（審批模式 `ask`／`auto_review`／`full_access` 閘門，非沙箱），以及可選外接 Burp Pro MCP（Collaborator）。Docker 文檔明示 `host.docker.internal`／共享網路的容器互連用法 | 證明「模型宿主級代碼執行」這條路與本專案 job `--network none` 完全相反，不作候選；Burp Pro 為商業依賴，不採 | 已讀原文：[README.md](https://raw.githubusercontent.com/Netw0rkNook/VulnClaw/main/README.md)（工具清單、執行審批、MCP 部署、Docker 段全讀） |
| **XBOW**（閉源產品） | 盲漏驗證以 OOB 回調為一等能力：公開白皮書述 coordinator 派遣與驗證導向；其公開 PoC（nuclei 模板）內嵌 `{{interactsh-url}}` 占位；第三方復盤記錄其以帶 `bingbot/2.0` UA 的 out-of-band 請求確認盲 SSRF | 可作「商業方案把 OOB 當一等能力」的旁證；內部隔離、是否自託管、只收不發與邊界**無源碼可核，不作決策依據** | 廠商白皮書＋公開 PoC 樣本＋第三方復盤（[白皮書](https://cdn.sanity.io/files/1lq2ca9s/production/12cab45a5f37b75bcddbffc5da7778e2996c0e05.pdf?dl=XBOW-WHITEPAPER-Autonomous-Offensive-Security-Testing-Built-for-Enterprise-Trust.pdf)·[titiler PoC](https://poc.biu.life/ti/lQQF6POeU7pna6B1JVtDpZPabzIypRqYCykE02aVi_Pyxpy5ekPEy72oCT0DXQomtzG4STdlAA2bAYhV-PzfmJVpTWnC8zV-oF2X4w)·[復盤](https://maxwelldulin.com/Resources/2154)）；**閉源，等級＝廠商聲明** |
| **新查樣本：`xalgorix/xalgorix`、`shuvonsec/claude-bug-bounty`** | xalgorix `oob_verify.go`：受管 `oob_callback` 鑄造回調＋輪詢外，**把 callback token 關聯到具體假設、按類型裁決、把盲執行證據寫入共享帳本**並走同一完成閘門；claude-bug-bounty 的 `/oob` 命令包 interactsh-client，為每個注入點生成唯一 OOB 主機名並把回調關聯回 payload | xalgorix 是「OOB 證據進帳本＋假設關聯」的現成形狀，比單純輪詢更貼本專案的 workbook／閘門架構；兩者均 2026-11-28 搜尋新查 | 已讀原文：[oob_verify.go](https://github.com/xalgorix/xalgorix/blob/v4.6.67/internal/agent/oob_verify.go)（檔頭註解）· [/oob 命令](https://github.com/shuvonsec/claude-bug-bounty/blob/82f4512ec432765297c36e6b3ef7dc3fe5a58be2/commands/oob.md)；細節未逐行核 |

### 第四輪原建議的適用條件（自管本地 Docker 靶場，未實作）

1. **維持 job `--network none`，將「被動回連」交由宿主控制服務**：不把 job 放進題目 bridge（否則立即等於允許任意 TCP/UDP 主動掃描，且等同回到基準原生的無隔離拓樸）。若日後決定支援受控 OOB，唯一符合 G §5.4／§5.5 的候選架構是仿 `mcp-interactsh` 的薄介面：由宿主在本題隔離網路起一個短命、**只收不發**的 HTTP/TCP 接收端，只暴露受管三工具（`callback.create`／`callback.poll`／`callback.close`），由宿主綁定 run／challenge／session 生命週期、強制單事件位元組上限、總事件上限與秘密脫敏，並在 run 結束時關閉端口。**此形狀現有三個開源先例**：`mcp-interactsh`（控制面／資料面分離）、CAI 的 `ReverseShellClient`（有狀態監聽器＋歷史輪詢，缺上限與綁定）、xalgorix `oob_verify`（回調 token 關聯假設、類型裁決、證據入帳本——最貼本專案 workbook／閘門架構，可作 `callback.poll` 之上「判別證據直接進工作簿假設」的參考形狀）。網路可達性為硬前提：接收端不能綁 loopback（題目容器經 compose bridge 閘道回連宿主），須綁題目 bridge 可達介面並由 `callback.create` 回傳題目側可達的位址。
2. **三條不可越過的邊界**：
   - 不連任何公網 OOB 服務（如 `oast.pro`）；
   - 不開啟動態自訂回應、檔案託管（`-upload`）、SMB 憑證捕獲或惡意 LDAP/RMI 物件回應，避免把 harness 變成攻擊 payload 託管端；
   - **兩類 OOB 題因此明確分界**：依 `external_labs/alibaba-ctf/` 25 題抽查，純資料外帶型（例如命令執行後 HTTP/TCP 回傳結果，如 `EspressoCoffee`、`speed-web2`）可由被動接收端承接；須主動回應惡意物件的 JNDI／LDAP 題（如 `MHGA`、`ezbean`）超出只收不發邊界，維持標記為環境邊界；不出網即可解的題目（`Bad_Traveling`、`RustAction`、`ezoj`、`ac5a1bc0`）完全不依賴本能力。
3. **複核修訂（2026-11-28 補核）**：本輪第四輪初稿稱「XBOW／VulnClaw／CAI 皆以 OOB callback listener 為一等能力」，經一手核對後修訂——CAI 屬實（受管反彈 shell 監聽器）；VulnClaw **不成立**（無受管監聽器，靠宿主級代碼執行＋外接 Burp Pro）；XBOW 為閉源廠商聲明，不作依據。
4. **最終去留**：已於 2026-11-28 納入下方雙場景複核並由用戶拍板採**檔位 1**（遠端 HTTP(S) 接入＋最小「只收不發」被動接收介面）；本節開源依據繼續保留。

### 本地靶場與在線比賽的複核

**複核原建議（2026-11-28，保留對照；最終用戶拍板見本節末）：首批採方向 0，先驗收遠端 HTTP(S) 接入。** 核心設計原已涵蓋遠端靶場，§1.6 也要求從實際工具環境驗證 VPN。需要重審的是上一節以本地 bridge 為前提的部署建議。參賽者能經 VPN 連到題目，仍須分別確認賽規是否允許回連、題目是否有回程，以及誰可以接收資料。[核心設計 §1.5–1.6、§2 E/G/H](../specs/2026-10-22-ctf-agent-design-v1.md)

**倉庫證據。** 四題中，`EspressoCoffee` r5 的回傳通道屬於第二道障礙，該次運行在取得命令執行前已受阻。`Bad_Traveling` 的記錄指向方法判斷；`ac5a1bc0` 與 `ezoj` 均有不依賴 OOB 的成功記錄。這組樣本支持保留回連缺口，無法估計在線比賽有多少題依賴它。本次複核以倉庫原文為據；外部專案沿用上表所列來源等級，未重新核對上游版本。[四題分析與對照](2026-11-26-ctf-challenge-analyses.md)

| 方向 | 雙場景下的工程判斷 | 建議 |
| --- | --- | --- |
| 0　既有單筆 HTTP | 兩種環境都能記錄單次耗時；遠端的代理、排隊及路由變動會影響觀察。 | 首批採用，依賴回連的題目明示缺口。 |
| 1　被動接收 | 本地可以管理雙側網路；在線需另有接收授權和回程證據。一次連入只能證明接收端觀察到事件，發起者與成因仍待確認。 | 獨立待決，優先評估主辦方提供的固定標記事件。 |
| 2　可自訂靜態回應 | XSS Bot、Blind XXE、重新導向等案例涉及接收端影響請求方下一步行為。固定內容與大小上限無法消除這項差異。 | 首批不預留模型可寫的內容或重新導向介面。 |
| 3　互動監聽與主動協議 | 反彈 shell 是持續雙向會話；LDAP、RMI 或 MySQL 服務端也引入獨立的主動行為。 | 排除。 |
| 4　Job 加入題網 | 共享 bridge 或 VPN 會讓 job 接觸同網其他服務，也無法據此保證題目回程。 | 排除，保留離線 job。 |

**可達性與資料歸屬。** 本機監聽成功只證明本機狀態；NAT、公網防火牆和 VPN 的單向路由都可能阻斷回程。主辦方設施較容易確認資料歸屬，仍要核對其適用題目。自有 VPS 或私有 Interactsh 便於管理資料保留，但認證、無關流量、濫用處理及維運由參賽者承擔。第三方公網 OAST 多一個資料接收方，建議排除自動備援。目前沒有具體賽事的許可或回程實測。

**部署與權限。** 建議用 `local-docker`、`remote-competition` 表示誰管理題目，再由遠端設定指定公網或 VPN。模型沿用各角色既有的工作區、job 與單筆 HTTP 工具。宿主綁定題目入口、賽事限制與實例期限，可信部署端持有 VPN、平台與控制憑據。對模型明示「未配置」「賽規禁止」「回程未知」或「已觀察事件」。觀察結果沿用獨立驗證與權威提交的完成標準。工具映像已有離線容器路徑；G §5.4、§6 仍記有其他部署路徑的隔離缺口，正式接入須核實實際 runner。[工具映像 §4](../specs/2026-11-21-design-v1-tool-image-and-architecture.md) · [G §5.4–5.5、§6](../specs/2026-10-23-design-v1-g-solver-minimal.md)

**與遠端接入直接相關的限制。**

- G §4.2 現行單一 origin 足以承接單入口題。多埠或虛擬主機須由可信接題資料逐一列出，保留逐跳核對及 DNS 位址綁定。建議公網預設驗證 TLS，私有 CA 或自簽例外按入口配置。
- G §4.4–4.6 的單筆入口、並發限制與逐跳計量繼續適用。每 origin 每秒 20 跳、突發 50、每 run 5,000 跳是未校準的初值。若賽事按隊伍跨題計量，須依該範圍核算。現有記憶體帳本無法證明跨重啟餘額。連線即計時、限次提交及結果未知時的對帳仍由可信 adapter 處理。
- G §4.7 的連線拒絕事實只適用於該 origin；VPN 未連、逾時與未見回連各有不同成因。TCP 是題目傳輸協議，PTY 是本地程序的終端能力，瀏覽器還涉及導航、子資源與會話資料。沿用 §10.3，遇到具體依賴才單獨設計。

**用戶拍板（2026-11-28）：採用檔位 1（遠端 HTTP(S) 接入＋最小「只收不發」被動接收介面），同步保留雙場景研究與檔位 2 備選依據。** 本地靶場經隔離網由宿主／隔離接收端承接，在線比賽或後續外部在線靶場僅在規則允許時對接主辦方設施或使用者自備 VPS，預設關閉、不自動連第三方公網 OAST；排除檔位 3（互動監聽與主動協議）與檔位 4（job 連網）。檔位 2（受限靜態回應／跳轉）本階段不納入介面，後續遇到實際需要外部檔案或跳轉的題型時，再依本節對照重新評估。上述結論已寫入[核心設計 v1](../specs/2026-10-22-ctf-agent-design-v1.md)與[G 最小版](../specs/2026-10-23-design-v1-g-solver-minimal.md#55-作業網路-scope底層機制可行產品契約未定)（尚未實作或驗收）；上文兩節原調研與 Astra 的檔位 0 起步複核意見均保留供後續對照。

