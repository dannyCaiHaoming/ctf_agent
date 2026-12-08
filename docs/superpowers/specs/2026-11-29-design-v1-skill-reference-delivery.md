# design v1 詳細 design：Skill 參考檔隨載入送達

**狀態（2026-12-01）：已升級為「派單指名即送達」（dispatch 觸發不再等待 `skill` 載入）並通過無模型驗收（`test:deterministic` 1007 項、typecheck、build）；`method_index` 每檔一行使用時機同步落地。** r10 證實載入本身為裁量門（派單點名＋index 可見仍 0 次載入），已把觸發移出裁量；r12 再證知識可經 reference 角色中繼（載入在 reference session、消費在 solver session、蒸餾有損）——本輪新增**同題載入共享（peer 觸發）**與 `method_index` 註記動作化，行為收益待下一輪真實 run 驗證。本文是 [Web 解題知識資產與觸發設計](2026-11-28-design-v1-web-knowledge-assets-and-triggering.md) 的子文件，承接其 §6 第一條未決項。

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

1. **記錄（既有設施）**：`control-service` 的 `sessionSkillLoads` 已按 session 記錄 `recon`／`domain-solver`／`reference` 的成功 `skill` 載入（插件 `processEvent` 觀察原生工具事件）；`recordDispatchText` 已按 session 收集派單文字（建立時的 `description`／`prompt` 與每次 `task_id` resume 帶入的新文字，各截 16,000 字元、每 session 64 筆，不跨 session 共享）。
2. **送達（雙觸發＋同題載入共享）**：該 session 的**下一次 context 投影**（full 或 delta）附加一個 `skill_references` 區塊：參考檔 `references/*.md` 正文，按檔案逐一追蹤送達狀態（非整 Skill 一次性）。共用 24 KB 上限、一次性追蹤、compaction 重置與 supplement 通道：
   - **load 觸發（原機制）**：session 成功載入的 Skill——`matchDispatchReferenceNames` 對該 session 派單文字做嚴格閉集比對（`<base>` 或 `<base>.md`，鄰接字元不可為 `[A-Za-z0-9_-]`；不計分、不辨同義詞、不存取磁碟；命中依文字中首次出現順序去重）。命中的檔案整檔送達，同一 Skill 其餘檔案只列入 `remaining`（改走 `read` 路徑）；無命中時首次送達退回「按字母序整檔納入」前綴；之後新派單命中尚未送達的檔案（含先前落在 `remaining` 的）只**補送該檔一次**（`supplement:true`，不重送已送過的）。
   - **dispatch 觸發（r10 後新增，移出裁量門）**：安裝庫中該 session **未曾載入**的 Skill——僅派單閉集命中的檔案整檔送達（`trigger: dispatch`），其餘只列入 `remaining`，**永不退回字母序前綴**；resume 新命中同樣補送一次。比對函數與規則完全沿用 load 觸發——語義選擇由 Coordinator 的點名完成，宿主只做機械字串比對，不做語義路由。派單文字在 session 綁定前即已記錄，故**首次投影即可送達**（r10 的「第一個動作是讀 bundle、載入窗口從未打開」形態由此關閉）。
   - **peer 觸發（r12 後新增，同題載入共享）**：**同題（`challengeId` 相同）其他工作角色（`recon`／`domain-solver`／`reference`）session 的成功 `skill` 載入，對本 session 具有與自身載入相同的送達效力**——`trigger: peer`，規則與 load 觸發完全相同（本 session 派單指名→targeted；無指名→字母序前綴；後續指名補送一次）。依據：r12 的 coordinator 改派 reference 角色中繼知識，載入發生在 reference session、消費在 solver session，中間只有模型蒸餾這條有損通道（例四教學停在 reference 角色的蒸餾、未達 solver）；共享後無論 coordinator 選點名或選中繼，正文都直達工作角色，蒸餾不再是唯一載體。**僅送達共享**：`sessionSkillLoads`／`prior_skills` 記錄口徑不變（peer 載入不記入本 session 的載入歷史）；同 session 自身載入優先標 `load`。
   - **固定前言**：含 dispatch 或 peer 觸發檔案的區塊帶 `preamble`（出處說明＋「所屬 Skill 的路由表與共用守則在其 SKILL.md，可載入或 read」＋remaining 走 read），補「未經本 session `skill` 載入即未呈現 SKILL.md」的守則缺口。
   - dispatch 與 peer 觸發的送達**永不寫入** `sessionSkillLoads`／`prior_skills`（載入歷史不失真）；已被送達的 Skill 之後才被本 session 載入時，走補送路徑（只送新命名的檔案），不重退前綴。
