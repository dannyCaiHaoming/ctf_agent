# V33：開發流程治理（替代審計、V32 流程補齊、文件一致性與偶發測試）

**狀態（2026-12-25）：已實作並通過無模型驗收（typecheck、build、npm test 93 檔／3,974 項）與 Gemini 4 Neon 實作後審計；只處理開發流程，不改解題行為，不授權真實 run。**

## 0. 範圍、依據與 Non-Goals

- **依據：** [目前仍存在的問題](../analysis/2026-12-25-current-remaining-issues.md) 的 B1–B8 與 §3；[V29](2026-12-25-design-v29-devloop-mvp.md) §10 的已知缺口；[V30](2026-12-25-design-v30-audit-hardening.md) §10、[V31](2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) §10 的待決項；[開發手冊](../../multi-model-arch-dev-workflow.md) §1、§3、§4。
- **本輪做四件事：**
  1. 讓使用者能在 Codex 不可用時，按工作包授權指定的替代審計模型（B1，§2）。
  2. 在 V32 規格記錄已完成的實作後審計，並揭露缺少的紀錄（B2，§3）。
  3. 修正文件之間互相矛盾或過時的敘述（§4）。
  4. 查清兩個偶發測試的原因，只修已證實的部分（B5，§5）。
- **不做：**
  - 解題 agent 的 A1–A8。V32 審計已確認 A3、A4 成立，修正另開工作包。
  - 不改 `apps/`、`packages/`、`product/`、`config/`、`package-lock.json`。
  - 除替代審計必需的核對外，不新增 devloop 檢查；V29 §1.4 的必要性複審照原定時點進行。
  - 不改首選審計模型，不放寬 `eval-diagnostics` 的斷言，不調高任何 lint 基線，不改寫既有的歷史文件或舊索引列。

## 1. Step 0 根源審查

| 問題 | 已查到的事實 | 根源與分類 | 決定 |
| --- | --- | --- | --- |
| B1 審計沒有替代途徑 | `gate.ts` 的 `auditFaults()` 要求審計呼叫的 `actor` 與 `policy.roles.audit` 完全相同；`brief.ts` 的派單、重取與確認審計也直接取同一欄位。使用者改派模型時，唯一做法是改政策檔 | 設計缺口：獨立性規則和「指定哪個模型」被寫成同一個條件。Codex 額度是外部限制，工具修不了 | 替換：分開「誰有資格」與「這次由誰審」 |
| B2 V32 未走工作包流程 | V32 改了 `control/` 與 `opencode-plugin/`，屬 B 級敏感；規格沒有 Step 0 紀錄與審計處置。實作後審計已在本規格起草後完成，但 V32 規格與索引仍寫待補 | 流程漏接。當時的工具不會主動發現「沒有建立工作包的改動」 | 記錄真實審計並揭露缺口，不補造紀錄 |
| 文件矛盾 | V29 的驗收結果有一行說 `brief` 等仍為後續，與上一行及狀態行相反；V31 兩處以現在式寫「沒有任何紀錄」，但已有 `WP-20261225-01` | 文件問題：回填後沒有同步 | 逐處修正（§4） |
| B5 `eval-diagnostics` 偶發失敗 | 被比較的兩個時間使用不同起點，而且服務窗的終點可能晚於引擎關閉（§5.1） | 量測定義問題；已重現 | 已修正：只改量測腳本，保留原斷言 |
| B5 `role-compression-and-dispatch` 偶發失敗 | 測試固定等 20 ms，負載下提交回呼還沒被呼叫（§5.2） | 測試等待條件問題；已重現 | 已修正：改等回呼事件，不改產品程式 |

**考慮過但不採用的做法：**

| 做法 | 不採用的原因 |
| --- | --- |
| 保持現狀，一律等 Codex | 可行但會阻塞所有 B 級工作；使用者已要求設計替代規則 |
| 每次把 `roles.audit` 改成當時可用的模型 | 使進行中的摘要全部失效，也讓「換審計者」看起來像一般資料修改，沒有逐次授權可查 |
| 移除 `actor` 核對，只看是否為作者 | 任何模型都能審，包括能力未知的模型，等於降低審計要求 |

## 2. 替代審計（B1）

### 2.1 規則

1. **首選不變。** `roles.audit` 仍是 Codex GPT 6.3 Astra。沒有替代授權時，行為與現在完全相同。
2. **替代者只能來自政策名單。** 名單的長度、順序與適用範圍在 `policy.ts` 寫成 literal；只改資料不能增加替代者或擴大範圍。
3. **每次使用都要使用者授權。** 名單只表示「可以向使用者申請」，不是預先授權。主控不得自行切換。
4. **授權只解除「必須是首選模型」這一條。** 作者與實作者排除、blocker、順序、摘要、F1–F11 全部照舊，任何授權都不能解除。
5. **不能用換人來取得較好的結論。** 理由只能是額度不足、服務不可用或安全拒絕。前一位審計者提出的 blocker 會留在紀錄，替代者須用原編號處理，且不能否決（§2.6）。
6. **如實揭露。** 使用替代審計的工作，須在規格驗收欄寫明模型、理由與「未經首選審計」。

### 2.2 候選模型評估

「作者」包含規格起草者與全部設計呼叫的模型；「實作者」包含本工作包所有實作呼叫的模型，中斷的也算。兩者對實作前與實作後審計都排除。同一型號換一個會話仍是同一個審計者，不算獨立。

| 模型 | 獨立性 | 已知證據 | 結論 |
| --- | --- | --- | --- |
| Gemini 4 Neon High | 政策的設計角色。按標準流程由它起草時，實作前後都不可審；規格由其他模型起草時可審 | 曾審 V28–V31 的實作，找到 V29 的 3 Blocker／3 Major 與 V31 的 4 Major。但 V29 修正後，Codex 延遲覆核仍促成 V30 的 14 項修正 | **第一替代**，可審敏感路徑。能找到真問題，但不能當成與 Codex 等效 |
| Claude Sonnet 5.6 | 不是 A、B 級的作者或首選實作者時可審。與 Opus 5.6 同一供應商，盲點可能相關；這是推論，沒有量測 | 本倉庫沒有 Sonnet 擔任審計的紀錄，能力 `unknown` | **最後替代**，只限不含敏感路徑的 B 級工作包 |
| Claude Opus 5.6 | A、B 級的首選實作者，所以標準流程的實作後審計一定不可審；V28–V31 也由它起草，實作前同樣不可審 | 只有設計和實作都由其他模型完成時才有資格，例如 Gemini 設計、DeepSeek 回退實作 | **不列入名單**。符合資格的情況太少，不值得增加一條途徑 |
| DeepSeek V4.1 Flash Max | 主控兼回退實作者 | 手冊規定主控不能兼任審計 | 不可用 |

