# V31：C 級回退與工作包派單、寫入、驗收命令

**狀態（2026-12-25）：已實作並通過無模型驗收（typecheck、build、npm test 92 檔／3,868 項，含 V32 整合）與 Gemini 4 Neon 實作後審計；只做離線工具，不授權真實 run。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 使用者兩項裁決（§1.1）；[V29](2026-12-25-design-v29-devloop-mvp.md) §0、§9 已列出但未實作的步驟 3–5；[V30](2026-12-25-design-v30-audit-hardening.md) 的逐筆檢查；Codex GPT 6.3 Astra 的五輪獨立審計（處置見 §11）。行號與試掃數字以 `5284666d` 為準。
- **本次做：**
  1. C 級實作中斷時，可回退到與 A、B 級相同的 `implementFallback`。
  2. `leak-scan` 與共用的洩漏規則（原步驟 5 的一部分，提前做，理由見 §8）。
  3. `brief`、`record`、`verify`，以及派單前的回退檢查（步驟 3）。
  4. 第一個工作包 `WP-20261225-01` 與訊號帳本（步驟 4）。
  5. `index --check`（步驟 5 的其餘部分）。
- **定義放在哪裡：** V29 仍是工作包規則的唯一定義。本規格寫差異與理由，實作時把結果改進 V29 對應章節（§6）。
- **相容前提（V31 實作當時）：** `docs/superpowers/work/` 還不存在，沒有任何紀錄，所以 `record.ts` 可以直接改欄位，`schema` 維持 `1`。**§8 批次 3 完成前不建立紀錄。** 之後已依批次 3 建立 `WP-20261225-01`；再改欄位時須先核對既有紀錄，V33 即依此確認。
- **Non-Goals：**
  - 不執行真實 run，不連線題目或模型服務，不啟動容器。
  - 不改 `apps/`、`packages/`、`product/`、`config/`、`package-lock.json` 與任何 lint 基線；開發流程資料不進入產品運行上下文。
  - 工具不呼叫模型、不包裝 provider、不派單、不 commit 或 push、不建立 worktree。`brief` 只輸出文字，派單仍由主控執行。
  - 不新增其他回退對象，也不讓設計、審計、實驗或復盤角色回退。
  - 不解決 V29 §10「審計模型不可用」的已知缺口。

以上 Non-Goals 只界定本規格的工作範圍，不是後續設計的永久限制。

## 1. 裁決與根源審查

### 1.1 使用者裁決

| 項目 | 裁決 | 落實 |
| --- | --- | --- |
| C 級回退 | 使用與 A、B 級相同的回退模型，不再停下詢問 | §2.1 |
| V29 步驟 3–5 | 全部完成 | §2.3–§2.7、§3 |

第二項取代 V29 §9「先用兩到三個工作包，再決定是否做步驟 3–5」。V29 §1.4 的必要性複審仍有效，並擴大到本次新增的檢查。

### 1.2 Step 0 根源審查

**C 級回退：前提過期。** 範圍小，做簡查即可判定：

- **原前提：** V29 步驟 1（`b8b6ac7`）把預先授權解讀為只給 Opus 5.6 High，並在 V29 §11.1 註明這是保守解讀，使用者可另行擴大；`policy.ts` 的註釋也寫明擴大對象是使用者的決定。
- **現況：** 使用者已作出該決定，前提不再成立。
- **不是重複補丁：** 沒有任何失敗訊號觸發這次修改，也沒有放寬 F1–F11。改的是「誰是首選實作」的查找方式。

**步驟 3–5：既定範圍，但原設計有缺口。** V29 §5、§7 在 V30 之前寫成，實作前須先補齊：

| # | 缺口 | 後果 | 處置 |
| ---: | --- | --- | --- |
| 1 | `calls` 沒有派單當時的根源結論與判斷依據 | 收錄審計時只能填目前值，等於替審計者聲稱看過後來改寫的內容；範圍改變後，舊回退的事實無法重算 | `designDigest`、`dispatch`，§2.2 |
| 2 | 安全拒絕後以同一模型再派、回退模型拒絕後再派首選，`gate` 都會通過 | 違反 V29 §2.1「不以同一模型重試」與「回退模型若同樣拒絕，立即停止」 | §2.1 |
| 3 | `gate` 只在授權**已消耗**時承認它 | 派單前的唯讀檢查永遠看不到合法的回退 | 明確選取並在副本上模擬消耗，§2.3 |
| 4 | `scope.facts` 只有三個值，沒有實際涉及的內容 | 值為 `yes` 時無法如實寫聲明 | `scope.factDetails`，§2.2 |
| 5 | `gate` 只接受 `capture: manual`；相同內容先失敗後通過時不必說明 | `verify` 的結果會被拒；失敗被後一筆蓋過 | §2.5 |
| 6 | V29 §5.3 要把最低規則「擴大到強制範圍」 | 試掃在合法程式碼與測試中命中數百處，無法執行 | 依範圍分組並列明缺口，§2.6 |
| 7 | 題目名單有多份手抄副本 | 兩個測試檔直接寫著名稱，掃描必然命中 | 由單一函式提供，§2.6 |

**替代方案：**

| 方案 | 代價 | 結論 |
| --- | --- | --- |
| 維持人工編輯，不做 `record` | V30 之後每筆紀錄要手填 4–6 個摘要與時間，最容易出錯；`runner` 證據也無從產生 | 不採用 |
| `record` 涵蓋全部欄位，包括根源審查與範圍 | 等於另寫一個 JSON 編輯器 | 不採用 |
| 工具只寫**只附加的清單**與由宿主計算的值，設計內容仍由人工編輯 | 兩種寫入方式並存，須有鎖、寫入前比對與中斷恢復 | **採用** |

工作包流程能否減少返工仍為**未驗證**。

## 2. 設計

新錯誤碼都是固定碼，`at` 只放欄位路徑、編號或倉庫相對路徑。結束碼沿用 V29 §5：0 通過，1 規則不通過，2 參數、結構或環境錯誤。

### 2.1 C 級回退與重試限制

**政策檔：** `levels` 與單一的 `from` 合併成一份對應表，不讓「哪些級別」與「由誰開始」分成兩處。

```json
"schema": 2, "version": 2, "acceptance": "npm run check",
"fallback": { "from": { "A": "implementAB", "B": "implementAB", "C": "implementC" }, "to": "implementFallback" }
```

```ts
schema: z.literal(2), version: z.number().int().positive(), acceptance: z.literal('npm run check'),
fallback: z.object({
  from: z.object({ A: z.literal('implementAB'), B: z.literal('implementAB'), C: z.literal('implementC') }).strict(),
  to: z.literal('implementFallback')
}).strict(),
/** 某級別的首選實作設定：非回退呼叫、F1 與派單都由此取得。 */
export const firstChoice = (policy: Policy, level: 'A' | 'B' | 'C') => policy.roles[policy.fallback.from[level]];
```

- 值仍是 `literal`：只改資料不能擴大回退對象或換掉驗收命令，須改程式並送審。
- **升版：** `schema` 表示結構，固定為 `2`；`version` 表示內容，仍是遞增的正整數，本次由 1 改為 2，不固定。
- **舊政策：** `schema: 1` 一律拒絕。`HEAD` 或 `base.commit` 上的舊政策因此不列為候選，引用它的呼叫回 `call_policy_unknown`，不猜測。V31 實作當時沒有紀錄，不受影響；之後建立的 `WP-20261225-01` 沒有任何呼叫，也不引用舊政策。

**每筆呼叫的級別：** `record.level` 是目前值。V30 只保留一種升級歷史，回退呼叫沿用同一條件：

```ts
/** 只有「沒有規格的 C 級」升為 B 級時，先前的呼叫仍以 C 級判斷。 */
const levelAt = (record: WorkRecord, call: Call) => record.level === 'B' && call.specDigest === null ? 'C' : record.level;
```

| 歷史 | 結果 |
| --- | --- |
| C 級沒有規格，派過實作或回退後升為 B 級 | 可以。舊呼叫以 C 級判斷；由 `VERIFY` 起，最後一筆實作不得是它們，否則回 `implement_actor` |
| C 級**帶規格**（包括上鎖的 C 級），派過實作或回退後升為 B 級 | 不可以。無法由紀錄分辨它當時是哪一級，須結束並另開工作包 |
| 任何 C 級派過實作後升為 A 級 | 不可以，沒有例外 |

**F1–F11 對 C 級的判定：**

| 碼 | C 級 |
| --- | --- |
| F1 | 被中斷的呼叫角色為 `implement`，且是**這次回退之前最近一筆實作呼叫**，不得跳過較晚的結果；它與回退呼叫的 `levelAt()` 相同；其完整 `actor` 等於 `firstChoice(當時政策, 該級別)`，C 級須為 `implementC` |
| F2 | 相同。`scope_violation` 不是可回退的理由 |
| F3–F5、F8、F11 | 相同 |
| F6 事實 | 相同，由 `dispatch.boundaryClear` 判斷。C 級不會用到 `boundary` 授權：任一事實為 `yes` 或碰到敏感路徑，都已不是 C 級（§2.2） |
| F6 審計 | 派單時上鎖（`dispatch.auditRequired`）則必須有當時完整有效的設計審計；未上鎖且沒有設計審計時成立；未上鎖但**已有**設計審計時，它仍須有效 |
| F7 | 相同，另加入 `designDigest` 與 `dispatch.specPath`。沒有規格時，兩邊都是 `null` 視為相同 |
| F9 | 相同，仍逐筆只看較早的呼叫；「同一工作」的定義見下方 |
| F10 | 相同：完整等於 `implementFallback`，所以 C 級不能「回退」到 `implementAB` |

- **上鎖以派單當時為準：** 別的工作包日後加入修補才上鎖，不能使先前合規的派單變成違規；反過來，派單時已上鎖而沒有審計，也不能靠日後解鎖補救。目前是否上鎖，仍由既有的 `design_audit_invalid` 在每個狀態檢查。
- **授權：** `fallback` 授權的 `binds.specDigest` 可以是 `null`，僅在 C 級沒有規格時與呼叫相符；仍須綁定工作包、範圍摘要與中斷呼叫的編號。`covers` 只有 `boundary`、`settings`，不新增種類；C 級實際只會用到 `settings`。A 級的 `boundary_change` 仍要求規格摘要不為 `null`。

**拒絕之後停止。** 判斷依據是**工作身份**加**模型身份**，不看 options、政策版本或派單正文：

- **模型身份：** `provider` 與 `model`，去除前後空白、忽略大小寫。
- **同一工作：** 較早的呼叫 *p* 與目前的呼叫 *c* 屬於同一工作，除非兩項**都**成立：`specDigest` 或 `scopeDigest` 已不同；而且兩次派單之間，`history` 有一次進入 `DESIGN`。只改一個字而沒有回到設計，或回到設計卻沒有改內容，都仍是同一工作。只改規格檔名而內容相同，摘要不變，也仍是同一工作。
- **先後以位置判斷，不看時間：** 每筆呼叫保存派單時的 `history` 筆數（`dispatch.historyLength`，§2.2）。「兩次派單之間」就是第 `p.historyLength + 1` 筆到第 `c.historyLength` 筆。時間只到秒，同一秒內的轉移與派單無法以時間分辨。

| 規則 | 適用 | 碼 |
| --- | --- | --- |
| 同一工作中，**任何模型**先前的結果是 `scope_violation` | 之後的任何實作呼叫，包括回退 | `scope_refused: calls.<i>` |
| 同一工作中，**回退模型**先前是 `safety_refusal` 或 `unknown` | 之後的任何實作呼叫，不分模型 | `fallback_refused: calls.<i>` |
| 同一工作中，**同一模型**先前是 `safety_refusal` 或 `unknown` | 非回退呼叫。回退呼叫由 F9 以相同的工作與模型身份判定 | `retry_refused: calls.<i>` |

- 「首選故障 → 首選越界 → 回退並引用第一筆故障」因此有兩道限制：F1 要求引用最近一筆，`scope_refused` 使任何後續派單都不成立。
- **沒有以 `completed` 清除拒絕歷史的規則。** 首選模型拒絕、回退完成之後，若還要修改同一工作，不能再派首選模型，須回 `DESIGN` 改規格並補確認審計；C 級沒有規格時，改範圍或補寫規格。這比 V30 嚴格，代價見 §9。
- 觸發後進入 `BLOCKED_USER` 或回 `DESIGN`，工具不提供授權放行。

**服務故障只重試一次，而且設定不變：** 由 *c* 往前取**連續**的實作呼叫，條件是同一工作且 `outcome` 為 `service_failure`，遇到其他結果即停。在這一段中，只看與 *c* 同類的呼叫；首選與回退各為一類：

- 任一筆的**完整 `actor`** 與 *c* 不同，回 `retry_settings: calls.<i>`。`implement_actor` 只核對每一筆是否符合**各自當時**的政策，不能推出兩筆的設定相同，所以要直接比較。中途改了政策，就回 `DESIGN` 修改工作內容或停下，不以新設定重試。
- 已有兩筆，回 `retry_exhausted: calls.<i>`。

| 序列（同一工作） | 結果 |
| --- | --- |
| 首選故障 → 首選完成 | 通過 |
| 首選故障 → 政策只改 options → 首選 | `retry_settings` |
| 首選故障 → 首選故障 → 首選 | `retry_exhausted` |
| 首選故障 → 首選故障 → 回退完成 | 通過；回退須引用第二筆故障 |
| 首選故障 → 回退故障 → 首選 | 通過：首選的第一次重試 |
| 首選故障 → 首選故障 → 回退故障 → 首選 | `retry_exhausted`：中間的回退故障不中斷計數 |
| 首選故障 → 首選完成 → 首選故障 → 首選 | 通過：`completed` 中斷連續段 |
| 首選故障 → 首選 `incomplete` → 首選故障 → 首選 | 通過：補派不是重試 |
| 首選故障 → 首選越界 → 回退 | `scope_refused`；引用第一筆時另有 F1，引用第二筆時另有 F2 |
| 首選故障 → 回退安全拒絕 → 首選 | `fallback_refused` |
| 首選安全拒絕 → 政策改 options → 首選 | `retry_refused` |

**C 級回退後不要求獨立審計，但有條件：**

| 條件 | 由誰保證 |
| --- | --- |
| 主控檢視**完整差異**，並在最終回覆寫明使用了回退 | 主控；工具不能證明 |
| 完整驗收通過 | `verify`、`gate` |
| 派單時上鎖者，須先有有效的設計審計 | F6 與 `design_audit_invalid` |
| 完成後改寫根源結論、預期或訊號，舊實作即失效 | `implement_stale` 納入 `designDigest`（§2.2） |
| 升為 B 級後，歷史上完成的回退使實作後審計成為必要 | 既有的 `needsPostAudit()` |

- **理由：** C 級範圍只有文件與非紅線測試，且不得刪改既有測試內容。審計須綁定規格摘要，強制審計等於要求 C 級補寫規格。
- **與 V30 的差異：** V30 §2.1 以「回退後必有實作後審計」補償範圍改變後無法重算 F6 的缺口。C 級沒有這項補償，因此改由派單時的快照（`dispatch`）保存判斷依據。
- **已知代價：** 回退模型與主控目前是同一個模型，複檢的獨立性降低。

**文件同步：**

| 位置 | 改動 |
| --- | --- |
| 開發手冊 §1「實作回退」列 | 「只在 A、B 級實作中斷」改為「任一級別的實作中斷」 |
| 開發手冊 §2.1、§2.2 | 值為 `yes` 時須寫 `factDetails`；授權依據只適用於 A 級三項；唯讀設計的寫法（§2.3）；派單文字由 `brief` 產生 |
| 開發手冊 §3.1、§3.2 | 服務故障的連續規則；F1（最近一筆）、F6、F7、F9 的修訂；加入 §2.1 的五個停止與重試碼；「F6 的實際效果」改為九項事實全為 `no` 的 B、C 級免詢問 |
| 開發手冊 §3.3 | C 級實作列：「重試一次，或依條件回退」／「F1–F11 成立即回退，不詢問」；刪去「不自行延伸到 C 級」。設計、審計、實驗與復盤各列不變 |
| 開發手冊 §3.4、§4 分級表 | 回退後：A、B 級做實作後審計；C 級依上表。C 級列的「實作後審計」寫「不需要，包括回退」 |
| V29 §1.1、§2.1、§2.2 | 同上；§1.1 增加一列本次裁決。§11 是審計歷史，不改 |

