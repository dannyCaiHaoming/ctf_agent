---
description: 把數學或密碼學文字描述轉成確定性程式、檢查前提並獨立反驗時
---
# 確定性計算與獨立反驗（Mathematical Computation & Validation）

## 1. 技術特徵與適用條件

- **適用**：題目以自然語言、公式或虛擬碼描述一個計算規則（例如「把每個位元組乘以某數後取模」「以給定參數做模冪並輸出十六進位」），或已經辨認出原語與數學關係，需要寫成可重跑的程式、處理邊界與錯誤，並以獨立方式證明結果正確。
- **排除**：尚未辨認原語時先讀 `cryptographic-primitives.md`；需要選擇數論工具時讀 `number-theory-and-modular-arithmetic.md`。
- **先回答的三個問題**：(1) 每個輸入的型別、單位與位元組序；(2) 哪些輸入組合不合法、應如何回報；(3) 結果要用哪一種與主計算無關的方法反驗。

## 2. 核心原理與工具能力邊界

**轉譯流程**：

1. **抽出規格**：把描述改寫成輸入、輸出、步驟與不變量四欄；每一步標註取自題目原文的哪一句，不加入題目沒有的假設。
2. **固定表示法**：大整數用 Python `int`；位元組串用 `bytes`；整數與位元組互轉用 `int.from_bytes(b, 'big')`／`n.to_bytes(length, 'big')` 並顯式寫出端序與長度；文字先決定字元集再 `encode`。
3. **前提檢查**：在計算前驗證並以明確錯誤類別回報，例如：
   - 模數 `m <= 0` → 參數不合法；
   - `gcd(a, m) != 1` → 無模逆元；
   - AES 金鑰長度不是 16／24／32、GCM nonce 長度不符 → 參數不合法；
   - 認證標籤驗證失敗 → 認證失敗；
   - Hex／Base64 輸入含非法字元 → 輸入編碼不合法。
4. **主計算**：只用確定性函式庫呼叫，不使用浮點數處理整數；需要隨機數的教學樣本以固定種子或 `secrets` 生成並記錄。
5. **獨立反驗**：選至少一種與主計算路徑無關的驗證。
6. **結構化輸出**：以 JSON 輸出 `inputs`、`checks`、`result`、`verification`、`unknowns`，避免從自由文字中再抄數字。

| 反驗方式 | 適用情境 | 範例 |
| --- | --- | --- |
| 代回原式 | 逆元、方程解、分解 | `(a * inv) % m == 1`、`p * q == n` |
| 雙引擎互驗 | 模冪、GCD、質數判定 | `pow` 與 `gmpy2.powmod`、`sympy.isprime` 與 `gp` 的 `isprime` |
| 往返驗證 | 編碼、加解密、序列化 | `decrypt(encrypt(m)) == m` |
| 簽章驗簽 | 簽章流程 | 公鑰驗簽通過，改一位元組後失敗 |
| 標準測試向量 | Hash、HMAC、分組密碼 | FIPS 180-4、RFC 4231 期望值 |
| 小規模窮舉 | 有限、極小的定義域 | 對 `m < 1000` 逐一檢查性質 |

## 3. 常見誤判與反例

- **程式輸出一個數 ≠ 答案正確**：未通過獨立反驗的結果只能記為候選。
- **反驗沿用主計算的中間值 ≠ 獨立**：兩條路徑要各自從原始輸入解析。
- **端序或長度假設錯誤**：`to_bytes` 長度不足會拋 `OverflowError`，長度過大會補前導零；先確認題目規定的長度。
- **吞掉例外**：用 `try/except: pass` 讓非法輸入產出預設值，會把錯誤變成看似合法的結果；例外要轉成明確錯誤類別輸出。
- **心算或手抄大數**：大數一律由程式讀取與輸出，結論中引用 artifact 內的值而非手抄。
- **只測一組輸入**：至少一組已知答案的正向樣本與一組應被拒絕的負向樣本。

## 4. 結果解釋與無害本地功能驗證

```sh
python3 - <<'EOF'
import json, math
class InvalidParam(ValueError): pass
class NoModInverse(ValueError): pass
def mod_inverse(a: int, m: int) -> int:
    if not isinstance(a, int) or not isinstance(m, int): raise InvalidParam('integer inputs required')
    if m <= 0: raise InvalidParam('modulus must be positive')
    if math.gcd(a, m) != 1: raise NoModInverse(f'gcd({a}, {m}) = {math.gcd(a, m)}')
    return pow(a, -1, m)
def run(a, m):
    out = {'inputs': {'a': str(a), 'm': str(m)}, 'checks': [], 'unknowns': []}
    try:
        inv = mod_inverse(a, m)
        ok = (a * inv) % m == 1
        out.update(result=str(inv), verification={'method': 'substitute', 'passed': ok})
    except (InvalidParam, NoModInverse) as e:
        out.update(result=None, error=type(e).__name__, detail=str(e))
    return out
for case in [(17, 3120), (6, 9), (5, 0)]:
    print(json.dumps(run(*case), sort_keys=True))
EOF
```

- **期望**：第一組輸出結果並通過代回驗證；第二組回報 `NoModInverse`；第三組回報 `InvalidParam`。三組行為都符合預期後，再把同一函式用在題目參數上。
- **結果解釋**：報告中分列「已驗證結論」「候選（未通過反驗）」「前提不成立的拒絕」，每一項附輸入摘要、方法與驗證結果；驗證失敗如實寫出，不以重試其他參數掩蓋。

## 5. 可複用分析工件與證據綁定

- **計算腳本**：含前提檢查、主計算與反驗的單一腳本發布，寫明 Python 與函式庫版本；由 `ctf_job_run` 執行時以 `source="job"` 發布輸出。
- **結構化結果**：JSON 輸出（`inputs`、`checks`、`result`、`verification`、`unknowns`）作為工作簿引用的唯一數值來源。
- **樣本與向量**：自寫正負樣本與標準向量核對結果一併發布，證明工具鏈與腳本行為正確。
- **缺口記錄**：題目規格歧義、無法獨立反驗或超出工具能力的部分寫成缺口與待驗證項，並註明已嘗試的方法。