**各種組合下，Codex 不可用時能找誰：**

| 作者 → 實作者 | 不含敏感路徑的 B 級 | 含敏感路徑、A 級，或任何 C 級審計 |
| --- | --- | --- |
| Opus → Opus（V28–V31 的情況） | Gemini；再不行用 Sonnet，但同供應商，獨立性較弱 | Gemini；再不行等 Codex |
| Gemini → Opus（標準流程） | Sonnet | **等 Codex** |
| Gemini → DeepSeek 回退 | Sonnet | **等 Codex** |
| 任何作者 → Sonnet（C 級升為 B 級） | Gemini（非作者時），否則等 Codex | 同左 |

**C 級的審計**有兩種：上鎖的 C 級必須做設計審計，未上鎖的可以自願做。兩種都可以用 Gemini，都不能用 Sonnet：上鎖表示同一問題已多次修補而沒有結果，需要較強的審計；Sonnet 又是 C 級的首選實作者。自願審計若只能找 Sonnet，就不做，由主控複檢。

因此「不能用 Gemini 時改用 Claude」的答案是：**Sonnet 5.6 可以有條件使用，Opus 5.6 不行。** 若預期 Codex 長期不可用，敏感工作應由 Opus 起草規格，保留 Gemini 的審計資格；這是派單時的安排，不需要改規則。

**Sonnet 的啟用前校準（需另行授權模型呼叫）：** 讓 Sonnet 唯讀審計 V30 修正前的提交 `af1ed353`，不提供 V30 規格，再與 V30 已確認的 14 項比對，記錄找到、漏掉與誤報的數量。沒有校準也能按上表使用，但每次授權時須告知使用者能力未經量測。校準結果不好時應移出名單，不調整比對標準。

### 2.3 政策檔

`schema` 與 `version` 都升為 `3`，`roles` 新增兩個角色，並新增名單：

```json
{
  "roles": {
    "auditSubstitute":  { "provider": "antigravity", "model": "gemini-4-neon", "options": { "thought_level": "high" } },
    "auditLastResort":  { "provider": "claudeAgent", "model": "claude-sonnet-5-6", "options": {} }
  },
  "auditSubstitutes": [
    { "role": "auditSubstitute", "sensitive": true },
    { "role": "auditLastResort", "sensitive": false }
  ]
}
```

- `auditSubstitutes` 用固定長度的 tuple，`role` 與 `sensitive` 都是 literal；順序就是順位。
- `sensitive: false` 表示只能審「級別為 B，且寫入範圍不含敏感路徑」的工作包。A 級與所有 C 級都不符合。
- `policy.ts` 以 `refine` 要求 `audit`、`auditSubstitute`、`auditLastResort`、`implementFallback` 四者的模型互不相同。比較時忽略大小寫、空白與模型名稱的供應商前綴，否則主控可以換一個供應商名稱進入名單。
- Sonnet 的 `options` 先與 `implementC` 相同。實作前以 T3 模型目錄核對能否指定推理強度；能指定才填入 `auditLastResort`，並同步開發手冊 §1 與契約測試。`implementC.options` 維持 `{}`。
- `schema: 2` 的政策比照 V31 對 `schema: 1` 的處理：不列為候選，引用它的呼叫回 `call_policy_unknown`。`WP-20261225-01` 沒有任何呼叫、審計或授權，不受影響；實作前須重新確認。

### 2.4 紀錄與輸入結構

`authorizations[]` 新增 kind `audit_substitute` 與 `substitute` 欄位；`dispatch` 新增三個欄位。`WorkRecord.schema` 維持 `1`，因為現有紀錄的 `calls` 與 `authorizations` 都是空清單。

```ts
// record.ts：authorizations[]。只有 kind 為 audit_substitute 時不為 null。
substitute: z.object({
  phase: z.enum(['design', 'post_implementation']),
  actor,                                         // provider、model、options 全部綁定
  reason: z.enum(['quota', 'unavailable', 'safety_refusal']),
  after: count.positive().nullable()             // 較高順位審計者中斷的呼叫；沒有派出過則為 null
}).strict().nullable()

// record.ts：dispatch，每一筆呼叫都有
level,                                           // 派單當時的級別
scopeSensitive: z.boolean(),                     // 只由當時的政策與 scope 計算，不含工作區改動
auditAuthorization: count.positive().nullable()  // 使用首選審計，或不是審計呼叫時為 null

// record-input.ts：CallInput 新增一欄。省略等於 null，所以 V31 的輸入檔不必修改。
auditAuthorization: seq.nullable().default(null)
// 並 refine：不為 null 時 role 必須是 audit 或 review

// record-input.ts：依 kind 分成兩種輸入，既有三種 kind 的欄位不變。
export const AuthorizationInput = z.discriminatedUnion('kind', [
  z.object({ kind: authorizationKind.exclude(['audit_substitute']), evidence: text, covers, callSeq: seq.nullable(), run: runGrant.nullable() }).strict(),
  z.object({ kind: z.literal('audit_substitute'), evidence: text, role: z.enum(['auditSubstitute', 'auditLastResort']),
    reason: z.enum(['quota', 'unavailable', 'safety_refusal']), after: seq.nullable() }).strict()
]);
```

**寫入授權時，工具負責填寫：** `phase` 取自目前狀態（`AUDIT` 或 `POST_AUDIT`；`BLOCKED_USER` 取停下前的狀態），`actor` 依 `role` 取自政策，`covers` 為空清單，`run` 與 `binds.callSeq` 為 `null`。規格須存在，而且磁碟內容的摘要等於 `spec.digest`，與 `boundary_change` 相同。

**結構檢查（只看紀錄本身）：**

- `substitute` 不為 `null` 與 kind 為 `audit_substitute` 必須同時成立；此時 `binds.specDigest` 不得為 `null`。
- `after` 不為 `null` 時，指向的呼叫必須：
  - 存在，且角色與 `phase` 相符（`audit` 或 `review`）；
  - 已結束，且 `endedAt` 不晚於授權的 `at`；
  - 結果與理由相符：`safety_refusal` 對應同名結果；`quota` 與 `unavailable` 對應 `service_failure`、`unknown` 或 `cancelled`；
  - 模型不同於本次的 `substitute.actor`。
- `reason` 為 `safety_refusal` 時 `after` 必填。沒有派出就知道額度不足時，`after` 為 `null`，由 `evidence` 說明。

`gate` 另外核對 `after` 的模型是首選審計，或名單中順位較高的替代者。因此非敏感 B 級可以在 Gemini 拒絕後再授權 Sonnet，此時 `after` 指向 Gemini 的呼叫。

### 2.5 派單當時的資格

