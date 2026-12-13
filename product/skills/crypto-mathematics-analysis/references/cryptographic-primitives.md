---
description: 辨認 Hash／MAC／加密／簽章原語並以標準測試向量核對時
---
# 密碼學原語辨認與標準測試向量（Cryptographic Primitives）

## 1. 技術特徵與適用條件

- **適用**：材料中出現定長摘要、MAC、密文與 `IV`／`nonce`／`tag`、RSA 參數（`n`、`e`、`d`、`p`、`q`）、PEM／DER 公鑰、簽章或橢圓曲線名稱，需要辨認原語類別、核對參數意義與長度，並確認自己的函式庫呼叫方式正確。
- **排除**：只是 Hex／Base64／URL 等編碼時改用 `misc-forensics-analysis`；需要大整數或模運算推導時接著讀 `number-theory-and-modular-arithmetic.md`。
- **先回答的三個問題**：(1) 這是哪一類原語、是否需要金鑰；(2) 各參數的長度、編碼與位元組序；(3) 有沒有公開標準測試向量可以先核對工具。

## 2. 核心原理與工具能力邊界

| 類別 | 可逆性與金鑰 | 典型特徵 |
| --- | --- | --- |
| 編碼 | 可逆、無金鑰 | 輸出字元集受限（Hex、Base64） |
| Hash | 不可逆、無金鑰、定長 | MD5 16、SHA-1 20、SHA-256 32、SHA-512 64 位元組 |
| MAC（HMAC） | 不可逆、需共享金鑰 | 長度同底層 Hash；驗證需同一金鑰與訊息 |
| 對稱加密 | 可逆、同一金鑰 | AES 區塊 16 位元組，金鑰 16／24／32 位元組；CBC 用 16 位元組 IV 與填充，CTR／GCM 用 nonce，GCM 另有 16 位元組認證標籤 |
| 非對稱加密 | 公鑰加密、私鑰解密 | RSA：`n = p*q`，`e*d ≡ 1 (mod λ(n))` 或 `mod φ(n)`，`c = m^e mod n` |
| 數位簽章 | 私鑰簽、公鑰驗 | RSA-PSS／PKCS#1 v1.5、ECDSA、Ed25519；驗簽只回答「此公鑰是否簽了此訊息」 |

- **Key、IV、Nonce 的安全前提**：金鑰須保密且長度符合演算法；CBC 的 IV 應不可預測；CTR／GCM 的 nonce 在同一金鑰下不得重複；這些前提是判讀材料時的檢查項，不是要去利用的弱點。
- **橢圓曲線基礎**：曲線由方程與質數域參數定義（例如 P-256、Curve25519），公鑰是基點的純量倍；點座標必須滿足曲線方程才合法。
- **工具邊界**：

| 工具 | 用途 | 限制 |
| --- | --- | --- |
| `hashlib`、`hmac` | Hash 與 HMAC 計算、`hmac.compare_digest` 常數時間比較 | 只做摘要，不做加解密 |
| `cryptography` | AES-GCM、RSA、ECDSA、Ed25519 的高階介面與金鑰載入 | 參數錯誤直接拋例外（`InvalidTag`、`InvalidSignature`、`ValueError`） |
| `Crypto`（pycryptodome） | AES 各模式、RSA、`Crypto.Util.number` 工具函式 | 模組名為 `Crypto`，與 `cryptography` 介面不同，不可混用物件 |
| `openssl` | `dgst`、`enc`、`pkey -text` 檢視金鑰結構 | 命令列預設值（填充、KDF）與函式庫不同，比對時要顯式指定 |

## 3. 常見誤判與反例

- **定長十六進位 ≠ 可解密**：32／40／64 個十六進位字元多半是 Hash，只能比對，不能還原。
- **解密沒報錯 ≠ 明文正確**：ECB／CBC／CTR 換錯金鑰也會輸出位元組；只有認證模式（GCM）或明確結構檢查才能確認。
- **`InvalidTag` ≠ 程式錯誤**：表示密文、標籤、nonce、關聯資料或金鑰其中之一不符，應如實回報驗證失敗，不可略過檢查取得明文。
- **函式庫結果不同 ≠ 一方錯誤**：常見原因是填充方式、輸入是字串還是位元組、Hex 大小寫、端序或 `openssl enc` 預設的金鑰衍生；先用標準向量對齊。
- **RSA 的 `d` 用 `φ(n)` 或 `λ(n)` 都可能正確**：兩者算出的 `d` 不同，但都滿足解密關係；以往返驗證判斷，不以數值相同判斷。
- **簽章驗證通過 ≠ 訊息可信**：只證明持有對應私鑰者簽過此訊息，不說明公鑰來源。

## 4. 結果解釋與無害本地功能驗證

- **先核對公開標準向量**：確認呼叫方式正確後再處理題目參數。

```sh
python3 - <<'EOF'
import hashlib, hmac, os
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag
# NIST FIPS 180-4 SHA-256
assert hashlib.sha256(b'').hexdigest() == 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
assert hashlib.sha256(b'abc').hexdigest() == 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
# RFC 4231 HMAC-SHA256 Test Case 1 and 2
assert hmac.new(b'\x0b' * 20, b'Hi There', 'sha256').hexdigest() == 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'
assert hmac.new(b'Jefe', b'what do ya want for nothing?', 'sha256').hexdigest() == '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'
# AES-256-GCM round trip with a freshly generated teaching key
key, nonce = AESGCM.generate_key(bit_length=256), os.urandom(12)
ct = AESGCM(key).encrypt(nonce, b'teaching sample', b'aad')
assert AESGCM(key).decrypt(nonce, ct, b'aad') == b'teaching sample'
try:
    AESGCM(key).decrypt(nonce, ct[:-1] + bytes([ct[-1] ^ 1]), b'aad'); raise SystemExit('tamper not detected')
except InvalidTag:
    print('tampered tag rejected')
print('vectors ok')
EOF
```

- **簽章自查**：用 `cryptography` 自生成 RSA 2048 教學金鑰，以 PSS 簽一段固定訊息並驗簽；再改一個位元組確認驗簽拋 `InvalidSignature`。
- **結果解釋**：寫明原語、模式、參數長度與來源、使用的函式庫與版本、標準向量核對結果；驗證失敗如實記錄失敗類別，不改寫成成功。

## 5. 可複用分析工件與證據綁定

- **參數摘要**：原語類別、各參數長度、編碼與 SHA-256 列成表；由 `ctf_job_run` 產生時以 `source="job"` 發布。
- **向量核對記錄**：標準向量名稱、期望值與實測值並列發布，作為工具鏈可用的證據。
- **計算腳本**：加解密、驗簽或 Hash 比對腳本單獨發布，寫明函式庫、模式與參數來源，下一角色可原樣重跑。
- **缺口記錄**：參數不完整、模式無法確定或驗證失敗的部分寫成缺口與待驗證項，並註明已嘗試的方式。
