---
name: web-session-diagnosis
description: Web 題涉及登入或會話狀態、需要比對附件源碼／路由／版本與實際行為、判斷 HTTP 回應是否完整或業務後置條件是否成立，或輸入的表示、解析、編碼與業務效果不明時使用。
---

# Web 會話與行為診斷

Version: 11

適用：登入、帳號或 CSRF 狀態，回應依賴先前請求；比對附件源碼、路由或版本與實際行為；判斷回應是否完整、業務效果是否發生；輸入被轉換、引發解析錯誤、編碼／長度差異或計算不明。不適用：純離線計算或非 Web 題；利用原語見 `web-exploitation`，已知組件 CVE 見 `web-cve-playbook`。

## 分診

只讀相關參考檔，不預設讀完。用 `skill({name: "web-session-diagnosis", file: "references/<檔名>.md"})` 讀（`file` 亦可用 `<skill_files>` 的絕對路徑）；讀不到時回報限制，不猜內容、不擴大存取。

| 症狀 | 參考檔 |
| --- | --- |
| 源碼、路由、版本或歷史需對照實際行為；從表單或腳本追到 handler；`connection reset`；寫入後未生效 | [源碼版本與行為比對](references/source-version-and-behavior-comparison.md) |
| 會話是否延續；2xx 後業務效果未確認；回應截斷；輸入的表示、解析、編碼、長度差異或計算不明 | [輸入到可觀察效果](references/input-to-observable-effect.md) |

## 共用守則

1. 不涉及會話就不做登入檢查。同題角色共用宿主 cookie jar，換 Agent 不是匿名對照；Set-Cookie 值不抄進筆記或交接。
2. 2xx、設 cookie 或重定向都不證明已登入或後置條件成立；`bodyTruncated` 為 true 時缺的尾部讀不回，重新請求是新觀察。
3. 一次只改一個變數；實驗後區分請求無效、前提未滿足、有反證、證據不足。重複前說明哪個輸入、狀態或證據變了。
4. 副作用或恢復方式未知的改變狀態動作不執行，改用不改變狀態的檢查或回報缺少的條件。
5. 未信任附件只在 `--network none` 的 `ctf_job_run` 容器內重現。
6. 候選需受管 HTTP、job 或附件中可信提取證據；依賴 cookie、POST 或副作用而 Verifier 無法安全重現時註明驗證限制，不用匿名 GET 代替。目標站自己的提交介面不代表宿主配置了裁判。
7. 解析／編碼／長度差異先分層（傳輸、代理、框架 parser、語言轉換、handler）；後段報錯不代表前段沒有落地副作用，需獨立讀回或狀態查詢確認。
