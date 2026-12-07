在 progress.md 加入「終態證據」段，依進度帳本設計 §3.6（`docs/superpowers/specs/2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md`）實作。

背景：一次 run 的 stopReason=completed 只說明流程正常結束，但 Coordinator 的環境歸因仍只是角色判斷；兩者現在在 progress.md 裡分不開。

要求：
- 在 `apps/launcher/src/progress-ledger.ts` 的 `renderProgressMarkdown` 輸出中，「## Run 摘要」之後、「## Challenge 進度」之前加一節 `## 終態證據`。
- 分行列出停止相關的事實並附來源事件的 seq，不合併成單一結論：host 終態、Coordinator 路由、各角色自述的 capabilityGap（標明是角色判斷、未經驗證）、已到達的最高階段（`no_candidate`／`candidate`／`verification`／`completion`），以及最後一次驗證與完成的結果。
- 另加一行以 `- 工作簿出口` 開頭的工作簿出口計數，內容用現有的 `workbookExits`。
- 三種「沒有值」分開記：來源完整而沒有事件記 `0`；來源缺失記 `unavailable`；有事件但無法判定記 `unknown`。
- 只輸出固定詞彙、計數與 seq，不輸出 note 或候選的自由文字。
- 只從 renderer 已有的 events 與 FinalSummary 推導；不改 `progressDigest`、launcher、角色或工具。
- 補上契約測試。
