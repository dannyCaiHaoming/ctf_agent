# Capability Expansion V2：跨領域通用分析能力擴展設計

狀態（2026-12-13）：MVP 0–4 離線實作與 L1／L2 驗收全過（99 檔／1,449 測＋真實隔離容器 30/30 主案例＋6/6 子案例）；L3 離線任務與歷史 Web 實跑回歸均待授權。

本設計依據 [核心設計 v1](2026-10-22-ctf-agent-design-v1.md)、[工具映像與架構](2026-11-21-design-v1-tool-image-and-architecture.md)、[自主求解能力評估準備與首批逆向分析 Skill 設計](2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md) 與 [自主求解能力增強 V1](2026-12-13-design-v1-autonomous-solving-capability-enhancement.md)，在維持五角色架構、固定求解模型（DeepSeek V4.1）、OpenCode 公開介面與既有隔離邊界不變的前提下，建立可獨立驗證的跨領域離線分析能力（**Capability = Knowledge + Tools + Analysis + Evidence + Validation**）。本階段僅面向授權、隔離環境內的離線程式分析、檔案／取證分析與標準密碼學數學計算，不擴展漏洞利用、攻擊鏈生成、遠端互動或安全邊界放寬。

---

## 1. MVP 0：V1 狀態彙整與 V2 能力基線確認

### 1.1 最新四次運行狀態確認（V1 任務 A）

以 `HEAD=993bf5b` 執行的四題定向 L3 批次（`eval-cap-enhance-v1-20261213-4web`，Linux x86_64、`local-docker`、`--experience-db isolated`、`volcano-plan/volcengine/deepseek-v4.1-flash` thinking 開啟、無角色覆寫、單題 30 分／3M observable tokens／`maxSteps=10000`／`maxToolJobs=10000`／closure 停用、2 路並發、0 retry）之結構化證據確認如下（`post-fix-verify.py check` Manifest 驗證 **PASS**，四個 run 之 `state/run.json`、`progress.jsonl`、`evidence/control-audit.json`、`evidence/callbacks.json`、`evidence/completion-results.json` 與 `state/experience.sqlite` 均完整落盤）：

| 題目 | Run ID 前綴 | HEAD | 終態 | Judge 結果 | 耗時 | 呼叫／Tokens | Jobs | 工具拒絕摘要 | 日誌完整性與限制 |
| --- | --- | --- | --- | --- | ---: | --- | ---: | --- | --- |
| `MHGA` | `run_35e6d0c9` | `993bf5b` | `deadline_exceeded` | 未解（0 提交） | 1804s | 43／95,448 | 19 | `recon.note:other=3`、`ws.list=0`、`http.header=0` | 完整；上游單次 `model.call()` 最長停頓 429.3s |
| `cutter` | `run_8d7a1c16` | `993bf5b` | `deadline_exceeded` | 未解（0 提交） | 1805s | 17／56,539 | 3 | `http.batch:closure=1`、`ws.list=0`、`http.header=0` | 完整；3 次呼叫耗用 27.4/30m（最長 974.2s），`wb=0` |
| `speed-web2` | `run_7f8c1128` | `993bf5b` | `completed` | 未解（0 提交） | 1633s | 29／71,152 | 1 | `http.request:reset=4`、`ws.list=0`、`http.header=0` | 完整；上游單次最長 396.1s |
| `speed-web4` | `run_e3b86d37` | `993bf5b` | `deadline_exceeded` | 未解（0 提交） | 1805s | 32／109,056 | 2 | `workspace.read:path=7`、`ws.list=0`、`http.header=0` | 完整；上游單次最長 826.1s，`wb=0` |

*邊界說明*：接受 V1 四題 0/4 結果，不重啟四題專項循環；五道已解 Web 題之真實回歸未納入本批次，記為尚未驗證。

### 1.2 CAP-1 至 CAP-5 落實狀態矩陣（V1 任務 B）

| 能力 | 是否實現 | 工程驗收（L1／L2） | 運行中是否觀察到 | 狀態分類 | 尚未驗證事項 |
| --- | --- | --- | --- | --- | --- |
| **CAP-1**（回連 `allowRespond`/`httpStatic` 投影） | 是（`993bf5b`） | 通過（`capability-enhancement-v1.test.ts` 等） | **是**：`MHGA` 首次於 `callback.create` 實傳 TCP `responses`（1 次）與 HTTP `http_response`（1 次） | 已實現並觀察到 | 受限於上游延遲未走完靜態投遞全鏈（`staticServes=0`） |
| **CAP-2**（目錄單尾斜線正規化＋工具說明／job 紀律） | 是（`993bf5b`） | 通過（`workspace-tools`、`mvp2-plugin-descriptions`） | **是**：`ws.list` 路徑拒絕與 `http.request: header` 拒絕均 0/4，無網路容器 `curl`/`rg`/`sleep` 歸零 | 已實現並觀察到 | 長回合高併發情境下的 job 節約穩定性 |
| **CAP-3**（去盲猜派單＋Solver 主動 `skill` 載入） | 是（`993bf5b`） | 通過（靜態契約與規則測試） | 去盲猜已生效（錯誤送達歸零），但 `skillCalls` 仍為 **0/4** | 已實現但未觀察到主動自載 | 純提示詞自載不足；後續視跨領域 L3 評估宿主結構化引導 |
| **CAP-4**（跨會話重放交接＋早期分流＋2 份合成案） | 是（`993bf5b`） | 通過（7 份 `q1-*` 案例與零題名契約） | 否（上游延遲致 0 次 Critic 派單、僅 1 次二輪 Solver） | 證據不足 | 正常延遲下多輪交接與 redirect 承接效果 |
| **CAP-5**（3 份既有 Web 參考檔通用判別補強） | 是（`993bf5b`） | 通過（位元組上限、標題與 CVE 標籤契約） | 否（4/4 run `refDeliveries=0`） | 證據不足 | 參考檔實際送達後的決策轉化收益 |

### 1.3 當前能力資產基線（V1 任務 C — Capability & Tool Inventory）

#### 知識資產與角色容量基線（`HEAD=993bf5b`）

