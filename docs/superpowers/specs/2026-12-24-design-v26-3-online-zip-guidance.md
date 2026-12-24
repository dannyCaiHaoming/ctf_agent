# V26.3：線上目標下單一 ZIP 弱命中抑制

**狀態（2026-12-24）：已實作並通過無模型驗收（84 檔／2,724 項、typecheck、build）；真實模型收益未驗證。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 本輪工程決策（Astra 5b）與 [V26 規格第 1 包](2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md) 之文件慣例。本規格只寫通用工程事實，不含題名、解法、payload、端點或單題指紋。
- **本次做：** 於 `offline-knowledge-guidance.ts` 偵測流程，當挑戰有線上目標（`target !== null`）且單一檔案的命中只由 `magic_zip` 支持一般封存取證建議（`misc-forensics-analysis/archive-and-metadata-analysis`）時，抑制該檔命中；多個普通 ZIP 不互相佐證。保留獨立 `extension_mismatch`、JAR/APK 雙候選、其他檔案命中與離線（`target === null`）全部既有行為。
- **Non-Goals：** 不改 `detectMagicFacts`、`readBounded`、`web-knowledge-guidance.ts` 成員名稱解析器、任何投影／hash／審計／漏斗實作；不解壓、不新增 I/O、不輸出成員名、不改 16 檔／8192 B／1536 B／64 字元等上限；不新增 reason code；不改 `product/`、`config/`、`tests/manual/`、lint 基線；不做真實模型 run。

## 1. Step 0 根源審查

1. **現象：** `offline-knowledge-guidance.ts` `detectMagicFacts()` 對所有 ZIP（含與不含 JAR/APK marker）無條件發出 `archive('magic_zip')`；`detectOfflineKnowledgeCandidates()` 只以 `challenge.target === null` 控制 `statement.md` 的密碼／數論掃描（V3 原生設計），對 zip 規則無 target 條件。線上 Web 題附普通源碼 ZIP 時會誤產生 `misc-forensics-analysis/archive-and-metadata-analysis` 建議。
2. **引入來源：** V3 離線材料事實知識候選引導（`22613da`；spec 2026-12-13-design-v3-capability-activation-and-reliability.md §2.2.1）：含嚴格 `target === null` 的 statement 條件、ZIP 兩種前綴（含 EOCD）、原始首尾 marker 掃描與無條件 `magic_zip` 命中；其後兩次重構未改此判斷（`158a535` 未引入）。V5 `ec5972c` 新增獨立 Web 模組。
3. **當時理由：** 以純宿主機械事實產生建議性知識候選；statement 規則以 `target === null` 避免與 Web 類型混淆。
4. **前提現況：** 線上 Web 題常附 zip 源碼／建置附件，單一 zip magic 不是取證證據；同為弱證據的 statement 規則已有嚴格 `target === null` 閘門，zip 規則缺同類保守處理。
5. **補丁史：** 無先前補丁對 zip 規則加 target 條件；過去只收緊 magic／base64／statement 判定以減少誤報。
6. **替代方案：** (a) 逐檔命中聚合前，對有線上目標的單檔弱 `magic_zip`-only 命中抑制（採用；不新增參數，維持純函式與匯出簽章）；(b) 換成員名稱解析器或解壓（涉及新 I/O 與大改，本包不做）；(c) 不動（誤配持續）。**類別：設計方向錯誤（規則前提過寬）。**

## 2. 設計

### 2.1 精確修改（僅 `apps/launcher/src/offline-knowledge-guidance.ts`）

- 新增模組內純輔助 `isWeakOnlineZipOnly(fileHits): boolean`：`fileHits.length > 0` 且每筆命中皆為 `skill === MISC`、`ref === 'archive-and-metadata-analysis'`、`reason === 'magic_zip'`。
- 在 `detectOfflineKnowledgeCandidates()` 迴圈（現行約 L293 呼叫 `detectMaterialHits` 處）改為先取該檔 `fileHits = detectMaterialHits(name, head, { ...(tail ? { tail } : {}), offlineStatement: challenge.target === null })`（保留原選填 `tail` 傳法，不可展開 Buffer）；若 `challenge.target !== null && isWeakOnlineZipOnly(fileHits)` 則 `continue`（不 push）；否則 `hits.push(...fileHits)`。
- **`target` 語義（審計 B1）：** 保留 `offlineStatement: challenge.target === null` 不變；`target === null` 時離線全行為不變（含 statement 掃描與普通 ZIP 命中）；`target` 為目標物件或直接傳入 `undefined` 時，普通 ZIP 弱命中被抑制且 statement 不掃描（與現行 Web 分類的嚴格 `null` 判定一致）；不改準備流程、型別或 Web 規則。
- 不改 `detectMaterialHits` 簽章（不新增 `hasTarget` 參數），維持兩個純函式與匯出簽章不變。
- **抑制粒度為每檔（per-file）：** 單檔普通 ZIP（副檔名 `.zip`／`.bin`／無類型等，無 mismatch、無 JAR/APK marker）、空 ZIP（僅 EOCD）、多個普通 ZIP 皆逐檔移除且不互相佐證，也不附掛到其他有效檔。含 `META-INF/`／`classes.dex`（首窗或尾窗）的 ZIP 保有 `zip_jar_or_apk` 命中（非 weak）→ 雙候選保留；擴展名錯標 ZIP 保有 `extension_mismatch` 命中（非 weak）→ 全部保留；`marker` ZIP 錯標 `.txt` 亦保留全部命中。單檔函式沿用原魔術字節分支直接回傳（不落入文字啟發式），外層逐檔決定是否略過；以無 NUL 的 ZIP 前綴後接時間戳文字列做反例驗證。
- `detectMagicFacts`、`readBounded`、`OFFLINE_REASON_CODES`、`buildOfflineKnowledgeBlock`、`fitOfflineKnowledgeBlock`、`presentOfflineKnowledgeBlock`、`summarizeOfflineCandidateAudit`、`summarizeKnowledgeLifecycle` 與 `web-knowledge-guidance.ts` 完全不改。無剩餘候選時 `buildOfflineKnowledgeBlock` 回傳 `undefined`，既有投影自動省略欄位、hash 與摘要；不輸出空集合。

