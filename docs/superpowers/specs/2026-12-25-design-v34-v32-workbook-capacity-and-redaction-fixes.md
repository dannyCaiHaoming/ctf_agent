# V34：工作簿新欄位的容量順序與儲存紀錄去敏統一

**狀態（2026-12-25）：批次 1 已實作並通過無模型驗收與 Codex 實作後審計；批次 2–4 待修訂後再次確認、尚未實作；不授權真實 run。**

## 0. 範圍、依據與 Non-Goals

- **依據：** [V32](2026-12-25-design-v32-direction-primitives-and-stagnation-signal.md) §4.2 的 M1、M2、N1–N3；[目前剩餘問題](../analysis/2026-12-25-current-remaining-issues.md) 的 A3、A4；[V33](2026-12-25-design-v33-development-workflow-governance.md) §3 的處置安排。程式基準為 `4f9c58ab`。
- **本輪做三件事：**
  1. `missing_primitives` 只用剩餘空間，不再改變任何既有內容（M1，§2）。
  2. 儲存紀錄離開宿主前，用同一套規則清洗全部文字，並保護結構欄位與可信 ref；旗標樣式只留一份（M2、N2、N3，§3）。
  3. 測試改用容量不變量，不再鎖定字元數（N1，§2.4）。
- **不做：**
  - A1、A2、A5–A8，以及任何停損、喚醒、收束或預設 profile 的改動。
  - 不改 `product/`、`config/`、`packages/`、`package*.json`、插件 schema、工具描述與寫入驗證。
  - 不改 provider 循環與資料庫結構，不改寫已落盤的紀錄、已凍結的 handoff 或已存在的 Episode。
  - 不調高容量上限或 lint 基線，不新增角色可見的提示文字。
- **N4 已由 V33 解決**（U7 與 V23 診斷已有 V32 註記），本輪不處理。

## 1. Step 0 根源審查

| 問題 | 已查到的事實 | 根源與分類 | 決定 |
| --- | --- | --- | --- |
| M1 容量順序倒置 | `fitMissingPrimitives()` 先按既有順序把完整列壓短，再移除筆數；壓短後放得下，就採用這份版面 | 設計缺陷：V32 §2.2 只保證不多丟列、不多折疊，沒有保證不多壓短 | 改為先定案、後附加（§2） |
| M2 去敏不對稱 | `workbookView()` 的 `clean` 只作用於新欄位；`recent`、handoff、學習輸入也只補洗新欄位。`ExperienceStore` 與 `redactProgressText()` 各有一份旗標樣式 | 設計缺陷：每加一個欄位就多一段專用清洗，沒有共同入口 | 重用並補強 `recon.read` 已有的 `ReconPresenter` 規則（§3） |
| 完整索引外洩（審計 B1） | `indexRow()` 取任何頂層 `ref` 字串；`investigationView()` 直接輸出，其他 session 也看得到 | 與 M2 相同：`recon.read` 已修，調查投影沒有跟上 | 共用索引呈現規則（§3.5） |
| 結構欄位可被清單改變（審計 B2） | 通用清洗處理所有鍵與值，只另外恢復部分 ref | 既有規則沒有區分結構與文字 | 訂出結構欄位白名單（§3.2） |
| 學習描述重組敏感值（審計 B3） | `familyKey()` 會解碼 URL、表單與 JSON 鍵名，並把 method 轉大寫；`source_manifest` 與 `classify()` 各自產生描述，之後都沒有再清洗 | 衍生文字在清洗之後才產生，與先裁切後清洗同類 | 組好完整描述後再清洗，兩個出口共用（§3.6） |
| 草稿後才登記的值進入 Episode（審計 B4） | `prepareEpisodeInput()` 直接序列化草稿的正文與 `gaps`；草稿固定後仍會呼叫 `addRedactions()` | 清洗只發生在草稿時，讀取時沒有套用最新清單 | 學習前建立展示副本（§3.6） |
| N1 測試鎖定字元數 | 三個案例寫死列數、上限與輸出長度，其中一個要求 `full_ids` 為空，等於鎖定 M1 | 測試契約錯誤 | 改用基準推算（§2.4） |
| N2 `recent` 清洗太晚 | 清洗發生在 `resetSkillReferences()`、`remember()` 與清除 `projectionFailures` 之後 | 實作缺陷 | 先模擬、後提交（§3.5） |
| N3 鍵名衝突 | `scrubRecordMissingPrimitives()` 用 `Object.fromEntries`，兩個鍵遮罩後相同時只留後者 | 重複實作了 `ReconPresenter` 已解決的問題 | 刪除該函式（§3.1） |

**不新增框架。** M1 刪去第二份版面與專用壓縮；M2 刪去三個專用清洗函式，其餘是補強既有的 `ReconPresenter` 並擴大使用範圍。這些缺陷可在本機確定性重現，不需要真實 run，也不涉及模型能力。

### 1.1 已重現的反例

用現行原始碼與合成資料執行，沒有修改倉庫：

| 反例 | 結果 |
| --- | --- |
| Solver 視圖：13 筆 `facts`、8 筆 open `questions`，各 300 字元；每個問題有 4 項 80 字元的原語 | 不含新欄位時 9,451 字元，沒有短列；加入後 11,862 字元，`facts` 1、2 被壓短。與覆核紀錄一致 |
| Coordinator 視圖：10 筆 `facts`、8 筆 open `questions`，各 200 字元；上限為基準加 100 | 基準沒有短列；加入後 13 列變短。Coordinator 短列不帶正文，所以這些列的內容完全消失 |
| 同一筆 `questions` 的 `text` 與 `missing_primitives` 放入相同內容：`htb` 前綴的合成旗標、事後登記的值、只在 run 清單的值 | Solver 視圖中，原語三項都已遮罩，`text` 三項都是明文；`htb` 前綴的旗標落盤時也是明文 |
| `prediction` 在第 160 字元跨過一個事後登記的值 | Critic 視圖留下該值的前綴：現行程式先裁切、後清洗 |
| 已結案問題清洗時拋錯 | `coordinatorView()` 直接外拋動態錯誤，沒有隔離該列 |

### 1.2 真實啟動時的影響

- `prepare.ts` 的 `secrets` 同時交給 store 與 run，回呼 token 也已加入。**因此目前的啟動路徑沒有「只在 run 清單」的值；** 這類反例保留為介面契約測試。
- 目前能觸發的有兩種：
  - 前綴只列在 `redactProgressText()` 的旗標，例如 `htb`、`asis`、`hitcon`。它們寫入時就沒有遮罩。
  - `learningInputs()` 在執行期間以 `addRedactions()` 登記候選值後，舊列仍含原文。
- 是否曾在真實 run 發生：`unknown`，本輪不讀取 run。

## 2. 容量優先權（M1）

### 2.1 不變量

> 從輸出視圖移除 `missing_primitives` 與 `missing_primitives_count`，結果必須與不含新欄位的視圖逐位元組相同。

這一條已涵蓋完整列與短列分配、`collapsed`、`omitted_ids`、`capacity_shortfall`、`protected_omitted_ids`、失效區與方向修訂史，不必逐項規定。

唯一前提沿用 V32：某列因清洗新欄位而失敗時，兩份視圖都不含該列。

### 2.2 作法

1. **先定案。** 從列中拿掉新欄位，跑完既有流程：槽位上限、壓短、折疊、丟列。Coordinator 與 Critic 也包括失效區降級與 `withDirectionRevisions()`。
2. **再附加。** 用 `上限 - 定案長度` 作為預算，在已呈現的列上加欄位。完整列加 `missing_primitives`，短列加 `missing_primitives_count`。
3. **超出預算時依序減少，放得下就停：**
   1. 完整列的正文換成筆數，只在確實變短時才換。單項短原語的筆數反而較長（例如 29 對 27 字元），這種列留到下一步。
   2. 移除該列的新欄位。

兩步都用相同順序：先非保護列，後保護列；各組內依 `sequence`、`id` 升序。較新的保護列因此最後才失去新欄位。

定案視圖本身已超限，或沒有任何欄位放得下時，原樣輸出定案視圖。只有定案視圖未超限時，才保證輸出不超限。