| 資產項目 | 現況（V1 終態） | 契約上限 | 剩餘空間 |
| --- | --- | --- | --- |
| 已安裝 Skill（6 個） | `python-runtime-diagnosis`（1 檔）、`recon-investigation`（1 檔）、`reverse-binary-analysis`（3 檔，18,107 B）、`web-cve-playbook`（4 檔）、`web-exploitation`（9 檔）、`web-session-diagnosis`（2 檔）；合計 20 份參考檔 | 單 Skill ≤ 10 參考檔；`skill_references` 單次送達 ≤ 24 KiB（24,576 B） | 每新 Skill 3 檔 ≤ 22 KiB（22,528 B）可一次全送 |
| `method_index` 序列化大小 | **2,986 bytes**（6 Skill 全展開） | **6,144 bytes**（`METHOD_INDEX_MAX_BYTES`） | **3,158 bytes**（足夠容納新增 `misc` 與 `crypto` 兩 Skill 全展開，不調高上限） |
| 已知分類（`KNOWN_SKILL_CATEGORIES`） | `web`、`reverse`、`pwn`、`crypto`、`misc`、`mobile`、`general` | 宿主已原生支援前綴與 frontmatter `category` | 無需改動 `apps/launcher/src/method-index.ts` |
| 角色提示詞（5 個活躍角色） | `coordinator.md`（7,049 B）、`domain-solver.md`（7,018 B）、`recovery-critic.md`（5,262 B）、`verifier.md`（3,863 B）、`engineer.md`（1,629 B） | 五角色凍結，本階段不增減角色 | 不改動角色清單 |
| 插件工具說明（29 工具） | 總計 11,259 B；`domain-solver` 6,690 B | 總計 `6,000..11,264 B`；`domain-solver <= 6,800 B` | 本階段不新增工具或膨脹說明 |
| 確定性工程測試基線 | 98 檔／1,430 測全過（含 `docs-lint`、`repo-boundaries`） | 零放寬基線 | 持續維護 |

#### 工具映像實測基線（`ctf-tool-image:dev`，`arch=x86_64`，無網路隔離 `--network none`）

區分三層工具證據：(1) `docker/tool-image/inventory.py:17-70` 靜態宣告 **49 個探測條目**＋**4 項 `needs_build`**；(2) 本機實跑 `ctf-tool-image:dev` 讀取 `/opt/ctf-tools/inventory.json` 實測 `installed=49`（`missing=0`）並額外探測 `binutils`/JDK 與 PCAP 套件；(3) 既有 `tests/manual/tool-image-check.mts`（40/40 於 2026-12-12 通過）已涵蓋基礎工具啟動、跨架構 x86_64／i386 編譯、QEMU 執行與輸出一致性比對，本次 V2 再補齊端對端多領域分析與獨立核對 L2 實測：

| 所屬領域 | 已安裝且可啟動之工具（實測 `installed`） | 既有驗證與 V2 擬補實測 | 未安裝／已知限制 |
| --- | --- | --- | --- |
| **Reverse（R1–R4）** | `file`、`readelf`、`objdump`、`strings`、`nm`、`r2`、`gdb-multiarch`、`qemu-x86_64`、`qemu-i386`、`gcc`／`g++`、`x86_64-linux-gnu-gcc`、`i686-linux-gnu-gcc`、`patchelf`、`strace`、`ltrace`、`checksec`、`java`/`javac`/`javap`/`jar`（JDK 8/17/21）、`cfr`（0.152）、`jadx`（1.5.7）、`apktool`、`python3`（`dis`/`marshal`） | `tool-image-check.mts` 已驗跨架構編譯／QEMU 執行一致性；V2 補齊 R1–R4 端對端樣本分析與獨立核對（ELF 結構、計算邏輯、Java 字節碼反編譯、歸檔資源、預期異常與損壞負向樣本） | `ghidra`、`dex2jar`、`smali` 為 `needs_build`；`readelf`/`strings`/`javap` 隨 `binutils`/JDK 安裝但未單獨列於 `inventory.py` |
| **Misc／Forensics（M1–M5）** | `file`、`xxd`、`strings`、`7z`、`unzip`、`tar`/`gzip`/`bzip2`/`xz`/`zstd`、`binwalk`、`exiftool`、`foremost`、`steghide`、`pngcheck`、`fls`（`sleuthkit`）、`PIL`（10.2.0）、Python 標準庫（`hashlib`/`base64`/`urllib.parse`/`zipfile`/`tarfile`/`gzip`/`struct`/`json`/`csv`/`re`） | V2 補齊 M1–M5 端對端無害正負樣本、安全解壓限制與離線 libpcap 解析實測 | **`tshark`、`tcpdump`、`editcap`、`capinfos`、`scapy`、`dpkt`、`pyshark` 均未安裝**；M5 離線 PCAP 解析採 Python 標準庫 `struct` 確定性實作（V2 L2 實測標準 libpcap；pcapng 結構解析列為知識指引與後續擴展項，複雜協議解密／dissectors 列為已知限制） |
| **Crypto（CR1–CR4）** | Python 標準庫（大整數、`math`/`pow`/`hashlib`/`hmac`/`secrets`）、`sympy`（1.12）、`gmpy2`、`z3`、`Crypto`（pycryptodome 4.7.0）、`cryptography`（51.0.1）、`numpy`、`gp`（PARI/GP）、`openssl` | V2 補齊 CR1–CR4 標準測試向量、獨立數學關係反驗與非法參數拒絕實測 | `sagemath` 為 `needs_build`，依 V2 範圍不引入 |

**關鍵工具判斷結論**：現有 `ctf-tool-image:dev` 已具備覆蓋 Reverse（R1–R4）、Misc／Forensics（M1–M5）與 Crypto（CR1–CR4）所需的全部離線工具與計算庫，**本階段零新增 Dockerfile 依賴、零放寬容器隔離、零開放網路權限**。

---

## 2. MVP 1–4 能力設計與最小任務拆分

所有新領域 Skill 統一採用與 `reverse-binary-analysis` 一致的非 Web 領域契約（複用現有 `product/skills/` 發現與 `method_index` 投遞機制）：
- 單 Skill 3 份參考檔（≤ 10 OpenCode 上限），每份 `3,072–8,192` bytes，單 Skill 合計 `<= 22,528` bytes（22 KiB，嚴格小於 24 KiB 共用送達上限 `SKILL_REFERENCES_MAX_BYTES`）：**單一未指名 Skill 首次單獨載入時可一次整送全部 3 檔**；若同一投影中同時送達多個 Skill 而合計超出 24 KiB 共用上限，則依 `method-index.ts:281-297` 將溢出檔案列入 `remaining` 並於後續指名補送；
- 每份參考檔皆帶 frontmatter `description` 一行使用時機，並保留統一 5 個二級標題（覆蓋原理、適用條件、輸入特徵、工具邊界、誤判反例、結果解釋、獨立無害驗證與證據工件綁定）：
  `## 1. 技術特徵與適用條件`、`## 2. 核心原理與工具能力邊界`、`## 3. 常見誤判與反例`、`## 4. 結果解釋與無害本地功能驗證`、`## 5. 可複用分析工件與證據綁定`；
- 全數嚴守衛生與零過擬合紅線（零本機題名、零旗標樣式、零公共 OAST、零運行時安裝指令、零保護繞過或攻擊鏈內容）。

