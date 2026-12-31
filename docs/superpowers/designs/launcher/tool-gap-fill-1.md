---
spec_schema_version: 1
id: tool-gap-fill-1
title: "解題工具映像缺口補齊（第一輪）：純離線反序列化產生與串流檢視工具集"
domain: launcher
status: implemented
implementation: done
verification: passed
depends_on: [ctf-technique-gap-fill-2]
code_refs:
  - docker/tool-image/Dockerfile
  - docker/tool-image/inventory.py
  - docker/tool-image/fetch-maven-lock.py
  - docker/tool-image/maven-locks/marshalsec.lock
  - tests/manual/tool-image-check.mts
  - tests/tools/tool-inventory.test.ts
  - product/skills/web-exploitation/references/deserialization-and-chains.md
  - tests/manual/web-coverage.json
  - tests/manual/web-coverage-patt.json
  - tests/manual/ctf-technique-coverage.json
  - tests/tools/coverage.test.ts
  - docs/capability-coverage.md
test_refs:
  - tests/tools/tool-inventory.test.ts
  - tests/tools/coverage.test.ts
  - tests/tools/product-assets.test.ts
  - tests/manual/tool-image-check.mts
created_at: "2026-12-31T14:05:00+09:00"
updated_at: "2026-12-31T18:00:00+09:00"
---

# 解題工具映像缺口補齊（第一輪）：純離線反序列化產生與串流檢視工具集

基準 HEAD：`01bced96`（乾淨工作區，含 `ctf-technique-gap-fill-1` 與 `ctf-technique-gap-fill-2` 已落地之知識與覆蓋矩陣）。

> **實碼核實摘要**：
> - `docker/tool-image/Dockerfile` 以 `ubuntu:24.04@sha256:9c7f200c...`（x86_64）為底，已預裝 OpenJDK 8／17／21（預設 21）、Maven、PHP 8.3 CLI（`php-cli`/`mbstring`/`xml`/`sqlite3`/`zip`）、`cfr`、`jadx` 與 Python 套件；目前 `inventory.py` 共定義 49 項 `TOOLS`、4 項 `NEEDS_BUILD`、5 項可選 QEMU emulators。
> - 工具容器由 `ToolContainers`（`apps/launcher/src/job-tools.ts:160-245`）啟動，在 `apps/launcher/src/launch.ts:61` 預設以 **`--network none`**、`--cap-drop ALL`、`--security-opt no-new-privileges`、非 root 執行；所有對授權目標的 HTTP 通訊皆走宿主端 `apps/launcher/src/http-tools.ts`（`ctf_http_request`／`ctf_http_batch`），帶外回連走宿主端 `ctf_callback_*`。
> - 兩輪知識補齊後，三份覆蓋矩陣中帶題目權重的知識缺口已全數歸零（`challengeKnowledge`: `21/21`、`21/21`、`17/17`）；當前阻止「三層齊全」的唯一剩餘瓶頸是工具層（`tool: 0`）。

---

## 需求範圍、判據與分級

### 使用者／派單原始目標與約束

依據 `npx tsx scripts/coverage.ts <matrix>` 呈現之「工具足夠」缺口，完成第一輪工具缺口補齊的離線工程方案設計，回答以下六項核心問題：

1. 工具選型、對應缺口與矩陣 id、第一輪排序依據（題目加權與可重現性），以及明確的 Non-Goals。
2. 各工具的來源 URL、版本／commit、SHA-256 固定方式、授權條款、是否需建置、離線可用性、大小估計與 JDK 版本相容性（**硬規則：不允許建置期未固定版本的下載**）；並對 `ysoserial`（及 fork）、`marshalsec`、`phpggc`、HTTP/2 單封包方案（`nghttp2-client`/`h2load`、Python `h2`/`hyperframe` 或自寫 helper 歸屬位置）、爆破／字典方案逐一評估。
3. 工具映像改動（`Dockerfile` 分層、`inventory.py` 新增項、`tests/manual/tool-image-check.mts` 新檢查、建置與驗證步驟、`tests/tools/` 斷言更新清單）。
4. 產品知識／路由同步範圍（核實「映像無 ysoserial」實際出處、`deserialization-and-chains.md`／`race-condition.md`／`auth-and-account-flows.md` 工具邊界段落、覆蓋矩陣 `tool: 0→1` 與 `coverage.test.ts` 基準上調），以及 `product/` 與 `docker/`／`apps/`／`tests/` 的派單切分。
5. 風險分級與前後審計要求、無模型驗證計畫與 Non-Goals。
6. 供應鏈與架構風險：下載來源可用性、授權、映像大小、工具是否該進產品映像、對既有 run 再現性的影響（映像 id 記錄）。

約束條件：
- 本設計階段為唯讀離線工程設計：不呼叫真實模型、不連線題目、不啟動容器或建置映像、不讀憑證或 `.env`、不修改任何既有檔案、不 commit。
- 通用方法、工具清單與測試固定資料不得包含任何題名、旗標、端點或單題解法。
- 嚴守架構不變條件：容器維持 `--network none`、非 root、零 capability、不旁路宿主 HTTP／callback／預算邊界。

### 通過判據

- **明定判據**（源自派單要求）：
  1. 選定的第一輪工具皆能以不可變來源與 SHA-256 固定（**建置期零未固定版本下載**），並在 `--network none` 工具容器內純離線運行。
  2. `Dockerfile` 維持每能力一層 `RUN`（建置期依賴隔離於 multi-stage builder，不殘留至最終映像）；`inventory.py` 與 `tests/tools/tool-inventory.test.ts` 同步更新且 `summary` 維持 `< 1500` UTF-16 code units。
  3. `tests/manual/tool-image-check.mts` 新增無模型、無害樣本的功能檢查（經 `JobManager` 容器路徑），確認每個新工具在無網容器內可真實運作並通過 `inspectToolImage` 雜湊核對。
  4. 產品資產與覆蓋矩陣只在映像實際建置並通過 `tool-image-check.mts` 後才同步更新；`product/` 與 `docker/`／`tests/` 嚴格分單派發；通過 `npm run check` 與 `tests/tools/product-assets.test.ts`。
- **推導判據**（源自實碼契約與架構不變量）：
  1. `ysoserial` 與 `marshalsec` 在預設 OpenJDK 21 映像內透過 OpenJDK 8 wrapper 執行，不因 JEP 403 強封裝而直接拋 `InaccessibleObjectException`；`phpggc` 透過 `-d phar.readonly=0` wrapper 執行，不修改全域 `php.ini` 即可離線生成 PHAR。
  2. `tests/tools/tool-inventory.test.ts` 既有的舊版 inventory 向下相容測試（缺少新欄位／缺少 `summary` 時之 `formatToolSummary`）全部保留並通過。
  3. `product/skills/web-exploitation/references/deserialization-and-chains.md` 更新後總長維持 `< MAX_SKILL_REFERENCE_BYTES`（`20,480` bytes，目前 `16,411` B，更新後目標 `<= 18,500` B）。
  4. 容器 `--network none` 下無法真正觸達目標的缺口（`race-conditions`／`race-condition`／`generic-race-condition-exploit`、`authentication`／`brute-force-rate-limit`、`hidden-parameters`、`java-jndi-jdbc-multistage`、`generic-insecure-randomness-credentials`）其矩陣 `tool` 欄位**一律維持 `0`**，絕不虛報。

---

## Step 0：根源審查

### 1. 現象（當前 HEAD `01bced96` 實測）

執行 `npx tsx scripts/coverage.ts` 核實三份覆蓋矩陣的剩餘 `tool: 0` 缺口：

| 矩陣 | 當前 `tooled` | 當前 `fullyCovered` | 當前 `challengeFull` | 全部 `tool: 0` 主題（依題目權重排序） |
| --- | ---: | ---: | ---: | --- |
| `web-coverage.json` | 28/31 (90%) | 13/31 (42%) | 6/21 | `insecure-deserialization`×8、`race-conditions`×3、`authentication`×2 |
| `web-coverage-patt.json` | 55/59 (93%) | 17/59 (29%) | 7/21 | `insecure-deserialization`×8、`race-condition`×3、`brute-force-rate-limit`×1、`hidden-parameters`×0 |
| `ctf-technique-coverage.json` | 27/34 (79%) | 12/34 (35%) | 5/17 | `java-native-deser-gadgets`×8、`java-nonstandard-serializers`×8、`java-filtered-deser-secondary-primitives`×8、`generic-race-condition-exploit`×3、`java-jndi-jdbc-multistage`×0、`php-unserialize-phar`×0、`generic-insecure-randomness-credentials`×0 |

- **實碼落點**：
  - `docker/tool-image/Dockerfile`（97 行）與 `docker/tool-image/inventory.py`（223 行）：Web 層只包含 JDK 8/17/21、Maven、PHP CLI、`cfr`、`jadx` 與通用 Python 編碼庫，沒有任何反序列化 payload 產生器或序列化串流編修器。
  - `apps/launcher/src/job-tools.ts:240` 與 `apps/launcher/src/launch.ts:61`：工具容器固定 `--network none`；對目標網路請求僅經宿主 `apps/launcher/src/http-tools.ts`（`node:http`/`node:https` 獨立 HTTP/1.1 連線，無 HTTP/2 多路復用或 last-byte sync）。
  - `tests/manual/web-coverage.json:338`、`tests/manual/ctf-technique-coverage.json:21, 179`：備註明示缺 `ysoserial`／`phpggc`；`product/skills/web-exploitation/references/race-condition.md:25` 與 `auth-and-account-flows.md:25` 則明示無單封包對齊與爆破工具。