```ts
/** V34 §2：只在已定案的視圖上附加 missing_primitives；移除新欄位後必須與輸入逐位元組相同。 */
function withMissingPrimitives<V extends PresentedView>(settled: V, entries: ReadonlyMap<number, PrimitiveEntry>, shortIds: ReadonlySet<number>, cap: number): V {
  const cost = (field: PrimitiveField | undefined) => field ? JSON.stringify(field).length - 1 : 0;  // 去掉一個大括號，補一個逗號
  const count = (e: PrimitiveEntry) => ({ missing_primitives_count: e.missing_primitives.length });
  const shown = presentedIds(settled).flatMap(id => entries.get(id) ?? [])
    .sort((a, b) => Number(isProtectedEntry(a)) - Number(isProtectedEntry(b)) || a.sequence - b.sequence || a.id - b.id);
  let room = cap - JSON.stringify(settled).length;
  if (room <= 0 || shown.length === 0) return settled;
  const fields = new Map<number, PrimitiveField>();
  for (const e of shown) { const field = shortIds.has(e.id) ? count(e) : { missing_primitives: e.missing_primitives }; fields.set(e.id, field); room -= cost(field); }
  for (const e of shown) { if (room >= 0) break; const saved = cost(fields.get(e.id)) - cost(count(e)); if (saved > 0) { fields.set(e.id, count(e)); room += saved; } }
  for (const e of shown) { if (room >= 0) break; room += cost(fields.get(e.id)); fields.delete(e.id); }
  const view = attachFields(settled, fields);
  return JSON.stringify(view).length <= cap ? view : settled;   // 仍以實際長度為準
}
```

- `attachFields()` 只複製有新欄位的列，不修改輸入；角色視圖走 `slots`，Coordinator 與 Critic 走 `challenges[].slots`，略過已折疊的題目。
- 列的 `id` 是資料庫主鍵，跨題唯一。
- 欄位加在列物件的最後。既有測試不依賴鍵序；雜湊按展示結果計算，delta 規則不變。
- 每列的長度可直接相加，所以只需序列化開始與結束各一次，不必每次調整都重建視圖。

### 2.3 呼叫端

- **`workbookView()`：** 只跑一次 `arrange()`，再附加。回傳的 `chars` 改為附加後的長度，其他欄位取自定案視圖。
- **`coordinatorView()`：** 只跑一次 `arrange()`，接著 `withDirectionRevisions()`，最後附加。
- **刪除：** `fitMissingPrimitives()`、`PrimitiveRow`、`missingPrimitivesCount()`、短列函式的 `omitMissingPrimitivesCount` 參數，以及 `arrange()` 的 `keepsPrimitives` 與 `base` 參數。
- **與 V32 的差別：** 現行版本先放新欄位，再放修訂史。V34 把修訂史提前，因為它是既有內容（§8 裁決 1）。
- V26 的方向計數由完整的活躍列計算，不經過視圖，結果不變。

### 2.4 測試改法（N1）

測試不再寫死列數、上限與長度，改由定案視圖推算：

- **`coordinatorView()`：** 可直接指定上限，但 `coverage.max_chars` 也在輸出中，上限的位數會改變長度。先估一個上限，再用**最終上限**重新量測定案長度，並斷言實際的 `room` 等於目標值。目標取 0、1、剛好容納一筆、剛好少 1，以及足夠容納全部。
- **`workbookView()`：** 沒有上限參數，用 `goal.materials` 的填充字串調整定案長度。Engineer 沒有這個欄位，改用候選列或 `candidate_host`。
- 比較對象是 `.view`；外層的 `chars` 與編號清單另外驗證。
- 共用函式 `withoutPrimitiveFields(view)` 移除兩個新欄位，再與不含新欄位的輸入所得視圖做深度比較及序列化字串比較。

| 既有案例 | 處理 |
| --- | --- |
| 長文 96／62／53 列 | 刪除 `full_ids: []` 與固定長度的斷言；改為基準有完整列、剩餘空間很小時，`coverage` 與基準完全相同 |
| 短文 113／87 列 | 保留列形狀，改為剩餘空間不足以容納任何一筆時，輸出等於基準 |
| 跨題同 `sequence`，含固定上限 2,474、5,803 與 2,444 | 壓短與折疊的上限改為由基準搜尋；保留 `id` 決勝與折疊的斷言 |
| 任何上限下都不比基準差 | 逐鍵比較改為 §2.1 的不變量；仍要求掃描中出現「全放、部分放、不放」三種結果 |
| 300 列真短缺 | 允許剩餘空間放入少量筆數；移除新欄位後須與基準相同 |
| delta 進入 `upserted`，含固定的 40 與 97 列 | 列數改為搜尋「全部放入」與「部分放入」的邊界，斷言不變 |

1,024 B、1 MiB、每項 80 字元、每列 4 項等是產品契約，仍保留精確值。

## 3. 去敏統一（M2、N2、N3）

### 3.1 三個責任邊界

不新增第四套清洗器。每一層只做自己的事：

| 邊界 | 負責 | 不負責 |
| --- | --- | --- |
| `ReconPresenter` | 字串、結構化值、可信欄位、note 結構與索引列的清洗規則 | 選清單、決定角色可見範圍 |
| `ExperienceStore` | 供應最新的 store 清單並疊加 run 清單；區分原始資料與呈現資料；把清洗例外換成固定錯誤 | 裁切、排版 |
| 各投影出口 | 選擇角色可見欄位；正規化與裁切；計算長度與雜湊；全部成功後才提交狀態 | 自行遞迴清洗 |

`redactProgressText()` 與 `store.clean()` 仍是字串層的兩個來源，登記值共用 `maskSecrets()`，旗標樣式共用 `maskFlags()`（§3.8）。**刪除：** `scrubRecordMissingPrimitives()`、`cleanNoteMissingPrimitives()`、`cleanWorkbookNote()`。

**介面：**

| 函式 | 位置 | 用途 |
| --- | --- | --- |
| `cleanRecord(row)` | `ReconPresenter` | 清洗 `allRecords()` 形狀的列。只處理存在的鍵，不增減列的鍵。`presentReconRecord()` 改為先呼叫它，再加自己的欄位 |
| `cleanNote(note)` | `ReconPresenter`，另轉出為 `cleanStoredNote(note, clean)` | 只清洗一份 note，不裁切、不去重、不移除欄位 |
| `keepNoteStructure(original, cleaned)` | `experience/recon-presenter.ts` | 還原結構欄位（§3.2） |
| `cleanEvidenceRef(ref, clean)` | 同上 | 可信 ref 原樣返回，其餘清洗 |
| `recordCleaner(extraClean, failure)` | `ExperienceStore` | 回傳 `(row) => row` |
| `cleanSource(source, extraClean?, failure?)` | `ExperienceStore` | 清洗一筆學習來源（§3.6） |
| `presentedIndex(run, challenge, extraClean, failure)` | `ExperienceStore` | 原始索引、原始 fingerprint 與呈現用索引，三者取自同一次查詢 |
| `describeSources(original, presented, clean)` | `experience/episode-source.ts` | 以原始來源判斷是否同一 `family`，以清洗後的來源產生展示名稱（§3.6） |
| `cleanDescriptions(rows, clean)` | 同上 | 清洗已存在的描述，命名規則與上一個函式共用 |
| `maskSecrets(text, secrets)` | `progress/redaction.ts` | 登記值的唯一遮罩函式，供 store 與 `redactProgressText()` 共用（§3.8） |
| `cleanNormalized(raw, clean, normalize)` | `experience/workbook-entries.ts` | §3.4 的清洗順序 |

`failure` 是產生固定錯誤的函式。

### 3.2 結構欄位與可信 ref

**結構欄位不受清單影響。** 清單剛好包含 `open`、`text` 或某個 ref 的一部分時，也不能改變列的意義。

| 類別 | 規則 |
| --- | --- |
| 列的 `id`、`sequence`、`kind`、`role`、時間、大小、`original_complete` | 原樣保留 |
| 列的 `status` | 由宿主寫入；符合 `^[a-z_]{1,32}$` 時保留，否則清洗 |
| note 的 `slot`、`kind` | 屬於已知列舉時保留，否則清洗 |
| note 的 `status` | 屬於該槽位的合法狀態時保留，否則清洗。清洗結果不可能變成合法狀態，所以不影響分類 |
| `supersedes`、`invalidates`、`related_ids` | 數值原樣保留 |
| `premises[].status` | `tested`、`assumed` 保留，否則清洗 |
| `evidence_refs`、`premises[].refs` | 用 `cleanEvidenceRef()`；前提 ref 仍須同時列在該筆的可信 `evidence_refs` 中 |
| 已知鍵名 | note 欄位、前提欄位、發布物件欄位、payload metadata 欄位與列欄位固定不變 |
| 未知鍵名 | 清洗後以 `uniqueReconKey()` 避免衝突，已知鍵名先占用 |