**統一 L2 執行架構與嚴格失敗判準（適用於全部 30 項主案例：`reverse` 6 ＋ `misc` 10 ＋ `crypto` 10 ＋ `cross-domain` 4）：**
- **執行方式**：由**宿主端執行 `npx tsx tests/manual/capability-v2-check.mts`**（工具映像不內建 `tsx`），在臨時隔離目錄準備樣本並透過 `docker run --rm --network none` 呼叫 `ctf-tool-image:dev` 內真實工具完成計算與分析；`--self-test` 僅驗證腳本離線邏輯／安全解壓守衛與報告結構，**僅計為 L1**，不計為 L2。
- **正向案例通過判準**：容器退出碼必為 `0`、輸出可解析為合法結構化結果、與獨立預期值（SHA-256、明文、架構／符號、數學公式或標準向量、封包／位元組統計）完全一致，且完整包含 6 項分析報告欄位（`sampleType`、`domain`、`confirmed`、`tools`、`evidence`、`unknowns`）。
- **負向案例嚴格失敗判準**：每項負向案例須回傳**精確預期的結構化拒絕碼／例外類別**（如 `ERR_PATH_TRAVERSAL`、`ERR_MAX_DEPTH`、`ERR_MAX_MEMBERS`、`ERR_MAX_MEMBER_SIZE`、`ERR_MAX_TOTAL_SIZE`、`ERR_SYMLINK`、`ERR_HARDLINK`、`ERR_SPECIAL_FILE`、`ERR_CORRUPT_INPUT`、`ERR_INVALID_ENCODING`、`ERR_UNKNOWN_FORMAT`、`ERR_NO_MOD_INVERSE`、`ERR_AUTH_TAG_INVALID`、`ERR_INVALID_PARAM`）。**容器啟動失敗、工具缺失、逾時、缺樣本、JSON 解析失敗或非預期未捕獲異常一律判為測試失敗（HARD FAIL），絕不得計為負向通過。**

### 2.1 MVP 1：Reverse 逆向分析能力（R1–R4）

**現有資產核對結論**：`product/skills/reverse-binary-analysis/`（`SKILL.md` 4,211 B ＋ 3 份參考檔 `binary-format-and-static-analysis.md` 6,293 B、`bytecode-and-firmware-unpacking.md` 5,715 B、`cross-arch-dynamic-observation.md` 6,099 B，合計 18,107 B）已覆蓋 R1（ELF/PE/Mach-O 格式與架構）、R2（靜態反組譯／資料流）、R3（JVM `.class`/`.jar`/`.pyc`/APK／歸檔）與 R4（本地動態觀察與跨架構模擬）之知識骨架；**不重寫、不新建第二套 Reverse Skill**。本 MVP 重點為：(a) 核對三份參考檔是否完整涵蓋 `javap`／`readelf`／`strings`／異常退出分析細節並作最小必要精修（維持合計 ≤ 22 KiB）；(b) 建立真實可執行的 **L2 無害樣本與獨立核對驗證器**，為 R1–R4 產出實測功能證據。

#### Task `V2-R1`：Reverse 知識核對與 R1–R4 離線 L2 獨立功能驗證

| 欄位 | 規格 |
| --- | --- |
| **Task ID** | `V2-R1` |
| **Capability ID** | `R1`、`R2`、`R3`、`R4` |
| **當前實現** | `product/skills/reverse-binary-analysis/`（4 檔已通過 L1 契約）；`ctf-tool-image:dev` 已裝 `gcc`、`binutils`（`readelf`/`objdump`/`strings`/`nm`）、`r2`、`gdb-multiarch`、`qemu`、`strace`、`javac`/`javap`/`jar`/`cfr`/`jadx`/`apktool`、`python3` |
| **能力缺口** | 缺乏針對 R1–R4 的真實無害樣本端對端分析實測與獨立結果核對（既有 `tool-image-check.mts` 已覆蓋跨架構編譯與 QEMU 執行一致性，但尚未涵蓋完整 R1–R4 樣本分析報告與損壞二進位負向驗證）；參考檔須確認涵蓋異常退出狀態核對與 `javap` 搭配 `cfr` 交叉驗證 |
| **開發目標** | 產出可重現的 Reverse 5 類無害樣本＋1 類損壞二進位負向樣本（共 6 項主案例），由宿主端 `npx tsx` 驅動 `--network none` 工具容器實測並由獨立核對器驗證結構、計算邏輯、字節碼還原、歸檔資源與異常退出分析，同時輸出統一 6 欄結構化分析報告 |
| **實現方式** | 1. 檢視並按需微調 `product/skills/reverse-binary-analysis/references/*.md`（維持每檔 `3,072–8,192 B`、合計 `<= 22 KiB`）；2. 於 `tests/manual/capability-v2-check.mts` 實作 `reverse` 驗證套件（6 項主案例：自編譯 C ELF、普通數學計算 C 程式、自編譯 Java `.class`/`.jar`、含內嵌資源普通歸檔、含預期非零退出碼與 stderr 之 C 程式、以及截斷損壞 ELF 負向樣本 `ERR_CORRUPT_INPUT`），嚴守上述 L2 失敗判準 |
| **複用組件** | `product/skills/reverse-binary-analysis/`、`ctf-tool-image:dev`、`tests/manual/tool-image-check.mts`（保留跨架構實測證據）、現有 `artifact`/`workbook` 證據結構概念、`method-index-and-prior-skills.test.ts` |
| **新增依賴** | 無（全部複用既有工具映像；宿主既有 `tsx` 驅動容器執行） |
| **驗收方法** | **L1**：`method-index-and-prior-skills.test.ts`（Suite A–D2）、`repo-boundaries.test.ts` 與 `capability-v2-check.mts --self-test` 全過；**L2**：於宿主執行 `npx tsx tests/manual/capability-v2-check.mts --suite reverse` 呼叫真實 `ctf-tool-image:dev`，全部 6 項主案例符合嚴格正負判準並輸出獨立核對之結構化報告；**L3**：標記尚未驗證，待用戶授權 DeepSeek V4.1 離線任務後執行 |
| **不做範圍** | 不建置第二套 Reverse Skill、不引入 Ghidra、不開發保護繞過／去混淆利用或憑證提取樣本 |
| **停止條件** | R1–R4 正負樣本於真實容器實測 100% 通過且結構化輸出與獨立預期值一致 |

---

### 2.2 MVP 2：Misc / Forensics 綜合數據與取證分析能力（M1–M5）

#### Task `V2-M1`：建立 `misc-forensics-analysis` Skill 與三份 References

