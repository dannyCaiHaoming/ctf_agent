---
description: 編譯產物格式、架構、段表／符號與保護屬性靜態判讀時
---
# 編譯產物格式識別與靜態分析（Binary Format & Static Analysis）

## 1. 技術特徵與適用條件

- **適用**：材料中有 ELF（`7F 45 4C 46`）、PE（`MZ` 開頭且偏移 `0x3C` 指向 `PE\0\0`）、Mach-O（`FE ED FA CE`／`CF FA ED FE` 及其反序，或 fat 檔 `CA FE BA BE` 後接架構數量）、目標檔 `.o`、靜態庫 `.a`（`!<arch>` 開頭）或共享庫，需要確認架構、找出檢查邏輯、常數表與字串引用。
- **排除**：`CA FE BA BE` 後接的是 class 版本號（主版本通常在 45–70 之間）時是 JVM 位元組碼，改讀 `bytecode-and-firmware-unpacking.md`；只需動態確認行為時改讀 `cross-arch-dynamic-observation.md`。
- **先回答的四個問題**：(1) 類型與架構、位元數、端序；(2) 靜態或動態連結、解譯器路徑；(3) 符號是否剝離、是否有除錯段；(4) 入口點、`main` 或等效函式位置。

## 2. 核心原理與工具能力邊界

工具來源分兩類，彼此限制不同，報錯時先看是哪一類：

| 來源 | 工具 | 用途與限制 |
| --- | --- | --- |
| 工具清單已探測條目 | `file` | 一行格式結論；只看檔頭，不代表內容完整或未被改動 |
| 工具清單已探測條目 | `objdump` | `-d`／`-D` 反組譯、`-h` 段表、`-t`／`-T` 符號、`-s -j .rodata` 段內容；底座版本只支援宿主 x86 系列，其他架構會報 `can't disassemble for architecture` |
| 工具清單已探測條目 | `r2` | 多架構反組譯與函式／交叉引用分析（`-A` 後 `afl`、`pdf @ sym.main`、`izz`、`axt`）；可用 `-a`／`-b` 指定架構與位元數；分析結果是啟發式 |
| 工具清單已探測條目 | `checksec` | 有兩個入口：PATH 首位是 pwntools 版本，底座版本在 `/usr/bin/checksec`；兩者輸出格式不同，引用時寫明用的是哪一個 |
| 工具清單已探測條目 | `patchelf` | 讀寫解譯器與 `RUNPATH`（`--print-interpreter`、`--print-needed`）；只改副本，不改 `materials/` 原檔 |
| 底座 `binutils` 套件附帶 | `readelf`、`strings`、`nm` | `readelf -h -l -S -s -d` 讀 ELF 結構，不依賴反組譯器架構支援；`strings -a -t x` 列字串及其檔案偏移；這些不在工具清單逐項探測中，失敗時先確認命令存在 |
| 標記 `needs_build`（未安裝） | `ghidra` | 不可用；不要在步驟中假定有反編譯器，改用 `r2` 與 `objdump` 交叉核對 |

原理要點：

- **段（section）與節區（segment）**：連結視圖看 `readelf -S`，載入視圖看 `readelf -l`；剝離符號只去掉 `.symtab`，動態符號 `.dynsym` 仍在，`objdump -T` 可列出匯入函式。
- **字串與常數**：唯讀資料多在 `.rodata`／`.rdata`／`__cstring`；字串被逐字元組合或異或編碼時 `strings` 看不到，需在反組譯中找立即數與迴圈。
- **保護屬性**：NX、PIE、RELRO、Canary、FORTIFY 影響位址是否固定與執行時佈局，靜態分析時用來決定是否需要處理位址重定位，不作為行為結論。
- **PE 與 Mach-O**：`objdump` 可讀 PE 段表；Mach-O 主要靠 `r2` 與 `file`，fat 檔先確認要分析的是哪一個架構切片。

## 3. 常見誤判與反例

- **副檔名或題目敘述 ≠ 格式**：`.bin`、`.dat` 可能是 ELF、映像或純資料；以魔術字節與 `file` 為準。
- **`objdump` 報不支援架構 ≠ 檔案損壞**：ARM、MIPS、RISC-V 等產物在底座 `objdump` 上必然失敗，改用 `r2 -a <arch>` 或 `gdb-multiarch` 的反組譯；`readelf` 仍可讀結構。
- **`strings` 無結果 ≠ 無關鍵字串**：短字串（預設下限 4 位元組）、寬字元（需 `-e l`）、執行時拼接或解碼的字串都會漏掉。
- **剝離符號 ≠ 無法定位 `main`**：從入口點追 `__libc_start_main` 的第一個參數，或由字串交叉引用回推使用該字串的函式。
- **`r2` 自動分析的函式邊界 ≠ 真實邊界**：遇到跳表、內嵌資料或混淆時邊界會錯，關鍵函式以手動 `af` 與 `pd` 逐段核對。
- **反組譯中的位址 ≠ 執行時位址**：PIE 產物的位址是相對基址，與動態觀察對照時要換算偏移。
- **兩個 `checksec` 結論衝突**：多半是讀取欄位與版本不同，以 `readelf -l`（`GNU_STACK`、`GNU_RELRO`）與 `readelf -d`（`BIND_NOW`、`FLAGS`）的原始欄位裁決。

## 4. 結果解釋與無害本地功能驗證

- **結構結論可重現**：同一結論至少由兩個來源支撐（例如 `readelf -S` 與 `r2 iS`），記錄命令、檔案 SHA-256 與輸出區間。
- **還原邏輯先用自寫樣本驗證**：在 `work/` 內寫一個最小 C 程式，包含與推測相同結構的常數表與比較迴圈，用 `gcc -O0` 與 `-O2` 各編一份，確認自己的判讀方式能從反組譯中正確讀回已知常數，再套用到題目產物。

```sh
cat > sample.c <<'EOF'
#include <stdio.h>
static const unsigned char k[4] = {0x11, 0x22, 0x33, 0x44};
int main(void) { unsigned s = 0; for (int i = 0; i < 4; i++) s = s * 31 + k[i]; printf("%u\n", s); return 0; }
EOF
gcc -O0 -o sample_o0 sample.c && gcc -O2 -o sample_o2 sample.c
readelf -S sample_o2 | grep -E 'rodata|text'
objdump -s -j .rodata sample_o2
r2 -q -A -c 'pdf @ main' sample_o0
```

- **以腳本重算代替心算**：從反組譯抄出的常數與運算，用 Python 腳本重算並與自寫樣本的實際輸出比對，一致後才寫成工作簿事實。

## 5. 可複用分析工件與證據綁定

- **反組譯導出**：關鍵函式的 `objdump -d --start-address --stop-address` 或 `r2 pdf` 輸出存入 `work/`，以 `ctf_artifact_publish(source="file")` 發布，在工作簿寫明函式名、位址範圍與產物 SHA-256。
- **結構摘要**：段表、符號、匯入函式與保護屬性的整理結果由一次 `ctf_job_run` 產生時，以 `source="job"` 發布，避免手抄。
- **腳本工件**：常數還原或位元組解析腳本單獨發布，交回時附用法與已通過的自寫樣本驗證說明，下一角色可直接重跑。
- **缺口記錄**：架構不受工具支援、符號缺失或分析結果存疑的部分，寫成待驗證項與缺口，不寫成已確定事實。