`AGENTS.md`、`CLAUDE.md` 與兩個子代理定義只連到開發手冊 §3，沒有寫級別，不需要改。

### 2.2 `record.ts` 的欄位改動

```ts
// calls[]
designDigest: digest,                          // 派單當時 designOf(record) 的摘要
dispatch: z.object({                           // 派單當時的判斷依據，之後不改寫
  historyLength: count.positive(),             // 派單時 history 的筆數
  specPath: file.nullable(),
  promptDigest: digest,                        // 工具產生的整段派單文字
  boundaryClear: z.boolean(),                  // 九項事實全為 no，且敏感路徑已有理由
  auditRequired: z.boolean(),                  // A、B 級實作，或派單時上鎖的 C 級實作
  audit: count.positive().nullable(),          // 實作派單當時最後一筆設計審計的編號
  confirms: count.positive().nullable(),       // 審計派單所確認的原審計編號
  boundaryAuthorization: count.positive().nullable(),  // 由宿主選取的 boundary_change
  fallbackAuthorizations: z.array(count.positive()).max(2)  // 回退實際採用並消耗的授權
}).strict(),

// scope：值為 yes 的事實各有一筆實際涉及的內容，其他事實不得有
factDetails: z.array(z.object({ fact: factName, detail: text }).strict()),

// verifications[]
capture: z.literal('runner'), files: count.nullable(), tests: count.nullable(),
```

| 欄位 | 用途與檢查 |
| --- | --- |
| `designDigest` | `record audit` 由呼叫複製；F7、審計摘要比對與 `implement_stale` 都納入。`implement_stale` 因此能發現「C 級完成後改寫根源或預期」：未上鎖的 C 級沒有審計可以失效 |
| `dispatch.historyLength` | §2.1 判斷兩次派單之間是否回過設計。各筆不得遞減，也不得超過 `history` 的筆數；第 *n* 筆轉移的時間不晚於 `startedAt`，第 *n + 1* 筆不早於它 |
| `dispatch.specPath` | 只與**自身**的 `specDigest` 核對：兩者同為 `null` 或同不為 `null`。F7 比對來源與回退各自保存的路徑。見下方「歷史與目前」 |
| `dispatch.boundaryClear` | F6 一律採用快照。V30 §2.1 的已知缺口由此補上，也適用於 A、B 級 |
| `dispatch.auditRequired`、`audit` | F6 只看所引用的那一筆審計，它必須是該呼叫之前的最後一筆設計審計 |
| `dispatch.confirms` | 審計確認對象在派單時決定，`record audit` 直接複製（§2.4） |
| `dispatch.boundaryAuthorization` | 工作屬 A 級時，審計、實作與實作後審計的派單都由宿主填入最後一筆綁定目前規格與範圍的 `boundary_change`，不由輸入選取，也不消耗。`design` 與非 A 級為 `null`。`authorization_late` 仍只檢查實作，改為此欄是 `null` 時成立；引用了錯誤的授權則由結構層拒絕 |
| `dispatch.fallbackAuthorizations` | 只准回退呼叫使用。F4、F6 只採用列出的授權，不再以 `some()` 尋找任一筆相符者 |
| `scope.factDetails` | 缺少或多出時，`brief` 與開發期 `gate` 回 `fact_detail: scope.facts.<名稱>`。不放在結構層，讓草稿仍可計算摘要 |
| `capture`、`files`、`tests` | 驗收只由 `verify` 產生，所以刪除 `manual`；取不到數量時寫 `null`，不以 0 代替 |

**歷史與目前分開核對：** 紀錄只存目前的規格、範圍與政策，歷史快照不能無條件與它們比較，否則合法的升級或改名會使較早的呼叫失效。

| 對象 | 核對方式 |
| --- | --- |
| **每一筆**呼叫 | 只核對自身一致性，以及能由不變資料重算的部分 |
| 其中的 `boundaryClear` | 只在 `scopeDigest` 等於目前範圍時重算。輸入只有**該呼叫當時的政策**，以及範圍內的事實、`write` 樣式與 `boundaryRationale`；**不使用** `View.sensitive`，因為它包含目前工作區的改動與目前政策。範圍已改變時只採用快照 |
| 其中的 `audit` | 由只附加的 `audits` 重算「`callSeq` 小於本呼叫的最後一筆設計審計」。派單前不得有未收錄的審計（§2.3），所以日後不會有較早的審計插入 |
| **作為目前證據**的呼叫：最後一筆實作、最後一筆審計所引用的呼叫 | 三個摘要、`designDigest` 與 `specPath` 都等於目前值；規格只改檔名而內容相同，也須重新審計。不符時沿用 `implement_stale`、`design_audit_invalid`、`post_audit_invalid` |

因此下列歷史都保持有效：沒有規格的 C 級派過實作與回退後，升為 B 級並補規格；經 `DESIGN` 改用另一個規格檔；日後政策改變某個路徑的分級；範圍相同但工作區的改動不同。

**結構與只附加檢查：**

- `ref_dispatch`：上表的自身一致性；引用的審計與授權都存在、種類正確，且 `boundaryAuthorization` 綁定**該呼叫**的規格與範圍摘要、時間不晚於派單。`audit`、`auditRequired` 只用於實作，`confirms` 只用於 `audit`、`review`，`fallbackAuthorizations` 只用於回退且編號不重複，其他情形為 `null`、`false` 或空。
- `audit_confirms`（既有碼）：審計的 `confirms` 必須等於它所引用呼叫的 `dispatch.confirms`。
- `authorization_reused`：同一筆 `fallback` 授權至多被一筆呼叫引用。
- `dispatch_mismatch: calls.<i>`（`gate`）：`boundaryClear`、`audit`，或 `levelAt()` 為 A、B 級的 `auditRequired`，與上表的重算結果不同。
- `filledCall()` 的固定欄位加入 `designDigest` 與 `dispatch`：`pending` 填結果時不得改寫派單當時的內容。
- 快照仍寫在人工可編輯的檔案中，只能防止日後漂移，不能證明屬實。

**已派出的審計必須收錄：** 審計派出後，結果可能不利。若只看最後一筆**已收錄**的審計，較早的有效審計就會蓋過它：第一筆通過，第二筆仍在進行或已完成但沒有收錄，工作包照樣可以完成。`gate.ts` 因此提供一個共用函式：

```ts
/** 已派出但還沒有對應審計紀錄的審計類呼叫：pending，或 completed 而沒有任何 audits[].callSeq 指向它。 */
unrecordedAudits(record: WorkRecord, roles: readonly ('audit' | 'review')[], before = Infinity): Call[]
```

| 使用處 | 檢查的角色 |
| --- | --- |
| 派 `audit`、`review`、`implement`（§2.3） | 兩者，只看該呼叫**之前**的 |
| 目標或目前狀態為 `READY` 至 `ACCEPTED_OFFLINE`，包括 `status` 的重查 | `audit` |
| 目標或目前狀態為 `ACCEPTED_OFFLINE`，不論這個級別是否必須做實作後審計 | 兩者 |
| 第一次填入 `landed`（HEAD 上還沒有 `landed`） | 兩者。填入後不再執行開發期檢查，所以要另外檢查 |

- 一律回 `audit_unrecorded: calls.<i>`。收錄後改由下一段的規則判斷。
- **不受影響的路徑：** 進入 `BLOCKED_USER`、填寫 `result`、收錄 `audit`，以及退回 `DESIGN`。`POST_AUDIT` 可以有進行中的 `review`，也可以退回 `IMPLEMENT`，但收錄之前不能派下一筆實作。
- `service_failure`、`safety_refusal` 等沒有完成的結果，沒有審計意見可以收錄，不算在內；它們仍留在 `calls` 中。

**已收錄的 blocker 必須解決：** 「是否**必須**取得審計」與「**已取得**的審計是否仍有未解決 blocker」是兩個問題。既有程式只在審計為必要時才檢查 blocker，所以自願做的審計即使收錄了 `open` blocker，工作包仍可完成。兩者分開檢查：

| 檢查 | 條件 | 範圍 |
| --- | --- | --- |
| 完整有效性 | 只在該階段的審計為**必要**時 | 既有的 `auditProblems()`：是否存在、摘要、審計者、作者、順序與 blocker |
| 未解決 blocker | **一律**，不論是否必要 | 既有的 `openBlockers()`，見下表 |

| 使用處 | 檢查的階段 |
| --- | --- |
| 目標或目前狀態為 `READY` 至 `ACCEPTED_OFFLINE`，包括 `status` 的重查 | 設計 |
| 目標或目前狀態為 `ACCEPTED_OFFLINE` | 兩個階段 |
| 第一次填入 `landed` | 兩個階段 |

- 沿用 `design_audit_invalid: blocker` 與 `post_audit_invalid: blocker`；兩項檢查同時成立時只報一次。非必要的審計若只是過期或摘要不符，不阻擋；它仍有未解決的 blocker 時才阻擋。
- `openBlockers()` 看同一階段的**全部**審計：後一筆漏列或調低嚴重度都不算解決，只有同一編號改為 `fixed` 或 `rejected` 才會清除。
- 不受影響的路徑與上一段相同。非必要的實作後審計有 blocker 時，可由 `POST_AUDIT` 退回 `IMPLEMENT` 或 `DESIGN` 修改，重新驗收後再派確認審計清除它。

**產品方法資產至少是 B 級：** 分級目前只看路徑與 A 級事實，C 級紀錄可以同時聲明 `productMethodAssets: yes`，與 C 級的寫入範圍矛盾。`classify()` 改為遇到該值時至少推導為 B，於是回既有的 `level_too_low`；`dispatchFacts()` 以同一條件拒絕所有角色的派單，包括不執行開發期檢查的 `DESIGN`。

**`scope.write` 不得涵蓋工作包目錄：** 該目錄屬 C 級的 `docs/`，又不在驗收摘要內，若列入寫入範圍，實作者就能改寫自己的紀錄而不被發現。`scope_unsupported` 因此擴大到 `docs/superpowers/work/`。`docs/superpowers/**` 之類的寬樣式也會被拒，須列出精確檔案。紀錄與帳本只由主控寫入。

### 2.3 `brief`：檢查後輸出派單文字

```text
brief <WP-ID> --input <檔案> [--json]                 # 派單前預演，不寫入
brief <WP-ID> --call <seq> --body <檔案> [--json]     # 重新取得已保存呼叫的同一份派單
```

**唯讀。** 第一種用法與 `record <WP-ID> call` 接受**同一份輸入檔**，並呼叫同一個純函式：

```ts
/** brief 與 record call 的共同核心。在副本上加入呼叫並模擬授權消耗，不寫檔。 */
prepareCall(ctx, id, input: CallInput, now): { next: WorkRecord; text: string } | { problems: Problem[] }
```

1. 核對角色與狀態，依角色由政策決定 `actor`。
2. 核對輸入明確選取的回退授權與確認對象（見下方），在副本填入 `consumedAt = now`；核對沒有未收錄的審計。
3. 執行 `dispatchFacts()`。缺少必要事實時停在這裡，因為無法產生文字。
4. 在**記憶體中**組出整段文字，由它計算 `promptDigest`，並由是否含有前次結果決定 `priorOutcomeDisclosed`。
5. 填好完整的 `pending` 呼叫，加入副本。
6. 對副本執行結構檢查與 `gate(目前狀態)`，並對整段文字套用洩漏檢查。
7. 全部通過，才回傳文字與副本，供輸出或寫入。

摘要與揭露旗標是紀錄的必要欄位，所以必須先有文字，才能做完整檢查；第 6 步之前，文字不會離開這個函式。第 1–4 步的核對與第 6 步合稱 `checkDispatch()`，重新取得派單時共用同一份程式。

任一步有問題，只列錯誤碼，**不輸出任何派單文字**。因此 F1–F11、A 級授權、重試限制與上鎖都在派單前檢查，這就是回退 gate。`brief` 丟棄副本；`record call` 寫入副本。

| 角色 | 目前狀態 | 使用的設定 |
| --- | --- | --- |
| `design` | `DESIGN` | `roles.design`；可如實填其他 `actor` |
| `audit` | `AUDIT` | `roles.audit` |
| `implement` | `IMPLEMENT` | `firstChoice(level)`；有 `fallbackOf` 時為 `implementFallback` |
| `review` | `POST_AUDIT` | `roles.audit` |

狀態不符回 `brief_state`。`ROOT_REVIEW` 期間的唯讀蒐證還沒有範圍，仍由主控手寫派單，不記入 `calls`。

**明確選取回退授權：** `CallInput.fallbackAuthorizations` 列出要使用的 `fallback` 授權編號，至多兩筆且不得重複。可以是一筆同時涵蓋 `boundary` 與 `settings`，也可以是兩筆各涵蓋一項。逐筆核對，任一項不符回 `call_authorization: fallbackAuthorizations.<i>`：

- 種類為 `fallback`，且尚未消耗；
- 綁定本工作包、`fallbackOf` 所指的呼叫，以及目前的規格與範圍摘要；
- 授權時間不早於中斷結束，也不晚於現在；
- **每一筆都不可缺少：** 至少涵蓋一項這次確實需要、而且**其他已選授權都沒有涵蓋**的項目。已選一筆涵蓋兩項的授權時，再選任何一筆都會被拒，不會順便消耗。

沒有選取時，工具不自行尋找可用的授權，缺少授權由 F4、F6 回報。非回退呼叫的清單必須為空。`boundary_change` 由宿主填入 `boundaryAuthorization`，不在輸入中。

**確認對象：** `CallInput.confirms` 只用於 `audit`、`review`：`null` 表示一般審計，否則必須是**該階段最後一筆**審計，且審計者與政策相同。不符時回 `call_confirms`。

**未收錄的審計先處理：** 派 `audit`、`review` 或 `implement` 前，以 `unrecordedAudits()`（§2.2）檢查較早的呼叫，有任何一筆就回 `audit_unrecorded: calls.<i>`。這使同一工作包的審計不會交錯：確認審計派出後，不會再出現它沒看過的另一筆審計；實作派單時記下的審計編號也不會在日後改變。

收錄若必然失敗，這條規則會使工作包無法前進，所以 `checkDispatch()` 對 `audit`、`review` 另外核對兩項，不符就不派單：

- **必須有目前有效的規格摘要：** 審計紀錄的 `specDigest` 不得為 `null`。沒有 `spec` 時回 `audit_spec_missing: spec`；有規格但摘要與檔案不同時，回既有的 `spec_changed`。沒有規格的 C 級因此不能派實作後審計，但它本來就不需要，仍可由 `VERIFY` 直接完成；若想取得審計，須回 `DESIGN` 補寫規格。
- **審計者不得是作者：** 紀錄中已知的作者（設計呼叫；`review` 再加上完成的實作）包含審計模型時，回既有的 `audit_self`。

若收錄時才由人工發現審計者也是作者，該審計本來就無效，須結束並另開工作包。

**派單文字：**

| 段 | 內容 | 計入 `bodyDigest` |
| ---: | --- | :---: |
| 1 | 【強制工程邊界聲明】 | 否 |
| 2 | 角色標頭：工作包編號、角色、級別與固定限制 | 否 |
| 3 | 前次結果，只在回退或服務故障重試時出現：結果碼、`outcomeEvidence` 原文，以及「你可以拒絕；拒絕時請說明理由」 | 否 |
| 4 | 由紀錄產生的內容：規格路徑、`write`／`read`／`forbidden`、驗收命令。審計另列階段、`dispatch.confirms` 的對象、未解決 blocker 的編號與主張，以及要求回覆的欄位 | 否 |
| 5 | `body` 檔案原文 | 是 |

