# V32：工作簿缺原語欄位、宿主方向計數與方向停滯機械訊號

**狀態（2026-12-25）：已實作；實作後審計 0 Blocker、3 Major；覆核 B1（異常歷史物件敏感鍵經 handoff 進入學習來源）已修正並通過差異審計；M1 已由 V34 批次 1 修正，M2 待後續工作包；Step 0 與實作前審計 `unknown`；真實模型行為未驗證。**

## 0. 範圍、依據與 Non-Goals

- **依據：** [V23 流程設計診斷 §7.1](../analysis/2026-12-24-v23-process-design-diagnosis.md#71-宿主機械層)、[V25 方向修訂史與進度節奏](2026-12-24-design-v25-direction-revisions-and-progress-cadence.md)、[V26 方向節奏與 live 方向計數](2026-12-24-design-v26-direction-cadence-and-live-direction-counts.md)、[V27 解除過度規格鎖與行為修正](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.1 及 [規格限制與遺留問題審計](../analysis/2026-12-24-spec-lock-and-deferred-audit.md) U7。
- **本輪做：**
  1. 在 `recon.note` 工作簿 `hypotheses` 與 `questions` 條目新增選填有界欄位 `missing_primitives`（1–4 項、每項至多 80 字元、模型自述），以單一共享有界清洗函式覆蓋所有工作簿投影與同 session `recent`，在 `recon.read` 規劃與匯出前注入 run-level 去敏清單，並以共用原始記錄去敏函式在 `freezeHandoff` 凍結前與 `learningInputs` 1 MiB 選取／草稿落盤前，對歷史 `decision` 列的 `note_json.missing_primitives` 套用最新 `store`＋run 雙清單去敏。
  2. 在工作簿角色視圖（Solver／Recon／Static Analyst）與 Coordinator／Recovery Critic 視圖呈現 `missing_primitives`（完整列）與 `missing_primitives_count`（短列），並保存獨立的無新欄位基準（共用同一次清洗與失敗決策）：極限壓力下先依固定順序移除短列 `missing_primitives_count`，若移完仍超限則直接回到該獨立基準再按原規則處理修訂史，不在全壓短副本上折疊或丟列，不提高任何上限。
  3. 在 Coordinator／Recovery Critic `host_facts.challenges[].direction` 新增選填 `open_hypotheses_with_missing_primitives` 與 `open_questions_with_missing_primitives`（為 0 省略，守住 1,024 UTF-8 位元組上限與 V18 基準）。
  4. 在 `progress.md`、`progressDigest` 與 `progress.read` 的 `stagnation[]` 新增事件層呼叫級 `callsSinceLastHypothesis` 與 `hypothesisWritten`（跨 execution、整題維度；唯讀、無停損或 closure 副作用）。
  5. 依 V27 §3.1 協調演進規則，於 `workbook.entry` 審計與 `audit-projection.ts` 僅放行適用槽位的受界整數 `missing_primitives_count`（1..4，不記正文），並於 Python self-test 註冊舊列、合法計數、非法值與敏感字串不外流對照驗證。
- **本輪範圍外（非永久禁令）：**
  - 自動停損／closure／主動喚醒閘門、角色提示詞與 `product/` 改寫、`config/` 與 opt-in 預設變更、新角色或 provider、以及 U7 剩餘項（有效實驗事件層口徑、判別力投影、互斥方向比較、停損門檻校準）。
  - 任何 lint 或容量基線上調。

## 1. 根源與分工

| 訊號與位置 | 負責範圍與口徑 |
| --- | --- |
| `host_facts.challenges[].direction`（V26＋V32） | 每題現行工作簿狀態：open hypotheses、open questions、缺 test／prediction 數，以及含有效 `missing_primitives` 的 open hypotheses／questions 數（為 0 省略）。 |
| `state.cadence` 與 `decisionFacts`（V26） | 單一 `domain-solver` execution 內的實驗節奏：`state.cadence` 暴露 `experiments_since_hypothesis`／`hypothesis_written`，交回 `decisionFacts` 暴露 `experimentsSinceHypothesis`／`hypothesisWritten`，由執行期 `noteSettledExperiment` 掌握 `http.batch` 子項 `started`、角色與遲到確認去重。 |
| `stagnation[]` 與 `progress.md`（V25＋V32） | 跨 execution、整題維度的事件層呼叫級間隔（`jobsSinceLastHttpCall`、`callsSinceLastHypothesis`、`hypothesisWritten`），可直接重播歷史事件流，不含停損判定。 |

## 2. 設計規格

### 2.1 `missing_primitives` 寫入、清洗與重播契約

- **常數與槽位：** `WORKBOOK_MISSING_PRIMITIVES_MAX = 4`、`WORKBOOK_MISSING_PRIMITIVE_CHARS = 80`；僅接受於 `slot === 'hypotheses'`（任一狀態，新寫仍必填 `status`；歷史列缺省 `status` 視為 `open` 僅適用歷史摺疊與計數）與 `slot === 'questions'`（任一狀態，新寫可缺省 `status` 預設為 `'open'`，含 Coordinator 寫入）。無 `slot` 或 `facts`／`refuted`／`candidate` 一律以固定訊息拒絕。
- **分層驗證：**
  - OpenCode 插件 schema 宣告 `missing_primitives: opt(list(strLen(1, 80), { min: 1, max: 4 }))`（缺省與 40 個雙單位字元通過；顯式 `undefined` 與 41 個雙單位字元拒絕；純空白進宿主）。
  - Store Zod 外層驗陣列上限 4、字串上限 4,000（`describeNoteIssues` 僅對大小錯誤回報上限，型別錯誤只回報欄位路徑與預期／收到型別，未知頂層鍵由 `.strict()` 觸發 `accepted fields:`，均不回顯內容）；`NOTE_FIELDS` 將 `'missing_primitives'` 置於 `'supersedes'` 與 `'premises'` 之間。
  - `checkWorkbookEntry()` 以 `if (a.missing_primitives !== undefined)` 包裹，於 `filter` 檢查後、狀態與必填 `scope` 前執行：先檢非陣列、空陣列與原始長度 ≤ 4（去重前），再逐項檢字串型別與 trim 前 UTF-16 `.length <= 80`，將 `[\r\n\u2028\u2029]+` 折為單空白並 trim，拒空白項，保序精確去重；非否定與否定兩條 return 均帶正規值。
- **落盤與同 `call_id` 重播：** `store.note()` 缺省省略該鍵，落盤前經 `store.clean()` 清洗；同 `call_id` 比對已落盤舊清洗後 JSON 與本次清洗後 `payloadJson`（不重洗舊列；寫入當下不同密鑰映到同一遮罩亦視為重播，不同則衝突）。工具層重播移除 `replayed` 標記並提前回傳，不重複審計與重置 streak。
- **工作簿投影用單一共有界處理函式（`parseStoredWorkbookMissingPrimitives(n, clean?)`）：**
  1. 僅處理 `hypotheses`／`questions` 槽位之陣列，否則回 `undefined`。
  2. 跳過非字串；對**未裁切的儲存原值**先套用 `clean`（不捕獲例外，失敗 fail-closed），避免跨 80 字元邊界之後註冊敏感值殘留前綴。
  3. 以 `wellFormedString` 將孤立 UTF-16 代理碼正規化為 `U+FFFD`，將換行折為單空白並 trim，按 Unicode code point 裁切至 80 再 trim，跳空，保序精確去重並取前 4 項；全空回 `undefined`。
- **原始記錄去敏共用函式（`projections.ts` `scrubRecordMissingPrimitives(row, clean, failureMessage)`）：**
  - 供 `freezeHandoff` 與 `learningInputs` 共用：僅複製受影響 `decision` 列的 `note_json.missing_primitives` 並遞迴套用最新 `store.clean` 與 run `redactions`，保留其他欄位、`ref` 與原始列表語義（不做工作簿槽位過濾、去重或 80 字裁切）；清洗失敗一律拋出固定錯誤 `failureMessage`（fail-closed，不回退原文，不漏出動態例外訊息）。
  - 異常歷史形狀：僅對 `missing_primitives` 內 `encoding === 'base64'` 的物件，先依 `recon-presenter.ts:46-52` 規則將字串型 `data`／`content` 以 base64 解為 UTF-8、`encoding` 改為 `'utf8'`，再遞迴套用雙清單清洗，避免後續 store 解碼階段繞過 run 清單。
- **全路徑去敏與隔離：**
  - Coordinator／Recovery Critic 於既有逐列 `try/catch` 內直接從 `raw` 讀取並清洗，例外歸入 `failed_ids`（`assembly_failed`）。
  - Domain Solver／Recon／Static Analyst（經 `cleanWorkbookNote`）的工作簿投影於 `version` 雜湊、delta 基底與序列化前呼叫同一共享函式；同 session `recent[].note` 則於 full／compacting payload 序列化前處理。投影與匯出邊界將清洗器動態例外轉為固定錯誤 `ControlDenied('control error', 'redaction failed')` 中止投影（僅 `context.prepare` 標記 `projectionFailures`，落盤審計為 `reason: 'denied: control error'` 與 `detail.error: 'redaction failed'`，`process-recorder` 排除 `context.prepare` 不新增進程錯誤列，動態訊息不外流）。
  - `recon.read` 透過 `PlanReconReadOptions.extraClean` 在規劃分頁、Phase 4 預覽與計算匯出長度前合併 `store.clean` 與 run `redactions`，並於 `executeReconRead` 邊界同時保護故障 `callID` 清洗與 `planReconRead`（清洗失敗轉固定 `ControlDenied('control error', 'redaction failed')` 中止，不標記 `projectionFailures`、不新增進程錯誤列），維持既有遞迴清洗與受信 ref 規則（原始記錄呈現不做工作簿槽位過濾、去重或 80 字裁切；直接呼叫 `store.planReconRead` 未傳 `extraClean` 時僅用 `store` 清單）。
  - `freezeHandoff` 凍結前透過 `scrubRecordMissingPrimitives` 對歷史 `decision` 列之 `note_json.missing_primitives` 去敏，由同一份安全副本產生 `digest`、本機發布意圖檔與分塊；保留原始記錄語義、其他欄位、已凍結成品與同 `call_id` 重播不重發；清洗失敗轉固定錯誤 `'handoff snapshot redaction failed'` 走既有 `partial`（`snapshot.parts: []`），不寫意圖檔亦不發布原文。
  - `learningInputs` 在候選值 `store.addRedactions()` 之後、組裝 `sources` 與 1 MiB 選取之前，透過 `scrubRecordMissingPrimitives` 對歷史 `decision` 列之 `note_json.missing_primitives` 套用最新 `store.clean` 與 run `redactions` 去敏（含異常 base64 物件先解碼再清）；只複製受影響欄位、保留其他欄位、`ref`、原始列表語義與既有選取規則，讓安全副本先於 1 MiB 選取、`saveDraft()` 與 `input_hash` 計算；清洗失敗拋固定錯誤 `'learning input redaction failed'` 中止該次草稿，不回退原文，不讓動態訊息或原文進入草稿、學習輸入、已完成 Episode 或審計。
  - 禁止正文與計數：`candidate`、`engineer`／`verifier`／`reference` 視圖、`facts`、`refuted`、`direction_revisions`、`closed_questions`、`invalidated_refutations`、`buildDispatchReferences`、知識候選、`retrievalSignals` 與 `progress.md`。
  - 禁止正文、允許白名單受界計數：Coordinator／Critic 適用槽位短列（Coordinator 短列禁止正文與自由文字，容量允許時須帶 `missing_primitives_count`，極限壓力下可省略）、`host_facts`、`workbook.entry` 審計、`audit-projection.ts`、`progress.jsonl`、`progressDigest.recent[].facts` 與 `progress.read`。
- **工具描述預算：** 更新 `descriptions['recon.note']` 納入 `missing_primitives (1-4, <=80): hypotheses/questions.` 並保留 `Refuted entries/hypotheses` 與既有關鍵子句／結尾；維持 `domainSolverAllowed() <= 6,800 B` 與全部 29 工具 `<= 11,264 B`，不新增單工具精確位元組鎖。

### 2.2 視圖容量保護與獨立無新欄位基準

- 完整列顯示 `missing_primitives: string[]`；短列（`shortRow`、`coordinatorShort`、`criticShort`）移除正文，改顯示 `missing_primitives_count: number`（守住 Coordinator 短列禁止正文／自由文字且容量允許時須有計數，以及 Critic 短列僅保留既有文字前綴與計數）。
- 當任一活躍列含 `missing_primitives` 時，基準與加欄位版共用同一次清洗及失敗決策（失敗列絕不在回退時重現），並先保存獨立的無新欄位基準（含原本的完整／短列分配、已折疊題、Critic `invalidated_refutations` 與省略清單；既有壓縮與丟列排序維持僅依 `sequence` 的穩定排序）：
  1. Recovery Critic `invalidated_refutations` 的降級不超過無新欄位基準。
  2. 既有壓短列階段完成後、進入任何跨題折疊或丟列**之前**，若仍超限，依固定順序（非保護 `hypotheses`/`questions` → 保護列 `hypotheses`/`questions`；群組內依 `sequence` 升序、`id` 升序，新增 `id` 決勝僅限本階段）逐筆移除短列 `missing_primitives_count`，達上限內即停。
  3. 若移完所有短列計數後仍超限（涵蓋短文字壓短反膨脹與既有真短缺），直接回到獨立無新欄位基準，再按原規則以剩餘空間處理方向修訂史，不在已全壓短副本上繼續折疊或丟列。
- **容量保證範圍：** 在共用同一次清洗與失敗決策後的同一組成功組裝列中（不含拋錯的正常案例即等同移除新鍵後的舊視圖），新增欄位絕不增加 `omitted_ids`、`collapsed`、`capacity_shortfall`、`protected_omitted_ids` 或額外劣化失效區。實作與測試均按上述已選演算法驗收。
- 視圖雜湊按展示結果計算：同計數短列僅改底層文字時不強制多餘 delta upsert；短列因壓力省略計數或回退基準時自動進入 delta `upserted`。

### 2.3 `host_facts` 方向計數擴充

- `ChallengeDirectionCounts` 新增選填 `open_hypotheses_with_missing_primitives?: number` 與 `open_questions_with_missing_primitives?: number`，由完整 `activeEntries` 於視圖裁切前計算；為 0 時完全省略，非 0 時展開。
- 沿用先凍結 V18 基準、再由 `withDirectionCounts` 按 1,024 UTF-8 B 實測尾端略去並累計 `omitted.direction`（連計數亦放不下則退回基準）的規則；無 store 或工作簿停用時省略且不計 `omitted.direction`。
- Coordinator／Critic 僅在實際投影後的 `host_facts` 變更時推送 delta（`full` 投影仍攜帶整塊），審計摘要只記題數、位元組與 `omitted`。

### 2.4 方向停滯機械訊號（`StagnationSignal` 與 `progress.md`）

- `StagnationSignal` 新增 `callsSinceLastHypothesis: number` 與 `hypothesisWritten: boolean`，使用獨立 Map 追蹤同題事件，不改變既有列順序與出現條件（仍須有結果指紋或探索 closure）。
- 計數口徑重用 V25 兩組布林條件：同題已接受的 `tool.settled` 且為 `http.request`／`http.batch`（`completed`／`timeout`）或 `job.run`（`exited`／`timed_out`，即使無 HTTP 歷史仍累加）；排除連線失敗、取消、`cleanup_unknown` 與其他工具。
- 重置口徑：僅同題非 `recovery-critic` 且已接受的 `workbook.entry` 且 `slot === 'hypotheses'`（任一狀態或 `supersedes`）重置為 `{ calls: 0, hypothesisWritten: true }`；`refuted`（即使 supersede 假設）、`facts`、`questions`、`candidate`、`artifact.published`、`progress.note`、`solver.closure` 均不重置。既有 `toolsSinceWorkbookChange` 規則不變。
- `progress.md` 停滯段兩個分支（有無結果指紋）於 `httpNote` 後附加文案，僅在 `hypothesisWritten === false && callsSinceLastHypothesis === 0` 時省略；`progress.read` 透傳不受 `limit` 截斷。
- 已知限制與 V25 相同：事件層呼叫級統計不區分 `http.batch` 子項失敗與 `cleanup_unknown` 後遲到終態，不代表有效實驗或死循環，無任何停損副作用。

### 2.5 審計白名單與 Python 驗證器相容

- `workbook.entry` 審計於有值時僅記 `missing_primitives_count`（正規化後、去敏前筆數 1..4，不記正文）。
- `audit-projection.ts` 於 `workbook.entry` 先驗證 `slot` 為 `hypotheses`／`questions`，再以 `copyNumbers` 放行 1..4 安全整數，拒絕布林、字串、浮點、越界數與非適用槽位，並丟棄 `missing_primitives` 原語正文鍵（既有經清洗的 `text` 欄位維持原樣保留）。
- `tests/manual/post-fix-verify.py` 對 `workbook.entry` 採按需讀既有鍵、無整體鍵集合，本包無消費此計數需求故不新增整體鍵白名單（若未來消費須同步驗證槽位與非布林真整數 1..4）；於 `tests/manual/_post_fix_verify_selftest.py` 註冊自檢函式，以相同目錄名、相同槽位與基礎事件對照舊列、合法計數、非法值與敏感標記，並以 `render_markdown({"runs": [r]})` 與 `replayMetrics` 比對，證明既有報表一致且正文不外流。

## 3. 無模型驗收標準

- 通過 `npm run check`（`typecheck`、`build` 與全套無模型確定性測試，含 `docs-lint` 與 `repo-boundaries`）及 `python3 -B -I tests/manual/post-fix-verify.py --self-test`。
- 契約測試覆蓋：分層寫入驗證（含 Effect 同形、Zod 大小／型別／`accepted fields` 未知頂層鍵與 `opencode-v2-plugin.test.ts`）、UTF-16／code point 與孤立代理、同 `call_id` 重播（對照已落盤舊 JSON）與同一列兩項之審計／短列計數差、全路徑雙重去敏與合法短值膨脹／歷史注入跨 80 字邊界／異常歷史 base64 物件先解碼再雙清單去敏（兩種形狀與解碼後例外）／固定錯誤觀測點（`reason`／`detail.error`／`projectionFailures`／無新增進程列／故障 `callID`）／`recon.read` run-only／`freezeHandoff` 與 `learningInputs` Episode 草稿（雙標記覆蓋 `saveDraft`、`prepareEpisodeInput`、合成 `completed` Episode `store.read()` 逐頁解碼合併內容、1 MiB 臨界值與清洗例外中止）、長文 96／62／53 與短文 Critic 113／Solver 87 及跨題同 `sequence` 容量基準／跨題折疊／Critic 失效區保護／共用失敗決策基準／真短缺／壓力 delta、`host_facts` 四種增量與固定其他可見欄位之略去題負例、方向停滯訊號與無停損副作用對照，以及 TS／Python 審計相容與正文不外流。

## 4. 審計處置

本節由 [V33](2026-12-25-design-v33-development-workflow-governance.md) §3 補上，只記錄已查到的事實，不改變 V32 的程式。

### 4.1 流程與證據

- V32 在工作包流程之外完成，沒有工作包紀錄，也不補建：事後填寫的派單時間與摘要不會是真的。寫入範圍含 `apps/launcher/src/control/` 與 `apps/opencode-plugin/`，屬 B 級敏感，實作前後都須審計。
- **Step 0 根源審查與實作前審計：`unknown`。** 本規格與索引中沒有找到紀錄。找到派單證據時再補連結，不事後推定。
- **實作者：** 提交 `a38129ac` 的 Git 作者是倉庫維護者，只有 `Co-Authored-By` trailer 標示 Claude Opus 5.6。據此把 Opus 視為實作者而排除；trailer 不能證明各段程式由誰寫成。
- **無模型驗收：** 實作時為 90 檔／3,502 項、typecheck、build 與 post-fix-verify self-test。

### 4.2 實作後審計

- **審計者：** Gemini 4 Neon，代替首選的 Codex GPT 6.3 Astra，**未經首選審計**。對象為提交 `a38129ac`。
- **授權與獨立性：** 使用者於 2026-12-25 授權 Gemini 4 Neon 暫時擔任替代審計者。倉庫沒有本規格的起草紀錄，也查無 Gemini 參與 V32 的紀錄；倉庫內容無法證明全部起草對話，這是目前可取得的證據層級。
- **結果：** 0 Blocker、3 Major、4 Note。

| 編號 | 內容 | 處置 |
| --- | --- | --- |
| M1 | 工作簿容量順序倒置：為了放入新欄位，先壓短既有的 `facts` 與 `refuted` | 已由 V34 批次 1 修正（先定案基準、只用剩餘空間、先降級／移除新欄位；Codex 實作後審計可接受） |
| M2 | 去敏不對稱：部分欄位沒有重新清洗，旗標樣式的來源也不一致；事後登記或只在 run 清單中的機密可能以明文輸出 | 未修，另開工作包，與 M1 分開列反例 |
| M3 | 沒有 Step 0 與實作前審計的存檔，狀態也未揭露 | 已於本節與狀態行揭露；缺少的紀錄無法補回 |
| N1 | 測試鎖定精確字元數 | 併入後續工作包評估 |
| N2 | `recent` 清單的清洗時機 | 併入後續工作包，與 M2 一起核對 |
| N3 | `scrubRecordMissingPrimitives` 的鍵可能衝突 | 併入後續工作包，先寫反例 |
| N4 | U7 與 V23 診斷沒有註記 V32 | 已補註記 |

沒有 blocker；M1 已由 V34 批次 1 修正並通過 Codex 實作後審計（可接受）；M2 修正前本規格仍未完全審計通過。M1 表示 §2.2 的容量保證不足：它只保證不多丟列、不多折疊，沒有保證既有列不被多壓短。M2 後續工作包屬 B 級敏感，修正後仍建議做延遲覆核。
- **後續覆核（Codex GPT 6.3 Astra）：** 另發現 B1（異常歷史物件敏感鍵的結構化清洗語義在 handoff 遺失，解碼後明文可能經成品進入學習來源）；已修正並通過差異審計，無新增阻塞項。修正後主控重跑 `npm run check`（93 檔／3,978 項全過）與 Python `post-fix-verify.py --self-test` 通過。M1 已由 V34 批次 1 修正（93 檔／3,989 項通過、Codex 實作後審計可接受）；M2 仍待後續工作包，因此本規格尚未視為完全審計通過。