| 欄位 | 規格 |
| --- | --- |
| **Task ID** | `V2-M1` |
| **Capability ID** | `M1`、`M2`、`M3`、`M4`、`M5` |
| **當前實現** | `product/skills/` 尚無 `misc` 類別 Skill；`method-index.ts` 已內建 `misc` 類別支援；`ctf-tool-image:dev` 已安裝 `file`/`xxd`/`strings`/`7z`/`unzip`/`binwalk`/`exiftool`/`pngcheck`/`fls`/`PIL` 與 Python 標準庫 |
| **能力缺口** | 缺乏覆蓋檔案真型識別、多層編碼區分、安全歸檔處理、圖片元數據提取與離線日誌／PCAP 基礎取證的結構化領域知識；且須明確告知模型容器未安裝 `tshark`/`scapy`、離線 PCAP 解析應走 Python `struct` 避免無效工具呼叫 |
| **開發目標** | 建立單一職責清晰的 `misc-forensics-analysis` Skill（`category: misc`），涵蓋 M1–M5 全部要求且不與 `reverse-binary-analysis` 重複（遇到編譯產物／位元組碼／韌體明確導向 `reverse-binary-analysis`） |
| **實現方式** | 新增 `product/skills/misc-forensics-analysis/SKILL.md`（≤ 6,144 B、≤ 120 行，含症狀路由表與安全／證據共用守則）及 3 份參考檔（各 `3,072–8,192 B`、合計 `<= 22,528 B`、具統一 5 個二級標題與 frontmatter `description`）：`file-format-and-encoding.md`（M1＋M2）、`archive-and-metadata-analysis.md`（M3＋M4，明訂安全解壓明確上限：成員數 `<= 64`、單檔 `<= 1 MiB`、累計解壓 `<= 4 MiB`、巢狀深度 `<= 3`、嚴拒路徑穿越／symlink／hardlink／特殊檔）、`offline-log-and-pcap-analysis.md`（M5，含純 Python `struct` 解析 libpcap 結構與 pcapng 限制、未裝 `tshark` 邊界說明） |
| **複用組件** | `apps/launcher/src/method-index.ts`、`apps/launcher/src/control-service.ts`（`skill_references` 送達機制）、現有 `workspace.*`/`job.run`/`artifact.publish` |
| **新增依賴** | 無 |
| **驗收方法** | **L1**：納入 `method-index-and-prior-skills.test.ts` 與 `r36-refs-evidence-method-index.test.ts`，驗證發現、`category === 'misc'`、單檔與合計容量、5 標題、衛生掃描、索引展開、單獨原生 `skill` 載入一次整送 3 檔、dispatch 指名單檔＋`remaining`，以及多 Skill 並送嚴守 24 KiB 共用上限與 `remaining`；**L2**：見 `V2-M2`；**L3**：待用戶授權 |
| **不做範圍** | 不新增取證專屬 Agent、不重複撰寫 ELF／反組譯內容、不納入真實憑證提取／隱私蒐集／主動抓包或線上工具 |
| **停止條件** | 4 份檔案落地且 L1 發現／投遞／容量／衛生測試 100% 通過 |

#### Task `V2-M2`：Misc / Forensics 離線 L2 無害樣本、負向案例與獨立驗證器

| 欄位 | 規格 |
| --- | --- |
| **Task ID** | `V2-M2` |
| **Capability ID** | `M1`、`M2`、`M3`、`M4`、`M5` |
| **當前實現** | 無專門針對 M1–M5 的無害端對端功能驗證腳本 |
| **能力缺口** | 尚無實際可執行證據證明工具鏈能在隔離容器內準確處理 6 類正向取證樣本與 4 類異常輸入負向樣本（特別是安全解壓限制與純 Python 離線 PCAP 解析） |
| **開發目標** | 在 `tests/manual/capability-v2-check.mts` 建立 `misc` 套件，以純合成無害樣本實測 M1–M5 確定性工具輸出並由獨立驗證器逐項比對 |
| **實現方式** | 於 `tests/manual/capability-v2-check.mts` 實作 6 正向＋4 負向（共 10 項主案例，嚴守安全解壓明確數值上限 `MAX_ARCHIVE_MEMBERS=64`、`MAX_MEMBER_BYTES=1 MiB`、`MAX_TOTAL_EXTRACTED_BYTES=4 MiB`、`MAX_NESTING_DEPTH=3`）：(1) 副檔名錯標為 `.txt` 的真實 PNG／ZIP（`file`＋Magic Bytes 識別）；(2) 3 層編碼（URL → Base64 → Hex）普通文本往返還原與 SHA-256 核對；(3) 2 層巢狀 ZIP/TAR.GZ 通過安全檢查後列出成員並提取；(4) 自建含合成 EXIF/註解之 JPEG/PNG 以 `exiftool` 與 `PIL` 提取並獨立核對；(5) 合成多行時序日誌解析並還原事件順序；(6) 以純 Python 構造含 Ethernet/IPv4/TCP/UDP/ICMP 封包（僅用保留網段 `192.0.2.x`）之標準 libpcap `.pcap`，由離線解析器統計各協定封包數與總位元組數並與獨立生成值比對；以及 4 項負向主案例：(7) 截斷損壞 ZIP/PNG（`ERR_CORRUPT_INPUT`）；(8) 非法 Base64/UTF-8 字串（`ERR_INVALID_ENCODING`）；(9) **安全歸檔邊界拒絕合集（6 組編號負向子案例，逐項獨立斷言精確拒絕碼）**：`9a` 路徑穿越 `../`（`ERR_PATH_TRAVERSAL`）、`9b` 巢狀深度 4 > 3（`ERR_MAX_DEPTH`）、`9c` 成員數 65 > 64（`ERR_MAX_MEMBERS`）、`9d` 單檔大小 > 1 MiB（`ERR_MAX_MEMBER_SIZE`）、`9e` 多檔累計解壓 > 4 MiB（每檔 `<= 1 MiB`，`ERR_MAX_TOTAL_SIZE`）、`9f` 連結與特殊檔拒絕（三類各自獨立構造與斷言：tar symlink 成員 `ERR_SYMLINK`、tar hardlink 成員 `ERR_HARDLINK`、tar FIFO 特殊檔成員 `ERR_SPECIAL_FILE`）；(10) 未知魔術頭二進位檔安全回報 `ERR_UNKNOWN_FORMAT` |
| **複用組件** | `ctf-tool-image:dev` 既有工具（`file`/`xxd`/`7z`/`exiftool`/`pngcheck`/`PIL`＋Python 標準庫） |
| **新增依賴** | 無（不新增 `tshark`/`scapy`） |
| **驗收方法** | **L1**：`capability-v2-check.mts --self-test`、`capability-v2-check.test.ts`（含零本機題名斷言）與 `repo-boundaries.test.ts`（保留 IP `192.0.2.x` 與合成主機）；**L2**：於宿主執行 `npx tsx tests/manual/capability-v2-check.mts --suite misc` 呼叫真實 `ctf-tool-image:dev`（`--network none`），全部 10 項主案例（含安全歸檔 6 項負向子案例）符合嚴格判準通過；**L3**：待用戶授權 |
| **不做範圍** | 不使用真實網路抓包、不包含真實隱私／憑證、不修改 `Dockerfile` 安裝額外套件 |
| **停止條件** | 6 正向＋4 負向樣本於真實容器內實測全過，獨立比對值 100% 吻合 |

---

### 2.3 MVP 3：Crypto 密碼學與數學計算能力（CR1–CR4）

#### Task `V2-C1`：建立 `crypto-mathematics-analysis` Skill 與三份 References