- **可見性與容量一律依結構值判斷：** `isProtectedEntry()`、`CLOSED_STATUS`、槽位篩選、取代與失效關係都讀還原後的結構欄位；展示文字取清洗副本。
- **同一規則用於四處：** 工作簿投影、handoff、學習輸入，以及 `store.note()` 寫入。寫入時先照現行方式清洗，再呼叫 `keepNoteStructure()`，否則合法狀態可能在落盤時就被遮罩。
- **可信 ref 的例外全面一致：** Coordinator 與 Critic 的 `evidence_refs`、前提 ref、`evidence_meta`，以及 `buildDispatchReferences()`，都從直接 `clean` 改為 `cleanEvidenceRef()`。

### 3.3 支援的編碼形狀與敏感鍵

只處理儲存與展示副本。工具實際執行的參數、成品與 job 輸出的原始位元組不變。

| 形狀 | 處置 |
| --- | --- |
| `encoding` 為 `base64` 的物件 | 沿用現行規則：`data`、`content` 解碼後清洗，`encoding` 改為 `utf8`。無效編碼也只輸出解碼後的清洗結果，不輸出原字串 |
| 任一層的 `body_base64` 字串，規範 base64 且為合法 UTF-8 | 解碼後清洗；沒有變化就保留原字串，有變化則把清洗結果重新編碼，鍵名與型別不變 |
| `body_base64` 為二進位內容、非規範或無效編碼 | 以寬鬆解碼的 latin1 文字檢查，並清洗原字串。解碼文字命中時整個值改為 `<redacted>`；否則保留原字串的清洗結果 |
| 其他編碼，例如 hex、壓縮或巢狀 base64 | 不解碼，只清洗可見字串。列為已知限制（§9） |

- **敏感鍵：** 全部改用同一個判定，只看以 `.` 分隔的最後一段。因此 metadata 的 `nested.password` 也會遮罩。store 改為匯入 `SENSITIVE_RECON_KEY`，不再另寫一份。
- **metadata 根物件：** 先套用相同的 base64 與敏感鍵規則，再套用已知欄位的型別例外。
- **落盤的鍵名：** `preparePayload()` 處理的是自由形狀的工具參數與結果，因此也清洗鍵名，衝突時加後綴，並把該路徑記入 `redactions`。敏感鍵依原鍵名判定；**`redactions` 的路徑一律使用輸出後的鍵名**，整條路徑組好後再清洗一次。`store.clean()` 的其他呼叫端處理固定 schema，鍵名不變。

### 3.4 清洗、正規化與裁切的順序

所有會改變字串內容的展示路徑都用同一順序：

> 清洗原值 → 正規化 → 若有改變，再清洗一次 → 裁切

只洗一次會漏掉換行兩側重組的值：登記值為 `DEMOALPHA`，原文在中間換行，移除換行後才出現完整的值。

| 路徑 | 改法 |
| --- | --- |
| 角色視圖與 Critic 的短列 | 組裝時就用 `cleanNormalized()` 算好單行文字，放在不輸出的欄位；壓短時只裁切 |
| 方向修訂史 | 同時準備原行寬文字與單行文字。任何一步失敗都維持 V25 契約：略過該筆，不記入 `failed_ids` |
| 派發引用的第 4 階段 | 由未裁切的原值計算 |
| `missing_primitives` | 已符合，改為呼叫 `cleanNormalized()` |
| `prediction`、`filter` | 目前先裁切、後清洗；改為清洗未裁切的原值，再裁切 |

已結案問題的清洗移入既有的逐列 `try`，失敗時記入 `failed_ids`。

### 3.5 調查投影：索引、`recent` 與程序狀態

**索引（B1）。** `investigationView()` 目前直接輸出原始索引，`args_ref` 與 `result_ref` 取自任何頂層 `ref` 字串。改為：

- 用 `presentReconIndexRow()` 產生對外索引，與 `recon.read` 使用相同的可信發布判定：只有宿主發布物件才輸出 ref，其餘為 `null`。
- 原始索引只用於選列、執行中判斷與 session 比對；`view.fingerprint` 仍由原始索引計算，用途不變。
- 完整索引模式的版本改為包含呈現後的索引雜湊。事後登記敏感值會因此改變版本，受影響的列進入 delta。`entries` 的逐列雜湊也取自呈現後的列。
- **先判斷，後呈現（M7）：** `indexSummary()` 以原始 `session_id` 分組與計數，`repeatsOf()` 以原始 `tool` 與 `fingerprint` 比對。兩者完成後才換成清洗後的展示值。不同 session 遮罩後同名時，仍輸出兩筆各自的計數，不合併；不同工具遮罩後同名時，不算重複。
- delta 的變更列由呈現後的雜湊決定，再依 `id` 取回原始索引做重複判斷。摘要雜湊取自清洗後的輸出。
- **行為變化：** 內嵌的發布工具結果不再從索引帶出 `result_ref`，與 `recon.read` 相同；可用 ref 仍列在 `state.publications`。

**`recent`（M1）。** 保留 `investigationView()` 一次選出的六筆原始列與它們的 fingerprint，不提早改成 `args`、`result`、`note` 形狀。因此函式內部回傳的列使用 `result_json`；角色收到的 `recent[].result` 形狀與完整內容不變。確定要送完整或壓縮投影後，才依序執行：`recordCleaner()` → 映射為既有形狀 → 限制 `missing_primitives` 的筆數與長度。不重查資料庫。delta 與 `unchanged` 不清洗 `recent`。

**狀態區塊。** `shared.ts` 目前直接輸出 `process_storage.callID` 與 `in_flight.resources[].callID`。前者改用 `freezeReconProcessStorage()`，後者用同一個字串清洗器。兩者都進入既有的逐欄雜湊。

**檢索線索。** `retrievalSignals()` 改由呼叫端傳入字串清洗器與 `recordCleaner()`；調查投影傳 `safeClean`。未傳入時使用 store 自己的清單。`resolveDispatchReferences()` 也改傳 `safeClean`。

**檢索線索的解析（M6）。** `allRecords()` 已解碼 JSON，`retrievalSignals()` 卻再解析一次；結果是合法的 JSON 字串時會拋錯，例外還可能帶原文。改為只接受已解碼的列，並刪除該檔的 `parse()`：

- 先清洗選中的列，再序列化。`result_json` 可為物件、陣列或字串；note 不是物件時視為沒有內容。
- 不支援原始 JSON 輸入，目前也沒有這種呼叫端。損壞的原始 JSON 在 `rows.ts` 解碼時就以固定訊息失敗（§3.7），不會進入這個函式。

**檢索線索的轉換（M10）。** 目前先清洗、後轉小寫：登記 `synth_late` 時，`SYNTH_LATE` 沒有命中，轉小寫後卻成為完整的值，並進入查詢與審計。改為：

1. 清洗 → 移除 URL 並轉小寫 → 再清洗 → 去掉遮罩標記 → 取詞。
2. 逐一加入查詢詞時，先檢查加入後的完整查詢；清洗會改變它就略過該詞。這也涵蓋含空白的登記值。
3. 搜尋與審計只使用這份結果。`lessonCache` 的雜湊也由它計算。

**提交順序（N2）：**

1. 完成可用性檢查。
2. 以副本模擬 `remember()`：插入目前版本，超過 16 筆就淘汰最舊的，再從副本找可見版本的基底。這樣第 17 個版本的淘汰、同版本補送與完整投影判定都與現行相同。
3. 決定 delta、完整或 `unchanged`，需要時清洗 `recent`。
4. 提交副本，壓縮時呼叫 `resetSkillReferences()`，清除 `projectionFailures`。
5. 組裝並登記待送的 context。

第 3 步失敗時，`contextBases`、技能參考狀態與待送 context 都不變。`lessonCache` 與 `contextSnapshot()` 發生在更早的步驟，不在這項保證內。`projectionFailures` 由既有的拒絕路徑加入，仍會阻止下一次模型呼叫。

### 3.6 handoff 與學習輸入