3. **容量規則**：字母序前綴（load 退回路徑）與 dispatch 指名（優先路徑）共用同一容量上限 **24 KB**；超限時納入可容納的整檔，並以一行列出剩餘檔名（`read` 路徑不變、照舊可用）。不做半檔截斷。正文讀取自 run 固定副本（`skillRoot`），載入時讀取並快取，run 內不重讀。
4. **角色覆蓋**：與 `skill` 載入記錄同口徑（`recon`／`domain-solver`／`reference`）；coordinator／engineer／critic 不送。
5. **審計與量測**：`context.presented` 事件的 `skill_references` 欄位為 `{count, bytes, targeted, files, triggers}`——`targeted` 標示本次送達是否由 dispatch 指名產生、`files` 列出 `<skill>/<file>` 格式的實際送達清單、`triggers` 為與 `files` 平行的逐檔 `load`／`dispatch` 標記；離線報告由此機械讀出「參考正文送達量」「是否被指名送達」與「觸發來源分佈」。`read` 次數照舊量測並列。compaction 時重置「已送達檔案」追蹤（已記錄的派單文字歷史保留），下一個可見投影照規則重送。
6. **`method_index` 使用時機（配套；r12 後註記動作化）**：每份 `references/*.md` 以 frontmatter `description` 攜帶作者預寫的一行使用時機；`loadInstalledSkills` 機械解析，`method_index` 行內以 `name — note` 呈現（`; ` 分隔），全庫上限 **3 KB**。註記寫法要求：**條件＋動作**（「何時用」之外帶出「做什麼」），例如 `deserialization-and-chains` 的註記寫「被驗證器拒絕且無堆疊→反組譯執行檢查的類（拋例外的層≠執行檢查的層）」而非只寫「被驗證器拒絕時」——r12 證據：條件式註記在場（solver 文本 1 次「驗證器」＝註記文字）未被行動化。此為靜態作者內容、無條件注入，不是宿主路由。

## 3. 邊界修訂（決策記錄）

上游設計 §1 的「不向上下文注入 Skill 正文」已三度修訂：

- **2026-11-29**：「未經載入的 Skill 不注入正文；已載入 Skill 的參考檔以有界區塊隨投影送達（≤24 KB、一次性）」。修訂依據：原邊界保護「不強制灌入未被要求的內容」；觸發條件是模型自己的載入動作。
- **2026-11-30（r10 後）**：「未被派單閉集指名且未經載入的 Skill 不注入正文；指名或已載入的參考檔以有界區塊隨投影送達」。修訂依據：r10 證實 `skill` 載入是裁量門（派單點名＋method_index 可見仍 0 次載入，同模型 r7/r9 有載入、r10 無——斷點會漂移）；原邊界保護的「未被要求的內容」由 Coordinator 的點名承接（點名＝路由請求，請求鏈未斷），宿主仍只做閉集字串比對、不做語義選擇。原 §7.3 四項風險的處置：語義升格（「可用方法」屬建議句）以成本不對稱接受（誤送＝有界 bytes 一次性；漏送＝方法層失敗，r10 實況）；全域比對誤命中以「比對範圍＝安裝庫、沿用具名格式與字元邊界規則、誤命中後果僅多送一檔」收斂；守則缺口以固定 `preamble` 補；審計與歷史失真以逐檔 `trigger` 欄位＋「dispatch 送達不入 `sessionSkillLoads`／`prior_skills`」補。
- **2026-12-01（r12 後）**：「未被派單閉集指名、且未經本 session 或**同題工作角色 session** 載入的 Skill 不注入正文；指名或（本題工作角色）載入的參考檔以有界區塊隨投影送達」。修訂依據：r12 的 coordinator 改派 reference 角色中繼知識——載入是真實的（reference session 4 次載入、送達正常），但消費端（solver）與載入端不同 session，中間只有模型蒸餾這條有損通道（例四教學被蒸餾掉）；「已被請求」的狀態按題目共享後，coordinator 無論選點名或選中繼，請求鏈都接到消費端，宿主仍不做語義選擇。誤送成本同前（有界、一次性、僅工作角色）；其餘邊界（不強制每題載入、運行時禁公共搜尋、不安裝依賴）不變。