### 2.2 投影與漏斗的相容邊界（審計 B2）

- `offline_knowledge_candidates` 省略會使 `intakeHash`／`version` digest 不再有該貢獻，但 `intake` 仍含材料檔名／數量與獨立 Web 欄位；因此驗收不得宣稱「與關閉引導完全等價」或「整體漏斗歸零」。
- 驗收固定時鐘、材料、角色、狀態與其他設定，只切換 `offlineKnowledgeGuidance`，同一角色與 placement 逐對比較版本與欄位：
  - 無 Web 訊號且無其他建議的普通源線 ZIP：兩臂皆無離線候選、`suggested` 為 0。
  - 含 Web 訊號（如源碼 ZIP 含 requirements／Dockerfile）：兩臂的離線摘要皆缺席、`discovered` 離線陣列皆空、Web 摘要仍在，實際 audit 算出的 suggested 一致且大於 0。
  - 有離線候選的其他題或另一臂：Coordinator 摘要保留其餘題；多題混合時僅線上普通 ZIP 那題無離線候選。
- 不改漏斗、投影或 hash 實作。

### 2.3 成員解析器與 fixture 取捨

- 不改 `web-knowledge-guidance.ts` `zipEntryNames` 與 `detectMagicFacts` 原始首尾緩衝掃描；保留全部既有舊 ZIP fixture（含未填檔名長度者）與斷言。
- 測試可另加純對照（不改 parser）：有效 ZIP 表頭（正確 local／central 長度）驗證 `zipEntryNames` 解析與線上抑制／離線保留；截斷 ZIP 解析回 `[]` 不拋錯且只有 `magic_zip`；僅內文含 marker、成員名為中性的有效表頭 ZIP 驗證 `zipEntryNames` 不誤讀內文且 `detectMagicFacts` 維持原狀。此三組為回歸錨點，日後另行設計才考慮抽共享解析器。

### 2.4 文件同步

- 新增本規格（`2026-12-24-design-v26-3-online-zip-guidance.md`）與 README 索引列（於 V26.2 列後；先讀最新 README，因可能有並行改動）。
- 可選最小註記：V3 規格 §2.2.1 對應條目加 1 行互連（不改狀態行與其他段落，非 lint 必要）。不改其他並行工作階段的文件。

## 3. 精確改動清單

| 檔案 | 改動摘要 |
| --- | --- |
| `apps/launcher/src/offline-knowledge-guidance.ts` | 新增內部 `isWeakOnlineZipOnly`；`detectOfflineKnowledgeCandidates` 逐檔先算 `fileHits`，`target !== null && weak` 時 `continue`；`offlineStatement` 維持 `target === null`。其餘函式與常數不變。 |
| `tests/contract/knowledge-guidance.test.ts` | 檔尾新增 V26.3 合成測試；既有 fixture／斷言不改。 |
| `docs/superpowers/specs/2026-12-24-design-v26-3-online-zip-guidance.md` | 本規格。 |
| `docs/superpowers/README.md` | 新增 V26.3 索引列（最小 diff）。 |
| `docs/superpowers/specs/2026-12-13-design-v3-capability-activation-and-reliability.md` | 可選 1 行互連註記（最小 diff）。 |

**不改動：** `web-knowledge-guidance.ts`、`control/*`（含 `knowledge-candidates.ts`、`context/*`）、`control-service.ts`、`knowledge-funnel.ts`、opencode plugin、cli、`product/`、`config/`、`tests/manual/`、lint 基線、`tests/contract/knowledge-funnel.test.ts`。

## 4. 無模型契約測試清單（全合成 Fixture）

