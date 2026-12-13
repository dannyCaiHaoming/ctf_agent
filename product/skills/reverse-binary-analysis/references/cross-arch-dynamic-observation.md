---
description: x86 系列程式在本地 user-mode 模擬或原生下斷點與追蹤系統呼叫時
---
# 跨架構與本地動態觀察（Cross-Arch Dynamic Observation）

## 1. 技術特徵與適用條件

- **適用**：靜態分析得出的常數、分支或解碼結果需要以實際執行確認；或程式是 x86_64／i386 Linux 產物，需要在可控輸入下觀察函式呼叫、系統呼叫、記憶體內容與暫存器。
- **排除**：工具清單僅探測並預裝 x86 系列的 user-mode 模擬器與 sysroot（`qemu-x86_64`、`qemu-i386`）；ARM、MIPS、RISC-V 等動態連結產物缺少預裝 sysroot，預設以靜態分析為主並改讀 `binary-format-and-static-analysis.md`；Windows PE 與 Mach-O 不能在本地執行，同樣只做靜態分析。
- **環境前提**：工具容器為 x86_64、無網路，`ctf_job_run` 在 `work/` 內執行；只觀察本地程式在自寫或題目提供輸入下的行為，不連線任何外部服務。

## 2. 核心原理與工具能力邊界

| 工具清單已探測條目 | 用途 | 限制 |
| --- | --- | --- |
| `qemu-x86_64` | x86_64 程式的 user-mode 執行；`-L <sysroot>` 指定動態連結器與函式庫根目錄，`-strace` 列系統呼叫，`-g <port>` 開 gdb 遠端除錯樁 | 只模擬 x86_64；行程內執行，不模擬核心與裝置 |
| `qemu-i386` | i386 程式的 user-mode 執行，參數同上 | 只模擬 32 位元 x86 |
| `gdb-multiarch` | 原生或連接 qemu 除錯樁下斷點、單步、查看暫存器與記憶體；也可對非 x86 產物做靜態反組譯（`set architecture` 後 `disassemble`） | 非 x86 產物無法在本地實際執行 |
| `x86_64-linux-gnu-gcc`、`i686-linux-gnu-gcc` | 編譯自寫的對照樣本（可加 `-static` 去除函式庫依賴） | 只產生 x86 系列產物 |
| `strace` | 原生執行下追蹤系統呼叫（`-f` 跟子行程，`-e trace=` 篩選） | 只追蹤原生行程，不能附著到 qemu 內的客體行程 |
| `ltrace` | 原生執行下追蹤動態函式庫呼叫 | 靜態連結或已剝離 PLT 的產物看不到呼叫 |

- **sysroot**：`qemu-x86_64` 搭配 `/usr/x86_64-linux-gnu`，`qemu-i386` 搭配 `/usr/i686-linux-gnu`；動態連結的 i386 程式若不給 `-L`，會因找不到 `ld-linux.so.2` 而失敗。
- **原生與模擬的選擇**：x86_64 程式可直接原生執行並配合 `strace`／`ltrace`／`gdb-multiarch`；i386 程式在容器缺少 32 位元執行環境時，經 `qemu-i386 -L /usr/i686-linux-gnu` 執行；要對比兩種執行方式時，以同一輸入各跑一次並比對輸出。
- **題目附帶函式庫**：材料附有特定 `libc` 或連結器時，複製到 `work/` 後用 `patchelf --set-interpreter` 與 `--set-rpath` 修改副本，或以 `-L` 指向含這些檔案的目錄；不改 `materials/` 原檔。
- **斷點定位**：未剝離符號可直接 `break main`；剝離產物以入口點或靜態分析得到的偏移加上執行時基址設斷點（PIE 產物在 `starti` 後以 `info proc mappings` 取基址）。

## 3. 常見誤判與反例