## 4. 否決的替代方案

- **SKILL.md 內容化**（把核心方法內容寫進 SKILL.md）：常駐更大（每次載入即全量）、且需重寫 5 個 Skill 的內容生產；否決，留作容量實測後的備選。
- **再加 read 指引／角色提示**：兩版本 0 次執行，屬 B §7 已判無效路線。
- **全量無界注入**：8 檔 × 10 KB 的最壞情況會把常駐上下文撐到 64 KB＋，違反「不膨脹常駐上下文」。
- **按相關度排序或打分選檔**：需要語義匹配或額外模型調用，與「無模型契約可驗」的落地路線衝突；`matchDispatchReferenceNames` 的嚴格閉集字串比對（§2）已用更低成本覆蓋 r7 觀察到的「coordinator 點名參考檔名」訊號，不需要打分。
- **失敗模式觸發補送（r10 後否決）**：由宿主解析工作簿自由文字判定失敗類型（例如「驗證器拒絕」）再自動選送對應 reference。這會把語義分類與方法選擇交給宿主，直接違反[上游設計 §1、§3](2026-11-28-design-v1-web-knowledge-assets-and-triggering.md) 排除語義路由與關鍵詞打分的決定；予以否決。

## 5. 工程驗收（無模型，契約測試）——已通過

落點：`apps/launcher/src/control-service.ts`（`skillReferenceFiles` 快取、`takeSkillReferences` 按檔案送達追蹤、`recordDispatchText`、compaction 重置、投影與審計欄位）、`apps/launcher/src/method-index.ts`（`loadSkillReferenceFiles`／`assembleSkillReferences`／`matchDispatchReferenceNames`／24 KB 常數）、`apps/cli/src/composition/releaseProfile.ts`（`skillReferences` 開關＋profile 驗證）、`apps/opencode-plugin/src/index.ts`（同版本 `supplement` 通道）。`npm run test:deterministic` 1001 項、`typecheck`、`build` 通過。原 Suite E 11 項覆蓋：送達與欄位、一次性與重複載入、失敗／不存在／路徑穿越不送、角色覆蓋（coordinator／engineer／critic 硬塞記錄也不送）、compaction 重送、24 KB 前綴整檔截斷＋`remaining` 列表、缺失／空檔／同名目錄、開關關閉、版本不受區塊影響、快取凍結。**新增 Suite F 10 項覆蓋 dispatch 閉集指名**：嚴格閉集比對（含部分字串不誤判、依文字首次出現順序去重、`.md` 後綴與路徑穿越字串正確處理）、`assembleSkillReferences` 的 `targeted`／`delivered` 欄位、單檔與多檔命中依序送達、未載入 Skill 即使被點名也不送、無命中退回字母序前綴、resume 補送尚未送達的檔案一次（含已落在 `remaining` 的檔案）、補送後不重送。全檔（Suite A–F）30 項全過。

**實作與原設計的四處精確化（均接受）：**
1. **同版本 supplement 通道**：區塊不進版本（設計要求），但 plugin 對「版本未變」的投影原本一律丟棄——同版本時區塊會被誤殺。宿主在此情形回 `{text, version, supplement:true}`，plugin 僅對 `supplement===true` 放行，其餘去重不變。
2. **compaction 的送達時點**：compaction 呼叫本身不帶區塊（摘要器會壓掉它），改為在 compacting 時重置送達標記、下一個可見投影重送（`method_index` 同款 `placement` 信號）。
3. **超限採前綴整檔規則**：第一個放不下的檔案與其後全部列入 `remaining`（`<skill>/<file>` 格式），不跳過大檔塞小檔、不半檔截斷；`read` 路徑不變。
4. **dispatch 文字來源與範圍**：派單文字取自建立時呼叫的 `description`／`prompt`（各截 16,000 字元）與每次 `task_id` resume 帶入的新呼叫同欄位，每 session 最多保留 64 筆；比對僅限該 session 自己收到的派單文字，不跨 session 共享。