- **清洗整列，不只 note。** 同一個值常同時出現在工具參數、結果與 note。
- **原始 metadata 字串（M8）：** `allRecords()` 會同時帶解析後的物件與原始 JSON 字串。只看解析後的物件不夠：`{"x":"SYNTH_LATE","x":"ok"}` 解析後只剩 `ok`，原字串仍含前一個值。規則適用於 `args_meta_json`、`result_meta_json`、`args_shape_json`，**兩個條件都成立才保留原字串：**
  1. 去掉字串以外的空白後，與 `rows.ts` 已解碼副本（`args_meta`、`result_meta`、`args_shape`）重新序列化的結果逐字元相同。不再次解析原字串。
  2. 清洗沒有改變解析後的物件。

  其他情形一律由清洗後的物件重新序列化，包括重複鍵、與重新序列化結果不同的 `\u` 跳脫（例如把一般字母寫成 `\u0053`）、`1.0` 這類數字寫法與整數鍵重排。`JSON.stringify` 本來就會輸出的控制字元跳脫不受影響。宿主以 `JSON.stringify` 寫入的字串符合條件 1；只多了空白的字串也保留。
- **handoff：** `in_flight_ids` 與記錄缺口由原始列判斷；`records`、`digest`、意圖檔與分塊取自同一份清洗副本。
- **學習來源：** `recon` 列、子會話文字與成品文字都先經 `cleanSource()`，同時套用兩份清單，再做描述、1 MiB 選取與草稿。
- **選取與落盤共用同一份副本（M11）：** `cleanSource()` 把結果登記在 store 私有的 `WeakSet`。選取依這份副本計長；`saveDraft()` 收到已登記的物件就直接寫入，不再清洗，所以兩者長度相同。未登記的物件（例如直接呼叫 `saveDraft()`）照樣先清洗。`addRedactions()` 會清空登記。登記後的副本不得再修改。
- **`saveDraft()`：** 不再以通用清洗重洗整份 `sources`，因此不會遮掉可信 ref 或合法狀態。`source_manifest` 的描述與 `gaps` 依下段規則清洗，結構欄位不變。其他欄位照舊。

**來源描述（B3、M9）。** 推導會改變文字：`%53YNTH_LATE` 解碼成 `SYNTH_LATE`，`synth_late` 轉大寫後也相同，URL 解析還會移除中間的換行。片段組合也會重組值：method `get` 與路徑 `/demo` 各自沒有命中，組合後卻含登記的 `GET /demo`。因此順序是：

> 清洗來源 → 推導並組好完整 `family` → 清洗完整字串 → 決定展示名稱 → 儲存、分組與輸出

| 描述欄位 | 規則 |
| --- | --- |
| `ref`、`role`、`actor`、`sequence`、`incomplete`；`cls` 的 HTTP 狀態碼 | 宿主值，原樣保留 |
| `cls` 的狀態 | 與列的 `status` 相同（§3.2） |
| 整個 `family` 等於固定值：`execution`、`execution:<角色>`、`artifact`、`decision`、`handoff`、`other`、`unclassified` | 原樣保留 |
| 其他 `family`，包括工具名稱、method、路徑、欄位名與檔案路徑 | 組好後整串清洗 |

- **固定值的例外只適用於完整字串，method 沒有例外。** 清單剛好含 `GET` 時，展示名稱中的 `GET` 也會遮罩。這只影響展示：分組不依賴它，而且不必猜測命中是否跨入路徑。
- 草稿、已存描述的重洗與 Episode 都用這一條規則，不必拆解已存的字串。

**識別與展示分開（M9）。** 只看清洗後的名稱會出錯：登記 `A`、`B` 後，`/A` 與 `/B` 同名；單看出現次序加後綴，又會把同一個 `family` 的重複步驟拆開。`describeSources(original, presented, clean)` 改為：

1. 用同一次讀到的原始來源推導識別值。它只留在記憶體，不儲存、不輸出，也不進入錯誤。
2. 用清洗後的來源推導並清洗展示名稱。
3. 每個識別值只配一個展示名稱。固定值與未變化的名稱先占用；其餘依首次出現順序，衝突時加 `#2`、`#3`，跳過已存在的名稱（§3.9）。

例如 `/A`、`/B`、`/A` 得到兩個名稱，第一與第三步相同。所有來源一起編號，未選入的也包括在內。

- **已存的描述：** `cleanDescriptions()` 以已存的 `family` 作為識別值，套用第 2、3 步。不同名稱不會合併，重複清洗也不會再改名。
- **`classify()`** 優先使用 `source_manifest` 的描述，不再對可用來源重算。沒有 manifest，或該列沒有 `family` 時，才以 `describeSources()` 推導。
- **序號：** 只有原本以「位置加 1」補序號的來源，改用 manifest 中的位置。`artifact:`、`execution:` 與帶 `role` 的來源仍為 `null`；自帶 `sequence` 的列不變。

**草稿之後才登記的敏感值（B4）。** 草稿可能在執行期間就固定，之後處理其他題目或收尾時還會呼叫 `addRedactions()`。只重洗描述不夠，正文與 `gaps` 仍會進入 `model_input`。`learnEpisodes()` 對待處理的 Episode 改為：

1. 以最新的 store 清單加共用樣式，建立展示副本：`sources`、來源與草稿的 `gaps`、描述，以及 `result` 內的 `completion` 與 `verifications`。結果、評判與經驗 ref 是宿主值，不變。
2. `prepareEpisodeInput()` 只讀這份副本，再做分組、裁切、計長與輸出。草稿已選入的來源不增不減。
3. 全部成功後，才寫入 `model_input` 並送出請求。

- lesson 階段送出的 `content` 與 `result` 也用同樣方式產生副本，`source_refs` 與 `experience_refs` 不變。
- **不改寫：** 草稿的 `input`、`input_hash` 與已完成 Episode 的 `content`。run 清單在草稿時已套用。

### 3.7 固定錯誤

| 出口 | 清洗失敗時 |
| --- | --- |
| Solver、Recon、Engineer、Static Analyst 的 `context.prepare` | `ControlDenied('control error', 'redaction failed')`，不送出投影 |
| Coordinator、Critic | 只隔離該列，`assembly_failed` |
| 方向修訂史 | 略過該筆 |
| `recon.read` | 不變 |
| `freezeHandoff()` | `handoff snapshot redaction failed`，回 `partial`，不寫意圖檔，不發布 |
| `learningInputs()`，包括描述、長度計算與 `saveDraft()` 的來源清洗 | `learning input redaction failed`，不寫草稿，不快取 |
| `learnEpisodes()` 的展示副本，包括正文、`gaps`、描述與 lesson 輸入 | 同一固定訊息；該階段不送出模型請求，不寫 `model_input`。寫入 `error` 時直接使用固定訊息，不再呼叫清洗器 |

- **解析錯誤：** `JSON.parse()` 的例外可能帶原文片段。`rows.ts` 的解碼改為拋出 `stored record <id> is not valid JSON`，只含編號。它不是清洗失敗，仍走各出口既有的錯誤分類。解碼後不得再次解析（§3.5、§3.6）。
- **序列化：** 只對已清洗的資料進行；例外沒有原文可帶。
- `run-state.ts` 會記錄學習錯誤的文字。上述錯誤都已固定，因此不改該檔。
- 發布、寫檔、參數與准入錯誤維持原分類與訊息，不得改報為清洗失敗。

原文與清洗器的例外訊息都不得出現在審計、進程列、成品、學習紀錄或回覆中。

### 3.8 旗標樣式與登記值

`cleanTracked()`、`redactProgressText()` 與 `sanitizeCriticArtifactText()` 共用 `maskFlags()`。樣式取現有兩份的聯集：

```ts
/** 旗標前綴的唯一清單。flag、ctf 不看左邊界，沿用 store 的較寬規則；其餘前綴須在單字開頭，避免誤遮一般文字。 */
export const FLAG_OPEN = String.raw`(?:flag|ctf|\b(?:picoctf|htb|ductf|uiuctf|csawctf|asis|hitcon|tjctf))\{`;
const FLAG = new RegExp(String.raw`${FLAG_OPEN}[^}\r\n]*\}`, 'gi');
/** 只在每行最後一個右大括號之前比對：結果與直接取代相同，但大量未閉合的開頭不會造成平方時間。 */
export const maskFlags = (text: string) => text.replace(/[^\r\n]+/g, line => {
  const end = line.lastIndexOf('}') + 1;
  return end === 0 ? line : line.slice(0, end).replace(FLAG, '<redacted-flag>') + line.slice(end);
});
```