替代資格必須以派單當時的內容判斷。否則一次合規的 Sonnet 審計，會因為日後範圍改為敏感而使較早的回退失去 F6。

- `level` 與 `scopeSensitive` 由 `record call` 寫入，之後不改。判斷歷史呼叫時用這兩個快照，加上該呼叫 `policyDigest` 對應的政策。
- `snapshotKept()` 在能重算時核對快照：`scopeDigest` 與目前相同時核對 `scopeSensitive`；`designDigest` 與目前相同時核對 `level`。**兩者條件不同：** `level` 屬於 `designDigest`，級別可以在範圍不變時提高；只看 `scopeDigest` 會把合法的歷史呼叫判為不符。
- 目前有效的審計除了快照，也核對目前的 `record.level` 與敏感判斷，後者包含工作區實際改動的檔案。
- 既有的 `levelAt()` 不改，仍只用於實作呼叫。

### 2.6 核對方式

`record.ts` 新增一個只看紀錄的函式，判斷審計呼叫引用的授權是否成立；`gate.ts` 再核對名單與範圍，得出「這次應由誰審」。`auditFaults()`、`auditProblems()`、`prepareCall()` 與 `refetchCall()` 共用這個結果，不各自讀 `policy.roles.audit`。

`gate` 的 `dispatchProblems()` 目前略過所有非實作呼叫。改為對每一筆 `audit` 與 `review` 呼叫核對政策版本、替代資格與授權，包括尚未收錄、執行中與失敗的呼叫。`auditFaults()` 只看最後一筆已收錄的審計，不足以攔下它們。

| 項目 | 規則 |
| --- | --- |
| 有效條件 | kind 正確；`at` 不晚於派單；`phase`、完整 `actor`、工作包與 `scopeDigest` 相同。`confirms` 為 `null` 時，`specDigest` 也必須與授權相同 |
| 確認審計 | 原審計的呼叫必須引用**同一筆** `auditAuthorization`。多輪確認逐筆成立；規格可以已修改，範圍不行。首選審計的兩端都是 `null`，結果與現在相同 |
| 使用次數 | 引用替代授權的呼叫以 `(auditAuthorization, confirms)` 分組，每組最多一筆，只有下一列的重試例外 |
| 重試 | 同組第一筆以 `service_failure` 結束，結束時間不晚於第二筆派單，兩筆的規格與範圍摘要相同，且中間沒有同角色而結果不是 `service_failure` 的呼叫時，允許第二筆。第三筆、拒絕、取消或結果不明之後的呼叫都不允許 |
| 重試用盡 | 須取得新授權並重做完整審計。新授權不能接續舊授權的確認鏈 |
| 消耗 | `consume()` 只在 `consumedAt` 為 `null` 時寫入，所以重試與確認審計不改寫已提交的授權 |
| 重新取得派單 | 該授權的第一筆呼叫要求 `consumedAt` 等於 `startedAt`；重試與確認審計要求 `consumedAt` 不為 `null` 且不晚於 `startedAt` |
| 獨立性 | 排除名單由一個函式產生，供派單、收錄與 `gate` 使用：全部設計呼叫、該審計之前的全部實作呼叫（不限 `completed`），以及較早審計的 `authors`。實作前與實作後審計相同；設計呼叫的取樣範圍見下方 |
| 中途換審計者 | 不能用 `confirms` 接續別人的審計，須做完整審計 |
| 首選恢復可用 | 直接派首選，不需授權；它做完整審計，不接續替代者的審計 |
| 回退當時的審計 | F6 使用同一函式，以當時的政策、快照與授權判斷 |

**排除名單的理由：** 主會話手寫規格時沒有設計呼叫，作者只出現在設計審計的 `authors`。若實作後審計只掃描呼叫，該作者就能審自己的工作。退回設計時，先前的實作者也可能審自己寫過的內容。

**設計呼叫的取樣範圍：** 共用函式須由呼叫端指定範圍，不能一律掃描全部。

- 目前的審計：`auditProblems()` 維持掃描全部設計呼叫，較晚的設計會使舊審計失效。
- 歷史判斷：`auditedBefore()`（F6）與逐筆核對只取該審計呼叫之前的設計呼叫，即保留現有的 `designCalls(record, audit.callSeq)`。否則回退之後新增的設計呼叫，會使當時合規的回退失去 F6。

**Blocker 的所有權：** `openBlockers()` 改為記錄每個未解決編號由誰首次提出。

- 編號尚未開啟時才記錄提出者。其他審計者之後重列 `open` 或 `deferred`，不改變提出者。
- 任何合格的審計者都可以在核對證據後標 `fixed`。
- `rejected` 只有提出者本人標記才有效。
- 修改規格不會自動清除 blocker。解決方式只有兩種：由提出者標 `rejected`，或修訂後由任一合格審計者以原編號標 `fixed`。
- `hasLockOpinion()` 使用同一規則：對其他審計者提出且仍未解決的 `root.lock` 意見標 `rejected`，不算已處置。未解決的意見取自全部設計審計，包括確認審計以 `confirms` 跳過的中間審計。
- `brief` 列出未解決的 blocker 時，若提出者不是這次的審計者，附註「只能標 `fixed` 或保留」。首選審計自己的派單文字不變。

「前一順位是否真的不可用」工具無法證明，由使用者授權時判斷。同一模型拒絕後能否再次授權，也由使用者決定。

### 2.7 錯誤碼與輸出

只新增三個代碼。結構層的退出碼沿用 `structureCode()`，不另訂。

| 發生位置 | 情況 | 代碼 |
| --- | --- | --- |
| `record authorization` | 輸入的 `role` 或欄位不合法 | `input_invalid` |
| 同上 | 狀態不對；沒有規格或規格已變 | `record_state` |
| 同上 | 替代者已在排除名單 | `audit_self` |
| 同上 | `after` 的模型不是首選，也不是名單中順位較高的替代者；寫入前就拒絕 | `audit_substitute_unlisted`（新增） |
| 同上 | 最後替代用於敏感路徑、A 級或 C 級 | `audit_substitute_scope`（新增） |
| 結構層 | `substitute` 與 kind 不相配；`after` 的狀態、時間、結果或模型不符 | `authorization_substitute`（新增） |
| 結構層 | `after` 指向不存在或角色不符的呼叫 | `ref_call` |
| 結構層 | 呼叫引用的授權種類、階段、模型、摘要或時間不符；確認鏈的授權不同 | `ref_dispatch` |
| 結構層 | 已被引用的授權，`consumedAt` 為 `null` 或不等於第一筆引用呼叫的 `startedAt` | `ref_dispatch` |
| 結構層 | 同組超過允許次數 | `authorization_reused` |
| `brief`、`record call` | 引用的授權不存在或不符；首次使用時 `consumedAt` 已有值。重試與確認審計時仍為 `null` 的情況，結構層已先拒絕 | `call_authorization` |
| 同上 | 超過次數；替代者在排除名單；資格不符；接續別人的審計 | `authorization_reused`、`audit_self`、`audit_substitute_scope`、`call_confirms` |
| `gate`，每筆審計呼叫 | 政策版本不明 | `call_policy_unknown` |
| 同上 | 審計者在該呼叫之前的排除名單中，不論是否引用授權 | `audit_self`，位置為該呼叫 |
| 同上 | 授權中的模型或 `after` 的模型不在當時的名單或順位 | `audit_substitute_unlisted` |
| 同上 | 派單當時資格不符 | `audit_substitute_scope` |
| 同上 | 沒有引用授權，而完整 `actor`（provider、model、options）不等於當時的首選設定 | `authorization_missing`，位置為該呼叫 |
| `gate`，目前的審計 | 已收錄的審計無效 | `design_audit_invalid` 或 `post_audit_invalid`。既有的 `reviewer`、`actor` 原因不變，新增 `authorization` 與 `substitute` |