### 2. 引入來源

- `c078c7e5`（`feat(launcher): run jobs in per-session containers of a solver tool image`）：奠定 `--network none` 每會話容器隔離與 `/opt/ctf-tools/inventory.json` 契約（設計原檔 `01dc0cae:docs/superpowers/specs/2026-11-21-design-v1-tool-image-and-architecture.md`）。
- `448a02ec`（`feat(tool-image): implement web offline layer, scheme-B dep prefetch, and statement sanitization`）：補齊多版 JDK、Maven、PHP CLI、`cfr`、`jadx` 與預取機制，刻意尚未引入專用 exploit 產生器。
- 2026-12-30／31 引入四份覆蓋矩陣與兩輪知識補齊後，知識層的題目加權缺口歸零；工具層缺口與路由缺口同為剩餘瓶頸，本輪只鎖定反序列化工具缺口（路由缺口如 `command-injection`、`path-traversal`、`idor`、`access-control` 等列為平行瓶頸，審計 NB-2）。

### 3. 當時理由與前提

- 早期 Web 離線層聚焦「通用編譯／反編譯與基礎 runtime」，假設模型可透過多版 JDK、`javac`、預取的 Maven 依賴與 PHP CLI 手工撰寫序列化 payload。
- 工具容器強制 `--network none` 是隔離與授權邊界的核心防線：確保所有目標流量必經宿主 `http-tools.ts`（origin scope、DNS pinning、HTTP 預算、去敏），且防止不可信附件／工具容器私自外連。

### 4. 前提現況與變化

1. **反序列化工具前提已過期**：
   - 三份矩陣中 `insecure-deserialization` 與 Java 反序列化三葉的題目權重皆高達 **×8**（對應匿名題目鍵 `c04`–`c07`、`c11`–`c13`、`c16`），且 `2026-12-29` 能力落差分析顯示，反序列化與多段鏈題目常因反覆靜態分析與枚舉（反編譯、`javap`、`grep`、解壓與類別掃描）而在中段用完 `maxToolJobs`（64 為該批 run 的設定值，非程式預設；審計 NB-3）。
   - 現有映像已預裝 OpenJDK 8/17/21 與 PHP 8.3 CLI，補入純離線的反序列化產生器與串流檢視器完全不違背 `--network none`，且能把 payload 產生從多回合手寫壓縮為單次離線 job 輸出（搭配 `ctf_http_request` 的 `body_path`，上限 2 MiB）。
2. **網路傳輸類工具的隔離前提仍然成立（不可旁路）**：
   - HTTP/2 單封包並發（`race-conditions`×3）與線上爆破／參數掃描（`authentication`×2、`brute-force-rate-limit`×1、`hidden-parameters`×0）及 JNDI 主動監聽伺服器（`java-jndi-jdbc-multistage`×0）都**需要與授權目標建立網路連線**。
   - 在 `--network none` 工具容器內安裝 `nghttp2-client`/`h2load`、Python `h2`、`ffuf` 或使用 `marshalsec` 的 `LDAPRefServer`，**根本無法觸及目標**；若為此放寬容器網路則直接破壞核心安全不變條件。此類缺口歸屬宿主傳輸層（`http-tools.ts`／`callback/`），不屬工具映像職責。

### 5. 補丁史

`c078c7e5` → `2d53ab5c`（Rust 固定 SHA-256）→ `448a02ec`（Web 離線層、`cfr`/`jadx` 固定 SHA-256、`dep-prefetch`）→ `b340a510`（x86_64 適配與 `nofile` ulimit）→ `83d3e06c`（可選 QEMU emulators 盤點）。歷史演進均遵循單一能力分層、SHA-256 固定與無網容器契約，未在工具缺口上疊加旁路補丁。

### 6. 替代方案比較與殘留風險

| 方案 | 內容 | 原防線承接與代價 | 結論 |
| --- | --- | --- | --- |
| **A. 局部擴充工具映像（純離線反序列化工具集）** | 在 `docker/tool-image` 以確定性離線建置＋SHA-256 固定納入 4 個純離線反序列化工具（`ysoserial`、`marshalsec`、`SerializationDumper`、`phpggc`）；網路類缺口歸位宿主層另案處理 | 完全保留 `--network none`、零能力與預算防線；映像僅增 ~80–105 MB；`tool-inventory.test.ts` 與 `tool-image-check.mts` 同步擴充 | **選定** |
| **B. 全缺口一次進容器（含 `h2load`/`h2`/`ffuf`/字典，或放寬容器網路）** | 一次把 HTTP/2 客戶端與爆破字典塞進容器，甚至開通容器出網 | 若維持 `--network none` 則網路工具完全無效（虛報 `tool: 1`）；若放寬容器網路則摧毀 origin scope、DNS pinning 與預算計帳；大型字典增加數百 MB 與授權風險 | **棄用** |
| **C. 維持現狀（全靠手寫＋`dep-prefetch`）** | 不改工具映像，依賴模型手寫 Java/PHP 序列化程式 | 8 道反序列化題持續承受手寫 gadget 錯誤與 job 額度消耗，覆蓋矩陣 `tool: 0` 缺口零改善 | **棄用** |

**選定方案即使完全照做，原問題仍會在以下情況發生**：
1. 目標使用自訂業務類別、較新／冷門非標準序列化器（如特定版 Apache Fury）或嚴格 `ObjectInputFilter` 白名單，預設產生器無現成鏈，仍需結合 `cfr`/`jadx`/`javap`、`SerializationDumper` 與 `/opt/ctf-deps/maven` 手工構造。
2. 目標跑在 JDK 17/21 強封裝環境時，部分仰賴反射內部欄位的預設 gadget 會在目標端失敗（即使產生端用 JDK 8 成功產出位元組）。
3. 真實模型未必主動讀 `inventory.json` 或可能誤把 `marshalsec` 當成對外監聽服務；真實採用率與解題效益須由另行授權的真實 run 驗證，不可由離線檢查推定。
4. `race-conditions`（×3）、`authentication`（×2）、`java-jndi-jdbc-multistage` 仍維持 `tool: 0`，須待宿主 HTTP 單封包專題與後續規劃接手。

### Step 0 根源類別

- **反序列化工具缺口**：**前提過期**（早期「僅靠通用 JDK/PHP 手寫即足」的前提已不符高權重實況，且映像已具備無網運行專用離線產生器的完整基底 → 擴充工具映像並同步更新測試與文件）。
- **HTTP/2 單封包、線上爆破／字典與 JNDI 動態監聽缺口**：**外部缺口（架構隔離邊界）**（受工具容器 `--network none` 不變條件約束，不在工具映像側旁路，留待宿主受管傳輸層獨立設計）。

---

## 不可破壞的架構不變條件

1. **工具容器永遠無網與最小權限**：`ToolContainers` 維持 `--network none`、`--cap-drop ALL`、`--security-opt no-new-privileges`、非 root 執行與既有資源上限（`2g` RAM、`2` CPU、`256` pids、`nofile=65536`）。
2. **建置期零未固定版本下載**：`Dockerfile` 新增的任何外部下載均須綁定不可變 URL（固定 release tag 或 40 位完整 commit SHA 或固定版本的 Maven Central 路徑）並經 `sha256sum -c -` 強制驗證；禁止在建置階段執行連網的 `mvn package`、`git clone`（未檢驗雜湊）、`composer install` 或未鎖版本／雜湊的 `pip install`。
3. **宿主綁定身分與狀態**：映像仍以不可變 `image.id`（`sha256:...`）啟動並寫入 `evidence/tool-image.json`；工具僅寫入會話 `work/`，由模型經 `ctf_http_request`（`body_path`／`body_base64`）發送至授權目標。
4. **檔案與摘要界線**：`inventory.py` 的 `summary` 維持 `< 1500` UTF-16 code units；`product/` 參考檔維持 `< 20,480` B 且不得含題名、旗標、端點或單題解法；工具二進位只進 `docker/tool-image`，絕不進入 `product/` 或宿主產品套件。
5. **評分誠實原則**：覆蓋矩陣只在工具實際落地且通過 `tool-image-check.mts` 後才把對應主題的 `tool` 由 `0` 改為 `1`；無效或未涵蓋主題一律維持 `0`。

---

## 1. 第一輪工具選型、缺口對應與 Non-Goals

### 1.1 排序依據（題目加權 × 離線可重現性 × 隔離合規性）

| 缺口族群 | 跨矩陣加權 | 容器 `--network none` 離線有效？ | 供應鏈可固定性 | 本輪決策 |
| --- | --- | :---: | :---: | --- |
| Java 原生與非標準序列化＋過濾串流檢視 | **×8**（橫跨三份矩陣 5 個 id） | **是**（純離線生成與編修二進位／JSON／YAML） | **高**（官方 commit + Maven lockfile SHA-256 / 官方 Release JAR） | **第一輪納入** |
| PHP 反序列化與 PHAR 生成 | ×0（但與 `insecure-deserialization`×8 同屬反序列化族群） | **是**（純 PHP CLI 離線生成） | **極高**（單一官方 commit tarball + SHA-256，~1.5 MB，零建置） | **第一輪納入** |
| HTTP/2 單封包／last-byte sync 並發 | ×3 | **否**（必須經宿主對授權目標發封包） | N/A（屬宿主 `http-tools.ts` 傳輸層變更） | **延後（獨立宿主專題）** |
| 線上爆破／字典／隱藏參數掃描 | ×2（`authentication`）／×1（`brute-force-rate-limit`）／×0 | **否**（無網容器不可連目標；與 HTTP 預算原則衝突） | 低（大型字典龐大、授權混雜） | **Non-Goal / 延後** |
| JNDI/LDAP/RMI 動態互動伺服器 | ×0 | **否**（無網容器不可被目標連入；宿主 callback 為靜態回應） | N/A（屬宿主 `callback/` 能力邊界） | **Non-Goal（僅留離線序列化）** |
| 弱亂數／憑證預測專用工具 | ×0（`k=0`） | 視演算法而定（既有 Python `z3`/`sympy`/`gmpy2` 已覆蓋多數數學推導） | 待知識層定型後評估 | **Non-Goal** |