- **`Exec format error` ≠ 檔案損壞**：通常是架構或位元數不符，先回到 `file` 確認，再選 `qemu-i386` 或改為純靜態分析。
- **`No such file or directory` 但檔案存在**：多半是動態連結器路徑不存在，補 `-L` 或以 `patchelf --print-interpreter` 確認。
- **模擬下行為 ≠ 原生行為**：user-mode 模擬對部分系統呼叫、訊號與計時的處理與原生不同；涉及計時、`ptrace` 自檢或環境探測的分支，結論要註明在哪種執行方式下觀察。
- **`strace` 看不到 qemu 內程式的呼叫**：`strace qemu-i386 ...` 追蹤的是模擬器本身，客體系統呼叫要用 `qemu-i386 -strace`。
- **斷點未命中 ≠ 函式未執行**：PIE 基址未換算、斷點設在 PLT 而非實作、或程式先 `fork`，都會造成未命中；用 `set follow-fork-mode` 與重新計算位址排查。
- **一次輸出符合預期 ≠ 邏輯已還原**：至少用兩組不同的自寫輸入，比對實測輸出與靜態推導結果。

## 4. 結果解釋與無害本地功能驗證

- **先驗證觀察工具鏈本身**：用自寫小程式確認 qemu、sysroot、斷點與系統呼叫追蹤都能正常工作，再對題目產物使用同一流程。

```sh
cat > probe.c <<'EOF'
#include <stdio.h>
#include <string.h>
int check(const char *s) { return (int)strlen(s) * 7 + 3; }
int main(int argc, char **argv) { printf("%d\n", check(argc > 1 ? argv[1] : "abc")); return 0; }
EOF
i686-linux-gnu-gcc -O0 -o probe32 probe.c
x86_64-linux-gnu-gcc -O0 -o probe64 probe.c
qemu-i386 -L /usr/i686-linux-gnu ./probe32 hello
qemu-i386 -L /usr/i686-linux-gnu -strace ./probe32 hello 2>&1 | tail -n 5
./probe64 hello
gdb-multiarch -q -batch -ex 'break check' -ex run -ex 'info registers rdi' -ex 'x/s $rdi' --args ./probe64 hello
strace -f -e trace=write ./probe64 hello
```

- **除錯樁連線**：`qemu-i386 -L /usr/i686-linux-gnu -g 1234 ./probe32 &` 後，以 `gdb-multiarch -q -batch -ex 'target remote 127.0.0.1:1234' -ex 'break main' -ex continue -ex 'info registers'` 連接本機迴環位址；只連本機埠，不對外開放。
- **退出碼與錯誤輸出**：每次執行分開記錄 stdout、stderr 與退出碼（shell `$?`；被訊號終止時為 `128+N`）；非零退出碼與錯誤訊息是程式的正常觀察結果，先與靜態分析中的錯誤分支、`exit` 參數對照，再判斷是輸入不符、環境缺失（找不到連結器或函式庫）還是程式本身的預期失敗路徑，不要把非零退出直接寫成工具故障。
- **結果解釋**：把斷點處的參數、返回值與系統呼叫序列，和靜態分析推導的值逐項對照；不一致時先懷疑位址換算與執行方式差異，再懷疑靜態判讀。

## 5. 可複用分析工件與證據綁定

- **執行記錄**：斷點輸出、`-strace`／`strace` 摘要等由一次 `ctf_job_run` 產生的結果，直接以 `source="job"` 發布並在工作簿引用，不另抄進 `work/*.txt`。
- **除錯腳本**：gdb 批次命令檔或啟動腳本單獨發布，寫明執行方式（原生或 qemu）、sysroot 與輸入，下一角色可原樣重跑。
- **對照樣本**：自寫的驗證程式與其輸出一併發布，作為工具鏈可用的證據；與題目產物的觀察結果分開引用。
- **缺口記錄**：架構不受本地模擬支援、模擬與原生行為不一致或斷點無法命中的部分，寫成缺口與待驗證項，並註明已嘗試的方式。
