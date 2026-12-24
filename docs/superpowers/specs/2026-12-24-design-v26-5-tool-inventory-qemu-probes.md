# V26.5：工具映像盤點可選非 x86 QEMU 探測

**狀態（2026-12-24）：已實作並通過無模型驗收（85 檔／2,831 項、typecheck、build）；映像未重建，真實 QEMU 未執行。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 本輪工程決策（Astra 4a）與 [工具映像與架構規格](2026-11-21-design-v1-tool-image-and-architecture.md)。本規格只寫通用工程事實，不含題名、解法、payload、端點或單題指紋。
- **本次做：** 只修 `docker/tool-image/inventory.py`（新增固定有限的可選非 x86 `qemu-user` 探測、嚴格成功語義、獨立輸出欄位與摘要第六行、可注入測試點）、更新盤點文件／新增契約測試。**不重建映像、不改 Dockerfile、不執行真實外部工具或容器。**
- **Non-Goals：** 不改 `docker/tool-image/Dockerfile`、`package.json`、既有 `tools`／`NEEDS_BUILD`／`SYSROOTS`／`x86` 欄位與 missing 語義；不改 `tests/manual/tool-image-check.mts`、`apps/launcher/src/launch/tool-image.ts`、opencode plugin、`product/`、`config/`、lint 基線；不新增非 x86 cross sysroot（4b 另案）；不宣稱非 x86 動態執行可取證；舊映像不因本包更新。

## 1. Step 0 根源審查

1. **現象：** `docker/tool-image/Dockerfile` 安裝 `qemu-user`（Ubuntu 套件通常含非 x86 使用者模式模擬器），但 `docker/tool-image/inventory.py` 的 `TOOLS` 只列 `qemu-x86_64`、`qemu-i386`；`USAGE`／`x86` 只說明 x86 sysroot；`compact_summary()` 也只列 x86 模擬器。既有 `probe()` 對非 Python 工具容忍非零退出碼與空輸出（只排除 126/127 與 Python import 失敗）。
2. **引入來源：** 工具映像建立期 inventory 生成（工具映像設計及後續 V5/V12 演進）；`probe()` 通用容忍非零退出為既有行為。
3. **當時理由：** 盤點只覆蓋已驗證的 x86 交叉編譯／執行路徑；其他架構未提供 cross sysroot 且未在建置期核實，故未列入。
4. **前提現況：** `qemu-user` 可能已含部分非 x86 模擬器，但盤點未探測、文件未區分「模擬器存在」「動態 sysroot」「實際可運行」；使用者與模型無法得知可用能力或限制。
5. **補丁史：** 無先前補丁新增非 x86 探測。
6. **替代方案：** (a) 固定有限可選探測＋獨立欄位＋嚴格成功語義（採用）；(b) 加非 x86 cross sysroot 並重建映像（4b，另案）；(c) 不動（漏報持續）。**類別：外部缺口／盤點不一致。**

## 2. 設計（僅 `docker/tool-image/inventory.py`）

### 2.1 固定有限可選探測清單與嚴格探測

- 新增不可變常數 `OPTIONAL_QEMU_USER_EMULATORS`（依 `entry` 字典序）：`qemu-aarch64`、`qemu-arm`、`qemu-mips`、`qemu-mipsel`、`qemu-riscv64`（每項 `(arch, entry, argv)`，`argv = [entry, '--version']`；刻意排除已列必要 `TOOLS` 的 `qemu-x86_64`／`qemu-i386`）。
- 新增內部 `probe_strict(argv, run_fn=None)`（不改既有 `probe()` 對必要工具的語義）：
  - 呼叫 `subprocess.run(list(argv), capture_output=True, text=True, timeout=60)`；捕捉 `(OSError, subprocess.TimeoutExpired, UnicodeDecodeError)` 回 `None`。
  - 退出碼必須 `type(rc) is int and rc == 0`（拒絕 `bool`、`None`、`0.0`、非零、負值）。
  - 只解析 `stdout`（不回退 `stderr`）；取第一個非空行（前導空行忽略）。
  - **嚴格版本格式（審計 B1）：** 對**原始行**（截斷前）從行首比對：`^(?:<entry 的 re.escape>|QEMU emulator)\s+version\s+\d+(?:\.\d+)*(?:-[0-9A-Za-z.]+)?(?=[\s(]|$)`，其中 `<entry>` 為被探測的 entry 名稱（避免其他工具或 usage／error 含 `version N` 誤過）。不符回 `None`；通過後才截斷至 160 字元回傳。文字承諾符合此格式的輸出，不宣稱涵蓋所有非標準包裝。