### 1.2 第一輪選定工具清單（共 4 項）

| # | 工具入口（`/usr/local/bin/`） | 對應缺口與矩陣 id | 核心能力與離線用法 |
| --- | --- | --- | --- |
| 1 | `ysoserial` | `web-coverage`: `insecure-deserialization`×8<br>`web-coverage-patt`: `insecure-deserialization`×8<br>`ctf-technique-coverage`: `java-native-deser-gadgets`×8、`java-filtered-deser-secondary-primitives`×8 | 離線產生標準 Java `ObjectInputStream` gadget 鏈（`URLDNS`、`CommonsCollections1-7`、`CommonsBeanutils1`、`Spring1/2`、`Groovy1`、`ROME`、`C3P0`、`Jdk7u21`、`JRMPClient` 等），輸出至 `work/*.ser` 供直接送出或作次級反序列化內層 bytes。 |
| 2 | `marshalsec` | `web-coverage`: `insecure-deserialization`×8<br>`web-coverage-patt`: `insecure-deserialization`×8<br>`ctf-technique-coverage`: `java-nonstandard-serializers`×8 | **僅作離線序列化 payload 產生器**：支援 `Hessian`、`Hessian2`、`Kryo`、`KryoAltStrategy`、`XStream`、`Jackson`、`Fastjson`、`YAML`（SnakeYAML）、`JsonIO`、`Castor`、`Red5`、`BlazeDSAMF*`、`SpringPropertyPathFactory` 等；不使用其需開埠監聽的 `LDAPRefServer`/`RMI*` 伺服器功能。 |
| 3 | `serialization-dumper` | `ctf-technique-coverage`: `java-filtered-deser-secondary-primitives`×8、`java-native-deser-gadgets`×8 | 解析原始 Java 序列化串流（`AC ED 00 05`）為人類可讀結構樹（`-f` / hex），並支援 `-r` 反向重編譯修改後的結構樹為合法二進位串流——解決黑名單繞過、包裝類（`SignedObject` 等）欄位替換、`serialVersionUID` 核對與非標準序列化流除錯。 |
| 4 | `phpggc` | `web-coverage`: `insecure-deserialization`×8<br>`web-coverage-patt`: `insecure-deserialization`×8<br>`ctf-technique-coverage`: `php-unserialize-phar`×0 | 離線產生主流 PHP 框架／元件（Laravel、Symfony、Monolog、Guzzle、ThinkPHP、Yii、WordPress 等）POP 鏈與 `-p phar`/`tar`/`zip` polyglot PHAR 檔案；wrapper 預設帶 `-d phar.readonly=0`。 |

### 1.3 覆蓋矩陣預期變化（限映像建置與 `tool-image-check` 通過後更新）

| 矩陣 | 轉為 `tool: 1` 的主題 id | 維持 `tool: 0` 的主題 id | `tooled` 變化 | `fullyCovered` 變化 | `challengeFull` 變化 |
| --- | --- | --- | --- | --- | --- |
| `web-coverage.json` | `insecure-deserialization` | `race-conditions`、`authentication` | 28 → **29** / 31 | 13 → **14** / 31 | 6 → **14** / 21（`c04`–`c07`,`c11`–`c13`,`c16` 共 +8） |
| `web-coverage-patt.json` | `insecure-deserialization` | `race-condition`、`brute-force-rate-limit`、`hidden-parameters` | 55 → **56** / 59 | 17 → **18** / 59 | 7 → **15** / 21（+8） |
| `ctf-technique-coverage.json` | `java-native-deser-gadgets`、`java-nonstandard-serializers`、`java-filtered-deser-secondary-primitives`、`php-unserialize-phar` | `generic-race-condition-exploit`、`java-jndi-jdbc-multistage`、`generic-insecure-randomness-credentials` | 27 → **31** / 34 | 12 → **16** / 34 | 5 → **13** / 17（+8） |

> 說明：`java-jndi-jdbc-multistage` 嚴格維持 `tool: 0`，因為多段 JNDI/LDAP/RMI 動態互動伺服器超出 `--network none` 工具容器與靜態 `ctf_callback_create` 能力邊界，不因加入 `marshalsec` 而虛報。

---

## 2. 各工具取得、固定策略與候選方案評估

### 2.1 第一輪選定四工具之供應鏈規格

> **雜湊佔位紀律**：本階段為純離線設計，不連網抓取檔案，絕不編造或推測 SHA-256。下表 `PIN_AT_BUILD` 欄位須於取得 A 級網路授權後，在鎖定步驟中自官方上游計算並寫入 `Dockerfile` `ARG` 與 `maven-locks/*.lock`，再經審計核對提交前差異。

| 屬性 | `ysoserial` | `marshalsec` | `SerializationDumper` | `phpggc` |
| --- | --- | --- | --- | --- |
| **上游倉庫** | `https://github.com/frohoff/ysoserial` | `https://github.com/mbechler/marshalsec` | `https://github.com/NickstaDB/SerializationDumper` | `https://github.com/ambionics/phpggc` |
| **授權條款** | MIT | MIT | MIT | Apache-2.0 |
| **上游發布現況** | 無近期官方不可變 Release JAR（早期依賴 JitPack 浮動快照） | 無官方 GitHub Releases，須由原始碼以 Maven 建置 | 官方 GitHub Releases 提供單一預編譯 JAR（`v1.14`） | 無 GitHub Releases／tags，主分支即純 PHP 腳本 |
| **來源 URL 與版本固定** | `https://github.com/frohoff/ysoserial/archive/<40-hex-commit-sha>.tar.gz` | `https://github.com/mbechler/marshalsec/archive/<40-hex-commit-sha>.tar.gz` | `https://github.com/NickstaDB/SerializationDumper/releases/download/v1.14/SerializationDumper-v1.14.jar` | `https://github.com/ambionics/phpggc/archive/<40-hex-commit-sha>.tar.gz` |
| **SHA-256 固定方式** | 原始碼 tarball `ARG YSOSERIAL_SRC_SHA256` ＋ `maven-locks/ysoserial.lock` 逐檔 SHA-256（全為不可變 Maven Central 正式版本） | 原始碼 tarball `ARG MARSHALSEC_SRC_SHA256` ＋ `maven-locks/marshalsec.lock` 逐檔 SHA-256 | `ARG SERIALIZATION_DUMPER_SHA256` 單檔 `sha256sum -c -`；授權文字另由 `https://raw.githubusercontent.com/NickstaDB/SerializationDumper/<40-hex-commit>/LICENSE`（`ARG SERIALIZATION_DUMPER_COMMIT`、`ARG SERIALIZATION_DUMPER_LICENSE_SHA256`）固定取得（審計 BLK-3） | `ARG PHPGGC_SHA256` 單檔 `sha256sum -c -`（`LICENSE` 隨 tarball 取得） |
| **建置方式** | **Multi-stage builder 離線編譯**：`fetch-maven-lock.py` 依 lockfile 下載並校驗所有工件至 `/tmp/m2-repo`，再以 JDK 8 執行 `mvn -o -Dmaven.repo.local=/tmp/m2-repo package -DskipTests`，僅 `COPY --from=deser-builder` 單一 fat JAR 至最終映像 | **同左**：共用同一 `deser-builder` 階段，以 JDK 8 執行 `mvn -o -Dmaven.repo.local=/tmp/m2-repo package -DskipTests`，僅複製 `marshalsec-*-all.jar` 至最終映像 | **免建置**（直接下載官方預編譯 JAR 並校驗） | **免建置**（無需 Composer；直接解壓純 PHP 原始碼至 `/opt/ctf-tools/phpggc`） |
| **離線可用性** | 100% 離線（fat JAR 自帶全部依賴） | 100% 離線（fat JAR 自帶全部序列化庫依賴；僅限離線 payload 產生，不使用監聽類） | 100% 離線 | 100% 離線（僅依賴已預裝的 `php-cli`、`phar` 內建擴充、`php-mbstring`/`zip`） |
| **最終映像增量大小估計** | ~50–60 MB（單一 shaded fat JAR） | ~25–35 MB（單一 shaded fat JAR） | ~0.07 MB（~70 KB） | ~1.5–2.5 MB（純 PHP 檔案） |
| **JDK／Runtime 相容性** | **關鍵**：在 JDK 17/21 直接跑會遇 JEP 403 強封裝 `InaccessibleObjectException`；wrapper **預設鎖定 `/usr/lib/jvm/java-8-openjdk-amd64/bin/java`**（允許環境變數 `YSOSERIAL_JAVA` 覆寫） | **關鍵**：專案目標為 Java 8（`maven.compiler.source/target=1.8`）；建置與執行 wrapper 皆**預設鎖定 JDK 8**（允許 `MARSHALSEC_JAVA` 覆寫） | 純位元組解析器，無內部反射依賴；使用映像預設 `java`（OpenJDK 21）即可穩定運行，亦相容 JDK 8/17 | 與 Ubuntu 24.04 的 PHP 8.3 CLI 相容；wrapper 預設帶 `php -d phar.readonly=0` 使 `-p phar` 開箱即用，不改全域 `php.ini` |

