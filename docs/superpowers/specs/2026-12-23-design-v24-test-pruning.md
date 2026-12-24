# V24：測試套件瘦身

**狀態（2026-12-24）：** 已完成。行為基準、無使用者的 packages 與低價值契約案例已刪除；CI 尚未在遠端執行。

## 1. 規則

- 紅線案例不刪：倉庫 lint、宿主安全不變量、OpenCode 公開接口與插件 schema、核心狀態轉移。
- 其餘案例只留有獨立價值的。刪除須同時成立：產品分支覆蓋守住至少 99%；故意改壞產品碼時，已刪案例抓得到的每一種改壞，留下的案例也抓得到。
- 接受的代價：少掉同一行為的輸入變體、文字內容與版面檢查。覆蓋相同不等於斷言重複，不能只憑覆蓋刪除。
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
| `packages/` 下 7 個 launcher 不使用的套件、`resume` 指令、`tests/integration/` | 刪除 | launcher 不引用；整合測試只驗證這些套件 |
| V23 行為基準（20 個情境的完整輸出） | 刪除 | 重構已完成；只有基準覆蓋的行為先補成一般案例 |
| `reconMaxModelCalls`、`reconClosureReserve` | 刪除 | 2026-10-29 加入，74 份歷史 profile 都沒用過 |
| 紅線外的 181 個契約案例 | 刪除 | 見 §4 |
| 替換 `httpAdapter` 私有方法的 4 處測試 | 改用 `ControlOptions.createHttpTools` | 只供測試注入，launch 與 profile 不設定 |

## 3. 試點結論

四個 critic 相關檔中，沒有案例能通過 §1 的刪除條件，只合併三個渲染案例與重複 setup，淨減 20 行。抽查 `async-dispatch-lifecycle` 的結果相同：覆蓋重疊的案例各有不同前提。V17 逐條比對 2,131 項也只移除 25 項。

因此要大幅縮減，只能指定可放棄的行為，不能靠去重。使用者據此核准 §1 的標準。

## 4. 契約案例刪減結果

- 依覆蓋選出 419 案，人工保留 60 案屬紅線語意的案例，依改壞檢查放回 144 案，再複查標題放回 34 個紅線語意案例，最後刪除 181 案。
- 已刪案例抓得到的 1,288 種改壞，留下的案例都抓得到。失去覆蓋的產品碼約 0.1%，多為省略欄位與顯示分支。
- `tests/contract/` 的 TypeScript 由 47,383 行降到 44,090 行；整個瘦身開始前是 52,789 行。
- 檢查範圍：只改壞 TypeScript；只查留下案例中覆蓋數不超過 20 的改壞，另抽樣 400 種。Python 腳本與高覆蓋的改壞沒有逐一檢查。

## 5. 保留的選用功能

查過歷史 run 的 profile，其餘 6 項選用設定都在 2026-12-16 之後加入，且真實 run 用過，功能與測試都保留。只看倉庫範例會誤判成沒人使用；判斷能否移除時要查歷史 run。