- **原失敗反例與 core：** HTTP／HTTPS／TCP 三種 target 下，單一普通 ZIP（舊無長度 fixture 與有效表頭 fixture、`.bin`、空 ZIP）→ `detectOfflineKnowledgeCandidates` 回 `undefined`；`detectMagicFacts` 本身仍回原 `magic_zip` 事實陣列；`detectOfflineKnowledgeCandidates` 在 `target: null` 與省略 `target`（經 prepare 正規化）仍產生原候選；直接呼叫檢測器傳 `target: undefined` → 抑制普通 ZIP 且不掃 statement；`target: null` + 普通 ZIP + 可觸發 statement → 保留 statement 與 ZIP 候選（勿以 `detect()` helper 把 undefined 轉 null）。
- **多檔不佐證與混合：** 多個普通 ZIP 皆抑制；普通 ZIP + tar／ELF／參數檔僅保留後者命中且 `files` 不含 ZIP；普通 ZIP + JAR/APK（首窗或尾窗）只保留 JAR/APK 檔；普通 ZIP + 錯標 `.txt` ZIP 只保留錯標檔命中。statement 另以同份普通 ZIP + 可觸發 statement 對照：`target: null` 兩者命中皆保留；目標物件與直接 `target: undefined` 皆回 `undefined`（不掃 statement）。
- **保留規則：** 線上錯標 ZIP（`.txt`／`.png`／`.class`）保留 `extension_mismatch` 全部命中；線上 JAR/APK 首窗／尾窗保留雙候選；marker + `.txt` 保留全部命中；僅安裝 `misc-forensics-analysis` 時 marker ZIP 仍保留該建議，普通 ZIP 仍抑制；無 NUL 的 ZIP 前綴後接三行時間戳文字列，驗證線上抑制後不落入文字啟發式（不觸發日誌／時間戳命中）。
- **三組解析器對照：** 有效表頭（`zipEntryNames` 可讀名稱；線上抑制、離線保留）；截斷表頭（短於表頭／長度越界：`zipEntryNames` 回 `[]` 不拋錯、只有 `magic_zip`、線上 undefined、離線保留）；僅內文 marker（成員名中性：parser 只讀到中性名，`detectMagicFacts` 原行為不變）。
- **控制層與漏斗：** Domain Solver／Recon／Static Analyst（以 `makeService` 綁定並啟用該角色）與 Coordinator（workbook 開／關）在固定時鐘與同輸入下，只切換 `offlineKnowledgeGuidance`：兩臂比較版本與欄位；無 Web 訊號普通 ZIP 則 suggested=0；含 Web 訊號（requirements／Dockerfile）則離線摘要缺席、discovered 離線陣列空、Web 摘要仍在、suggested 一致且 >0；`context.presented` 審計 summary 省略離線候選且不含檔名；多題混合只該題省略；去敏：先暖快取，再以 `store.addRedactions` 註冊字串後重新完整呈現，檔名保留遮罩前綴且摘要不含檔名；`summarizeKnowledgeLifecycle` 的離線 discovered 陣列為空。

## 5. 既有測試影響

- `knowledge-guidance.test.ts` 既有 V3/V5/V9 測試皆以 `target: null` 或非 ZIP 案例呼叫，零改動；僅新增 V26.3 群組。
- `knowledge-funnel.test.ts`、`docs-lint`、`repo-boundaries` 基線不變；新規格符合狀態行／零日期標題／零黑話／零本機路徑／README 索引／相對連結。

## 6. 審計意見處置（Codex GPT 6.3 Astra）

| 項目 | 處置 |
| --- | --- |
| **B1** 設計以 `target != null` 改變 undefined 語義並改到 statement 規則 | 已採納：保留 `offlineStatement: challenge.target === null`；以 `challenge.target !== null` 抑制弱 ZIP；不改準備流程／型別／Web 規則；§4 補 `target: null`（含 statement 對照）與直接 `target: undefined` 分開測試。 |
| **B2** 驗收把省略離線候選擴大為與關閉引導等價、整體漏斗歸零 | 已採納：§2.2 改為固定輸入只切換 `offlineKnowledgeGuidance` 的逐對比較；保留 intakeHash／材料來源與 Web 欄位；含 Web 訊號時 suggested 一致且 >0。 |
| 非阻塞：改用偵測器內逐檔抑制，不改 `detectMaterialHits` 簽章／不引入雙布林 | 已採納：§2.1 精確改動僅加內部 helper 與呼叫點分支。 |
| 非阻塞：marker + `.txt`、無 NUL ZIP 前綴接時間戳反例、Static Analyst 綁定測試、快取與 redaction 先後、V3 歷史與行號勘誤 | 已採納：§1、§4。 |

## 7. 驗收與未驗證

- 主控獨立驗收（2026-12-24）：`npm run typecheck` exit 0、`npm run build` exit 0、`npm test` 84 檔／2,724 項全過（V26.2 基線 2,692 項，新增 32 項；既有斷言僅補 import 行，無削弱；基線檔未改）。聚焦命令 `knowledge-guidance`／`knowledge-funnel` 74 項全過。
- 本次只做無模型契約驗證；真實模型解題收益未驗證；不改 `product/` 或任何題目執行資料。