同一筆呼叫已在「目前的審計」一列回報 `reviewer` 或 `actor`，或引用該審計的回退已回報 `fallback_invalid`（F6）時，不再回報 `authorization_missing`，既有斷言因此不變。其餘審計呼叫沒有別的檢查會看到，一律回報（V29 §4.3）。

**`brief --json`** 新增中繼欄位，不寫進派單文字，也不進入 `promptDigest`：

```ts
auditor: {
  authorization: number | null,
  higherRanked: Array<{ role: 'audit' | 'auditSubstitute', model: string, eligible: boolean }>
} | null   // 不是審計派單時為 null
```

`higherRanked` 只列順位較高的審計者，以及它是否被排除名單擋下；不代表服務可用，也不影響是否允許派單。

**`status --json`** 的每筆 `records[]` 新增欄位；沒有使用替代審計時為空清單。純文字輸出對應每筆一行。

```ts
substituteAudits: Array<{ phase: 'design' | 'post_implementation', model: string, reason: 'quota' | 'unavailable' | 'safety_refusal', authorization: number }>
```

每個階段只看最後一筆已收錄的審計，所以最多兩筆。之後改由首選審計時不再列出，歷史仍可從紀錄查到。

### 2.8 不可破壞的不變量

1. `auditAuthorization` 為 `null` 時，首選審計的派單文字與有效條件和 V31 相同。只有兩點較嚴：每筆審計呼叫都核對政策版本；`authors` 須列出先前的實作者與已知作者，工具會自動填入。
2. 沒有使用者授權，任何非首選審計都不能使工作包進入 `READY` 或 `ACCEPTED_OFFLINE`。
3. 作者與實作者不能審自己的工作，授權不能改變這一點。
4. 換審計者不能否決或清除別人未解決的 blocker。
5. 授權先於派單，不能事後補上，也不能跨授權接續。
6. 目前的審計在規格、範圍、政策或設計改變後照樣失效；當時合規的歷史呼叫不因日後改變而違規。

## 3. V32 流程補齊（B2）

**原則：** 不補建工作包紀錄，也不把 V32 寫進訊號帳本。事後填寫的紀錄會帶有不真實的派單時間與摘要。V33 只更新 V32 的文件，不改它的程式。

### 3.1 審計結果

實作後審計已由 Gemini 4 Neon 以替代審計者身分完成，對象為提交 `a38129ac`：**0 Blocker、3 Major、4 Note。** 下表已對照審計結果整理。

| 編號 | 內容 | 處置 |
| --- | --- | --- |
| M1（A3） | 工作簿容量順序倒置：為了放入新欄位，先壓短既有的 `facts` 與 `refuted` | 未修，另開工作包 |
| M2（A4） | 去敏不對稱：部分欄位沒有重新清洗，旗標樣式的來源也不一致；事後登記或只在 run 清單中的機密可能以明文輸出 | 未修，另開工作包，與 M1 分開列反例 |
| M3 | 沒有 Step 0 與實作前審計的存檔，狀態也未揭露 | 由 V33 補揭露（§3.2） |
| N1 | 測試鎖定精確字元數 | 併入後續工作包評估 |
| N2 | `recent` 清單的清洗時機 | 併入後續工作包，與 M2 一起核對 |
| N3 | `scrubRecordMissingPrimitives` 的鍵可能衝突 | 併入後續工作包，先寫反例 |
| N4 | U7 與 V23 診斷沒有註記 V32 | 由 V33 補上（§4） |

### 3.2 V32 規格的修改

1. 新增「審計處置」一節，寫入 §3.1 的表格，並寫明：
   - V32 在工作包流程之外完成，級別為 B 級敏感。
   - Step 0 與實作前審計：沒有找到紀錄，記為 `unknown`。找到派單證據時再補連結，不事後推定。
   - 實作者：`a38129ac` 的 Git 作者是倉庫維護者，只有 `Co-Authored-By` trailer 標示 Claude Opus 5.6。據此把 Opus 列入實作者而排除，但 trailer 不能證明各段程式由誰寫成。
   - **審計者的獨立性：** 倉庫沒有 V32 規格的起草紀錄；提交 `a38129ac` 的 Git 作者為倉庫維護者，僅 `Co-Authored-By` trailer 標示 Claude Opus 5.6，查無 Gemini 參與紀錄。使用者於 2026-12-25 授權 Gemini 4 Neon 暫時擔任替代審計者，主控據此完成 V32 實作後審計。倉庫內容無法證明全部起草對話，此為可取得的證據層級，寫入時如實註明。
   - 未經首選審計。Codex 恢復後，建議對 M1、M2 的修正一併做延遲覆核。
2. 狀態行改為（不超過 160 字）：「已實作；實作後審計完成：0 Blocker、3 Major，其中 2 項程式問題待後續工作包；Step 0 與實作前審計 `unknown`；真實模型行為未驗證」。
3. 索引列同步相同結論，格式見 §4。

沒有 blocker 表示現有規則不阻止驗收，但 M1、M2 修正前，V32 不寫成「審計通過」。

### 3.3 後續工作包

M1、M2 與 N1–N3 涉及 `apps/launcher/src/workbook.ts` 與 `control/`，屬 B 級敏感，走完整流程：先寫會失敗的反例，再定修正。M2 應統一清洗入口，不逐欄補。若由 Opus 起草規格與實作，Codex 不可用時可另行授權 Gemini 審計，Sonnet 不可用。

## 4. 文件與狀態一致性

