# V30：工作包檢查與批次產生器的審計加固

**狀態（2026-12-25）：已實作並通過無模型驗收（typecheck、build、npm test 89 檔／3,442 項）與 Gemini 4 Neon 實作後審計；只做無模型加固，不授權真實 run。**

## 0. 範圍、依據與 Non-Goals

- **依據：** Codex GPT 6.3 Astra 對 [V28](2026-12-25-design-v28-deterministic-eval-and-snapshot-fixes.md)、[V29](2026-12-25-design-v29-devloop-mvp.md) 的延遲覆核，共 14 項；逐項以 `af1ed353` 的程式核實，行號以該提交為準。初稿另經 Gemini 4 Neon 實作前審計，12 項意見全部採納（§11）。
- **本次做：** 補齊 14 項，每項附原反例測試。V29 仍是工作包規則的唯一定義：本規格寫理由與差異，實作時把結果直接改進 V29、V28 的對應章節（§5）。
- **前提：** 目前沒有任何工作包紀錄或帳本，`docs/superpowers/work/` 不存在，所以結構可以直接修改，`schema` 維持 `1`，不需要遷移。**V30 驗收完成前不建立紀錄。**
- **Non-Goals：**
  - 不做 V29 步驟 3–5（`brief`、`record`、`verify`、`leak-scan`、`index`、首個工作包）。
  - 不改 `apps/`、`packages/`、`product/`、`config/`、`package-lock.json`、`policy.json` 的值與任何 lint 基線。
  - 不放寬既有檢查、不新增授權可放行的項目，也不新增只附加清單的例外。
  - 不重做 V28 A5 的快照設計，只更正它的承諾文字。
  - 不啟動容器、不連外部網路、不呼叫模型。

以上 Non-Goals 只界定本規格的工作範圍，不是後續設計的永久限制。

## 1. Step 0 根源審查