- **不放寬：** 舊樣式能遮的內容仍全部遮罩。新增的是 store 認得其他前綴，以及進度文字也遮空內容、超過 512 字元與左邊相連的情形。
- 已離線比對 200,000 組隨機字串，結果與直接取代相同；1 MiB 未閉合的開頭約 2.4 ms。現行 store 樣式處理 40,000 字元約 0.4 秒，時間隨長度平方增加。
- 帶前綴的競賽旗標（例如 `picoctf`）現在會整段遮罩，不再留下 `pico`。
- `sanitizeCriticArtifactText()` 的未閉合判斷改用 `FLAG_OPEN`，並移除重複的取代。
- store 直接匯入 `progress/redaction.ts`；該檔只依賴同目錄的型別檔，不會形成循環。
- `repo-boundaries.test.ts` 的 lint 樣式只改註釋，說明前綴清單相同、邊界與長度較窄。

**登記值（M11）。** 目前逐一取代登記值，有兩個問題：清單含 `redact` 時，第二次清洗會改寫 `<redacted>` 標記；兩個登記值重疊時，先取代的一個會留下另一個的殘段。改為共用 `maskSecrets()`：

```ts
/** 登記值的唯一遮罩。一次找出所有命中再合併重疊範圍；完全落在既有標記內的命中不算，所以重複清洗結果相同。 */
export function maskSecrets(text: string, secrets: Iterable<string>): string {
  const values = [...new Set(secrets)].filter(Boolean);
  for (;;) {
    const marks: Array<[number, number, boolean]> = [], hits: Array<[number, number, boolean]> = [];
    for (const m of text.matchAll(/<redacted(?:-flag|-auth)?>/g)) marks.push([m.index, m.index + m[0].length, false]);
    for (const s of values) for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + s.length)) hits.push([i, i + s.length, true]);
    hits.sort((a, b) => a[0] - b[0]);
    let k = 0;
    const live = hits.filter(([a, b]) => { while (marks[k] && marks[k]![1] <= a) k++; const m = marks[k]; return !(m && m[0] <= a && b <= m[1]); });
    if (live.length === 0) return text;
    const parts: string[] = [];
    let at = 0, open: [number, number, boolean] | undefined;
    const close = () => { if (!open) return; parts.push(text.slice(at, open[0]), open[2] ? '<redacted>' : text.slice(open[0], open[1])); at = open[1]; };
    for (const r of [...marks, ...live].sort((a, b) => a[0] - b[0])) {
      if (open && r[0] < open[1]) { open[1] = Math.max(open[1], r[1]); open[2] ||= r[2]; } else { close(); open = [...r]; }
    }
    close();
    text = parts.join('') + text.slice(at);   // 標記與旁邊文字可能再組成命中，重查到沒有變化
  }
}
```

- 登記值互不重疊、也不與標記重疊時，輸出與現行相同。離線比對：100,000 組不重疊樣本與現行逐取代相同；100,000 組重疊或緊鄰標記的樣本重複執行都不變，也沒有殘留登記值。1 MiB 文字配 1,000 項清單，零命中約 21 ms，50,000 次命中約 0.3–0.5 秒。
- 只有這個函式保證重複執行結果相同。整份來源不依賴這項性質，而是共用同一份副本（§3.6）。

**行為變化：** `htb` 等前綴的旗標會在寫入 note 與工具紀錄時就遮罩，與 `flag` 前綴目前的行為一致。

### 3.9 鍵名後綴的成本

`uniqueReconKey()` 每次衝突都從 `#2` 開始試，大量鍵遮罩成同名時是平方成本。改為每個基名記住下一個後綴，輸出名稱與順序不變；已存在的 `#2` 仍須跳過。離線比對 3,000 個混合鍵名，結果與現行相同；10,000 個同名鍵由約 3.5 秒降到約 3 ms。

## 4. 不可破壞的不變量

- 身份、編號、關係、可信 ref、雜湊、預算與狀態由宿主決定；清單內容不能改變列的分類、保護、可見性或容量分組。
- 任何輸出文字都先清洗，正規化有變化就再洗一次，然後才裁切、計算長度與雜湊。
- 由已清洗內容推導出的文字，解碼、轉換或組合後要以完整字串再清洗。
- 送給模型的學習輸入以當時最新的 store 清單產生，不改寫草稿。
- 分組、計數與重複判斷使用清洗前的識別值，輸出使用清洗後的值；遮罩不得讓不同對象合併。學習描述以後綴達成相同效果。
- 清洗或解析失敗時不輸出原文，也不輸出動態錯誤。
- 角色可見範圍不變：Engineer 只見 `candidate`；Coordinator 與 Critic 看不到候選正文；V32 §2.1 的正文與筆數隔離照舊。
- 容量上限不變：角色視圖 12,000（Engineer 4,000）、Coordinator 8,000、Critic 12,000、`host_facts` 1,024 B、學習輸入 1 MiB。
- 不改寫資料庫舊列、已凍結的 handoff 與已完成的 Episode。

**等價的範圍（M5）。** `cleanRecord()` 只在以下條件都成立時保證深度相等與 `digest` 相同：列符合正常儲存格式（原始 metadata 字串符合 §3.6 的條件 1），而且沒有任何清洗、解碼、正規化或 `reasoning_content` 移除發生。孤立代理字元、一般 base64 物件與異常 metadata 不在保證內。

**重播的範圍（M5）。** `call_id` 重播的比對演算法不變：比較已落盤的 JSON 與本次清洗後的 JSON，不重洗舊列。跨版本的判定結果可能不同：

- 舊列落盤時沒有遮罩 `htb` 前綴，升級後以相同內容重播，工作簿寫入會因內容不同而拒絕；handoff 仍視為重播。
- 兩個不同的新值遮罩後相同，仍視為重播。這是現有行為，範圍擴大到新增的前綴。
- 已完成的 handoff 重播不重新匯出或發布。

## 5. 改動清單

| 批次 | 內容 | 檔案 |
| --- | --- | --- |
| 1 | M1 與 N1 | `apps/launcher/src/workbook.ts`；`tests/contract/direction-primitives-and-stagnation.test.ts` |
| 2 | 共用清洗層：§3.1 的介面、§3.2、§3.3、§3.8、§3.9、解析錯誤 | `apps/launcher/src/` 的 `progress/redaction.ts`、`experience/recon-presenter.ts`、`experience/recon-types.ts`、`experience/rows.ts`、`experience/workbook-entries.ts`、`experience-store.ts`；`control/projections.ts` 的 `sanitizeCriticArtifactText()`；`repo-boundaries.test.ts` 註釋；相關測試 |
| 3 | 各投影出口：§3.4–§3.7，刪除三個舊函式 | `apps/launcher/src/` 的 `workbook.ts`、`investigation-context.ts`、`control/projections.ts`、`control/process-recorder.ts`、`control/tools/recon-export.ts`、`control/context/` 的 `investigation.ts`、`shared.ts`、`static-analyst.ts`；`experience/episode-source.ts`、`episode-learning.ts`、`experience-store.ts` 的 `saveDraft()` 與轉出；相關測試 |
| 4 | 文件同步 | §7 |

- **級別：** B 級敏感，實作前後都須獨立審計。本規格由 Opus 5.6 起草，Opus 不得擔任審計者。
- **順序：** 批次 1 已獲准先實作。批次 2–4 暫緩，須先通過對本修訂稿的再次確認，再依序進行；每批獨立驗收。
- **不建立工作包，** 依使用者裁決。派單、審計與驗收結果記在 §10。
- 批次 2 只新增與替換共用層，暫時保留三個舊函式，讓每批都能單獨通過驗收。
- 若需要的檔案超出此表，先停下回報。

**既有測試的影響：**

