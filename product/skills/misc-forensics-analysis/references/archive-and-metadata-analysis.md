---
description: ZIP／TAR 歸檔成員列舉與安全解壓、圖片結構與中繼資料提取時
---
# 歸檔安全解壓與圖片中繼資料分析（Archive & Metadata Analysis）

## 1. 技術特徵與適用條件

- **適用**：材料是 ZIP（`PK\x03\x04`）、GZIP（`1F 8B`）、TAR（偏移 257 為 `ustar`）、7z、bzip2、xz、zstd 等歸檔或壓縮流，可能巢狀或損壞；或是 PNG／JPEG／GIF 圖片，需要讀尺寸、色彩模式、區塊結構、EXIF 與註解欄位，並把檔案內容與中繼資料關聯起來。
- **排除**：歸檔解出的內層是 ELF、`.class`、APK 或韌體映像時改讀 `reverse-binary-analysis`；成員內容是編碼文本時改讀 `file-format-and-encoding.md`。
- **先回答的三個問題**：(1) 歸檔有幾層、各層成員數與宣告大小；(2) 是否有路徑穿越、連結或特殊檔；(3) 圖片結構檢查是否通過、中繼資料欄位來自哪個區塊。

## 2. 核心原理與工具能力邊界

| 工具 | 用途 | 限制 |
| --- | --- | --- |
| `7z` | 多格式列表與解壓（`7z l -slt`、`7z x -o<dir>`） | 列表中的大小是宣告值，損壞時可能不可信 |
| `unzip`、`tar`、`gzip`、`bzip2`、`xz`、`zstd` | 各格式列表（`unzip -l`、`tar -tvf`）、完整性測試（`unzip -t`、`gzip -t`） | 預設解壓行為不檢查上限，不要直接對未檢查歸檔使用 |
| `binwalk` | 掃描嵌入檔頭與壓縮流偏移 | 簽名比對是啟發式，會有誤報與重疊 |
| Python `zipfile`、`tarfile`、`gzip` | 讀成員資訊並在程式內強制上限 | `ZipInfo.file_size` 是宣告值，需在讀取時再計實際位元組 |
| `exiftool` | 讀 EXIF／XMP／IPTC／PNG 文字區塊（`exiftool -a -G1 -s`） | 只讀欄位，不判斷真偽 |
| `pngcheck` | PNG 區塊與 CRC 檢查（`pngcheck -v`） | 只支援 PNG |
| `PIL`（Pillow） | 尺寸、模式、格式、`info` 與 `getexif()`；像素層讀值 | 截斷檔載入會丟例外，需捕捉並記錄 |

**安全解壓明確上限**（任一超過即停止並記錄拒絕原因，不部分寫出）：

| 項目 | 上限 | 拒絕原因 |
| --- | --- | --- |
| 單一歸檔成員數 | `<= 64` | 成員數超限 |
| 單一成員解壓後大小 | `<= 1 MiB` | 單檔超限 |
| 累計解壓大小（所有層合計） | `<= 4 MiB` | 累計超限 |
| 巢狀深度（最外層為 1） | `<= 3` | 深度超限 |
| 成員路徑 | 不得含 `..` 段、不得為絕對路徑或含磁碟代號 | 路徑穿越 |
| 成員類型 | 只允許一般檔與目錄；拒絕 symlink、hardlink、FIFO、字元／區塊裝置 | 連結或特殊檔 |

大小以實際讀出的位元組計算，不信任標頭宣告值；解壓目標固定為 `work/` 下新建空目錄。

圖片結構要點：PNG 由簽名後的區塊（`IHDR`、`tEXt`／`zTXt`／`iTXt`、`IDAT`、`IEND`）組成，每塊帶 CRC；JPEG 由 `FF xx` 標記段組成，EXIF 在 `APP1`、註解在 `COM`；GIF 有邏輯螢幕描述與擴充區塊（含註解擴充）。`IEND` 或 `FF D9` 之後的附加資料不屬於圖片本身。

