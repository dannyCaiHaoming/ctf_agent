# TypeScript 優化與開發準則

本文件是**開發層**規範，只適用於 `apps/`、`packages/`、`scripts/`、`tests/` 等開發代碼與文件。`product/` 是產品運行資產（給解題模型的指令、角色與 Skill），不是本準則的對象，也不要把開發規範寫進 `product/`。

開發代碼先依下列專案原則建立基線並驗收。日常小修、文件與局部測試維護可直接依本準則完成。第三方 Skill 按任務選讀相關章節，無須預讀兩套清單。

- 涉及型別建模、泛型、縮窄或信任邊界的資料解析時，查閱 [typescript-skill](../../.claude/skills/typescript-skill/SKILL.md)。
- 進行專項重構、深度審查或測試策略設計時，查閱 [typescript-clean-code](../../.claude/skills/typescript-clean-code/SKILL.md)。依實際缺口選擇驗證方式。
- 第三方來源、固定 commit 與授權：[UPSTREAM.md](../../.claude/skills/UPSTREAM.md)。
- 本倉庫 run 生命週期導覽：[run 生命週期](run-lifecycle.md)。
- 倉庫硬邊界：[AGENTS.md](../../AGENTS.md)。

## 1. 原則

1. **行為等價優先**。本倉庫是授權、預算、隔離與可信提交的宿主控制層； optimizer 不是在追求微觀效能，而是降低閱讀、維護與誤改成本。等價重構不得改變既有的活躍模型可見文字、錯誤碼、audit 形狀、工具 schema、排序、非同步時序或 fail-closed 行為；經審定的功能契約變更與正式功能退休依[開發手冊 §4](../multi-model-arch-dev-workflow.md#變更類型與測試維護切分)辦理，不因此被迫保留無消費者執行器或疊加冗餘相容分支。
2. **不可削弱邊界**。不繞過 Pi 公開 SDK／extension 接口、不改用其他 provider 求解迴圈、不放寬角色權限、不降低有效測試或 lint 覆蓋（僅限依[開發手冊 §4](../multi-model-arch-dev-workflow.md#變更類型與測試維護切分)隨功能退休逐項列明移除之專用測試，不得以此判定其他測試無效）、不調高任何基線。身份、scope、預算、hash、狀態與成功判定只能由 host 計算或綁定。
3. **先量測再改**。先跑 `npm run typecheck` 與受影響測試建立基線；預期會失敗的既有檢查不要順手放寬，先釐清是否為本次造成。
4. **小步、可回退**。一次只處理一類問題（例如死碼、重複邏輯、命名、註釋），避免把搬家、改介面、改行為混在同一個 diff。
5. **註釋寫「為什麼」**。Security invariant、排序理由、host 與模型責任分界、失敗時 fail-closed 的原因要寫；不要逐行翻譯程式碼，也不要把長篇分析塞進原始碼。新增或改寫的說明性註釋以繁體中文為主；既有英文註釋除非同區塊一起整理，不必逐條翻譯。型別名、API、錯誤碼與指令保留原文。

### 驗證範圍

- 先定位可觀察的失敗與現有保障。已有案例能辨識錯誤時直接引用。缺口依[開發手冊 §4](../multi-model-arch-dev-workflow.md#驗證計畫與測試分層)選擇最低可信層次，保留獨立期望值、原始反例和各邊界的負向保護。
- 在 CLI、檔案、RPC 或 SDK 等信任邊界解析資料。同一信任範圍內沿用已解析型別。資料可能變動、跨程序或經過非同步等待後，仍須核對當下狀態、授權與額度。
- 精確格式、呼叫順序或次數有契約或可觀察後果時才鎖定。優先觀察公開結果，必要的故障注入仍經既有測試入口。

## 2. 常用診斷

```bash
npm run typecheck
npm run test:fast                                        # 快速回饋，受影響的慢檔另跑
npm run test:deterministic                               # 開發中的快速回饋，不作為驗收
npx tsc --noEmit --noUnusedLocals --noUnusedParameters   # 只讀診斷，不用直接當 CI gate
```

- `--noUnusedLocals/--noUnusedParameters` 目前可用來找未使用的 import、參數與欄位；其中可能還有 `packages/`、`tests/` 的既有項目，修前先確認是否在本次範圍。
- 大型檔案（例如 `apps/launcher/src/control-service.ts`）優先找**高內聚、低耦合**的純函式或明確不變量，不要為了降低行數而把狀態搬離 `serial()` 佇列。
- 搜尋候選：`grep -rnE "\bany\b|as unknown as|TODO|FIXME" apps --include='*.ts'`。不是每個 `any`/轉型都該改；先把能安全收斂的邊界列出，再挑有測試護住的項目。

## 3. TypeScript 風格與型別

- 跟上既有設定：`strict: true`、`noUncheckedIndexedAccess: true`、ESM `NodeNext`（相對 import 要保留 `.js` 後綴）。
- 優先讓邊界收斂成 `unknown` + 明確 narrowing，再往內部使用具體型別；避免新增 `any`、`as any`、`as unknown as`。非用不可時，把不變量寫在鄰近註釋並限制在最小範圍。
- 避免非必要的 non-null assertion（`!`）。若索引或可選值在邏輯上必然存在，先寫出原因或改成明確的 early return/guard。
- 活躍公開介面、跨模組資料結構與仍須支援的歷史落盤資料格式保持向後相容；不得將歷史資料可讀性等同於永久保留已退休功能的線上執行器。要改簽名時同步更新呼叫端、測試與型別註解，不要只靠 `as` 硬轉。
- 小型純函式優先：把一個超長表達式中的重複條件、格式化與推導拆成有名字的 helper，但要維持原本的輸出順序、空值規則與邊界條件（例如 `0` 與 `undefined` 的差別）。
- 錯誤處理維持 fail-closed；捕捉例外時不要吞掉而未記錄。等價重構不改變既有的錯誤訊息或 denial code；經審定之契約變更或功能退休須同步更新契約與測試。
- 不新增 runtime 依賴；不引入第二套工具鏈（目前沒有 ESLint/Prettier/Biome，以 `tsc`、Vitest 契約測試與本準則為準）。

## 4. 結構與可讀性

- 大檔案先畫出「入口 → 驗證/准入 → 狀態轉移 → 外部等待 → 審計」流程，再決定是否抽 helper。`serial()` 內的狀態轉移與外面的 SDK/檔案/網路等待不可混在一起。
- 狀態機與安全相關分支用註釋標出**不變量**與**為何拒絕**；例如為什麼 unknown session 要在第一次 hook 才綁定、為什麼工具呼叫只能被消費一次、為什麼模型自述不算 solved。
- 命名反映責任：`bindRoot`、`bindFromSdk`、`admit`、`settleResource` 這類動詞＋對象比泛用 `handleData` 清楚。不要為了縮短命名而失去領域語義。
- 重構時保留既有版本註記（`Vxx`、`§`、`rNN` 等）所指向的決策；若註記與新結構一起搬移，確認沒有失去原本的上下文。
- 變更控制流時，同步更新 [`docs/development/run-lifecycle.md`](run-lifecycle.md) 與受影響的開發註釋。

## 5. 完成條件

- 主控依[開發手冊入口分流](../multi-model-arch-dev-workflow.md#入口分流)核對最終內容。輕量工作完成對應檢查即可結案。完整驗收執行 `npm run check`（typecheck、build 與全部測試）。
- 實作代理交付前依[手冊 Step 3](../multi-model-arch-dev-workflow.md#實作代理的開發檢查)執行開發檢查，回報結果與未驗證項。主控可沿用涵蓋最終差異的定向結果。
- `docs-lint`、`repo-boundaries` 等基線類檢查維持通過，且沒有調高任何基線。
- diff 只包含本次目的；不覆蓋工作區內既有的未提交變更。
- 若加入或修改開發註釋，確認它解釋的是責任、不變量或流程，而不是重述程式碼。