| 位置 | 修改 |
| --- | --- |
| V29 §13 的「邊界」行 | 改為：`brief`、`record`、`verify`、回退 gate、`leak-scan`、`index` 已由 V31 完成；仍未驗證的是遠端 CI、`codex.sh` 型號探測、`implementer-high` 派單與流程效益 |
| V29 §2.1「各角色的適用範圍」表 | 「方案設計、審計」列：主控仍不能兼任審計；審計可依 V33 §2 取得逐次授權，改用名單中的模型 |
| V29 §3.2 | 「派單快照」補 `level`、`scopeSensitive`、`auditAuthorization`；授權說明補 `audit_substitute` 與 `after` 的規則；「編號與引用」補 `after` |
| V29 §4.3 有效設計審計與實作後審計 | 審計者改為「首選，或經授權的替代者」；補排除名單與 blocker 所有權 |
| V29 §5.1 | 補 `CallInput`、`AuthorizationInput`、`brief --json` 與 `status --json` 的新欄位 |
| V29 §10 已知缺口 | 指向 V33 §2，刪除「修改政策檔」的做法 |
| V29 §12 | 與新的 `record.ts` 逐字同步 |
| V30 §10 | 表格加「結果」欄：起草模型不限制，已實作；不承接真實執行，已實作；審計替代，由 V33 處理 |
| V31 §10 | 表格加「結果」欄：三項預設均已實作，使用者於 2026-12-25 裁決沿用 |
| V31「相容前提」與「舊政策」兩行 | 改寫為 V31 實作當時的前提，並註明之後已建立 `WP-20261225-01` |
| V32 規格 | 依 §3.2 |
| 遺留審計清單的 U7、V23 診斷 §7 的進度註記 | 各加一句：V32 已提供缺原語欄位、方向計數與停滯訊號；停損與有效實驗判定仍未做 |
| 開發手冊 §1、§3.3、§4 Step 2、工作包紀錄 | §1 新增兩個替代角色列；安全拒絕與服務失敗改為「停下詢問，可依規則授權替代」；說明 C 級限制、新授權種類、`brief --input` 欄位與揭露要求 |
| 產品運行與控制流導覽 §6 | 新增一小段：`decisionFacts` 的節奏事實、`host_facts.challenges[].direction` 的方向計數、`stagnation[]` 的停滯訊號，各寫來源與統計範圍，並說明它們只供模型參考、不觸發停止。內容取自 V25、V26 與 V32 §1，核對程式後再寫 |
| 規格索引 | 新增 V33 列；更新 V29–V32 受影響的列與更新日期 |

**索引格式：** 第三欄必須以「狀態（2026-12-25）」開頭，日期之前不能出現其他全形左括號或直線符號。V32 列用「已實作，審計有未修項目（2026-12-25）：…」；V33 列在整合時用「已定稿，待實作（2026-12-25）：…」，完成後再改。

歷史規格中描述當時狀況的句子只加註，不重寫當時的結論。

## 5. 偶發測試（B5）

### 5.1 `eval-diagnostics`

失敗的斷言是 `launcherClosedMs >= serviceWindowMs`。原因有兩個，第 1 點已重現，第 2 點由讀碼得出：

1. **終點不同。** `serviceWindowMs` 取 `progress.jsonl` 最後一個事件。收尾先標記 `opencode_closed`，再關閉 RPC、執行學習，最後才寫 `model.usage`。這些事件晚於引擎關閉，但 V13 定義服務窗時還不存在；它們由 V18 加入。
2. **起點不同。** `opencode_closed` 從 `RunState` 建立時起算，`progress` 事件從較晚建立的 `AuditLog` 起算。平時這段差距掩蓋了第 1 點；收尾變慢時斷言就會失敗。

因此啟用學習的 run 也會把學習時間算進 `serviceWindowMs` 與 `residualMs`，影響不限於測試。對真實 run 的影響沒有量到數值：本機 `runs/` 沒有可用的 `progress.jsonl`。

**重現（修正前）：**

| 方式 | `serviceWindowMs` | 比較對象 |
| --- | --- | --- |
| 未修改的基線，`npm run check` 自然失敗一次 | 3,685 | `launcherClosedMs` 3,678，差 7 ms |
| TypeScript 測試，在關閉後加入 1,500 ms 延遲 | 5,074 | 關閉前最後一個事件 3,569 |
| Python self-test，關閉後才寫入 `model.usage` | 905 | `launcherClosedMs` 157 |

**作法：**

1. **重現用的測試。** Python self-test 建立一份在 `opencode_closed` 之後才寫入 `model.usage` 的紀錄；`eval-diagnostics.test.ts` 以 spy 包住 `ExperienceStore.prototype.close`，在 `opencode_closed` 與 `recordModelUsage()` 之間加入延遲，呼叫原方法後還原，不改 `apps/`。兩者在修改前都失敗，並保留為回歸測試。
2. **最小修正。** 只改 `tests/manual/post-fix-verify.py` 的 `diagnose_timing()`：服務窗取最後一個不屬於尾端 `model.usage` 的事件。
   - 只略過串流結尾連續的 `model.usage`；其他事件照算。
   - `window_truncated()` 仍以完整串流的最後序號比對，不改。
   - 全部事件都是 `model.usage` 時，服務窗為 `None`。
3. **原斷言保留，不加容差。** 在這個測試中，剩下的最後事件發生在關閉之前，而且起點較晚，數值只會更小。這個推論有兩個前提：系統時鐘沒有倒退；關閉後沒有其他事件。真實 run 中，極少數被拒的 RPC 事件可能晚於 `opencode_closed`；本輪不處理，也不略過這類事件。
4. **同步 V13** 的 `serviceWindowMs` 定義，註明 V18 之後的差別。修正前後的報告不能直接比較這兩個欄位。

**驗證：** Python self-test 通過；`eval-diagnostics.test.ts` 連續執行 3 次，每次 2 項全部通過。

**V28 受審快照：** `tests/manual/` 屬於受審快照範圍。這次修改 `post-fix-verify.py` 與它的 self-test，修改前建立的快照因此按 V28 的設計失效，不能沿用；需要時須重新建立並送審。

### 5.2 `role-compression-and-dispatch`

起草時沒有失敗的測試名稱，不能判斷原因，所以先以探針重現，再按失敗位置修正。探針不連線、不呼叫模型。

- **負載：** 14 核心，5 路並行加 10 個忙迴圈；1 分鐘平均負載的中位數約 19–21。
- **重現：** 整檔執行 50 次，失敗 5 次，都是「shows in_flight while a submission runs and unknown_pending after an unrelated reply」，錯誤為 `release is not a function`，該測試耗時 36–49 ms。
- **根因：** 測試送出提交後固定等 20 ms，就假定判題回呼已被呼叫。負載下回呼較晚進入，`release` 還沒賦值。這是測試的等待條件問題，不是產品缺陷。
- **修正：** 回呼進入時通知測試，測試改等這個事件，不再等固定時間。輸入與斷言不變，沒有改動產品程式。
- **驗證（相同負載）：**

  | 執行方式 | 修正前 | 修正後 |
  | --- | --- | --- |
  | 整檔 50 次 | 失敗 5 次 | 全部通過 |
  | 只跑該測試 40 次 | 失敗 28 次 | 全部通過 |

