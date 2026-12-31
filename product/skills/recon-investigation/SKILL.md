---
name: recon-investigation
description: 需要在題目材料或授權觀察中區分互相競爭的解釋、評估基線調查是否還值得繼續，或準備寫下否定結論時使用。
---

# Recon 調查方法

Version: 10

適用：服務、附件、協議或數學結構的基線問題需要證據，或實驗一直改變輸出卻沒解決同一個不確定性。不是掃描流程，不授予工具、範圍或預算。

## 分診

只讀相關參考檔。用 `skill({name: "recon-investigation", file: "references/<檔名>.md"})` 讀（`file` 亦可用 `<skill_files>` 的絕對路徑）；讀不到時回報限制，不猜內容。

| 症狀 | 參考檔 |
| --- | --- |
| 版本標頭、`.git`、前端 JS、403/404 差異、登入或壓縮包；錯誤頁／除錯端點、備份與 source map、外洩設定／金鑰 | [線索對照地圖](references/clue-map.md) |
| 多個解釋並存；要寫否定或「已排除」；前提未驗證 | [判別實驗與負面主張](references/discriminating-experiments-and-negative-claims.md) |
| 配額偏緊；渠道被拒或歸零；callback 零命中；想以無渠道停止 | [配額與渠道策略](references/quota-and-channel-strategy.md) |

認證流程（密碼重設、MFA、會話生命週期、速率限制）的可操作檢驗屬 web-exploitation 的 auth-and-account-flows.md；本 skill 只負責從線索定位與判別，不重複其步驟。

## 共用守則

1. 先用 `ctf_note_read` 看已有筆記；沒寫不代表沒試過。附件源碼不證明部署版本相同；一次回應只代表當時狀態。
2. 一次只問一個區分問題：各解釋預測相同時不做；最小實驗只改一個變數。前提無法確立記缺口；副作用未知改用不改變狀態的方法。
3. 有意義的實驗、否定與換路後用 `ctf_note_write` 記錄：問題與前提、觀察與證據 ref、否定範圍、未測項與重試條件。執行狀態未知時不重做有副作用的操作。
4. 基線問題已回答就轉入求解；受阻或額度收束時寫明：已確定什麼及依據、排除範圍、下一個實驗、缺少的材料。
