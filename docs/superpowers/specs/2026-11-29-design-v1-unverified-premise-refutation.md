# 未測即否定：修復方案（2026-11-29，候選，未實施）

**狀態（2026-11-29）：候選 A 已實作並通過無模型驗收；行為效果未驗證，B、C 未做。** 針對逐題分析確認的最高頻失敗模式，提出三個候選與推薦順序。候選 A 的工程部分已完成（host 寫入校驗、三種視圖呈現、契約測試）；模型是否因此真的去測前提，需另行授權的 run 才能回答。觸發證據見[逐題分析·跨題共同失敗模式](../analysis/2026-11-26-ctf-challenge-analyses.md#跨題共同失敗模式2026-11-28-補)。

## 1. 問題的精確形狀

四題六次失敗中四次同形態：Solver 以一個未實測的前提，在推理階段否決可行路線。但「叫模型記得驗證」不是對口修法，原因有三個已核對的事實：

| 事實 | 來源 | 對方案的含義 |
| --- | --- | --- |
| 「未測不等於已否定」**已存在**於 `recovery-critic.md` 判斷方法 | 已核對角色檔原文 | 缺口不是規則缺失，是規則觸不到發生點。四個案例該句都在場 |
| 停止規則 3 次變更後真實 run「只部分遵守」；B §7 已定「不再繼續調提示位置」；`coordinator.md` 已達 103 行 | [團隊決策 §6.3](../specs/2026-11-07-design-v1-team-decision-context.md#63-候選與收尾)、[能力復盤問題 4](../analysis/2026-11-20-solving-capability-problems-and-directions.md) | 再加一句提示屬已知無效路線，且有注意力稀釋成本 |
| 四個案例的錯誤前提（JDK17、`EACCES` 即不可解、500 即結構不可行）**都只存在於推理文字，沒有寫成工作簿條目** | 已核對 r1／r7 的 progress facts 與 stop notes | host 與 Critic 看不到的前提無法被審。這才是結構性缺口 |

**結論：失敗點是「否決路線時，所依的前提沒有外顯成可審的狀態」。** 現有工作簿有 `hypotheses`（帶 open／supported／refuted 狀態），但那記錄的是「對題目的假設」，沒有欄位承載「我要否決某路線，因為我以為 X」，而 X 從未被標為「未驗證」。

四個案例的前提都可一發取得：目標 Java 版本（成功 run 實測 `1.8.0_311`）、`/readflag` 是否存在、單一 payload 的真實回應、Espresso 的 filter／classpath 行為。

## 2. 三個候選

### 候選 A（已實作）：`refuted` 條目強制帶前提狀態

**做什麼。** `ctf_recon_note` 寫 `slot=refuted` 時，host 要求附一個 `premises` 陣列，每個元素是 `{statement, status}`，`status` 只允許 `tested`（有 evidence ref）或 `assumed`（推理而來，未實測）。缺 `premises` 或含 `assumed` 卻沒有對應的 `questions` 條目時，拒絕寫入並回固定句。

**為什麼是這裡。** 否決動作是失敗鏈的必經點，而它已經是一個 host 可見的結構化事件（寫 `refuted` 條目）。在這裡攔，不需要模型「記得」任何規則——寫不進去就得面對。`premises` 的形狀在 `verification.report` 已有先例（`{statement, status: assumed|unknown}`），不是新抽象。

**改動範圍。** `recon.note` schema 加一個選填欄位（`refuted` 時變必填）、host 一處寫入校驗、`product/AGENTS.md`「題目工作簿」加一句說明欄位用法。不改角色檔的判斷規則。

**預期行為。** 案例 2（ac5a1bc0 r1）要寫「ScriptEngine 路線已排除」時，被迫填 `premises: [{目標為 JDK17 以上, assumed}]`，並被要求補一條 `questions: 目標 Java 版本？`。Critic 的唯讀工作簿視圖（`6d52617d` 已落地）會直接看到一條 `assumed` 前提撐著一條 `refuted`——這是它已有的判斷方法（「事實成立時能支持的推斷範圍」）能處理的形狀。

**風險。** 模型可能一律填 `tested` 蒙混。對策：`tested` 必須帶 `evidence_refs`，host 只校驗 ref 存在，不判斷內容——這給複核留下可核對的錨點（填了 `tested` 但 ref 指向的證據不支持，事後可查）。另一風險是模型改寫 `facts` 條目繞過；需要在複核時統計 `refuted` 條目數有沒有異常下降。

**成本。** 純 host 邏輯＋契約測試，無模型驗證即可完成工程部分；行為驗證另需 run。

### 候選 B：停止前的前提盤點（host 機械呈現）

**做什麼。** Coordinator 的 `stop_and_report` note 若 `capabilityGap.kind` 為 `environment`，host 在 `progress.read` 的 digest 裡並列一欄「本次 run 的 `assumed` 前提清單」（條目 id＋statement，去敏）。不加閘門、不拒絕停止——只是把散落的未驗證前提收攏到停止決策的視野裡。

**為什麼。** ezoj 與 ac5a1bc0 r1 的 Coordinator 都把失敗歸為 `environment`，而環境與成功 run 相同。`environment` 是一個強聲明（「題目部署有問題」），現在任何觀察都能填進去，沒有對照。把 `assumed` 前提並列出來，是把「你說環境壞了，但你手上撐著這個結論的前提有 N 條沒測過」變成機械事實。

**與既有決定的關係。** 團隊決策 §6.3 明文否決過「有 open 條目時拒絕 root 結束」（違反薄 host）。候選 B 不拒絕任何事，只呈現，不與該決定衝突。

**依賴。** 需要候選 A 先有 `premises` 資料，否則沒東西可列。

### 候選 C：錯誤前提的 demonstration（知識資產）

**做什麼。** 在 `recon-investigation` 加一份短 reference，形式是帶試錯轉折的範例：一個否決決定、支撐它的前提、前提被一發探針推翻、路線重新打開。內容用合成案例，不引用具體題目。

**為什麼。** EnIGMA 的最大消融項是 demonstration（−6.2pp），而本倉庫已定「內容形態優先 demonstration」。但兩個限制讓它排最後：Skill 觸發率仍極低（r7 之前 56 run 僅 2 次；r7 之後有 `method_index` 但參考檔讀取仍為 0）；且 `recon-investigation` 的既有文字已有「未測不等於已否定」，再加範例是在已知不被讀取的位置加內容。

**前提。** 知識資產承接鏈的第三步（讀參考檔）先修好，否則寫了不進上下文。

**實作結果（2026-11-29）。** 落點：`apps/launcher/src/experience-store.ts`（`checkWorkbookEntry`／`checkPremises`／`hasOpenQuestion`）、`apps/launcher/src/workbook.ts`（`activeEntries`、三種視圖）、`apps/opencode-plugin/src/index.ts`（`recon.note` schema 與說明）、`product/AGENTS.md`「題目工作簿」一段。`npm run test:deterministic` 953 項、`typecheck`、`build` 通過；新增 6 個契約測試覆蓋 §4 工程驗收。

**實作中與原方案的三處偏離（均由測試或容量估算發現）：**

1. **尺度收緊。** 原方案未定前提的長度與數量上限；初版照 `scope` 的尺度設 160 字元×8 個，容量估算顯示 Critic 視圖在最壞情況下 6 條 refuted 只能保住 3 條全文——前提本身把視圖撐爆，讓一半的前提消失，與目的相反。改為 **80 字元×4 個**（前提是一句話，不是段落）。同口徑重測：10 條 refuted 全保全文（6,527 字元）。
2. **Critic 只讀 `assumed` 前提的原文。** 原方案寫「Critic 給全文」。改為 Critic 視圖輸出 `assumed_premises`（未驗證前提的 statement）＋計數；`tested` 前提只給計數，其證據 ref 已在條目上可查。Coordinator 視圖只給 `premises_count`／`assumed_count`。
3. **短行必須保留計數。** 初版把計數平鋪在全行，條目被壓縮成短行後計數消失——被壓縮的否決正好是最需要看到信號的地方。改為條目一律保留 `premises`，輸出時才展開；短行帶 `premises_count`／`assumed_count`。已加回歸測試（24 條密集 refuted 壓力下，每一列仍帶計數）。

**測試過程中抓到的兩個實作缺陷（均已修）：** `facts` 條目帶 `premises` 被靜默接受（無 status 規則的 slot 提早 return，跳過檢查）；`hasOpenQuestion` 把 SQL 回傳的 JSON 字串當物件讀，使任何未被取代的問題都被視為 open，問題被 `answered` 關閉後仍能通過。兩者都不是既有 34 個工作簿測試能發現的。

## 3. 推薦順序與理由

1. **候選 A**：直接命中結構缺口（前提不外顯），不依賴模型記得規則，不新增判據或閘門，改動最小且可離線驗收工程部分。
2. **候選 B**：在 A 之上補停止決策的視野，成本低，但單獨做沒意義。
3. **候選 C**：等資產承接鏈修好後再評估，不併入本批。

候選 A 與「知識資產承接鏈第三步斷裂」（Skill 載入後自動帶回 reference 正文）是兩個獨立的工程切片，可並行，互不依賴。

## 4. 驗收

**工程（無模型，候選 A）——已通過：**
- `refuted` 條目缺 `premises` → 拒絕，固定句；含 `assumed` 而無對應 `questions` → 拒絕（新增的、`related_ids` 指名的、或既有的 open 問題皆可；被 `answered`／`dropped` 關閉或被取代的不算）；`tested` 的 ref 不在條目 `evidence_refs` 上或為空 → 拒絕；其他 slot 帶 `premises` → 拒絕；`premises` 的形狀、狀態值、長度（80）、數量（4）逐一校驗。
- 視圖呈現：Recon／Solver 視圖帶完整 `premises`；Critic 視圖帶 `assumed_premises`＋計數；Coordinator 視圖只帶計數；短行帶計數。
- 容量：未做既有 run 的離線重放——舊 run 的 `refuted` 條目沒有 `premises`，重放時不增加任何位元組，通過也說明不了風險。改以合成最壞情況直接量測：Coordinator 全行每條 +約 37 字元；Critic 視圖 10 條密集 refuted 為 6,527 字元、20 條為 7,974 字元，均在 8K 內。

**行為（需授權 run）：**
- 主指標：未解 run 中，`refuted` 條目帶 `assumed` 前提的比例，以及這些前提在停止時是否已轉為 `tested`。不看成敗，看前提有沒有被測。
- 護欄：`refuted` 條目總數不異常下降（繞過偵測）；`tested` 的 evidence ref 在複核抽樣中確實支持該前提。
- 對照：ac5a1bc0 與 ezoj 是理想試題——兩題都有同題成功 run，成功路線已知，可直接檢查失敗 run 是否又在同一個前提上摔倒。
- 樣本量沿用 B §7 既有結論：每格至少 4 次才看得到大方向。

## 5. 不做的事

- 不在 `domain-solver.md` 或 `coordinator.md` 加「記得驗證前提」類的提示句——屬 B §7 已判無效的路線。
- 不加「有 `assumed` 前提時拒絕停止」的閘門——違反薄 host 與團隊決策 §6.3 的既有否決。
- 不讓 host 判斷前提內容的真偽——只校驗結構（有沒有填、狀態值合法、ref 存不存在）。

## 6. 待決定

1. ~~候選 A 的 schema 形狀~~——已定：`premises` 放在 `refuted` 條目內（改動最小，不動折疊邏輯）。
2. 候選 B（停止前的前提盤點）是否實施：A 已產生 `assumed` 前提資料，B 現在可做。
3. 行為驗證的 run 授權（題目、模型、每題次數、token 上限）。建議試題：ac5a1bc0 與 ezoj（皆有同題成功 run，可直接看失敗 run 是否又在同一個前提摔倒）。

**已知限制。** 模型可能一律填 `tested` 蒙混——`tested` 必須帶條目上的 evidence ref，事後可核對 ref 是否支持該前提，但這留給複核，不是硬保證。行為驗證需統計 `refuted` 條目總數有沒有異常下降（改寫 `facts` 繞過的偵測）。
