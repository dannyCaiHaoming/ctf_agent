---
description: 檔案真實類型識別、完整性 Hash 與多層編碼逐層還原時
---
# 檔案類型識別與多層編碼還原（File Format & Encoding）

## 1. 技術特徵與適用條件

- **適用**：檔案副檔名與內容不符（例如 `.txt` 實為 PNG 或 ZIP）、魔術字節不熟悉、需要以 Hash 確認檔案完整性或兩份檔案是否相同；或文本看起來是 Hex、Base64、URL 百分比編碼、`\uXXXX`／HTML 實體、不同字元集（UTF-8／UTF-16／Latin-1），需要逐層還原。
- **排除**：內容是 ELF／PE／`.class`／`.pyc` 等編譯產物時改讀 `reverse-binary-analysis`；是歸檔或圖片時改讀 `archive-and-metadata-analysis.md`；確定需要金鑰或屬密碼學計算時改用 `crypto-mathematics-analysis`。
- **先回答的三個問題**：(1) 魔術字節與 `file` 結論是什麼；(2) 內容是文本還是二進位、字元集與長度特徵為何；(3) 每一層還原後輸出是否比輸入更有結構。

## 2. 核心原理與工具能力邊界

| 工具 | 用途 | 限制 |
| --- | --- | --- |
| `file` | 依魔術字節給一行類型結論（`file -b`、`file --mime-type`） | 只看檔頭；檔頭正確不代表內容完整 |
| `xxd` | 位元組檢視（`xxd -l 64`）與十六進位往返（`xxd -r -p`） | 只顯示位元組，不做格式判斷 |
| `strings` | 列出可列印字串與偏移（`strings -a -t x`，寬字元加 `-e l`） | 短字串與執行時拼接的內容會漏掉 |
| `sha256sum` 與 Python `hashlib` | 檔案完整性與去重（`hashlib.sha256(data).hexdigest()`） | Hash 只證明位元組相同，不說明來源或語意 |
| Python `base64`、`binascii`、`urllib.parse`、`codecs`、`json` | Base64／Base32／Hex／URL／字元集／JSON 轉換 | `b64decode` 預設會略過非法字元，需加 `validate=True` 才能嚴格判斷 |

常見魔術字節：PNG `89 50 4E 47 0D 0A 1A 0A`、JPEG `FF D8 FF`、GIF `47 49 46 38`、ZIP `50 4B 03 04`、GZIP `1F 8B`、7z `37 7A BC AF 27 1C`、PDF `25 50 44 46`、ELF `7F 45 4C 46`；TAR 在偏移 257 有 `ustar`。

編碼判別特徵：

- **Hex**：只含 `0-9a-fA-F`，長度為偶數；`bytes.fromhex` 可直接還原。
- **Base64**：字元集 `A-Za-z0-9+/`，結尾 0–2 個 `=`，長度為 4 的倍數；URL-safe 變體用 `-_`；Base32 為大寫字母與 `2-7`。
- **URL 編碼**：出現 `%XX` 與 `+`；用 `urllib.parse.unquote_to_bytes` 還原為位元組，避免過早套用字元集。
- **Unicode／字元集**：`\uXXXX`、`&#NNN;`、BOM（`EF BB BF`、`FF FE`）；UTF-16 文本每隔一個位元組為 `00`。
- **序列化格式**：JSON、CSV、XML 先用標準庫解析，解析成功才算確認結構。

**編碼、壓縮、加密與 Hash 的區分**：編碼可逆、無金鑰、輸出字元集受限；壓縮可逆、有格式檔頭、熵高；加密需金鑰、輸出近似隨機且無可辨識檔頭；Hash 定長、不可逆（MD5 32、SHA-1 40、SHA-256 64 個十六進位字元）。

## 3. 常見誤判與反例

- **副檔名 ≠ 類型**：以魔術字節與 `file` 為準；`file` 回報 `data` 時改看前後位元組與熵分佈，不要直接判定為加密。
- **能被 Base64 解碼 ≠ 是 Base64**：任意長度為 4 倍數的英數字串都能「解碼」；解出結果沒有結構（非可列印、無檔頭）時要回頭重判。
- **十六進位字串 ≠ 可還原內容**：長度 32／40／64 的十六進位字串常是 Hash，只能比對，不能「解碼」回原文。
- **亂碼 ≠ 加密**：常見原因是字元集錯誤（UTF-8 位元組被當 Latin-1 顯示）、少解一層或多解一層。
- **編碼層順序**：URL 編碼包 Base64 時 `+`、`/`、`=` 會被轉為 `%2B`、`%2F`、`%3D`；先 URL 還原再 Base64 解碼，順序顛倒會得到錯誤結果。
- **Hash 相同 ≠ 語意相同的反向推論**：內容語意相同但換行符、BOM 或結尾空白不同時 Hash 會不同，比較前要說明是否正規化。

## 4. 結果解釋與無害本地功能驗證

- **每層都可驗證**：一層的輸出必須能用相反操作回到上一層輸入；做不到時表示判斷錯誤或資料有損。
- **自寫樣本驗證工具鏈**：先用已知內容在 `work/` 內做一次完整往返，確認自己的還原流程正確。

```sh
python3 - <<'EOF'
import base64, binascii, hashlib, urllib.parse
plain = 'sample record line 42'.encode()
layer1 = binascii.hexlify(plain)                 # Hex
layer2 = base64.b64encode(layer1)                # Base64
layer3 = urllib.parse.quote(layer2.decode(), safe='')  # URL
back = binascii.unhexlify(base64.b64decode(urllib.parse.unquote_to_bytes(layer3), validate=True))
assert back == plain
print(layer3)
print('sha256', hashlib.sha256(back).hexdigest())
EOF
printf '\x89PNG\r\n\x1a\n' > fake.txt && file -b fake.txt && xxd -l 8 fake.txt
```

- **結果解釋**：結論寫成「第 N 層：方法、輸入長度、輸出長度、輸出 SHA-256」；遇到非法字元或字元集解碼失敗時記錄失敗位置與原因（例如 `binascii.Error`、`UnicodeDecodeError` 的偏移），不要以忽略錯誤的方式強行產出結果。

## 5. 可複用分析工件與證據綁定

- **類型識別記錄**：`file` 輸出、前 32 位元組十六進位與 SHA-256 整理為一份記錄；由 `ctf_job_run` 產生時以 `source="job"` 發布。
- **還原鏈清單**：每層的方法、參數、長度與 SHA-256 列成清單並附還原腳本，下一角色可原樣重跑。
- **還原腳本**：自寫解碼腳本單獨發布，附自寫樣本往返驗證通過的說明。
- **缺口記錄**：無法判定的層、字元集歧義或解碼失敗區段寫成缺口與待驗證項，並註明已嘗試的方法。