- `probe_optional_qemu_emulators(emulators=OPTIONAL_QEMU_USER_EMULATORS, strict_probe_fn=None)`：**先排序去重再逐項探測一次**；輸出固定 6 鍵 `{arch, entry, available, version, bundled_sysroot: null, runtime_verified: false}`；`available = isinstance(line, str) and bool(line.strip())`，否則 `version: null`（防禦非字串／純空白）。輸出永遠依 `entry` 字典序且零重複。

### 2.2 獨立輸出欄位、摘要與長度上限（審計 B2）

- `collect_inventory(*, run_fn=None, probe_fn=None, strict_probe_fn=None, java_homes_fn=None, platform_machine=None, jvm_root='/usr/lib/jvm')` 回傳完整 JSON 字典：既有 `arch`、`offline`、`java_homes`、`usage`（新增 `qemu_user` 鍵）、`rust_crates`、`x86`、`summary`、`tools` 欄位值不變，另加頂層 `qemu_user_emulators` 陣列（**不進 `tools`**，不影響 `tools[].status === 'missing'` 與 `Not installed:`）。
- `probe(argv, run_fn=None)`、`probe_java_homes(root='/usr/lib/jvm', probe_fn=None)`、`compact_summary(tools, java_homes, qemu_user_emulators=())` 均向後相容新增可選注入參數；`main()` 縮為 `print(json.dumps(collect_inventory(), indent=1, ensure_ascii=False))`，維持單一 JSON 輸出與原序列化參數。
- `compact_summary` 既有前 5 行逐字不變；當有 available 可選項時候選第 6 行為 `Optional qemu-user (no bundled sysroot, unverified): <依 entry 排序的 available entries>`，僅在**加入換行與整行後**以 UTF-16 code unit 數（`len(candidate.encode('utf-16-le')) // 2`，對齊 JS `.length`）仍 `< 1500` 才附加，否則整行省略（詳細狀態仍留在 `qemu_user_emulators`）。無 available 時完全省略第 6 行。舊 5 行本身在極端合成輸入可能已超過 1500 屬既有侷限，不在本包改動。
- `USAGE['qemu_user']` 與模組 docstring 明示三層：`available` 只代表該 entry 的 `--version` 嚴格探測成功（不限於等於「類比器存在」）；只有 x86_64／i386 cross sysroot 預裝（`bundled_sysroot: null`）；`runtime_verified: false` 表示未驗證實際執行／除錯。舊映像未重建不會有此欄位。

### 2.3 文件

- 於 [工具映像與架構規格](2026-11-21-design-v1-tool-image-and-architecture.md) §5 末尾加最小註記（**不動第 3 行狀態行與既有棘輪計數**）：區分三層、有條件第六行、舊映像不更新，連到本規格。
- 新增本規格與 `docs/superpowers/README.md` 索引列（於 V26.4 與 V27 之間）。
- 不改 `tests/manual/tool-image-check.mts`（`q1_no_missing`／`q6_inventory_no_missing` 只看 `tools`；`summary < 1500` 由有條件附加維持）。

## 3. 精確改動清單

| 檔案 | 改動摘要 |
| --- | --- |
| `docker/tool-image/inventory.py` | 新增 `OPTIONAL_QEMU_USER_EMULATORS`、嚴格版本格式、`probe_strict()`、`probe_optional_qemu_emulators()`、`collect_inventory()`、`USAGE['qemu_user']`；`probe()`／`probe_java_homes()`／`compact_summary()` 加向後相容選填注入參數與有條件第六行；`main()` 改用 `collect_inventory()`。其餘欄位與函式語義不變。 |
| `tests/contract/tool-inventory.test.ts` | 新增離線純單元契約測試（見 §4）。 |
| `docs/superpowers/specs/2026-12-24-design-v26-5-tool-inventory-qemu-probes.md` | 本規格。 |
| `docs/superpowers/specs/2026-11-21-design-v1-tool-image-and-architecture.md` | §5 最小註記（不動狀態行）。 |
| `docs/superpowers/README.md` | 新增 V26.5 索引列（最小 diff）。 |

**不改動：** `docker/tool-image/Dockerfile`、`package.json`、`tests/manual/tool-image-check.mts`、`apps/launcher/src/launch/tool-image.ts`、`apps/opencode-plugin/**`、`product/**`、`config/**`、`tests/contract/docs-lint-baseline.json`、`tests/contract/tool-isolation-and-images.test.ts`。

## 4. 無模型契約測試清單（`tests/contract/tool-inventory.test.ts`）

