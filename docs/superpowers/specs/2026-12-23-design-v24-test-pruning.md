# V24：測試套件瘦身

**狀態（2026-12-23）：** 刪除、移出 CI 與 critic 試點已完成；其餘契約測試的案例刪減停在試點，待使用者決定標準。

## 1. 規則

- 刪除契約案例須同時成立：模擬移除後產品分支覆蓋不減；每條斷言都有留下來的案例承接，負向與邊界條件相同。
- 覆蓋以 V8 逐案例量測。從未被呼叫的內層函式必須記為未覆蓋，否則外層函式會把它算成已覆蓋。

## 2. 已完成

| 項目 | 處置 | 承接或理由 |
| --- | --- | --- |
| `fixed-point-*` 與 20 份案例、`release-profiles-and-budgets` 對應斷言 | 刪除 | 設計已暫緩，無日常引用；推翻 V23 §9 的「本輪保留」 |
| `capability-v3-l3-tasks` 與測試 | 刪除 | 不執行真實任務；知識候選由 `knowledge-guidance` 前 5 項承接 |
| `_candidate_common.py` 停止歸因函式與測試 | 刪除 | 無使用者的死碼 |
| `relearn-episodes.ts` 與測試 | 刪除 | 只補跑 lesson 的路徑改由 `learning-and-experience` 直接測試 |
| `dispatch-references` 的 608 B 描述案例 | 刪除 | `tool-contracts-and-budgets` 有相同斷言 |
| 評估腳本的測試 | 移到 `tests/eval/`，用 `npm run test:eval` | 腳本留在 `tests/manual/`；`npm test` 仍會執行 |
| 讀取真實宿主輸出、比對 TypeScript 與 Python 摺疊的 4 項 | 留在 `tests/contract/eval-diagnostics.test.ts` | 屬產品契約 |
| `tests/integration` | 加入 `test:deterministic` | CI 原本沒有執行 |
| 替換 `httpAdapter` 私有方法的 4 處測試 | 改用 `ControlOptions.createHttpTools` | 只供測試注入，launch 與 profile 不設定 |

## 3. 試點結論

四個 critic 相關檔中，沒有案例能通過 §1 的刪除條件，只合併三個渲染案例與重複 setup，淨減 20 行。抽查 `async-dispatch-lifecycle` 的結果相同：覆蓋重疊的案例各有不同前提。V17 逐條比對 2,131 項也只移除 25 項。

因此，沒有獨有覆蓋的約 21.5k 行案例不等於重複；原估的 7–10k 行降幅不成立。要繼續大幅縮減，只能指定可放棄的行為，不能靠去重。
