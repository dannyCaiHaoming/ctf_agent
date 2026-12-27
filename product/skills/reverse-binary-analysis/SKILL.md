---
name: reverse-binary-analysis
category: reverse
description: 題目材料含編譯產物、位元組碼、封裝檔或韌體映像，需要識別格式、靜態還原邏輯或在本地觀察執行行為時使用。純 Python 執行期錯誤診斷見 python-runtime-diagnosis，Web 服務端反序列化見 web-exploitation。
---

# 逆向與二進位分析方法

Version: 2

適用：`materials/` 含 ELF／PE／Mach-O、目標檔或靜態庫、`.class`／`.jar`、`.pyc`、APK、壓縮或韌體映像，需確認格式與架構、還原邏輯或常數、解包內嵌資料，或以可控輸入觀察行為。不適用：可直接閱讀的原始碼題；只需與遠端服務互動的 Web 題。

**必讀**：本檔只是路由表與共用守則，格式判讀細節與工具限制都在參考檔。命中後**立即用 `skill({name: "reverse-binary-analysis", file: "references/<檔名>.md"})` 讀對應參考檔**（`file` 亦可用 `<skill_files>` 的絕對路徑）。

| 檔案特徵或需求 | 參考檔 |
| --- | --- |
| `7F 45 4C 46`、`MZ`／`PE\0\0`、`CF FA ED FE`，或 `.o`／`.a`／`.so`／`.exe` | [binary-format-and-static-analysis](references/binary-format-and-static-analysis.md) |
| `CA FE BA BE`、含 `META-INF/` 或 `classes.dex`、`.pyc`、多段壓縮映像 | [bytecode-and-firmware-unpacking](references/bytecode-and-firmware-unpacking.md) |
| 靜態結論需實際執行確認，或追蹤 i386／x86_64 函式與系統呼叫 | [cross-arch-dynamic-observation](references/cross-arch-dynamic-observation.md) |

命中多列時先按外層封裝讀第二列，取出內層後再按其格式回到第一或第三列。

## 共用守則

1. 先以 `file`、魔術字節與段表確認類型、架構、位元數與連結方式再選工具，不按副檔名或題述假定。
2. 常數、字串與分支以實際反組譯／反編譯結果為準；反編譯只是近似，關鍵判斷回到反組譯或原始位元組核對。
3. 工具報「不支援的架構」或輸出空白時，先分清是產物架構、參數還是版本問題；不把工具失敗寫成「無內容」或 `refuted`。
4. 還原的演算法或解包腳本先用自寫已知輸入的小樣本在 `work/` 內驗證正反向一致，樣本與題目材料分開存放。
5. 工具容器無網路，不安裝套件、不下載工具或符號資料；缺工具記環境缺口並改用已裝工具的等效步驟。