### 2.2 「建置期零未固定下載」的 Lockfile-Pinned Offline Maven Build 機制

為何禁止在 `Dockerfile` 中直接跑 `mvn clean package -DskipTests`？因為 Maven 會在建置期連網解析 `maven-metadata.xml`、外掛預設版本與傳遞依賴，繞過 SHA-256 校驗，違反本倉供應鏈規則。

**確定性離線建置流程**（僅在 `deser-builder` stage 執行，不留痕於最終 runtime stage）：
1. **離線鎖定檔格式**（`docker/tool-image/maven-locks/<tool>.lock`）：每行固定 `<sha256>  <maven-central-relative-path>`（例如 `a1b2...  org/apache/commons/commons-collections4/4.0/commons-collections4-4.0.jar`），同時包含 `.pom` 與 `.jar` 與所有建置期 Maven plugin 工件。
   - 產生方式（一次性受控維護步驟，須 A 級 `network: yes` 授權）：在乾淨容器以空本地倉庫編譯固定 commit 的 `ysoserial`／`marshalsec`，掃描產生的本地倉庫內全部 `.jar`/`.pom` 檔案，過濾掉 `_remote.repositories` 與非 `repo1.maven.org` 來源，計算每檔 SHA-256 並排序寫入 `.lock`；隨後以空倉庫從 `.lock` 重建並執行 `mvn -o` 驗證完全離線零缺失。
   - 若上游 `pom.xml` 有未鎖版本的 plugin 或 `SNAPSHOT` 依賴，於 `deser-builder` 階段以顯式固定版本參數覆寫或記錄為缺口，**絕不放行未鎖定下載**。
2. **極簡校驗下載器**（`docker/tool-image/fetch-maven-lock.py`，僅用 Python 標準庫）：
   - 僅允許下載 `https://repo1.maven.org/maven2/<relative-path>`（拒絕 `..`、絕對路徑、非 HTTPS 或重定向到非白名單域）；
   - 每下載一檔即時計算 SHA-256，與 `.lock` 逐位元組比對，任一不符立刻以非零碼中止 `docker build`；
   - 同步寫出空的 `_remote.repositories` 或設定 `mvn -o --no-transfer-progress -Dmaven.repo.local=/tmp/m2-repo`，確保 Maven 離線模式完全不觸網。
3. **跨 stage 隔離**：最終 runtime stage 僅執行 `COPY --from=deser-builder /out/ysoserial-all.jar /opt/ctf-tools/ysoserial/ysoserial-all.jar` 與 `COPY --from=deser-builder /out/marshalsec-all.jar /opt/ctf-tools/marshalsec/marshalsec-all.jar`，以及兩者的 `LICENSE` 檔至 `/opt/ctf-tools/licenses/`，**完全不帶入數百 MB 的 `/tmp/m2-repo` 與原始碼**。

### 2.3 候選工具與延後方案逐項評估

#### A. `ysoserial` 原版 vs 多個 fork（`Y4er/ysoserial`、`wh1t3p1g/ysoserial`、`ysomap`）
- **原版 `frohoff/ysoserial`（選定）**：MIT 授權、社群公認基準、無惡意投毒疑慮、涵蓋最核心的通用鏈（`URLDNS`、`CC1-7`、`CB1`、`Spring1/2`、`Groovy1`、`Hibernate1/2`、`ROME`、`C3P0`、`Jdk7u21`、`BeanShell1`、`Click1`、`Vaadin1`、`MozillaRhino1/2`、`JRMPClient`）。
- **第三方個人 fork（`Y4er/ysoserial`、`wh1t3p1g/ysoserial`、`ysomap`）——本輪不納入**：
  1. 許多 fork 僅以個人 GitHub Releases 發布未經可重現建置的胖 JAR，且主打「Web 記憶體馬／回顯注入」，在授權條款清晰度、維護連續性與供應鏈可信度上明顯低於 `frohoff/ysoserial`；
  2. 多份相似 fat JAR 同時進映像會把工具層從 ~90 MB 膨脹至 200+ MB，並增加模型選型混淆；
  3. 遇到需要自訂 bytecode／無反射鏈／次級反序列化時，本映像已有 `cfr`、`jadx`、JDK 8/17/21、`SerializationDumper` 與 `dep-prefetch`（可依題目 `pom.xml` 預取真實依賴版本本地編譯），比塞入多個個人 fork 更乾淨且精準。

#### B. `marshalsec`（選定，限離線序列化模式）
- 涵蓋 `Hessian`、`Hessian2`、`Kryo`、`KryoAltStrategy`、`XStream`、`Jackson`、`Fastjson`、`YAML`、`Red5`、`BlazeDS` 等非標準序列化器，正好補齊 `java-nonstandard-serializers`（×8）缺口。
- **強制使用邊界**：因工具容器 `--network none`，wrapper 說明、`inventory.json` `usage` 與 `deserialization-and-chains.md` 一律明確指出只使用其離線序列化產生類（如 `marshalsec.Hessian`、`marshalsec.Kryo`、`marshalsec.XStream`、`marshalsec.Jackson`、`marshalsec.Fastjson`），**不可**啟動 `marshalsec.jndi.*RefServer` 期待目標連入。

#### C. `phpggc`（選定）
- 體積小（~1.5–2.5 MB）、Apache-2.0、零建置、純 PHP CLI 離線運作，且 `php -d phar.readonly=0` wrapper 讓 PHAR 生成開箱即用，直接補齊 `php-unserialize-phar` 與 `insecure-deserialization` 的 PHP 面向。

#### D. HTTP/2 單封包並發方案評估（**本輪不納入工具映像，延後至宿主傳輸專題**）
逐一比較三種路線：

| 方案 | 放置位置 | 在現行架構下的實際能力 | 判定 |
| --- | --- | --- | --- |
| 1. `nghttp2-client`（`h2load`/`nghttp`） | `docker/tool-image`（Ubuntu 24.04 apt，~580 KB） | 容器 `--network none`，**完全無法連線授權目標**；且 `h2load` 是壓測工具而非精準 last-byte sync 單封包競態工具 | **不納入** |
| 2. Python `h2` / `hyperframe` | `docker/tool-image`（`python3-h2`，~400 KB） | 同上，容器 `--network none` 無法對目標建立 TCP/TLS 連線；即使裝了也只能離線編碼 HTTP/2 frame，而宿主 `ctf_http_request` 不接受 raw TCP/H2 frame 轉發 | **不納入** |
| 3. **宿主受管單封包／HTTP/2 同步模式** | **`apps/launcher/src/http-tools.ts` + `tools.ts`（擴充 `ctf_http_batch`）** | 宿主 Node.js（實測 `v24.23.0`）原生內建 `node:http2` 與 `node:tls`/`node:net`，可在受管 `ctf_http_batch` 內新增 opt-in `sync_mode: "h2_single_packet" | "h1_last_byte"`（仍嚴格受 origin scope、DNS pinning、`admitHop` 配額、cookie jar 與去敏約束，2–8 筆請求共享單一連線並於最後一幀／位元組對齊送出） | **正確歸屬，列為獨立後續專題（如 `http-single-packet-race`）** |

> 結論：HTTP/2 單封包是宿主傳輸層能力，不是工具映像能力。本輪不裝無效的容器內 HTTP/2 客戶端，亦不修改 `race-condition.md` 與矩陣中 `race-conditions`／`race-condition`／`generic-race-condition-exploit` 的 `tool: 0`。

#### E. 爆破／字典方案評估（**本輪明列 Non-Goal／延後**）
- **線上爆破與參數掃描工具（`ffuf`、`gobuster`、`wfuzz`、`hydra`、`arjun`）**：容器 `--network none` 無法對目標出網，裝進映像毫無作用；且本產品對目標發送請求一律受 HTTP 預算與 `ctf_http_batch`（上限 2–8 筆）約束，設計原則明確反對無差別高流量盲掃。
- **大型通用字典（如 `SecLists`、`rockyou`）**：體積龐大（數百 MB 至 GB）、包含多來源混雜授權與大量與 CTF 精準分析無關的雜訊，且不可用於線上爆破。
- **離線弱密鑰小字典（未來可選評估）**：唯一在 `--network none` 下合法有效的場景是離線驗證已知 JWT HMAC 弱密鑰、Flask `itsdangerous` 弱 secret 或短雜湊；目前模型可用容器內既有的 `pyjwt`／`itsdangerous`／`hashlib` 針對附件線索撰寫定向腳本。是否納入一份 `< 500 KB`、純 MIT/CC0 的精選離線常見弱密鑰表，留待後續輪次評估；本輪不納入，對應矩陣的 `authentication`、`brute-force-rate-limit`、`hidden-parameters` 全部維持 `tool: 0`。

---

## 3. 映像、盤點腳本與測試改動設計

### 3.1 `docker/tool-image/Dockerfile` 分層設計

維持「單一最終映像、每能力一層 `RUN`、不殘留建置快取」原則，改為兩階段（multi-stage）建置：