- **範圍：** 只修已重現的這一處。同檔其他短等待在探針中沒有失敗，不改。
- 之後任何一次偶發失敗都必須記下測試名稱；`verify` 的 `flakes` 欄位已能保存。

## 6. 已知限制與授權

以下不寫新程式：

| 項目 | 處理 | 需要的使用者授權 |
| --- | --- | --- |
| B3 第一個工作包只走過前四個狀態；8 個修補未曝露，帳本上鎖 | 維持 | 真實 run：對象、環境、用途、模型與 token 預算 |
| B4 遠端 CI 未確認 | 授權後只讀查詢最近一次結果，記錄提交與結論 | 網路唯讀查詢；推送另外授權 |
| B6 洩漏掃描的涵蓋範圍有限 | 維持文件中的限制說明 | 無 |
| B7 工具只能證明紀錄自洽，不能證明內容屬實 | 替代審計同樣受此限制：`evidence` 與作者名單仍由主控如實填寫 | 無 |
| B8 鎖、手動編輯與驗收的成本 | V29 §1.4 的複審條件成立時一併評估（例如連續三個工作包沒有攔下真實錯誤） | 無 |

## 7. 實作批次與檔案

| 批次 | 內容 | 檔案 | 級別 |
| --- | --- | --- | --- |
| 1 | 替代審計 | `scripts/devloop/` 的 `policy.json`、`policy.ts`、`record.ts`、`record-input.ts`、`record-write.ts`、`gate.ts`、`brief.ts`、`main.ts`；`tests/contract/` 的 `workflow-policy.test.ts`、`devloop.test.ts`、`devloop-write.test.ts`、`devloop-records.test.ts`；`tests/contract/helpers/devloop-repo.ts` 與 `devloop-fixtures/` 的 `accepted.json`、`blocked.json`；開發手冊；V29 §2.1、§3.2、§4.3、§5.1、§10、§12 | B，敏感 |
| 2 | 其餘文件同步，包含 V32 的審計處置 | §4 其他各列、V32 規格、索引 | C |
| 3 | `eval-diagnostics` 與 `role-compression` 的重現與修正 | `tests/manual/post-fix-verify.py` 與 self-test、`tests/contract/eval-diagnostics.test.ts`、`tests/contract/role-compression-and-dispatch.test.ts`、V13 | B |

- **`workflow-policy.test.ts`：** `ROLE_ROWS` 加入兩個替代角色；政策負向測試加入 `schema: 2`、`schema: 4`、名單長度與順序、模型重複。
- **fixture：** 兩份含呼叫的 fixture 補 `dispatch` 新欄位；測試中手寫的審計若少列先前的實作者，補齊 `authors`。原案例的預期結果不改。
- **`brief --json` 既有斷言：** 核對完整輸出的測試須加入 `auditor`；非審計派單為 `null`，首選審計的 `authorization` 為 `null`、`higherRanked` 為空清單。文字與摘要的斷言不改。
- **`gate.ts` 實作要點：** `auditedBefore()` 保留 `designCalls(record, audit.callSeq)` 的歷史範圍；`dispatchProblems()` 對未引用授權的審計呼叫比對完整 `actor`，不只比模型名稱。
- **`record-write.ts` 與 `brief.ts` 實作要點：** 寫入授權前先核對 `after` 的順位；派單與重取都核對 `consumedAt`。
- 批次 1 修改 `gate` 本身，不能用新規則證明自己合規，所以按現行手冊與使用者裁決審計，不建立工作包。
- 批次 3 建議建立工作包，作為第二個實際使用流程的樣本。它是非敏感 B 級，現行規則不要求實作後審計。
- 先做批次 1；批次 2、3 可並行。
- 每批以 `npm run check` 驗收，並執行 `status --json`、`leak-scan`、`index --check` 與三支 Python self-test。

## 8. 無模型測試