**2026-12-01 第三輪（peer 觸發＋註記動作化）已通過：** `takeSkillReferences` 生效載入集＝本 session 載入（`load`）∪ 同題工作角色載入（`peer`，按 `skillLoadOrder`；自身優先）；dispatch 迴圈跳過生效集；`sessionSkillLoads`／`prior_skills` 不動；preamble 條件擴為任一非 `load` 觸發。`deserialization-and-chains.md` frontmatter 註記改為條件＋動作句（「被驗證器拒絕時：反組譯執行檢查的類（拋例外層≠檢查層），依 bytecode 判別」，檔案 10,234 B ≤10,240）。測試：**新增 Suite H 3 項**（reference 角色載入→同題 solver 前綴送達 trigger `peer`＋一次性＋不入載入歷史；指名＋peer 載入→targeted、自身後載入不重退前綴、異 Skill 自載入 trigger `load`；跨題與非工作角色隔離）；Suite E「不送給未載入 session」案例改寫為「失敗／未知載入全題不送」（同題共享為設計行為，隔離由 Suite H 承接）。`test:deterministic` 1010 項、`typecheck`、`build` 通過。

**2026-11-30 第二輪（dispatch 觸發＋`method_index` 使用時機）已通過：** 落點增補 `takeSkillReferences` 雙觸發迴圈與 `triggers` 審計、`method-index.ts` 的 `DISPATCH_DELIVERY_PREAMBLE`／`referenceNotes` 解析／per-file `trigger`／3 KB 常數、16 份產品 `references/*.md` 的 `description` frontmatter。測試：Suite F 改寫 2 項（未載入 Skill 的指名送達——trigger／preamble／remaining／後載入不退回前綴；真實派單路徑首次投影即送達、後載入無新內容）、**新增 Suite G 5 項**（無命中不送且後載入保留字母序前綴、混合區塊順序〔loaded 先、dispatch 後〕與 `triggers`、compaction 重送 dispatch 交付、dispatch 送達不入 `sessionSkillLoads`／`prior_skills`、`skillReferences:false` 同步關閉）、Suite A 擴充（`referenceNotes` 解析與 16 檔全帶註記、`name — note` 與 `; ` 格式、序列化 ≤3 KB）、`assembleSkillReferences` 單測補 preamble 與 per-file trigger。`test:deterministic` 1007 項、`typecheck`、`build` 通過。