| 測試 | 處理 |
| --- | --- |
| `scrubRecordMissingPrimitives` 的單元案例 | 改測 `cleanRecord()`，保留原輸入。原本期待 `text: 'S1'` 保持明文，等於鎖定 M2，改為遮罩 |
| `cleanWorkbookNote` 的單元案例 | 拆成兩層：`cleanStoredNote()` 保留不適用槽位的原語與重複項；有界展示負責移除、去重與裁切 |
| V32 B1 案例：敏感鍵下的 base64，先 handoff 再產生 Episode | 斷言不變 |
| 物件型故障注入 | 保留。注入點改為 `ReconPresenter.prototype.cleanRecord`，因為清洗器不再收到整個陣列；固定訊息與零寫入的斷言不變。另加字串型注入 |
| handoff 與原始列比較 | 沒有變化的欄位仍須相同 |
| 調查索引的 `args_ref`、`result_ref` | 期待任意 `ref` 字串的斷言改為 §3.5 的可信判定 |
| `recon-read-pagination-and-export.test.ts` 的 T12 直接讀 `investigationView().recent[].result` | 改讀內部列的 `result_json`，仍要求六筆、編號相同，且 27,000 字元完整相等。另在 `context.prepare` 的完整投影斷言 `recent[].result` 是同一個完整物件，鎖定對外形狀 |
| `familyKey()` 與 `prepareEpisodeInput()` 的直接呼叫 | 沒有命中清單時，分組、步驟清單與省略範圍不改預期 |
| `retrievalSignals()` 的直接呼叫 | 已傳入解碼後的列；沒有命中清單時不改預期 |
| 直接呼叫 `saveDraft()` 的案例 | 未登記的來源照樣清洗，不改預期 |
| 使用不可信短 ref 的 fixture | 沒有命中清單時結果不變 |
| `recon.read` 分頁、匯出與黃金輸出 | 除帶點敏感鍵、`body_base64` 與命中清單的結構欄位外，不改預期 |
| 其他工作簿、修訂史、派發引用與 Critic 案例 | 不含換行與命中時不改預期 |

## 6. 無模型測試

### 6.1 容量（批次 1）

| 案例 | 預期 |
| --- | --- |
| §1.1 前兩個反例，涵蓋 Solver、Recon、Static Analyst、Coordinator、Critic | `short_ids` 為空，與基準相同；新欄位部分放入 |
| `facts` 與 `refuted` 接近上限，兩份輸入都含同一筆 open hypothesis，只差 4 項長原語 | 既有列都不壓短 |
| 實際 `room` 為 0、1、剛好、少 1、足夠 | 移除新欄位後逐位元組等於基準；基準未超限時，輸出也不超限 |
| 基準本身超過上限 | 原樣回傳基準 |
| 保護列與非保護列混合，跨題同 `sequence` | 依 §2.2 的順序減少 |
| 單項短原語 | 不換成較長的筆數，空間不足時直接移除 |
| 呼叫 `coordinatorView(challenges, remainingMin, clean, cap, 'recovery-critic')`；預設的 Coordinator 不建立失效區。同一份輸入含方向修訂史、失效列、可折疊題目與原語，搜尋上限 A：失效區仍顯示，且沒有折疊 | 移除新欄位後等於同上限的基準；失效區與修訂史不變，原語只用剩餘空間 |
| 同一個呼叫與同一份輸入，搜尋上限 B：已有題目折疊。現行流程先降級、移除失效區，再跨題折疊，所以不要求與 A 同時成立 | 移除新欄位後等於同上限的基準；折疊的題目與省略清單不變 |
| 真短缺 | 省略清單與短缺標記不變 |
| Engineer 候選列，以 `candidate_host` 調整長度 | 輸出與基準相同，不含新欄位 |
| 清洗後項目變長、合併或失敗 | 以清洗後長度計算；失敗列兩份視圖都沒有 |
| delta：欄位出現、換成筆數、消失 | 該列進入 `upserted`；套用後等於完整視圖 |

### 6.2 清洗規則（批次 2）

本批只驗共用層的函式契約與寫入結果；跨投影、handoff、草稿與完成 Episode 的斷言屬於批次 3。

| 案例 | 預期 |
| --- | --- |
| 清單依序包含 `open`、`answered`、`questions`、`text`、`missing_primitives`、`tested` | 分類、保護、可見性、欄位名稱與寫入後的狀態不變 |
| 清單包含可信 ref、發布 ref 或雜湊的一部分 | `cleanRecord()`、`cleanNote()`、`cleanEvidenceRef()` 原樣保留；不可信 ref 遮罩 |
| 歷史的非法狀態含標記 | 遮罩，仍歸為非法狀態 |
| `body_base64`：命中、未命中、二進位、非規範、無效 | 符合 §3.3；執行端收到的位元組不變 |
| metadata 根物件為 base64；`nested.password`；敏感鍵下為 base64；`reasoning_content` | 遮罩或移除；已知 metadata 欄位保留 |
| 工具參數的鍵名含旗標或標記，並有兩個鍵遮罩後相同；其中一個鍵的下層另有敏感鍵 | 落盤即遮罩，值不遺失；`redactions` 只含輸出後的鍵名，並能對應到落盤內容 |
| 已存在 `#2`、`__proto__`、深層巢狀、凍結的輸入物件 | 不覆蓋、不改原型、不修改輸入 |
| `maskSecrets()`：清單含 `redact`、`redacted` 或 `d>`；兩個登記值重疊、互相包含或緊鄰標記；登記順序對調 | 不留殘段，標記不被改寫；執行兩次與對調順序的結果都相同 |
| `cleanRecord()` 與 `cleanNote()` 重複執行兩次，清單含一般登記值 | 結果相同 |
| 旗標樣式：兩份舊樣式的命中樣本；左邊相連、空內容、超過 512 字元、跨行、未閉合、一般單字 | 舊命中全部仍命中；跨行、未閉合與一般單字不遮 |
| 正常儲存格式且沒有變化的列 | 深度相等，`digest` 相同 |
| 三個原始 metadata 字串分別為正常格式、只多了空白、含 `JSON.stringify` 會輸出的控制字元跳脫 | 沒有命中時逐字元保留；沒有第二次解析 |
| 三個原始 metadata 字串分別含重複鍵、把一般字母寫成 `\u` 跳脫、非標準數字寫法，或值與鍵名命中清單 | 由清洗副本序列化；原始字串與 `args_meta`、`result_meta`、`args_shape` 解析副本都沒有明文，且兩者內容一致 |
| 舊列含未遮罩的 `htb` 前綴值，以同一 `call_id` 與相同內容重播 | 工作簿拒絕，handoff 視為重播 |
| 兩個不同的新值遮罩後相同，以同一 `call_id` 寫入 | 視為重播 |
| 各 JSON 欄位分別損壞 | 只回固定的解析錯誤，沒有原文片段 |

### 6.3 投影出口（批次 3）

**標記：** 每筆紀錄的文字欄位、前提、不可信 ref、工具參數與結果都放入三種標記：`htb` 前綴的合成旗標、事後 `addRedactions()`、只在 run 清單。

