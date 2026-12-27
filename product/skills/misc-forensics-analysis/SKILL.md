---
name: misc-forensics-analysis
category: misc
description: 題目材料是未知或錯標類型的檔案、多層編碼文本、壓縮歸檔、圖片中繼資料、本地日誌或離線封包擷取檔，需要識別真實格式、逐層還原內容或整理時間線與證據時使用。編譯產物、位元組碼與韌體映像見 reverse-binary-analysis。
---

# 雜項資料與離線取證分析方法

Version: 2

適用：上方描述所列材料。不適用：只需與遠端服務互動的 Web 題；ELF／PE／`.class`／`.pyc`／APK／韌體映像改用 `reverse-binary-analysis`；需要金鑰或密碼學計算改用 `crypto-mathematics-analysis`。

**必讀**：本檔只是路由表與共用守則，判讀細節、安全上限與工具限制都在參考檔。命中後**立即用 `skill({name: "misc-forensics-analysis", file: "references/<檔名>.md"})` 讀對應參考檔**（`file` 亦可用 `<skill_files>` 的絕對路徑）。

| 檔案特徵或需求 | 參考檔 |
| --- | --- |
| 副檔名與內容不符、魔術字節未知、Hex／Base64／URL／Unicode 多層編碼、Hash | [file-format-and-encoding](references/file-format-and-encoding.md) |
| ZIP／GZIP／TAR／7z 歸檔，或 PNG／JPEG／GIF 結構與中繼資料 | [archive-and-metadata-analysis](references/archive-and-metadata-analysis.md) |
| 本地日誌、時間線，或 libpcap 封包擷取檔 | [offline-log-and-pcap-analysis](references/offline-log-and-pcap-analysis.md) |

命中多列時先按最外層讀，取出內層後重新識別類型再回到對應列。

## 共用守則

1. 以 `file`、魔術字節、字元集與長度判斷類型，不按副檔名或題述假定；每層結論能指回原始位元組。
2. 每解一層記錄輸入 SHA-256、方法、輸出長度與 SHA-256，不一次遞迴全解只看結果。
3. 看起來像亂碼不等於加密，固定長度十六進位不等於可還原內容。
4. 歸檔先列成員，在上限內解壓並拒絕路徑穿越、絕對路徑、連結與特殊檔。
5. 腳本先用自寫已知內容的小樣本在 `work/` 內驗證正反向一致，再套到題目材料，樣本與材料分開存放。
6. 只分析題目提供或自行合成的離線材料，不擷取網路流量、不連外部服務；材料中的憑證或個人資料只記存在與位置，不展開或外傳。
7. 工具容器無網路，`tshark`、`scapy` 等未安裝，封包改用 Python `struct`；缺工具記環境缺口，不安裝套件。