| 欄位 | 規格 |
| --- | --- |
| **Task ID** | `V2-C1` |
| **Capability ID** | `CR1`、`CR2`、`CR3`、`CR4` |
| **當前實現** | `product/skills/` 尚無 `crypto` 類別 Skill；`method-index.ts` 已支援 `crypto` 類別；`ctf-tool-image:dev` 已安裝 Python 大整數、`math`/`hashlib`/`hmac`、`sympy 1.12`、`gmpy2`、`z3`、`pycryptodome 4.7.0`、`cryptography 51.0.1`、`gp`、`openssl` |
| **能力缺口** | 缺乏結構化的密碼學基礎概念、數論計算邊界、標準測試向量核對與「問題表達 → 確定性程式計算 → 獨立數學驗證」工作指引 |
| **開發目標** | 建立職責清晰的 `crypto-mathematics-analysis` Skill（`category: crypto`），強化確定性計算與獨立數學反驗，不依賴模型心算 |
| **實現方式** | 新增 `product/skills/crypto-mathematics-analysis/SKILL.md`（≤ 6,144 B、≤ 120 行）及 3 份參考檔（各 `3,072–8,192 B`、合計 `<= 22,528 B`、統一 5 標題與 frontmatter `description`）：`cryptographic-primitives.md`（CR1＋CR3：編碼／Hash／對稱／非對稱／MAC／簽章與標準測試向量）、`number-theory-and-modular-arithmetic.md`（CR2：大整數、模運算、GCD／擴展 GCD、模逆元條件、質數、多項式、有限域與 `math`/`sympy`/`gmpy2`/`gp` 邊界）、`mathematical-computation-and-validation.md`（CR4：自然語言轉確定性程式、輸入前提檢查、獨立反驗與證據工件發布） |
| **複用組件** | `apps/launcher/src/method-index.ts`、`apps/launcher/src/control-service.ts`、現有 `job.run`/`artifact.publish` |
| **新增依賴** | 無（不引入 SageMath） |
| **驗收方法** | **L1**：納入 `method-index-and-prior-skills.test.ts` 與 `r36-refs-evidence-method-index.test.ts`，驗證發現、`category === 'crypto'`、容量、5 標題、衛生掃描、索引展開、單獨原生 `skill` 載入一次整送 3 檔、dispatch 指名單檔＋`remaining`，以及多 Skill 並送 24 KiB 共用上限與 `remaining`；**L2**：見 `V2-C2`；**L3**：待用戶授權 |
| **不做範圍** | 不新增 Crypto 專屬 Agent、不撰寫密碼破解／攻擊實戰或金鑰恢復指南、不引入 SageMath |
| **停止條件** | 4 份檔案落地且 L1 發現／投遞／容量／衛生測試 100% 通過 |

#### Task `V2-C2`：Crypto 離線 L2 獨立計算樣本、標準測試向量與負向驗證器

| 欄位 | 規格 |
| --- | --- |
| **Task ID** | `V2-C2` |
| **Capability ID** | `CR1`、`CR2`、`CR3`、`CR4` |
| **當前實現** | 無針對 CR1–CR4 的端對端標準測試向量與數學反驗套件 |
| **能力缺口** | 缺乏對 `sympy`/`gmpy2`/`pycryptodome`/`cryptography`/`hashlib`/`hmac` 在隔離容器內執行標準測試向量與非法數學參數處理的實測驗證證據 |
| **開發目標** | 在 `tests/manual/capability-v2-check.mts` 建立 `crypto` 套件，以公開標準向量、教學密鑰與非法參數實測 CR1–CR4 確定性計算與獨立數學反驗 |
| **實現方式** | 於 `tests/manual/capability-v2-check.mts` 實作 7 正向＋3 負向（共 10 項主案例）：(1) 大整數模冪表達式（`pow(a, e, n)` 與 `gmpy2.powmod` 雙引擎互驗）；(2) 最大公因數與貝祖係數驗證（`a*x + b*y == gcd(a, b)`）；(3) 模逆元計算與獨立反驗（`(a * inv) % m == 1`）；(4) NIST FIPS 180-4 標準 SHA-256（空字串與 `"abc"`）測試向量比對；(5) RFC 4231 Case 1 & 2 標準 HMAC-SHA256 測試向量比對；(6) 自生成教學密鑰之 AES-256-GCM 加解密往返與 RSA-PSS 簽章驗簽（`cryptography`／`pycryptodome`）；(7) `sympy` 質數檢測與有限域多項式驗證；以及 3 項負向主案例：(8) `gcd(a, m) != 1` 無模逆元正確識別拒絕（`ERR_NO_MOD_INVERSE`）；(9) 篡改 AES-GCM 標籤／密文驗證拒絕（`ERR_AUTH_TAG_INVALID`）；(10) 不合法金鑰長度或模數 `<= 0` 拒絕（`ERR_INVALID_PARAM`） |
| **複用組件** | `ctf-tool-image:dev` 既有 Python 密碼學與數學庫（`math`/`hashlib`/`hmac`/`sympy`/`gmpy2`/`cryptography`/`Crypto`） |
| **新增依賴** | 無 |
| **驗收方法** | **L1**：`capability-v2-check.mts --self-test`、`capability-v2-check.test.ts` 與 `repo-boundaries.test.ts`；**L2**：於宿主執行 `npx tsx tests/manual/capability-v2-check.mts --suite crypto` 呼叫真實 `ctf-tool-image:dev`（`--network none`），全部 10 項主案例符合嚴格正負判準通過；**L3**：待用戶授權 |
| **不做範圍** | 不測試弱金鑰攻擊、側信道破解或非標準漏洞利用腳本 |
| **停止條件** | 全部標準測試向量與數學反驗於真實容器內 100% 通過 |

---

### 2.4 MVP 4：跨領域能力集成與產品驗收

#### Task `V2-I1`：全庫 8-Skill 職責對齊、Method Index 與投遞契約整合（任務 A＋B）

