---
description: JVM／Python 位元組碼反編譯、APK 與封裝／韌體映像逐層解包時
---
# 位元組碼反編譯與封裝／韌體解包（Bytecode & Firmware Unpacking）

## 1. 技術特徵與適用條件

- **適用**：材料或已解出的內層檔案是 JVM `.class`（`CA FE BA BE` 後接次／主版本號）、`.jar`／`.war`（ZIP 且含 `META-INF/`）、Python `.pyc`（前 4 位元組為版本相關魔術值，後接旗標與時間戳或雜湊）、Android APK（ZIP 且含 `AndroidManifest.xml`、`classes*.dex`）、或由多段壓縮資料、檔案系統映像與檔頭拼成的韌體／封裝映像。
- **排除**：外層解包後得到原生 ELF／PE 時，改讀 `binary-format-and-static-analysis.md`；需要實際執行內層程式時改讀 `cross-arch-dynamic-observation.md`。
- **先回答的三個問題**：(1) 封裝共有幾層、每層的格式與偏移；(2) 位元組碼版本與目標執行環境版本；(3) 反編譯輸出中哪些部分需要回到原始位元組核對。

## 2. 核心原理與工具能力邊界

| 工具清單已探測條目 | 用途 | 限制 |
| --- | --- | --- |
| `cfr` | `.class`／`.jar` 反編譯為 Java 原始碼（`cfr <jar> --outputdir work/<dir>`） | 對混淆、`invokedynamic` 與新版語法可能輸出註解形式的失敗區塊 |
| `jadx` | `.jar`、`.dex`、APK 反編譯（`jadx -d work/<dir> <輸入>`） | 輸出為近似 Java；失敗方法會標註並保留 smali 形式片段 |
| `apktool` | APK 資源與 `AndroidManifest.xml` 解碼、smali 反組譯（`apktool d -o work/<dir> <apk>`） | 只做解碼與重組，不產生 Java 原始碼 |
| `binwalk` | 掃描映像中已知檔頭、壓縮流與檔案系統的偏移（不加參數為掃描；`-e` 解出） | 簽名比對是啟發式，會有誤報與重疊結果 |
| `7z` | ZIP、7z、tar、gzip、xz、cpio 與部分映像格式列表與解包（`7z l`、`7z x -o<dir>`） | 對專有格式只能列出無法解出 |
| `exiftool` | 讀檔案中繼資料與嵌入欄位 | 只讀欄位，不判斷內容真偽 |
| `foremost` | 按檔頭／檔尾切割嵌入檔案 | 不理解容器結構，碎片化或壓縮資料會切錯 |
| `fls (sleuthkit)` | 列出檔案系統映像中的檔案與已刪除項目 | 需映像本身是支援的檔案系統，分割區映像要先給偏移 |

- **未預裝**：`dex2jar`、`smali` 屬 `needs_build` 未安裝項目；DEX 直接交給 `jadx`，smali 層級檢視用 `apktool d`。
- **`.pyc` 無專用反編譯器**：用 Python 標準庫 `marshal` 與 `dis` 讀取，但 `marshal` 格式隨直譯器版本變化，只有魔術值與容器內 Python 版本相符才能直接載入；不符時改為依版本欄位手動解析常數表與名稱表，並記錄版本缺口。
- **JVM 版本**：class 主版本號對應編譯目標版本（52 為 8、61 為 17）；需要重新編譯驗證時用工具清單 `java_homes` 中對應版本的 `javac` 或 `--release`。
- **逐層解包原則**：每解一層記錄偏移、長度、格式與 SHA-256，再對產物重新識別格式；不要一次遞迴全解後只看最終結果。

## 3. 常見誤判與反例

- **反編譯原始碼 ≠ 執行語意**：`cfr` 與 `jadx` 對同一方法結果不同時，以 `javap -c -p`（JDK 附帶）或 smali 反組譯裁決。
- **`binwalk` 簽名 ≠ 真實內嵌檔**：小段隨機資料可能匹配某壓縮格式檔頭；以實際解壓成功與長度合理性確認。
- **解包失敗 ≠ 加密**：常見原因是偏移錯一位、外層還有自訂檔頭、或壓縮流被截斷；先用 `xxd` 看邊界位元組與熵分佈再下結論。
- **`.pyc` 載入報 `bad marshal data` ≠ 檔案被破壞**：多半是直譯器版本與魔術值不符，或前置檔頭長度判斷錯（3.7 起為 16 位元組）。
- **APK 中只看 Java 層**：原生邏輯可能在 `lib/<abi>/*.so`，需把 `.so` 交給原生二進位分析；資源與 `assets/` 中的檔案也可能是第二層封裝。
- **混淆名稱 ≠ 無意義**：單字母類別與方法名仍可用字串引用、呼叫圖與常數回推用途。

## 4. 結果解釋與無害本地功能驗證

- **反編譯可信度**：關鍵方法同時保存反編譯輸出與位元組碼層輸出，兩者一致的部分才寫成事實。
- **`javap` 與 `cfr` 交叉核對**：對同一類別執行 `javap -c -p -constants <Class>` 與 `cfr`，逐項比對方法簽名、常數池字串／數值與分支條件；不一致處以 `javap` 位元組碼為準，並在結論中標明哪些部分只出自反編譯推測。
- **自寫樣本驗證工具鏈**：在 `work/` 內自製已知內容的封裝，確認解包流程與偏移計算正確後再處理題目材料。

```sh
printf 'sample content line\n' > inner.txt
7z a -tzip layer1.zip inner.txt >/dev/null
{ printf 'HDR0'; cat layer1.zip; } > image.bin
binwalk image.bin
python3 - <<'EOF'
data = open('image.bin', 'rb').read()
off = data.find(b'PK\x03\x04')
open('carved.zip', 'wb').write(data[off:])
print('zip offset', off)
EOF
7z l carved.zip
```

- **`.pyc` 自查**：用容器內 Python 對自寫小函式 `py_compile` 生成 `.pyc`，以 `marshal.loads(data[16:])` 與 `dis.dis` 讀回，確認自己的解析方式能還原常數與控制流，再判斷題目 `.pyc` 的版本是否相同。

## 5. 可複用分析工件與證據綁定

- **解包清單**：每層的偏移、長度、格式、SHA-256 與所用命令整理成一份清單；由 `ctf_job_run` 產生時以 `source="job"` 發布。
- **反編譯目錄**：只發布與結論相關的類別或方法輸出（`source="file"`），在工作簿寫明來源檔、類名與方法簽名，不整包發布大型反編譯目錄。
- **解包與解析腳本**：自寫的切割、解壓或常數表解析腳本單獨發布，附自寫樣本驗證通過的說明，便於下一角色重跑。
- **缺口記錄**：版本不符、未支援格式或反編譯失敗的區塊寫成缺口與待驗證項，並註明已嘗試的替代工具。