## 3. 常見誤判與反例

- **宣告大小 ≠ 實際大小**：壓縮比極高的成員宣告值可能被改小；以串流讀取並計數為準。
- **`unzip -t` 失敗 ≠ 加密**：常見原因是截斷、偏移錯位或外層有附加檔頭；先用 `xxd` 看中央目錄（`PK\x05\x06`）是否存在。
- **`binwalk` 命中 ≠ 真實內嵌檔**：以實際解壓成功與長度合理性確認。
- **EXIF 欄位 ≠ 事實**：拍攝時間、設備與座標都可被任意改寫，只能記錄為「檔案宣告」。
- **`pngcheck` 通過 ≠ 沒有附加資料**：`IEND` 之後的位元組不影響檢查結果，需另外比對檔案長度與 `IEND` 結束位置。
- **檔案時間 ≠ 事件時間**：解壓後的修改時間取自歸檔標頭，可能與內容描述的時間不同。

## 4. 結果解釋與無害本地功能驗證

- **先列、再檢、後解**：成員清單 → 安全檢查 → 上限內解壓 → 對每個輸出重新識別類型；巢狀層每進一層深度加一並沿用累計大小。
- **自寫樣本驗證守衛**：以合成歸檔確認上限與拒絕條件都能生效。

```sh
python3 - <<'EOF'
import io, tarfile, zipfile, posixpath
MAX_MEMBERS, MAX_MEMBER, MAX_TOTAL = 64, 1 << 20, 4 << 20
def check_name(name):
    if name.startswith('/') or '\\' in name or ':' in name.split('/')[0]:
        raise ValueError('absolute path')
    if '..' in posixpath.normpath(name).split('/'):
        raise ValueError('path traversal')
def safe_tar(data, total=0):
    with tarfile.open(fileobj=io.BytesIO(data)) as tf:
        members = tf.getmembers()
        if len(members) > MAX_MEMBERS: raise ValueError('too many members')
        out = {}
        for m in members:
            check_name(m.name)
            if m.issym(): raise ValueError('symlink')
            if m.islnk(): raise ValueError('hardlink')
            if m.isdir(): continue
            if not m.isfile(): raise ValueError('special file')
            body = tf.extractfile(m).read(MAX_MEMBER + 1)
            if len(body) > MAX_MEMBER: raise ValueError('member too large')
            total += len(body)
            if total > MAX_TOTAL: raise ValueError('total too large')
            out[m.name] = body
        return out, total
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode='w') as tf:
    info = tarfile.TarInfo('../escape.txt'); info.size = 3
    tf.addfile(info, io.BytesIO(b'abc'))
try: safe_tar(buf.getvalue())
except ValueError as e: print('rejected:', e)
EOF
```

- **圖片自查**：用 `PIL` 生成小 PNG 並寫入 `tEXt` 註解，以 `exiftool`、`pngcheck -v` 與 `PIL.Image.open().info` 三方讀回同一欄位，確認工具鏈一致後再處理題目材料。
- **結果解釋**：拒絕時寫明觸發的上限項目與成員名稱；損壞時寫明失敗位置（偏移、成員、區塊名）與錯誤類別，不以忽略錯誤的方式取得部分內容後當作完整結論。

## 5. 可複用分析工件與證據綁定

- **成員清單**：每層的成員名、類型、宣告與實際大小、SHA-256 與深度整理成清單；由 `ctf_job_run` 產生時以 `source="job"` 發布。
- **中繼資料表**：圖片欄位、來源區塊與工具名稱並列，與檔案 SHA-256 綁定，寫明哪些欄位只是檔案宣告。
- **解壓腳本**：含上限守衛的解壓腳本單獨發布，附合成樣本拒絕與通過的驗證說明。
- **缺口記錄**：超限被拒、損壞無法讀取或格式不支援的成員，寫成缺口與待驗證項。