| 類別 | 案例 | 預期 |
| --- | --- | --- |
| 不倒退 | Codex 審計，無授權；V31 案例全部重跑；`CallInput` 省略新欄位 | 通過，結果不變 |
| 現有紀錄 | `WP-20261225-01` 在 `schema: 3` 政策下執行 `status --json` 與 `devloop-records` | 通過，`substituteAudits` 為空 |
| 合法替代 | Opus 起草與實作；Gemini 有授權，審敏感工作包的實作前與實作後 | 兩階段各需一筆授權，通過 |
| 合法替代 | Gemini 設計、Opus 實作；Sonnet 有授權，審非敏感 B 級 | 通過 |
| 二次替代 | 非敏感 B 級，Gemini `safety_refusal` 後授權 Sonnet，`after` 指向 Gemini | 通過 |
| 未授權 | Gemini 或 Sonnet 審計，沒有引用授權；分別為執行中、失敗、已完成未收錄；另測模型相同但 provider 或 `options` 與首選不同 | 每一種都拒絕 |
| 授權不符 | 階段、模型、`options`、規格、範圍、工作包各改一項 | 各自拒絕 |
| 過期 | 授權後改範圍；授權後改規格但不是確認審計；寫入授權時磁碟規格已變；沒有規格 | 拒絕 |
| 事後補上 | 授權時間晚於派單 | 拒絕 |
| `after` | `safety_refusal` 缺 `after`；指向實作呼叫、`completed`、`pending`、晚於授權的呼叫；模型與本次替代者相同；理由與結果不符；指向順位較低者 | 各自拒絕；最後一種在寫入授權時就拒絕，手寫進紀錄時由 `gate` 回報 |
| 重複使用 | 完整審計完成後，用同一授權再派一次 | `authorization_reused` |
| 重試 | 完整與確認審計各測：`service_failure` 後第一次、第二次重試；`safety_refusal`、`cancelled`、`unknown` 後重試；重試前規格已變 | 只有第一次重試通過 |
| 確認鏈 | 同一授權連續三輪確認；引用另一筆授權的審計；範圍已改變 | 第一種通過；其餘拒絕 |
| 消耗 | 首次派單已提交後，再派重試或確認審計 | `consumedAt` 不變，沒有 `append_only` |
| 消耗 | 首次派單引用已有 `consumedAt` 的授權；手寫紀錄中，已被引用的授權 `consumedAt` 為 `null` 或與第一筆呼叫不符 | 前者 `call_authorization`；後兩種 `ref_dispatch` |
| 重新取得派單 | 首筆、重試、確認審計各一次；另外各改授權、政策、規格 | 前三次得到相同文字；其餘拒絕 |
| 非獨立 | Gemini 有設計呼叫；名稱只差大小寫；Sonnet 有中斷的實作呼叫 | `audit_self` |
| 非獨立，跨階段 | 手寫規格的設計審計 `authors` 含 Gemini，之後派 Gemini 做實作後審計；C 級由 Sonnet 實作後升 B 級並退回設計，再派 Sonnet 審設計 | `audit_self`：`record authorization`、`brief` 與 `record call` 拒絕；手寫進紀錄且尚未收錄的呼叫，由 `gate` 逐筆核對回報。收錄後 `authors` 含審計者時由結構層回報；漏列時仍由 `gate` 回報 |
| 範圍 | Sonnet 審敏感路徑、A 級、上鎖 C 級、自願 C 級 | `audit_substitute_scope` |
| 範圍 | Gemini 審上鎖 C 級與自願 C 級 | 通過 |
| 歷史快照 | 非敏感 B 級由 Sonnet 審設計並發生回退；之後範圍改為敏感，或升為 A 級 | 舊回退的 F6 仍通過；新內容須重新審計 |
| 歷史設計呼叫 | 設計審計通過並發生合規回退後，再新增一筆設計呼叫，模型不在舊審計的 `authors` 中 | 舊回退的 F6 仍通過；目前的設計審計失效 |
| 歷史快照 | 竄改 `level` 或 `scopeSensitive`；範圍不變而級別提高 | 前者 `dispatch_mismatch`；後者不誤報 |
| 名單 | Opus 或 DeepSeek；增加一項、調換順序、把最後替代改為可審敏感路徑；兩個審計角色同模型；主控換供應商名稱進入名單 | 政策解析失敗或輸入拒絕 |
| Blocker 所有權 | Codex 提出，Gemini 重列 `open`，再由 Gemini 的確認審計標 `rejected` | 仍未解決 |
| Blocker 所有權 | Gemini 漏列或降級；只改規格；Gemini 以原編號標 `fixed`；Codex 自己標 `rejected` | 前兩種未解決；後兩種解除 |
| 上鎖意見 | Codex 的 `root.lock` 意見未解決，由 Gemini 標 `rejected` | `lock_audit_opinion` |
| 上鎖意見 | Gemini 標 `fixed` 後，Codex 另提未解決的意見，Gemini 再以 `confirms` 確認自己較早的審計；兩者對調亦同 | `lock_audit_opinion` |
| 換人 | Gemini 用 `confirms` 接續 Codex | `call_confirms` |
| 回退 | 回退當時的設計審計為合法替代；為未授權替代 | F6 通過；不通過 |
| 政策版本 | 審計呼叫引用 `schema: 2` 的政策，但尚未收錄 | `call_policy_unknown` |
| 輸出 | 前一順位的資格不同，其他條件相同 | `brief --json` 的 `auditor` 改變，文字與 `promptDigest` 不變 |
| 文件 | 手冊的角色列與政策不同；V29 §12 與程式不同 | 契約測試失敗 |
| 時間量測 | 關閉後才寫 `model.usage`；延遲 RPC 關閉；沒有 `model.usage`；全部都是 `model.usage`；`model.usage` 之後還有其他事件 | 前兩種原斷言成立；第三種結果不變；第四種為 `None`；最後一種照算 |

新增核對的每一條，都要暫時移除後確認對應測試失敗，再還原。

## 9. 使用者裁決與待辦

使用者裁決（2026-12-25）：暫時使用 Gemini 4 Neon 作替代審計者，其餘按建議。

| 問題 | 裁決 | 備註 |
| --- | --- | --- |
| V33 自己由誰審計 | Gemini 4 Neon 做實作前與實作後審計 | V33 由 Opus 起草，Gemini 只做審計，未參與起草。涉及敏感路徑，Opus 與 Sonnet 都不適用 |
| Sonnet 5.6 是否列入名單 | 列入，只限非敏感 B 級，每次授權 | 不審 A 級、敏感路徑與任何 C 級；能力維持 `unknown` |
| 是否先校準 Sonnet | 暫緩 | 需另行授權模型呼叫與 token 預算；不影響實作 V33 |
| 經 Gemini 審計的敏感工作，是否補 Codex 延遲覆核 | 建議補做，由主控安排，不由工具強制 | 適用於 V32 與 V33 |
| V32 由誰審計 | Gemini 4 Neon，實作後審計已完成 | 獨立性證據見 §3.2（commit metadata 與使用者授權）；結果見 §3.1 |
| V31 §10 的三項預設 | 確認沿用 | 不改變已完成的實作 |

**待辦：** V32 的 M1、M2 與 N1–N3 另開工作包；B3、B4 仍需使用者授權（§6）。

## 10. 風險與未驗證邊界

- 替代審計的品質低於首選或尚未量測。工具只能保證「有授權、非已知作者、內容相同」，不能保證審得夠好。
- 作者名單依賴如實填寫。設計審計的 `authors` 會延續到之後的審計，但主控若在第一筆就漏寫手寫規格的作者，工具仍看不到。
- 額度不足與「前一順位不可用」只有使用者證據。
- V33 的規則較 V31 複雜，主要在授權、重試與快照的組合。§8 的反例是必要條件；實作時若需要再加規則，先停下回報。
- 進行期間政策改版兩次以上的工作包，舊審計呼叫可能與舊實作呼叫一樣回 `call_policy_unknown`。這是既有限制，V33 只是把它擴大到審計呼叫。
- V32 的 M1、M2 尚未修正，影響工作簿內容完整性與去敏；V33 只揭露。
- V32 的 Step 0 與實作前審計為 `unknown`；Gemini 未參與 V32 僅有 commit metadata 與使用者授權可佐證，倉庫無法證明全部起草對話。
- `eval-diagnostics` 與 `role-compression-and-dispatch` 都已重現並修正（§5）。前者對真實 run 數值的影響沒有量測。
- 沒有核對 T3 目錄是否支援 Sonnet 的推理強度，沒有查詢遠端 CI，沒有執行真實 run，也沒有量測本流程是否減少返工。

## 11. 審計意見處置

實作前審計由 Gemini 4 Neon 完成：5 Blocker、5 Major、6 Note，結論為修訂前不可實作。全部採納；三處做法與建議不同，已在表中標明「調整」。