1. **Stage 1：`deser-builder`**（同一固定 `ubuntu:24.04@sha256:9c7f200c...` 底座）：
   - 僅安裝建置所需：`openjdk-8-jdk-headless maven curl ca-certificates python3`（不進最終映像）。
   - `COPY fetch-maven-lock.py /tmp/fetch-maven-lock.py` 與 `COPY maven-locks/ /tmp/maven-locks/`。
   - **固定參數**：
     - `ARG YSOSERIAL_COMMIT=<40-hex>`、`ARG YSOSERIAL_SRC_SHA256=<64-hex>`
     - `ARG MARSHALSEC_COMMIT=<40-hex>`、`ARG MARSHALSEC_SRC_SHA256=<64-hex>`
   - 下載並 `sha256sum -c -` 兩份上游原始碼 tarball；使用 `fetch-maven-lock.py` 逐檔下載並校驗 `ysoserial.lock` 與 `marshalsec.lock` 至 `/tmp/m2-repo`；以 `JAVA_HOME=/usr/lib/jvm/java-8-openjdk-amd64` 執行 `mvn -o -Dmaven.repo.local=/tmp/m2-repo package -DskipTests`；將產出 fat JAR 與對應 `LICENSE` 複製到 `/out/`。
2. **Stage 2：最終執行映像**（接續既有第 89 行 Web Python 套件層之後、第 90 行 `COPY inventory.py` 之前，新增**單一能力層**）：
   - `ARG SERIALIZATION_DUMPER_VERSION=1.14`、`ARG SERIALIZATION_DUMPER_SHA256=<64-hex>`
   - `ARG PHPGGC_COMMIT=<40-hex>`、`ARG PHPGGC_SHA256=<64-hex>`
   - `COPY --from=deser-builder /out/ /opt/ctf-tools/deser/`（含 `ysoserial-all.jar`、`marshalsec-all.jar` 與授權檔）
   - 單一 `RUN` 層完成：
     1. 下載並 `sha256sum -c -` `SerializationDumper-v1.14.jar` → `/opt/ctf-tools/deser/serialization-dumper.jar`；
     2. 下載並 `sha256sum -c -` `phpggc` tarball → 解壓至 `/opt/ctf-tools/phpggc`（保留 `LICENSE` 至 `/opt/ctf-tools/licenses/phpggc.LICENSE`）；
     3. 建立四支權限 `0755` 的 `/usr/local/bin/` wrapper 腳本：
        - `/usr/local/bin/ysoserial`：
          ```sh
          #!/bin/sh
          if [ "${1:-}" = "--version" ]; then echo "ysoserial ${YSOSERIAL_COMMIT_SHORT} (jdk8-wrapper)"; exit 0; fi
          exec "${YSOSERIAL_JAVA:-/usr/lib/jvm/java-8-openjdk-amd64/bin/java}" -jar /opt/ctf-tools/deser/ysoserial-all.jar "$@"
          ```
        - `/usr/local/bin/marshalsec`（支援傳完整類名如 `marshalsec.Hessian` 或簡寫如 `Hessian`；無參數或 `--help` 時列出可用離線序列化入口類並正常退出 0，方便 `inventory.py` 探測且避免誤啟動監聽類）：
          ```sh
          #!/bin/sh
          JAVA="${MARSHALSEC_JAVA:-/usr/lib/jvm/java-8-openjdk-amd64/bin/java}"
          JAR="/opt/ctf-tools/deser/marshalsec-all.jar"
          if [ "${1:-}" = "--version" ]; then echo "marshalsec ${MARSHALSEC_COMMIT_SHORT} (jdk8-wrapper)"; exit 0; fi
          if [ "$#" -eq 0 ] || [ "$1" = "--help" ] || [ "$1" = "-h" ]; then
            printf 'marshalsec (offline serializer generators; JDK 8 default)\nUsage: marshalsec <marshalsec.Hessian|Hessian|Hessian2|Kryo|KryoAltStrategy|XStream|Jackson|Fastjson|YAML|...> [args...]\n'
            exit 0
          fi
          case "$1" in
            marshalsec.*) CLS="$1" ;;
            *) CLS="marshalsec.$1" ;;
          esac
          shift
          exec "$JAVA" -cp "$JAR" "$CLS" "$@"
          ```
        - `/usr/local/bin/serialization-dumper`：
          ```sh
          #!/bin/sh
          if [ "${1:-}" = "--version" ]; then echo "serialization-dumper ${SERIALIZATION_DUMPER_VERSION}"; exit 0; fi
          exec java -jar /opt/ctf-tools/deser/serialization-dumper.jar "$@"
          ```
        - `/usr/local/bin/phpggc`：
          ```sh
          #!/bin/sh
          if [ "${1:-}" = "--version" ]; then echo "phpggc ${PHPGGC_COMMIT_SHORT}"; exit 0; fi
          exec php -d phar.readonly=0 /opt/ctf-tools/phpggc/phpggc "$@"
          ```
     4. 在該層末尾做快速煙霧探測（`ysoserial 2>&1 | head -n 1`、`marshalsec --help`、`serialization-dumper --help 2>&1 | head -n 1`、`phpggc --version`）並確保退出碼檢核；同時把 4 個工具的固定版本／commit 與 SHA-256 寫入 `/opt/ctf-tools/deser-manifest.txt` 供審計對照。

> **wrapper 契約（規範條文，審計 BLK-2）**：四支 wrapper **都必須**攔截 `--version`，印出固定一行並以 0 退出（`ysoserial <commit-short> (jdk8-wrapper)`、`marshalsec <commit-short> (jdk8-wrapper)`、`serialization-dumper 1.14`、`phpggc <commit-short>`），建置期以 `ARG *_COMMIT_SHORT` 寫入。§3.1 煙霧探測、§3.2 `TOOLS` 探測與 §3.4 q7 三處一律用 `--version`，不得改依賴原生 usage 輸出。

### 3.2 `docker/tool-image/inventory.py` 改動

1. **`TOOLS` 清單（`inventory.py:22-72`）**：於 `capability='web'` 區段新增 4 項（總數由 49 → **53**；加 4 項 `NEEDS_BUILD` 共 **57**）：
   ```python
   ('web', 'ysoserial', ['ysoserial', '--version']),
   ('web', 'marshalsec', ['marshalsec', '--version']),
   ('web', 'serialization-dumper', ['serialization-dumper', '--version']),
   ('web', 'phpggc', ['phpggc', '--version']),
   ```
2. **`USAGE` 字典（`inventory.py:82-89`）**：新增一鍵 `deser_tools`（不改既有 4 個鍵）：
   ```python
   'deser_tools': ('Offline payload generators in --network none container: `ysoserial` and `marshalsec` default to '
                   'JDK 8 (override via YSOSERIAL_JAVA/MARSHALSEC_JAVA); `marshalsec` is for offline serialization '
                   'only (no inbound LDAP/RMI listener). `serialization-dumper` inspects/rebuilds Java streams. '
                   '`phpggc` enables phar.readonly=0 for `-p phar`. Write outputs to work/ and send via ctf_http_request body_path.'),
   ```
3. **`compact_summary()`（`inventory.py:135-169`）**：
   - `java_tools` 列表由 `('mvn', 'cfr', 'jadx')` 擴充為 `('mvn', 'cfr', 'jadx', 'ysoserial', 'marshalsec', 'serialization-dumper')`。
   - `php_str` 行若 `phpggc` 已安裝，附加 `; phpggc`（例如 `php=8.3.6 (phpggc)`），僅增加約 9 字元。
   - **長度預算驗算**：審計實測（NB-1）：現況 5 行 546 UTF-16 code units（含選用 QEMU 行 660）；新增 `ysoserial, marshalsec, serialization-dumper`（46 字元）＋` (phpggc)`（9 字元）＝ 55 字元，新 5 行 **601**、含 QEMU **715**，遠低於 `SUMMARY_LIMIT = 1500`；既有 `LONG_VERSIONS` 邊界測試以動態 bare 長度計算，不會破裂。

### 3.3 `tests/tools/tool-inventory.test.ts` 同步更新清單

該檔（368 行）鎖定 `inventory.py` 的精確輸出結構，必須同步更新以下 5 處（屬改寫既有測試行，歸 B 級，主控須逐行複檢）：

1. 第 66–72 行 `WORKING`：無須改動既有鍵（未列工具在 `runner` 預設回傳 `<argv[0]> version 8.2.2`），或視 `phpggc`/`ysoserial` 版本格式補明確模擬輸出。
2. 第 74–80 行 `FIVE_LINES`：更新第 1 行 `tools=[mvn, cfr, jadx, ysoserial, marshalsec, serialization-dumper]` 與第 2 行 `php=8.3.6 (phpggc)`。
3. 第 104 行：`expect(shape.tools).toHaveLength(49)` → **`53`**，並斷言包含 `['ysoserial', 'marshalsec', 'serialization-dumper', 'phpggc']`。
4. 第 120–127 行：`usage` 斷言補上 `deser_tools` 鍵存在且含關鍵邊界詞（`JDK 8`、`offline`、`phar.readonly=0`）；`expect(inventory.tools).toHaveLength(53)` → **`57`**。
5. 第 366 行：`formatToolSummary(older)` 斷言之 `web(7)` → **`web(11)`**。
6. **新增保護案例**：當 4 個新工具其中任一缺失時，確認其進入 `status: 'missing'` 並出現在 `Not installed:` 摘要行；同時保留既有舊版 inventory（無 `deser_tools`、無 `qemu_user_emulators`）的向下相容斷言。

### 3.4 `tests/manual/tool-image-check.mts` 新檢查（`q7DeserTools`）

在既有 `q6WebLayer()` 之後新增 `q7DeserTools()`，完全經由 `JobManager.run` 與每會話無網工具容器（`s1`）執行，**只使用無害合成輸入**：

