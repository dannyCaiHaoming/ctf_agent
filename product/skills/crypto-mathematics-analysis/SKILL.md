---
name: crypto-mathematics-analysis
category: crypto
description: 題目涉及 Hash、MAC、對稱或非對稱加密、數位簽章的基本關係，或需要大整數、模運算、模逆元、質數與有限域等數學計算並以程式獨立驗證時使用。只是多層編碼還原見 misc-forensics-analysis。
---

# 密碼學基礎與數學計算方法

Version: 1

適用情況：題目給出 Hash 值、MAC、密文、公鑰參數、簽章或數學關係式，需要辨認使用的密碼學原語、核對參數與標準測試向量，或把自然語言描述的數學問題轉成確定性程式計算並獨立驗證結果。只是 Hex／Base64／URL 等編碼還原時改用 `misc-forensics-analysis`；檔案是編譯產物或位元組碼時改用 `reverse-binary-analysis`。

**必讀步驟**：本檔僅為症狀路由表與共用守則，不含各原語的參數前提、工具邊界與驗證範例。命中下表對應特徵後，**必須立即呼叫原生 `read` 讀取 `<skill_files>` 中對應的 `<file>` 絕對路徑**（或 `<Base directory>/references/<檔名>.md`），不要只停在本檔。

## 1. 症狀與需求 → 參考檔

| 觀察到的特徵或需求 | 先查維度 | 最小判別觀察 | 參考檔 |
| --- | --- | --- | --- |
| 定長十六進位摘要、`HMAC`、`AES`／`GCM`／`CBC`、`IV`／`nonce`、`n`／`e`／`d`、PEM 公鑰、簽章或橢圓曲線參數 | 原語類別、金鑰與 IV／nonce 長度、模式與填充、是否有可核對的標準向量 | 長度、字元集與參數名稱；用標準向量確認自己的工具呼叫方式正確 | [cryptographic-primitives](references/cryptographic-primitives.md) |
| 大整數、`mod`、`pow(a, e, n)`、`gcd`、模逆元、質數判定、因數、多項式或有限域運算 | 參數型別與範圍、模數是否為正、逆元存在前提、數值規模與工具能力 | 先檢查前提（`m > 0`、`gcd(a, m) == 1`），再選 `pow`／`sympy`／`gmpy2`／`gp` | [number-theory-and-modular-arithmetic](references/number-theory-and-modular-arithmetic.md) |
| 題目以文字描述計算規則、需要把推導寫成程式並證明結果正確 | 輸入解析、位元組序、邊界條件、獨立反驗方法 | 先寫前提檢查與一組已知答案的小樣本，再算題目參數 | [mathematical-computation-and-validation](references/mathematical-computation-and-validation.md) |

一個問題常同時命中多列（例如 RSA 參數同時需要模逆元與往返驗證）：先讀第一列確認原語與參數意義，再讀第二列完成數學計算，最後按第三列做獨立反驗。

## 2. 共用執行守則

1. **確定性計算，不靠心算**：所有數值結果由 `ctf_job_run` 執行的程式算出；模型推導只用來設計計算步驟，不直接寫出數字結論。
2. **先檢查前提，再計算**：輸入型別、長度、位元組序、模數正負、逆元存在條件、金鑰與 IV／nonce 長度都在程式內顯式檢查；前提不成立時回報明確錯誤，不吞例外、不以預設值替代。
3. **獨立反驗**：每個結果至少用一種獨立方式驗證：第二個計算引擎互驗、代回原式（`(a * inv) % m == 1`）、加解密往返、簽章驗簽或比對公開標準測試向量。
4. **先驗證工具呼叫方式**：用公開標準測試向量（NIST FIPS 180-4、RFC 4231 等）確認函式庫呼叫、編碼與位元組序正確，再處理題目參數。
5. **範圍限制**：只處理題目給出或自行生成的教學參數與標準測試向量；不建置金鑰破解、密碼猜測、旁路攻擊或其他攻擊實作，遇到需要這類手段才能前進時記錄為缺口並交回協調者判斷。
6. **環境邊界**：工具容器無網路，可用 Python 標準庫（`math`、`hashlib`、`hmac`、`secrets`）、`sympy`、`gmpy2`、`z3`、`cryptography`、`Crypto`（pycryptodome）、`gp`（PARI/GP）與 `openssl`；`sagemath` 未安裝，不要假定可用；缺工具時記錄為環境缺口，不在工作區安裝外部套件。
7. **分析工件綁定**：計算腳本、輸入參數摘要與驗證輸出用 `ctf_artifact_publish` 發布並在工作簿以返回的 ref 引用；由 `ctf_job_run` 實際執行得到的結論優先以 `source="job"` 發布。
8. **候選交付**：取得確切結果後，依工作簿規範發布來源 artifact ref 與區間並交回，不把候選原文寫進工作簿正文。