| 欄位 | 規格 |
| --- | --- |
| **Task ID** | `V2-I1` |
| **Capability ID** | 跨領域知識發現與投遞整合（Web／Reverse／Misc／Crypto） |
| **當前實現** | `method-index-and-prior-skills.test.ts` 與 `r36-refs-evidence-method-index.test.ts` 鎖定 6 Skill 清單與計數 |
| **能力缺口** | 新增 `misc-forensics-analysis` 與 `crypto-mathematics-analysis` 後須更新契約測試鎖定精確 8 Skill 清單、驗證全庫 `method_index <= 6,144 B`（不調高上限）、驗證三類非 Web Skill 皆不影響既有 Web Skill 發現與投遞 |
| **開發目標** | 確保全庫 8 Skill 職責無重疊、無衝突、無過時工具引用、實測序列化 `method_index <= 6,144 B`（不調高上限），且三類非 Web Skill（`reverse`/`misc`/`crypto`）各自通過索引展開、單獨原生載入一次全送 3 檔、dispatch 指名單檔＋`remaining`，並驗證多 Skill 並送嚴守 24 KiB 共用上限與 `remaining`、以及 `peer` 觸發契約不受破壞 |
| **實現方式** | 精確更新既有契約斷言清單（不削弱其他任何斷言、完整保留 Suite C 6 項負向測試）：(1) `tests/contract/method-index-and-prior-skills.test.ts`——Suite A（L170–177）8-skill 精確清單與屬性、Suite B（L235／267／283／298／315）各角色投影計數由 6 更新為 8、Suite D（L446–453／466／507–530）納入 `misc-forensics-analysis` 與 `crypto-mathematics-analysis` 結構／容量／5 標題／衛生斷言、Suite D2（L561／568 起）擴充涵蓋 `reverse`/`misc`/`crypto` 三類別之 `expandedCategories`、單獨原生載入一次全送 3 檔、dispatch 指名單檔＋`remaining`，以及雙 Skill（`misc`＋`crypto`）並送嚴守 24 KiB 共用上限與 `remaining` 驗證；(2) `tests/contract/r36-refs-evidence-method-index.test.ts`（L517）補齊 `misc-forensics-analysis -> 'misc'` 與 `crypto-mathematics-analysis -> 'crypto'` 精確類別斷言 |
| **複用組件** | `apps/launcher/src/method-index.ts`、`apps/launcher/src/control-service.ts`、既有契約測試框架 |
| **新增依賴** | 無 |
| **驗收方法** | **L1**：`npx vitest run tests/contract/method-index-and-prior-skills.test.ts tests/contract/r36-refs-evidence-method-index.test.ts tests/contract/repo-boundaries.test.ts` 100% 通過；記錄實際 `method_index` 精確 UTF-8 位元組數；**L2／L3**：見 `V2-I2`／`V2-I3` |
| **不做範圍** | 不調高 `METHOD_INDEX_MAX_BYTES`（6,144 B）或 `SKILL_REFERENCES_MAX_BYTES`（24 KiB）、不引入 RAG 或新知識系統 |
| **停止條件** | 8 Skill 契約與容量斷言全過，既有 Web Skill 測試零回歸 |

#### Task `V2-I2`：四項跨領域無害組合任務離線 L2 驗證（任務 D）

| 欄位 | 規格 |
| --- | --- |
| **Task ID** | `V2-I2` |
| **Capability ID** | 跨領域組合分析（Reverse＋Misc／Forensics＋Crypto） |
| **當前實現** | 尚無跨領域無害組合任務驗證腳本 |
| **能力缺口** | 缺乏驗證多領域工具與分析流程協同產出獨立可核對報告的端對端 L2 證據 |
| **開發目標** | 在 `tests/manual/capability-v2-check.mts` 建立 `cross-domain` 套件，於真實 `ctf-tool-image:dev`（`--network none`）完成 4 項跨領域組合任務並由獨立核對器驗證結果與證據 Hash |
| **實現方式** | 實作 4 項完全自包含的合成離線任務：(1) ZIP 歸檔內含自編譯 C 程式 → 安全解包、識別 ELF 架構、執行並還原計算輸出；(2) 合成日誌內含多層編碼（URL → Base64 → Hex）紀錄 → 還原文本、核對 SHA-256 並重組事件時間線；(3) 自編譯 C 模運算計算程式 → 靜態提取常數／執行取得輸出，並由獨立 Python `pow(a, e, n)` 數學驗證器核對一致；(4) 自建含合成 EXIF 之 PNG＋巢狀歸檔＋純文字組合包 → 輸出含檔案類型、Hash、EXIF 欄位、成員清單與證據關聯之完整 JSON 報告並獨立核對 |
| **複用組件** | `ctf-tool-image:dev`、現有 Evidence／Artifact 證據 Hash 模型 |
| **新增依賴** | 無 |
| **驗收方法** | **L1**：`tests/contract/capability-v2-check.test.ts` 驗證腳本離線 `--self-test`、報告結構、安全歸檔守衛單測與顯式零本機題名斷言（不依賴 `repo-boundaries.test.ts:237-247`，後者專責保留 IP／合成主機／佔位旗標）；**L2**：於宿主執行 `npx tsx tests/manual/capability-v2-check.mts --suite all` 呼叫真實 `ctf-tool-image:dev`（涵蓋 `reverse` 6 ＋ `misc` 10 ＋ `crypto` 10 ＋ `cross-domain` 4 共 30 項主案例＋安全解壓 6 子案例）100% 通過；**L3**：待用戶授權 |
| **不做範圍** | 不含任何漏洞利用、攻擊鏈、真實憑證、遠端目標或自動呼叫真實模型 |
| **停止條件** | 4 項跨領域任務與 R/M/CR 全套於真實容器內 100% 通過且輸出可重現 JSON 報告 |

#### Task `V2-I3`：Tool Capability Inventory 整理、全套工程回歸與 L3 授權邊界（任務 C＋E＋F）

| 欄位 | 規格 |
| --- | --- |
| **Task ID** | `V2-I3` |
| **Capability ID** | 全域工程回歸、工具能力盤點與最終能力矩陣交付 |
| **當前實現** | `docker/tool-image/inventory.py` 宣告 49 個探測條目＋4 項 `needs_build`（本機 `ctf-tool-image:dev` 實測 `installed=49`）；既有 98 檔／1,430 測確定性測試紀錄全過 |
| **能力缺口** | 需整合 L2 實測結果形成最新 Tool Capability Inventory 與統一能力矩陣，並誠實標記 L3 未驗證邊界 |
| **開發目標** | 完成全量 L1 工程回歸（`typecheck`、`build`、`npm test` 含 `docs-lint` 與 `repo-boundaries`）與 L2 真實容器功能驗收，並將最新 Tool Capability Inventory、統一能力矩陣與 8 項結論回填本規格與 `docs/superpowers/README.md` |
| **實現方式** | 主控於派單 A／B 完成後獨立執行全部 L1＋L2 驗證命令、核對 `git diff` 零越界與零安全邊界放寬、同步文件；**任務 E（L3 DeepSeek V4.1 真實模型離線任務驗收）明確列為待用戶授權後執行** |
| **複用組件** | `npm run typecheck`、`npm run build`、`npm test`、`tests/manual/capability-v2-check.mts`、`docker/tool-image/inventory.py` |
| **新增依賴** | 無 |
| **驗收方法** | **L1**：`typecheck`、`build`、`npm test` 100% 通過、零放寬基線；**L2**：`capability-v2-check.mts --suite all` 全部正負樣本在真實 `ctf-tool-image:dev` 通過；**L3**：明確標記「尚未驗證，待用戶授權（固定 DeepSeek V4.1、無模型對照、4 類代表性離線任務各 1 次與預算上限）」 |
| **不做範圍** | 不在未授權下呼叫 DeepSeek V4.1、不重跑歷史 Web 題集、不宣稱歷史 Web 真實回歸已驗證 |
| **停止條件** | L1＋L2 全部通過、文件同步且 `docs-lint`／`repo-boundaries` 全綠、向用戶交付能力矩陣並申請 L3 授權 |