| 編號 | 意見 | 處置 |
| --- | --- | --- |
| B1 | 歷史替代審計沒有資格快照；`dispatchProblems()` 略過審計呼叫 | 採納並調整：新增 `level`、`scopeSensitive` 快照與逐筆核對。`level` 改以 `designDigest` 相同為核對條件，因為級別可在範圍不變時提高（§2.5、§2.6） |
| B2 | 跨授權繞過規格摘要、確認審計可無限重試、`consumedAt` 被覆寫、輸入結構未定義 | 採納：依 `(auditAuthorization, confirms)` 分組，確認鏈須用同一授權，只寫一次 `consumedAt`，列出 Zod 結構（§2.4、§2.6） |
| B3 | 手寫規格的作者與原實作者可以繞過自審排除 | 採納：三處共用一份排除名單，兩個階段相同（§2.6） |
| B4 | 重列 blocker 可取得否決權；改規格不會清除 blocker | 採納：記錄首次提出者，`rejected` 只有本人有效，並同步 `hasLockOpinion()`（§2.6） |
| B5 | `after` 與 `binds.specDigest` 缺少驗證；二次替代的定義矛盾 | 採納：`after` 改為較高順位審計者的中斷呼叫，補結構與順位檢查（§2.4） |
| M1 | V32 起草者與 Gemini 資格的說法矛盾 | 採納：統一寫成倉庫無紀錄、commit metadata 與使用者授權作為證據（§3.2、§9、§10） |
| M2 | 上鎖 C 級未定義；錯誤碼歸屬不清 | 採納：所有 C 級只允許 Gemini；按發生位置列出代碼（§2.2、§2.7） |
| M3 | `brief` 與 `status` 的輸出未定義 | 採納：順位資格只放 `brief --json`，`status --json` 新增 `substituteAudits`（§2.7） |
| M4 | 檔案清單與章節有遺漏或錯誤 | 採納：已修正，另補 V29 §4.3 與 §5.1（§4、§7） |
| M5 | 缺八組反例 | 採納：全部補入（§8） |
| N1 | 防止主控進入替代名單 | 採納並調整：只比模型名稱，不比供應商，避免換供應商名稱繞過（§2.3） |
| N2 | 名單合理；Sonnet 推理強度待查 | 採納：查得後同步手冊與測試（§2.3） |
| N3 | 靜態根因已核實，並提供重現方法 | 採納：補 spy 做法與孤立事件的限制（§5.1） |
| N4 | 探針做法合適 | 維持，修正等待時間的描述（§5.2） |
| N5 | 狀態行與索引格式 | 採納並調整：除格式外，V32 的索引用詞改為如實反映未修項目（§3.2、§4） |
| N6 | 與現有紀錄相容 | 維持，並加入測試（§8） |

**差異確認（Gemini 4 Neon）：** 原 5 Blocker、5 Major、6 Note 全部解決，0 Blocker，可進入實作。另有 1 Major、4 Note，全部採納：

| 編號 | 意見 | 處置 |
| --- | --- | --- |
| New-M1 | `gate` 逐筆審計呼叫漏列 `audit_self`，與測試預期不一致 | 補入錯誤碼表，並分清各階段由誰回報（§2.7、§8） |
| New-N1 | `a38129ac` 的作者是倉庫維護者，只有 trailer 標示 Opus | 修正措辭（§3.2） |
| New-N2 | F6 須保留審計之前的設計呼叫範圍 | 明定兩種取樣範圍，並加反例（§2.6、§7、§8） |
| New-N3 | 核對 `consumedAt`；寫入前核對 `after` 順位；未引用授權時比對完整 `actor` | 補入錯誤碼表、實作要點與反例（§2.7、§7、§8） |
| New-N4 | `brief --json` 既有斷言須加 `auditor` | 列入測試影響（§7） |

這五項是在差異確認之後補上的，由實作後審計一併核對。

**審計未涵蓋：** 未執行命令或測試，未查 T3 目錄，未逐行讀完 devloop 測試與 Python self-test，未查 CI。

### 11.1 實作後審計（Gemini 4 Neon High，替代審計者）

使用者因 Codex 額度不足授權 Gemini 4 Neon 擔任替代審計者；V33 由 Opus 起草與實作，Gemini 只做審計。首輪結果 0 Blocker、2 Major、4 Note：M1 `hasLockOpinion()` 的截取範圍可被手寫 `confirms` 跳過中間審計（已改為查看全部審計並補 3 案例）；M2 V33 規格 §1／§5.1／§10 的 `eval-diagnostics` 狀態矛盾與收尾同步（已修正並補 §12）；N1 `withoutRepeats` 措辭、N2 `brief.ts` 過時註釋、N4 `record authorization` 命令層測試已補。修正後主控重跑全套通過。另一相鄰既有缺口（同一審計者經手寫 `confirms` 跳過自己未解意見）不在本次審計範圍，列入後續工作包。

## 12. 實作與驗收結果

- 提交：規格 `7ffb0e77`；實作與文件收尾為本提交（V33 實作 commit）。
- 主控獨立驗收（2026-12-25）：`npm run check`（93 檔／3,974 項）、`npm run devloop -- status --json`（`WP-20261225-01` 無錯誤、`substituteAudits` 空）、`devloop -- leak-scan`、`devloop -- index --check`、`python3 -B -I tests/manual/post-fix-verify.py --self-test`、`git diff --check` 全部通過；未調高 lint 基線。
- 替代審計政策：`policy.json` schema 3／version 3、Codex 仍首選、Gemini 4 Neon 第一替代（可審敏感路徑）、Claude Sonnet 5.6 最後替代（僅非敏感 B 級）、Opus 不列入；每次使用須使用者授權；所有作者／實作者獨立性、blocker 所有權、確認審計授權、重試與 `after` 規則依規格實作。
- 偶發測試：`eval-diagnostics.test.ts:90` 已以 spy 重現並修正 `post-fix-verify.py` 的 `diagnose_timing()`（原斷言保留、未加容差）；`role-compression-and-dispatch.test.ts` 固定 20 ms 改等回呼事件（輸入與斷言不變），高負載下驗證通過。
- V32 規格已補「審計處置」與誠實揭露（0 Blocker、3 Major、4 Note；Step 0／實作前審計 `unknown`；M1/M2 待後續工作包）；V29/V30/V31/V13/U7/V23/run-lifecycle 文件與索引已同步；修改 `tests/manual/` 會使舊 V28 受審快照按設計失效，需時重新建立。
- 實作後審計：Gemini 4 Neon 首輪 0 Blocker、2 Major、4 Note，全部修復／補文件後重跑通過；本審計為替代審計，未經首選 Codex，依規格在文件揭露。
- 邊界：未查遠端 CI、未授權真實 run、未校準 Sonnet 5.6（能力 unknown）、未使用真實工作包替代審計；V32 的 A3/A4 程式修正及同審計者確認跳過缺口屬後續工作包。
