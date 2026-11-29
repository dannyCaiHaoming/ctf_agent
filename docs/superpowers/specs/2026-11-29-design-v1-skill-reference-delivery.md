# design v1 詳細 design：Skill 參考檔隨載入送達

**狀態（2026-11-29）：已實作並通過無模型驗收（契約測試 11 項＋既有回歸）。** 行為效果（方法內容是否因此被消費）未驗證，需另行授權的 run。本文是 [Web 解題知識資產與觸發設計](2026-11-28-design-v1-web-knowledge-assets-and-triggering.md) 的子文件，承接其 §6 第一條未決項。

## 1. 問題與證據

知識資產承接鏈在第三步斷裂：派單點名 Skill ✓ → 模型載入 Skill ✓ → **讀參考檔 ✗（0 次）**。`r7`、`r8`、`dbg-ac5a1bc0-r1` 與 `validation-premise-20261129` 全部如此；`5449a20e` 補了拆檔與 `read` 指引後仍是 0。已核對的事實：

| 事實 | 含義 |
| --- | --- |
| 模型會載入 Skill（r6/r7/r8 均有 `skill` 呼叫） | 斷點不在「想不想用」，在載入後的那一跳 |
| 「命中後立即 read」指引連續兩個版本 0 次被執行 | 提示詞路線已證無效（B §7 既有結論） |
| 參考檔目標 3–8 KB／硬上限 10 KB，單 Skill ≤10 檔 | 有界送達在容量上可行 |
| 上游設計邊界寫「不向上下文注入 Skill 正文」 | 該邊界立於「無人會讀」證據出現之前，需修訂（§3） |

**結論：把送達綁在已經發生的動作（skill 載入）上，而不是要求一個新動作（read）。**

## 2. 機制（已定）

1. **記錄（既有設施）**：`control-service` 的 `sessionSkillLoads` 已按 session 記錄 `recon`／`domain-solver`／`reference` 的成功 `skill` 載入（插件 `processEvent` 觀察原生工具事件）。
2. **送達**：該 session 的**下一次 context 投影**（full 或 delta）附加一個 `skill_references` 區塊：所載 Skill 之 `references/*.md` 正文。區塊一次性——同 session 同 Skill 只送一次，送達即標記；compaction 後重送（與 `method_index` 同規則）。未載入的 Skill 不送。
3. **容量規則**：按字母序整檔納入，區塊總量上限 **24 KB**；超限時納入可容納的整檔，並以一行列出剩餘檔名（`read` 路徑不變、照舊可用）。不做半檔截斷。正文讀取自 run 固定副本（`skillRoot`），載入時讀取並快取，run 內不重讀。
4. **角色覆蓋**：與 `skill` 載入記錄同口徑（`recon`／`domain-solver`／`reference`）；coordinator／engineer／critic 不送。
5. **審計與量測**：`context.presented` 事件補 `skill_references` 欄位（檔數與 bytes）；離線報告由此機械讀出「參考正文送達量」。`read` 次數照舊量測，兩者並列。

## 3. 邊界修訂（決策記錄）

上游設計 §1「不可逾越的邊界」中的「不向上下文注入 Skill 正文」修訂為：**「未經載入的 Skill 不注入正文；已載入 Skill 的參考檔以有界區塊隨投影送達（≤24 KB、一次性）」**。修訂依據：原邊界保護的是「不強制灌入未被要求的內容」；本機制的觸發條件是模型自己的載入動作，且用量有界、一次送達。其餘邊界（不強制每題載入、運行時禁公共搜尋、不安裝依賴）不變。

## 4. 否決的替代方案

- **SKILL.md 內容化**（把核心方法內容寫進 SKILL.md）：常駐更大（每次載入即全量）、且需重寫 5 個 Skill 的內容生產；否決，留作容量實測後的備選。
- **再加 read 指引／角色提示**：兩版本 0 次執行，屬 B §7 已判無效路線。
- **全量無界注入**：8 檔 × 10 KB 的最壞情況會把常駐上下文撐到 64 KB＋，違反「不膨脹常駐上下文」。
- **dispatch 指名解析**（宿主在派單文字中解析參考檔名並隨派單注入）：r7 證據支持（coordinator 曾點名 `deserialization-and-chains`），但屬閉集字串匹配的語義邊緣；**記為未來選項**，不在本切片（見 §7）。

## 5. 工程驗收（無模型，契約測試）——已通過

落點：`apps/launcher/src/control-service.ts`（`skillReferenceFiles` 快取、`takeSkillReferences` 一次性區塊、compaction 重置、投影與審計欄位）、`apps/launcher/src/method-index.ts`（`loadSkillReferenceFiles`／`assembleSkillReferences`／24 KB 常數）、`apps/cli/src/composition/releaseProfile.ts`（`skillReferences` 開關＋profile 驗證）、`apps/opencode-plugin/src/index.ts`（同版本 `supplement` 通道）。`npm run test:deterministic` 987 項、`typecheck`、`build` 通過（真實 PTY 時序測試在部分執行環境受 1 秒預算影響，與本改動零依賴）。新測試 11 項覆蓋：送達與欄位、一次性與重複載入、失敗／不存在／路徑穿越不送、角色覆蓋（coordinator／engineer／critic 硬塞記錄也不送）、compaction 重送、24 KB 前綴整檔截斷＋`remaining` 列表、缺失／空檔／同名目錄、開關關閉、版本不受區塊影響、快取凍結。

**實作與原設計的三處精確化（均接受）：**
1. **同版本 supplement 通道**：區塊不進版本（設計要求），但 plugin 對「版本未變」的投影原本一律丟棄——同版本時區塊會被誤殺。宿主在此情形回 `{text, version, supplement:true}`，plugin 僅對 `supplement===true` 放行，其餘去重不變。
2. **compaction 的送達時點**：compaction 呼叫本身不帶區塊（摘要器會壓掉它），改為在 compacting 時重置送達標記、下一個可見投影重送（`method_index` 同款 `placement` 信號）。
3. **超限採前綴整檔規則**：第一個放不下的檔案與其後全部列入 `remaining`（`<skill>/<file>` 格式），不跳過大檔塞小檔、不半檔截斷；`read` 路徑不變。

- 成功載入後的下次投影帶 `skill_references`（正文、檔名、bytes）；未載入不帶；coordinator／engineer／critic 投影不帶。
- 同 session 同 Skill 只送一次；compaction 後重送。
- 24 KB 上限：整檔納入、超限截斷並列出剩餘檔名；`references/` 缺失或空檔的 Skill 正常處理（空區塊或省略）。
- `context.presented` 審計欄位（檔數與 bytes）隨每次送達記錄。
- 載入記錄、`prior_skills`、`method_index` 既有行為無回歸。

## 6. 行為驗收（需另行授權 run）

- 機械指標：`skill_references` bytes > 0 的 run 佔比（送達是否發生）。
- 行為指標：送達後的方法消費——與參考內容對應的判別實驗、工作簿條目引用 `read`／參考檔名的證據；對照「read 0 次」的歷史基線。
- 護欄：送達 run 的 token 消耗與未送達 run 對照（常駐成本是否可控）；解出率不作歸因口徑（多變量）。

## 7. 未決定

1. dispatch 指名解析是否作第二階段（候選機制已列 §4）。
2. 24 KB 上限是否依行為驗收的容量實測調整。