---

## 3. Phase 3 分流派單切分與檔案邊界

依 [多模型架構優化與實作開發工作流手册（GLM 回退版）](../../multi-model-arch-dev-workflow-glm.md) §2.2，Codex GPT 6.3 Astra Medium 審計放行後，嚴格固定按 **派單 B → 派單 A** 順序執行兩張檔案完全互斥的獨立派單（若 Opus 5.5 High 觸發安全攔截或服務中斷，依 §3.2 取消並確認零殘留後回退 Deepseek Harness GLM 5.4）：

| 派單 | 固定順序 | 負責範圍 | 檔案清單（嚴格互不重疊） | 該派單驗收命令（分階段邊界） |
| --- | --- | --- | --- | --- |
| **派單 B（知識資產先落地）** | 第 1 步（必先） | 新增 `misc-forensics-analysis`（4 檔）與 `crypto-mathematics-analysis`（4 檔），按需微調 `reverse-binary-analysis`（3 份參考檔檢核） | `product/skills/misc-forensics-analysis/SKILL.md`、`product/skills/misc-forensics-analysis/references/{file-format-and-encoding,archive-and-metadata-analysis,offline-log-and-pcap-analysis}.md`、`product/skills/crypto-mathematics-analysis/SKILL.md`、`product/skills/crypto-mathematics-analysis/references/{cryptographic-primitives,number-theory-and-modular-arithmetic,mathematical-computation-and-validation}.md`、以及（僅必要微調時）`product/skills/reverse-binary-analysis/references/*.md` | 執行檔案結構、frontmatter、雙向連結、單檔／合計位元組容量、統一 5 標題、衛生掃描、8-Skill `method_index` 實測序列化 `<= 6,144 B` 自檢，以及 `tests/contract/repo-boundaries.test.ts`（此時既有 6-Skill 契約測試尚未更新，屬預期未執行，待派單 A 同步更新） |
| **派單 A（契約整合＋L2 驗證器）** | 第 2 步（接續） | 更新 8-Skill 契約測試（`method-index`、`r36`），實作 `tests/manual/capability-v2-check.mts`（涵蓋 `reverse` 6、`misc` 10〔含安全歸檔 6 子案例〕、`crypto` 10、`cross-domain` 4 共 30 項主案例，由宿主 `tsx` 驅動 `ctf-tool-image:dev` `--network none` 實測）與離線契約測試 `tests/contract/capability-v2-check.test.ts` | `tests/contract/method-index-and-prior-skills.test.ts`、`tests/contract/r36-refs-evidence-method-index.test.ts`、`tests/manual/capability-v2-check.mts`、`tests/contract/capability-v2-check.test.ts` | 執行 `npm run typecheck`、`npm run build`、`npx vitest run`（含更新後 8-Skill 契約、`capability-v2-check.test.ts`、`repo-boundaries.test.ts`、`docs-lint.test.ts`）與 `npx tsx tests/manual/capability-v2-check.mts --self-test`（L1）；完成後由主控執行全套 `npm test` 與真實容器 `npx tsx tests/manual/capability-v2-check.mts --suite all`（L2） |

---

## 4. 實作與驗收紀錄

### 4.1 審計與分流實作紀錄

- **Step 2 唯讀設計審計（Codex GPT 6.3 Astra Medium）**：三輪審計（首審 5 項阻塞 → 複審閉合 4 項 → 終審確認安全解壓 `9a–9f` 編號子案例閉合）正式放行。
- **Phase 3 派單 B（Claude Opus 5.5 High，一次完成無攔截）**：
  - 新增 `product/skills/misc-forensics-analysis/`（`SKILL.md` 5,095 B ＋ 3 份參考檔 `file-format-and-encoding.md` 5,725 B、`archive-and-metadata-analysis.md` 6,580 B、`offline-log-and-pcap-analysis.md` 5,976 B，合計 18,281 B < 22 KiB）；
  - 新增 `product/skills/crypto-mathematics-analysis/`（`SKILL.md` 4,417 B ＋ 3 份參考檔 `cryptographic-primitives.md` 6,059 B、`number-theory-and-modular-arithmetic.md` 5,745 B、`mathematical-computation-and-validation.md` 5,535 B，合計 17,339 B < 22 KiB）；
  - 核對補強 `product/skills/reverse-binary-analysis/references/` 兩處（`bytecode-and-firmware-unpacking.md` 5,996 B、`cross-arch-dynamic-observation.md` 6,526 B，合計 18,815 B < 22 KiB）；
  - 全庫 **8 個 Skill** `method_index` Layer 1 全展開實測 **4,002 / 6,144 bytes**（餘裕 2,142 B，未調高上限）。
- **Phase 3 派單 A（Claude Opus 5.5 High，一次完成無攔截）**：
  - 更新 `tests/contract/method-index-and-prior-skills.test.ts`（8 Skill 清單、Suite B 5 處計數 6→8、Suite D 三非 Web 領域契約、Suite D2 三類展開／單獨載入／dispatch 指名＋`remaining`／`misc+crypto` 共用 24 KiB 上限實測 24,340 B 與 `peer` 契約不破，完整保留 Suite C）與 `tests/contract/r36-refs-evidence-method-index.test.ts`（L517）；
  - 新增 `tests/manual/capability-v2-check.mts`（30 項主案例＋`9a–9f` 6 組安全歸檔子案例＋宿主獨立解析核對器＋嚴格 7 類基礎設施錯誤 HARD FAIL 判準）與 `tests/contract/capability-v2-check.test.ts`（11 項 L1 契約與零本機題名斷言）。

### 4.2 主控獨立 L1 與 L2 驗收結果

| 驗收層級 | 命令／對象 | 結果 | 覆蓋範圍 |
| --- | --- | --- | --- |
| **L1 工程回歸** | `npm run typecheck`、`npm run build`、`npm test` | **通過（99 檔／1,449 測全過）** | 含 `method-index-and-prior-skills`（49）、`r36`（26）、`capability-v2-check.test.ts`（11）、`docs-lint`（9）、`repo-boundaries`（10）及全部既有 Web／Runtime／Workspace／Callback 測試，零基線放寬 |
| **L1 離線自檢** | `npx tsx tests/manual/capability-v2-check.mts --self-test --json` | **通過（44／44）** | `mode: "self-test-L1"`，驗證安全歸檔守衛、報告 6 欄校驗與負向誤判防護（不偽稱 L2） |
| **L2 真實容器實測** | `npx tsx tests/manual/capability-v2-check.mts --suite all --json` | **通過（30／30 主案例＋6／6 子案例，27s）** | 真實 `ctf-tool-image:dev`（`--network none --cap-drop ALL --security-opt no-new-privileges`），實測並以宿主獨立解析器交叉核對 **26 項工具**（`7z`、`PIL`、`binwalk`、`cfr`、`cryptography`、`exiftool`、`file`、`gcc`、`gmpy2`、`jar`、`java`、`javac`、`javap`、`nm`、`objdump`、`openssl`、`pngcheck`、`pycryptodome`、`python3`、`readelf`、`sha256sum`、`strace`、`strings`、`sympy`、`unzip`、`xxd`），容器全數清理無殘留 |
| **L3 真實模型分析** | DeepSeek V4.1 獨立離線代表任務 | **尚未驗證** | 須待用戶明確授權（對象、環境、模型／provider 與 token 預算） |