| 案例 | 預期 |
| --- | --- |
| 六種角色的 full 與 delta；Engineer 另以候選正文為正向案例 | 沒有明文或其 base64 |
| 清單包含可信 ref、發布 ref 或雜湊的一部分 | 在工作簿、派發引用、handoff、草稿與完成的 Episode 都原樣保留；不可信 ref 遮罩 |
| 兩個 session 的識別值遮罩後相同；兩個工具名稱遮罩後相同，且 fingerprint 相同 | 摘要仍為兩筆，步數與最後序號各自正確；不同工具不算重複，真正重複的步驟仍會提示 |
| 工具結果是合法的 JSON 字串，內容為一般文字或看似 JSON 的損壞文字，並落在檢索線索的最近四筆 | 投影成功，線索已清洗，不再次解析 |
| 登記 `synth_late`，工具結果或 note 含 `SYNTH_LATE`；另登記含空白的小寫值，兩個詞相鄰進入查詢 | 查詢、審計的 `retrieval` 與知識搜尋參數都沒有完整值；其他詞保留 |
| 資料庫中的原始 JSON 損壞 | 固定的解析錯誤，沒有原文片段 |
| 完整索引與 summary；本 session、其他 session；在與不在 `recent` 的列 | 沒有明文；計數、游標與 fingerprint 不變 |
| 參數或結果的頂層 `ref` 為真發布物件、形狀相似的假物件、一般字串 | 只有真發布物件輸出 ref |
| 索引送出後才登記敏感值 | 版本改變，受影響列進入 delta；再次投影為 `unchanged` |
| `process_storage.callID` 與執行中資源的 `callID` 含標記 | 遮罩 |
| `recent`：工具列與 note 列；full、壓縮、delta、`unchanged` | 前兩種全部遮罩且形狀不變；後兩種不清洗 |
| 換行兩側重組的登記值，分別在短列、修訂史、派發引用、`prediction` 與 `filter` | 不出現完整值，也不留跨界前綴 |
| handoff 意圖檔、分塊；草稿的四類來源；完成的 Episode | 沒有明文；`in_flight_ids` 正確 |
| 學習描述：以百分號編碼的查詢與表單欄位名、`\u` 跳脫的 JSON 欄位名、小寫 method 轉大寫、URL 中間換行、程式名稱與檔案路徑；標記分別在兩份清單 | 已選入與因 1 MiB 上限未選入的來源都沒有明文；草稿的 `source_manifest`、`prepareEpisodeInput()` 的來源、步驟清單、省略範圍與存下的 `model_input` 也沒有 |
| 跨片段：登記 `GET /demo`，method 為 `get`、路徑為 `/demo`；登記工具名稱加參數開頭；清單同時含 `GET` 與 `GET /demo`。分別經草稿、已存描述重洗與 Episode | 三處都沒有完整值，也沒有殘段 |
| 對照：同一個值以百分號編碼放在查詢欄位名與 URL 路徑 | 查詢欄位名解碼後遮罩；路徑維持編碼原樣，鎖定 §9 的已知限制 |
| 清單依序包含 `execution`、`artifact`、`decision`、`handoff` | 完整等於固定值的描述不變，保護分組不變 |
| 登記 `A`、`B`，步驟依序為 `/A`、`/B`、`/A`，另有一個名稱原本就以 `#2` 結尾，並有一個只出現在未選入的來源 | 第一與第三步同名，`/B` 不同名，不占用既有名稱；變化點、分組數與省略範圍等於未遮罩時的結果；再次清洗不改名 |
| 沒有 manifest；manifest 缺 `family` | 描述都經同一規則清洗 |
| 沒有自帶序號的一般來源；`artifact:`、`execution:` 與帶 `role` 的來源 | 前者使用 manifest 位置；後者仍為 `null` |
| 草稿保存後才登記敏感值，分別位於工具參數與結果、note、子會話文字、成品文字、`gaps` 與驗證結果，再執行學習 | `model_input`、Episode 與 lesson 的請求內容都沒有明文；草稿的 `input`、`input_hash` 與來源集合不變 |
| 已完成的 Episode 等待 lesson，之後才登記敏感值 | lesson 請求沒有明文；Episode 的 `content` 不改寫 |
| 展示副本清洗失敗 | 沒有請求，沒有 `model_input`；`error` 為固定訊息 |
| 清單含 `redact` 與重疊登記值，來源的清洗後長度為 1 MiB 減 1、剛好與加 1 | 選取結果正確；落盤內容與選取時的副本逐位元組相同 |
| 直接呼叫 `saveDraft()`；`cleanSource()` 之後才 `addRedactions()` 再儲存 | 兩者都會清洗 |
| 啟動路徑：store 與 run 使用同一份初始清單；經 `recon.note` 寫入；另以 `learningInputs(true)` 登記候選值後再取投影 | 新列落盤即遮罩，舊列在每個出口都遮罩 |
| 已完成的 handoff 重播 | 不重新匯出或發布 |
| 字串型與物件型故障，分別在 note、前提、工具參數、索引、`recent`、檢索線索、成品來源、來源描述、已結案問題 | 符合 §3.7；審計、進程列、學習錯誤與回覆都沒有原文 |
| 發布、寫檔與參數錯誤 | 分類與訊息不變 |
| 完整與壓縮投影因 `recent` 失敗後重試 | 投影提交狀態不變；重試結果與未失敗時相同 |
| 16 個基底已滿，以最舊版本作為可見版本；同版本補送技能；未知版本；區塊消失 | 與現行的 delta 或完整判定相同 |
| V32 的 1 MiB 選取案例 | 斷言不變 |

### 6.4 效能樣本

只記錄耗時與環境，不設門檻：2,000 列一般紀錄；10,000 個遮罩後同名的鍵；1,000 項敏感清單，分別為零命中與大量命中；1,000 層巢狀物件。鍵名案例另以 5,000 與 10,000 筆比較，確認時間不再隨筆數平方增加。清單掃描的時間隨文字長度與清單大小增加；只有樣本顯示它是主要成本時才另行處理。

### 6.5 驗證方式

- 新增的每條規則都要暫時移除，確認對應測試失敗，再還原。
- 一律使用合成值。旗標字串以拼接產生，或使用 lint 已允許的合成前綴。
- 每批執行：
  - `npm run check`
  - `python3 -B -I tests/manual/post-fix-verify.py --self-test`
  - `npm run devloop -- status --json`、`leak-scan`、`index --check`
  - `git diff --check`

## 7. 文件同步

**整合順序：** 規格入庫時就加入「待驗收」的索引列，否則 docs-lint 與索引檢查不會通過；驗收後再改狀態。索引列第二欄只放本規格一個連結，第三欄以「狀態（日期）」開頭。三個日期必須滿足：**規格狀態日期 ≤ 索引列日期 ≤ 索引頁首更新日期**。

| 位置 | 修改 |
| --- | --- |
| [規格索引](../README.md)（主控） | 入庫時新增 V34 待驗收列；驗收後更新 V34、V32 列。V33 列原有的「另開工作包」後面註明：由 V34 處理，使用者裁決不建立工作包 |
| V32 §0 第 1、2 項與 §2.1 的「原始記錄去敏共用函式」「全路徑去敏與隔離」 | 加註由 V34 §3 取代；不重寫當時的敘述 |
| V32 §2.2 | 加註容量順序由 V34 §2 取代，修訂史先於新欄位 |
| V32 §4.2 | M1、M2、N1–N3 的處置改為「V34 已修」並附連結；表格後兩段「仍待後續工作包」的總結各加一句歷史註記，指向 V34 的驗收結果 |
| V32 狀態行（主控） | 改為由 V34 修正。Step 0 與實作前審計仍為 `unknown`，真實模型行為仍未驗證 |
| V33 §3 | 在「後續工作包」處加註：實際由 V34 處理，未建立工作包 |
| [目前剩餘問題](../analysis/2026-12-25-current-remaining-issues.md) 的 A3、A4 | 加註由 V34 處理，不改當時的結論 |

## 8. 使用者裁決

使用者裁決（2026-12-25）：第 1–3 項採預設（修訂史優先、整列清洗、寫入時遮罩 `htb` 等前綴）；第 4 項本輪不建立工作包。

| 問題 | 預設 | 影響 |
| --- | --- | --- |
| 1. 空間不足時，方向修訂史與新欄位誰優先 | 修訂史優先 | 符合「新欄位不改變任何既有內容」。代價是修訂史較多時，新欄位可能較少出現；V32 現況相反 |
| 2. `recent`、handoff 與學習輸入清洗整列或只清洗 note | 整列 | 與 `recon.read` 一致，不留同類缺口；每次多走訪一次工具參數與結果 |
| 3. `htb` 等前綴的旗標是否在寫入時就遮罩 | 是 | 與 `flag` 前綴一致。Solver 之後從紀錄中看不到這類旗標原文，須從成品或輸出取得；這也是 `flag` 前綴的現況 |
| 4. 是否建立工作包 | 本輪不建立；先完成程式與契約修正，之後再以獨立小型工作包試用 V33 替代審計流程 | 不在本批新增工作包紀錄與帳本；預期下一步另開工作包試用 |

## 9. 風險與未驗證邊界

