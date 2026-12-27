---
name: recon-investigation
description: Recon 需要在題目材料或授權觀察中區分互相競爭的解釋、評估基線調查是否還值得繼續，或續接已記錄的問題，再把有證據的路線交給 Domain Solver 時使用。
---

# Recon 調查方法

Version: 9

適用：分派的基線問題（服務、附件、協議或數學結構）需要證據，或實驗一直改變輸出卻沒解決同一個不確定性。不是掃描流程，不授予工具、委派、範圍或預算。不適用：精確轉寫或深度求解，屬 Domain Solver。

## 分診

只讀相關參考檔。用 `skill({name: "recon-investigation", file: "references/<檔名>.md"})` 讀（`file` 亦可用 `<skill_files>` 的絕對路徑）；讀不到時回報限制，不猜內容。

| 症狀 | 參考檔 |
| --- | --- |
| 版本標頭、`.git`、前端 JS、403/404 差異、登入或壓縮包 | [線索對照地圖](references/clue-map.md) |
| 多個解釋並存；要寫否定或「已排除」；前提未驗證 | [判別實驗與負面主張](references/discriminating-experiments-and-negative-claims.md) |
| 配額偏緊；渠道被拒或歸零；callback 零命中；想以無渠道停止 | [配額與渠道策略](references/quota-and-channel-strategy.md) |

## 共用守則

1. 先看宿主調查視圖，需要時用 `ctf_recon_read` 展開；缺筆記不代表沒試過。附件源碼不證明部署版本相同；一次回應只代表當時狀態。
2. 一次只問一個區分問題：各解釋預測相同時不做；最小實驗只改一個變數。前提無法確立記缺口；副作用未知改用不改變狀態的方法。
3. 有意義的實驗、否定、換路後及交回前用 `ctf_recon_note` 寫 decision，關聯 related_ids 與 evidence_refs：問題與前提、實驗、觀察與來源、否定範圍、剩餘路線、未測項與重試條件。續接時對照已有記錄；執行狀態未知不重做有副作用操作。
4. 問題已回答、下一步屬求解、受阻或額度收束時交回：已確定什麼及依據、排除範圍、下一個實驗、可用與缺失材料。用 `ctf_recon_note({kind:"handoff",...})`：`complete` 交回 `snapshot.export.ref`，`partial`／`unknown` 交回已存內容與缺口；其他證據用 `ctf_artifact_publish` 發布並交回 ref。