1. **`q7_inventory_deser_installed`**：核對 `/opt/ctf-tools/inventory.json` 中 `ysoserial`、`marshalsec`、`serialization-dumper`、`phpggc` 四項均為 `status: "installed"`，`usage.deser_tools` 存在，且 `summary.length < 1500`。
2. **`q7_ysoserial_urldns`**：cwd 即 work 目錄（`docker exec -w <workDir>`），執行 `ysoserial URLDNS http://127.0.0.1.invalid > urldns.ser`（純離線合成無害 URL，不觸網），驗證退出碼為 0；宿主端讀 `join(s1.workDir, 'urldns.ser')`（或容器內 `head -c 4 urldns.ser | xxd`）確認非空且前 4 bytes 為 `AC ED 00 05`。全部 q7 路徑皆用相對於 workDir 的檔名，不寫 `work/…`。
3. **`q7_serialization_dumper_roundtrip`**：以 `serialization-dumper -f urldns.ser` 解析上述 `urldns.ser` 至文字檔（驗證輸出含 `STREAM_MAGIC` 與 `java.net.URL`），再以 `-r` 反向重編譯回 `urldns-rebuilt.ser`。**通過判據**：重建檔以 `AC ED 00 05` 開頭且再次 `-f` 解析結果與原結構等價（審計 BLK-5：位元組 SHA-256 一致僅記錄為觀察值，不作硬性判據；實測確認後才寫入產品文字）。
4. **`q7_marshalsec_offline`**：執行 `marshalsec Fastjson SpringPropertyPathFactory http://127.0.0.1.invalid/x`（驗證輸出為合法 JSON 且含 `@type`）以及 `marshalsec Hessian Rome http://127.0.0.1.invalid/x > hessian.bin`（驗證輸出非空二進位且退出碼為 0）。上述入口類名、gadget 名與參數形式列為 **A 級鎖定階段實測確認項**（審計 BLK-5），以實測結果修正本條與 §4.1 產品文字，不以未核實的上游行為作硬性判據。
5. **`q7_phpggc_text_and_phar`**：執行 `phpggc -l`（確認列出多條鏈）、`phpggc Monolog/RCE1 system id`（純離線字串輸出，不執行任何系統指令，驗證輸出以 `O:` 或 `a:` 開頭的合法 PHP 序列化格式），以及 `phpggc -p phar -o test.phar Monolog/RCE1 system id`（驗證不需手動傳 `-d phar.readonly=0` 即可產生非空 `test.phar`，且 `php -r 'new Phar("test.phar"); echo "ok";'` 確認為合法 PHAR 結構；`Monolog/RCE1` 與輸出前綴同列 **A 級鎖定階段實測確認項**）。
6. **`q7_jdk_default_unchanged`**：驗證 `java -version` 預設仍是 OpenJDK 21，而 `ysoserial`／`marshalsec` 預設走 OpenJDK 8 wrapper 不破壞系統預設 JDK。

### 3.5 新增機制合併簡答（依開發手冊 Step 1 要求）

- **防哪類錯誤？** 防止模型在反序列化題目上手寫經典鏈耗盡 job 額度或因 JDK 21 強封裝／`phar.readonly=On` 踩坑；`fetch-maven-lock.py` 防止建置期未固定版本下載與供應鏈漂移。
- **現有機制能否承接？** `dep-prefetch` 僅預取題目附件 `pom.xml` 的依賴，無法覆蓋無 `pom.xml` 題目或提供現成 gadget／串流重編譯器；現有 `Dockerfile` 與 `inventory.py` 結構可直接承接新增能力層，無須更動 `apps/launcher/src/` 執行期介面。
- **是否重複責任／能否直接改原邏輯？** 與既有 `cfr`/`jadx` 互補（反編譯 vs 序列化產生與二進位串流編修），無重複責任；`inventory.py` 與 `tool-image-check.mts` 直接擴充既有清單與函式，不新建平行工具系統。
- **長期維護責任與可退休舊責任？** 需維護 `maven-locks/*.lock` 與四個工具版本；同步可退休覆蓋矩陣中「映像無 ysoserial／phpggc」的舊缺口備註。

---

## 4. 產品知識、路由同步與派單切分

### 4.1 逐檔核實同步需求

| 檔案路徑 | 現況實碼核實 | 本輪處置 |
| --- | --- | --- |
| `product/skills/web-exploitation/references/deserialization-and-chains.md`（目前 16,411 B） | 不含「映像無 ysoserial」字樣；但也未提示工具容器內的反序列化離線工具與其邊界 | **同步新增約 1.2–1.5 KB 小節**（「離線序列化產生與串流檢視工具」）：指引先查 `/opt/ctf-tools/inventory.json`，列明 `ysoserial`（預設 JDK 8 wrapper）、`marshalsec`（限離線序列化產生，容器 `--network none` 不可起 LDAP/RMI 監聽）、`serialization-dumper`（`-f` 解析／`-r` 重編譯，適用黑名單與次級反序列化改造）、`phpggc`（預設 `phar.readonly=0` 支援 `-p phar`）；重申輸出至 `work/` 後經 `ctf_http_request` `body_path` 送出，且工具預設鏈未命中仍須以 `javap`/`cfr` 實核 bytecode。總長控制在 `<= 18,500` B（低於 20,480 B 上限）。 |
| `product/skills/web-exploitation/references/race-condition.md`（4,806 B） | 第 25 行說明 `ctf_http_batch` 為獨立 HTTP/1.1 連線、無單封包對齊 | **維持不動**（本輪不實作宿主 HTTP/2 單封包，原文完全準確）。 |
| `product/skills/web-exploitation/references/auth-and-account-flows.md`（5,585 B） | 第 25 行說明不內建字典或高速爆破工具 | **維持不動**（本輪不納入爆破／字典工具，原文完全準確）。 |
| `apps/launcher/src/skill-routing.ts` | 已有 `java-filtered-deser-chains`、`java-jndi-jdbc-deser`、`php-unserialize` 三條路由全部指向 `deserialization-and-chains.md` | **維持不動**（無需新增或改寫路由規則）。 |
| `tests/manual/web-coverage.json`、`web-coverage-patt.json`、`ctf-technique-coverage.json` | 審計盤點（NB-5）：`web-coverage.json:338` 與 `ctf-technique-coverage.json:21,179` 含「映像無 ysoserial／phpggc」`note`；`web-coverage-patt.json` 的 `insecure-deserialization` 無 `note` 欄位；`java-nonstandard-serializers`／`java-filtered-deser-secondary-primitives` 的既有 note 與工具有關，改為註明可離線產生並保留次級原語說明 | **僅於映像建置與 `tool-image-check.mts` 通過後更新**：按 §1.3 四處（web 1、ctf 3）將反序列化主題 `tool: 0→1`、改寫上述 `note`；`web-coverage-patt` 僅改 `tool`；`java-jndi-jdbc-multistage` 補註靜態 callback 邊界維持 `tool: 0`。 |
| `tests/tools/coverage.test.ts` | `BASELINE` 棘輪鎖定各矩陣指標 | **與矩陣同步上調 `BASELINE`**：<br>- `web-coverage`: `tooled: 29, fullyCovered: 14, challengeFull: 14`<br>- `web-coverage-patt`: `tooled: 56, fullyCovered: 18, challengeFull: 15`<br>- `ctf-technique-coverage`: `tooled: 31, fullyCovered: 16, challengeFull: 13` |

### 4.2 派單切分與生效順序（依開發手冊 §2.2）

嚴格遵守「宿主／基礎設施（`docker/`、`apps/`、`tests/`）與 `product/` 領域文字分開派單」，且**絕不可在工具映像尚未真實建置並通過 `tool-image-check.mts` 前就提前把覆蓋矩陣標成 `tool: 1`**：

1. **前置授權與鎖定階段（A 級：`network: yes`、`containers: yes`）**：
   - 取得使用者對 A 級連網鎖定來源與容器建置／驗證的單次授權。
   - 取得四個工具的精確上游 commit／release 與 SHA-256，生成 `docker/tool-image/maven-locks/{ysoserial,marshalsec}.lock`。
2. **派單 1（工具映像與契約測試：`docker/tool-image/*`、`tests/tools/tool-inventory.test.ts`、`tests/manual/tool-image-check.mts`）**：
   - 不碰 `product/`，不碰覆蓋矩陣。
   - 完成改碼 → `npx vitest run tests/tools/tool-inventory.test.ts` → 建置新 tag 映像（如 `ctf-tool-image:deser-v1`）→ 執行 `npx tsx tests/manual/tool-image-check.mts <new-image> <tmp-out-outside-repo>` 全部通過（含 `q1`–`q7`）。
3. **派單 2（產品知識同步：`product/skills/web-exploitation/references/deserialization-and-chains.md`）**：
   - 僅於派單 1 映像驗證通過後啟動；單獨派發（`productMethodAssets: yes`，B 級），不碰 `docker/`、`apps/`、`tests/`。
4. **派單 3（覆蓋矩陣與棘輪基準：`tests/manual/{web-coverage,web-coverage-patt,ctf-technique-coverage}.json`、`tests/tools/coverage.test.ts`）**：
   - 僅於派單 1 通過 `tool-image-check.mts` 且派單 2 完成後執行；更新 `tool: 0→1`、更新 `note`、上調 `coverage.test.ts` `BASELINE`。
   - 註：若派單 1 改碼與派單 3 同屬非 `product/` 測試資產，仍須**在派單 1 映像驗證通過後**才執行派單 3，防止測試基線領先實物。