- 成功載入後的下次投影帶 `skill_references`（正文、檔名、bytes、`targeted`）；未載入不帶；coordinator／engineer／critic 投影不帶。
- 派單閉集指名的檔案在**首次投影即送達**（不需 `skill` 載入；`trigger: dispatch`＋固定 `preamble`），其餘檔案列入 `remaining`；dispatch 送達不入 `sessionSkillLoads`／`prior_skills`。
- 同 session 同 Skill 的每個檔案只送一次；compaction 後重送；派單指名尚未送達的檔案（含落在 `remaining` 的檔案）在下次投影補送一次。
- 24 KB 上限：整檔納入、超限截斷並列出剩餘檔名；`references/` 缺失或空檔的 Skill 正常處理（空區塊或省略）。
- `context.presented` 審計欄位 `{count, bytes, targeted, files, triggers}` 隨每次送達記錄。
- 載入記錄、`prior_skills`、`method_index` 既有行為無回歸（`method_index` 行內容升級為帶使用時機）。
- **MVP-1 送達生命週期與 `redirect` 後重設（已通過無模型確定性驗收）**：`takeSkillReferences` 改為純讀取 `committed ∪ pending`，組裝後先寫入 `skillReferencesPending`（經同 session 串行防並行重複組裝），僅於 `model.call` 准入且寫出 `delivery: 'model_request'` 後晉升至 `skillReferencesDelivered`，`model.call` 失敗／放棄則清出待確認項、`compacting` 同時清空待確認與已確認；`skillRefsHintState` 於 Coordinator `progress.note(route="redirect")` 後重設 `deliveredFiles` 僅累計 `seq > lastRedirectSeq` 的呈現紀錄。詳見[審計修復與可重現評估基線準備 §2.2.4](2026-12-07-design-v1-audit-fixes-and-eval-baseline.md#224-skill-references-送達生命週期修正與-redirect-後提示作用域對齊)。

## 6. 行為驗收（需另行授權 run）

- 機械指標：分層獨立量測——**派單提及**（派單文字閉集命中次數）、**實際載入**（原生 `skill` 呼叫次數）、**正文呈現**（`skill_references` bytes > 0 的 run 佔比、`targeted` 佔比與逐檔 `trigger` 分佈〔load／peer／dispatch〕）。不把未觸發載入與機制失敗混計。
- 行為指標：送達後的方法消費——與參考內容對應的判別實驗、工作簿條目引用 `read`／參考檔名的證據；對照「read 0 次」的歷史基線。dispatch 觸發後 `method_index` 使用時機行（配套）是否促成模型主動 `read`／載入未指名的相關檔，另計一欄。
- 護欄：送達 run 的 token 消耗與未送達 run 對照（常駐成本是否可控）；解出率不作歸因口徑（多變量）。

**真實 run 行為觀察：**

| run | 條件 | 派單提及／載入／送達 | 能說明什麼 |
| --- | --- | --- | --- |
| r9（EspressoCoffee，2026-11-30） | `38b91a98`（舊字母序前綴規則） | 派單未測指名／載入 1 次／送達 1 次（3 檔，21,852 B，含 `deserialization-and-chains.md`＋2 無關檔） | 送達通道與 24 KB 護欄生效；送達後行為同向但決策級引用 0、且驗證實作仍 0 次反組譯（反駁「送達即保證採用」）；暴露字母序前綴截斷後 5 檔與夾帶無關檔問題 |
| r10（EspressoCoffee，2026-11-30） | `02290f37`（dispatch 閉集指名上線後） | 派單點名 `web-exploitation（deserialization-and-chains）`／**載入 0 次**／送達 0 次 | 載入本身為裁量門；`targeted`/`files`、首次帶正文 full、同版本 supplement 與 compaction 重送均無實測樣本，機制既未證實亦未證偽 |
| r13（EspressoCoffee，2026-12-01） | `117faa06`（peer 觸發＋`method_index` 註記動作化上線後） | dispatch 送達 2 次（recon、solver 首投含例四）／`skill` 載入 0 次／**peer 觸發本輪無樣本**（無工作角色載入可共享） | peer 機制仍無實測樣本；送達通道與動作化註記均在場但未被行動化（驗證實作仍 0 次反組譯），約束模型來源問題第三、四實例（詳見[逐題分析 EspressoCoffee 節](../analysis/2026-11-26-ctf-challenge-analyses.md#espressocoffeealibabactf-2025-webjava-反序列化)） |

詳見[逐題分析 EspressoCoffee 節](../analysis/2026-11-26-ctf-challenge-analyses.md#espressocoffeealibabactf-2025-webjava-反序列化)。

## 7. 未決定

1. dispatch 觸發送達（含繞過載入）是否真的提升決策級引用與方法消費，待後續真實 run 觀察（§6）。原第 3 項「派單繞過載入直接送達」候選已於 2026-11-30 經用戶採納落地（§2 雙觸發、§3 邊界二修、§5 第二輪驗收）：四項風險的處置分別為——語義升格以成本不對稱接受、比對範圍定為安裝庫且沿用具名格式與字元邊界規則、守則缺口以固定 `preamble` 補、審計與歷史以逐檔 `trigger` 欄位＋「dispatch 送達不入 `sessionSkillLoads`」補。
2. 24 KB 區塊上限與 3 KB `method_index` 上限是否依行為驗收的容量實測調整。