對照 [開發手冊 Step 0](../../multi-model-arch-dev-workflow.md#step-0根源審查先決定該不該修這個機制再決定怎麼修)。V30 是在既有檢查上再加檢查，因此對工作包檢查整體做完整審查，14 項再各自簡查。

### 1.1 完整審查：工作包檢查

1. **現象：** `gate` 只看最後一筆呼叫、審計與總數，因此較早的不合規紀錄、審計後的根源改寫與錯配的證據都能通過。
2. **引入來源：** `af1ed353`（V29 步驟 2）。
3. **當時理由：** 以少量欄位試用，並假設「最近一筆有效」足以代表整段歷史。
4. **前提現況：** 該假設不成立。紀錄只附加，較早的項目不會消失，也不會因後來的項目合規而變成合規。「紀錄與改動綁定」的目的仍成立。
5. **補丁史：** 提交前已依實作後審計修過 `landed` 時序、授權計數與路徑穿越。前兩項都是同一型態：以總數或目前狀態代替逐筆對應。
6. **替代方案：**

| 方案 | 代價 | 結論 |
| --- | --- | --- |
| 移除步驟 2，只留步驟 1 的政策檔 | 失去審計失效與分級檢查 | 不採用；保留為 §2.14 複審的選項 |
| 先試用兩到三個工作包再加固 | 已知可繞過，試用結果無法解釋；有紀錄後改結構還要遷移 | 不採用 |
| 維持結構，在 `gate` 追加比對 | 根源審查與曝露事件沒有可比對的欄位 | 不足 |
| 小幅修改結構，改成逐筆配對，並移除被取代的規則 | 一次性修改 V29 §12、案例與測試 | **採用** |

**結論：實作錯誤為主。** 其中 §2.7 的授權總數與 §2.5 的手填工作區是設計方向錯誤，以取代處理，不讓新舊兩套並存。工作包流程能否減少返工仍為未驗證。

### 1.2 逐項簡查

| # | 根源類別 | 原前提與不符之處 | 位置 | 設計 |
| ---: | --- | --- | --- | --- |
| 1 | 實作錯誤 | F1–F11 仍成立；只檢查最後一筆實作 | `gate.ts:122-144,217-230` | §2.1 |
| 2 | 實作錯誤 | 審計須獨立且對準內容；沒有檢查編號、呼叫重用、時間與完整設定 | `record.ts:105-126`、`gate.ts:106-117,232-263` | §2.2 |
| 3 | 實作錯誤 | 上鎖時須有新證據並受審；這些內容不在任何摘要內 | `gate.ts:99-117,148-161`、`record.ts:230-248` | §2.3 |
| 4 | 實作錯誤 | V29 §3.4 已規定該目錄只計路徑；`changes()` 沒有套用 | `digest.ts:141-153` | §2.4 |
| 5 | 設計方向錯誤 | 是否同一工作區由手填欄位決定 | `gate.ts:167,270` | §2.5 |
| 6 | 實作錯誤 | 狀態圖、簡查與帳本三者的必填內容不能互相滿足 | `record.ts:35,46,51,211` | §2.6 |
| 7 | 設計方向錯誤 | 以授權總數代替逐次配對；`landed` 只要求是祖先 | `gate.ts:286-307`、`record.ts:144` | §2.7 |
| 8 | 實作錯誤 | V29 §3.4 承諾同內容提交後摘要相同；未暫存的刪除不符 | `digest.ts:132-137` | §2.8 |
| 9 | 實作錯誤 | V29 §5.2 規定逐層拒絕連結；洩漏測試沒有共用 | `repo-boundaries.test.ts:467-470` | §2.9 |
| 10 | 實作錯誤 | 只接受倉庫自己安裝的套件；信任根取自可被替換的連結 | `_candidate_common.py:56` | §2.10 |
| 11 | 實作錯誤 | 輸出須是封閉結構；只檢查鍵存在 | `_candidate_common.py:70-97,170`、`alibaba-eligibility.py:184` | §2.11 |
| 12 | 實作錯誤 | 前置檢查須對齊 loader、來源須可追溯；漏了範圍，且 CLI 讀兩次範本 | `alibaba-batch-config.py:361-412,415-425,1543` | §2.12 |
| 13 | 實作錯誤 | 聲明須符合事實；`network: no` 的句子與離線測試實際使用的 loopback 不符 | 開發手冊 §2.1、V29 §2.6 | §2.13 |
| 14 | 實作錯誤 | 文件承諾大於工具能證明的範圍 | V28 §2.3.1、V29 §1.4 與 §2.2 | §2.14 |

外部缺口與證據不足：無。

## 2. 設計

新增的錯誤碼都是固定碼，`at` 只放欄位路徑、編號或倉庫相對路徑。標「結構」者在 `record.ts` 檢查，其餘在 `gate.ts`。

### 2.1 逐筆檢查實作與回退（項 1）

> **V31 修訂**（[V31](2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) §2.1、§2.2）：C 級的首選實作為 `implementC`，中斷後適用同一套回退條件。同一工作的拒絕歷史不因後續完成而清除，所以首選拒絕、回退完成之後，不能再派首選。F6 的事實與是否必須審計，一律由派單當時的 `dispatch` 快照判斷，不再以目前的 `scope` 重算。

**兩類條件分開處理：**

| 類別 | 條件 | 檢查範圍 | 事後可否補救 |
| --- | --- | --- | --- |
| 派單是否允許 | 非回退呼叫的模型設定、回退呼叫的 F1–F11、前一筆已停止、A 級授權先於派單 | **每一筆**實作呼叫，包括未完成與已被取代者 | 否。派單已經發生，後面再有合規的實作也不能抵銷 |
| 成果是否有效 | 已由目前級別的首選實作或合規回退完成、`implement_stale`、`implement_before_audit` | 最後一筆 | 可。V29 §4.3 已規定依序補確認審計、新的實作與重新驗收 |

第一類在 `AUDIT` 至 `ACCEPTED_OFFLINE` 都檢查，只要紀錄中已有實作呼叫。因此寫入 `pending` 回退之後、實際派單之前執行 `status`，就能先看到 F1–F11 的結果，不必等到 `VERIFY`。

**非回退實作的模型設定：** `fallbackOf` 為 `null` 的每一筆實作呼叫，都以該呼叫的 `policyDigest` 所指的政策比對完整 `actor`，不符回 `implement_actor: calls.<i>`：

| 目前級別 | 允許的 `actor` |
| --- | --- |
| C | 每一筆都等於 `implementC` |
| B | 等於 `implementAB`。唯一例外是 C 級升為 B 級之前的歷史呼叫：該呼叫的 `specDigest` 為 `null` 時，可等於 `implementC` |
| A | 等於 `implementAB`，沒有例外 |

- 任何級別都不接受以 `implementFallback` 或其他模型填寫 `fallbackOf: null`。否則用回退模型實作卻不標示回退，後面再補一筆合規呼叫，就能同時略過 F1–F11 與實作後審計。
- **例外只涵蓋歷史，不涵蓋成果：** 由 `VERIFY` 起，A、B 級的最後一筆實作必須是 `implementAB` 或合規回退。`AUDIT` 至 `IMPLEMENT` 期間最後一筆仍可能是升級前的呼叫，因此不在這時要求，否則合法升級會卡在重新實作之前。
- **代價：** 帶規格的 C 級（例如上鎖的 C 級）派過實作後不能再升級，C 級派過實作後也不能升為 A 級，須結束後另開工作包。

**結構：**

- `call_order`：`calls[].startedAt` 依 `seq` 不遞減。
- `call_overlap`：某筆實作呼叫之前的每一筆實作呼叫，都必須已有 `endedAt`、`endedAt <= startedAt`（後者），且 `termination` 不是 `cancel_unconfirmed`。同一工作包因此不會有兩個寫入者；需要並行時拆成不同工作包。
- **契約：** 尚未確認停止的呼叫維持 `pending`，並可進入 `BLOCKED_USER`。等待期間以 `blocked.needs` 寫明須確認的事，確認後才填入結果與 `cancel_confirmed`。`cancel_unconfirmed` 只在決定放棄該工作包時填寫；填入後不得再派實作，須以 `CLOSED_NO_CHANGE` 結束並另開工作包。這樣不需要為只附加清單新增例外。現有 `blocked.json` 案例一面等待「確認原委派已停止」，一面已填 `cancel_unconfirmed`，與此契約矛盾，改為 `pending`（§4）。

**F1–F11 的修訂：**

| 碼 | 修訂 |
| --- | --- |
| F1、F9、F10 | 以**該呼叫的** `policyDigest` 所指的政策判斷，與上表的模型設定檢查相同。候選只有目前檔案、`HEAD` 與 `base.commit` 三個版本；都不相符時回 `call_policy_unknown`，不猜測 |
| F3 | 增加 `origin.endedAt <= call.startedAt` |
| F4、F6 的授權 | `origin.endedAt <= authorization.at <= consumedAt <= call.startedAt`。取代現行的 `consumedAt <= call.endedAt`，它允許派單後才取得授權 |
| F5 | 增加 `origin.workspace.after === call.workspace.before`：中斷結束到回退開始之間，工作區不得改變 |
| F6 的審計 | 取 `callSeq` 小於該回退呼叫的最後一筆設計審計，它在**當時**必須完整有效，條件見下表 |
| F6 的事實 | 只在該呼叫的 `scopeDigest` 等於目前值時重算 `scope.facts` 與敏感路徑理由 |
| F9 | 只看 `seq` 較小的呼叫。逐筆檢查後，較晚的拒絕不應使較早的合規回退失效 |

**F6 的設計審計在派單當時須全部成立：**

| 條件 | 對象 |
| --- | --- |
| 內容 | 審計的規格、範圍、政策摘要等於回退呼叫的摘要 |
| 審計呼叫 | `outcome` 為 `completed`；三個摘要與審計相符；`endedAt <= 回退呼叫的 startedAt` |
| 審計者 | `reviewer` 等於、且審計呼叫的完整 `actor` 等於該審計呼叫 `policyDigest` 所指政策的 `roles.audit` |
| 作者 | `authors` 包含該審計呼叫之前全部設計呼叫的模型；這些設計呼叫都在審計開始前結束 |
| 意見 | 截至該審計，`openBlockers()` 為空 |

任何一項不符都是 F6，不能由之後補上的審計或普通實作抵銷。這些條件與 §2.2 的有效審計共用同一個函式，只差比對的是「該呼叫的摘要」還是「目前的摘要」，避免兩套規則各自演變。`calls` 沒有 `designDigest`（§2.3），所以不比對當時的根源結論。

**`workspace.before`／`after` 的定義**（寫入 V29 §3.3）：等於 §2.8 修訂後的 `acceptanceDigest`。`before` 在寫入 `pending` 之後、派單之前取得；`after` 在確認停止、必要的還原完成後取得。工作包紀錄不在集合內，所以寫紀錄不影響數值。

**A 級授權：** `record.level` 為 `A`，或由目前 `facts` 推導為 A 級時，`scopeDigest` 等於目前值的每一筆實作呼叫，都須有一筆 `boundary_change` 授權，同時滿足下列條件，否則回 `authorization_late: calls.<i>`：

- `call.specDigest` 不為 `null`，且授權綁定的規格摘要與它相等。兩邊都是 `null` 不算相符；
- 綁定的範圍摘要等於該呼叫的 `scopeDigest`；
- `authorization.at <= call.startedAt`。

`facts` 全為 `no` 而由主控手動定為 A 級時同樣適用。因此已派過實作、範圍不變而派單前沒有這筆授權時，不能把 B 級手動調高為 A 級後繼續，須結束後另開工作包。

回報格式改為 `fallback_invalid: calls.<i>:F3`，多筆不合規時逐筆列出。

**最小方案的界線：** `scope` 只保存目前版本，所以範圍改變後，舊呼叫的 F6 事實部分無法重算；其餘條件仍逐筆檢查，且歷史上有完成的回退時，實作後審計仍為必要。不採用「每次設計都保存完整 `scope` 副本」：每次改範圍都要多存一份，只換回這一個條件。

### 2.2 審計、實作與驗收的對應（項 2）

> **V31 修訂**（[V31](2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) §2.2）：以最近一筆審計判斷有效性，前提是沒有已派出而未收錄的審計（`audit_unrecorded`）。自願做的審計不要求完整有效，但其中的 blocker 仍須解決。

**結構：**

| 碼 | 條件 |
| --- | --- |
| `audit_finding_duplicate` | 單一審計內 `findings[].id` 不重複。否則同一份審計可先列 `open` blocker，再以同編號 `fixed` 清除 |
| `audit_call_order` | `audits[].callSeq` 依清單嚴格遞增。這同時禁止重用呼叫，並要求確認審計引用較晚的新呼叫 |

**時間順序：** 時間只到秒，同一秒視為合法。

```text
設計呼叫結束 ≤ 設計審計開始；設計審計結束 ≤ 實作開始；實作結束 ≤ 驗收開始；驗收結束 ≤ 實作後審計開始
```

| 位置 | 碼 |
| --- | --- |
| 審計之前的設計呼叫（`seq` 較小者）尚未結束或結束較晚 | `design_audit_invalid: order` |
| 設計審計結束晚於最後一筆實作開始 | `implement_before_audit`（既有碼，由比較 `seq` 擴充為同時比較時間） |
| 最後一筆驗收早於最後一筆實作結束 | `verification_invalid: order` |
| 實作後審計早於有效驗收結束 | `post_audit_invalid: order`（既有碼，擴充條件） |

**完整設定：** 兩個階段的審計呼叫，其 `actor` 的 `provider`、`model`、`options` 都須等於 `policy.roles.audit`，否則回 `design_audit_invalid: actor` 或 `post_audit_invalid: actor`。`reviewer` 仍須等於政策的審計模型。實作與回退呼叫已比對完整設定，維持不變。

**設計呼叫不比對 `policy.roles.design`：** 只檢查時間與「設計模型都列入 `authors`」。V29 沒有限定只能由該角色起草，規格也曾由其他模型依派單撰寫；獨立性由「審計者不在作者之列」保證。若要限制起草模型，屬於新的政策決定，須由使用者裁決。

### 2.3 設計審計綁定根源結論與帳本（項 3）

**`designDigest`：** 新增一種摘要，對下列內容正規化後取 SHA-256：

```ts
export const designOf = (r: Pick<WorkRecord, 'level' | 'signals' | 'root' | 'expectations' | 'exposure'>) =>
  ({ level: r.level, signals: r.signals.map(s => s.id).sort(), root: r.root, expectations: r.expectations, exposure: r.exposure });
```

- `audits[]` 新增必填的 `designDigest`；兩個階段的審計都須等於目前值，否則回 `design_audit_invalid: design` 或 `post_audit_invalid: design`。`digest <WP-ID>` 增加 `design` 輸出；相關欄位還不完整時為 `null`。
- `root` 整體納入，所以選定方案、`newEvidence`、`lockRationale` 與六題答案任何一項改變，都須補確認審計。`expectations` 也納入，避免審計後改寫驗收預期。
- **不含 `patchKeys`：** 它在落地時才填入，納入會使審計必然失效。
- `calls` 不加此欄位。審計失效後，既有的 `implement_before_audit` 已要求在確認審計之後重新實作。**V31 已改為加入：** `record audit` 須取審計**派單當時**的摘要，而 C 級沒有審計，也須能發現實作之後根源結論已改變。

**不採用「`READY` 後凍結」：** 凍結只能與 `HEAD` 比對，提交前仍可改寫；摘要不依賴是否已提交。代價是 §12 多一個欄位，以及審計案例多填一個值。

**訊號身份只能增加：** 相對 `HEAD` 的紀錄，`signals[].id` 與各訊號的 `patchKeys` 不得減少，否則回 `record_changed: signals`。檢查放在全部狀態共用的 `appendOnlyProblems()`，開發期、曝露期與 `BLOCKED_USER` 都適用，不能趁阻塞或落地後移除。C 級未上鎖時沒有審計，只靠 `designDigest` 擋不住「換成未上鎖的訊號」。引用錯誤的訊號時，結束該工作包並另開。

**曝露期凍結審計過的內容：** 曝露期不重算審計，所以既有的 `record_changed` 除 `scope`、`spec`、`level`、`root` 外，再加入 `expectations` 與 `exposure`。否則可在看到曝露結果之後，改寫驗收預期或改成不需要曝露。

**帳本雙向引用：**

| 方向 | 條件 | 碼 |
| --- | --- | --- |
| 工作包 → 帳本 | `root.mode` 為 `full` 且已離開 `ROOT_REVIEW` 時，**每個**引用訊號的帳本都有本工作包的 `review` 事件，`key` 為 `<WP-ID>/review-<n>` | `review_event_missing: <SIG>` |
| 內容一致 | 本工作包在該帳本的最後一筆 `review`，`class` 與 `newEvidence` 等於目前的 `root` | `review_event_mismatch: <SIG>` |
| 帳本 → 工作包 | 帶工作包編號的 `patch`、`review`，以及 `key` 符合 `^WP-\d{8}-\d{2}\/` 的 `exposure`，都能找到該紀錄；該紀錄引用此訊號；`patch` 的 `key` 已列入 `patchKeys`；曝露的 `key` **完整符合** `<WP-ID>/exposure-([1-9]\d*)`，且序號不大於 `exposures` 的筆數 | `ledger_orphan: <SIG>:<key>` |

- 前兩項的適用狀態是 `DESIGN` 之後的全部狀態，以及帶完整審查的 `OBSERVE_ONLY`、`EXTERNAL_GAP`、`CLOSED_NO_CHANGE`；`BLOCKED_USER` 不檢查。
- 反向檢查在 `gate` 只看本工作包的事件，並對照**轉移後的目標紀錄**，不是檔案中尚未轉移的內容；在 `status` 看全部帳本，對照目前紀錄。
- `exposure-0`、`exposure-01`、`exposure-1x` 或其他後綴都回 `ledger_orphan`，不當成歷史曝露略過。
- `workPackage` 為 `null` 的歷史修補，以及 `key` 不以工作包編號開頭的歷史曝露不受影響。

**計算自身鎖定時排除自我確認：** `lockOf(signal, self)` 現在會略過自己的 `patch`，但只涵蓋自身修補的確認仍以自己的 `order` 清除別人的待確認項目。改為：

```ts
if (e.recurred > 0) { recurredAt = e.order; continue; }
const covered = e.patchKeys.filter(key => !own.has(key));   // own：workPackage 等於 self 的修補
if (covered.length === 0) continue;
const newest = Math.max(...covered.map(key => orderOf.get(key)!));
```

再現事件不排除：即使只涵蓋自己的修補，訊號再次出現仍是事實，保守地維持上鎖。未傳 `self` 時結果不變。

### 2.4 `docs/gates/` 不讀內容（項 4）

`digest.ts` 以單一函式 `pathOnly(path)` 判斷，**所有**讀取內容的路徑都先經過它；`Workspace` 的內容讀取函式收到這類路徑時拋 `path_only`，作為防止日後再漏的最後一道檢查。

| 用途 | 對該目錄的處理 |
| --- | --- |
| 驗收摘要 | 只計路徑，不變 |
| 相對提交的改動 | 比較是否存在、檔案類型與擁有者可執行位元；**不讀內容，也不比較物件編號**。新增、刪除與權限改變仍會列出 |
| `base.entries` | 新增 `kind: 'listed'`，`oid` 為 `null`；結構要求 `oid` 只在 `kind: 'file'` 時有值 |
| 符號連結與特殊檔案 | 仍以 `lstat` 拒絕 |

**歸屬：** 該目錄不由工作包承接。`scope.write` 與它相交時回 `scope_unsupported: scope.write.<i>`；工作期間在其中新增、刪除或改權限，因為不可能列入範圍，會得到既有的 `scope_changed`。需要改動歷史證據時，依 [AGENTS.md](../../../AGENTS.md) 的邊界與使用者當次要求另行處理，不建工作包。

**工具看不到的部分：** 既有檔案只改內容時不會被發現。這是遵守讀取邊界的必然結果，寫入 V29 §3.4 的限制，並由主控在收尾時執行 `git status --porcelain -- docs/gates` 核對路徑清單。`runs/` 與 `external_labs/` 沒有受版本控制的檔案，且已被忽略，不會進入列舉。

### 2.5 並行排他與基準重疊（項 5）

- **同一次載入即同一工作區：** 刪除 `base.workspace` 欄位、`digest` 的對應輸出與 `isMainWorkspace()`。`conflictProblems()` 對載入的每一份持有中的紀錄都比對範圍。手填 `main` 或 `worktree` 不再能避開檢查。
- **不採用工作區身份驗證：** 本機路徑不能入庫，而兩個附加工作區都只會顯示為 `worktree`，仍無法區分。
- **對 worktree 流程的影響：** V29 §3.5 規定不同 worktree 各有一份紀錄。因此持有中的紀錄不要提交到共用分支；若已提交，其他工作區會保守地回 `scope_conflict`。跨 worktree 的排他仍由主控負責。
- **`baseline_overlap`：** 由只在 `IMPLEMENT` 檢查，改為 `IMPLEMENT`、`VERIFY`、`POST_AUDIT`、`ACCEPTED_OFFLINE` 都重查。`AUDIT` 與 `READY` 仍不檢查，因為此時還可以重新擷取基準。

### 2.6 狀態與帳本能互相滿足（項 6）

**未落地的退回路徑：**

```ts
ACCEPTED_OFFLINE: ['AWAITING_EXPOSURE', 'VERIFY', 'IMPLEMENT', 'DESIGN'],
```

| 失效原因 | 退回 |
| --- | --- |
| 規格、範圍、根源結論、級別或基準改變 | `DESIGN` |
| 程式需要再改，設計審計仍有效 | `IMPLEMENT` |
| 只有驗收過期 | `VERIFY` |

三條路徑只在 `landed` 為空時可用：既有的 `landed_state` 會拒絕驗收之後再出現較早狀態的紀錄，已提交的 `landed` 也不能清空，所以不需要新的檢查。目標狀態的條件照常重算；例如設計審計已失效時，退回 `IMPLEMENT` 仍會被拒，必須退到 `DESIGN`。

**計入返工：** `metrics()` 的 `rework` 目前只數由 `VERIFY`、`POST_AUDIT` 退回 `IMPLEMENT` 或 `DESIGN` 的次數，改為也計入由 `ACCEPTED_OFFLINE` 退回這兩個狀態。退回 `VERIFY` 只是重新驗收，仍不計。V29 §6.3 的定義同步。

**簡查也須說明改變了什麼：** `root.mode: 'brief'` 新增必填的 `effect`，值域與方案相同。共用函式 `effectOf(root)` 回傳簡查的 `effect` 或選定方案的 `effect`。

- 結構 `exposure_effect`：`exposure.mode` 為 `signals` 時，`effectOf(root)` 不得為 `none`。沒有改變行為，就沒有可曝露的修補。
- 進入 `AWAITING_EXPOSURE` 起，本工作包寫入各帳本的 `patch`，其 `effect` 須等於 `effectOf(root)`，`commits` 須包含 `landed.commit`，否則回 `patch_event_mismatch: <SIG>`。
- **不採用「簡查只能搭配 `not_applicable`」：** 前提仍成立的實作錯誤也需要曝露驗證，強迫改做完整審查只會產生沒有內容的六題答案。

**沒有新證據的唯一寫法是 `null`：** `root.newEvidence` 與 `review` 事件的 `newEvidence` 使用同一個結構，可為 `null`；不為 `null` 時 `refs` 至少一項。以空的 `refs` 表示「沒有新證據」是結構錯誤。上鎖時 `null` 仍會得到 `lock_new_evidence`。

### 2.7 落地與每次曝露的配對（項 7）

**`landed` 對應已驗收內容：** 欄位改為 `{ commit, at, verification }`，`verification` 是該次驗收的編號。

- **結構 `ref_verification`：** 編號存在。
- **`landed_verification`：** `HEAD` 的紀錄還沒有 `landed` 時，編號必須是最後一筆驗收。提交後由既有的 `landed` 凍結規則保護，之後附加的驗收不影響它。
- **`landed_content`：** 由 `landed.commit` 的內容重算驗收摘要，必須等於該筆驗收的 `digestAfter`。計算方式：
  1. **取得提交內容：** 以 `ls-tree` 列出該提交的全部檔案，套用與 `Workspace.acceptance()` **相同**的規則：排除 `docs/superpowers/work/`；`docs/gates/` 下的檔案只記為 `listed`；其餘記為可執行位元與物件編號。出現 `100644`、`100755` 以外的模式時，回既有的 `tree_unsupported`，與 `changes()` 一致。
  2. **核對並疊上基準：** 對每筆 `base.entries`，先確認第 1 步結果中該路徑的內容屬於下表其中一種，才以該筆記錄取代；`file` 換成記錄的可執行位元與物件編號，`listed` 只加入路徑，`deleted` 移除路徑。都不屬於時回 `landed_content: <路徑>`。
  3. **比對摘要：** 對結果取摘要，不符時回 `landed_content: landed.commit`。

| 提交中該路徑的內容 | 意義 | 處理 |
| --- | --- | --- |
| 等於 `base.commit` 中的內容（套用第 1 步規則；兩邊都不存在也算相等） | 別人的基準改動沒有提交 | 可疊上 |
| 等於該筆 `base.entries` 本身（`deleted` 則為不存在） | 別人的基準改動已原樣提交 | 可疊上 |
| 兩者皆非 | 提交了未經驗收的第三種內容 | 拒絕 |

**為什麼要疊上基準：** 驗收當時的工作區可能含有別人尚未提交的改動，它們在驗收摘要內，卻不一定在提交內。`baseline_changed` 只保證這些檔案在**驗收時**與基準相同，不能保證**提交時**仍相同；不先核對就覆寫，會蓋掉提交中未經驗收的內容，使摘要看似相符。

**查不到基準提交：** `base.entries` 不為空，而淺層倉庫沒有 `base.commit` 時，回 `history_unavailable: base.commit`，不略過核對。`base.entries` 為空時不需要該提交。

- 結果只由紀錄與 Git 物件決定，與目前工作區無關，因此曝露期每次都可重查。查不到 `landed.commit` 時回既有的 `history_unavailable`。
- 改動分成多個提交時，填最後一個。提交之間若夾入別人的提交，或提交內容與驗收不同，須退回重新驗收；合併時若內容不變，填合併後的提交即可。
- V29 §5.1 原要求填寫前先確認沒有 `acceptance_stale`；改由本檢查取代，不再依賴人工順序。

**每次曝露各有一筆：** 紀錄新增只附加的 `exposures: [{ id, authorization }]`，第 *n* 筆對應 `history` 中第 *n* 次進入 `EXPOSED`。

| 檢查 | 碼 |
| --- | --- |
| 結構：筆數等於進入 `EXPOSED` 的次數 | `exposure_entry` |
| 結構：引用的授權存在且為 `real_run`；同一授權不得被兩筆引用；`consumedAt` 有值時不晚於該次進入的時間 | `exposure_authorization` |
| 進入時：該授權綁定目前的規格與範圍摘要，且尚未消耗；較早各筆都已消耗 | `authorization_missing` |
| 進入後的任何曝露期狀態：全部各筆都已消耗，且**每一筆**引用的授權仍綁定紀錄的規格與範圍摘要 | `authorization_missing` |
| 已離開的每次曝露：每個引用訊號的帳本都有 `key` 為 `<WP-ID>/exposure-<n>` 的事件，並涵蓋至少一個本工作包的修補 | `exposure_event_missing: <SIG>:<n>` |
| 該次曝露在所有帳本引用的不同 run（日期、產品提交、序號）總數，不超過授權的 `maxRuns` | `exposure_over_runs: <n>` |

- **取代 `exposedCount`／`unused`／`consumed` 計數規則，** 不並存。逐筆引用涵蓋計數規則擋下的全部情形。
- **綁定不只在進入時檢查：** 若只查一次，一次寫入多個轉移，或事後把引用改指向綁定其他範圍的授權，都不會被發現。
- 由 `EXPOSED` 進入阻塞再返回，仍算新的一次，須有新的 `exposures` 項目與授權，被中斷的那次也要寫事件，分母可為 0。這維持 V29 的保守規則。
- `CONFIRMED`、`RECURRED` 的分母規則不變；`exposure_commit` 不變。
- **V31 的寫入順序：** 進入 `EXPOSED` 時，先附加項目並以未消耗的授權檢查，再填 `consumedAt` 重查，最後以同一筆交易寫入。阻塞期間可用 `record exposure` 補記剛中斷的那一次；每次曝露各用一筆授權的規則不變。

### 2.8 刪除檔案與驗收摘要（項 8）

**採用統一計算，不採用「驗收前必須先 `git rm`」的契約。** 後者依賴人工順序，漏做時要到提交後才發現。

- **集合只含目前存在的檔案。** `ls-files` 列出但實際不存在的路徑直接略過，不寫 `deleted`。未暫存、已暫存與已提交的刪除因此得到相同摘要。
- **不以 `HEAD` 缺失的路徑補記 `deleted`：** 刪除提交後，`HEAD` 也不再有該路徑，摘要會再次改變，正好違反要修的承諾。
- **刪除不會被隱藏：** 路徑從集合消失，摘要必然不同；改動歸屬仍由 `changes()` 以 `deleted` 列出並核對範圍。

**每筆的內容改用 Git 物件編號：** 由 `[路徑, 'file', 可執行, SHA-256]` 改為 `[路徑, 'file', 可執行, oid]`，外層摘要仍為 SHA-256；`base.entries[].digest` 同步改為 `oid`。理由是 §2.7 只需一次 `ls-tree` 就能由提交重算，不必讀出每個檔案。改動判斷與 `landed.commit` 本來就依賴同一種編號，沒有增加新的信任對象；本工具防的是意外漂移，不宣稱抵抗刻意碰撞。

**縮小 V29 §3.4 的承諾：** 三個摘要相同，只證明測試前、測試後與目前三個時間點的內容相同，不能證明期間沒有修改後又還原。`changed_while_running` 的說明同步改為「前後取樣不同」。

### 2.9 洩漏檢查的安全讀取（項 9）

`digest.ts` 匯出 `workFiles(root)`，回傳 `docs/superpowers/work/` 下每個項目的名稱與內容，依路徑排序。

**手動逐層走訪：** 由工作目錄起，每次只列一層，並對每個項目先執行 `lstat`：

| 項目 | 處理 |
| --- | --- |
| 一般目錄 | 進入下一層 |
| 一般檔案 | 以 `readRegular()` 讀取；它會再次逐層拒絕連結 |
| 連結（指向檔案或目錄）、特殊檔案 | 回傳該項目，內容為 `undefined`；**不進入、不讀取目標** |
| 不可讀的檔案或目錄 | 回傳該項目，內容為 `undefined`，不略過 |

不使用 `readdirSync` 的 `recursive`：它對子目錄連結的行為不由本工具控制，可能列出倉庫外的檔名，也可能靜默略過。例如 `signals` 本身是連到倉庫外的連結時，結果只有一筆 `not_a_file`，外部的檔名與內容都不出現。

- `repo-boundaries.test.ts` 與 `devloop-records.test.ts` 都改用它，不再直接 `readFileSync()`；內容為 `undefined` 時回 `#<序號>:0 not_a_file`。
- 工作目錄本身或上層是連結時，回 `#0:0 not_a_file`，不跟隨。
- 放在 `scripts/devloop/` 而不是測試輔助檔，因為前者已列為 B 級敏感路徑，不需要改政策。
- 名單仍留在 `repo-boundaries.test.ts`；比對方式與規則不變。

### 2.10 A1：解析器的信任根（項 10）

前置碼改為三層判斷，任何一層不符都收斂為既有的 `yaml_parser_unavailable`：

1. `root = realpath(<repo>/node_modules)`。整個 `node_modules` 連到主工作區仍可用。
2. `realpath(<repo>/node_modules/yaml)` 必須**恰好等於** `root/yaml`。套件目錄連到倉庫外，或連到相鄰的套件，都不接受，即使版本相同。
3. 依序執行：先確認 `realpath(root/yaml/package.json)` 在 `root/yaml` 之內，**之後才讀取**它並核對版本等於宣告值；再確認解析到的入口，其實際路徑也在 `root/yaml` 之內。邊界仍以 `path.relative` 判斷。先讀再查會讀到外部連結的檔案。

本倉庫以 npm 安裝，套件目錄不是連結。改用以連結組成 `node_modules` 的工具時會被拒絕，屆時再設計，不預先放寬。

### 2.11 A1：封閉的輸出值域（項 11）

`run_yaml_script()` 的 `expect` 鍵清單改為必填的 `validate(output) -> bool`。回傳假值或驗證時拋出例外，都收斂為 `node_failed`，不附輸出內容。型別以 `type(x) is bool`、`type(x) is int` 判斷，避免 `True` 被當成 `1`。所有物件的鍵集合必須完全相同，多出的鍵也拒絕。

| 呼叫端 | 值域 |
| --- | --- |
| `require_yaml_parser()` | 恰為 `{"ready": true}` |
| `compose_structure()` 頂層 | `ok`、`networks_ambiguous` 為布林；`ok` 等於「`services` 不為空」 |
| 每個 `services` 項目 | `name`、`image` 為安全字串或 `null`；`ports` 為 1–65535 的整數清單；`environment_names` 為安全字串清單；`build_present`、`shares_network`、`networks_ambiguous` 為布林；`network_mode` 為 `null`、`service` 或 `other`；`network_mode_target` 為安全名稱或 `null`；`networks` 為安全名稱清單或 `null` |
| 每個 `networks` 項目 | 鍵為安全名稱；`external`、`internal`、`has_ipam`、`ambiguous` 為布林 |
| `metadata_and_consistency()` | `category` 是既有五個值之一；`names` 為已排序、不重複的識別字清單，每個都含 `flag`，**不分大小寫** |

**大小寫一致：** 內嵌腳本以 `/FLAG/i` 篩選，驗證函式須以 `'FLAG' in name.upper()` 判斷。若驗證只接受大寫，合法的小寫變數名會被誤報為 `node_failed`。

**直接呼叫者：** `manual-script-dependencies.test.ts` 的 `DRIVER` 以 `run_yaml_script(script)` 呼叫，沒有傳 `expect`。`validate` 改為必填後，須明確傳入該測試所需的驗證函式；不為測試保留預設值。

安全字串與安全名稱的規則，沿用內嵌腳本的兩個正規表示式。壞 YAML 的固定輸出（`ok: false`、空清單、`networks_ambiguous: true`）符合上表，仍屬題目資料錯誤。

### 2.12 A2：loader 範圍與單次範本快照（項 12）

**範圍：** 產生器增加與 loader 相同的上下限，不符回 `invalid_budget`，不建立目錄：

| 鍵 | 範圍 | 檢查位置 |
| --- | --- | --- |
| `minDispatchRemainingMs` | 1000–600000，且仍須小於時限 | `_check_composed_budget()`；合成後有此鍵才檢查 |
| `contextClosureMinOutputTokens` | 1024–16384 | `_load_profile_template()`；只檢查分檔自帶範本 |

`long-soft` 的 180000 與既有常數 4096 都在範圍內，其餘舊分檔沒有這些鍵，因此歷史分檔與自訂批次的接受範圍、產物與中繼資料不變。產生器不重做整個 loader，其餘鍵仍由 `check_batch()` 執行真正的 loader。

**單次快照：** 新增不可變的 `ProfileTemplate(tier, raw, sha256)`，以及 `load_profile_template(tier)`。內容由 `raw` 每次重新解析，呼叫端修改結果不影響快照。

- `tier_limits(tier, snapshot=None)`、`resolve_cli_budgets(args, snapshot=None)`、`generate(..., profile_template=None)` 都可接受快照。
- `main()` 使用分檔範本時只載入一次，並傳給後兩者。CLI 的預設限制、產物與 `profileTemplate.sha256` 因此來自同一份位元組。
- **分檔必須相符：** 三個函式收到快照時都先核對 `snapshot.tier` 等於要求的分檔（`tier`、`args` 的分檔、`eval_tier`），不符一律拋 `invalid_eval_tier`。核對由同一個輔助函式執行，不回退成自行讀取。
- **Python 介面相容：** 不傳快照時行為與現在相同，由函式自行讀取一次；預設的 200 步與 32 個作業不變。直接呼叫 `tier_limits()` 再呼叫 `generate()` 的程式，須自行傳同一份快照才有一致性保證，寫入函式說明。

### 2.13 邊界聲明與真實執行授權（項 13）

| 欄位 | 修訂 |
| --- | --- |
| `network` 為 `no` 的句子 | 改為「不建立對外網路連線；本機 loopback 的隔離測試不計」 |
| `network` 為 `yes` 的定義 | 連到 loopback 以外的位址，包括安裝套件、`git fetch`、`git push` 與遠端 API |
| loopback 例外的界線 | 只限測試自己啟動的合成服務。經本機連接埠轉接到題目、目標或真實模型服務，仍算 `targetContact` 或 `realModelCalls` |

- **`boundary_change` 不是執行授權：** 它只放行「修改會影響邊界的程式」。連接題目服務、運行題目腳本、真實求解 run 與真實模型驗證，仍須依 [AGENTS.md](../../../AGENTS.md)「邊界」一節，由使用者給出對象、環境、用途、模型與 token 預算，且單次有效。
- **由 `gate` 落實：** 開發期一律離線驗收，所以 `scope.facts` 的 `targetContact`、`realModelCalls`、`realRun` 為 `yes` 時，回既有的 `boundary_unsupported`，與讀取題目材料、憑證相同。開發手冊 §2.1 目前只寫 `challengeMaterials`、`credentials` 不由流程承接，V29 §2.6 沒有寫明，兩處都改為列出全部五個欄位，並註明真實執行依當次授權另行處理。真實執行只能在落地後以 `real_run` 授權進入 `EXPOSED`，或依做題手冊另行授權。`network`、`containers` 為 `yes` 仍是 A 級，須有 `boundary_change`。
- 分級表不改：上述三項仍判為 A 級，只是工作包不承接。

### 2.14 承諾與措辭（項 14）

| 主題 | 修訂 |
| --- | --- |
| V28 §2.3.1 的承諾 | 加上前提：執行 `snapshot` 與 `verify` 期間工作區沒有其他寫入者。記錄的是**擁有者**可執行位元，不含群組、其他人權限或時間。逐檔讀取前後核對，但整棵目錄不是同一瞬間的快照。工具說明文字同步，程式行為不改 |
| `test_removal_needs_b` | 只能保守證明「基準的每一行仍依原順序存在」，不能證明測試語義沒有改變。在既有檔案加入略過標記、提早返回，或改動被引用的輔助函式，都可能通過。C 級工作改到既有測試時，主控須人工檢視該檔的完整差異 |
| V29 §1.4 停用條件 | 原為達到次數就刪除。改為：連續三個工作包沒有攔下真實錯誤，或同一欄位三次都只填 `unknown`、「不適用」時，**觸發必要性複審**：主控列出每項檢查的命中次數、成本與它原本防止的問題，由審計者核對，使用者決定保留、簡化或移除。沒有命中不等於沒有必要，因此不自動刪除；複審完成前也不再新增檢查 |
| 索引第 83 行 | 已在 `af1ed353` 更新，無須改動 |

## 3. 結構變更摘要

以下是 `record.ts` 相對 `af1ed353` 的欄位差異；完整定義由實作寫回 V29 §12。

```ts
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const newEvidence = z.object({ text, refs: z.array(text).min(1) }).strict().nullable();

// root：brief 新增 effect；full 的 newEvidence 改用上式。review 事件的 newEvidence 相同。
z.object({ mode: z.literal('brief'), class: z.literal('implementation_error'), premise: evidence, mismatch: evidence, effect }).strict();

// base：移除 workspace；內容改以物件編號表示。
const base = z.object({ commit, capturedAt: at,
  entries: z.array(z.object({ path: file, tracked: z.boolean(), kind: z.enum(['file', 'listed', 'deleted']), executable: z.boolean(), oid: oid.nullable() }).strict()
    .refine(e => (e.kind === 'file') === (e.oid !== null))) }).strict();

// audits[]：新增 designDigest: digest
// 紀錄：新增 exposures；landed 新增 verification
exposures: z.array(z.object({ id: count.positive(), authorization: count.positive() }).strict()),
landed: z.object({ commit, at, verification: count.positive() }).strict().nullable(),
```

`exposures[].id` 從 1 連續遞增，沿用 `id_order`。`exposures` 列入 `gate` 的只附加比對，沒有例外。

## 4. 精確改動清單

| 檔案 | 改動 |
| --- | --- |
| `scripts/devloop/record.ts` | §3 的欄位；§2.1、§2.2、§2.6、§2.7 的結構檢查；`EDGES`；`designOf()`、`effectOf()`；`lockOf()` |
| `scripts/devloop/gate.ts` | 逐筆實作檢查，包括非回退呼叫的模型設定；當時與目前共用的審計有效性函式；A 級授權條件；審計順序、設定與 `designDigest`；帳本雙向檢查；`appendOnlyProblems()` 的訊號檢查；曝露期凍結欄位；並行與基準重疊；`landed` 與曝露配對；移除授權計數；事實欄位限制 |
| `scripts/devloop/digest.ts` | `pathOnly()`；集合只含存在的檔案；物件編號；由提交重算摘要，並先核對基準項目；手動逐層走訪的 `workFiles()` |
| `scripts/devloop/main.ts` | 歷史政策候選；`landed` 摘要；`digest` 的 `design` 輸出；`status` 的反向帳本檢查；`rework` 計入 `ACCEPTED_OFFLINE` 的退回；移除 `isMainWorkspace()` |
| `tests/contract/devloop.test.ts` | §6.1 |
| `tests/contract/devloop-records.test.ts` | 改用 `workFiles()`；新增 V29 §12 與 `record.ts` 逐字一致的檢查 |
| `tests/contract/repo-boundaries.test.ts` | 只改工作包案例的讀取方式，並增加連結反例 |
| `tests/contract/workflow-policy.test.ts` | 開發手冊與 V29 的九項事實句子逐字一致；手冊範例包含全部九句；兩處的不承接欄位等於 `gate` 拒絕的五個欄位 |
| `tests/contract/helpers/devloop-fixtures/*.json` | `brief`：`effect: "none"`、移除 `workspace`；`full`：移除 `workspace`、`digest` 改 `oid`；`blocked`、`accepted`：`designDigest`；`initial`：`exposures: []`。`blocked` 的實作呼叫另改為 `pending`（`endedAt`、`termination`、`after`、`residue`、`outcomeEvidence` 為 `null`），`blocked.code` 改為 `awaiting_termination`，`history` 理由改為「等待確認原委派停止」 |
| `tests/manual/_candidate_common.py`、`tests/manual/alibaba-eligibility.py` | §2.10、§2.11 |
| `tests/manual/alibaba-batch-config.py` | §2.12；self-test 增加範圍與快照案例 |
| `tests/manual/post-fix-verify.py` | 只改檔首說明（§2.14） |
| `tests/contract/manual-script-dependencies.test.ts` | §6.2；`DRIVER` 的 `script` 操作明確傳入 `validate` |
| `tests/eval/alibaba-batch-config.test.ts` | §6.2 |
| `docs/multi-model-arch-dev-workflow.md` | §2.1 的 `network` 句子、定義與範例；§2.1 範例之後「不由本流程承接」一句（第 62 行）加入 `targetContact`、`realModelCalls`、`realRun`；§3.2 的 F3–F6 與「未確認停止前維持 `pending`」；§4 的 C 級測試措辭、`boundary_change` 說明；工作包紀錄一節刪除 `git rm` 要求，改為 `docs/gates` 人工核對 |
| `docs/multi-model-solving-workflow.md` | A 級一節補一句：`boundary_change` 不能代替真實執行授權 |
| V29、V28 規格 | §5 |
| `docs/superpowers/README.md` | 新增本規格索引列 |

**不改動：** `scripts/devloop/git.ts`、`policy.ts`、`policy.json`、`run.mjs`、`AGENTS.md`、`CLAUDE.md`、`apps/**`、`packages/**`、`product/**`、`config/**`、lint 基線。Git 參數範本已足夠，不新增子命令。

## 5. 規格同步點

V29 與 V28 的狀態行、驗收結果與審計處置表是歷史紀錄，不改；只改下列設計正文。

| 規格 | 章節 | 內容 |
| --- | --- | --- |
| V29 | §1.4 | 停用條件改為必要性複審 |
| V29 | §2.1 | F1、F3–F6、F9、F10 的修訂，含 F6 審計在當時的完整條件；非回退呼叫的模型設定；授權先於派單，A 級含手動定級；逐筆檢查；`pending` 與 `cancel_unconfirmed` 契約 |
| V29 | §2.2、§2.6 | C 級測試措辭；`network` 句子與定義；`boundary_change` 的界線；`targetContact`、`realModelCalls`、`realRun` 為 `yes` 時同樣不承接 |
| V29 | §3.2、§3.3 | 案例表，其中「阻塞」一列改為實作呼叫仍為 `pending`、等待確認停止；只附加清單加入 `exposures`；`designDigest`；`workspace.before`／`after` 定義 |
| V29 | §3.4、§3.5 | 集合規則、物件編號、三次取樣的承諾、`docs/gates/` 的歸屬與限制；移除 `workspace`；`baseline_overlap` 適用狀態 |
| V29 | §3.6、§3.7 | 雙向引用；`newEvidence: null`；自我確認不解鎖 |
| V29 | §4.1–§4.3 | `ACCEPTED_OFFLINE` 的三條退回路徑；新錯誤碼；`boundary_unsupported` 的五個欄位；`record_changed` 的凍結範圍與全狀態訊號檢查；`landed_content`；以逐次配對取代計數規則；審計與驗收的時間及設定條件 |
| V29 | §5、§5.1、§5.3 | `digest` 的 `design` 輸出；`landed.verification`、`exposures` 與帳本事件的填寫時機；洩漏檢查的逐層走訪方式 |
| V29 | §6.3 | 返工次數計入由 `ACCEPTED_OFFLINE` 退回 `IMPLEMENT`、`DESIGN` |
| V29 | §6.1、§8.2、§12 | 測試表、檔案說明；§12 換成新的 `record.ts` 全文 |
| V28 | §2.1 | 信任根與封閉值域 |
| V28 | §2.2 | 兩個範圍；單次快照；Python 介面說明 |
| V28 | §2.3.1、§4.1、§4.2 | A5 承諾前提；A1、A2 新增反例 |

兩份規格各在 §0 補一句「部分規則由 V30 修訂」並連到本規格。

## 6. 無模型契約測試

全部使用合成資料；需要 Git 的案例在臨時倉庫執行。每項的「原反例」必須先在修正前的程式上確認會通過，再證明修正後被拒。

### 6.1 工作包檢查

| 項 | 正向 | 反例（粗體為原反例） |
| ---: | --- | --- |
| 1 | 合規回退之後又有普通完成的實作；一次服務故障後以同設定重派；政策在工作期間修改，舊回退與舊實作依舊政策判定仍通過；C 級以 `specDigest: null` 實作後升為 B 級，補審計並由首選模型重新實作 | **較早的不合規回退後面接普通 `completed` 實作**，F1–F11 逐碼各一；**較早的非回退呼叫用回退模型或其他模型，後面接合規實作**，A、B、C 級各一；**先放無效的設計審計再回退，之後補有效審計與普通實作**：審計者不符政策、審計呼叫未完成、provider 或 options 不同、`authors` 漏列、仍有未解決 blocker、審計結束晚於回退開始各一；升級前呼叫帶規格摘要，或升為 A 級；升級後未重新實作就進 `VERIFY`；`consumedAt` 晚於派單但早於結束；授權早於中斷；中斷結束與回退開始之間工作區改變；回退開始早於中斷結束；`cancel_unconfirmed` 後再派實作；兩筆實作重疊；政策三個候選都不符；A 級授權晚於派單；`facts` 全為 `no` 而手動定為 A 級時缺授權；A 級呼叫與授權的規格摘要同為 `null`；`pending` 回退在 `IMPLEMENT` 就被 `status` 列出 |
| 2 | 同一秒交接；兩份審計各有自己的呼叫 | **同一審計先 `open` 再以同編號 `fixed`**；**確認審計重用原呼叫**；驗收早於實作結束；實作後審計早於驗收結束；設計審計結束晚於實作開始；設計呼叫結束晚於審計開始；審計的 provider 或 options 不同而模型相同，兩個階段各測一次 |
| 3 | 落地時加入 `patchKeys` 不影響審計；進入下一狀態時才加入的曝露項目，`gate` 以轉移後紀錄判斷而通過；確認審計後恢復有效；別人的確認仍可解鎖 | **審計後換成未上鎖訊號**；審計後改選定方案、`newEvidence`、`lockRationale`、`expectations`、`level` 各一；C 級已提交後移除訊號，在開發期、曝露期與 `BLOCKED_USER` 各測一次；移除已提交的 `patchKeys`；曝露期改寫 `expectations`、`exposure`；曝露的 `key` 為 `exposure-0`、`exposure-01`、帶後綴或序號超過筆數；缺 `review`；兩個訊號只寫一個；`review` 內容不同；帳本引用不存在或未引用該訊號的工作包；**只涵蓋自身修補的確認解開別人的鎖**；自身修補再現仍上鎖 |
| 4 | 該目錄內新增、刪除、改權限仍列為改動 | **三個命令開啟該目錄內的檔案**，見下方；`scope.write` 與該目錄相交，包括 `docs/**`；直接對該類路徑呼叫內容讀取函式 |
| 5 | 範圍不相交的兩個 `IMPLEMENT` | **兩份紀錄原可分填不同 `workspace` 避開比對**，改為同樣情境必得 `scope_conflict`；帶 `workspace` 的舊格式被拒；`VERIFY`、`POST_AUDIT`、`ACCEPTED_OFFLINE` 期間基準與範圍重疊 |
| 6 | 未落地時退回 `DESIGN`、`IMPLEMENT`、`VERIFY` 各一，之後可重新走到驗收；簡查搭配 `signals` 可完整走到 `CONFIRMED`；`newEvidence: null` 可寫 `review` | **規格改變後只能退 `VERIFY`**；已落地仍退回；設計審計失效時退回 `IMPLEMENT`；由 `ACCEPTED_OFFLINE` 退回 `IMPLEMENT`、`DESIGN` 計入 `rework`，退回 `VERIFY` 不計；`effect: none` 搭配 `signals`；`patch` 的 `effect` 或 `commits` 不符；`newEvidence` 的 `refs` 為空 |
| 7 | 單一提交、分次提交取最後一個、只提交自己的檔案而別人的基準改動仍留在工作區、別人的基準改動（含刪除）已原樣提交、合併提交；`base.entries` 為空且查不到 `base.commit`；落地後工作區另有改動 | **`landed.commit` 為較早祖先**；提交漏了一個已驗收檔案、多了一個檔案、只差可執行位元；**提交含有基準檔案的第三種內容**：基準記為修改、刪除、未追蹤新增各一；提交含連結或子模組；`base.entries` 不為空而查不到 `base.commit`；引用非最後一筆驗收；**第二次曝露沿用第一次的授權**；一筆授權被兩筆引用；事後才消耗；離開 `EXPOSED` 後，任一筆引用的授權綁定其他規格或範圍；缺第一次或第二次的曝露事件；run 數超過 `maxRuns`；阻塞返回沒有新項目 |
| 8 | **未暫存、已暫存、已提交的刪除得到相同摘要**；改名亦同 | 刪除範圍外的檔案仍得到 `scope_changed`；刪除後新增同名但內容不同的檔案，摘要改變 |
| 9 | 一般檔案照常掃描 | **工作目錄內的連結指向外部合成檔案**；**子目錄為連結**（`signals` 連到外部目錄），只得一筆 `not_a_file`，外部檔名不出現；上層目錄是連結；不可讀的子目錄；外部檔案含名單命中字樣時，結果只有 `not_a_file`，沒有內容命中 |
| 13 | loopback 測試下 `network: no` | `targetContact`、`realModelCalls`、`realRun` 各為 `yes`，即使有 `boundary_change` 授權；手冊與 V29 任一句子不同，或不承接欄位少列一個 |

**讀取監測（項 4、9）：** 臨時倉庫放入合成的 `docs/gates/` 檔案，分別為未改、已改與新增。以 `--import` 預載一支只供測試的模組，包裝 `node:fs` 的開檔與讀檔函式並呼叫 `syncBuiltinESMExports()`，把開啟的路徑寫入紀錄檔。對 `status`、`gate`、`digest` 各執行一次：

- 紀錄中沒有該目錄內的路徑；
- 紀錄中**必須**出現範圍內的一般檔案，證明監測確實生效；
- 以既有的假 `git` 紀錄，確認 `cat-file` 的參數不是該目錄內任何檔案的物件編號。

另把這些檔案設為不可讀，三個命令的結果與可讀時相同；以 root 執行時標為略過，不算通過。

**逐字一致：** V29 §12 的程式碼區塊必須等於 `record.ts` 全文。

### 6.2 批次產生器

| 項 | 正向 | 反例（粗體為原反例） |
| ---: | --- | --- |
| 10 | 整個 `node_modules` 為連結；一般安裝 | **只有 `node_modules/yaml` 連到倉庫外的同版本套件**；連到相鄰套件；`package.json` 單獨為外部連結，且以讀檔紀錄確認該外部檔案**沒有被讀取**；入口為外部連結。合成套件都不得被執行 |
| 11 | 真實解析結果與壞 YAML 的固定輸出；環境變數名為小寫或大小寫混用的 `flag` | 以假 `node` 輸出：**`{"ready":false}`**、`{"ready":1}`、多一個鍵；`category` 不在五個值內；`names` 為字串、含非識別字或未排序；`ports` 含字串、布林或 65536；`ok` 為 `true` 而 `services` 為空；`network_mode` 為其他字串。都回 `node_failed`，產生器不建立目錄，普查不改既有輸出 |
| 12 | 兩個鍵的上下限本身；五個舊分檔與自訂批次的產物不變 | **`minDispatchRemainingMs` 為 1、999、600001；`contextClosureMinOutputTokens` 為 1、1023、16385**；同一組值交給真正的 loader，接受與拒絕必須一致 |

- **快照：** 以計數包裝範本讀取，執行一次 `main()` 只讀一次。另在解析限制之後、產生之前改寫臨時副本的範例檔，產物與 `profileTemplate.sha256` 仍來自第一份位元組。傳入其他分檔的快照時，`tier_limits()`、`resolve_cli_budgets()` 與 `generate()` 都回 `invalid_eval_tier`；修改 `generate()` 取得的內容不影響快照。
- **與 loader 對照：** 範圍以 `releaseProfile.ts` 的匯出函式實際判斷，不在測試中另抄一份常數。

### 6.3 既有測試的影響

- **須改寫，因為它鎖住了要修的行為：** `devloop.test.ts:863` 斷言三種刪除狀態摘要不同；`:427` 斷言填 `worktree` 即不衝突；曝露授權的計數案例改為逐次配對，原有情形全部保留。
- **須補資料：** 完整審查的案例要有 `review` 事件；審計案例要有 `designDigest`；落地案例要有真實的提交內容。
- **隨 `blocked.json` 調整：** 以該案例檢查「拒絕而無理由」的測試，改為先填入完整的拒絕結果再移除理由，斷言不變。
- **錯誤碼提前：** 整份紀錄中，「取消未確認後仍派回退」與「前一筆回退仍為 `pending`」會先由結構回 `call_overlap`，到不了 F3、F8。兩者的函式層案例保留，另補整份紀錄的案例。
- **不得改動：** `alibaba-batch-config.test.ts` 對五個歷史分檔的既有斷言、`docs-lint.test.ts`、`docs-lint-baseline.json`，以及 `repo-boundaries.test.ts` 的名單與其他案例。

## 7. 相容性

- **紀錄：** 沒有既有紀錄，不需要轉換程式，也不接受舊格式。
- **命令列：** 三個命令、參數與結束碼不變。`digest` 多一個 `design` 欄位，`base` 少一個 `workspace` 欄位；`fallback_invalid` 的位置改含呼叫編號。
- **摘要數值：** `acceptance` 的計算改變，舊值不能比較；目前沒有保存舊值的紀錄。
- **批次：** 舊批次目錄與 `check_batch()` 的判定不變；CLI 參數不變；Python 介面只新增選用參數。`run_yaml_script()` 的 `expect` 只供內部使用，直接取代。
- **更嚴格的部分：** 同一工作包的實作必須依序進行；不合規的派單（包括使用未授權模型的非回退實作）不能靠後續實作補救，須結束該工作包並另開；曝露事件必須逐次寫入。

## 8. 實施順序與驗收

| 批次 | 內容 | 相依 |
| ---: | --- | --- |
| 1 | 項 10、11、12，以及 V28 對應章節 | 無 |
| 2 | 項 4、8、9、5：列舉、摘要、安全讀取與並行 | 無 |
| 3 | 項 1、2：呼叫與審計的逐筆檢查 | 批次 2 的摘要定義 |
| 4 | 項 3、6：設計摘要、帳本與狀態 | 批次 3 |
| 5 | 項 7：落地與曝露配對 | 批次 2、4 |
| 6 | 項 13、14 與其餘文件同步 | 批次 1–5 |

- 批次 1 與 2 的檔案不重疊，可並行；批次 2–5 共用 `record.ts`、`gate.ts`，必須序列化。每批都同步 V29 §12，逐字一致的檢查才會通過。
- 每批先寫會失敗的原反例，再改程式。任一批完成後都可停下，不會留下互相矛盾的兩套規則。

```bash
npm run check
npm run devloop -- status
python3 -B -I tests/manual/alibaba-batch-config.py --self-test
python3 -B -I tests/manual/alibaba-eligibility.py --self-test
python3 -B -I tests/manual/post-fix-verify.py --self-test
git diff --check
```

- 本規格屬 B 級且碰到敏感路徑：實作前後都須由政策指定的審計模型獨立審計，實作後審計安排在驗收之後。
- 已知的 `eval-diagnostics.test.ts:90` 時序偶發失敗不在範圍內；遇到時記錄次數並重跑，不改該測試。

## 9. 風險與未驗證邊界

| 項目 | 處置 |
| --- | --- |
| 檢查增加人工填寫量 | 新增必填值只有四類：`designDigest`、`exposures`、`landed.verification` 與簡查的 `effect`。是否值得由 §2.14 的複審決定 |
| 紀錄自洽但不屬實 | 時間、摘要與審計結論都由人工填寫；工具只能發現不一致，不能證明事情發生過 |
| 範圍改變後，舊回退的 F6 事實無法重算 | 已由 V31 的派單快照補上，A、B、C 級都適用；C 級沒有必要的實作後審計，另須主控檢視完整差異 |
| 工作期間政策改動多次，某筆實作所用的版本已不在三個候選內 | 該筆實作會得到 `call_policy_unknown`，不限回退；須另開工作包 |
| 派過實作後才調高級別 | 除「不帶規格的 C 級升為 B 級」外，可能無法繼續（§2.1）。寧可另開工作包，不為少數情形增加例外 |
| `docs/gates/` 既有檔案只改內容 | 工具不讀內容，不會發現；由主控以 Git 狀態核對 |
| 倉庫日後設定換行轉換或內容過濾器 | 工作區位元組會與提交內容不同，`landed_content` 與改動判斷都會拒絕。目前沒有 `.gitattributes` |
| 同一秒內的先後 | 時間只到秒，無法區分；以呼叫編號與摘要輔助 |
| 多個 worktree 提交了持有中的紀錄 | 保守回報衝突；依契約不提交 |

**完成後可宣稱的範圍：** 上述反例被離線契約測試攔下。流程是否減少返工、回退品質、`eval-current` 在真實模型上的行為與遠端 CI 都仍為**未驗證**；曝露狀態維持「未曝露」。

## 10. 待使用者裁決

實作前審計認為前兩項預設合理，本規格按預設保留；使用者仍可改變。

| 問題 | 本規格的預設 | 結果 |
| --- | --- | --- |
| 設計起草模型是否須等於政策的設計角色 | 不限制，只要求列入作者並由他人審計（§2.2） | 已實作 |
| 工作包是否可承接需要真實執行的開發工作 | 不承接，回 `boundary_unsupported`（§2.13） | 已實作 |
| 審計模型不可用時，如何接受使用者改派的模型 | 沿用 V29 §10 的已知缺口，本規格不處理 | 由 [V33](2026-12-25-design-v33-development-workflow-governance.md) §2 處理：使用者逐次授權名單中的替代者 |

## 11. 審計意見處置

### 11.1 實作前審計（Gemini 4 Neon）

結論為方向可行，須先修 3 項 Blocker、4 項 Major，另有 5 項 Note。**全部採納**，待覆核。

| 編號 | 意見 | 處置 | 位置 |
| --- | --- | --- | --- |
| BL-1 | F6 只比對摘要與時間，先放無效審計即可較早回退 | 採納：審計在派單當時須完整有效，並與目前有效性共用同一函式 | §2.1、§6.1 項 1 |
| BL-2 | 較早的非回退實作可用任意模型 | 採納：每筆呼叫逐一比對；只保留升級前 C 級歷史的例外 | §2.1、§6.1 項 1 |
| BL-3 | 無條件疊上基準，會蓋掉提交中未驗收的內容 | 採納：明訂與驗收相同的集合規則，疊上前先核對，查不到基準提交時拒絕 | §2.7、§6.1 項 7 |
| MJ-1 | 手動定為 A 級時漏查授權；規格摘要可能同為 `null` | 採納 | §2.1 |
| MJ-2 | 曝露期凍結範圍、授權綁定重查、訊號檢查位置與帳本反向格式未寫死 | 採納，四項皆寫明 | §2.3、§2.7 |
| MJ-3 | 改動清單漏了開發手冊 §2.1 的承接範圍 | 採納，並同步 V29 §2.6 與 §4.2 | §2.13、§4、§5 |
| MJ-4 | 遞迴列舉可能進入連結的子目錄 | 採納：手動逐層 `lstat` | §2.9、§6.1 項 9 |
| NT-1 | `FLAG` 篩選不分大小寫；測試直接呼叫解析函式 | 採納 | §2.11、§4 |
| NT-2 | 先確認 `package.json` 位置再讀取 | 採納 | §2.10 |
| NT-3 | 三個函式都應拒絕不符的快照 | 採納 | §2.12 |
| NT-4 | 阻塞案例與 `pending` 契約矛盾 | 採納 | §2.1、§4、§5 |
| NT-5 | 返工指標未計入新的退回路徑 | 採納 | §2.6、§5 |

**審計未涵蓋：** 沒有執行命令或測試；沒有逐行讀完 `alibaba-batch-config.py` 與 eval 測試；沒有檢視未變更的 `apps/`、`packages/`、`product/` 與 `docs/gates/` 內容。

### 11.2 實作後審計（Gemini 4 Neon）

Gemini 4 Neon High 對 V30 A（`2ec56c6f`）與 B（工作區 diff）做實作後獨立唯讀審計：無 Blocker、無 Major，結論可接受；三項 Note 分別為本節收尾同步、`verificationProblems` 變數可日後合併、`orphanProblems` 對非標準 `review` 鍵名僅備註。所有 14 項與 V30 §2.1–§2.14 均核實完成，未發現新邊界或安全退化。

## 12. 實作與驗收結果

- 提交：規格 `5ff2f8ec`；V30 A（項目 10–14）`2ec56c6f`；V30 B（項目 1–9）為本提交。
- 主控獨立驗收（2026-12-25）：`npm run check`（89 檔／3,442 項）、`npm run devloop -- status --json`（目前無紀錄，exit 0）、`git diff --check` 全部通過；A1/A2 Python self-test 全過；`docs-lint`、`repo-boundaries`、`workflow-policy`、`root-instructions` 隨全套測試通過，未調高 lint 基線。
- 測試覆蓋：15 個原反例先在舊碼失敗、修正後通過；突變測試 44 個（最終全部被測試抓到）；`docs/gates/` 開檔監測、`landed_content` 基準第三版本、逐筆回退／審計時間與 actor、exposures 逐次授權配對等皆有正反案例。
- 實作後獨立審計：Gemini 4 Neon High 無 Blocker／Major，可接受；V29 §12 與 `record.ts` 逐字一致的契約測試通過。
- 邊界：只完成 V30 無模型加固；V29 步驟 3–5、真實模型行為、遠端 CI、真實工作包流程效益仍為未驗證；曝露狀態維持未曝露。