---

## 5. 風險分級、審計要求、無模型驗證計畫與 Non-Goals

### 5.1 風險分級與審計門檻（依 `docs/multi-model-arch-dev-workflow.md`）

| 階段／派單 | 寫入路徑與 §2.1 事實 | 風險級別 | 審計與授權要求 |
| --- | --- | :---: | --- |
| **本設計階段** | 僅新增 `docs/superpowers/designs/launcher/tool-gap-fill-1.md`；§2.1 九項全 `no` | 設計產物（待前審） | 提交獨立唯讀審計（Claude Opus 5.6，`ultrathink` 因整體落地涉 A 級） |
| **派單 1（工具映像＋lockfile＋建置＋容器驗證）** | `docker/tool-image/*`（路徑屬敏感 B）＋ `tests/tools/tool-inventory.test.ts`（改既有行，B）＋ `tests/manual/tool-image-check.mts`（B）；實際執行鎖定下載與建置驗證觸發 **`network: yes`**、**`containers: yes`**，且從嚴核對工具映像新增安全工具屬 **`boundaryChange: yes`** | **A 級**（若拆出純離線改碼子階段，路徑仍為**敏感 B 級**） | **必須取得使用者 A 級授權**；實作前與實作後皆須獨立審計（Claude Opus 5.6 `ultrathink`）；不適用免詢問自動回退 |
| **派單 2（產品知識同步）** | `product/skills/web-exploitation/references/deserialization-and-chains.md`；`productMethodAssets: yes` | **B 級** | 實作前審計（已由本設計前審涵蓋）；若觸發回退須先取使用者 F6 授權；合併後隨整體做實作後審計 |
| **派單 3（覆蓋矩陣與棘輪基準）** | `tests/manual/*.json`、`tests/tools/coverage.test.ts`（改既有行） | **B 級** | 實作前審計涵蓋；主控逐行複檢差異並跑完整 `npm run check` |

> **審計分工注意**：本設計由 Gemini 4 Neon High 起草，依 §1.1 硬鎖 Gemini 為作者不可自審；本案含 A 級與敏感 B 級路徑，首選獨立審計為 **Claude Opus 5.6**（A 級完整審計 `effort: "ultrathink"`；差異確認 `effort: "high"`）。

### 5.2 無模型驗證計畫（L1 → L2 → L3）

全部驗證為 **0 次真實模型呼叫、0 次題目連線**，只使用無害合成樣本：

| 層次 | 驗證對象與命令 | 通過判據 |
| --- | --- | --- |
| **L1 單元與契約（離線、無容器）** | `npx vitest run tests/tools/tool-inventory.test.ts` | `inventory.py` 在毒化環境下通過所有結構、嚴格探測、缺工具降級、`summary < 1500`、JDK 發現與舊映像向下相容測試；`tools` 數為 53（含 `NEEDS_BUILD` 57）、`web(11)`、`usage.deser_tools` 存在。 |
| **L1 供應鏈靜態檢查（離線）** | 核對 `Dockerfile`、`fetch-maven-lock.py`、`maven-locks/*.lock` | 無裸 `mvn package`（僅 `mvn -o`）；每筆外部 URL 皆為不可變版本／commit 且有 64 位小寫 hex SHA-256；`fetch-maven-lock.py` 測試（可補單元測試）拒絕非 `repo1.maven.org`、路徑穿越與 SHA-256 竄改。 |
| **L2 映像建置與大小核對（A 級授權）** | `docker build -t ctf-tool-image:deser-v1 docker/tool-image` ＋ `docker history ctf-tool-image:deser-v1` ＋ 檢視 `/opt/ctf-tools/deser-manifest.txt` 與 `/opt/ctf-tools/licenses/` | 建置零錯誤；所有 `sha256sum -c -` 通過；`deser-builder` 中間倉庫未殘留至最終映像；新增層總大小符合估計（`< 150 MB` 未壓縮）；`packages.txt`／`inventory.json` 正常產出。 |
| **L3 容器功能與隔離整合（A 級授權）** | `npx tsx tests/manual/tool-image-check.mts ctf-tool-image:deser-v1 /tmp/tool-check-out` | `summary.json` 中 `failed: []`：原有 `q1`–`q6`（含 `--network none`、非 root、白名單環境、會話隔離、cancel/timeout 回收、`inspectToolImage` 雜湊一致）全過，新增 `q7_*` 六項（URLDNS `AC ED 00 05`、SerializationDumper 無損 roundtrip、marshalsec Fastjson+Hessian、phpggc 鏈與 PHAR 合法性、預設 JDK 21 不變）全過，收尾後殘留容器數為 0。 |
| **Step 4 全套產品驗收** | `npm run check`（typecheck、build、`tests/agent`、`tests/tools`）＋ `npx tsx scripts/coverage.ts`（三份矩陣） | `npm run check` 全綠；`tests/tools/product-assets.test.ts` 反洩露與 `ctf_*` 參照通過；`tests/tools/coverage.test.ts` 新 `BASELINE` 與 `dangling() === []` 通過；`deserialization-and-chains.md` `< 20,480` B。 |

### 5.3 Non-Goals（明確不做）

1. **不放寬工具容器網路（`--network none`）**，也不在容器內安裝無法連題目的 HTTP/2 客戶端（`nghttp2-client`/`h2load`、Python `h2`/`hyperframe`）或線上爆破工具（`ffuf`/`gobuster`/`wfuzz`/`hydra`）。
2. **不在本輪實作宿主 `apps/launcher/src/http-tools.ts` 的 HTTP/2 單封包／last-byte sync 並發**（另案獨立設計 `http-single-packet-race`）。
3. **不引入大型爆破字典（`SecLists`、`rockyou` 等）**，亦不於本輪引入離線小字典。
4. **不引入第三方個人編譯的 `ysoserial` fork 或 `ysomap` 預編譯 JAR**（如 `Y4er`、`wh1t3p1g`），不引入 `JNDI-Injection-Exploit` 等需對外開埠監聽的工具。
5. **不修改 `apps/launcher/src/` 任何程式碼**（`tool-image.ts`、`job-tools.ts`、`http-tools.ts`、`skill-routing.ts` 全部零改動）。
6. **不改變既有 `NEEDS_BUILD` 項目**（`ghidra`、`dex2jar`、`smali`、`sagemath`）與 `race-condition.md`／`auth-and-account-flows.md` 的工具邊界敘述。
7. **不將 `java-jndi-jdbc-multistage`、`race-conditions`／`race-condition`／`generic-race-condition-exploit`、`authentication`／`brute-force-rate-limit`、`hidden-parameters`、`generic-insecure-randomness-credentials` 的矩陣 `tool` 升為 `1`**。
8. **不以本輪離線驗證宣稱真實解題率提升**：真實模型是否主動調用新工具及其解題效果，須由另行授權的真實 run 評估。

---

## 6. 風險分析與緩解措施