- **隔離：** 以 `python3 -B -I -S -X utf8` 執行（`-S` 亦排除 site-packages；只允許標準庫）；載入模組前先以 stub 覆寫 `subprocess.run`／`subprocess.Popen`／`platform.machine`，預設 stub 直接拋 `AssertionError`，確保任何漏注入立刻失敗、不執行任何外部工具或容器；`jvm_root` 一律用暫存或合成目錄；合成版本號用三段數字（避免 `repo-boundaries` 的 IPv4 掃描）。
- **結構與不變量：** `TOOLS`／`NEEDS_BUILD` 數量不變；可選清單固定 5 項、按 `entry` 排序、與必要表互斥、`argv` 首元素等於 entry 且次元素 `--version`；`x86.sysroots` 與既有 `usage` 三鍵不變；`qemu_user_emulators` 6 鍵、`bundled_sysroot: null`、`runtime_verified: false`、排序去重、失敗保留 `available:false, version:null`。
- **嚴格探測正向與反例：** 全成功（含多行輸出只取首行、發行版括註、`-rc1` 後綴、前導空行）；`QEMU emulator version ...` 相容前綴；反例 `returncode` 為 `1/2/126/127/-9/False/None/0.0`、逾時、`OSError`、`UnicodeDecodeError`、空／純空白 stdout、僅 stderr、`usage: ...`、`error: requires version 8.2`、`python version 3`、探測 `qemu-arm` 卻回 `qemu-mips version 9`、第一行 warning 第二行才 version、`version unknown`、首行超長（截斷前驗證）→ 全部 `None`／`available:false`；並對照既有 `probe()` 容忍非零（`1`/`2`）與空輸出回 `''` 的差異，及 Python 非零與 126/127 仍拒絕的回歸。
- **摘要：** 全部成功時第 6 行只列 available、總長 < 1500；部分缺失只列成功者；全失敗無第 6 行且與舊 5 行逐字相同；必要工具 missing 清單不受可選探測影響（預期固定含 `ghidra`、`dex2jar`、`smali`、`sagemath`，單一必要工具失敗只增該項）；邊界：候選摘要 UTF-16 長度 1499 附加、1500 整行省略、含非 BMP 字元對齊 JS `.length`，及審計反例（4 個 160 字元版本字串＋長 JDK 目錄名使原摘要 1468 或 1396 時不得超限）；舊 5 行在極端合成輸入本身超限時保持原狀。
- **注入與 CLI：** `collect_inventory()` 經受控 stub（合成 `CompletedProcess`）執行真實解析；`main()`（stub `subprocess.run`／`platform.machine`／`probe_java_homes` 或 `collect_inventory`）輸出可 `JSON.parse`、UTF-8 非 ASCII 不轉義、與 `collect_inventory()` 深相等、原始 stdout 檢查 `ensure_ascii=False`；固定 `platform_machine` 為 `x86_64` 與 `aarch64` 時 `arch` 等於注入值。
- **下游相容：** `formatToolSummary()`（launcher 現有）對全可用、部分可用、全不可用與**不含 `qemu_user_emulators` 及新 `usage` 鍵的舊映像 fixture** 輸出正確、僅列可用項、不洩漏宿主路徑；合成 JDK 目錄發現與固定容器路徑呈現分開驗證。

## 5. 審計意見處置（Codex GPT 6.3 Astra）

| 項目 | 處置 |
| --- | --- |
| **B1** 首行正則以 search 誤報（usage／error／其他工具或版本皆可過） | 已採納：改為行首比對，僅接受所探測 `entry`（`re.escape`）或 `QEMU emulator` 前綴＋`version`＋有界數字版本，原始行先驗證再截斷 160；加入所有反例測試；文案不宣稱零誤報。 |
| **B2** 第 6 行可能使原本通過的摘要超限 | 已採納：候選整行以 UTF-16 code unit 數 < 1500 才附加，否則整行省略（詳情留陣列）；測 1499／1500／非 BMP／長版本與長 JDK 目錄反例；不改舊 5 行且註明既有極端侷限。 |
| 非阻塞：`returncode` 精確 int、stderr 不影響、去重先於探測、防禦空白、注入點最小化、Not installed 固定四項、formatToolSummary 合成路徑／舊映像 fixture、CLI 原始 stdout、`-I -S`、毒化入口、文件 §5 位置 | 已採納：§2、§4。 |

## 6. 驗收與未驗證

- 實作後執行 `npm run typecheck`、`npm run build`、`npm test`（含 docs-lint、repo-boundaries）與聚焦命令；全綠且不調高任何基線。2026-12-24 結果：typecheck、build 通過；`npm test` 85 檔／2,831 項通過；聚焦命令 2 檔／75 項通過；基線未改。
- 主控獨立驗收（2026-12-24）：`npm run typecheck` exit 0、`npm run build` exit 0、`npm test` 85 檔／2,831 項全過（V26.4 基線 2,771 項，新增 60 項；既有測試零修改，基線未改）；聚焦命令 `tool-inventory`／`tool-isolation-and-images` 75 項全過。
- 本包只驗盤點生成器；舊映像未重建不含新欄位，非 x86 動態執行／除錯未驗證；真實模型解題收益未驗證。