- **發布物件的 metadata 不等於內容：** 超過 16 KiB 的工具紀錄會外存為成品，資料庫列只留發布物件。清洗該列只處理 metadata，不會重洗成品內容；內容只在寫入時用當時的清單清洗過。驗收時兩者分開記錄。
- **新欄位變少：** 空間緊張時會更早省略新欄位，而且不標示省略。真實 run 中多常發生為 `unknown`。
- **已送出的內容收不回：** 模型已看過的舊 context 不會改寫。`recent` 不計入版本，只有它受影響時不會觸發重新投影；工作簿、索引與狀態區塊會送出更新。
- **已凍結的 handoff：** 修正前產生的分塊不改寫。它們再次作為學習來源時，會以純文字套用兩份清單，但已失去的物件結構無法恢復，依鍵名遮罩的規則不再適用。
- **索引少了部分 ref：** 內嵌的發布結果不再從調查索引帶出 `result_ref`。模型是否依賴它為 `unknown`。
- **編碼限制：** hex、壓縮、巢狀 base64，以及切成多段的值都無法辨識。URL 路徑保留百分號編碼、不解碼，因此編碼後的值與原始參數欄一樣無法辨識。
- **已完成的 Episode：** 其中的 `content`、描述與已存的 `model_input` 不改寫。待處理的舊草稿在學習時以展示副本清洗。
- **落盤前就已遮罩的列：** 兩個不同路徑若在寫入資料庫時已遮成同名，原始差異已經遺失，學習描述無法再區分。M9 的規則只處理之後才登記的值。
- **跨清單重疊：** 重疊範圍只在同一份清單內合併。store 與 run 兩份清單的值互相重疊時，仍可能留下殘段；目前的啟動路徑兩者使用同一份初始清單（§1.2），不會發生。
- **依樣式遮罩的限制：** 不在前綴清單、也沒有登記的敏感值仍無法辨識。
- **跨版本重播：** 見 §4。同一個 run 不會跨版本繼續執行，因此預期不影響正常使用，但沒有實測。
- **其他清洗呼叫：** 離線與網路知識候選、進程暫停的審計紀錄仍走原路徑，本輪不改。
- **效能：** 整列清洗的實際耗時沒有量測，由 §6.4 補上。
- 沒有執行真實 run、網路查詢或全套測試；§1.1、§3.8 與 §3.9 的數值來自離線腳本。解題率是否改善為 `unknown`。

## 10. 執行與驗收紀錄

各批完成後填寫，沒有證據的項目寫 `unknown`：

| 項目 | 批次 1 | 批次 2 | 批次 3 | 批次 4 |
| --- | --- | --- | --- | --- |
| 基線提交與測試數量 | `17f49a96`；93 檔／3,989 項 | | | |
| §1.1 反例修正前、修正後的結果 | Solver 2→0、Recon 1→0、Static Analyst 1→0、Coordinator 13→0、Critic 14→0 被壓短列 | | | 不適用 |
| 變異測試結果 | 8 種刻意改壞全部被抓到；另 4 種測試改善變異（排序/外層 omitted_ids/delta remaining_min/delta coverage）亦被抓到 | | | 不適用 |
| 效能樣本 | 不適用 | | | 不適用 |
| 文件檢查：docs-lint、索引與三個日期的順序 | docs-lint 通過；索引列與 V32 狀態已同步 | | | |
| 實作前審計：審計者、日期、結論 | Codex GPT 6.3 Astra，2026-12-25，批次 1 准予實作 | 待再次確認 | 待再次確認 | 待再次確認 |
| 實作後審計：審計者、意見編號、處置 | Codex GPT 6.3 Astra，0 Blocker／0 Major／4 Note，全部測試改善已補，可接受 | | | |
| 未驗證範圍 | 真實 run、效能與模型收益 unknown | | | |

沒有工作包是使用者的裁決，不視為缺漏。

## 11. 審計處置

Codex GPT 6.3 Astra 於 2026-12-25 審計初稿：2 Blocker、5 Major、5 Note。批次 1 可先實作。

| 編號 | 意見 | 處置 |
| --- | --- | --- |
| B1 | 完整索引仍輸出未清洗的紀錄 | 採納：§3.5 重用索引呈現規則，並讓呈現內容計入版本；一併處理兩處 `callID` |
| B2 | 結構欄位與可信 ref 不受保證 | 採納：§3.2 訂出白名單，套用到投影、handoff、學習輸入與寫入；`saveDraft()` 不再重洗結構 |
| M1 | `recent` 與 `cleanRecord()` 形狀不符 | 採納：保留六筆原始列，確定需要後才清洗與映射（§3.5） |
| M2 | 固定錯誤沒有涵蓋前後步驟 | 採納：解析、檢索線索、來源清洗與長度計算納入邊界，其他錯誤維持分類（§3.7） |
| M3 | 編碼與敏感鍵承諾過廣 | 採納：§3.3 列出支援形狀、無效編碼處置、鍵名規則與限制 |
| M4 | 正規化可能重組敏感值 | 採納：§3.4 統一順序；修訂史維持失敗略過 |
| M5 | 等價與重播範圍不明 | 採納：§4 限定範圍，並揭露跨版本差異 |
| N1 | 容量測試的預算需校正 | 採納：§2.4 在最終上限重新量測；補 Engineer 與基準超限 |
| N2 | 第 17 個版本的基底選擇會改變 | 採納：以副本模擬後一次提交（§3.5） |
| N3 | 鍵名衝突與清單排序的成本 | 採納：後綴計數器（§3.9）與效能樣本（§6.4）；清單排序先量測再決定 |
| N4 | 測試誤鎖與缺項 | 採納：§2.4、§5、§6 |
| N5 | 文件順序、歷史註記與紀錄 | 採納：§7、§10 |
| 最小方案 | 三個責任邊界，不增第四套清洗器 | 採納：§3.1；§2 的單次定案與兩步附加保留 |

**第二輪差異確認（2026-12-25）：** 批次 1 可進入實作，批次 2–4 暫緩。初稿意見中，B1、M1、M4、M5、N1–N3 已解決；B2、M2、M3、N4、N5 仍有缺口，由下列新增意見與批次歸屬一併補上。處置待再次確認。

| 編號 | 意見 | 處置 |
| --- | --- | --- |
| B3 | 學習來源的衍生描述可能重組敏感值 | 採納：推導後再清洗，兩個出口共用；§5 納入兩個檔案。跨片段重組由第三輪補上 |
| M6 | 檢索線索重複解析已解碼的結果 | 採納：只接受已解碼的列；原始 JSON 損壞由解碼層以固定訊息處理（§3.5、§3.7） |
| M7 | 識別值遮罩碰撞會合併 session 或誤報重複 | 採納：以原始值判斷後才輸出展示值（§3.5）；學習描述以後綴區分（§3.6） |
| M8 | 原始 metadata 字串可能藏有解析後看不到的值 | 採納：只保留可證明正常的字串（§3.6）；`redactions` 路徑使用輸出後的鍵名（§3.3） |
| N6 | T12 直接讀 `recent[].result` | 採納：分開鎖定內部列與對外形狀（§5） |
| N7 | 失效區與折疊難以在同一上限同時出現 | 採納：同一輸入分兩個上限驗證（§6.1） |
| N8 | 第四批紀錄與日期順序 | 採納：§7、§10 |
| 批次歸屬 | 跨投影的 ref 斷言放在批次 2 | 採納：移到批次 3，批次 2 只驗共用層（§6.2、§6.3） |

**第三輪確認（2026-12-25）：** 批次 1 可進入實作，批次 2–4 暫緩。M6–M8 與 N6–N8 已解決；B3 仍阻塞，另有下列新增意見。處置待再次確認。

| 編號 | 意見 | 處置 |
| --- | --- | --- |
| B3 | 片段各自清洗後，組合時仍可能重組 | 採納：清洗完整 `family`；固定值的例外只適用於完整字串，method 不設例外，比意見要求更嚴（§3.6） |
| B4 | 草稿後登記的值仍從正文進入 Episode | 採納：學習前以最新清單建立展示副本；同一缺口也存在於驗證結果與 lesson 輸入，一併處理（§3.6、§3.7） |
| M9 | 後綴無法區分已遮罩的 `family`，或誤拆重複步驟 | 採納：以原始來源判斷是否相同，再配展示名稱（§3.6）；落盤前已遮罩的列為已知限制（§9） |
| M10 | 檢索線索轉小寫後可能重組 | 採納：轉換後再清洗，並檢查完整查詢（§3.5） |
| M11 | 重複清洗結果不同，選取與落盤長度可能不一致 | 採納：選取與落盤共用同一副本（§3.6）；登記值遮罩保護標記並合併重疊（§3.8） |
| N9 | 失效區案例需指定 Critic | 採納：§6.1 寫明呼叫方式 |
| N10 | metadata 比較不應再次解析；`\u` 範圍過寬 | 採納：與已解碼副本比較，只限定結果不同的跳脫（§3.6） |
| 延伸設計 | 序號補值與路徑編碼的範圍 | 採納：只改原本以位置補值的來源（§3.6）；補路徑與查詢的對照案例（§6.3） |