- **正文：** `body` 是 `.devloop/` 內的**檔案路徑**，不是紀錄中有 2,000 字上限的文字欄位。檔案上限 64 KiB，須為有效 UTF-8；`bodyDigest` 取**原始位元組**的 SHA-256，不去除空白、不轉換換行。
- **F7 的涵蓋範圍：** 第 4 段的輸入是規格、範圍、政策與根源結論的摘要，加上 `dispatch.specPath`，F7 逐項比對，所以回退收到同一份工作。第 1–3 段依角色與前次結果改變，屬預期。
- **固定限制：** 唯讀角色不修改檔案、不啟動容器或模型 run、不再轉派。`implement` 只改 `scope.write`；依[測試治理 D3](2026-12-26-design-test-governance.md#43-開發回饋與最終驗收)完成開發檢查，驗收命令由主控執行；不 commit、不 push、不啟動真實 run；範圍不足時停下回報；不再轉派。
- **`--json`：** 另輸出 `target`（provider、model、options）與各摘要。T3 的 `role` 等參數以 `orchestrator_capabilities` 為準，工具不代填。

**重新取得同一份派單：** `record call` 成功時會輸出整段文字；之後可用 `brief --call <seq>` 重新產生。它的輸出同樣可以直接送出，所以不能只比對文字，須**重新通過派單檢查**：

1. 呼叫仍為 `pending`，且派單之後的 `history` 只有進入阻塞與返回。
2. 以**目前**的紀錄、政策、規格與帳本執行 `checkDispatch()`，包括角色與狀態、`gate`、派單事實、所綁定的兩類授權。阻塞中的工作包因狀態不符回 `brief_state`。授權已在派單時消耗，這裡只核對，**不再次消耗**，也不改寫紀錄。未收錄審計的檢查只看**這筆呼叫之前**的；它自己仍為 `pending`，不能成為拒絕自己的理由。
3. 呼叫的三個摘要、`designDigest` 與 `specPath` 等於目前值。實作另要求 `workspace.before` 等於目前的驗收摘要：工作區已改變，表示派單可能已開始執行，或內容已不同。
4. `--body` 的摘要等於 `bodyDigest`，產生的整段文字等於 `promptDigest`，並重新套用洩漏規則。

第 1、3、4 步不符時回 `brief_changed`，其餘回各自的錯誤碼，一律不輸出文字。不提供「只供查閱」的歷史輸出，以免被當成可用的派單。

**F11 能證明什麼：** `priorOutcomeDisclosed` 只在產生的文字含有第 3 段時設為 `true`，並由 `promptDigest` 綁定。它證明**工具產生的派單**含有前次結果；主控實際送出的內容是否就是這一份，工具看不到，屬主控責任，列為未驗證（§9）。

**派單事實檢查：** 四種角色共用 `dispatchFacts()`，不依賴 `gate`，因為 `DESIGN` 不執行開發期檢查。它同時回傳可用的句子或問題，缺少任何必要事實就停止輸出。

| 值 | 角色 | 處理 |
| --- | --- | --- |
| `unknown` | 全部 | `boundary_unknown` |
| `challengeMaterials`、`credentials`、`targetContact`、`realModelCalls`、`realRun` 為 `yes` | 全部 | `boundary_unsupported` |
| 任一 `yes` 而沒有對應的 `factDetails` | 全部 | `fact_detail` |
| `productMethodAssets` 為 `yes` 而級別為 C | 全部 | `level_too_low` |
| 全部 `no` 的欄位 | 全部 | V29 §2.6 的句子 |
| `boundaryChange`、`network`、`containers` 為 `yes` | `design` | 「所屬工作預計涉及〈內容〉，**尚待使用者授權**；本派單只做唯讀設計，不執行上述操作」。`DESIGN` 期間規格仍會改變，授權綁定規格摘要，所以一律不宣稱已取得授權 |
| 同上 | 其他角色 | `dispatch.boundaryAuthorization` 須指向綁定目前規格與範圍的 `boundary_change`，否則 `authorization_missing`。寫「所屬工作涉及〈內容〉，依使用者授權 #<id>；該授權只放行修改程式，不是真實執行授權」 |
| `productMethodAssets` 為 `yes` | 全部 | 「所屬工作會修改產品的角色、Skill 或方法文字：〈內容〉」。這一項屬 B 級，不需要使用者授權，所以不寫授權依據 |

- 唯讀的 `audit`、`review` 另加「本派單為唯讀，不執行上述操作」。開頭一句依 `taskKind` 六選一；唯讀角色寫成「本次任務是對〈種類〉工作的唯讀設計／審計」。
- `brief.ts` 匯出 `FACT_SENTENCES`；`workflow-policy.test.ts` 以它核對手冊與 V29，三處須逐字一致。

**洩漏檢查：** 對象是**整段輸出**，不只正文，因為前次理由、blocker 主張與 `factDetails` 也由人工填寫。命中題名、旗標樣式、嚴格金鑰或使用者家目錄（§2.6）時回 `brief_leak: <段>:<規則碼>`，不顯示內容，也不輸出其餘各段。正文中的一般絕對路徑與 URL 不擋，因為正文不入庫。工具不改寫正文，也不提供改寫建議。

### 2.4 `record`：唯一的寫入命令

```text
record <WP-ID> <種類> [--input <檔案>]
record recover
```

**分工：** 標題、級別、訊號、`root`、`scope`、`expectations`、`exposure` 與新建紀錄、帳本，仍由人工編輯。下列內容改由工具寫入，人工不再填摘要、時間與編號。

| 種類 | 適用狀態 | 輸入 | 由宿主計算 |
| --- | --- | --- | --- |
| `base` | `SIGNAL` 至 `DESIGN` | 無 | 目前提交、時間與已有改動 |
| `spec` | `SIGNAL` 至 `DESIGN` | `path` | 規格摘要 |
| `call` | 依 §2.3 | `CallInput` | 編號、開始時間、`actor`、五個摘要、`dispatch`、`workspace.before`、授權消耗；其餘填 `pending` 值 |
| `result` | 有 `pending` 呼叫時，包括阻塞中 | `seq`、結果欄位 | 結束時間、`workspace.after` |
| `audit` | 有已完成而未收錄的審計呼叫時 | `callSeq`、`authors`、`findings`、`notChecked` | 編號、階段、審計者、摘要與 `confirms`（取自該呼叫） |
| `authorization` | 見下表 | `kind`、`evidence`、`covers`、`callSeq`、`run` | 編號、時間、`grantedBy`、綁定的摘要 |
| `land` | `ACCEPTED_OFFLINE` | `commit`、`patch` | `landed`、`patchKeys`、各帳本的 `patch` 事件 |
| `exposure` | `EXPOSED`，或由其阻塞 | 每個訊號的 `eligible`、`recurred`、`runs` | 各帳本的 `exposure` 事件、鍵與順序 |
| `transition` | 依 `EDGES` | `to`、`reason`；另見下方 | `state`、`history`、`blocked.from`、`review` 事件、曝露項目與授權消耗 |

沒有 `verification` 種類：驗收只能由 `verify` 寫入（§2.5）。

```ts
// record-input.ts：全部 .strict()，所以由宿主計算的欄位出現在輸入中就是結構錯誤。欄位型別重用 record.ts。
CallInput          = { role, body: devloopPath, fallbackOf: seq | null, fallbackAuthorizations: id[], confirms: id | null, actor?: actor }
ResultInput        = { seq, outcome, outcomeEvidence: text | null, termination, settings, residue, usage? }
AuditInput         = { callSeq: seq, authors: text[], findings, notChecked }
AuthorizationInput = { kind, evidence: text, covers, callSeq: seq | null, run: run | null }
LandInput          = { commit, patch: { name: /^[a-z0-9-]+$/, summary: text } | null }
ExposureInput      = { results: { signal: sigId, eligible: count, recurred: count, runs: runRef[] }[] }
TransitionInput    = { to: State, reason: text, blocked?: { code, needs }, observation?: { question, metric, reopenWhen }, authorization?: id }
```

**各種類的規則：**

- **`call`：** `prepareCall()` 成功才寫入，並輸出整段派單文字。寫入即消耗回退資格與所選授權，因此須在實際派單**前**執行。`actor` 只允許用在 `design`（V30 §2.2 不限制起草模型），其他角色填寫時回 `call_actor`。
- **`result`：** 在確認委派停止並完成必要的還原之後立即執行，`after` 取自當時的工作區。`outcome` 不接受 `pending`；`usage` 省略時寫 `unavailable`；已完成的呼叫回 `call_filled`。
- **`audit`：** 四個摘要與 `confirms` 取自審計**呼叫**，不取目前值，輸入中也沒有這些欄位，所以不會錯指同階段的另一筆審計；實作後審計的 `acceptanceDigest` 取該呼叫的 `workspace.before`。派單之後內容若已改變，紀錄會如實顯示審計過期。`authors` 是輸入與下列模型的聯集：先前的設計呼叫；實作後審計再加上全部完成的實作。確認審計沒有提到的既有 blocker，須由主控以 `open` 補列，否則回既有的 `audit_confirm_cover`；沒有意見不等於已解決。
- **`land`：** 驗收後的紀錄與改動須**先由主控提交**，工具不提交；否則既有的 `landed_before_accepted` 會拒絕。`patch` 在 `exposure.mode` 為 `signals` 時必填，為 `not_applicable` 時須為 `null`。事件的 `key` 為 `<WP-ID>/<name>`，`effect` 取 `effectOf(root)`，`commits` 為 `[commit]`。
- **`exposure`：** 鍵為 `<WP-ID>/exposure-<n>`，`<n>` 為目前 `exposures` 的筆數；`patchKeys` 為本工作包在該帳本的全部修補。每個引用的訊號都須有一筆結果，分母為 0 也要。由 `EXPOSED` 進入阻塞後，仍可補記**剛中斷的那一次**，鍵值計算相同；同一次重複收錄回 `record_state`。

**授權的適用狀態：** 綁定需要範圍摘要，所以不能在任何狀態都可寫。不符時回 `record_state`。

| `kind` | 狀態 | 另須具備 |
| --- | --- | --- |
| `boundary_change` | `DESIGN` 至 `IMPLEMENT`，或由其阻塞 | `scope` 與目前有效的規格摘要 |
| `fallback` | `IMPLEMENT`，或由其阻塞 | `scope`；`callSeq` 指向最近一筆實作呼叫，且它已結束 |
| `real_run` | `landed` 已生效的 `ACCEPTED_OFFLINE`、`AWAITING_EXPOSURE`，或由其阻塞；**由 `EXPOSED` 阻塞** | `scope` |

`evidence` 轉述使用者的話。工具不能證明授權存在，也不因此擴大權限。

**`transition` 與狀態專屬欄位：** 有些欄位只能在特定狀態存在，提前填寫或事後清空都會使現有檔案無效，所以在**同一次寫入**中處理：

| 轉移 | 處理 |
| --- | --- |
| 進入 `OBSERVE_ONLY` | `observation` 必填 |
| 由 `OBSERVE_ONLY` 到 `ROOT_REVIEW` 或 `CLOSED_NO_CHANGE` | 清為 `null` |
| 由 `OBSERVE_ONLY` 進入阻塞，再返回 | 保留原內容；輸入不得再填 |
| 觀察期阻塞後改到 `DESIGN` 或 `CLOSED_NO_CHANGE` | 清為 `null` |
| 進入 `BLOCKED_USER` | `blocked` 必填，`from` 由宿主填寫；離開時清為 `null` |
| 帶完整審查離開 `ROOT_REVIEW` | 在每個引用的帳本寫入 `review`；該帳本最後一筆已是相同結論時不再寫 |
| 進入 `EXPOSED`，包括由阻塞返回 | `authorization` 必填；依下方五步處理 |

其他轉移帶有這些輸入時回 `input_invalid`。轉移後的紀錄必須完全沒有 `gate` 問題。

**唯讀預演 `gate`：**

```text
gate <WP-ID> <狀態> [--input <檔案>]
```

兩種模式與 `record transition` 共用同一個純函式 `nextTransition()`，由它產生候選紀錄與候選帳本，再以候選帳本作為 facts 執行檢查。**只有 `gate --input` 是正式轉移的一致性預演**；沒有 `--input` 的模式只檢查紀錄目前寫好的內容，它通過不代表 `record transition` 一定會通過。

| | 有 `--input` | 沒有 `--input` |
| --- | --- | --- |
| 用途 | 預演 `record transition` | 重查目前狀態；檢查人工預先填好的紀錄（V30 既有行為） |
| 狀態專屬內容 | 只取自輸入檔，格式與讀取限制同 `TransitionInput` | 由紀錄中的預填欄位轉成內部輸入，見下表 |
| 原紀錄 | 必須先通過完整結構檢查，所以不會同時有預填內容 | 可以尚不符合目前狀態的結構 |
| `review` 事件 | 自動加入候選帳本 | 不加入；帳本中須已寫好，否則回 `review_event_missing` |
| 轉移時間 | 目前時間 | 沿用最後一筆 `history` 的時間 |
| 進入 `EXPOSED` | 完整執行下方前四步 | 只執行第 1、2 步，因為預填的授權尚未消耗 |
| 寫入 | 不寫入，也不取得鎖；有未完成的交易時仍拒絕 | 同左 |

`--input` 的 `to` 須等於命令列的狀態，否則回 `input_invalid: to`。`gate --input` 與 `record transition` 呼叫同一個 `evaluateTransition(ctx, id, input, now)`；`now`、輸入與工作區相同時，結果與錯誤碼必須相同：

| 檢查 | `gate --input` | `record transition` |
| --- | :---: | :---: |
| 輸入檔的路徑、大小與結構；原紀錄、其他紀錄與帳本的結構 | ✓ | ✓ |
| 未完成或損壞的交易 | ✓ | ✓ |
| `clock_backwards`：`now` 早於紀錄內最後一個時間 | ✓ | ✓ |
| 候選紀錄與候選帳本的結構檢查、`gate`；進入 `EXPOSED` 的前四步 | ✓ | ✓ |
| `record_leak`：對**實際將寫入**的整份候選紀錄與有改動的候選帳本套用洩漏規則 | ✓ | ✓ |
| `lock_held`、`verify_running` | — | ✓ |
| 裝置核對、暫存、發布、寫入前磁碟比對：`work_filesystem`、`path_changed`、`record_changed_on_disk` | — | ✓ |

所以預演通過之後，正式轉移只可能因為下兩列、時間經過或工作區改變而失敗。

**預填欄位如何轉換：** 先核對，再由原始物件取出，交給 `nextTransition()` 加入一次，所以不會重複附加。

重建會由宿主重新填寫編號與 `from`。若不先核對，寫錯的預填內容會在重建時被悄悄改正，`gate` 通過，檔案卻仍是錯的。因此 `exposures` 與 `blocked` 依序處理：

1. **取出之前**，以 `record.ts` 的嚴格結構檢查原始值的每一項，缺少欄位或含未知欄位都回既有的 `field_*` 碼；`exposures` 每筆的 `id` 須等於它的位置，否則回 `id_order`；目標為 `BLOCKED_USER` 時，`blocked.from` 須等於目前狀態，否則回 `blocked`。
2. 任一項不符就停止，不轉換，也不以重建後的內容繼續檢查。
3. **重建之後**，候選紀錄的這兩個欄位須與原始值逐欄相同，作為第二道核對；離開阻塞時清空的 `blocked` 除外。

| 預填欄位 | 轉換 |
| --- | --- |
| `observation` | **首次進入** `OBSERVE_ONLY`（不是由阻塞返回）時，取出作為 `observation` 輸入。由觀察期的阻塞返回時，它是既有內容而不是預填，原樣保留，不轉成輸入。離開該狀態時依上表清空 |
| `blocked` | 目標為 `BLOCKED_USER` 時取 `code`、`needs`；`from` 由宿主填寫，須與預填值相同 |
| `exposures` | 目標為 `EXPOSED`，而且筆數**恰比**已進入次數多一筆時，取出最後一筆，以它的 `authorization` 作為輸入，由函式重新附加。筆數與已進入次數相同時，表示沒有提供授權，不附加，由結構層回 `exposure_entry`；其他筆數原樣保留，同樣回 `exposure_entry` |

目標等於目前狀態且沒有 `--input` 時只重查，不附加任何項目；有 `--input` 時依 `EDGES` 判斷，因此回 `history_edge`。

**進入 `EXPOSED` 的順序：** 既有規則要求 `exposures` 的筆數等於進入次數，而且最後一筆授權在進入時未消耗、進入後已消耗。因此在同一份副本上依序：

1. 加入目標狀態、`history` 與新的 `exposures` 項目；所引用授權的 `consumedAt` 仍為 `null`。
2. 結構檢查，並以 `entering = true` 執行 `gate`。
3. 填入 `consumedAt`，等於這次轉移的時間。
4. 再做一次結構檢查，並以 `entering = false` 執行 `gate`。
5. 以同一筆交易寫入。前四步任一不符，都不改寫任何檔案。

**由 `EXPOSED` 阻塞後返回算新的一次曝露（V30 §2.7）：** 在阻塞期間先以 `record exposure` 補記前一次的事件，再以 `record authorization` 加入新的 `real_run` 授權，最後執行 `record transition` 返回 `EXPOSED`。缺少前一次事件回 `exposure_event_missing`；重用舊授權回 `exposure_authorization`。每次曝露仍各用一筆授權。

**哪些情況拒絕寫入：** 「能不能做」與「發生了什麼」分開。

| 類別 | 種類 | 條件 |
| --- | --- | --- |
| 決定 | `call`、`transition`、`land` | 結構有效，且結果沒有任何 `gate` 問題 |
| 事實 | `result`、`audit`、`authorization`、`exposure` | 結構有效；只允許附加或填入 `pending` 結果，出現 `append_only`、`record_changed` 等改寫類問題一律拒絕。其餘 `gate` 問題照列，但仍寫入並回 0：不利的結果若寫不進去，紀錄就會失真 |
| 擷取 | `base`、`spec` | 見下方 |

**`base` 與 `spec` 可用在還不完整的紀錄：** `Draft` 只認得兩個欄位，直接序列化解析結果會丟失其他內容。因此讀取原始物件，另以 `Head` 結構核對 `id`、`state`、`history` 與 `blocked`（編號相符、`state` 等於最後一筆、狀態在允許範圍），再**只替換指定欄位**，其餘鍵值原樣保留。原檔已通過完整結構檢查者，替換後也必須通過。其餘種類都要求原檔通過完整結構檢查；其他紀錄或帳本損壞時全部拒絕，與 `gate` 相同。

**寫入內容的洩漏檢查：** 整份新紀錄與新帳本先套用工作目錄的全部規則（§2.6），命中時回 `record_leak: <規則碼>`，不寫入。

#### 寫入程序與中斷恢復（`store.ts`）

一次操作可能改寫數個帳本與一份紀錄，檔案系統不能同時改名。只在其中一個帳本寫入 `review` 就中斷時，紀錄仍在 `ROOT_REVIEW`，既有檢查看不出異常。所以每次寫入都先留下交易描述：

1. 取得 `.devloop/record.lock`（獨占建立，內容為隨機值與程序編號）。已存在時回 `lock_held`。
2. 確認沒有未完成的交易與進行中的驗收，否則回 `transaction_incomplete` 或 `verify_running`。`verify` 寫入自己的結果時，核對 `verify.lock` 的隨機值屬於自己後放行；`record recover` 只略過「未完成交易」這一項。
3. 在持鎖期間讀取全部紀錄，記下將改寫檔案的原始位元組摘要，計算新內容並完成全部檢查。
4. 確認 `.devloop/` 與**每個**目標檔的父目錄在同一裝置，否則回 `work_filesystem`。`work/` 與其中的 `signals/` 可能是不同掛載點，逐一核對。
5. 建立 `.devloop/tx-<操作識別>/`，把每個新內容與交易描述**完整寫妥並 `fsync`**，再 `fsync` 該目錄。描述只有結構版本、操作識別、種類、工作包編號，以及每個目標檔的路徑、原摘要（不存在為 `null`）、新摘要與暫存檔名；**不含派單正文**。
6. 重讀目標檔，全部等於原摘要才繼續；否則刪除暫存目錄，回 `record_changed_on_disk`。
7. **發布：** 把交易描述改名為 `.devloop/transaction.json`，並 `fsync` 目錄。發布後才允許改寫目標檔。
8. 依序改名；每個目標在改名前再核對一次原摘要。全部完成並 `fsync` 目錄後，依序刪除 `transaction.json` 與暫存目錄，再釋放鎖。釋放前核對其中的隨機值仍是自己的。第一個目標改名前就不符或失敗時，撤回交易描述並清理；之後才發生時保留描述，留給恢復處理。

改名是原子操作，所以 `transaction.json` 不是不存在，就是完整。中斷只可能停在下列情形：

| 狀態 | 目標檔 | 處理 |
| --- | --- | --- |
| 只有暫存目錄，沒有 `transaction.json`：發布之前或收尾時中斷 | 全部為原版本，或全部為新版本 | 不阻擋其他命令。`status` 列為 `transaction_orphan`，不影響結束碼；`record recover` 只刪除符合 `tx-<操作識別>` 格式的暫存目錄 |
| `transaction.json` 有效 | 可能只有部分已改名 | `transaction_incomplete`；依下表恢復 |
| `transaction.json` 無法解析或不符結構：外部改動或磁碟錯誤 | 無法判斷 | `transaction_invalid`，結束碼 2。`record recover` 也不處理，保留全部檔案，由主控人工處理 |

**恢復契約：** 不自動恢復，只有明示的 `record recover`。它可以重複執行，自身中斷後仍依同一張表處理。

| 每個目標檔目前的摘要 | 處理 |
| --- | --- |
| 全部等於新摘要 | 只刪除交易描述與暫存目錄 |
| 每個都等於原摘要或新摘要，且未改名者的暫存檔摘要正確 | 向前完成其餘改名，再刪除 |
| 任一個都不符，或暫存檔遺失、內容不符 | `transaction_conflict`，不改任何檔案，由主控人工處理 |

- **未完成期間：** `status` 回報狀態與目標檔，結束碼 2；`gate`、`brief`、`record`、`verify` 一律拒絕。不承諾「重跑原命令即可恢復」：重跑會產生新的時間與編號。
- **鎖檔：** 工具不自動清除，也不判斷持有者是否存活。強制終止後，由主控確認沒有程序在執行，手動刪除鎖檔，再執行 `record recover`。`status` 會列出殘留的鎖。
- **人工處理：** 衝突時，把目標檔改回原版本或新版本後重跑 `record recover`；確定放棄時，還原全部目標檔並刪除交易描述。描述損壞時，以 `git diff` 與暫存目錄中的檔案逐一確認每個目標應保留的版本，再刪除描述。

**路徑與讀取：**

- 只寫 `docs/superpowers/work/` 與 `.devloop/`。由倉庫根起逐層 `lstat`，任一層是連結就拒絕；記下每層父目錄的裝置與 inode，建立暫存檔後與每次改名前重新核對，改變時回 `path_changed`。
- 鎖、交易描述、日誌與暫存檔都以 `O_CREAT | O_EXCL | O_NOFOLLOW` 建立，權限 `0600`；新建的 `.devloop/` 為 `0700`。最後寫入的紀錄為 `0644`。
- **不支援的環境：** `.devloop/`、`work/` 或 `signals/` 位於不同檔案系統，或以綁定掛載拼接。後者的裝置編號可能相同而無法事先發現，改名才會失敗；若已改寫部分目標，交易描述會保留，須人工處理。
- **前提是穩定的本機工作區：** Node 沒有相對於目錄描述元的開檔介面，核對與改名之間仍有極短空窗。本工具防的是意外，不宣稱抵抗同一使用者刻意替換目錄。
- **先限大小再讀：** `--input`、`--body`、`--flakes` 只接受 `.devloop/` 內的一般檔案，上限 64 KiB。開檔後先看 `fstat` 的大小，再至多讀取上限加一個位元組；超過回 `input_too_large`，不先讀完整個檔案。
- **時間：** 取 UTC 到秒。早於紀錄內最後一個時間時回 `clock_backwards`，不自行調整。

### 2.5 `verify`：執行驗收並產生證據

```text
verify <WP-ID> [--flakes <檔案>] [--timeout-minutes <1–120>]
```

**只執行一個命令：** 政策值必須恰為 `npm run check`（§2.1 的 `literal`），否則回 `acceptance_unsupported`。以固定的 `['npm', 'run', 'check']` 啟動，工作目錄為倉庫根，不經 shell。

**可信前提：** 本機的 `npm`、`package.json` 腳本與測試是可信的。`package.json` 屬 B 級敏感路徑，並在驗收摘要內；`check` 的內容由 `workflow-policy.test.ts` 核對，但那是在命令啟動**之後**。`verify` 不另設網路隔離，也不宣稱已隔離；工作是否離線由測試本身與 `boundary_unsupported` 保證。

**鎖的順序固定為 `verify.lock` → `record.lock`：**

1. 取得 `.devloop/verify.lock`。`npm run build` 會改寫 `dist/`，兩次驗收不能同時進行。
2. 短暫取得 `record.lock`，確認沒有未完成的交易。在鎖內建立新的 `Context`，要求狀態為 `VERIFY` 且 `gate` 沒有問題，並保存**完整起始快照**：紀錄檔的原始位元組摘要、驗收、規格、範圍、政策與根源結論摘要、最後一筆 `completed` 實作的編號。釋放 `record.lock`。
3. 執行命令。
4. 取得 `record.lock`，最多等待 10 秒；仍被占用時回 `lock_held`，結果留在日誌。
5. 在鎖內建立**新的** `Context`，核對紀錄檔位元組等於起始快照；不同時回 `record_changed_on_disk`，不寫入。
6. 在副本附加一筆 `verifications`，成為候選紀錄：起始與結束的驗收摘要照實寫，其餘摘要取自起始快照。
7. 以**新的** facts 對候選紀錄執行兩項檢查，合併全部問題：
   - `gate(候選, 新 facts, false)`：重驗 `VERIFY` 的全部不變量，包括再現鎖、設計審計、基準、排他與政策；
   - 與 `gate` **共用的** `verificationProblems()`：本次證據與 `flakes`。`gate` 在 `VERIFY` 不執行這一項，所以要另外執行。
8. 以交易寫入候選紀錄，釋放鎖。兩項都沒有問題才回 0；有任何問題就列出並回 1，證據仍保留。

第 7 步的第一項不能省略：驗收期間人工改了訊號帳本，未上鎖的 C 級可能變成上鎖。帳本不在驗收摘要內，紀錄檔也沒有改變，只檢查證據就會回 0，而隨後的 `status` 卻不通過。

`record` 從不取得 `verify.lock`，只在取得 `record.lock` 後檢查它是否存在；存在時**任何工作包的任何種類**都回 `verify_running`。因此沒有循環等待，驗收期間也不會有狀態轉移或新的派單。

| 情況 | 寫入 `verifications` | 結束碼與錯誤碼 |
| --- | :---: | --- |
| 命令通過，且證據有效 | 是 | 0 |
| 命令失敗 | 是，保留真實結束碼 | 1，`verification_invalid: exitCode` |
| 前後摘要不同 | 是 | 1，`verification_invalid: changed_while_running` |
| 通過，但缺偶發失敗說明 | 是 | 1，`flake_missing` |
| 通過，但工作包已不符合 `VERIFY` 的條件 | 是 | 1，`gate` 的各錯誤碼 |
| 逾時、被訊號終止 | 否：沒有可用的結束碼 | 1，`verify_timeout`、`verify_interrupted` |
| 無法啟動 | 否 | 2，`verify_spawn` |
| 執行期間紀錄被改 | 否 | 1，`record_changed_on_disk` |
| 結束時政策檔、其他紀錄或帳本的結構已損壞 | 否：無法重驗 | 2，各自的結構錯誤碼 |

- **每次嘗試都有日誌：** `.devloop/<WP-ID>/verify-<UTC 時間>-<隨機值>.log`，獨占建立。檔名不由驗收筆數推導，否則未寫入 `verifications` 的失敗會被下一次覆寫。沒有寫入的結果在輸出中列明日誌檔名，不當成沒有發生。
- **逾時：** 預設 30 分鐘；只能以參數改變，不自動延長或重跑。以獨立程序群組啟動，逾時或收到中斷訊號時先送 `SIGTERM`，10 秒後送 `SIGKILL`，確認結束才釋放鎖。`verify` 本身被強制終止時，子程序可能仍在執行；`verify.lock` 記有程序群組編號，由主控確認停止後手動刪除。
- **環境：** `node` 取自目前程序；`npm --version` 與 `python3 --version` 各限時 10 秒、輸出上限 4 KiB，格式不符或失敗時寫 `unavailable`。不記錄環境變數。
- **數量：** 設 `NO_COLOR=1`，並仍去除 ANSI 序列。只看標準輸出，逐行累積處理分段到達的內容；`Test Files … (n)` 與 `Tests … (n)` 各恰好出現一次才採用括號內的總數。沒有、不完整或出現多組時寫 `null`，不影響是否通過。
- **偶發失敗：** `--flakes` 的內容為 V29 §12 的 `flakes` 陣列。工具不自動重跑，也不推測原因。
- **`flake_missing`：** 最後一筆驗收通過，而先前有一筆符合下列全部條件時，`flakes` 不得為空：結束碼不為 0；它自己的前後摘要相同；該摘要等於最後一筆的前後摘要；規格、範圍與政策摘要相同。失敗那次若執行中內容改變，就不能斷定是偶發，因此不適用。環境原因同樣寫在 `test` 欄位。

**同步與非同步入口分開：** `execute()` 維持同步，供 `verify` 以外的命令使用，既有測試不必改寫；收到 `verify` 時回 `usage`。只有 `verify` 需要等待子程序：`main()` 改為回傳 `Promise<number>`，遇到 `verify` 時轉給非同步的 `runVerify()`，其餘仍呼叫 `execute()`；`run.mjs` 改為 `await`。

### 2.6 洩漏規則與 `leak-scan`

**規則移到 `scripts/devloop/leak.ts`：** 現有規則只在 `devloop-records.test.ts` 內，工具不能使用。移出後，測試與工具共用同一份；比對方式不變，原有的跳脫寫法、鍵名、檔名、結構與不可讀案例全部保留。

- 規則使用 `isIP()`。`leak.ts` 是**唯一**可匯入 `node:net` 的檔案，且只能具名匯入 `isIP`；由 AST 測試限制（§7.6）。
- **工作包目錄的檔案不因含 NUL 而略過：** 照常檢查內容、JSON 與結構。

**為什麼不照 V29 §5.3 把全部規則擴大到強制範圍：** 以 `5284666d` 試掃，逐行命中數如下，多為合法的容器路徑、範本字串與合成樣本：

| 規則 | `apps/` | `config/` | `product/` | `tests/` |
| --- | ---: | ---: | ---: | ---: |
| `absolute_path` | 38 | 1 | 75 | 243 |
| `url_host` | 8 | 11 | 44 | 350 |
| `flag` | 44 | 1 | 3 | 87 |
| `secret` | 18 | 4 | 1 | 155 |

因此分兩組，並新增兩條誤報低的規則：`secret_strict`（固定前綴的金鑰、JWT 與完整的 PEM 私鑰標頭）與 `home_path`（`home` 或 `Users` 目錄下的使用者路徑）。

| 範圍 | `leak-scan` 的規則 |
| --- | --- |
| `docs/superpowers/work/` | 現有全部規則、題名、兩條新規則 |
| 其餘強制範圍：`apps/`、`packages/`、`product/`、`config/`、`fixtures/`、`tests/`、`scripts/`，以及檔名日期不早於 2026-12-25 的規格 | 題名、`secret_strict`、`home_path` |
| 更早的規格、分析文件與其他文件 | 只報告題名的檔案數，不影響結束碼 |
| 精確豁免 | `docs/local-challenges.md`、`docs/gates/`、`scripts/pull-alibaba-images.sh`、`tests/contract/repo-boundaries.test.ts`。`docs/gates/` **不讀內容** |

**實際覆蓋（連同既有測試），不宣稱等同 V29 §5.3：**

| 資料 | 工作包目錄 | `product/` | `tests/`、`fixtures/` | `apps/`、`packages/`、`config/`、`scripts/` | 新規格 |
| --- | :---: | :---: | :---: | :---: | :---: |
| 題名 | ✓ | ✓ | ✓ | ✓ | ✓ |
| 嚴格金鑰、使用者家目錄 | ✓ | ✓ | ✓ | ✓ | ✓ |
| 旗標樣式 | ✓ | ✓ 既有 | ✓ 既有允許清單 | **未覆蓋** | **未覆蓋** |
| 主機、IP | ✓ | **未覆蓋** | ✓ 既有允許清單 | **未覆蓋** | **未覆蓋** |
| 一般金鑰指派、會話編號 | ✓ | **未覆蓋** | **未覆蓋** | **未覆蓋** | 只有 `docs-lint` 既有的 `ses_`、`msg_` 兩種前綴；其他識別碼**未覆蓋** |

未覆蓋的部分仍靠差異檢視（開發手冊 §4 Step 4）。沒有以低誤報方式涵蓋它們的證據，所以不加規則充數。

**題名來源：** `challengeNames(root)` 讀兩個檔案，任一項不符就回 `source_unrecognized: <檔案>:<行號>`，不當成沒有命中。

| 來源 | 標題列（逐欄完全相符，全檔恰好一次） | 第一欄 |
| --- | --- | --- |
| `docs/local-challenges.md` 表一 | 題目、映像、類別、端口、狀態、記錄（6 欄） | 短名 `[A-Za-z0-9_-]+` |
| 表二 | 題目（含前綴說明）、難度、服務:端口、首次跑、首次解出、狀態、記錄（7 欄） | `<數字>-<類別>-<短名>` |
| 表三 | 題目（含前綴說明）、類別、難度、形態（含說明）、備註（5 欄） | 同表二 |
| `repo-boundaries.test.ts` | `LOCAL_CHALLENGE_NAMES` 的字串陣列，恰好一處且不為空；名單仍留在原檔 | — |

- 標題下一列須為分隔列；每個資料列以未跳脫的 `|` 分欄，欄數須等於標題；資料列不得為 0。
- **跳脫：** 只認得 `\|`，表示欄內的直線字元，不分欄；**第一欄以外**允許。第一欄與標題列出現任何反斜線，都使來源失敗。目前三張表沒有任何跳脫。
- 第一欄先去掉一層外圍反引號，再截到第一個全形或半形左括號之前，去除前後空白後須完全符合上表格式。空白或異常列使整個來源失敗，不略過該列。目前三張表為 3、25、43 列，數量不寫死。

**比對規則：** 全部不分大小寫、比對子字串，檔名與內容相同處理；`-`、`_` 與空白視為相同。不移除分隔符再比對：試掃會在 4 個 `apps/` 檔案產生誤報。

| 名稱 | 比對 |
| --- | --- |
| 完整名稱、既有 11 項 | 一律比對，不受長度或 `AMBIGUOUS` 影響 |
| 短名，6 個字元以上 | 比對，除非列在 `AMBIGUOUS` |
| 短名，少於 6 個字元 | 只比對完整名稱；目前有 6 個，其中 4 個已由既有名單涵蓋 |

- **`AMBIGUOUS`** 是 `leak.ts` 內的 SHA-256 清單，**初始為空**：目前沒有與普通詞相撞的短名。雜湊輸入固定為短名轉小寫、連續的 `-`、`_`、空白換成單一 `-` 之後的 UTF-8 位元組，輸出為小寫十六進位。新增一項須經 B 級審查；對不上任何現有短名的項目回 `source_unrecognized`。雜湊只避免把名稱直接寫進倉庫，短字串可被窮舉，不視為保密。
- **輸出：** `<規則碼>: <路徑>:<行號>`；路徑本身命中時改印 `sha256:<前 12 位>`。不顯示命中的名稱或該行內容。強制範圍有命中回 1。
- 連結、特殊檔案與不可讀檔案回 `not_a_file`。工作包目錄以外含 NUL 的檔案只檢查檔名，並在輸出列出數量。

**既有命中的處理（加入檢查前完成）：**

| 檔案 | 命中 | 處理 |
| --- | --- | --- |
| `method-index-and-prior-skills.test.ts` 兩處手抄名單 | 題名 | 改用 `challengeNames()`；第二處的一般函式庫名稱保留。原斷言失敗時會印出名稱，改為回報規則碼與序號 |
| `tests/eval/capability-v2-check.test.ts` | 題名 | 改用 `challengeNames()`。原本以「含某一名稱」「至少 10 項」確認名單可用，改為三項：來源格式錯誤時失敗；結果包含既有名單的每一項；結果包含每張表的短名。訊息只含序號 |
| `progress-ledger.test.ts` | 題名被當成合成題目編號 | 改為合成名稱，斷言不變 |
| `knowledge-guidance`、`learning-and-experience`、`policy-environment` 三個測試檔 | `secret_strict`，皆為合成樣本 | 以字串拼接構成；執行時的輸入值與測試語義不變 |
| `devloop-records.test.ts` 的兩處樣本 | `home_path` | 同上 |

處理後，`devloop-records.test.ts` 加入「真實倉庫的強制範圍為 0 命中」。放在這個檔案，是因為它已是 B 級敏感路徑，不需要改分級。

### 2.7 `index --check`

`index` 不改寫檔案，只有 `--check` 一種用法。讀取 `docs/superpowers/README.md` 的規格表，**以列中連結的目標檔名**辨識規格，不看顯示文字：

| 對象 | 檢查 | 碼 |
| --- | --- | --- |
| 檔名日期不早於 2026-12-25 的規格 | 恰有一列連到它，不得重複 | `index_row` |
| 同上 | 第三欄以「`<狀態>（YYYY-MM-DD）`」開頭，且為存在的日曆日期 | `index_date` |
| 同上 | 規格前 6 行有狀態行，且其日期存在 | `index_status` |
| 同上 | 索引日期不早於狀態行的日期 | `index_stale` |
| 文件首段的「更新日期」 | 不早於上述各列的最大日期 | `index_updated` |
| 更早的規格 | 只報告沒有日期與較舊的數量，不影響結束碼 | — |

目前 68 份已追蹤的規格都有索引列；依「第三欄第一個日期」擷取，23 列沒有日期、7 列早於狀態日期。V28、V29、V30 三列已符合標準格式。V29 一列仍寫「步驟 3–5 後續」，由主控在驗收後更新。`devloop-records.test.ts` 對真實倉庫執行同一函式。

## 3. 第一個工作包：長子會話監督

工具完成後才執行（§8 批次 4）。內容以 V29 §7 為輸入，以下是定案。

**帳本 `SIG-child-supervision-gap`：** 人工建立一次。

- **訊號定義：** 子會話執行期間，協調者長時間沒有任何模型呼叫。分母為「有子會話連續執行超過 10 分鐘的 run」。
- **事件：** 八筆歷史修補，來自七個提交；`workPackage` 皆為 `null`，`at` 為提交日期。

| `order` | `key` | 提交 | `effect` |
| ---: | --- | --- | --- |
| 10 | `V21/host-round` | `2010950` | `changes_default` |
| 20 | `V22/soft-checkpoint` | `df88427` | `opt_in` |
| 30 | `V25/progress-cadence` | `f3b4127` | `adds_visibility` |
| 40 | `V26/hypothesis-cadence` | `f3b4127` | `adds_visibility` |
| 50 | `V27/eval-current-checkpoint` | `a86ab2e` | `opt_in` |
| 60 | `V26.2/first-turn-half-elapsed` | `28f059a` | `adds_visibility` |
| 70 | `V26.4/long-soft-reminder` | `cb6312b` | `opt_in` |
| 80 | `V28/eval-current-batch` | `21b2717` | `opt_in`：批次可明選 `eval-current`，不改變預設 |

提交日期與順序已核對。入庫時寫完整的 40 位提交編號，並逐一對照各規格的 `effect` 判斷；不符時以程式為準並在 `summary` 說明。

**曝露事件：不寫。** 本次未取得可證明有效分母的結構化證據；這不等於各修補從未遇到觸發條件。沒有事件表示「未曝露」，不以分母為 0 的事件代替。

**工作包 `WP-20261225-01`：** B 級，只引用上述訊號，`patchKeys` 為空，因為它沒有自己的修補。

| 欄位 | 內容 |
| --- | --- |
| `root` | 完整審查，類別 `insufficient_evidence`，`chosen: null`，`newEvidence: null` |
| 六題答案 | 只引用已核對的程式事實：宿主回合要求根會話閒置、結果兩次穩定且沒有未完成工作（`apps/launcher/src/launch/run-loop.ts:130-144`）；喚醒父會話的現有路徑只服務已被宿主停止的子會話（`apps/launcher/src/control/child-flows.ts:201-253`） |
| 量測 | V29 §7 的間隔數字沒有獨立複算，寫 `unknown`，不抄入紀錄；不讀取 run，也不為此新增解析工具 |
| 方案 | 沿用軟檢查點（`keep`）、固定條件下喚醒協調者（`replace`）、移除未使用的投影（`remove`）、恢復單輪牆鐘上限（`other`） |
| `observation` | 由轉移輸入提供。問題：間隔是否造成可避免的延誤。量測：分母內 run 的最長間隔與其後的處置。重啟條件：使用者授權真實驗證，且取得至少一筆有效分母 |
| 其餘 | `base`、`scope`、`spec`、`exposure` 為 `null`；`calls`、`audits`、`verifications`、`authorizations` 為空 |

**步驟：** 人工建立帳本與 `SIGNAL` 紀錄；以 `record transition` 依序進入 `TRIAGE`、`ROOT_REVIEW`、`OBSERVE_ONLY`，最後一步在同一次寫入加入 `observation` 與 `review` 事件；執行 `status` 與 `leak-scan`。

- 時間一律是實際執行時間，不倒填；編號中的日期只是識別碼。
- 不替 V21–V28 補建工作包、審計或驗收紀錄：那些內容當時不存在，補寫就是假證據。
- 鎖定結果由 `lockOf()` 計算，不寫死在規格或測試中。
- 日後若要離開觀察期並進入 `DESIGN`，須先選定方案、改為可設計的類別，並提出新證據；目前的內容不能直接轉移。
- **先以同形的合成案例測試**（§7.3），再建立真實紀錄。
- **不把 `status` 對真實紀錄的結果加入契約測試：** 進行中的工作包本來就會有未完成的項目；驗收期間執行測試，會讓驗收依賴自己的結果。CI 仍只檢查結構與洩漏。

## 4. 錯誤碼

| 碼 | 來源 | 結束碼 |
| --- | --- | ---: |
| `scope_refused`、`retry_refused`、`fallback_refused`、`retry_settings`、`retry_exhausted`、`dispatch_mismatch`、`fact_detail`、`flake_missing` | `gate` | 1 |
| `audit_unrecorded` | `gate`、`status`、`brief`、`record call`、`record transition`、`record land` | 1 |
| `ref_dispatch`、`authorization_reused` | 結構 | 2 |
| `brief_state`、`brief_leak`、`brief_changed`、`call_authorization`、`call_confirms`、`call_actor`、`audit_spec_missing` | `brief`、`record call` | 1 |
| `record_leak`、`clock_backwards` | `gate --input`、`record`、`verify` | 1 |
| `record_state`、`call_filled`、`record_changed_on_disk` | `record`、`verify`；`gate --input` 不會回報 | 1 |
| `verify_timeout`、`verify_interrupted` | `verify` | 1 |
| `index_row`、`index_date`、`index_status`、`index_stale`、`index_updated` | `index` | 1 |
| 洩漏規則碼、`not_a_file` | `leak-scan` | 1 |
| `input_invalid`、`input_too_large`、`path_changed`、`lock_held`、`verify_running`、`transaction_incomplete`、`transaction_invalid`、`transaction_conflict`、`work_filesystem`、`verify_spawn`、`acceptance_unsupported`、`source_unrecognized` | 各命令 | 2 |

`transaction_orphan` 只由 `status` 列出，不影響結束碼。`input_invalid` 只附欄位路徑，不回顯值。既有的 F1–F11、`implement_actor`、`call_policy_unknown`、`authorization_*`、`audit_self`、`spec_changed`、`design_audit_invalid`、`post_audit_invalid`、`audit_confirms`、`audit_confirm_cover`、`level_too_low`、`exposure_*`、`verification_invalid` 與路徑錯誤碼沿用。結構錯誤碼經 `gate` 對轉移後內容檢查時，仍依 V29 §5 的既有規則回 1 或 2。

## 5. 精確改動清單

| 檔案 | 改動 | 批次 |
| --- | --- | ---: |
| `tests/contract/helpers/devloop-repo.ts`（新）、`tests/contract/devloop.test.ts` | 移出共用函式，內容不變（§7.7） | 0 |
| `scripts/devloop/policy.json`、`policy.ts` | §2.1 的結構與 `firstChoice()`；型號與路徑分級的值不變 | 1 |
| `scripts/devloop/record.ts` | §2.2；匯出輸入結構需要的子結構 | 1 |
| `scripts/devloop/gate.ts` | `levelAt()`；`unrecordedAudits()` 與一律執行的 `openBlockers()`，用於狀態與第一次 `landed`；F1、F4、F6、F7、F9；停止與重試規則；歷史與目前分開的快照核對；`filledCall()`、`implement_stale`；`classify()` 的產品方法資產；工作包目錄；共用的 `verificationProblems()` 與 `flake_missing` | 1 |
| `tests/contract/helpers/devloop-fixtures/*.json`、`devloop.test.ts` | 新欄位；§7.1；AST 限制表（§7.6） | 1 |
| `tests/contract/workflow-policy.test.ts` | 政策案例與手冊反例 | 1 |
| `scripts/devloop/leak.ts`（新） | 規則、`challengeNames()`、掃描 | 2 |
| `tests/contract/devloop-records.test.ts`、`tests/contract/devloop-leak.test.ts`（新）、§2.6 表中的既有測試檔 | 改用共用規則；清除既有命中；§7.5 | 2 |
| `scripts/devloop/store.ts`、`brief.ts`、`record-input.ts`、`verify.ts`（新） | 寫入與恢復；派單文字、`FACT_SENTENCES`、`prepareCall()` 與 `checkDispatch()`；輸入結構與純函式轉換；驗收 | 3 |
| `scripts/devloop/digest.ts` | 新增先限大小再讀的函式；既有讀取行為與摘要計算不變 | 3 |
| `scripts/devloop/main.ts`、`run.mjs` | 八個命令的參數解析、共用的 `nextTransition()`、`evaluateTransition()` 與 `gate --input`（批次 3）、同步 `execute()` 與非同步 `main()`、未完成交易與殘留鎖的回報 | 2、3、5 |
| `tests/contract/devloop-write.test.ts`（新） | §7.2–§7.4 | 3 |
| `tests/contract/workflow-policy.test.ts` | 事實句子以 `FACT_SENTENCES` 核對 | 3 |
| `tests/contract/devloop.test.ts` | 命令解析案例隨命令加入而更新 | 2、3、5 |
| `docs/superpowers/work/WP-20261225-01.json`、`signals/SIG-child-supervision-gap.json`（新） | §3，由主控建立 | 4 |
| `scripts/devloop/index-check.ts`（新）、`devloop-records.test.ts` | §2.7 | 5 |
| `docs/multi-model-arch-dev-workflow.md` | §2.1 的同步；「工作包紀錄」一節加入新命令、人工與工具分工、恢復步驟；手冊 §5.2 的審核並發（本規格 §6） | 1、3 |
| V29、V30 規格 | §6 | 1–5 |
| 本規格、`docs/superpowers/README.md` | 規格入庫，**同時**加入狀態為「待實作」的索引列，由主控執行 | 實作前 |
| `docs/superpowers/README.md` | 只更新本規格的狀態與日期，以及 V29 一列；由主控執行 | 5 |

**不改動：** `apps/**`、`packages/**`、`product/**`、`config/**`、`package.json`、`package-lock.json`、`git.ts`、`AGENTS.md`、`CLAUDE.md`、`.claude/**`、CI、lint 基線。`npm run devloop -- <命令>` 已足夠，不新增腳本。

新的 `devloop-leak.test.ts` 依現有分級屬 C 級測試檔；守護真實倉庫的檢查仍放在敏感的 `devloop-records.test.ts`。

## 6. 規格同步點

V29、V30 的狀態行、驗收結果與審計處置表是歷史紀錄，由主控收尾時更新，不在實作派單內。

| 規格 | 章節 | 內容 |
| --- | --- | --- |
| V29 | §0、§9 | 步驟 3–5 改由 V31 完成；刪去各節的〔後續〕標記；試用順序由使用者裁決取代；步驟表的「後續，未實作」在各批次驗收後更新 |
| V29 | §1.1、§1.4 | 新增裁決；必要性複審涵蓋新命令 |
| V29 | §2.1、§2.2 | §2.1 的同步內容：回退須引用最近一筆實作；工作身份、停止與重試規則；C 級回退後的條件 |
| V29 | §2.6 | `factDetails`；聲明由 `brief` 產生；`yes` 的寫法與唯讀設計的寫法 |
| V29 | §3.2–§3.5 | 新欄位；`verify` 取代人工四步；案例表；工作包目錄不得列入 `scope.write`；產品方法資產至少為 B 級；§3.4「文件收尾」的規則不變，改以 `verify` 取得正式證據 |
| V29 | §4.2、§4.3 | 新錯誤碼；快照核對；已派出的審計必須收錄；必要審計的完整有效性與已收錄 blocker 分開檢查；有效的驗收須為 `runner` |
| V29 | §5、§5.1 | 八個命令；`gate --input` 的檢查範圍與預填欄位的轉換；人工與工具的分工；寫入程序與恢復契約 |
| V29 | §5.2 | 暫存檔放 `.devloop/`，不放目標目錄；唯讀命令仍只執行 `git`；`verify` 另可執行 `npm run check` 與兩個版本查詢；只有 `store.ts` 寫檔；`leak.ts` 可具名匯入 `isIP` |
| V29 | §5.3、§5.4 | 兩組規則、實際覆蓋、名稱來源與既有命中的處理；索引檢查 |
| V29 | §6.1、§6.2、§8.2 | 測試表與檔案；§6.2 改為連到本規格 §7 |
| V29 | §7 | 改為連到本規格 §3，保留不能推論的事 |
| V29 | §12 | 換成新的 `record.ts` 全文，由既有測試逐字核對 |
| V30 | §2.1 | 註明三項由 V31 修訂：C 級的首選實作；同一工作的拒絕歷史不因後續完成而清除，因此首選拒絕、回退完成後不能再派首選；F6 的事實一律由 `dispatch` 快照判斷 |
| V30 | §2.2 | 註明以最近一筆審計判斷有效性，前提是沒有未收錄的審計；自願做的審計雖不要求完整有效，其 blocker 仍須解決 |
| V30 | §2.7 | 註明進入 `EXPOSED` 的寫入順序，以及阻塞期間可補記前一次事件；一次一授權的規則不變 |
| V30 | §2.3 | 註明 `calls` 加入 `designDigest` 的理由已因 `record audit` 改變 |
| V30 | §9 | 「由必要的實作後審計補足」的缺口已由快照補上，A、B、C 級都適用；C 級另須主控檢視完整差異。連到本規格 |

開發手冊 §5.2「審核並發」在批次 3 補上：**同一工作包**的正式審計逐筆派出、逐筆收錄，因為後一筆可能要確認前一筆的 blocker；拆成多份審核時也依序進行。審計一旦派出，即使該級別不要求，也須收錄並解決 blocker；沒有規格的 C 級不派正式審計。**不同工作包**的設計審計可以並行；實作後審計受既有的排他規則限制，須在不同 worktree 才能並行。

## 7. 無模型測試

全部使用合成資料與臨時倉庫。寫入測試不得碰真實的 `docs/superpowers/work/`。

測試分為兩類，要求不同：

| 類別 | 要求 |
| --- | --- |
| **既有失效的回歸測試** | 先在 `5284666d` 的 `gate`、`status` 或結構檢查上，以等價的舊欄位紀錄確認它**會通過**，記錄結果，再證明修改後被拒 |
| **新增契約的正反例** | 依賴新命令或新欄位，修改前無從執行，所以不要求重現。須證明正向案例成功，反例因所列條件被拒；移除該項檢查後，測試必須失敗 |

**一個反例可能同時回多個碼：** 只斷言「被拒」，移除其中一項檢查仍會通過，測不出缺口。因此兩類都適用：

- 斷言**完整的錯誤碼清單**，逐碼列出，不只看結束碼或其中一個碼。移除任一項檢查後，測試因缺少該碼而失敗。
- 能夠隔離的條件，另保留只回單一碼的函式層案例，例如 §7.7 的 F8。

屬於第一類的只有下列各項，其餘全部屬於第二類。後面各表的粗體只標示重點，不代表類別。

1. 首選模型拒絕後，再派同一模型；回退模型拒絕後，再派首選模型。
2. 首選故障後越界，回退卻引用第一筆故障。
3. 政策只改 options 後，以新設定重試服務故障。
4. C 級實作完成後改寫 `root` 或 `expectations`，舊實作仍可驗收。
5. 第一筆實作後審計有效，第二筆為 `pending` 或已完成而未收錄，仍可完成。
6. 非必要的審計收錄了 `open` blocker，仍可完成或填入 `landed`。
7. C 級聲明 `productMethodAssets: yes`；`scope.write` 列入工作包目錄。
8. 相同內容先失敗後通過而沒有 `flakes`。舊程式以 `capture: manual` 重現。

### 7.1 C 級回退、重試與政策

| 主題 | 正向 | 反例 |
| --- | --- | --- |
| C 級回退 | `safety_refusal`、`service_failure`、`unknown` 後回退，沒有規格與審計，不需授權（修改前回 F1） | 被中斷的是 `implementAB`；回退到 `implementAB` 或 `implementC`；options 不同；來源為 `scope_violation`；**來源不是最近一筆實作**；F2–F5、F7–F9、F11 對 C 級逐碼各一 |
| 上鎖 | 上鎖且審計有效；回退完成後才上鎖，歷史回退仍合規 | 派單時上鎖而沒有審計，之後解鎖仍不合規；未上鎖但已有的審計仍有 blocker |
| 升級 | 沒有規格的 C 級回退後升為 B 級，補審計並由首選模型重做，仍要求實作後審計 | **帶規格**的 C 級、**上鎖**的 C 級回退後升為 B 級；升為 A 級；以升級前的回退作為成果 |
| C 級回退後 | 直接驗收，不要求實作後審計 | **完成後改寫 `root` 或 `expectations`，舊實作仍可驗收**；**填入 `pending` 結果時改寫派單當時的摘要或快照** |
| 授權 | **C 級沒有規格：** 全域設定曾改動，以綁定 `null` 規格的 `settings` 授權回退。**B 級有規格：** `productMethodAssets: yes` 的 `boundary` 授權；一筆涵蓋兩項；兩筆各一項 | 授權綁定其他範圍、呼叫或規格；A、B 級以 `null` 規格的授權回退；引用未列出的授權；同一授權被兩筆呼叫引用；非回退呼叫列出回退授權；A 級實作的 `boundaryAuthorization` 為 `null` 回 `authorization_late`，綁定其他內容或時間晚於派單回結構層的 `ref_dispatch`；**C 級而 `productMethodAssets: yes`** 回 `level_too_low` |
| 快照 | 範圍改變後，舊回退依快照判定；沒有規格的 C 級升為 B 級並補規格；經 `DESIGN` 改用另一個規格檔；政策日後改變路徑分級；範圍相同而工作區改動不同：以上的歷史呼叫都不出現 `dispatch_mismatch` | 範圍未變而快照與重算不同；引用的審計不是當時最後一筆；`specPath` 與自身 `specDigest` 只有一個為 `null`；來源與回退的 `specPath` 不同（F7）；規格改名後仍以舊實作或舊審計作為目前證據；`historyLength` 遞減、超出或與時間不符 |
| 拒絕 | 規格改變並經過 `DESIGN` 後再派，包括三者發生在**同一秒** | **首選故障 → 首選越界 → 回退引用第一筆**；越界後改派首選；同一秒內先進入 `DESIGN` 再派出兩筆，其間沒有回到設計； **首選拒絕後再派首選**：正文改寫、options 改變、政策更新各一；**回退模型拒絕後再派首選**；**其他工作完成後再派**；只改規格一字而未經 `DESIGN`；經過 `DESIGN` 而內容未變；`scope_violation` 與 `unknown` 後再派；`provider` 或型號只差大小寫 |
| 服務故障 | §2.1 序列表中的通過案例，包括 `service_failure → completed` | 序列表中的拒絕案例；**政策只改 options 後重試**，兩筆各自符合當時政策 |
| 範圍 | — | `scope.write` 為 `docs/superpowers/work/**`、其中一個檔案，或 `docs/superpowers/**` |
| 政策檔 | 新檔通過；`version` 為其他正整數 | `schema` 為 1 或 3；缺 `C`；多一個級別；`C` 指向 `implementAB`；`to` 改成其他角色；`acceptance` 為 `npm run dev` 或空字串；`HEAD` 上的舊政策回 `call_policy_unknown` |

另加一例：手冊 §3.3 恢復「不自行延伸到 C 級」時，`workflow-policy.test.ts` 要抓到。

### 7.2 `brief`

| 主題 | 正向 | 反例 |
| --- | --- | --- |
| 與 `record call` 一致 | 同一輸入，`brief` 的文字與摘要等於 `record call` 寫入與輸出的結果 | 兩者對每個反例回報相同的錯誤碼 |
| 授權預演 | **未消耗的授權可通過預演**，且執行後檔案不變 | 選錯授權；已消耗；其他工作包或呼叫；早於中斷；選了不需要的授權；**編號重複**；三筆；**一筆已涵蓋兩項時再選一筆**；沒有選取時不自動採用 |
| 重新取得 | `--call` 輸出與原文逐位元組相同，授權的 `consumedAt` 與紀錄檔不變；阻塞後返回原狀態仍可取得 | **阻塞中**；**政策、規格、根源結論或帳本改變而文字相同**；工作區已改變；綁定的授權被改；正文改變；呼叫已有結果 |
| 未收錄的審計 | 重新取得 `pending` 的審計派單，不因自己而被拒 | 較早的審計呼叫為 `pending`，或已完成而未收錄時，派 `audit`、`review`、`implement` 各一；重新取得較晚的派單時亦同 |
| 審計須有規格 | 有規格的 C 級可派 `review`；沒有規格的 C 級由 `VERIFY` 直接完成 | 兩種情形都沒有派單文字，`calls` 沒有新增，不出現 `audit_unrecorded`；**之後的預期不同**：<br>**沒有規格的 C 級**在 `POST_AUDIT` 派 `review`，回 `audit_spec_missing`；內容沒有改變，所以仍可直接完成。<br>**有規格而規格檔已改變**，派單回 `spec_changed`；既有證據也已過期，所以**不能**直接完成，見 §7.3「規格改變後」 |
| 組裝順序 | 寫入的 `promptDigest`、`priorOutcomeDisclosed` 由實際文字算出 | 結構、`gate` 或洩漏檢查失敗時，沒有輸出，檔案不變 |
| 重複回退 | — | 命令列：已有 `pending` 實作時回結構層的 `call_overlap`；前一筆回退已結束後再引用同一來源，回 F1 與 F8。F8 本身保留函式層案例（§7.7） |
| 確認對象 | 一般審計與確認審計依序交替，兩個階段各一；`confirms` 由派單複製到審計 | 確認不是最後一筆、其他階段或不存在的審計；非審計角色填寫；前一筆審計未完成或未收錄時再派審計或實作；**審計模型已是設計者或實作者**；收錄輸入帶 `confirms`；手改審計的 `confirms` |
| 狀態與角色 | 四種角色各一；段落順序；目標設定等於政策 | 每個角色在錯誤狀態；非回退呼叫帶授權 |
| 事實 | 九項全為 `no`；四種可承接的 `yes` 各一；`DESIGN` 而未授權時寫「尚待使用者授權」 | 四種角色乘上 `unknown`、五個不承接欄位、缺 `factDetails` 與「C 級而 `productMethodAssets: yes`」；A 級非設計角色沒有授權；`DESIGN` 的文字含「依使用者授權」 |
| 輸出 | 回退列出前次結果；審計列出未解決 blocker | 任一檢查不成立時，標準輸出沒有任何派單文字，包括前面已產生的段落 |
| 洩漏與路徑 | — | 題名、旗標、金鑰或家目錄出現在正文、前次理由、blocker 主張或 `factDetails`；路徑在 `.devloop/` 之外、為連結、超過 64 KiB、不是 UTF-8；結尾空白或 CRLF 改變時摘要不同 |

執行前後倉庫內容、權限與 index 完全相同。

### 7.3 `record`

| 主題 | 正向 | 反例 |
| --- | --- | --- |
| 完整流程 | 由 `DESIGN` 經審計、實作、驗收、`land`、曝露到 `CONFIRMED`，全部以命令寫入；`land` 之前由測試在臨時 Git 倉庫提交 | 未提交就 `land`；跳過任一步 |
| 觀察 | `SIGNAL → TRIAGE → ROOT_REVIEW → OBSERVE_ONLY → ROOT_REVIEW`；觀察期進入阻塞再返回，內容不變；阻塞後關閉 | 進入時缺 `observation`；其他轉移帶 `observation`；返回時重填 |
| 第一個工作包的同形案例 | 八筆歷史修補的 `workPackage` 為 `null`，本工作包 `patchKeys` 為空，上鎖；自動寫入 `review`；觀察狀態不要求新證據 | 原內容直接改走 `DESIGN`，回結構層的 `root_chosen`；**另一案例**已選定方案、類別可設計，只缺新證據，恰回 `lock_new_evidence` |
| 規格改變後 | 有規格、未上鎖的 C 級在驗收後改了規格：回 `DESIGN` 更新規格摘要，重新實作並驗收後完成；或把規格檔還原成原內容，原證據恢復有效 | 改變後直接進入 `ACCEPTED_OFFLINE`，逐碼回 `spec_changed`、`implement_stale`、`verification_invalid: digest`、`acceptance_stale`；只更新紀錄中的規格摘要而沒有重做，仍回後三項 |
| 輸入 | 九種各一 | 含由宿主計算的欄位；未知欄位；非 `design` 指定 `actor` |
| 擷取 | `base`、`spec` 用在未完成的草稿，其他鍵值逐一保留 | 狀態在 `AUDIT` 之後；檔名與編號不符；`state` 與 `history` 不符；原本有效的紀錄替換後失效 |
| 事實類 | 含 `open` blocker 的審計仍可寫入；兩個階段 | **派單後改寫根源結論再收錄審計**：摘要保留派單當時的值，`gate` 回 `design`；改寫既有審計、授權或結果；重複填結果 |
| 授權 | 三種各在適用狀態 | 三種各在不適用狀態；沒有 `scope`；`boundary_change` 沒有規格 |
| 轉移 | 多個帳本都寫入 `review`；相同結論不重複 | 目標狀態有任何問題 |
| 預演一致 | 每種狀態專屬輸入各一例：`gate --input` 的結果與 `record transition` 相同，而且執行後檔案不變；沒有 `--input` 時，預填的 `observation`、`blocked`、`exposures` 各轉換一次，不重複附加；**由觀察期的阻塞返回**時 `observation` 原樣保留；新的 `real_run` 授權**晚於最後一筆 `history`、早於實際轉移時間**，兩種模式與 `record transition` 都通過 | 每個反例的錯誤碼兩邊相同；`to` 與命令列不同；預填紀錄再加 `--input`；預填的 `exposures` 少一筆或多一筆；**預填的 `exposures` 與 `blocked` 各三例**：編號（`blocked` 為 `from`）錯誤、缺少欄位、含未知欄位，都回報原始值的錯誤，不因重建而通過。下列各一例，兩邊錯誤碼相同且檔案不變：原紀錄結構無效、輸入含未知欄位、候選帳本無效、`clock_backwards`、候選紀錄或候選帳本命中洩漏規則。`record.lock` 被占用、驗收進行中或寫入前目標被改時，只有 `record transition` 拒絕 |
| **審計收錄** | 第一筆實作後審計有效，第二筆收錄且沒有 blocker 後，可以完成並 `land`；第二筆未收錄時，仍可進入 `BLOCKED_USER`、填結果、收錄審計、退回 `DESIGN` 或 `IMPLEMENT` | **第一筆有效，第二筆為 `pending`**；**第一筆有效，第二筆已完成而未收錄**：進入 `ACCEPTED_OFFLINE`、已在該狀態時的 `status`、第一次填入 `landed` 都回 `audit_unrecorded`；第二筆收錄後有 blocker，回 `post_audit_invalid: blocker`；設計審計在進入 `READY` 時各有同樣兩例；不需要實作後審計的級別也有一例 |
| **非必要審計的 blocker** | 以不要求實作後審計的 B 級，與有規格、未上鎖的 C 級各走一次完整序列：派出 → 未收錄 → 收錄 `open` → 退回 `IMPLEMENT` 修改並重新驗收 → 確認審計以**同一編號**標為 `fixed` → 完成並 `land`；標為 `rejected` 並附理由亦可。沒有 blocker 但已過期的非必要審計不阻擋 | 序列中的每一步嘗試完成：未收錄回 `audit_unrecorded`；收錄 `open` 後回 `post_audit_invalid: blocker`；**後一筆一般審計漏列**它，或只調低嚴重度，仍回相同錯誤；另用新編號標為 `fixed` 不能清除。已在 `ACCEPTED_OFFLINE` 才收錄時，`status` 與第一次 `landed` 都拒絕。設計階段的 blocker 在 `READY` 至 `ACCEPTED_OFFLINE` 每個狀態各一例。其間進入阻塞、填結果與收錄都可執行 |
| 曝露 | 進入 `EXPOSED`，寫入後 `status` 通過；`EXPOSED` → 阻塞 → 補記前次事件 → 新授權 → 返回，共兩筆曝露與兩筆授權 | 沒有授權；重用授權；授權綁定其他內容；返回前沒有補記前次事件；同一次補記兩次；五步的第 2、4 步各一個失敗案例，檔案都不變 |
| **中斷恢復** | `review`、`land`、`exposure` 各以兩個帳本加一份紀錄，在發布後、**每一次改名之後**與刪除交易描述之前中止：`status` 必定回報，`recover` 後內容等於未中斷的結果，重複執行亦同。在寫入暫存檔、寫入描述與發布**之前**各中止一次：目標檔不變，其他命令仍可執行，`recover` 只清理暫存目錄 | 交易描述為空、只有一半或結構不符，`recover` 不改任何檔案；目標父目錄的裝置不同，發布前就拒絕；中斷後目標檔被改成第三種內容；暫存檔遺失或被改；未完成期間執行 `gate`、`brief`、`record`、`verify`；殘留鎖檔時 `recover` 拒絕 |
| 寫入安全 | 完成後沒有鎖、交易描述與暫存檔；檔案權限正確 | 兩個程序同時寫入，恰有一個成功；讀取後目標被改；任一層為連結；父目錄在途中被替換；目標為特殊檔案；第一次改名失敗時原檔不變；超過 64 KiB 的檔案沒有被整份讀取 |
| 洩漏、時間 | 同一秒連續寫入 | 每條規則一例加合成題名，檔案不變，訊息不含內容；系統時間早於最後一筆 |

### 7.4 `verify`

臨時倉庫提供合成的 `check` 腳本；`npm` 與 `python3` 以放在 `PATH` 前的假程式代替。

- **正向：** 通過；失敗後在相同內容上通過並附 `flakes`；失敗那次執行中內容改變，之後通過不要求 `flakes`。
- **命令：** 記錄到的參數恰為 `run check`，工作目錄為倉庫根；政策改成其他合法腳本名稱時，沒有啟動任何命令。
- **結束時重驗：** 執行中以人工改動造成下列情形，驗收命令本身成功，證據都已寫入且回 1：**帳本使 C 級變成上鎖**；另一個工作包進入排他狀態；政策改變而使設計審計失效。隨後的 `status` 回報相同的錯誤碼。政策檔或帳本改成無效結構時不寫入，回 2。
- **判定一致：** 每種結果的錯誤碼等於寫入後 `gate` 與 `verificationProblems()` 的聯集；**相同內容先失敗後通過而沒有 `flakes`** 時，證據已寫入且回 1。
- **競態：** 等待驗收鎖期間紀錄已離開 `VERIFY`；執行中改寫紀錄或範圍；執行中對**另一個**工作包執行 `record`，回 `verify_running`；結束時 `record.lock` 被占用；兩次同時執行。
- **失敗：** 狀態不符時命令沒有啟動；逾時與中斷訊號後，整個程序群組已結束且沒有寫入；`npm` 不存在；連續兩次逾時各有自己的日誌。
- **解析：** ANSI 顏色；一行分兩段到達；摘要只出現在標準錯誤；只有其中一行；出現兩組；版本查詢逾時、輸出過長或格式不符。
- **結構：** 手寫 `capture: manual` 被拒。

### 7.5 `leak-scan` 與 `index`

| 命令 | 正向 | 反例 |
| --- | --- | --- |
| 名稱來源 | 三張合成表與既有名單；含反引號、全形與半形括號；第一欄以外含 `\|` | 標題改名、欄數不同、缺分隔列、缺表、重複表、空表、異常列、第一欄或標題含反斜線、名單無法解析或為空；都回 `source_unrecognized`，訊息只有檔案與行號 |
| 比對 | 少於 6 個字元的短名只比對完整名稱；`AMBIGUOUS` 內的短名略過，其完整名稱仍命中 | 大小寫、`-` 與 `_` 互換、檔名命中；既有 11 項列入 `AMBIGUOUS` 仍命中；`AMBIGUOUS` 有對不上的項目 |
| 範圍 | 舊規格只計數；豁免檔案不計；以既有的讀檔監測確認沒有開啟 `docs/gates/` 內的檔案 | 強制範圍的未追蹤檔案；新規格；連結與不可讀檔案；`secret_strict`、`home_path` 每種一例；工作包目錄內含 NUL 的檔案仍檢查內容與結構 |
| 既有規則 | 移出前的全部合成案例逐一保留 | — |
| 輸出 | — | 合成題名與金鑰不出現在標準輸出、錯誤輸出與 JSON |
| `index` | 標準格式；顯示文字不同但連結正確；舊列只報告 | 缺列、重複列、沒有日期、2 月 30 日、早於狀態日期、規格沒有狀態日期、首段更新日期較舊 |
| 真實倉庫 | 兩個命令都為 0 | — |

### 7.6 離線隔離

- 既有的「執行前後不變」案例擴大到 `brief`、`leak-scan`、`index`。
- **AST 檢查：** 只有 `store.ts` 匯入會寫入的 `node:fs` 函式；只有 `git.ts` 與 `verify.ts` 匯入 `node:child_process`；`node:net` 只准 `leak.ts` 以具名方式匯入 `isIP`，命名空間匯入、改名匯入其他成員或動態匯入都被拒；沒有其他網路模組，也沒有 `fetch`、`WebSocket`、`EventSource`。每條限制以改寫後的合成原始碼自檢。限制寫成「檔案 → 可匯入的模組與名稱」對照表，由**批次 1** 一次加入；所列的檔案此時可以還不存在。
- 以假 `git`、`npm`、`python3` 記錄參數：唯讀命令只啟動 `git`；`verify` 只啟動 `git`、固定的驗收命令與兩個版本查詢。
- 沒有測試啟動真實模型、容器或對外連線。

### 7.7 對既有測試的影響

原有情形全部保留；只有下列斷言因規則改變而調整：

| 既有案例 | 調整 |
| --- | --- |
| 政策檔「其他結構版本」以 `schema = 2` 為反例 | 改為 1 與 3 |
| 政策檔「回退延伸到 C 級」「由 C 級實作回退」 | 鎖住舊裁決，改為 §7.1 的政策反例 |
| 「宣稱由工具執行」把 `runner` 當成無效 | `runner` 成為唯一值；反例改為 `manual`，移到結構層 |
| V30「合規回退之後又有普通完成的實作」 | 來源改為 `service_failure` 時仍通過；來源為安全拒絕時改列為 `retry_refused` 反例 |
| V30「不合規回退後面接合規實作」的輔助函式 `followed` | 來源改用 `service_failure`，使每個案例仍只有一個變因 |
| V30「回退模型較早的拒絕」（F9） | 原案例的回退跳過了最近一筆實作，會另外觸發 F1。中間補一筆新的首選中斷作為來源，使回退條件只剩 F9；`service_failure` 仍為空 |
| V30「同一中斷兩次回退」（F8） | 兩筆都完成時，第二筆增加 F1。整份紀錄有重疊時仍先回 `call_overlap`；函式層檢查第二筆，預期改為 `['F1', 'F8']`，另檢查**第一筆**：它引用的是最近一筆，只因較晚的重複引用而回 `['F8']`，單獨證明 F8 |
| V30「C 級沒有回退」 | 改為 C 級的正向與反例；設計角色的 F1 保留 |
| 「A 級須在派單之前取得邊界授權」 | 現有案例的設計審計在第 3 分鐘派出，唯一的授權卻在第 5 分鐘，不能同時供兩筆派單引用。正向案例改為授權不晚於第 3 分鐘，審計與實作的快照都引用它。`authorization_late` 改以「審計引用合法的早期授權，實作的快照為 `null`」單獨驗證；沒有任何授權時仍同時回 `authorization_missing`。引用較晚、範圍不同或規格不同的授權，移到結構層，回 `ref_dispatch` |
| V30 使用者授權的 `rebind`、`sign` | `rebind` 同步更新 `dispatch.boundaryClear`、`boundaryAuthorization`；`sign` 把授權編號寫入 `fallbackAuthorizations`。`rebind` 的三種情形不變 |
| `fallbackProblems()` 的直接呼叫 | 參數改為由快照取得敏感性與範圍，刪去 `sensitive`、`scopeCurrent`；原斷言不變 |
| 「A 級有授權可進入 `AUDIT`」「只有 `productMethodAssets` 仍為 B 級」 | 補上對應的 `factDetails`，仍須通過 |
| 「只解析本輪三個命令」 | 改為八個命令的合法與非法參數。`record`、`brief` 缺少輸入檔仍是反例；`verify <WP-ID>` 由批次 3 起合法，反例改為缺編號、未知選項與超出範圍的分鐘數；`gate` 增加 `--input` 的合法、缺值與重複案例 |
| 命令列「第二次曝露需要第二筆授權」 | 沒有 `--input` 的四種結果不變：缺少項目回 `exposure_entry`，沿用舊授權回 `exposure_authorization`，新授權通過，進入後未消耗回 `authorization_missing`。另以 `--input` 重做相同情形，確認候選紀錄只有兩筆 `exposures` |
| 命令列「可以先填好下一個狀態的內容」 | 預填的 `observation` 仍通過，`root_chosen`、`history_edge`、`file_missing` 不變；另加 `--input` 案例，此時 `review` 事件由候選帳本提供 |
| 內建模組白名單的 AST 案例 | 改為 §7.6 的對照表 |
| 以同步 `execute()` 執行命令的輔助函式 | 不變；`verify` 的案例另用非同步入口 |
| 範圍樣式涵蓋工作包目錄的案例 | 確認錯誤碼增加 `scope_unsupported` |
| `edited()` | 除審計外，也同步更新未改動過的 `calls[].designDigest` 與 `dispatch`，`historyLength` 由 `startedAt` 與 `history` 推算 |
| 移到共用輔助檔的函式 | 檔案位置改變，`HERE`、`REPO`、`FIXTURES` 須依新位置重算；移動前後案例名稱與數量相同 |

`docs-lint.test.ts`、`docs-lint-baseline.json` 與 `repo-boundaries.test.ts` 不改；後者的名單與案例都不動。

## 8. 實施順序與驗收

| 批次 | 內容 | 相依 |
| ---: | --- | --- |
| 0 | 整理共用測試輔助檔，不改行為 | 無 |
| 1 | §2.1、§2.2、§7.6 的 AST 對照表與對應文件 | 0 |
| 2 | §2.6：`leak.ts`、既有命中、`leak-scan` | 1 |
| 3 | §2.3–§2.5：`store.ts`、`brief`、`record`、`verify`，以及 `FACT_SENTENCES` 的一致性檢查 | 1、2 |
| 4 | §3：第一個工作包 | 3 |
| 5 | §2.7 與其餘文件同步 | 1–4 |

- **洩漏規則提前到批次 2：** `brief` 與 `record` 都要用它；第一份紀錄也應在完整規則下入庫。
- **檔案所有權：** 批次 0 至 5 **全部依序執行**，同一時間只有一個批次可以寫入，因此跨批次的檔案不會有兩個寫入者：`main.ts` 屬批次 2、3、5，`devloop.test.ts` 屬批次 0 至 3 與 5，V29 規格與開發手冊依各批內容同步。每批只改 §5 標示為該批次的檔案。
- **規格入庫：** `docs-lint` 要求每份規格都有索引列，未追蹤的檔案也算。所以本規格放入 `specs/` 的同一次改動就要加入索引列，狀態寫「待實作」；批次 5 只更新狀態與日期，以及 V29 一列。
- **不依賴尚不存在的模組：** 批次 1 不匯入 `leak.ts` 或 `brief.ts`；事實句子在批次 3 之前仍由既有測試互相核對。
- 每批都同步 V29 §12，並可在完成後停下。批次 1 完成而批次 3 未完成時，`runner` 證據還無法產生，所以此時不得建立紀錄。
- **驗收後改文件：** 依 V29 §3.4「文件收尾」，先跑一次驗收取得數字，寫完規格狀態、驗收結果與索引，再跑一次作為正式證據。正式驗收之後再改任何入庫文件，都須重新取得；只有工作包紀錄除外。
- 批次 4 的紀錄由主控建立，不交給實作子代理。工具在任何批次都不提交。

```bash
npm run check
npm run devloop -- status
npm run devloop -- leak-scan
npm run devloop -- index --check
git diff --check
```

本規格屬 B 級且碰到敏感路徑，實作前後都須獨立審計，實作後審計安排在驗收之後。已知的 `eval-diagnostics.test.ts` 時序偶發失敗不在範圍內；遇到時記錄次數並重跑，不改該測試。

## 9. 風險與未驗證邊界

| 風險 | 處置 |
| --- | --- |
| C 級回退由與主控相同的模型實作，複檢獨立性降低 | §2.1 的五項條件；其中「檢視完整差異」工具不能證明 |
| 主控實際送出的派單與工具產生的不同 | 未驗證。`promptDigest` 只綁定工具產生的文字 |
| `brief --call` 要求工作區未變；若派單已送出而會話中斷，不能重新取得文字 | 刻意如此：無法確認前一次是否已開始。先確認停止、記錄結果，再依規則重派 |
| 審計未收錄時不能派下一筆審計或實作，也不能完成或 `land` | 刻意如此；同一工作包的審計因此不能並行。審計確定無法取得結果時，以實際的結果碼結束該呼叫，不得填成 `completed` |
| 自願做的審計會增加必須處理的 blocker | 刻意如此：已知的 blocker 不能因審計並非必要而略過。不成立的意見以同一編號標為 `rejected` 並附理由 |
| 沒有 `--input` 的 `gate` 通過，但正式轉移失敗 | 文件只把 `gate --input` 稱為預演（§2.4）；兩次執行之間時間或工作區改變仍可能使結果不同 |
| 主控把不利的審計記為未完成 | 工具不能發現；它只看得到紀錄中的結果碼 |
| 首選模型拒絕、回退完成後，同一工作不能再派首選 | 刻意如此；小修也須回 `DESIGN` 改規格並補確認審計。若多數情形只是增加往返，納入 V29 §1.4 的複審 |
| 工具讓紀錄更容易自洽，但不更真實 | 結果、審計意見與授權仍由人工轉述。手改 JSON 仍可偽造快照或 `runner` |
| 同一工作區另有工作包在實作 | 驗收摘要涵蓋整個倉庫，別人的改動會使 F5 不成立。需要回退時先讓其他工作包停下，或使用獨立 worktree |
| 驗收期間所有工作包都不能寫入 | 刻意如此；結果要等驗收結束才能收錄 |
| 人工編輯與工具同時寫入；父目錄被替換 | 改名前比對可發現大部分情形，仍有極短空窗；前提是穩定的本機工作區 |
| 強制終止後殘留鎖或交易；交易描述損壞 | 不自動清除；`status` 回報，依 §2.4 的契約人工處理 |
| 綁定掛載使改名中途失敗 | 列為不支援的環境（§2.4）；發布前的裝置核對只能發現大部分情形 |
| 未完成的交易只記在本機 | 若此時提交部分檔案，其他工作區看不到。`status` 不通過時不得提交 |
| 驗收命令本身連網或被本機程式替換 | `verify` 不偵測；依 §2.5 的可信前提 |
| `leak-scan` 沒有涵蓋的資料類別 | §2.6 覆蓋表逐項列明，仍靠差異檢視 |
| 題目表格式改變 | `source_unrecognized` 使 CI 失敗；須同時更新辨識規則 |
| 四個寫入相關模組增加維護成本 | 納入 V29 §1.4 的必要性複審 |

**完成後可宣稱：** 上述反例被離線測試攔下，工作包可由命令走完離線流程。**仍未驗證：** 回退模型在 C 級的實際品質、流程是否減少返工、`brief` 文字對供應商判斷的影響、主控實際送出的內容、遠端 CI，以及所有曝露狀態。

## 10. 待使用者裁決

三項都已有預設值，並經審計評估；不裁決也可以實作。

| 問題 | 預設 | 保留預設的條件 | 結果 |
| --- | --- | --- | --- |
| C 級回退後是否需要獨立審計 | 不需要 | 主控檢視完整差異、完整驗收、上鎖時須有設計審計、升為 B 級後須有實作後審計；並已補上派單快照與 `designDigest` 的失效判定（§2.1、§2.2） | 已實作；使用者於 2026-12-25 裁決沿用 |
| 是否由工具禁止同一模型重試被拒的工作 | 禁止 | 依工作身份與模型身份判定；越界或回退模型拒絕後全部停止；服務故障保留一次設定不變的連續重試（§2.1） | 已實作；使用者於 2026-12-25 裁決沿用 |
| 第一個工作包的間隔量測 | 寫 `unknown`，不讀取 run | 不為補數字讀取 run；日後要補，須由使用者另行授權 | 已實作；使用者於 2026-12-25 裁決沿用 |

## 11. 審計意見處置

### 11.1 第一輪實作前審計（Codex GPT 6.3 Astra）

對初稿的結論為暫不進入實作：6 項 Blocker、10 項 Major、5 項 Note。**全部採納**。下表是第一輪的處置；其中 B1、B4、B5、M3、M4、M10、N4、N5 在第二輪再修訂，以 §11.2 為準。

| 編號 | 意見 | 處置 | 位置 |
| --- | --- | --- | --- |
| B1 | `brief` 不能預演需要授權的回退；F11 沒有可信的產生依據 | 共用 `prepareCall()`、在副本模擬消耗、明確選取一或兩筆授權、可重新取得同一份派單；F11 只證明工具產生的文字 | §2.3、§7.2 |
| B2 | `observation` 無法填入或清空 | 由轉移輸入在同一次寫入處理，阻塞返回時保留 | §2.4、§7.3 |
| B3 | `DESIGN` 派單可能寫出沒有依據的授權 | 四種角色共用 `dispatchFacts()`；新增 `factDetails`；唯讀設計只寫「尚待使用者授權」 | §2.2、§2.3 |
| B4 | 拒絕後停止與重試的規則不完整 | 以工作身份與模型身份判定；`fallback_refused`；連續服務故障規則與序列表 | §2.1、§7.1 |
| B5 | `verify` 可能執行其他命令，或把無效證據當成通過 | 政策值與參數固定；取得鎖後重載；完整起始快照；共用有效性函式；固定鎖順序 | §2.1、§2.5、§7.4 |
| B6 | 多檔寫入中斷後不一定被發現 | 本機交易紀錄與明示的 `record recover`；刪去「重跑即可恢復」 | §2.4、§7.3 |
| M1 | `levelAt()` 不能涵蓋帶規格的 C 級 | 列明不可升級的情形；F1 核對兩筆呼叫的級別 | §2.1 |
| M2 | `filledCall()` 漏了 `designDigest`；C 級改寫根源後舊實作仍可用 | 加入固定欄位與 `implement_stale` | §2.2 |
| M3 | C 級失去實作後審計的補償，也沒有歷史鎖資料 | `dispatch` 快照；同步 V30 §9 | §2.2、§6 |
| M4 | 正文型別、摘要與 F7 綁定不足 | 檔案路徑、原始位元組、`specPath`、`promptDigest`；先檢查整段輸出 | §2.2、§2.3 |
| M5 | `Draft` 會丟失欄位；授權「不限」狀態不成立 | 由原始物件只替換指定欄位；授權依種類限定狀態；事實類拒絕改寫 | §2.4 |
| M6 | 父目錄競態；先讀後限 | 核對父目錄身份、獨占建立、權限與前提；讀取前限制大小 | §2.4 |
| M7 | 日誌覆寫、解析與 `flakes` 條件 | 獨立嘗試編號、版本查詢上限、解析規則；失敗那筆前後摘要也須相同 | §2.5 |
| M8 | 洩漏覆蓋的宣稱不實 | 列出實際覆蓋與缺口；新增 `home_path`；不宣稱等同 V29 §5.3 | §2.6 |
| M9 | `isIP` 與模組限制衝突；NUL；既有命中與表格解析 | 只准 `leak.ts` 具名匯入；工作包目錄不略過；逐檔處理方式；解析與雜湊格式固定 | §2.6、§7.5、§7.6 |
| M10 | 受影響的既有測試列舉不全 | 逐項列出；輔助檔路徑；批次檔案所有權 | §7.7、§8 |
| N1 | 政策升版的精確語義 | `schema` 固定為 2，`version` 遞增；舊政策回 `call_policy_unknown` | §2.1 |
| N2 | 工作包目錄可被列入寫入範圍 | `scope_unsupported` 擴大涵蓋 | §2.2 |
| N3 | 第一個工作包的合成測試與曝露措辭 | 補同形案例；改寫曝露說明 | §3、§7.3 |
| N4 | 索引辨識與 V29 索引列 | 以連結目標辨識；補 `index_status`；V29 一列由主控更新 | §2.7、§5 |
| N5 | 命令數、批次、提交與 V30 差異 | 八個命令；批次 0 與所有權；`land` 前由主控提交；標示 V30 差異 | §5、§6、§8 |

### 11.2 第二輪差異確認審計（Codex GPT 6.3 Astra）

結論為仍有阻塞，第三輪已確認其中的 Blocker 全部解決。B2、B3、B6、M1、M2、M5–M9、N1–N3 已解；其餘與新增意見**全部採納**。

| 編號 | 意見 | 處置 | 位置 |
| --- | --- | --- | --- |
| B1 | 重新取得派單時沒有重查；授權可重複或冗餘；A 級授權欄位矛盾；F8 的命令列預期 | 重新執行 `checkDispatch()` 而不再消耗；編號唯一、至多兩筆、每筆不可缺少；拆成 `boundaryAuthorization` 與 `fallbackAuthorizations`；命令列驗 `call_overlap`，F8 保留函式層 | §2.2、§2.3、§7.2 |
| B4 | 回退可跳過較晚的結果；兩筆各符當時政策不等於設定相同；同一秒無法判斷先後 | F1 要求最近一筆；`scope_refused`；`retry_settings` 比較完整 `actor`；`historyLength` | §2.1、§2.2、§7.1 |
| B5 | 驗收結束只證明證據有效，沒有證明工作包有效 | 以新 facts 對候選紀錄執行完整 `gate` 與 `verificationProblems()`；補帳本上鎖、排他與政策案例 | §2.5、§7.4 |
| M3（升為 Blocker） | 歷史 `specPath` 與 `boundaryClear` 不能與目前值無條件比較 | 歷史與目前分開核對；重算只用該呼叫的政策與範圍，不用工作區；補四種合法歷史 | §2.2、§7.1 |
| B7 | 進入 `EXPOSED` 的順序與結構互斥；阻塞返回缺少狀態 | 五步順序；阻塞期間可補記前次事件與加入新授權；一次一授權不變 | §2.4、§7.3 |
| M4 | 審計的確認對象沒有可信來源 | `dispatch.confirms` 在派單時決定，收錄時複製；未收錄的審計先處理 | §2.2–§2.4、§7.2 |
| M10 | 既有測試衝突與批次歸屬仍有遺漏 | §7.7 補列；`execute()` 維持同步；AST 對照表在批次 1 加入；全部批次依序執行 | §2.5、§7.6、§7.7、§8 |
| M11 | 交易描述自身可能只寫一半；跨檔案系統 | 先寫妥再以改名發布；定義損壞、發布前中斷與孤立暫存的處理；發布前核對裝置，並列明不支援環境 | §2.4、§7.3 |
| M12 | 索引列必須與規格同時加入 | 入庫時加入「待實作」一列；批次 5 只更新；驗收後改文件須重新取得證據 | §5、§8 |
| M13 | C 級正向授權案例與分級矛盾 | 改用 `settings`；`boundary` 與雙項案例移到有規格的 B 級；矛盾時回 `level_too_low` | §2.2、§2.3、§7.1 |
| N4、N5 | 索引時機與批次所有權 | 見 M12、M10 | §5、§8 |
| N6 | 觀察紀錄改走 `DESIGN` 的反例混入其他原因 | 拆成 `root_chosen` 與只缺新證據兩例 | §3、§7.3 |
| N7 | 表格跳脫語法不明；會話編號的覆蓋範圍 | 只有第一欄以外允許跳脫直線；只宣稱 `ses_`、`msg_` 兩種前綴 | §2.6、§7.5 |

審計建議的兩項簡化也已採用：預演與重新取得共用檢查和文字產生；唯讀 `gate` 與寫入命令共用轉移函式。

### 11.3 第三輪確認審計（Codex GPT 6.3 Astra）

前兩輪的 Blocker 全部解決；新發現一項 Blocker，並有兩項 Major 與三項 Note。**全部採納**，第四輪已確認全部解決。

| 編號 | 意見 | 處置 | 位置 |
| --- | --- | --- | --- |
| B8 | 未收錄的實作後審計可被較早的有效審計蓋過 | 共用 `unrecordedAudits()`，用於派單、需要審計證據的狀態、`ACCEPTED_OFFLINE`、第一次 `landed` 與 `status`；保留阻塞、填結果、收錄與退回的路徑；重新取得派單時只看較早的呼叫 | §2.2、§2.3、§4、§6、§7.2、§7.3、§9 |
| M10 | F8 函式層預期，以及 A 級授權時間與既有案例衝突 | F8 預期改為 `['F1', 'F8']`，另以第一筆回退單獨驗 F8；A 級正向授權不晚於審計派單，`authorization_late` 與結構層反例分開 | §2.2、§7.1、§7.7 |
| M14 | 唯讀 `gate` 沒有共用的轉移輸入 | `gate --input` 與 `record transition` 共用 `nextTransition()`；保留沒有輸入的模式，並定義預填欄位的轉換 | §2.4、§5、§7.3、§7.7 |
| N8 | `digest.ts` 沒有批次；`main.ts` 的歸屬不一致 | `digest.ts` 屬批次 3；`main.ts` 屬批次 2、3、5 | §5、§8 |
| N9 | 派單組裝順序不明 | 先在記憶體組出文字與摘要，再做完整檢查，最後才輸出或寫入 | §2.3、§7.2 |
| N10 | 開發手冊仍允許同一工作包並行審計 | 手冊 §5.2 補上依序收錄；不同工作包可並行 | §5、§6 |

### 11.4 第四輪確認審計（Codex GPT 6.3 Astra）

第三輪的六項全部解決，自行調整獲接受；新發現一項 Blocker、兩項 Major 與兩項 Note。**全部採納**。

| 編號 | 意見 | 處置 | 位置 |
| --- | --- | --- | --- |
| B9 | 非必要的審計收錄 blocker 後，工作包仍可完成 | 「是否必須取得」與「已取得者是否有未解決 blocker」分開檢查；後者一律執行，涵蓋 `READY` 至 `ACCEPTED_OFFLINE` 與第一次 `landed`；修改與收錄的路徑不變 | §2.2、§6、§7、§7.3、§9 |
| M15 | 沒有規格的 C 級可以派出必然無法收錄的 `review` | `audit`、`review` 派單前都須有目前有效的規格摘要；`audit_spec_missing`；C 級仍可直接完成 | §2.3、§4、§6、§7.2 |
| M16 | `gate --input` 與 `record transition` 的檢查範圍不明 | 共用 `evaluateTransition()`，逐項列出共同檢查與只在寫入端的檢查 | §2.4、§4、§5、§7.3 |
| N11 | 由觀察期的阻塞返回時，`observation` 可能被當成預填內容 | 只有首次進入才轉換，返回時原樣保留 | §2.4、§7.3 |
| N12 | 既有失效與新增契約的測試要求混在一起 | 分成兩類，列出須在修改前重現的八項 | §7 |

### 11.5 第五輪確認審計（Codex GPT 6.3 Astra）

結論為**可進入實作**；新增一項 Major 與兩項 Note，**全部採納**。

| 編號 | 意見 | 處置 | 位置 |
| --- | --- | --- | --- |
| M17 | 沒有 `--input` 時，轉換預填內容可能順便改正 `exposures`、`blocked` 的結構錯誤 | 取出前先核對嚴格結構與預期編號，重建後再逐欄比對；補編號錯誤、缺少欄位、未知欄位三種反例 | §2.4、§7.3 |
| N13 | 規格改變後不能立即完成，與沒有規格的 C 級預期不同 | 兩種情形分開寫；補規格改變後的錯誤碼與恢復路徑 | §7.2、§7.3 |
| N14 | 多碼反例只斷言被拒，測不出單項檢查遺漏 | 斷言完整錯誤碼清單；可隔離者保留單碼函式層案例 | §7 |

### 11.6 自行調整

以下各項不是審計原文要求，審計都已接受：

- **第一輪：** 不以回退完成清除拒絕歷史；暫存檔放 `.devloop/`；`boundaryClear` 適用於 A、B 級，歷史重算依 M3 修正。
- **重試比較的對象：** 比較連續故障段中的**同類**呼叫，因為前一筆可能是回退呼叫，與首選本來就不同。
- **`audit_unrecorded`：** 先收錄再派下一筆審計或實作，並在派單前排除必然無法收錄的審計。依 B8 擴大到狀態與 `landed`。
- **批次全部依序執行：** 取代逐檔拆分歸屬。
- **沒有 `--input` 的 `gate` 維持 V30 行為：** 進入 `EXPOSED` 時只執行五步中的前兩步。它沿用最後一筆 `history` 的時間，若在這個時間模擬消耗，之後才取得的合法授權會被誤判為時間錯誤。依審計建議補明：只有 `gate --input` 是正式轉移的一致性預演；並加入「授權晚於最後一筆 `history`、早於實際轉移」的正向案例。

### 11.7 實作後審計（Gemini 4 Neon High）

使用者因 Codex 額度耗盡授權 Gemini 4 Neon 做實作後審計。首輪 0 Blocker、4 Major（M1 重複 `record spec`／`record base` 空交易誤報；M2 `brief --input` 缺 `clock_backwards`；M3 `input_invalid: fallbackOf` 結束碼；M4 缺 `blocked` 鍵觸發 `internal_error`）與 4 Note（N1 `SIG-*.json` 檔名金鑰脫敏、N2 `blockersOf` 重用 `openBlockers`、N3 括號內反斜線、N4 `refetchCall` 審計 actor 重驗）全部修復並補反例；聚焦複核確認全部已解、無新阻塞，結論**可接受**。

## 12. 實作與驗收結果

- 提交：規格 `71189c70`；實作 `d634607a`；本驗收收尾為本文件所在提交（已 rebase 於 `a38129ac` V32 之上）。
- 主控獨立驗收（2026-12-25）：`npm run check`（92 檔／3,868 項）、`npm run devloop -- status --json`（含首個工作包，exit 0）、`devloop -- leak-scan`（exit 0；歷史文件含題名 59）、`devloop -- index --check`（exit 0；歷史列只報告）、`git diff --check` 全部通過；三支 Python self-test 通過；未調高 lint 基線。
- 實作後獨立審計：Gemini 4 Neon High 首輪 4 Major／4 Note 全部修復後聚焦確認可接受；V29 §12 與 `record.ts` 逐字核對測試通過。
- 首個工作包 `WP-20261225-01`：`OBSERVE_ONLY`、訊號帳本 8 筆歷史補丁（另含兩筆共用同一提交）與自動 `review`、量測 `unknown`，無虛構審計／驗收／曝露。
- 邊界：只做離線工具與合成測試；真實模型回退品質、實際派單流程、遠端 CI、跨檔案系統實際掛載與所有曝露狀態仍為未驗證；曝露狀態維持未曝露。
