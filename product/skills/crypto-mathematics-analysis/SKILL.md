---
name: crypto-mathematics-analysis
category: crypto
description: 題目涉及 Hash、MAC、對稱或非對稱加密、數位簽章的基本關係，或需要大整數、模運算、模逆元、質數與有限域等數學計算並以程式獨立驗證時使用。只是多層編碼還原見 misc-forensics-analysis。
---

# 密碼學基礎與數學計算方法

Version: 2

適用：題目給出 Hash、MAC、密文、公鑰參數、簽章或數學關係式，需辨認原語、核對參數，或把文字描述的計算寫成程式並獨立驗證。不適用：純編碼還原改用 `misc-forensics-analysis`；編譯產物或位元組碼改用 `reverse-binary-analysis`。

**必讀**：本檔只是路由表與共用守則，參數前提、工具邊界與驗證範例都在參考檔。命中後**立即用 `skill({name: "crypto-mathematics-analysis", file: "references/<檔名>.md"})` 讀對應參考檔**（`file` 亦可用 `<skill_files>` 的絕對路徑）。

| 特徵或需求 | 參考檔 |
| --- | --- |
| 定長摘要、HMAC、AES／GCM／CBC、IV／nonce、RSA 參數、PEM、簽章或曲線參數 | [cryptographic-primitives](references/cryptographic-primitives.md) |
| 大整數、模冪、GCD、模逆元、質數、因數、多項式或有限域 | [number-theory-and-modular-arithmetic](references/number-theory-and-modular-arithmetic.md) |
| 以文字描述計算規則，需寫成程式並證明結果 | [mathematical-computation-and-validation](references/mathematical-computation-and-validation.md) |

命中多列時依序讀：先確認原語與參數意義，再做數學計算，最後獨立反驗。

## 共用守則

1. 數值結果由 `ctf_job_run` 執行的程式算出；模型推導只設計步驟，不直接寫數字結論。
2. 型別、長度、位元組序、模數正負、逆元條件與金鑰／IV 長度在程式內顯式檢查；前提不成立時明確報錯，不吞例外或用預設值替代。
3. 每個結果至少用一種獨立方式反驗；先用公開標準測試向量確認工具呼叫方式，再處理題目參數。
4. 只處理題目給出或自行生成的參數與標準向量；不建置金鑰破解、密碼猜測、旁路攻擊或其他攻擊實作，需要時記缺口交回協調者。
5. 工具容器無網路，可用工具見參考檔；`sagemath` 未安裝，缺工具記環境缺口，不安裝套件。