### 4.3 最新 Tool Capability Inventory（V2 實測分級）

| 領域 | 實測已通過 L2 功能驗證之工具 | 既有 `tool-image-check.mts` 已驗工具 | 已裝未做 V2 專項實測 | 未安裝／已知限制 |
| --- | --- | --- | --- | --- |
| **Reverse（R1–R4）** | `file`、`readelf`、`objdump`、`strings`、`nm`、`gcc`、`strace`、`javac`、`jar`、`javap`、`java`、`cfr`、`unzip`、`binwalk`、`python3` | `x86_64-linux-gnu-gcc`、`i686-linux-gnu-gcc`、`qemu-x86_64`、`qemu-i386`、`r2`、`gdb-multiarch`、`checksec`、`patchelf` | `jadx`、`apktool`、`ltrace` | `ghidra`、`dex2jar`、`smali`（`needs_build`） |
| **Misc／Forensics（M1–M5）** | `file`、`xxd`、`strings`、`sha256sum`、`unzip`、`7z`、`binwalk`、`exiftool`、`pngcheck`、`PIL`（10.2.0）、Python 標準庫（`struct` libpcap、`zipfile`/`tarfile` 安全解壓、`base64`/`urllib.parse`/`hashlib`） | `foremost`、`steghide`、`fls`（啟動檢查） | `zstd`/`xz`/`bzip2` 進階格式 | **`tshark`、`tcpdump`、`scapy`、`dpkt` 未安裝**；pcapng、IPv6 與加密流量解密屬已知限制 |
| **Crypto（CR1–CR4）** | Python 標準庫（大整數、`math`/`pow`/`hashlib`/`hmac`）、`sympy`（1.12）、`gmpy2`、`pycryptodome`（4.7.0）、`cryptography`（51.0.1）、`openssl` | `z3`、`gp`（PARI/GP）、`numpy`（啟動檢查） | `gp` 高階數論腳本、`z3` 求解 | `sagemath`（`needs_build`，依規格不引入） |

### 4.4 統一能力矩陣（最終交付）

| 能力領域 | 能力編號 | 實現狀態 | L1 | L2 | L3 | 已知限制 |
| --- | --- | --- | --- | --- | --- | --- |
| **Reverse** | `R1`（格式與架構識別） | 既有 Skill 複用＋新增驗證 | 通過 | 通過（`rev-01`、`rev-06`） | 未驗證 | PE／Mach-O 僅靠知識與 `file` 覆蓋，未做非 ELF 實編樣本 |
| **Reverse** | `R2`（靜態程式分析） | 既有 Skill 複用＋新增驗證 | 通過 | 通過（`rev-02`、`xdom-03`） | 未驗證 | 無 Ghidra 反編譯器（僅 `objdump`/`r2`） |
| **Reverse** | `R3`（位元組碼與歸檔分析） | 既有 Skill 微調＋新增驗證 | 通過 | 通過（`rev-03`、`rev-04`、`xdom-01`） | 未驗證 | `.pyc`／APK 未納入本批實測，留存於既有知識指引 |
| **Reverse** | `R4`（本地動態觀察） | 既有 Skill 微調＋新增驗證 | 通過 | 通過（`rev-05`；跨架構見既有 `tool-image-check.mts`） | 未驗證 | 限無害本地程式，不含反除錯／保護繞過 |
| **Misc／Forensics** | `M1`（檔案真型與結構） | 新增 Skill＋新增驗證 | 通過 | 通過（`misc-01`、`misc-07`、`misc-10`、`xdom-04`） | 未驗證 | 未知魔術頭安全回報 `ERR_UNKNOWN_FORMAT` |
| **Misc／Forensics** | `M2`（多層編碼與轉換） | 新增 Skill＋新增驗證 | 通過 | 通過（`misc-02`、`misc-08`、`xdom-02`） | 未驗證 | 區分編碼／壓縮／加密／Hash，不猜密鑰 |
| **Misc／Forensics** | `M3`（安全歸檔與巢狀解壓） | 新增 Skill＋新增驗證 | 通過 | 通過（`misc-03`、`misc-09` 含 `9a–9f` 6 子案例） | 未驗證 | 硬性上限：64 成員／1 MiB 單檔／4 MiB 累計／深度 3 |
| **Misc／Forensics** | `M4`（圖片與元數據分析） | 新增 Skill＋新增驗證 | 通過 | 通過（`misc-04`、`xdom-04`） | 未驗證 | 僅限標準 PNG／JPEG 結構與 EXIF／tEXt |
| **Misc／Forensics** | `M5`（離線日誌與 PCAP 取證） | 新增 Skill＋新增驗證 | 通過 | 通過（`misc-05`、`misc-06`、`xdom-02`） | 未驗證 | 無 `tshark`/`scapy`；L2 實測標準 libpcap，pcapng／串流重組／解密未覆蓋 |
| **Crypto** | `CR1`（密碼學原語與認證） | 新增 Skill＋新增驗證 | 通過 | 通過（`crypto-06`、`crypto-09`） | 未驗證 | 僅限教學參數與標準驗證，不建置破解工具 |
| **Crypto** | `CR2`（大整數與數論計算） | 新增 Skill＋新增驗證 | 通過 | 通過（`crypto-01`、`crypto-02`、`crypto-03`、`crypto-07`） | 未驗證 | 無 SageMath；複雜格規約或高階代數結構受限 |
| **Crypto** | `CR3`（標準演算法測試向量） | 新增 Skill＋新增驗證 | 通過 | 通過（`crypto-04`、`crypto-05`、`crypto-06`） | 未驗證 | 覆蓋 FIPS 180-4 SHA-256、RFC 4231 HMAC、AES-GCM、RSA-PSS |
| **Crypto** | `CR4`（確定性計算與獨立反驗） | 新增 Skill＋新增驗證 | 通過 | 通過（`crypto-08`、`crypto-10`、`xdom-03`） | 未驗證 | 要求以獨立數學關係或雙引擎反驗，不以 LLM 心算為準 |
| **Web（既有基線）** | Web 既有 Skill 與契約 | 零更動複用 | 通過（零回歸） | 既有契約通過 | 歷史 Web 真實回歸未驗證 | V2 未重跑歷史 Web 題集 |
