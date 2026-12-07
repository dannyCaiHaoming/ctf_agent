# design v1 C／H：主張升級、證據出處與終態復核

**狀態（2026-12-04）：已落地（無模型契約驗收通過，待真實 run 行為驗證）。****

本文是[核心 design v1](2026-10-22-ctf-agent-design-v1.md) C／H 的詳細子文件，承接並擴展[未測即否定修復方案](2026-11-29-design-v1-unverified-premise-refutation.md)的殘餘問題、[團隊決策 §6.4](2026-11-07-design-v1-team-decision-context.md#64-後續片前一片成立且有行為證據後才拆)的「假設的判別觀察」候選，以及[否定證據與路線複核 §3](2026-10-25-design-v1-negative-evidence-and-route-review.md#3-critic-独立复核关键前提)。跨題復盤方法論見[未解題診斷與能力缺口復盤手冊](../../unsolved-challenge-diagnosis-playbook.md)。

## 1. 問題與統一形態

跨題失敗證據顯示，現行工作簿雖然強制 `refuted` 與 `hypotheses(status=refuted)` 填寫 `premises`，仍攔不住發生在「主張升級與交回／停止邊界」的五類結構性誤判：

| 缺口 | 表現形態 | 工作簿／宿主盲區 | 觸發證據索引 |
| --- | --- | --- | --- |
| **Gap 1：覆蓋範圍膨脹** | 讀碼或實測驗證單次比較邏輯後，直接外推成全量／全鏈均受檢查 | Recovery Critic 唯讀視圖原本不帶 `scope`，看不到作者寫定的局部邊界 | [逐題分析](../analysis/2026-11-26-ctf-challenge-analyses.md#espressocoffeealibabactf-2025-webjava-反序列化)（`r16` `#158`、`ac5a1bc0` `r4`） |
| **Gap 2：非判別實驗當確認** | 探針在競爭模型下表現一致，卻未先明寫區分條件便升級結論 | 工作假設缺少 `test` 判別觀察欄，審計時無從比對預期分辨力 | [逐題分析](../analysis/2026-11-26-ctf-challenge-analyses.md#bad_travelingalibabactf-2026-webspring-bootjboss-seam-log-表達式注入)（`r11`、`r16`、`Bad_Traveling` `r2`） |
| **Gap 3：`tested` 與實測脫節** | `tested` 前提無對應 `http`/`job` 執行，僅連向靜態檔案或未驗推論 | 宿主只驗 ref 存在與否，未區分執行捕獲（`http`/`job`）與非執行來源（`file`/經驗） | [逐題分析](../analysis/2026-11-26-ctf-challenge-analyses.md#espressocoffeealibabactf-2025-webjava-反序列化)（`r15` `#70`、`r16` `#158`） |
| **Gap 4：掃描遮蔽條件與時序** | 「全模組掃描 0 命中」掩蓋腳本篩選前提，或新否定仍引用舊掃描 ref | 宿主未標示新否定所引 ref 是否早於最新 Critic 復核 | [逐題分析](../analysis/2026-11-26-ctf-challenge-analyses.md#espressocoffeealibabactf-2025-webjava-反序列化)（`r16` `seq 1239` vs `1375`） |
| **Gap 5：舊主張已審卻以新主張停止** | Critic 僅審視前案，續派後寫出全新否定條目即大量剩餘時間提前停止 | 宿主無機械計數標明「最近一次 Critic 之後才出現的新否定條目」 | [逐題分析](../analysis/2026-11-26-ctf-challenge-analyses.md#espressocoffeealibabactf-2025-webjava-反序列化)（`r16` 審 `#122`、停 `#158`） |

**核心決定：在薄 host 原則內，把證據出處、`scope`、假設判別條件與復核時序以純機械計數／標記外顯給 Critic 與 Coordinator，並以精簡角色契約對齊判讀責任。**

## 2. 設計原則與不做的事

1. **只呈事實、不設新閘門**：宿主依 `publicationSnapshot().source.kind` 與審計事件 `seq` 做機械分類與集合差比對；**不判斷前提真偽，不因僅引用 `file` 或 `lesson`/`episode` 而拒絕 `tested` 寫入，也不在工作簿仍有 `unreviewed_refutations` 時拒絕停止**（維持[團隊決策 §6.3](2026-11-07-design-v1-team-decision-context.md#63-候選與收尾)與[未測即否定設計 §5](2026-11-29-design-v1-unverified-premise-refutation.md#5-不做的事)）。
2. **謹慎詮釋 `file` 來源**：透過 `artifact.publish(source="file")` 產生的 ref 可能是離線分析腳本寫入工作區後的輸出，也可能是靜態導出文件；宿主只按實質登錄類別標示非 `http`/`job` 來源，提示 Critic 復核，不視同虛假證據。
3. **保護 8K 容量上限與零擴權**：Coordinator 與 Recovery Critic 視圖維持 `8,000` 字元上限；新欄位在缺失或為零時一律省略；Coordinator 視圖仍不出現 `scope`、`test` 原文、`ref_kinds`、`tested` 前提原文或 `assumed_premises`。不修改角色工具權限（`opencode.json` 不變），不新增單題指紋到通用 Skill。

## 3. 五項缺口的介面與契約設計

### 3.1 Gap 1：Critic 唯讀視圖呈現 `scope` 與讀碼範圍契約

- **宿主呈現**：在 `recovery-critic` 視圖的完整列（`facts`、`refuted`、`hypotheses` 槽位）中，輸出經二次去敏的 `scope`（若超過 120 字元則比照一行上限截斷為 `119 + '…'`，不另外污染 `truncated_ids`）。壓縮成短列時省略 `scope`。Coordinator 視圖保持完全不輸出 `scope`，維護原有去敏白名單與容量餘裕。
- **角色契約**：`product/AGENTS.md`「題目工作簿」與 `domain-solver.md` 明定讀碼／實作分析寫入 `facts` 或 `refuted` 時，須於 `scope` 清楚區分「單次比較邏輯」與「實際檢查覆蓋範圍（哪些元素、迭代、分支或呼叫點）」；`recovery-critic.md` 比對條目結論與 `scope`，防止局部邏輯被外推為全量行為。

### 3.2 Gap 2：`hypotheses.test` 選填欄位與判別對照（承接團隊決策 §6.4）

- **寫入介面**：`recon.note` 與 `ExperienceStore.checkWorkbookEntry` 為 `slot='hypotheses'` 新增選填欄位 `test`（上限 200 字元、不可為純空白；非 `hypotheses` 槽位或無 `slot` 的筆記帶 `test` 時明確拒絕）。沿用既有寫入清理解毒。
- **分角色呈現**：
  - `recon` 與 `domain-solver` 完整列帶 `test` 原文，短列帶 `has_test: true`（無 `test` 時省略）。
  - `recovery-critic` 完整列帶二次清理後 `test` 原文，短列帶 `has_test: true`。
  - `coordinator` 完整列與短列僅帶布林 `has_test: true`（無 `test` 時不輸出，節省 8K 空間）。
- **審計與契約**：`workbook.entry` 審計事件在存在 `test` 時記錄 `has_test: true`。`product/AGENTS.md` 引導對 `open` 假設連續執行多次實驗或提出未經實測的候選前先寫 `test`（「若成立會看到…；若不成立會看到…」）；`recovery-critic.md` 據此檢核實驗是否真能區分競爭模型。

### 3.3 Gap 3：`tested` 前提出處分類與 `tested_non_exec_count`

- **機械分類函式（`workbook.ts`）**：`classifyEvidenceRef(ref, refKinds)` 依宿主 `publicationSnapshot().source.kind` 及經驗引用前綴歸類為 `'http' | 'job' | 'file' | 'package' | 'recon' | 'episode' | 'lesson' | 'unknown'`；以 `'http'`、`'job'` 為直接執行來源（`EXEC_REF_KINDS`）。
- **統計與視圖呈現**：
  - `countTestedNonExecPremises(premises, refKinds)` 統計 `status === 'tested'` 且其 `refs` 中未包含任何 `'http'` 或 `'job'` 的前提數量。
  - `workbook.entry` 審計事件補記去重排序後的 `evidence_kinds`（有 `evidence_refs` 時）、`tested_non_exec`（有 `premises` 時），同步寫入 `progress.jsonl`（經 `safeDetail` 白名單）。
  - Coordinator 與 Critic 視圖的 `refuted`／`hypotheses`（完整列與短列皆保留）在 `tested_non_exec_count > 0` 時附該欄位（為 0 時省略）；Critic 完整列對帶 `evidence_refs` 的 `facts`/`refuted`/`hypotheses` 另附精簡 `ref_kinds` 陣列，並嚴格維持**不向 Critic 視圖輸出 `tested` 前提原文**。
  - `progress.md` 終態證據「工作簿出口」列在現行否定條目存在非執行 `tested` 前提時，附加 `; tested_non_exec=N`。
- **角色契約**：`product/AGENTS.md` 與 `apps/opencode-plugin/src/index.ts` 引導 `tested` 前提優先引用 `http`/`job` 發布 ref；`recovery-critic.md` 要求看到 `tested_non_exec_count > 0` 或非執行 `ref_kinds` 時核對是否真有執行支撐。

### 3.4 Gap 4：掃描篩選條件與復核前後時序標記（`pre_critic_refs`）

- **時序計算**：`ControlService` 由 `this.audit` 讀取最新允許的 `recovery-critic` `progress.note` 之 `seq`（`lastCriticSeq`）、各發布事件（`artifact.published`、`package.published`、`recon.snapshot`）之 `seq`，以及各工作簿條目之 `seq`。
- **視圖欄位**：對寫於 `lastCriticSeq` **之後**的現行 `refuted` 條目與 `hypotheses(status='refuted')`，計算其 `evidence_refs` 中發布 `seq < lastCriticSeq` 的數量；大於 0 時在 Coordinator 與 Critic 視圖（含短列）附上 `pre_critic_refs`（為 0 或無 Critic 紀錄時省略）。
- **角色契約**：`domain-solver.md` 與 `product/AGENTS.md` 要求離線掃描／枚舉的「零命中」結論在 `scope` 寫明腳本篩選條件，且取得新實作約束後不得直接沿用舊掃描關閉路線；`recovery-critic.md` 據 `pre_critic_refs` 與 `scope` 審核新否定是否依賴過時篩選前提。

### 3.5 Gap 5：終態未復核新否定追蹤與再復核契約

- **宿主追蹤通道**：
  1. **Coordinator 與 Critic 題目標頭**：當該題現行 `refuted` 或 `hypotheses(status='refuted')` 中存在寫於 `lastCriticSeq` 之後的條目（若從未有 Critic 紀錄，則計入該題所有現行否定），於題目標頭 `host` 附 `unreviewed_refutations: number[]`（條目 `id` 升序、最多保留最新 16 筆；空時省略）。此欄位隨題目標頭自動進入 `coordinatorBase`／`coordinatorDelta`，出現新否定時即時通知，寫下 Critic `progress.note` 後自動清除。
  2. **`progress.read` 摘要**：`progressDigest` 新增 `unreviewedRefutations`（最多最新 8 筆，無則 `[]`），每筆包含 `{ id, challenge, slot, seq, premises_assumed, tested_non_exec, reason }`（`reason` 經去敏）。
  3. **`progress.md` 終態證據**：「工作簿出口」列固定於尾端附加 `; unreviewed_refutations=N`。
- **已知邊界（多題）**：原首版採全 run 最新一次 Critic `progress.note` 之 `seq`；該限制已由[角色復核閉環與協調流程優化 §2.1](2026-12-04-design-v1-role-review-and-coordination-closure.md#21-c1審查對象綁定-challenge-reviewed_ids)以 `challenge` 與 `reviewed_ids` 精確口徑取代（同時該子設計 §2.2 將 Critic 完整列擴充為含精簡 `tested_premises`、`supersedes_id` 與 200 字元上限）。
- **角色契約**：`coordinator.md`「無候選時結束」明定，除「本題還沒派過 Critic」外，若題目標頭列有 `unreviewed_refutations` 且 `remaining_min` 仍夠一輪複核，結束前先派一次 Critic 審視這些新否定條目（或在 `ctf_progress_note` 明寫不再復核的理由與條目 id）。

## 4. 驗收結果與待驗證邊界

- **實作落點**：
  - 宿主與儲存：`apps/launcher/src/experience-store.ts`（`WORKBOOK_TEST_MAX = 200` 與 `checkWorkbookEntry`／`note` schema 校驗）、`apps/launcher/src/workbook.ts`（`classifyEvidenceRef`／`summarizeEvidenceKinds`／`countTestedNonExecPremises`、三角色視圖與短列）、`apps/launcher/src/control-service.ts`（`challengeRefKinds`／`auditProvenance`、`recordWorkbookEntry` 審計欄位與標頭 `unreviewed_refutations`）、`apps/launcher/src/progress-ledger.ts`（`safeDetail` 白名單、共用 `foldActiveWorkbookEntries`、`unreviewedRefutations` 摘要與 `workbookExits` 出口統計）。
  - 插件與角色契約：`apps/opencode-plugin/src/index.ts`、`product/AGENTS.md`、`product/opencode/agents/{domain-solver,recovery-critic,coordinator}.md`（`opencode.json` 與 `deserialization-and-chains.md`〔10,142 B〕維持不變）。
- **無模型契約驗收（2026-12-04 已全部通過）**：
  - `npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**61 檔／1,017 項通過，0 失敗、0 略過**），包含 `tests/contract/workbook.test.ts` 新增 5 項（共 60 項）與 `tests/contract/progress-ledger.test.ts` 新增 2 項（共 30 項），完整覆蓋上述 6 項契約條件：
    1. `hypotheses.test` 合法／空白／超 200 字／跨 slot 拒絕、寫入與呈現雙重去敏、角色視圖（原文 vs `has_test`）與審計記錄；
    2. Critic 完整列截斷清理 `scope`（120 字元上限），短列省略且不污染 Coordinator 白名單與 `truncated_ids`；
    3. 真實發布 `file`／`job` ref 與 `lesson`／`episode` 之機械分類、`tested_non_exec_count`／`ref_kinds` 呈現、不阻擋寫入且嚴守 `tested` 原文不進 Critic；
    4. `pre_critic_refs` 在預先掃描後經 Critic 復核再寫入新否定引用舊 ref 時準確標記，乾淨時序下省略；
    5. `unreviewed_refutations` 題目標頭增量同步與取代／Critic 清除行為、`progressDigest.unreviewedRefutations` 與 `progress.md` 計數；
    6. **8K 合成最壞壓力實測**：12 條關閉問題＋24 條含 `scope`、`tested_non_exec_count`、`pre_critic_refs` 之密集 `refuted` 條目＋帶 `test` 假設＋`unreviewed_refutations`（16 個 ID），實測 Critic 視圖 **7,612 字元**（5 全文＋21 短列）、Coordinator 視圖 **7,966 字元**，均在 8,000 字元內且零 `capacity_shortfall`。
- **待驗證邊界與已知限制**：上述驗收僅證明宿主機械計算、增量同步與契約呈現正確；多題下 `lastCriticSeq` 採全 run 最新 Critic note 之 `seq`；`file` 來源只作非執行提示、不判真偽；角色是否實際依新增訊號改寫 `scope`／`test`、避免靜態 `tested` 誤標或於停止前主動再派 Critic，仍須另行授權真實模型 run 批次方能判定。
