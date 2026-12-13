---
description: 大整數模冪、GCD 與貝祖係數、模逆元、質數與有限域計算時
---
# 數論與模運算（Number Theory & Modular Arithmetic）

## 1. 技術特徵與適用條件

- **適用**：問題涉及大整數、`a mod m`、模冪 `a^e mod n`、最大公因數與擴展歐幾里得、模逆元、質數判定與分解小規模整數、中國剩餘定理、多項式運算、有限域 `GF(p)` 或 `GF(2^k)`，或需要理解偽隨機數產生器的輸入輸出關係。
- **排除**：需要先辨認原語類別或參數意義時讀 `cryptographic-primitives.md`；把文字描述轉成程式與驗證流程時讀 `mathematical-computation-and-validation.md`。
- **先回答的三個問題**：(1) 各輸入的型別、範圍與正負；(2) 運算在整數環、`Z/mZ` 還是多項式環／有限域中進行；(3) 數值規模是否在所選工具的合理計算範圍內。

## 2. 核心原理與工具能力邊界

- **模運算**：Python `%` 對正模數總回傳 `[0, m)` 內的值（負數被除數也一樣）；`m <= 0` 時不是合法模數，應在計算前拒絕。
- **模冪**：用 `pow(a, e, m)`，不要先算 `a**e` 再取模；`e` 為負數時 Python 3.8+ 會先求逆元，逆元不存在則拋 `ValueError`。
- **GCD 與貝祖係數**：擴展歐幾里得回傳 `(g, x, y)` 使 `a*x + b*y == g`；係數不唯一，驗證以等式成立為準。
- **模逆元存在前提**：`a` 在 `mod m` 下有逆元若且唯若 `gcd(a, m) == 1`；`pow(a, -1, m)` 在不符時拋 `ValueError`，應轉換為明確的「無模逆元」結論。
- **質數**：`sympy.isprime` 對一般規模為確定或極高可信度的判定；`gmpy2.is_prime(n, reps)` 為機率測試；結論要寫明使用的方法與可信度。
- **中國剩餘定理**：模數兩兩互質時有唯一解 `mod M`；不互質時需檢查相容性。
- **多項式與有限域**：`GF(p)` 中加減乘取模 `p`，除法用逆元；`GF(2^k)` 元素是係數屬於 `{0,1}` 的多項式，乘法後對不可約多項式取模；`sympy.Poly(..., modulus=p)` 可做有限域多項式運算。
- **偽隨機數概念**：線性同餘產生器 `x_{n+1} = (a*x_n + c) mod m` 的輸出由參數與種子完全決定；`random` 模組不適合安全用途，安全隨機數用 `secrets`；本 Skill 只說明概念與確定性重現，不建置預測或還原內部狀態的實作。

| 工具 | 用途 | 限制 |
| --- | --- | --- |
| Python 內建 `int`、`pow`、`math.gcd`、`math.isqrt`、`math.lcm` | 任意精度整數、模冪、GCD、整數平方根 | 沒有內建擴展 GCD，需自寫或用 `sympy.gcdex` |
| `sympy` | `isprime`、`factorint`、`mod_inverse`、`gcdex`、`crt`、`Poly`、`GF` | 大整數分解在合理時間內只對小規模可行 |
| `gmpy2` | `powmod`、`invert`、`gcdext`、`is_prime`、`iroot`，大數運算速度快 | `invert` 無逆元時拋 `ZeroDivisionError`；型別為 `mpz`，輸出前轉回 `int` |
| `gp`（PARI/GP） | `Mod`、`znorder`、`factor`、`polmod`、有限域運算 | 命令列語法與 Python 不同，輸出需解析；以 `gp -q` 搭配腳本檔使用 |
| `z3` | 有限位元向量與整數約束求解 | 適合小規模約束，不適合大整數數論 |

`sagemath` 未安裝；需要的功能以上列工具組合實作，或記錄為環境缺口。

## 3. 常見誤判與反例

- **`a**e % m` 與 `pow(a, e, m)` 結果相同 ≠ 寫法可接受**：大指數下前者耗盡記憶體或時間；一律用三參數 `pow`。
- **`/` 與 `//` 混用**：Python `/` 回傳浮點數，大整數會失去精度；整數除法用 `//`，並檢查是否整除。
- **`math.sqrt` 用於大整數**：浮點精度不足，改用 `math.isqrt` 或 `gmpy2.iroot`。
- **逆元算出來 ≠ 存在**：自寫擴展 GCD 若未檢查 `g == 1` 會回傳錯誤值；必須代回 `(a * inv) % m == 1`。
- **機率質數測試通過 ≠ 證明是質數**：結論寫明測試方法與輪數。
- **兩個工具結果都錯但一致**：互驗時兩邊輸入要獨立解析，避免共用同一個已錯的中間值。

## 4. 結果解釋與無害本地功能驗證

- **先以小數值手算可核對的樣本確認流程，再擴展到大數。**

```sh
python3 - <<'EOF'
import math, gmpy2, sympy
def egcd(a, b):
    x0, y0, x1, y1 = 1, 0, 0, 1
    while b:
        q, a, b = a // b, b, a % b
        x0, x1, y0, y1 = x1, x0 - q * x1, y1, y0 - q * y1
    return a, x0, y0
a, b = 240, 46
g, x, y = egcd(a, b)
assert g == math.gcd(a, b) == 2 and a * x + b * y == g
n, e, base = 2**127 - 1, 65537, 123456789
assert pow(base, e, n) == int(gmpy2.powmod(base, e, n))
inv = pow(17, -1, 3120)
assert (17 * inv) % 3120 == 1 and inv == int(gmpy2.invert(17, 3120)) == sympy.mod_inverse(17, 3120)
try:
    pow(6, -1, 9); raise SystemExit('expected no inverse')
except ValueError:
    print('no inverse: gcd(6, 9) =', math.gcd(6, 9))
assert sympy.isprime(n)
print('ok')
EOF
```

- **結果解釋**：結論寫成「輸入、前提檢查結果、計算方法、主結果、獨立驗證方式與結果」；前提不成立時（模數非正、`gcd != 1`）直接報告該結論，不嘗試以其他近似方式產出數值。

## 5. 可複用分析工件與證據綁定

- **計算腳本**：含前提檢查與雙引擎互驗的腳本單獨發布；由 `ctf_job_run` 執行時以 `source="job"` 發布輸出。
- **參數記錄**：輸入參數的來源、型別、位元長度與 SHA-256（大數以十進位字串計算）列成表，方便下一角色確認沒有抄錯。
- **驗證輸出**：代回原式、雙引擎互驗與質數測試方法的結果並列發布。
- **缺口記錄**：超出工具合理計算規模、需 `sagemath` 專屬功能或前提不成立的部分寫成缺口與待驗證項。
