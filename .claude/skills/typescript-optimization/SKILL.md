---
name: typescript-optimization
description: 開發層級的 TypeScript 優化與重構流程。用於修改 apps/、packages/ 或 scripts/ 的 TS 代碼時：先建立基線，再找型別鬆散、死碼、重複與過長流程，做行為等價的小步重構並補上必要註釋，最後以 typecheck 與契約測試驗收。僅供開發使用，不應用於 product/。
---

# TypeScript 優化（開發層）

這是給開發者與實作代理的 skill。目標是讓 `apps/`、`packages/` 等開發代碼更易讀、更安全，而不是改變產品行為或追求微觀效能。`product/` 是解題模型的運行資產，不要用它來套開發規範。

## 先讀

1. [`AGENTS.md`](../../../AGENTS.md)：邊界、架構不變量與授權規則。
2. [`docs/development/typescript-guidelines.md`](../../../docs/development/typescript-guidelines.md)：本倉庫的風格、原則與完成條件。
3. [`docs/development/run-lifecycle.md`](../../../docs/development/run-lifecycle.md)：修改控制流前先建立 run 生命週期心智模型。

## 流程

1. **建立基線**
   - 檢查 `git status --short`，不要覆蓋既有的未提交變更。
   - 跑 `npm run typecheck`；涉及跨模組或共用流程時跑 `npm test`（至少要跑受影響的契約測試）。
2. **只讀盤點**
   - 用 `npx tsc --noEmit --noUnusedLocals --noUnusedParameters` 找出未使用 import／參數／欄位；注意其他目錄可能已有既有項目，不要一次大掃除。
   - 搜尋候選：`grep -rnE "\bany\b|as unknown as|TODO|FIXME" apps --include='*.ts'`。
   - 先判斷是安全性／正確性、可讀性還是純清理；本 skill 優先做低風險且由測試護住的部分。
3. **選擇最小可行改動**
   - 抽 helper、拆超長表達式、移除死碼、收斂型別、補「為什麼」註釋。
   - 不動工具 schema、模型可見文字、錯誤碼、audit 形狀、排序、非同步時序與 fail-closed 行為。
   - 不把 SDK／檔案／網路／容器等待搬進 `ControlService.serial()`；`{ execute }` 模式是刻意讓等待在狀態佇列外發生。
4. **註釋與教學性**
   - 在入口、安全邊界與狀態機分支寫責任、不變量與拒絕理由；不要逐行複述程式碼。新增說明以繁體中文為主，型別名、API、錯誤碼與指令保留原文。
   - 控制流有變更時同步更新 `docs/development/run-lifecycle.md`。
5. **驗證與回報**
   - `npm run typecheck`；受影響契約測試（或 `npm test`）。
   - 檢查 `docs-lint`／`repo-boundaries` 維持通過；**不要調高任何基線、不要削弱測試**。
   - 回報：改了哪些檔案、行為等價的理由、測試結果、未驗證項。

## 安全重構例子

- 把超大的一行格式化邏輯拆成有名字的小 helper，並用既有契約測試鎖住每個欄位的順序與 `0`／`undefined` 邊界。
- 移除確實未讀取的 import／參數（必要時用 `_` 前綴保留公開介面），不要刪掉可能被外部依賴的 export。
- 把重複的 secret 去敏 reduce 抽成純函式，保持替換字串相同。
- 對 `hasOutstandingWork` 這類保留參數給呼叫端相容性的方法，用註釋說明參數目前不參與判斷，而不是默默改簽名。

## 明確不要做

- 不新增 provider 求解迴圈、JSON 動作協議或自建代理框架。
- 不改 `product/` 的 AGENTS.md、角色、Skills 或 `opencode.json`（那是執行時資產與另一次授權範圍）。
- 不新增 runtime 套件、不引入 ESLint/Prettier/Biome 等第二套工具鏈。
- 不以重構名義改變成功判定、預算、去敏或角色權限。