| 風險維度 | 具體風險描述 | 緩解措施 |
| --- | --- | --- |
| **回退路徑數字（審計 NB-6）** | 若 `marshalsec` 無法以 Maven Central 鎖定而只落地其餘三項 | `web-coverage` 仍為 29/14/14；`web-coverage-patt` 仍為 56/18/15；`ctf-technique-coverage` 為 `tooled` 30、`fullyCovered` 15、**`challengeFull` 維持 5**（`c04`–`c07`、`c11`–`c13`、`c16` 皆同時需要 `java-nonstandard-serializers`），派單 3 不得誤用 31/16/13。 |
| **下載來源可用性與 GitHub archive 雜湊漂移** | GitHub 的 `/archive/<commit>.tar.gz` 歷史上曾因 Git 壓縮實作升級而發生 tarball 位元組變動（雖然極罕見），導致既有 `SHA-256` 校驗失敗；Maven Central 偶發瞬斷或上游倉庫被刪。 | 1. 下載一律帶 `--retry 5`；<br>2. 若某次重建遇 GitHub archive 壓縮格式變動，改以核對解壓後檔案樹的確定性雜湊或由本倉維護內部不可變鏡像／快取；<br>3. `maven-locks/*.lock` 僅指向 `repo1.maven.org` 不可變正式版本（Maven Central 政策禁止覆寫已發布版本）；<br>4. 已建置映像保留本機 image id，未主動重建不影響使用。 |
| **開源授權合規** | 納入工具若含 GPL/AGPL 可能引發分發傳染或與工具映像使用條款衝突。 | 第一輪四工具授權全為寬鬆條款：**MIT**（`ysoserial`、`marshalsec`、`SerializationDumper`）與 **Apache-2.0**（`phpggc`），零 GPL/AGPL；四份 `LICENSE` 皆有固定 SHA-256 的取得路徑（ysoserial／marshalsec／phpggc 隨原始碼 tarball；SerializationDumper 另取固定 commit 的 `LICENSE`，審計 BLK-3），建置期保留於 `/opt/ctf-tools/licenses/` 並在 `/opt/ctf-tools/deser-manifest.txt` 記錄來源 commit 與授權，L2 逐檔核對。 |
| **映像體積膨脹** | Maven 編譯期依賴倉庫可達 300–500 MB，若直接留在最終映像或重複引入多個 fat JAR 會顯著拉長首次拉取與磁碟佔用。 | 採 **multi-stage build**（`deser-builder`），最終 runtime stage 僅複製單一 `ysoserial-all.jar`（~55 MB）、`marshalsec-all.jar`（~30 MB）、`serialization-dumper.jar`（~70 KB）與 `phpggc`（~2 MB），總淨增約 **85–100 MB**（不到原映像 ~4.5 GB（審計 NB-10：未核實估計，以 L2 `docker history`／`q4.image_bytes` 實測為準） 的 2.5%），冷建容器時間（~0.1–0.16 s）基本不變。 |
| **工具是否該進「產品映像」** | 混淆「產品控制層環境（launcher／Pi SDK）」與「解題工具映像（`docker/tool-image`）」，可能把攻擊面產生器帶進具備憑證與網路權限的產品容器，擴大安全邊界。 | **嚴格禁止進入產品映像與 `product/` 目錄**。承接 `01dc0cae` 既有分離架構：這 4 個工具僅存在於每會話隔離、`--network none`、`--cap-drop ALL`、非 root 的解題工具容器映像內；宿主／產品容器完全不安裝也不直接執行它們。 |
| **對既有 run 再現性的影響** | 更新 `Dockerfile` 重建映像是否會破壞歷史 run 的環境紀錄或讓舊 run 無法比對？ | 核實 `apps/launcher/src/tool-image.ts:7-16`、`prepare.ts:85-86`、`launch.ts:61`：每次 run 啟動時 `inspectToolImage` 會把不可變 **`image.id`（`sha256:...`）** 與 **`inventorySha256`** 寫入 `evidence/tool-image.json`，且 `ToolContainers` 以 **`toolImage.id` 而非可動 tag** 啟動容器。**操作紀律**：重建時使用新版本 tag（如 `ctf-tool-image:deser-v1`）且不覆寫或清除舊 run 引用的舊 image id，即可 100% 保持既有 run 可重現與審計可追溯；同時 `formatToolSummary` 保留對舊版 `inventory.json` 的向下相容。 |
| **建置期 Maven 依賴無法純離線收斂** | `frohoff/ysoserial` 或 `mbechler/marshalsec` 歷史 `pom.xml` 中若存在未固定版本外掛、已下線第三方 repository 或失效測試依賴，可能導致首次生成 `.lock` 受阻。 | 在前置 A 級鎖定階段先離線檢查兩專案 `pom.xml` 的 `<repositories>` 與 `<plugins>`：統一加 `-DskipTests`、移除非必要測試外掛、必要時以明確版本鎖定 Maven 核心外掛；若其中任一工具（如 `marshalsec`）上游 `pom.xml` 無法在純 Maven Central 固定重現，即停報並以「單獨先落地 `ysoserial`＋`SerializationDumper`＋`phpggc`，`marshalsec` 改評估替代方案」重新送審，**絕不妥協放行未固定下載**。 |

## 審計吸收事項（2026-12-31，MiniMax M4 表外前審 BLOCK→修正）

- **審計效力（BLK-4）**：依 `docs/multi-model-arch-dev-workflow.md`，A 級的替代審計只限 Codex 且須由使用者在當次 A 級授權中指定；本前審由 MiniMax M4（使用者指定之表外模型）執行。**使用者已於 2026-12-31 明文接受以 MiniMax M4 表外審計作為本次 A 級依據**（與手冊不一致，如實記錄）；Claude Opus 5.6 已兩次以安全政策拒答。
- **行號（NB-4）**：設計引用的行號以基準 `01bced96` 實作為準；審計更正 `WORKING` 68–74、`FIVE_LINES` 79–85、`shape.tools` 113、usage 132–139、`inventory.py` USAGE 85–92／`probe` 97–107／`compact_summary` 151–186、Dockerfile Web pip 87／`COPY inventory.py` 89。實作前一律以符號或重新核對行號定位。
- **產品文件守門（NB-8）**：`deserialization-and-chains.md` 新增小節須通過 `product-assets.test.ts`：無旗標樣式、無本機題名、文中每個 `ctf_*` 存在於 `tools.ts`（`ctf_http_request`、`ctf_job_run` 等）、反引號 `references/*.md` 僅限同 skill；總長 ≤ 18,500 B。
- **舊映像相容測試（NB-9）**：`tool-inventory.test.ts` 的 `accepts an image built before the new fields existed` 須一併移除 `deser_tools`（不只 `qemu_user`），才能真的測到舊映像缺鍵。
- **離線 Maven 鎖定驗收（NB-11）**：空本地倉庫依 `.lock` 下載後以 `mvn -o` 建置零缺失列為鎖定階段硬性判據（含 parent POM、plugin 版本與 `maven-metadata`）；`marshalsec` 自身 `0.0.3-SNAPSHOT` 為專案版本非外部下載。
- **棘輪基準（NB-12）**：`coverage.test.ts` 本次只改 `tooled`／`fullyCovered`／`challengeFull` 三欄，其餘欄位不變。
- **同步文件（NB-7）**：收口時更新 `docs/superpowers/handoff.md` 與 `docs/superpowers/README.md` 索引（`.github/workflows/ci.yml`、根 `README.md`、`docs/gates/` 不需同步）。
- **實測確認項（BLK-5）**：`marshalsec` 入口類名／參數、`serialization-dumper -f/-r` 旗標、`phpggc` 鏈名與輸出格式皆列 A 級鎖定階段實測確認；未核實前不寫成硬性判據，產品文字待實測後定稿。

## 實作結果（2026-12-31，派單 1）

- **映像**：`ctf-tool-image:deser-v1`（image id `sha256:56896c57ab8d…`）；舊 `ctf-tool-image:dev` 保留。大小 3,405,397,551 → 3,550,545,906 B，增量 **145,148,355 B（≈145 MB，低於 150 MB 判據）**。
- **實測與設計不符並經主控接受**：
  - `ysoserial` 改採官方 `v0.0.6` release JAR（SHA-256 `2c9bddd6…`，LICENSE 固定 commit `51110f9b…`）：上游 `pom.xml` 需 `org.jenkins-ci.main:remoting:2.55`，僅存在 `repo.jenkins-ci.org`，不在 Maven Central，源碼建置需第二個外部來源。依不變條件 #2（不可變 URL＋SHA-256）接受；`maven-locks/ysoserial.lock` 不存在，只有 `marshalsec.lock`（579 筆，空倉庫 `mvn -o` 重建零缺失）。
  - `marshalsec` 無 `Fastjson` 入口類；入口類共 19 個、gadget 21 個。`SerializationDumper` 旗標為 `-r`（raw）／`-b <dump> <out>`（重建），非 `-f`／`-r`，且 JAR 為 Java 17 class file，wrapper 用映像預設 Java 21。`phpggc` 無原生 `--version`（wrapper 攔截）。`Jackson` 輸出為含 `PropertyPathFactoryBean` 的 JSON 陣列。
  - marshalsec fat JAR 非位元可重現（zip 時間戳），只固定源碼 tarball、依賴 lock 與 SHA-256。
  - 映像增量原先因最後一層 `chmod -R a+rX /opt/ctf-tools` 對新層 copy-up 達 205 MB；已把全樹 chmod 移到 deser 層之前、deser 層自行設定權限，增量降至 145 MB。
- **驗證**：`tool-image-check` 46 項全過（`failed: []`；q7 六項全過）；`tool-inventory.test.ts` 64 項全過；`npm run check` 30 檔 669 項全過。全部為無害合成樣本與離線容器。
- **未驗證（派單 1 時點）**：真實模型是否採用新工具、解題效益；`product/` 與覆蓋矩陣當時尚未更新（後續派單 2／3 已完成，見「授權與審計紀錄」；`npm run check` 30 檔 669 項通過）。

## 授權與審計紀錄（補記，2026-12-31）

- **A 級操作授權依據（使用者原句）**：
  - 主控問「是否授權這一批 A 級實作：下載上述四個來源、計算並固定 SHA-256、建置 `ctf-tool-image`、執行 `tool-image-check.mts`（不下載題目、不連靶機、不呼叫模型）？」→ 使用者回覆「**是**」。
  - 主控說明「A 級的替代審計只限 Codex…或你可以明文接受以 MiniMax M4 表外審計作為 A 級依據」→ 使用者回覆「**接受，继续**」。
  - 前次因主機代理 502 卡住後，主控詢問是否重試 → 使用者回覆「**再试试看**」。
  - 上述授權範圍僅限：連網取得四個公開上游來源與 Maven Central 依賴、計算 SHA-256 與 lockfile、本機建置 Docker 映像、以無害合成樣本執行 `tool-image-check`。未包含題目連線、真實模型呼叫、放寬網路或預算。
- **實作後審計**：GLM 5.4（thinking max，由主控指派，經使用者「接受，继续」同意以表外審計作為本次 A 級依據；未經首選審計；與主控同模型且主控在實作後修正過映像層序與文件，屬作者衝突限制）。初審 BLOCK 唯一阻塞為授權紀錄缺漏，已於本節補記，複核 **APPROVE**（B1 已解除）；其餘 9 項非阻塞建議中，覆蓋率文件同步（NB-1）與設計狀態欄位（NB-2）已修正，其餘（層序 copy-up 42.6 MB、建置期煙霧測試、`fetch-maven-lock.py` 單元測試、wrapper `jndi.*` 阻擋、`MARSHALSEC_COMMIT` 單一來源、依賴授權清單、`.dockerignore`）列為後續小項。
- **派單 2／3 已完成**：`deserialization-and-chains.md` 17,774 B；三份覆蓋矩陣反序列化主題 `tool: 0→1`，`BASELINE` 上調為 29/14/14、56/18/15、31/16/13；`docs/capability-coverage.md` 同步。

