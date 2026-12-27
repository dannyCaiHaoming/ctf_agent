# V29：開發流程規則統一與工作包紀錄

**狀態（2026-12-25）：步驟 1–5 已全部實作並通過無模型驗收（typecheck、build、npm test 92 檔／3,868 項，含 V30／V32）與 Gemini 4 Neon 實作後審計；步驟 3–5 由 V31 完成 C 級回退與工具；真實 run 未驗證。**

## 0. 範圍、依據與 Non-Goals

- **依據：** 2026-12-25 架構與流程檢討的第二部分、使用者裁決（§1.1），Codex GPT 6.3 Astra 對初稿的唯讀審計，以及 Gemini 4 Neon High 對修訂稿的唯讀覆核（處置見 §11）。行號以 `83d3e06` 為準。
- **本規格實作（步驟 1、2）：**
  1. 統一互相矛盾的流程規則，清掉常駐指令中的過期限制，並以 `policy.json` 與一致性測試防止再次失步。
  2. 工作包紀錄與訊號帳本的結構、摘要、`gate`、`status`、`digest`，以及人工建立與更新紀錄的契約。
- **步驟 3–5 由 [V31](2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) 完成：** `brief`、`record`、回退 gate、`verify`、首個工作包、`leak-scan` 與 `index`。規則已寫回本規格的對應章節，設計理由、測試與驗收結果見 V31。
- **不能宣稱的事：** 工具寫入的摘要與時間可信，但仍不能證明模型輸出屬實、審計獨立，或主控送出的就是工具產生的派單。
- **Non-Goals：**
  - 腳本不呼叫模型、不包裝 provider、不派單、不開網路連線、不建立 worktree、不執行 commit 或 push。
  - 不改 `product/`、`apps/`、`packages/`；開發流程資料不進入產品運行上下文。
  - 不調高任何 lint 基線。既有規格只加版本註記，不改結論（本輪只有 V3，見 §2.5）。
  - 不新增產品機制，不授權真實 run。所有曝露狀態維持「未曝露」。

以上 Non-Goals 只界定本規格的工作範圍，不是後續設計的永久限制。部分規則由 [V30](2026-12-25-design-v30-audit-hardening.md) 與 [V31](2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) 修訂，修訂結果直接寫在本規格的對應章節。

## 1. 現況問題與裁決

### 1.1 使用者裁決

| 項目 | 裁決 | 落實 |
| --- | --- | --- |
| 安全拒絕後的處置 | 保留預先授權的回退，不取消，也不改成每次詢問 | §2.1：條件可由紀錄證明時直接回退；不能證明時才停下 |
| V29 範圍 | 先做步驟 1、2；其後裁決直接完成步驟 3–5，不等試用結果 | §0、§9 |
| C 級實作中斷 | 與 A、B 級使用同一個回退模型與 F1–F11，不另設替代模型 | §2.1 |
| 模型 | A、B 級 Opus 5.6 High；C 級 Sonnet 5.6 | §2.3 |
| 回退後 | A、B 級一律實作後審計，C 級由主控檢視完整差異；回退派單正文與被拒派單相同 | §2.1 |
| 真實驗證 | 暫不做 | 沒有授權紀錄就不能進入 `EXPOSED` |
| `node_modules` | 本輪不鎖定 | 見 [V28](2026-12-25-design-v28-deterministic-eval-and-snapshot-fixes.md) §6 |

### 1.2 規則矛盾的證據

| 主題 | 說法一 | 說法二 |
| --- | --- | --- |
| 安全拒絕後換模型 | [開發手冊](../../multi-model-arch-dev-workflow.md) `:77,79-82`：邊界無疑義時依預先授權回退 | [做題手冊](../../multi-model-solving-workflow.md) `:35`：禁止換另一個模型接手；開發手冊 `:207` 也禁止改派；`AGENTS.md:32`：不自行換族 |
| 是否先審計 | 開發手冊 `:157`：凡涉及宿主邏輯、工具契約、狀態機一律先審計 | 做題手冊 `:25`：不改變外部邊界的純工程改動免送審 |
| 實作模型 | 開發手冊 `:19,24`：Opus 5.6 High 優先 | `CLAUDE.md:5,7`、`README.md:211`、`.claude/agents/implementer.md:3-4`：Sonnet 5.6 |
| Codex 型號 | 開發手冊 `:18`：`gpt-6.3-astra` | `scripts/codex.sh:7,17`：`gpt-6.2-astra` |
| 測試門檻 | 開發手冊 `:171-173`：含 build 與 `npm test` | 做題手冊 `:71-75`、`package.json` 的 `check`、`.github/workflows/ci.yml:17-18`：只跑 `test:deterministic`，且不 build |
| 依賴安裝 | `README.md:219`：`npm install --legacy-peer-deps` | `.github/workflows/ci.yml:16`：`npm ci` 不帶旗標 |

後兩項有實際後果：`tests/eval/` 不在 CI 內，V28 A1 的替身問題因此更難被發現；lockfile 缺少 `@effect/platform-node` 必要 peer `redis` 的條目，`@opencode/plugin` 的可選 peer `vite >=6` 又與鎖定的 5.4.21 不符，所以不帶旗標的 `npm ci` 預期會失敗。遠端 CI 的實際結果仍為 unknown。

### 1.3 Step 0 根源審查

分成兩個問題，因為它們的證據強度不同。

**問題一：規則散落多處（步驟 1）**

1. **現象：** 上表六組矛盾同時存在於 `83d3e06`；`AGENTS.md:40-41` 與 `CLAUDE.md:15-16` 仍把一次派單的限制寫成常駐規則。
2. **引入來源：** `CLAUDE.md` 的分工來自 `6d077e2`；開發手冊來自 `6c2331a`；兩手冊由 `5f045dc` 合併整理；過期限制由 `a862f48` 帶入。
3. **當時理由：** 每份文件各自描述當時的入口。是否考慮過單一來源：unknown。
4. **前提現況：** 三個入口現在開發同一倉庫，且 `CLAUDE.md` 匯入 `AGENTS.md`，規則會同時載入。
5. **補丁史：** `edacd8c`、`a94f75c`、`ebd1a1d`、`17abf43` 多次逐檔更新型號，每次都有檔案沒跟上。
6. **結論：設計方向錯誤。** 規則的來源放錯位置，逐檔改字只能暫時對齊。

**問題二：工作狀態與證據沒有綁定（步驟 2）**

1. **現象與證據：** V25–V27 期間，73 個檔案的未提交改動累積在同一工作區，事後要靠 11 個檔案的逐段拆分才能分成 8 個提交；同一訊號在 V22 之後連續加入多個未曝露的修補（§7），沒有任何地方會提示重新審查；審計結論只寫在規格表格，正文再改也不會失效。
2. **引入來源與理由：** 手冊以人工檢查清單處理這些事項，當時並行量小。
3. **前提現況：** 並行量與修補速度已超過人工記憶能核對的範圍。
4. **結論：設計方向錯誤，但證據只來自這一輪開發。** 因此步驟 2 以試用方式引入，並附必要性複審條件，不宣稱必要性已被證明。

### 1.4 方案比較

| 方案 | 能攔下的已知失敗 | 攔不下的 | 維護成本 | 被取代的舊步驟 |
| --- | --- | --- | --- | --- |
| P1 單一人讀手冊，其餘只留連結 | 同一規則多種說法 | 程式與設定檔（`codex.sh`、CI、代理定義）失步 | 最低 | 各文件的重複段落 |
| P2 機器政策檔＋文件一致性測試（步驟 1） | P1 全部，加上型號與命令失步 | 過期審計、範圍越界、反覆疊補丁 | 改規則時改一個 JSON 與引用處 | 逐檔更新型號 |
| P3 P2＋工作包紀錄與唯讀檢查（步驟 2） | P2 全部，加上審計失效、分級過低、基準不清、連續未曝露修補 | 紀錄不屬實；命令未照順序執行 | 每個工作包一份 JSON | 做題手冊 `:59-63,67,83` 的暫存草稿與手寫驗收表 |
| P4 P3＋派單、寫入、回退 gate、掃描（步驟 3–5） | P3 全部，加上派單抄寫錯誤與紀錄寫入競態 | 模型自述不實 | 最高 | 手寫派單標頭 |

**採用順序：** 先 P2，再 P3；原訂 P4 等試用結果，後由使用者裁決直接實作（V31）。P2 的效益不依賴 P3，可單獨保留。

**P3、P4 必要性複審：** 連續三個工作包沒有攔下任何真實錯誤，或同一欄位三次都只填 `unknown`、「不適用」時觸發。主控列出每項檢查的命中次數、成本與它原本防止的問題，由審計者核對，使用者決定保留、簡化或移除。沒有命中不等於沒有必要，因此不自動刪除；複審完成前也不再新增檢查或例外。`brief`、`record`、`verify`、`leak-scan` 與 `index` 適用同一條件。

## 2. 統一後的規則

### 2.1 中斷處置：保留安全拒絕回退

「中斷原因」與「能否回退」是兩個獨立判斷。

| `outcome` | 判斷依據 | 處置 |
| --- | --- | --- |
| `service_failure` | 逾時、容量、額度、連線或伺服器重啟，且沒有政策理由 | 可用**完全相同的設定**重試一次；仍失敗則依下表回退 |
| `safety_refusal` | 供應商政策拒答，或安全原因觸發的模型切換視窗 | 不以同一模型重試、不改寫派單再試；依下表回退一次 |
| `scope_violation` | 拒絕理由或檢視結果顯示任務本身越界，或實作者越出範圍 | 不回退；回 `DESIGN` 或 `BLOCKED_USER` |
| `cancelled` | 使用者或主控主動取消 | 不自動重派 |
| `incomplete` | 正常結束但未達完成條件，沒有拒絕理由 | 主控檢視後補派或退回設計，不啟用回退 |
| `unknown` | 無法分辨 | 依 `safety_refusal` 處理 |

空回覆或空實作要先讀取理由，不能直接當成服務故障。

**回退條件：** 每一項都必須能由紀錄欄位證明，並以**這筆回退派單當時**的內容判斷。全部成立就直接回退，不詢問使用者。

| 碼 | 條件 | 證明欄位 | 使用者授權可放行 |
| --- | --- | --- | :---: |
| F1 `role` | 被中斷的是**這次回退之前最近一筆**實作，級別與回退相同，實際 `actor` 等於該級別的首選實作設定，以回退呼叫的 `policyDigest` 所指政策為準 | `calls[].role`、`actor`、`level` | 否 |
| F2 `outcome` | `service_failure`、`safety_refusal` 或 `unknown`，並有理由摘要 | `outcome`、`outcomeEvidence` | 否 |
| F3 `terminated` | 原委派已自行結束，或取消已確認，且結束時間不晚於回退開始；`cancel_unconfirmed` 不通過 | `termination`、`endedAt`、`startedAt` | 否，須先確認停止 |
| F4 `settings` | 沒有接受模型切換，也沒有改動全域設定；`unknown` 不通過 | `settings` | 是，`settings`：使用者確認設定已還原 |
| F5 `residue` | 殘留為 `clean` 或 `reverted`；中斷前後的工作區摘要相同，且等於回退開始前的摘要 | `workspace.before`、`after`、`residue` | 否，須先還原 |
| F6 `boundary` | `scope.facts` 全為 `no`；敏感路徑已有理由；A、B 級與派單當時上鎖的 C 級已有完整有效的設計審計；未上鎖的 C 級若已有設計審計，它也須有效（見下方） | `dispatch`、`audits` | 是，`boundary`：只解除 facts 或敏感路徑的疑義，不能代替審計，也不能代替 A 級的 `boundary_change` 授權 |
| F7 `same_work` | 規格、範圍、政策、根源結論與派單正文的摘要，以及規格路徑，都與被中斷的呼叫相同 | 五個 `*Digest`、`dispatch.specPath` | 否 |
| F8 `not_consumed` | 沒有其他呼叫的 `fallbackOf` 指向同一次中斷，包括 `pending` | `calls[].fallbackOf` | 否 |
| F9 `not_refused` | 回退模型對同一工作（見下方），沒有**較早的** `safety_refusal`、`scope_violation` 或 `unknown` 呼叫；`service_failure` 不算拒絕 | `calls[]` | 否 |
| F10 `config` | 回退呼叫的 provider、model、options 與該呼叫 `policyDigest` 所指的政策完全相同 | `actor` | 否 |
| F11 `disclosed` | 回退派單註明前一次結果 | `priorOutcomeDisclosed` | 否 |

- **一次性：** 派單**前**先寫入一筆 `outcome: "pending"` 的回退呼叫，寫入即消耗資格。唯讀的派單產生器不能維持一次性，所以不以「曾產生派單」計算。
- **授權綁定：** `fallback` 授權綁定工作包、範圍摘要、規格摘要與中斷呼叫的 `seq`，只放行 `covers` 列出的項目，寫入 `pending` 回退呼叫的同時填 `consumedAt`。任一摘要改變就不適用。
- **授權先於派單：** 回退呼叫寫入時已經派單，所以 `gate` 要求該授權在中斷之後取得、派單之前消耗：`中斷的 endedAt ≤ 授權的 at ≤ consumedAt ≤ 回退的 startedAt`，且 `binds.callSeq` 等於回退呼叫的 `fallbackOf`。派單後才補的授權，派單時並不存在。防止重用靠 F8：同一次中斷只允許一筆回退呼叫。`real_run` 則在進入 `EXPOSED` 前檢查，要求尚未消耗。
- **F6 的審計：** 取回退呼叫之前的最後一筆設計審計，它在派單當時須全部成立：三個摘要等於回退呼叫的摘要；審計呼叫已 `completed`、摘要相符，且在回退開始前結束；`reviewer` 與審計呼叫的完整 `actor` 等於當時政策的審計設定；`authors` 包含在它之前的全部設計模型，且那些設計呼叫都已在審計開始前結束；沒有未解決的 blocker。之後補上的審計或普通實作都不能抵銷。facts、敏感路徑理由與是否必須審計，都取自派單當時的快照（`dispatch.boundaryClear`、`auditRequired`、`audit`），所以日後改範圍、解鎖或上鎖都不影響既有派單的判斷。
- **F6 對 A 級不會自動成立：** A 級的定義就是某項 facts 為 `yes`；B 級也可能有 `productMethodAssets: yes`。這兩種情況被中斷時預設停下，取得 `covers: ["boundary"]` 的 `fallback` 授權後才能回退。免詢問的自動回退因此只適用於 facts 全為 `no` 的 B、C 級。這與現行手冊「邊界無疑義」的前提一致，沒有縮小既有授權。
- **紀錄不是授權來源：** 授權只能來自使用者。紀錄轉述使用者說過的話，不能創造或擴大授權，也不能解除供應商的限制。回退模型若同樣拒絕，立即停止並回報。
- **正文相同的理由：** 這把「依授權由另一個模型做同一件已審工作」和「改寫措辭直到有人接受」分開。後者仍然禁止。只允許角色標頭與前次結果註記不同，兩者不計入 `bodyDigest`。
- **不成立時：** 進入 `BLOCKED_USER`，寫明未通過的條件碼與需要的決定。
- **回退後：** A、B 級一律做實作後審計。C 級不要求獨立審計，但主控須檢視完整差異並通過完整驗收；完成後改寫根源結論、預期或訊號，舊實作即失效（`implement_stale`）。最終回覆與規格驗收欄如實記錄前次中斷。

**停止與重試：** 以「同一工作」與「同一模型」判斷，沒有任何授權可以放行。

| 碼 | 不得再派的情況 |
| --- | --- |
| `scope_refused` | 同一工作先前有任何 `scope_violation`；之後的任何實作呼叫，包括回退 |
| `fallback_refused` | 同一工作中，回退模型先前是 `safety_refusal` 或 `unknown`；之後的任何實作呼叫 |
| `retry_refused` | 同一工作中，同一模型先前是 `safety_refusal` 或 `unknown`；後來由回退完成也不清除 |
| `retry_settings` | 連續的服務故障之後，以不同的完整 `actor` 重試 |
| `retry_exhausted` | 連續的服務故障中，同類呼叫已有兩筆；首選與回退分開計算 |

- **同一工作：** 除非 `specDigest` 或 `scopeDigest` 已不同，**而且**兩次派單之間 `history` 有一次進入 `DESIGN`。先後以 `dispatch.historyLength` 判斷，因為時間只到秒。
- **同一模型：** 只看 `provider` 與 `model`，不看 options、政策版本或派單正文。
- 完整序列表見 V31 §2.1。

**每一筆實作呼叫都檢查，不只最後一筆。** 派單已經發生，後面再有合規的實作也不能抵銷；不合規時須結束該工作包並另開。

| 檢查 | 條件 | 碼 |
| --- | --- | --- |
| 回退呼叫 | F1–F11；多筆不合規時逐筆列出 | `fallback_invalid: calls.<i>:F3` |
| 非回退呼叫（`fallbackOf` 為 `null`） | 完整 `actor` 等於該級別的首選實作：由政策的 `fallback.from` 決定，C 級為 `implementC`，A、B 級為 `implementAB`。用回退模型實作就必須標示為回退 | `implement_actor` |
| 政策 | `policyDigest` 等於目前檔案、`HEAD` 或 `base.commit` 三個版本之一的政策；都不相符時不猜測 | `call_policy_unknown` |
| A 級，包括手動定級 | 範圍摘要等於目前值的呼叫，在開始之前已有綁定同一規格與範圍的 `boundary_change` 授權；規格摘要為 `null` 時不成立 | `authorization_late` |

- **唯一例外：** C 級升為 B 級之前的歷史呼叫沒有規格（`specDigest` 為 `null`），可以等於 `implementC`。它不能當成升級後的成果：由 `VERIFY` 起，最後一筆實作仍須是首選實作或合規回退。升為 A 級沒有例外。
- **一個寫入者：** 同一工作包的實作依序進行。前一筆須已確認停止並結束，才能派下一筆，否則結構回 `call_overlap`；需要並行時拆成不同工作包。
- **未確認停止前維持 `pending`：** 可進入 `BLOCKED_USER`，以 `blocked.needs` 寫明須確認的事，確認後才填結果與 `cancel_confirmed`。`cancel_unconfirmed` 只在決定放棄該工作包時填寫；填入後不得再派實作，須以 `CLOSED_NO_CHANGE` 結束並另開工作包。

派單前以 `brief` 預演，通過後以 `record call` 寫入；兩者執行同一個函式，任一條件不成立就不輸出派單文字。這就是回退 gate。沒有工作包紀錄的工作，由主控以同一張表逐項核對。

**各角色的適用範圍：**

| 角色 | 服務故障 | 安全拒絕 |
| --- | --- | --- |
| B 級實作（Opus 5.6 High）與 C 級實作（Sonnet 5.6），facts 全為 `no` | 重試一次，或依條件回退 | F1–F11 成立即回退，不詢問 |
| A 級實作，以及 `productMethodAssets: yes` 的 B 級（Opus 5.6 High） | 重試一次；要回退須先取得授權 | 停下；取得 `fallback`（`covers: ["boundary"]`）授權，且其餘條件成立後回退 |
| 方案設計、審計 | 重試一次，再失敗則停下 | 停下並詢問使用者；沒有預先授權的替代模型，主控不能兼任審計。審計可依 [V33](2026-12-25-design-v33-development-workflow-governance.md) §2 取得逐次授權，改用名單中的模型 |
| 實驗跑題、唯讀復盤 | 依原授權與剩餘預算決定 | 停下並詢問使用者；該角色的模型固定 |

### 2.2 審計門檻與分級

| 級別 | 判定 | 實作前審計 | 實作後審計 | 使用者授權 |
| --- | --- | --- | --- | --- |
| **A** | `boundaryChange`、`network`、`targetContact`、`realModelCalls`、`containers` 或 `realRun` 任一為 `yes` | 必須 | 必須 | 必須 |
| **B** | 不屬 A，且寫入範圍碰到任一 B 級路徑，或 `productMethodAssets` 為 `yes` | 必須 | 任一次完成的實作呼叫是回退，或碰到敏感路徑時必須 | 不需要 |
| **C** | 寫入範圍全部是 C 級路徑 | 不需要；引用的訊號上鎖時必須（§3.7） | 不需要，包括回退（§2.1） | 不需要，但見下方適用條件 |

`challengeMaterials`、`credentials`、`targetContact`、`realModelCalls`、`realRun` 為 `yes` 的工作不由本流程承接，直接進入 `BLOCKED_USER`。後三項仍判為 A 級，只是工作包不承接（§2.6）。

**路徑分級**（寫入 `policy.json` 的 `paths`；以最長前綴為準）：

| 級別 | 敏感 | 路徑 |
| --- | :---: | --- |
| B | 是 | `apps/launcher/src/` 下的 `control/`、`control-service.ts`、`control-rpc.ts`、`callback/`、`callback-tools.ts`、`http-tools.ts`、`job-tools.ts`、`launch.ts`、`launch/` |
| B | 是 | `apps/opencode-plugin/`、`apps/cli/src/composition/`、`packages/policy/`、`packages/opencode-bridge/`、`docker/` |
| B | 是 | `package.json`、`package-lock.json`、`tsconfig.json`、`tsconfig.build.json`、`vitest.config.ts`、`.nvmrc`、`.gitignore`、`.env.example`、`.github/`、`scripts/devloop/` |
| B | 是 | `AGENTS.md`、`CLAUDE.md`、`.claude/`、兩份多模型手冊、`docs/gates/` |
| B | 是 | `tests/contract/` 下的 `docs-lint.test.ts`、`docs-lint-baseline.json`、`repo-boundaries.test.ts`、`root-instructions.test.ts`、`workflow-policy.test.ts`、`devloop-records.test.ts`、`manual-script-dependencies.test.ts` |
| B | 否 | 其餘 `apps/`、`packages/`、`scripts/`；`product/`、`config/`、`fixtures/`、`tests/manual/` |
| C | 否 | 其餘 `docs/`、`tests/contract/`；`tests/eval/`、`tests/bootstrap/`、`README.md` |

- **敏感的判準：** 決定工具權限、provider 政策、預算、沙箱或憑證載入的程式，以及守護紅線的測試與流程文件。`launch.ts` 與 `launch/` 組裝控制服務、預算與停止條件；`opencode-plugin/` 是工具授權的入口；`composition/` 驗證預算設定並載入 `.env`；`opencode-bridge/` 產生 OpenCode 的權限與 provider 政策。
- **自願做的審計也算數：** 審計一旦派出，即使該級別不要求，也須收錄並解決其中的 blocker，才能完成（§4.2）。沒有規格的 C 級不派正式審計，因為審計須綁定規格摘要。
- **未分類路徑不得當成 C：** 回 `path_unclassified`，先更新政策檔。以 `83d3e06` 的全部受版本控制路徑核對，上表沒有未分類項目；測試會持續檢查。
- **目錄樣式取最高級別：** `dir/**` 的級別是所有相交規則中最高者。`tests/contract/` 的一般測試檔是 C 級，但樣式 `tests/contract/**` 與上列紅線檔相交，所以屬 B 級敏感。C 級測試工作要列出精確檔名。
- **不得以理由降級：** 移除初稿的 `levelRationale`。單行錯字或註釋修正可以不建工作包，但仍不得碰敏感路徑，且執行期字串不算錯字。
- **版本註記（2026-12-26）。** [測試治理 §4.2](2026-12-26-design-test-governance.md) 為下列逐行保護與 §4 的 `test_removal_needs_b` 增加一個單檔等價改寫試點。其餘範圍沿用原規則。
- **C 級不得削弱測試：** 適用於 `tests/` 下在 `base.commit` 已追蹤的**全部**檔案，包括 `tests/contract/helpers/`、固定資料與 `tests/eval/`。基準中的任一行沒有依原順序出現在新內容中，或檔案被刪除、改名，都回 `test_removal_needs_b`，至少升為 B 級。此檢查只能保守證明「基準的每一行仍依原順序存在」，不能證明測試語義沒有改變：在既有檔案加入略過標記、提早返回，或改動被引用的輔助函式，都可能通過。C 級工作改到既有測試時，主控須人工檢視該檔的完整差異。
- **C 級免審的適用條件：** 只免除「實作前審計」這一步，不擴大任何權限。工作仍限於使用者當次要求的範圍，由主控複檢，並跑完整驗收命令。
- **採用「先審計」為預設的理由：** 做題手冊的豁免依賴「是否改變外部行為」的主觀判斷，而宿主投影一類改動常在實作後才發現影響摘要或位元組上限。V25、V26、V26.2 至 V26.5、V27 都列有審計意見處置，實務上已採用此門檻。

### 2.3 實作模型與 Codex 型號

| 用途 | 統一值 | 理由 |
| --- | --- | --- |
| A、B 級實作 | `claudeAgent`／`claude-opus-5-6`，`effort: high` | 使用者裁決；這類改動跨狀態機與契約 |
| C 級實作 | `claudeAgent`／`claude-sonnet-5-6` | 使用者裁決；沿用既有 `implementer` 子代理 |
| 實作回退 | `opencode`／`huoshan1/deepseek-v4.1-flash`，`variant: max` | 使用者裁決 |
| 設計 | `antigravity`／`gemini-4-neon`，`thought_level: high` | 沿用 |
| 審計 | `codex`／`gpt-6.3-astra`，`reasoningEffort: high` | 沿用 |
| `codex.sh think` | `gpt-6.3-astra` | 與審計一致 |
| `codex.sh impl` | `gpt-6.2-sol`（不變） | 只在使用者明說用 codex 時使用 |

- 在 Claude Code 內直接工作、沒有 T3 派單時，A、B 級由新增的 `.claude/agents/implementer-high.md`（`model: claude-opus-5-6`）承接；`implementer.md` 改為只接 C 級。
- Codex CLI 是否接受 `gpt-6.3-astra`：unknown。`codex.sh:26` 的型號探測會發出真實模型呼叫，所以一致性測試只靜態讀取該檔，不執行它。

### 2.4 安裝、驗收命令與 CI

| 項目 | 唯一值 | 引用處 |
| --- | --- | --- |
| 安裝 | `npm ci --legacy-peer-deps` | `README.md:219`、CI、政策檔 |
| 驗收 | `npm run check`，內容為 `npm run typecheck && npm run build && npm test` | CI、兩份手冊、`AGENTS.md:5`、TypeScript 準則、政策檔 |

- 新增或升級依賴時才使用 `npm install --legacy-peer-deps`，並一併提交 lockfile。V28 只同步 `yaml` 條目；本規格不新增依賴，也不改 lockfile。
- `test:deterministic` 保留給開發中的快速回饋，不作為驗收。
- **CI：** 以 `actions/setup-python` 固定 Python `3.13`，因為 `tests/` 會執行需要 `tomllib`（3.11 以上）的腳本；安裝與驗收各一行，使用上表的命令。
- **checkout 深度：** 維持預設的淺層 checkout。現有測試只用 `git ls-files`；`devloop` 需要歷史的測試一律在臨時倉庫執行。工具在淺層倉庫查不到提交時回 `history_unavailable`，不當成通過。
- CI 修改後仍須等首次遠端執行才能確認；在那之前記為 unknown。
- 時序偶發失敗寫入 `verifications[].flakes`。同一測試在第二個工作包出現時，必須填處理它的工作包編號。

### 2.5 清理常駐指令

`AGENTS.md:34-57` 與 `CLAUDE.md:9-32` 的內容相同，而後者已匯入前者，同一段會載入兩次。

| 內容 | 處置 |
| --- | --- |
| 只屬於某次派單的兩條（`docs/` 禁改、三次派單嚴格序列） | 刪除 |
| 其餘 Implicit Rules | 刪除；語言、授權與 lint 基線已在 `AGENTS.md` 正文，子代理不得 commit 已在 `implementer.md`，提交署名改放開發手冊 §4 |
| 九條 Key Decisions | 都屬離線知識引導的設計細節。截斷順序與審計引用格式已在 `offline-knowledge-guidance.ts` 的註釋；下列五項在 V3 沒有記錄或寫法較舊，以一段**版本註記**補進 [V3 規格](2026-12-13-design-v3-capability-activation-and-reliability.md) §2.2：`methodIndex` 關閉時停用候選；GZIP 要求 `1F 8B 08`、pcapng 要求位元組序標記、tar 最後判斷、Base64 的附加條件；檔名先去敏再重新套用上限；前 16 個材料包含 `statement.md`；`knowledge.signal` 審計事件 |

- 補註記前須逐條對照現行程式；與程式不符的以程式為準，查不到的寫 `unknown`。
- **標記區塊：** 保留 `handoff:learnings` 起訖標記，標記之間留空。依外部交接工具的使用說明，它在收到決策或規則欄位時會重寫兩份檔案的標記區塊，不存在就新建；該說明在倉庫外，本規格沒有測試它的行為。倉庫內可見的證據是 `a862f48` 帶入這段內容，以及 `root-instructions.test.ts` 已把標記區塊排除在位元組上限之外。
- **防止再犯：** 在既有 `root-instructions.test.ts` 加案例：標記區塊必須為空。交接後工作區測試會失敗，屬預期行為，提醒主控在提交前把內容移到正確位置。交接時不傳那兩個欄位可以避免重寫。
- `AGENTS.md` 扣除標記區塊後為 3,848 位元組，上限 4,096；新增文字須控制在餘量內，不調高上限。

### 2.6 邊界聲明必須符合事實

現行固定文字（開發手冊 `:34`）逐項宣稱「不涉及……」，用在流程文件、資料處理或唯讀分析時可能不實。改為依 `scope.facts` 逐句組成：

| 事實欄位 | 值為 `no` 時的句子 |
| --- | --- |
| `boundaryChange` | 不新增或放寬工具、網路、沙箱、權限或預算 |
| `productMethodAssets` | 不修改產品的角色、Skill 或方法文字 |
| `network` | 不建立對外網路連線；本機 loopback 的隔離測試不計 |
| `targetContact` | 不連線任何題目或目標服務 |
| `challengeMaterials` | 不讀取題目附件、解答或答案 |
| `realModelCalls` | 任務步驟不呼叫真實求解模型 |
| `containers` | 不啟動容器 |
| `credentials` | 不讀取憑證或 `.env` |
| `realRun` | 不執行真實求解 run |

- **由 `brief` 產生：** 句子的唯一來源是 `brief.ts` 的 `FACT_SENTENCES`，測試核對本表與開發手冊逐字相同。沒有工作包紀錄時才由主控依此表手寫。
- 開頭一句依 `taskKind` 寫明工作種類：架構優化、離線工具、流程文件、唯讀分析、資料處理或部署腳本。唯讀角色寫成「本次任務是對〈種類〉工作的唯讀設計」或「唯讀審計」。
- **值為 `yes` 時不寫否定句，** 改寫 `scope.factDetails` 中的實際內容；每個 `yes` 恰有一筆，缺少時回 `fact_detail`。`boundaryChange`、`network`、`containers` 另寫使用者授權編號，並註明它不是真實執行授權。`productMethodAssets` 屬 B 級，不需要授權，所以不寫依據。
- **`DESIGN` 期間的唯讀設計一律寫「尚待使用者授權」：** 規格仍會改變，而授權綁定規格摘要，此時不能宣稱已取得。
- `network` 為 `yes` 指連到 loopback 以外的位址，包括安裝套件、`git fetch`、`git push` 與遠端 API。loopback 例外只限測試自己啟動的合成服務；經本機連接埠轉接到題目、目標或真實模型服務，仍算 `targetContact` 或 `realModelCalls`。
- `challengeMaterials`、`credentials`、`targetContact`、`realModelCalls`、`realRun` 為 `yes` 的工作不由本流程承接，回 `boundary_unsupported`：開發期一律離線驗收，任何授權都不能放行。真實執行只能在落地後以 `real_run` 授權進入 `EXPOSED`，或依做題手冊另行授權。
- **`boundary_change` 不是執行授權：** 它只放行「修改會影響邊界的程式」。連接題目服務、運行題目腳本、真實求解 run 與真實模型驗證，仍須依 [AGENTS.md](../../../AGENTS.md)「边界」一節，由使用者給出對象、環境、用途、模型與 token 預算，且單次有效。`network`、`containers` 為 `yes` 仍是 A 級，須有 `boundary_change`。
- 任一值為 `unknown` 時回 `boundary_unknown`，**停止派單**，先確認事實，不輸出推測的聲明。
- 事實由主控依實際操作、材料與讀寫範圍填寫。工具只核對欄位值與授權紀錄是否一致，不能證明句子為真。
- 聲明的目的只在如實描述任務，不用來影響供應商的判斷。

## 3. 紀錄與帳本

### 3.1 檔案與資料邊界

| 內容 | 位置 | 版本控制 |
| --- | --- | --- |
| 工作包紀錄 | `docs/superpowers/work/<WP-ID>.json` | 是 |
| 訊號帳本 | `docs/superpowers/work/signals/<SIG-ID>.json` | 是 |
| 政策 | `scripts/devloop/policy.json` | 是 |
| 長期設計 | `docs/superpowers/specs/` | 是，沿用現有 lint |
| 派單全文、角色原始回覆、run 對照表、設計草稿 | `.devloop/<WP-ID>/`，加入 `.gitignore` | 否 |
| 真實 run 證據 | 維持倉庫外 | 否 |

紀錄不得含題名、解法、旗標、憑證、端點、會話 ID、本機絕對路徑或模型回覆原文。`.devloop/` 取代做題手冊 `:59,67,83` 使用的系統暫存目錄。

### 3.2 結構

正式定義是 §12 的 Zod 程式碼；所有物件拒絕未知欄位。要點：

- **建立時不要求後期欄位：** 尚無內容的物件欄位為 `null`、清單為 `[]`。必填條件隨狀態增加，由 `superRefine` 檢查（§4.1）。
- **只附加的清單：** `history`、`calls`、`audits`、`verifications`、`authorizations`、`exposures` 與帳本 `events` 只能附加；`signals` 的編號與 `patchKeys` 只能增加。例外只有兩個：`pending` 呼叫填入結果，以及授權填入 `consumedAt`。結構檢查看不到舊版本，所以由 `gate` 與 `HEAD` 的版本比對。
- **派單快照：** 每筆呼叫帶 `designDigest` 與 `dispatch`，保存日後會改變、因而無法重算的派單事實：`historyLength`、規格路徑、整段文字的 `promptDigest`、邊界是否無疑義、當時的級別（`level`）與範圍是否敏感（`scopeSensitive`）、是否必須先審計與當時的審計、確認對象，以及使用的授權；`auditAuthorization` 指向放行替代審計者的授權，使用首選審計時為 `null`。由 `record call` 填寫；引用不符時回 `ref_dispatch`，同一筆回退授權用於兩次呼叫，或替代審計授權超過允許次數，回 `authorization_reused`。
- **替代審計授權：** `kind: audit_substitute` 以 `substitute` 記下階段、完整的審計設定、理由，以及較高順位審計者中斷的呼叫（`after`）。`after` 不為 `null` 時，須指向同一階段、已結束而且結果與理由相符的審計呼叫，模型不同於替代者；`safety_refusal` 時必填。不符時回 `authorization_substitute`。`consumedAt` 只在第一次派單時寫入，並等於該呼叫的開始時間。使用次數與核對方式見 V33 §2.6。
- **確認對象先寫在呼叫：** `audits[].confirms` 須等於該審計呼叫的 `dispatch.confirms`，不能在收錄時才改指。
- **`scope.factDetails`：** 每個值為 `yes` 的事實恰有一筆實際內容（§2.6）。
- **編號與引用：** `calls[].seq` 以及 `audits`、`verifications`、`authorizations`、`exposures` 的 `id` 都從 1 連續遞增。`audits[].callSeq`、`audits[].confirms`、`verifications[].implementSeq`、`fallbackOf`、`binds.callSeq`、`substitute.after`、`landed.verification` 與 `exposures[].authorization` 必須指向存在且角色相符的紀錄。結束時間不得早於開始時間；時間一律為 UTC 到秒，同一秒視為合法的先後。
- **依序且不重用：** `calls[].startedAt` 依 `seq` 不遞減（`call_order`）；`audits[].callSeq` 嚴格遞增（`audit_call_order`），所以每筆審計各有自己的呼叫；同一份審計的 `findings[].id` 不重複（`audit_finding_duplicate`），否則可以在同一份內先列 `open` 再列 `fixed`。
- **沒有新證據就寫 `null`：** `root.newEvidence` 與 `review` 事件相同，不為 `null` 時 `refs` 至少一項。
- **自審比對：** `reviewer` 與 `authors` 去除前後空白、忽略大小寫後比較。
- **`state` 與 `history` 必須一致：** 最後一筆的 `to` 等於 `state`，每筆的 `from` 等於前一筆的 `to`。
- **用量不可得時寫 `unavailable`：** 此時不得帶計數欄位。

初建案例，也是可被結構接受的最小內容：

```json
{
  "schema": 1, "id": "WP-20261226-01", "title": "合成示例：狀態投影缺少欄位", "state": "SIGNAL", "level": "B",
  "signals": [{ "id": "SIG-synthetic-gap", "patchKeys": [] }],
  "root": null, "observation": null, "base": null, "scope": null, "spec": null, "expectations": [], "exposure": null,
  "authorizations": [], "calls": [], "audits": [], "verifications": [], "blocked": null, "landed": null, "exposures": [],
  "history": [{ "at": "2026-12-26T00:00:00Z", "from": null, "to": "SIGNAL", "reason": "建立" }]
}
```

其他五種案例的增量如下。完整的合成案例放在 `tests/contract/helpers/devloop-fixtures/`，由契約測試逐一驗證；其中的摘要以 `<名稱>` 佔位，載入時換成該名稱的 SHA-256。

| 案例 | 狀態 | 比初建案例多出的內容 |
| --- | --- | --- |
| 簡查 | `READY`、C 級 | `root.mode: brief`（原前提、不符之處、`effect`）、`base`、`scope`、`exposure: not_applicable`；不需要規格與審計 |
| 完整 | `AUDIT`、B 級 | `root.mode: full`（六題、至少三個方案、選定方案）、`base`、`scope`、`spec`、每個訊號一筆 `expectations` |
| 阻塞 | `BLOCKED_USER` | 完整案例，加上設計審計、仍為 `pending` 而等待確認停止的實作呼叫，以及 `blocked`（原狀態、原因碼、所需決定） |
| 離線驗收 | `ACCEPTED_OFFLINE` | 完整案例，加上設計審計、`completed` 的實作呼叫與一筆 `verifications` |
| 觀察 | `OBSERVE_ONLY` | `root.class: insufficient_evidence`、`chosen: null`、`observation`（問題、量測、重啟條件） |

### 3.3 摘要

全部為 SHA-256。JSON 以鍵排序、無多餘空白的形式正規化後取摘要。

| 摘要 | 內容 |
| --- | --- |
| `specDigest` | 規格全文，去掉狀態行與標題（不計編號）為「實作與驗收結果」的一節。該節最多一個，到下一個同級或更高級標題為止；程式碼區塊內的假標題不算 |
| `scopeDigest` | 正規化後的 `scope` |
| `policyDigest` | 正規化後的 `policy.json` |
| `bodyDigest` | 派單正文，不含角色標頭與前次結果註記 |
| `designDigest` | `level`、訊號編號、`root`、`expectations` 與 `exposure`（§12 的 `designOf()`）。根源結論不在規格內，審計後改寫也要使審計失效。不含 `patchKeys`，因為它在落地時才填 |
| `acceptanceDigest` | §3.4 的驗收輸入集合 |

`calls[].workspace` 的 `before`、`after` 就是當時的 `acceptanceDigest`：`before` 在寫入 `pending` 之後、派單之前取得，`after` 在確認停止並完成必要的還原之後取得。工作包紀錄不在集合內，所以寫紀錄不影響數值。

### 3.4 驗收輸入集合與證據綁定

**集合採排除法，** 避免漏列影響測試的檔案。包含 `git ls-files -z --cached --others --exclude-standard` 列出的全部檔案，因此涵蓋原始碼、測試、`tsconfig.json`、`tsconfig.build.json`、`vitest.config.ts`、`fixtures/`、腳本、設定、文件與新增的未追蹤檔。只有兩項例外：

| 路徑 | 處理 | 理由 |
| --- | --- | --- |
| `docs/superpowers/work/` | 完全排除 | 證據本身寫在這裡；其格式由契約測試另行檢查 |
| `docs/gates/` | 只計路徑；任何命令都不讀內容，也不比較物件編號 | 約 1 萬個歷史檔案；連結檢查只依賴路徑是否存在，沒有測試讀取其內容 |

每筆是路徑、可執行位元與實際位元組的 Git 物件編號，外層取 SHA-256；採用物件編號，才能只以 `ls-tree` 由提交重算同一個摘要（§4.2）。集合**只含目前存在的檔案**：已追蹤但不存在的檔案不記，因此未暫存、已暫存與已提交的刪除得到相同摘要，路徑消失本身已使摘要不同。遇到符號連結、特殊檔案、不可讀檔案或無效 UTF-8 檔名即失敗，不產生摘要；`docs/gates/` 的檔案不讀取，所以不受可讀與否影響。摘要不含 `HEAD`，所以把同樣內容提交後仍相同。

**`docs/gates/` 不由工作包承接：** `scope.write` 與它相交時回 `scope_unsupported`；在其中新增、刪除或改權限，會得到 `scope_changed`。既有檔案只改內容時工具不會發現，由主控在收尾時執行 `git status --porcelain -- docs/gates` 核對。

**執行時綁定：** 證據必須攜帶測試當時的內容，不能在收錄時重算後補上。`verify <WP-ID>` 依序完成下列各步，人工不能填寫 `verifications`：

1. 確認狀態為 `VERIFY` 且 `gate` 沒有問題，取 `digestBefore` 與規格、範圍、政策摘要。
2. 執行政策的驗收命令。
3. 重新載入全部紀錄，取 `digestAfter`，並重驗 `VERIFY` 的全部不變量：帳本與其他工作包可能在期間改變，而它們不在驗收摘要內。
4. 把兩個摘要、結束碼、測試數量與環境版本寫入 `verifications`；失敗的結果同樣寫入。

`gate` 要求 `digestBefore`、`digestAfter` 與**目前重算值**三者相同，只比對，不覆寫。所以測試前後取樣不同、收錄後修改內容或驗收後修改測試設定，都會失敗。三者相同只證明這三個時間點的內容相同，不能證明期間沒有修改後又還原。

- **文件收尾：** 規格狀態、驗收結果與索引也在集合內。先在 `VERIFY` 之外以 `npm run check` 取得數字，把文件寫完，再以 `verify` 取得正式證據；之後只改工作包紀錄。有工作包紀錄的工作，若規格的驗收欄改寫「測試檔案與案例數見工作包紀錄 `verifications`」，就不必為了取數字在 `verify` 之前多跑一次 `npm run check`；數字仍要寫在規格正文時照原順序。實作後審計在 `verify` 之後進行，結論只寫入紀錄；規格驗收結果一節事先註明「實作後審計見工作包紀錄」，否則回填結論會使驗收與審計同時失效。
- **`capture` 只能是 `runner`：** 手寫的 `manual` 在結構層就被拒絕。本機的 npm、`package.json` 腳本與測試是可信前提；`verify` 不另設網路隔離，也不宣稱已隔離。
- **同樣內容先失敗後通過，** 而 `flakes` 為空時回 `flake_missing`。失敗那次執行中內容改變，就不能斷定是偶發，因此不適用。
- `node_modules`、`.env` 與環境變數不在集合內；`environment` 只記錄 Node、npm、Python 版本。

### 3.5 基準與改動歸屬

`base` 最晚在 `DESIGN` 期間以 `record <WP-ID> base` 填入，記錄當時相對 `base.commit` 已改動的**每一個**檔案：路徑、是否追蹤、類型（`file`、`deleted`，或只計路徑的 `listed`）、可執行位元與物件編號；只有 `file` 有物件編號。改名不另設類型，一律視為刪除加新增。

改動集合的計算不使用 `git diff`，因此不受過濾器、外部差異程式與索引旗標影響：

1. **提交側：** `git ls-tree -r -z <base.commit>` 給出每個檔案的 `(mode, 物件編號)`。模式不是 `100644` 或 `100755` 的項目（符號連結、子模組）直接失敗。
2. **工作區側：** `git ls-files -z --cached --others --exclude-standard` 列出已追蹤與未追蹤且未忽略的檔案，再由實際位元組計算物件編號，並讀取擁有者可執行位元。
3. **比較：** 以 `(是否可執行, 物件編號)` 成對比較，所以只執行 `chmod +x` 也算改動。只在一側出現的是新增或刪除。`docs/gates/` 只比較是否存在與可執行位元。

失敗條件與 §3.4 相同：符號連結、特殊檔案、不可讀檔案或無效 UTF-8 檔名都使命令失敗，不略過該檔。所有 Git 輸出以 NUL 分隔。

| 情況 | 判定 |
| --- | --- |
| 檔案不在基準清單，目前有改動 | 屬於本工作包，必須在 `scope.write` 內 |
| `docs/superpowers/work/` 內的紀錄 | 不計入改動集合，由契約測試檢查；也不得列入 `scope.write`，否則回 `scope_unsupported` |
| 在基準清單，內容與可執行位元都與基準相同 | 屬於別的工作，不計入 |
| 在基準清單，內容或可執行位元已改變、被還原或被刪除 | `baseline_changed`：無法區分歸屬，停下 |
| `IMPLEMENT`、`VERIFY`、`POST_AUDIT`、`ACCEPTED_OFFLINE` 期間，基準清單與 `scope.write` 相交 | `baseline_overlap`：先提交或改用隔離工作區。`AUDIT`、`READY` 還可以重新擷取基準，所以不檢查 |
| `base.commit` 不是目前 `HEAD` 的祖先，或查不到 | `base_invalid`／`history_unavailable` |

- `base` 只能在 `READY` 以前重新擷取，並在 `history` 說明；之後要重擷取，須先回 `DESIGN`；例如其他工作包在期間提交了範圍外的檔案。`base` 不計入 `scopeDigest`，所以只重新擷取基準不會使審計失效。
- **並行排他：** `IMPLEMENT`、`VERIFY`、`POST_AUDIT`，以及由這些狀態進入的 `BLOCKED_USER`，都持有寫入範圍。同一份工作區內，兩個持有者的範圍不得相交；`VERIFY` 與 `POST_AUDIT` 期間同一工作區只能有一個持有者，因為驗收摘要涵蓋整個倉庫。
- **同一次載入就是同一個工作區：** 載入的每一份持有中的紀錄都互相比對，紀錄不自行聲明所在的工作區；手填的欄位可以用來避開比對。
- 不同 worktree 各有一份紀錄，工具看不到對方，跨 worktree 的排他由主控負責。持有中的紀錄不要提交到共用分支；若已提交，其他工作區會保守地回 `scope_conflict`。

### 3.6 訊號帳本

每個訊號一個檔案，修補史只在這裡保存一份。工作包以 `signals[].patchKeys` 引用，不另抄內容。

| 事件 | 身份與內容 |
| --- | --- |
| `patch` | `key` 為 `<設計編號>/<修補短名>`，沒有設計編號時用工作包編號；另有 `effect`、日期、可為空的 `commits` 與工作包 |
| `review` | 完成一次完整根源審查：工作包、類別與新證據 |
| `exposure` | 涵蓋哪些 `patchKeys`、`eligible`、`recurred`，以及 run 的結構化引用 |

- **身份不用提交號：** V25 與 V26 同在 `f3b4127`，但它們是兩個修補事件。`commits` 只是證據。
- **去重：** 同一帳本內 `type` 加 `key` 唯一。另一個工作包再次回填同一修補會得到 `event_duplicate`，應改為引用既有的 `key`。同一修補影響兩個訊號時，在兩個帳本各記一筆，分別判斷。
- **排序：** `order` 必須嚴格遞增，以 10 為間隔，方便事後插入漏記的事件。
- **雙向對應：** 紀錄與帳本互相引用，缺一邊就回報。`status` 對照全部帳本與紀錄，`gate` 只看本工作包，並以轉移後的內容判斷。

| 方向 | 條件 | 碼 |
| --- | --- | --- |
| 工作包 → 帳本 | 完整審查離開 `ROOT_REVIEW` 後，**每個**引用訊號的帳本都有 `key` 為 `<WP-ID>/review-<n>` 的 `review`；阻塞期間不檢查 | `review_event_missing` |
| 內容一致 | 該帳本最後一筆本工作包的 `review`，類別與 `newEvidence` 等於目前的 `root` | `review_event_mismatch` |
| 帳本 → 工作包 | 帶工作包編號的 `patch`、`review` 與 `exposure` 都找得到紀錄，且該紀錄引用此訊號；`patch` 已列入 `patchKeys`；曝露的 `key` 恰為 `<WP-ID>/exposure-<n>`，`<n>` 不補零，且不大於 `exposures` 的筆數 | `ledger_orphan` |

  `workPackage` 為 `null` 的歷史修補，以及 `key` 不以工作包編號開頭的歷史曝露，不受影響。
- **寫入時機：** 見 §5.1。沒有依時寫入 `review`，`lock_new_evidence` 就無從比對；沒有寫入 `patch`，下一個工作包就看不到這次修補。
- **run 引用：** 日期、產品提交、當日同版本的序號、可取得時的設定摘要、來源檔類型與欄位名。run 名稱帶有題名，只留在 `.devloop/` 的本機對照表。

### 3.7 再現鎖

`lockOf()`（§12）對每個訊號獨立計算，滿足任一項即上鎖：

1. 最近一次有效曝露為再現，且其後沒有「涵蓋再現後新修補」的確認。
2. 有兩個以上未經確認的 `adds_visibility` 或 `opt_in` 修補，且其後沒有 `changes_default` 修補。

`eligible = 0` 的曝露不改變任何狀態。確認只清除它涵蓋的最後一個修補及更早的項目。為某個工作包計算時，忽略它自己寫入的 `patch`：否則 C 級工作包會被自己的修補鎖住，或以自己的修補解開自己。確認也只看它涵蓋的**別人的**修補；只涵蓋自己修補的確認，不能依先後順序清除別人的待確認項目。再現則不分涵蓋誰的修補，訊號再次出現就是事實。

**上鎖的效果是要求說明與審計，不強迫改預設。** 工作包引用的任一訊號上鎖時，進入 `DESIGN` 須全部成立：

| 條件 | 錯誤碼 |
| --- | --- |
| `root.mode` 為 `full` | `lock_full_review` |
| `root.newEvidence` 至少一個引用，且不曾出現在同一訊號、**其他工作包**的 `review` 事件 | `lock_new_evidence` |
| 選定方案為 `adds_visibility`、`opt_in` 或 `none` 時，`root.lockRationale` 說明為何同類修補這次會有不同結果 | `lock_rationale` |

**上鎖時 C 級沒有捷徑：** 任一引用的訊號上鎖時，C 級也必須備妥規格，並走 `DESIGN → AUDIT → READY`；`gate <WP-ID> READY` 對 `DESIGN → READY` 回 `lock_audit_required`。原因是設計審計必須綁定 `specDigest`，沒有規格就沒有可審的對象。C 級在 `READY` 之後才因其他工作包的修補而上鎖時，下一次 `gate` 同樣拒絕，須退回 `DESIGN`。

**鎖定在整個開發期重查：** 訊號可能在 `READY` 之後才因其他工作包而上鎖，所以不分級別，`AUDIT` 至 `ACCEPTED_OFFLINE` 的每次 `gate` 與 `status` 都重算上表三項；`READY` 起另查下述的審計意見。

所有上鎖的工作包從進入 `READY` 起，設計審計都須有一筆 `ref: "root.lock"` 的意見，且處置不是 `open` 或 `deferred`，否則回 `lock_audit_opinion`。沒有新證據時，只能走 `OBSERVE_ONLY`、`EXTERNAL_GAP` 或 `CLOSED_NO_CHANGE`。

**解除：** 一次審查只放行該工作包，不清除計數；下一個工作包仍須重新說明。只有上述確認，或對第 2 項加入 `changes_default` 修補，才會解除。

## 4. 狀態機

### 4.1 允許的轉移與必填內容

```text
SIGNAL → TRIAGE → ROOT_REVIEW → DESIGN → AUDIT → READY → IMPLEMENT → VERIFY → ACCEPTED_OFFLINE → AWAITING_EXPOSURE
                       ├→ OBSERVE_ONLY                                 └→ POST_AUDIT ↗                  │（另行授權）
                       ├→ EXTERNAL_GAP                                                               EXPOSED
                       └→ CLOSED_NO_CHANGE                                          ┌───────────────────┼─────────────┐
                                                                                CONFIRMED           RECURRED   AWAITING_EXPOSURE
```

完整轉移表是 §12 的 `EDGES`。補充：

- 只有**引用的訊號都未上鎖**的 C 級可由 `DESIGN` 直接到 `READY`。結構檢查拒絕 A、B 級走這條邊；上鎖與否要讀帳本，由 `gate` 檢查。C 級一旦進入 `AUDIT`，`spec` 就必填。
- `AUDIT`、`READY`、`IMPLEMENT`、`VERIFY`、`POST_AUDIT` 都可退回 `DESIGN`；後兩者也可退回 `IMPLEMENT`。
- `ACCEPTED_OFFLINE` 而未填 `landed` 時可以退回：規格、範圍、根源結論、級別或基準改變退回 `DESIGN`；設計審計仍有效而程式要再改，退回 `IMPLEMENT`；只有驗收過期，退回 `VERIFY`。目標狀態的條件照常重算。退回後的重新驗收是一次新的驗收，須再次提交才能填 `landed`（§4.2）。填入 `landed` 後不能再退回開發期狀態；需要再改就開新的工作包。
- `exposure.mode` 為 `signals` 時，簡查的 `effect` 或選定方案的 `effect` 不得為 `none`（`exposure_effect`）：沒有改變行為，就沒有可曝露的修補。
- `CONFIRMED`、`RECURRED`、`CLOSED_NO_CHANGE` 是終點。再現後以**新的**工作包承接同一訊號，歷史由帳本延續。
- 任一非終點狀態可進入 `BLOCKED_USER`，之後只能回到 `blocked.from`、`DESIGN` 或 `CLOSED_NO_CHANGE`；回到原狀態時重新執行該狀態的 gate。由阻塞返回 `ACCEPTED_OFFLINE` 不算新的驗收；返回 `EXPOSED` 則算一次新的曝露（§4.3）。
- 沒有行為預期的工具或文件工作，以 `exposure.mode: not_applicable` 停在 `ACCEPTED_OFFLINE`。

### 4.2 跨狀態不變量

**分成兩個時期，** 因為提交之後，工作區會繼續出現其他工作包的改動，不能再拿來判斷這一個。

| 時期 | 狀態 | 讀取目前工作區 |
| --- | --- | :---: |
| 開發期 | `AUDIT` 至 `ACCEPTED_OFFLINE`，且 `landed` 為空或尚未生效 | 是 |
| 曝露期 | `ACCEPTED_OFFLINE` 且 `landed` 已生效；以及 `AWAITING_EXPOSURE`、`EXPOSED`、`CONFIRMED`、`RECURRED` | 否 |

`BLOCKED_USER` 依 `blocked.from` 歸屬。

**`landed` 只在這次驗收提交之後才生效。** `landed` 會停止全部開發期檢查；若能在驗收提交前填入，就能略過失敗的驗收、缺少的實作後審計、越界改動或審計後的規格修改。因此 `gate` 與 `HEAD` 上的同一份紀錄比對，兩項都成立才算生效：

1. **這次驗收已提交：** 最近一次通過驗收的 `history` 項目已在 `HEAD` 的紀錄中。由 `BLOCKED_USER` 返回 `ACCEPTED_OFFLINE` 只是回到原處，不算通過驗收（§12 的 `lastAcceptance()`）。
2. **提交時不是未落地的阻塞：** `HEAD` 上的紀錄處於 `ACCEPTED_OFFLINE`，或原本就帶 `landed`。阻塞狀態不重查開發期條件，所以只提交阻塞紀錄，不能證明驗收成立。

已填 `landed` 而不生效時，不論目標狀態都回 `landed_before_accepted`；`ACCEPTED_OFFLINE` 另外照常執行全部開發期檢查。據此：

| 情形 | 結果 |
| --- | --- |
| 在 `VERIFY` 或 `POST_AUDIT` 先填 `landed`，再進 `ACCEPTED_OFFLINE` | 拒絕，無論驗收本身是否成立 |
| 驗收尚未提交就填 `landed` 並直接跳到 `AWAITING_EXPOSURE` 或更後面 | 拒絕 |
| 驗收提交後退回 `VERIFY` 重新驗收，沿用先前的提交來填 `landed` | 拒絕；新的驗收須先提交 |
| 驗收未提交，趁 `BLOCKED_USER` 填入 `landed` | 拒絕，進入阻塞時也查。`landed` 留空時仍可隨時停下詢問 |
| `HEAD` 上是未帶 `landed` 的阻塞紀錄，返回 `ACCEPTED_OFFLINE` 時填 `landed` | 拒絕；先以空的 `landed` 返回並提交，再填 |
| `HEAD` 上的阻塞紀錄已帶 `landed`，返回 `ACCEPTED_OFFLINE` | 通過。一般進入 `ACCEPTED_OFFLINE` 時 `landed` 必須為空；由阻塞返回不是新的驗收，若也拒絕，已落地的工作包就無法解除阻塞 |

**結構檢查先擋下不需要讀 `HEAD` 就能判定的情形：**

- `landed` 必須有對應的驗收，且該次驗收之後沒有再進入 `ACCEPTED_OFFLINE` 之前的狀態，否則回 `landed_state`。只看目前狀態不夠：`OBSERVE_ONLY`、`EXTERNAL_GAP`、`CLOSED_NO_CHANGE` 都可能從未驗收。已落地的工作包由阻塞進入 `CLOSED_NO_CHANGE` 仍然有效。
- `landed.at` 不早於這次驗收的時間，否則回 `landed_before_accepted`。

**`landed` 提交後即凍結。** 不論目標狀態，清空或改寫已提交的 `landed`（包括 `commit` 與 `at`）都回 `record_changed: landed`：清空就能退回開發期重做，改寫則會讓曝露對應到另一個提交。提交後才發現填錯，須開新的工作包。

**`landed.verification` 指明落地的是哪一次驗收。** 第一次填寫時，它必須是最後一筆，而且已隨驗收提交，否則回 `landed_verification`：填入後不再檢查驗收，臨時附加的驗收從未受檢。之後由凍結規則保護。

**引用的訊號只能增加。** 不論目標狀態，相對 `HEAD` 移除訊號或 `patchKeys` 都回 `record_changed: signals`：換成未上鎖的訊號，就能避開它的鎖與帳本。引用錯誤時，結束該工作包並另開。

**開發期：** 進入每個狀態時**一律重新計算**，不沿用先前結果。因此 C 級由 `DESIGN` 直接到 `READY` 也會受檢。

| 碼 | 條件 |
| --- | --- |
| `scope_invalid` | `write` 非空，只含精確檔案或 `dir/**`；不與 `forbidden` 相交 |
| `scope_unsupported` | `write` 不與 `docs/gates/`（§3.4）或 `docs/superpowers/work/`（§3.5）相交 |
| `path_unclassified` | 寫入範圍與實際改動的每個路徑都有分級 |
| `level_too_low` | `level` 不低於由寫入範圍、實際改動與 `facts` 推導的級別；`productMethodAssets` 為 `yes` 時至少為 B 級 |
| `fact_detail` | 每個值為 `yes` 的事實都有 `factDetails` |
| `test_removal_needs_b` | C 級改動後，`tests/` 下基準檔案的每一行仍依原順序存在；不證明測試語義沒有改變（§2.2） |
| `boundary_unknown` | `facts` 沒有 `unknown` |
| `boundary_unsupported` | `challengeMaterials`、`credentials`、`targetContact`、`realModelCalls`、`realRun` 都為 `no`（§2.6） |
| `authorization_missing` | A 級有 `boundary_change` 授權，且綁定目前的工作包、規格與範圍摘要；規格檔不存在時一律不成立 |
| `authorization_late`、`implement_actor`、`fallback_invalid`、`call_policy_unknown`、`scope_refused`、`fallback_refused`、`retry_refused`、`retry_settings`、`retry_exhausted` | 每一筆實作呼叫都符合 §2.1 |
| `call_policy_unknown`、`audit_self`、`audit_substitute_unlisted`、`audit_substitute_scope`、`authorization_missing` | 每一筆審計呼叫，不論是否收錄或完成，派單當時都合規（§4.3） |
| `dispatch_mismatch` | 派單快照與當時可重算的事實相符；範圍、規格或政策已改變而無法重算的項目不比對 |
| `audit_unrecorded` | 進入 `READY` 起，已派出的設計審計都已收錄；進入 `ACCEPTED_OFFLINE` 與第一次填 `landed` 時，已派出的實作後審計也都已收錄 |
| `design_audit_invalid: blocker`、`post_audit_invalid: blocker` | 已收錄的審計沒有未解決的 blocker，不論該級別是否要求審計。一般審計漏列、調低嚴重度或改用新編號，都不能清除 |
| `review_event_missing`、`review_event_mismatch`、`ledger_orphan` | 紀錄與帳本互相對應（§3.6）；曝露期與結束狀態同樣檢查 |
| `sensitive_rationale` | 碰到敏感路徑而 `boundaryChange` 為 `no` 時，已填 `boundaryRationale` |
| `design_audit_invalid` | A、B 級，以及上鎖的 C 級：有一筆對**目前** `specDigest`、`scopeDigest`、`policyDigest`、`designDigest` 有效的設計審計（§4.3）。適用於 `READY`、`IMPLEMENT`、`VERIFY`、`POST_AUDIT`、`ACCEPTED_OFFLINE` |
| `lock_audit_required` | 上鎖的 C 級有規格，且最近一次離開 `DESIGN` 是進入 `AUDIT`。適用狀態同上 |
| `lock_full_review`、`lock_new_evidence`、`lock_rationale` | 引用的訊號上鎖時，§3.7 的三項條件成立 |
| `lock_audit_opinion` | 引用的訊號上鎖時，設計審計有已處置的 `root.lock` 意見（§3.7）。適用狀態同 `design_audit_invalid` |
| `scope_conflict` | 沒有違反 §3.5 的並行排他 |

`design_audit_invalid` 不能由較新的實作或驗收代替。例如 B 級以規格 S1 通過審計後，把規格改成 S2，再重做實作與驗收，使它們都帶 S2 的摘要：沒有對 S2 的審計，`VERIFY` 與 `ACCEPTED_OFFLINE` 仍然拒絕。

**曝露期：** 不重算改動集合、`base`、級別、分級與並行排他，也不重算驗收與審計摘要；這些在 `ACCEPTED_OFFLINE` 已經成立。改為檢查：

| 碼 | 條件 |
| --- | --- |
| `landed_missing` | `landed` 已填，且該提交是目前 `HEAD` 的祖先 |
| `landed_content` | 由 `landed.commit` 重算的驗收摘要，等於 `landed.verification` 那筆的 `digestAfter`（見下） |
| `landed_before_accepted` | `landed` 已生效（見上）；開發期與阻塞狀態填了 `landed` 時同樣檢查 |
| `authorization_missing`、`exposure_event_missing`、`exposure_over_runs` | 每次曝露各自配對一筆授權與帳本事件（§4.3） |
| `patch_event_mismatch` | 本工作包寫入各帳本的 `patch`，`effect` 等於簡查或選定方案的 `effect`，`commits` 包含 `landed.commit` |
| `record_changed` | 相對 `HEAD` 的版本，`scope`、`spec`、`level`、`root`、`expectations`、`exposure` 沒有改動；只附加的清單沒有被改寫。已提交的 `landed` 沒有清空或改寫，此項不限曝露期，任何狀態都檢查 |
| `exposure_commit` | 曝露事件引用的每個 `productCommit` 都包含 `landed.commit`；否則該 run 沒有執行到這次修補 |

**`landed_content` 的計算：** 祖先關係只證明提交在歷史中，不證明它就是驗收過的內容。

1. 以 `ls-tree` 列出該提交的檔案，套用 §3.4 的集合規則；有連結或子模組時回 `tree_unsupported`。
2. 驗收當時的工作區可能含有別人尚未提交的改動，所以疊上 `base.entries`。疊上之前先核對：提交中該路徑必須等於 `base.commit` 的內容（別人沒有提交），或等於基準記錄的內容（別人已原樣提交）；兩者皆非就是未經驗收的第三種內容，回 `landed_content: <路徑>`。直接覆寫會把它蓋掉。
3. 取摘要比對，不符時回 `landed_content: landed.commit`。

結果只由紀錄與 Git 物件決定，與目前工作區無關。`base.entries` 不為空而查不到 `base.commit` 時回 `history_unavailable`，不略過核對。分成多個提交時填最後一個；提交之間夾入別人的提交，或提交內容與驗收不同，須退回重新驗收。

級別只能提高，不能在同一工作包內降低。改變級別要回 `DESIGN`。

### 4.3 各狀態的 gate

除上表外，另須滿足：

| 目標狀態 | 條件 |
| --- | --- |
| `ROOT_REVIEW` | 每個 `signals[].id` 的帳本存在，`patchKeys` 都查得到 |
| `DESIGN` | 根源審查完整；類別不是 `external_gap` 或 `insufficient_evidence`；已選定方案；通過 §3.7 |
| `AUDIT` | 規格存在且摘要相符；`base` 有效；`exposure.mode` 為 `signals` 時，每個訊號都有驗收預期。`not_applicable` 的工具或文件工作不要求預期，但須寫明理由 |
| `READY` | 上鎖時，設計審計另有 §3.7 要求的 `root.lock` 意見；之後的開發期狀態同樣要求 |
| `IMPLEMENT` | 沒有 `baseline_overlap`；之後到 `ACCEPTED_OFFLINE` 同樣檢查 |
| `VERIFY` | 最近一次實作呼叫為 `completed`，是該級別的首選實作或合規回退；呼叫的規格、範圍、政策摘要與目前相同；須有設計審計時，該審計的 `callSeq` 早於這次實作呼叫，且在它開始前結束；實際改動全部在範圍內 |
| `POST_AUDIT` | 有一筆**有效的驗收** |
| `ACCEPTED_OFFLINE` | 有一筆有效的驗收；需要實作後審計時，另有一筆**有效的實作後審計**；`landed` 為空，或已生效（§4.2） |
| `AWAITING_EXPOSURE` | `exposure.mode` 為 `signals`；`landed` 已填且已生效；每個訊號的帳本都有本工作包的 `patch` 事件，且其 `key` 已列入 `patchKeys` |
| `EXPOSED` | `exposures` 新增一筆，引用未消耗的 `real_run` 授權；該授權綁定紀錄中的規格與範圍摘要，並寫明用途、對象、環境、provider、模型、token 預算與次數；先前每次曝露都已消耗各自的授權（見下方配對規則）；轉移時填 `consumedAt` |
| `CONFIRMED` | 本工作包的每個訊號都有涵蓋**本工作包修補**的曝露事件，`eligible > 0` 且 `recurred = 0` |
| `RECURRED` | 任一訊號有涵蓋本工作包修補的曝露事件，`eligible > 0` 且 `recurred > 0` |

分母為 0 只能回到 `AWAITING_EXPOSURE`。`real_run` 授權單次有效，不延伸到下一次；紀錄用中性描述代替題名。

**每次曝露逐筆配對：** 只檢查「有沒有一筆可用的授權」，第一次的授權會一直沿用；只比對總數，授權與曝露又會錯配。所以 `exposures` 的第 *n* 筆對應 `history` 中第 *n* 次進入 `EXPOSED`，並引用自己的授權。

| 檢查 | 碼 |
| --- | --- |
| 結構：筆數等於進入 `EXPOSED` 的次數 | `exposure_entry` |
| 結構：引用的授權存在且為 `real_run`；同一授權不被兩筆引用；`consumedAt` 有值時不晚於該次進入的時間 | `exposure_authorization` |
| 進入時：這一筆的授權尚未消耗，較早各筆都已消耗。之後的任何曝露期狀態：全部各筆都已消耗。兩種時機都重查每一筆授權綁定的規格與範圍摘要 | `authorization_missing: exposures.<i>` |
| 已離開的每次曝露：每個引用訊號的帳本都有 `<WP-ID>/exposure-<n>`，並涵蓋至少一個本工作包的修補 | `exposure_event_missing: <SIG>:<n>` |
| 該次曝露在全部帳本引用的不同 run（日期、產品提交、序號）總數，不超過授權的 `maxRuns` | `exposure_over_runs: <n>` |

- **離開 `EXPOSED` 後仍檢查：** 否則一次寫入兩個轉移，或事後改指向別的授權，就能略過。
- **備用授權：** 事先取得、尚未被引用的授權可以多於一筆。
- **保守的副作用：** 由 `EXPOSED` 進入 `BLOCKED_USER` 再返回，`history` 會多一筆 `EXPOSED`，因此算一次新的曝露，須有新的項目與授權；被中斷的那次也要寫事件，分母可為 0。阻塞期間的授權狀況無法由紀錄證明，寧可多問一次，也不沿用舊授權。

**有效的設計審計：** 最近一筆 `phase: design`，同時滿足：

- `specDigest`、`scopeDigest`、`policyDigest`、`designDigest` 都等於目前值；不符時分別回 `design_audit_invalid: digest` 與 `design_audit_invalid: design`；
- `reviewer` 是政策的首選審計模型，或這筆呼叫經使用者授權的替代者，且不在 `authors` 內；`authors` 包含全部設計呼叫的模型、該審計之前的全部實作呼叫（不限 `completed`），以及較早審計的 `authors`；
- 替代者須在名單內，且級別與範圍符合它的限制；派單當時的快照與目前的內容都要成立。不符時原因為 `authorization`（不在名單或順位）或 `substitute`（級別或範圍）；
- `callSeq` 指向一筆 `completed` 的審計呼叫，該呼叫的三個摘要相同，完整 `actor`（provider、model、options）等於政策的首選審計設定，或授權所綁定的替代設定；
- 在它之前的設計呼叫都已在審計開始前結束；
- `openBlockers()`（§12）對該階段的全部審計回傳空清單：每個曾經 `open` 或 `deferred` 的 blocker，都已在後續審計以**同一編號**標為 `fixed` 或 `rejected`，`rejected` 附理由，而且只有最先提出它的審計者標記才有效。重新送審並交回空清單、漏列或只調低嚴重度，都不能清除原 blocker；
- `notChecked` 至少一項。

採納意見會改變規格，原審計因此失效。此時由同一審計者做一次**確認審計**，以 `confirms` 指向原審計，只核對差異。它必須滿足：

- 原審計存在、編號較早、`phase` 相同、`reviewer` 相同；
- 逐筆列出原審計仍未解決的 blocker。漏列是結構錯誤（`audit_confirm_cover`）。審計者認為仍未解決時可以照實標 `open`，紀錄可保存，但審計不算有效；
- 使用自己的、較晚的審計呼叫；四個摘要等於目前值，與一般設計審計相同。

**每一筆審計呼叫都核對派單條件，** 包括未收錄、執行中與失敗的：政策版本不明回 `call_policy_unknown`；審計者是先前的作者或實作者回 `audit_self`；不在當時的名單或順位回 `audit_substitute_unlisted`；超出它可審的級別或範圍回 `audit_substitute_scope`；沒有授權而設定不等於當時的首選回 `authorization_missing`。最後一項若已由有效審計的 `reviewer`、`actor`，或引用它的回退 F6 回報，就不重複列出。

**有效的驗收：** 最近一筆 `verifications`，由 `verify` 寫入（`capture: runner`），結束碼為 0，命令等於政策值，三個驗收摘要相同（§3.4），規格、範圍、政策摘要等於目前值，`implementSeq` 指向最近一次 `completed` 的實作呼叫，且在它結束之後才開始（`verification_invalid: order`）。

**必要與自願的審計分開檢查：** 必要的審計須**完整有效**；自願的審計不要求仍有效，但必須已收錄，且其中的 blocker 都已解決。

**有效的實作後審計：** 除設計審計的條件外（設計呼叫的先後不重查），`phase` 為 `post_implementation`、`authors` 包含實際實作的模型、`callSeq` 的角色為 `review`、晚於實作呼叫且在有效驗收結束後才開始，`acceptanceDigest` 等於有效驗收的摘要。

**時間順序：** 設計呼叫結束 ≤ 設計審計開始；設計審計結束 ≤ 實作開始；實作結束 ≤ 驗收開始；驗收結束 ≤ 實作後審計開始。設計呼叫的模型不限定為政策的設計角色，獨立性由「審計者不在作者之列」保證。

政策檔、規格或範圍在實作後改變，會使審計、實作呼叫與驗收都失效。須依序補上確認審計、新的實作呼叫（可以是核對後沒有改動）與重新驗收；不能先重做實作再補審計。

## 5. 命令

入口為 `npm run devloop -- <命令>`，內容是 `node scripts/devloop/run.mjs`。結束碼：0 通過，1 檢查不通過，2 參數、結構或環境錯誤。錯誤只輸出固定碼、欄位路徑與倉庫相對路徑，不回顯欄位內容。

| 命令 | 輸出與副作用 |
| --- | --- |
| `status [--json]` | 驗證全部紀錄與帳本，列出狀態、阻塞、失效的審計或驗收、再現鎖、未曝露清單與 §6.3 指標；另列未完成的交易（結束碼 2）與殘留的鎖、暫存目錄（只提醒）。唯讀 |
| `gate <WP-ID> <狀態> [--input <檔案>]` | 檢查能否進入該狀態，列出全部不通過的碼。有 `--input` 時與 `record transition` 的結果一致，只差鎖與寫入；沒有時只檢查目前寫好的內容。唯讀 |
| `digest [<WP-ID>] [--body <檔案>]` | 輸出驗收摘要、政策摘要與基準；給定工作包時另列規格、範圍與根源結論（`design`）的摘要，相關欄位還不完整時 `design` 為 `null`。`--body` 只接受 `.devloop/` 內的檔案，且路徑須已正規化：含 `..`、`.`、重複或結尾斜線、反斜線、NUL 時，不讀檔就回 `path_outside`；唯讀 |
| `brief <WP-ID> --input <檔案> [--json]` | 預演派單：執行全部派單前檢查，通過才輸出聲明與派單文字。唯讀 |
| `brief <WP-ID> --call <seq> --body <檔案> [--json]` | 重新通過檢查後，輸出與已寫入呼叫相同的派單文字；內容已改變時回 `brief_changed`。唯讀 |
| `record <WP-ID> <種類> [--input <檔案>]` | 寫入一筆紀錄。種類為 `base`、`spec`、`call`、`result`、`audit`、`authorization`、`land`、`exposure`、`transition` |
| `record recover` | 完成或清理中斷的寫入（§5.1） |
| `verify <WP-ID> [--flakes <檔案>] [--timeout-minutes <1–120>]` | 依 §3.4 執行驗收並寫入證據，預設逾時 30 分鐘 |
| `leak-scan`、`index --check` | §5.3、§5.4；唯讀 |

輸入檔都在 `.devloop/` 內，上限 64 KiB；由宿主計算的欄位出現在輸入中就是結構錯誤（`input_invalid`）。各命令的輸入結構與錯誤碼見 V31 §2.3–§2.5、§4；替代審計的部分見 V33 §2.4、§2.7。

### 5.1 建立與更新契約

**人工編輯：** 新建紀錄與帳本、標題、級別、訊號、`root`、`scope`、`expectations`、`exposure`。**其餘一律由 `record` 與 `verify` 寫入，** 人工不填摘要、時間與編號。

1. **建立：** 複製 §3.2 的初建案例，填入新編號、標題、級別與訊號；訊號沒有帳本時先建帳本。
2. **轉移：** 填好人工欄位後，以 `gate <WP-ID> <狀態> --input <檔案>` 預演，再以同一份輸入執行 `record <WP-ID> transition`。`observation`、`blocked` 與曝露授權是該次轉移的輸入，在同一次寫入中加入或清空。沒有 `--input` 的 `gate` 也接受預先填好的這三個欄位，但它通過不代表 `record transition` 一定通過。
3. **派單：** 以 `brief` 預演，再以 `record <WP-ID> call` 寫入 `pending` 呼叫並取得派單文字，**之後**才實際派單。寫入即消耗回退資格與所選授權。委派停止並完成必要的還原後，立即以 `record <WP-ID> result` 填結果；審計另以 `record <WP-ID> audit` 收錄。改用替代審計者時，先以 `record <WP-ID> authorization` 寫入 `audit_substitute`（輸入為 `role`、`reason`、`after`、`evidence`，其餘由工具填寫），再於派單輸入填 `auditAuthorization`；省略時等於 `null`，即使用首選審計。`brief --json` 以 `auditor` 列出授權編號與順位較高的審計者是否仍有資格，這些內容不進入派單文字。`status --json` 的每筆紀錄以 `substituteAudits` 列出目前採用的替代審計。
4. **失效時：** 摘要不符就退回對應狀態，不得改寫舊的審計或驗收來湊合目前內容。
5. **決定與事實分開：** `call`、`transition`、`land` 只在沒有任何問題時寫入；`result`、`audit`、`authorization`、`exposure` 照實寫入不利的結果，只拒絕改寫既有內容。
6. **單一寫入者：** 紀錄只由主控更新，子代理只回報結果。工具以鎖防止兩個命令同時寫入；人工編輯沒有鎖，不得與命令同時進行。`verify` 執行期間，任何工作包都不能寫入。
7. **提交：** 工具不提交。紀錄與它描述的改動一起提交，或緊接在後。`ACCEPTED_OFFLINE` 的紀錄與改動**都提交後**才執行 `record <WP-ID> land`；提早執行會得到 `landed_before_accepted`（§4.2）。提交的內容是否就是驗收過的內容，由 `landed_content` 重算。退回開發期重新驗收後，須再提交一次才能落地。

**寫入與恢復：**

- 一次寫入可能包含數個帳本與一份紀錄，檔案系統不能同時改名。所以先在 `.devloop/tx-<識別>/` 寫妥全部新內容與交易描述，發布為 `.devloop/transaction.json`，再逐一改名。
- 發布之前中斷：目標檔不變，只留下暫存目錄（`transaction_orphan`），不影響其他命令。
- 發布之後中斷：`status` 回 `transaction_incomplete`，`gate`、`brief`、`record`、`verify` 一律拒絕，直到 `record recover` 完成其餘改名。重跑原命令不能恢復，因為會產生新的時間與編號。
- 目標檔或暫存檔已不是原版本或新版本時回 `transaction_conflict`；交易描述損壞時回 `transaction_invalid`。兩者都不改任何檔案，由主控人工處理。
- 殘留的鎖不自動清除，也不判斷持有者是否存活：確認沒有程序在執行後手動刪除，再執行 `record recover`。

**帳本事件：** 由對應的命令寫入每個引用訊號的帳本，與紀錄改動在同一筆交易。

| 時機 | 事件 | 內容 |
| --- | --- | --- |
| 建立工作包前，訊號沒有帳本 | 人工建立帳本 | 定義、分母，以及可查證的既有 `patch` |
| 完整根源審查結束，`transition` 離開 `ROOT_REVIEW` 時 | `review` | `key` 為 `<WP-ID>/review-<n>`；類別與 `root.newEvidence`。結論是不改動時也要寫，否則同一份舊證據可被重複使用；最後一筆已是相同結論時不重複。簡查不寫 |
| `ACCEPTED_OFFLINE` 執行 `land` 時 | `patch` | 簡查或選定方案的 `effect` 與 `landed.commit`；同時把 `key` 加入 `signals[].patchKeys`。`not_applicable` 的工作包不寫 |
| 離開 `EXPOSED` 前執行 `exposure`；進入阻塞後仍可補記剛中斷的那一次 | `exposure` | `key` 為 `<WP-ID>/exposure-<n>`；涵蓋的 `patchKeys`、分母、再現數與 run 引用。分母為 0 也要寫 |

進入 `EXPOSED` 的轉移以輸入選定這一次的 `real_run` 授權，由同一次寫入附加 `exposures` 項目並填 `consumedAt`（§4.3）。

`gate` 與 `HEAD` 的紀錄比對，刪改已提交的附加內容會回 `append_only`。尚未提交的紀錄沒有這層保護。`HEAD` 上的紀錄或帳本存在但不符合 §12 時回 `committed_invalid`，結束碼 2：無法比對，就不能當成沒有改寫。

### 5.2 離線與隔離

- **依賴：** `run.mjs` 是純 JavaScript。它先確認倉庫內已安裝 `tsx` 與 `zod`，再以本機 `tsx` 載入 `main.ts`；缺少任一項時回 `tool_dependency_missing`，結束碼 2。不使用 `npx`，避免缺少套件時尋找或安裝遠端版本。
- **匯入：** `scripts/devloop/` 只匯入 `node:fs`、`node:path`、`node:crypto`、`node:url`、`zod` 與同目錄檔案，一律具名匯入。另有三項例外：只有 `git.ts` 與 `verify.ts` 匯入 `node:child_process`；只有 `store.ts` 匯入會寫檔的 `node:fs` 函式；只有 `leak.ts` 匯入 `node:net`，且只限 `isIP`。測試以「檔案 → 可匯入的模組與名稱」對照表檢查語法樹。
- **子程序：** `verify` 可執行 `npm run check`、`npm --version` 與 `python3 --version`，都不經 shell。除此之外只執行 `git`，且只允許下列參數範本：

| 用途 | 子命令 |
| --- | --- |
| 解析提交與歷史 | `rev-parse --verify --end-of-options <提交>^{commit}`、`rev-parse --is-shallow-repository`、`merge-base --is-ancestor <提交> <提交>` |
| 列出內容 | `ls-tree -r -z <提交>`、`ls-files -z --cached --others --exclude-standard`、`ls-files -z --cached` |
| 讀取單一物件 | `cat-file blob <物件編號>` |

  提交與物件編號先以正規表示式確認為十六進位。固定加上 `--no-optional-locks`、`-c core.fsmonitor=false`、`-c core.quotePath=false`，移除所有 `GIT_*` 環境變數後設 `GIT_TERMINAL_PROMPT=0`、`GIT_NO_LAZY_FETCH=1`。不使用 `diff`、`status`、別名或任何會寫入的子命令；不經 shell。
- **路徑：** 工作包與訊號編號先通過正規表示式才組成路徑。讀取前確認每一層都不是符號連結，且實際路徑仍在倉庫的預期目錄內。
- **寫入：** 只寫 `docs/superpowers/work/` 與 `.devloop/`，而且只經過 `store.ts`。暫存檔放在 `.devloop/`，不放目標目錄；鎖、暫存檔、交易描述與日誌都以獨占且不跟隨連結的方式建立。`.devloop/`、`work/` 與 `signals/` 須在同一檔案系統，否則回 `work_filesystem`。防的是意外，不宣稱抵抗同一使用者刻意替換目錄。

### 5.3 洩漏檢查

規則在 `scripts/devloop/leak.ts`，由契約測試、`leak-scan`、`brief`、`record` 與 `verify` 共用。

**工作包目錄：** 任何紀錄入庫前，CI 必須已有下列規則：

- 契約測試檢查 `docs/superpowers/work/**` 的全部字串：絕對路徑、`file:` URL、會話與訊息編號、含主機的 URL、IP、旗標樣式、金鑰樣式與超過 2,000 字的內容，一律拒絕；含 NUL 的檔案也照常檢查。`record` 與 `verify` 在寫入前對整份新內容套用同一組規則。
- 在 `repo-boundaries.test.ts` 內以該檔既有名單掃描同一目錄的檔名與內容。名單留在原檔，也不改既有比對方式。
- 失敗訊息只含檔案序號、行號與規則碼。
- 兩個測試都經 `digest.ts` 的 `workFiles()` 列舉與讀取：由工作目錄逐層 `lstat`，連結、特殊檔案與不可讀的項目只回報 `not_a_file`，不進入也不讀取；工作目錄或上層是連結時回 `#0:0 not_a_file`。不使用遞迴列舉，避免把倉庫外的檔名或內容帶進測試輸出。

**`leak-scan`：**

| 主題 | 規則 |
| --- | --- |
| 名稱來源 | `docs/local-challenges.md` 的三張題目表，依標題列精確辨識，另加 `repo-boundaries.test.ts` 的既有名單。標題不符、列數為 0 或任一列無法解析時回 `source_unrecognized`，不當成沒有命中 |
| 比對 | 不分大小寫的子字串；`-`、`_` 與空白視為相同。完整名稱與既有名單一律比對；短名 6 個字元以上才單獨比對。歧義清單保存名稱的 SHA-256，目前為空 |
| 檔名 | 與內容同樣掃描；命中時只印路徑摘要的前 12 位 |
| 工作包目錄 | 上列全部規則與題名 |
| 其餘強制範圍 | `apps/`、`packages/`、`product/`、`config/`、`fixtures/`、`tests/`、`scripts/`，以及檔名日期不早於 2026-12-25 的規格：題名、固定前綴的金鑰（`secret_strict`）與使用者家目錄（`home_path`） |
| 精確豁免 | `docs/local-challenges.md`、`docs/gates/`（不讀內容）、`scripts/pull-alibaba-images.sh`、`tests/contract/repo-boundaries.test.ts` |
| 只報告 | 更早的規格與其他文件，只列出含題名的檔案數；不改寫，也不新增基線數字 |
| 輸出 | 規則碼、路徑與行號，不印名稱或命中內容 |

**沒有把全部規則擴大到強制範圍：** 旗標樣式、URL、絕對路徑與一般金鑰指派在程式碼與測試中有數百處合法用法。因此這些資料在 `apps/`、`packages/`、`config/`、`scripts/` 與新規格中**未覆蓋**，仍靠差異檢視；逐項覆蓋表見 V31 §2.6。

### 5.4 索引日期

`docs/superpowers/README.md` 第三欄是自由文字，沒有日期欄位。依「第三欄第一個日期」擷取，65 份規格中 23 列沒有日期、8 列早於規格狀態日期；審計以另一種擷取方式得到 24 與 3。結果隨擷取方式改變，正說明不能直接當成過期判定。

- **標準：** 自本規格起，新規格的索引列第三欄以「`<狀態>（YYYY-MM-DD）`」開頭，該日期即索引日期。
- **強制檢查：** `index --check` 只對檔名日期不早於 2026-12-25 的規格，要求恰有一列、格式正確、日期存在且不早於規格狀態行的日期，並要求首段的更新日期不早於這些列。以連結的目標檔名辨識，不看顯示文字。契約測試對真實倉庫執行同一函式。
- **歷史列：** 只報告沒有日期與較舊的數量，不算失敗、不改寫、不寫入基線。日後修改該規格時順帶改成標準格式。

本輪人工修正索引三處：第 3 行的更新日期、第 14 行的流程說明，以及第 29 行仍稱保留已刪除工具的文字。

## 6. 測試與指標

### 6.1 本輪測試

需要 Git 的案例在臨時倉庫執行。題名、模型回覆與路徑一律合成。

| 檔案與群組 | 正向 | 反例 |
| --- | --- | --- |
| `workflow-policy.test.ts`：型號與命令 | 政策值出現在每個引用處 | 以純函式對合成文件自檢：任一處改成同角色的其他型號、驗收命令不同、安裝旗標缺失、CI 沒有 Python 版本 |
| 同上：事實聲明 | 開發手冊與本規格的九項句子逐字一致；手冊範例包含全部九句；兩份文件的不承接欄位都是同樣五個 | 任一句子不同；範例少一句；任一處少列一個不承接欄位 |
| 同上：路徑分級 | 每個受版本控制的路徑恰有一個最長規則 | 新的頂層目錄、未知檔案、`tests/contract/**` 被當成 C |
| 同上：規則唯一 | 兩份手冊、`AGENTS.md` 對回退與審計門檻只有一處定義，其餘為連結 | 重新出現舊的豁免或禁止改派字句 |
| `root-instructions.test.ts`：標記區塊 | 兩檔區塊為空 | 區塊含任何內容 |
| `devloop.test.ts`：結構 | 六種案例通過 | 未知欄位、帶 `workspace` 的舊格式、同一審計重複的意見編號、重用審計呼叫、實作重疊、`effect: none` 搭配 `signals`、手改 `state`、`history` 斷裂、`unavailable` 帶計數、`pending` 帶結束時間或 `workspace.after`、非 `pending` 缺 `workspace.after`、拒絕而無理由 |
| 結構：路徑 | 精確檔案、`dir/**` | `.`、`./**`、`/**`、`apps/`、`apps//**`、`apps//x`、`./x`、`../x`、絕對路徑、`**` |
| 結構：授權 | 三種 `kind` 各一個合法案例 | `boundary_change` 或 `real_run` 帶 `covers` 或 `callSeq`（各自單獨錯）；`fallback` 缺 `covers`、缺 `callSeq`、`covers` 重複；`id` 或 `callSeq` 為 0；`consumedAt` 早於授權時間 |
| 結構：`landed` 時序 | `landed.at` 不早於驗收 | 早於這次驗收；驗收前的狀態填 `landed`；從未驗收的 `OBSERVE_ONLY`、`EXTERNAL_GAP`、`CLOSED_NO_CHANGE` 填 `landed`；驗收後退回設計再改為觀察而仍帶 `landed` |
| 結構：編號與引用 | 連續編號、引用存在 | 編號重複或跳號；`callSeq`、`implementSeq`、`confirms`、`fallbackOf` 指向不存在或角色不符的紀錄；結束早於開始；時間帶小數秒 |
| 轉移 | `EDGES` 每條邊 | 其餘組合全部拒絕；`ACCEPTED_OFFLINE` 直接到 `CONFIRMED`；阻塞後跳到非原狀態；A、B 級由 `DESIGN` 直接到 `READY`；C 級在 `AUDIT` 而無規格 |
| `not_applicable` | B 級工具工作沒有 `expectations` 也能進 `AUDIT`，並停在 `ACCEPTED_OFFLINE` | `signals` 模式缺任一訊號的預期；`not_applicable` 進入 `AWAITING_EXPOSURE` |
| 分級不變量 | C 級精確檔案通過 | C 級由 `DESIGN` 直接到 `READY` 但含 B 路徑；混合範圍；審計後加入敏感路徑；級別調低；`facts` 為 `unknown`；刪改 `tests/contract/`、`tests/contract/helpers/`、`tests/eval/` 的既有行；刪除或改名既有測試檔 |
| 審計效力 | 只改狀態行或驗收結果節仍有效；確認審計可恢復效力 | 改正文一字、改範圍、改政策；自審，包括只差大小寫或空白；`deferred` blocker；`notChecked` 為空；結果節之外新增規則；兩個同名結果節 |
| 審計不可略過 | B 級非敏感工作：改規格後依序補確認審計、實作呼叫、驗收，通過 | **實作後把規格由 S1 改成 S2，重做實作與驗收使其都帶 S2，但不重做設計審計：進 `VERIFY` 與 `ACCEPTED_OFFLINE` 都回 `design_audit_invalid`**；只改政策的同一情境；先重做實作才補審計 |
| 確認審計 | 同編號標為 `fixed` 或附理由的 `rejected` 後有效 | 漏列原 blocker；重用原呼叫；只調低嚴重度；改以全新審計交回空清單；`confirms` 指向不存在、不同階段或不同審計者的紀錄 |
| 驗收綁定 | 只提交不改內容仍有效 | 測試前後取樣不同、收錄後修改；驗收後改 `vitest.config.ts`、`tsconfig.build.json`、`fixtures/` 或文件；新增未追蹤測試檔；規格或範圍在驗收後改變 |
| 實作後審計 | 獨立審計者、摘要相符 | 缺少審計；審計者就是實作模型；`phase` 為 `design`；早於實作呼叫或驗收結束；provider 或 options 不同；`acceptanceDigest` 不同 |
| 根源結論 | 落地時加入 `patchKeys` 不影響審計；確認審計後恢復 | 審計後換訊號、改選方案、`newEvidence`、`lockRationale`、`expectations` 或 `level`；相對 `HEAD` 移除訊號或 `patchKeys`，包括阻塞與曝露期 |
| 逐筆派單 | 重試同一模型；政策改變後，舊呼叫依舊政策判定；C 級升 B 級後重新實作 | 較早的不合規回退或非首選模型，後面接合規實作；先以無效審計回退再補審計；A 級授權晚於派單；政策查不到 |
| 不讀內容的目錄 | 新增、刪除、改權限仍列出 | 以包裝 `node:fs` 與假 `git` 的方式，證明三個命令都不開啟、也不經 Git 讀取其中的檔案；`scope.write` 與它相交 |
| 基準 | 別人的改動保持不變，不計入 | 只改可執行位元；工作區或基準提交內有符號連結；不可讀檔案；無效 UTF-8 檔名；未追蹤、刪除、改名、同檔再改、還原；中文、空格與換行檔名；基準與範圍重疊；`assume-unchanged` 檔案改動 |
| 並行 | 不相交的兩個 `IMPLEMENT` | 範圍相交；`VERIFY` 期間另有持有者；阻塞中的持有者；派單後基準與範圍重疊 |
| 再現鎖 | 一次可見性修補不上鎖；`changes_default` 後解除；有新證據且說明後可再選 `opt_in`；自己的修補不鎖住或解開自己，但計入下一個工作包 | 兩次未確認；確認只涵蓋較舊修補；已確認後再現；再現後只涵蓋舊修補的確認；`eligible = 0` 不解除；重複引用舊證據；上鎖的 C 級走 `DESIGN → READY`；上鎖的 C 級沒有規格；C 級在 `READY` 後才上鎖；`IMPLEMENT`、`VERIFY`、`POST_AUDIT`、`ACCEPTED_OFFLINE` 期間才上鎖而缺新證據、理由或 `root.lock` 意見 |
| 帳本 | 同一提交的兩個修補各有身份；多訊號各自計算；進入下一狀態時才加入的項目以轉移後紀錄判斷 | 缺 `review` 或內容不同；事件引用不存在、未引用該訊號的工作包；曝露序號為 0、補零或帶後綴；只涵蓋自身修補的確認解開別人的鎖；跨工作包重複回填；順序倒退；曝露引用不存在的修補；無關訊號的修補影響判斷 |
| 回退紀錄 | `safety_refusal` 與 `service_failure`，F1–F11 成立且**不要求授權** | 取消未確認；設定曾變更或 `unknown`；殘留不符；任一摘要不同；跳過最近一筆實作；重複消耗，包括 `pending`；模型、provider 或 options 不符；回退模型已拒絕過；授權綁定其他工作包、範圍或呼叫；以授權放行不可放行的項目；設計或審計角色回退；未註明前次結果 |
| 回退授權 | A 級，以及 `productMethodAssets: yes` 的 B 級：有 `covers: ["boundary"]` 授權，在中斷後取得、派單前消耗，`binds.callSeq` 等於 `fallbackOf`，其餘條件成立 | 同樣兩種情況而沒有授權，回 F6；`consumedAt` 為空或晚於派單；授權早於中斷結束；`binds.callSeq` 指向另一次中斷；只有 `covers: ["settings"]`；以 `boundary` 授權代替設計審計或 `boundary_change` |
| 回退模型曾拒絕 | 回退模型先前只有 `service_failure` | 先前對同一規格與範圍有 `safety_refusal`、`scope_violation` 或 `unknown` |
| 曝露配對 | 綁定且未消耗；第二次曝露另有一筆新授權；另有備用授權 | 缺用途或預算；已消耗；摘要不符；兩次曝露引用同一授權；`status` 時新授權尚未消耗；第一次的授權未消耗；由阻塞返回 `EXPOSED` 而沒有新項目；離開 `EXPOSED` 後授權未消耗或綁定其他內容；缺某一次的曝露事件；run 數超過 `maxRuns` |
| 落地內容 | 單一提交、分次提交、合併提交；別人的基準改動留在工作區或已原樣提交 | 較早的祖先；漏檔、多檔、只差可執行位元；基準檔案的第三種內容；含連結的提交；查不到基準提交；引用非最後一筆或未提交的驗收 |
| 未落地的退回 | 退回 `DESIGN`、`IMPLEMENT`、`VERIFY` 後重新走到驗收 | 設計審計失效時退回 `IMPLEMENT`；已落地仍退回 |
| `landed` 生效 | 驗收提交後才填；已帶 `landed` 的阻塞紀錄返回 | §4.2 表中每一種拒絕情形；預填 `landed` 時，驗收失敗、缺實作後審計、改動越界與規格修改仍各自被回報；清空或改寫已提交的 `landed` |
| 曝露期 | `landed` 後，工作區另有未提交改動、新提交與其他持有者，仍可進 `AWAITING_EXPOSURE` 與 `EXPOSED` | 缺 `landed`；`landed` 不是 `HEAD` 的祖先；`landed` 後改 `scope`；`productCommit` 不含 `landed.commit`；帳本缺本工作包的 `patch`，或其 `effect`、`commits` 不符；`landed` 後退回 `VERIFY` 或 `DESIGN` |
| 已提交內容 | 與 `HEAD` 比對後只有附加 | `HEAD` 上的帳本缺 `events`、`events` 不是陣列或不是物件，回 `committed_invalid` |
| 離線隔離（啟動 CLI） | 唯讀命令在淺層與完整倉庫可執行，執行前後倉庫內容與 index 不變 | 缺少 `tsx` 或 `zod`；非法編號；紀錄檔或目錄為連結；`--body` 指向目錄外，包括 `.devloop/../` 開頭而目標不存在；惡意 Git 設定、別名與過濾器不被觸發；`PATH` 中的假 `git` 記錄到的參數都在允許範本內 |
| 洩漏 | 合成紀錄通過；§12 與 `record.ts` 逐字一致 | §5.3 每條最低規則一例；失敗訊息不含命中內容；連到倉庫外的檔案、子目錄或上層目錄，以及不可讀的項目，只得 `not_a_file` |

結構、路徑、授權、編號、確認審計與再現鎖各列已有暫存原型並通過；需要讀取 Git 或帳本的 `gate` 各列尚無原型。

測試只讀取 `codex.sh`，不執行它。不鎖定輸出排版或位元組數，避免重演 [V27](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) 處理過的過度鎖定。

### 6.2 步驟 3–5 的測試

派單文字與聲明、C 級回退與重試序列、寫入與中斷恢復、`verify`、題名來源、掃描範圍與索引，見 [V31](2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) §7；檔案為 `devloop-write.test.ts`、`devloop-leak.test.ts` 與既有各檔。

### 6.3 指標

由 `status` 計算；分母為 0 時寫「無樣本」。

| 指標 | 計算 | 用途 |
| --- | --- | --- |
| 已曝露再現率 | 再現的曝露事件 ÷ 有效曝露事件 | 是否修到根源 |
| 未曝露存量 | `AWAITING_EXPOSURE` 數量與最長停留天數 | 產出是否遠快於驗證 |
| 未確認修補數 | 每個訊號 `lockOf().pendingPatches` 的長度 | 及早發現疊補丁 |
| 審計成立率 | `fixed` 的 blocker ÷ 全部 blocker | 審計是否有效 |
| 中斷與回退 | 依 `outcome` 分開計數 | 只描述供應商與派單狀況 |
| 返工次數 | 由 `VERIFY`、`POST_AUDIT`、`ACCEPTED_OFFLINE` 退回 `IMPLEMENT` 或 `DESIGN` 的次數；退回 `VERIFY` 只是重新驗收，不計 | 規格品質 |

安全拒絕次數不得當成要「降低」的目標：那會誘導改寫措辭，而不是如實描述任務。

## 7. 第一個工作包：長子會話監督

紀錄為 `WP-20261225-01`，訊號為 `SIG-child-supervision-gap`；內容、修補清單與建立步驟見 [V31](2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) §3。以下是不能推論的事：

- **沒有曝露事件不等於從未遇到觸發條件：** 只表示沒有取得可證明有效分母的結構化證據。
- **量測為 `unknown`：** 撰寫者曾以離線方式估算最近兩個 run 的最長無模型呼叫間隔，但沒有獨立複算，不抄入紀錄，也不能寫成因果。
- 已有的父會話喚醒路徑（`apps/launcher/src/control/child-flows.ts:201-253`）只服務**已被宿主停止**的背景子會話，依賴 `stop_reply` 交付、通知去重與停止原因。它不證明子會話仍在執行時，喚醒父會話有相同語義。
- 不替 V21–V28 逐一補建工作包。追溯填寫當時沒有的審計或驗收紀錄會製造假證據。
- 鎖定結果由 `lockOf()` 對實際帳本計算，不在規格或測試寫死次數。

## 8. 精確改動清單

### 8.1 步驟 1

| 檔案 | 位置與改動 |
| --- | --- |
| `docs/multi-model-arch-dev-workflow.md` | `:3,14-24` 角色與模型改為引用政策值，`:18-20` 的命令與審計條件同步；`:28-34` 改為 §2.6 的事實聲明；`:55-86` 改為 §2.1 的結果碼、F1–F11 與角色表，成為唯一定義；`:149,160` 引用新聲明；`:157` 改為 §2.2 的分級；`:163` 引用 §3；`:169-175` 改為 `npm run check`；`:179` 改為必做條件；`:183` 加入提交署名；`:194-198,202-203` 同步分級、聲明與命令；`:207` 改為「不得靠並發繞過 §3；依 §3 完成的回退不在此限」；`:213-219` 檢查清單同步 |
| `docs/multi-model-solving-workflow.md` | `:5,19` 引用；`:21-27` 分級改為連結，保留 A 級雙重放行；`:29-35` 只留實驗與復盤角色的規則，工程實作連到開發手冊 §3；`:59-63,67,83` 暫存草稿改用 `.devloop/`；`:66` 引用新聲明；`:70-75` 改為 `npm run check`；`:112` 署名改為連結。`:76-80` 由 V28 修改 |
| `AGENTS.md` | `:5` 命令；`:32` 補「開發手冊 §3 預先授權的實作回退不算自行換族」；`:34-57` 清空標記區塊 |
| `CLAUDE.md` | `:5,7` 分級與兩個子代理；`:9-32` 清空標記區塊 |
| `README.md` | `:211` 模型分工；`:219-226` 安裝與驗收命令 |
| `docs/development/typescript-guidelines.md` | `:24-25,53-54` 區分快速回饋與驗收命令 |
| `docs/superpowers/README.md` | `:3,14,29` 修正；新增本規格索引列 |
| V3 規格 | §2.5 的版本註記 |
| `scripts/codex.sh` | `:7,17` 型號；`:26` 探測不改 |
| `.claude/agents/implementer.md`、`.claude/agents/implementer-high.md` | 前者 `:3,7` 改為 C 級與驗收命令；後者新增 |
| `package.json`、`.github/workflows/ci.yml` | `check` 內容；CI 的 Python、安裝與驗收命令 |
| `scripts/devloop/policy.json`、`scripts/devloop/policy.ts` | 新增政策與讀取函式 |
| `tests/contract/workflow-policy.test.ts`、`root-instructions.test.ts` | 新增與擴充 |

**改手冊與規格時保留的內容：**

- 開發手冊「Step 0：根源審查（先決定該不該修這個機制，再決定怎麼修）」的標題一字不改；做題手冊、診斷手冊與規格索引都以錨點連到它。
- 做題手冊 §2.3 的標題與編號不改；開發手冊 `:86` 以錨點連到它。改寫的是標題下的內容。
- V3、V26.4、V27 不在 `docs-lint-baseline.json`，適用新檔標準。版本註記不得用帶日期的標題、內部用語或本機路徑。

### 8.2 步驟 2

| 檔案 | 改動 |
| --- | --- |
| `scripts/devloop/record.ts` | §12 的結構、`designOf()`、`effectOf()`、`lastAcceptance()`、`openBlockers()` 與 `lockOf()` |
| `scripts/devloop/digest.ts` | 摘要、驗收輸入集合、基準與改動集合、由提交重算驗收摘要、`workFiles()` |
| `scripts/devloop/git.ts` | §5.2 的參數範本與環境 |
| `scripts/devloop/gate.ts` | 不變量、各狀態條件、審計與驗收效力、逐筆派單檢查、帳本對應與曝露配對；純函式 |
| `scripts/devloop/main.ts`、`run.mjs` | 參數解析、輸出、依賴檢查 |
| `package.json`、`.gitignore` | `devloop` 腳本；`.devloop/` |
| `tests/contract/devloop.test.ts`、`helpers/devloop-fixtures/*.json` | §6.1 |
| `tests/contract/devloop-records.test.ts`、`repo-boundaries.test.ts` | 真實紀錄的結構檢查與最低洩漏檢查；沒有紀錄時仍以合成案例自檢 |
| `docs/multi-model-arch-dev-workflow.md` | §4 加入人工建立與更新契約的連結 |

- 步驟 3–5 的檔案清單見 [V31](2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md) §5。
- `scripts/` 不在 `tsconfig.json` 的 `include` 中；模組由測試匯入時會一併做型別檢查。`main.ts` 匯出參數解析函式，被匯入時不執行 CLI。不擴大 `include`，避免 `build` 把它輸出到 `dist/`。
- **不改動：** `apps/**`、`packages/**`、`product/**`、`config/**`、`package-lock.json`、lint 基線。

## 9. 實施順序

| 步驟 | 狀態 | 內容 | 完成條件 |
| ---: | --- | --- | --- |
| 1 | 已完成 | §2 規則統一、指令清理、政策與一致性測試、CI 命令 | 六組矛盾只剩一種說法；測試能抓到任一處失步 |
| 2 | 已完成 | 結構、摘要、`gate`、`status`、`digest`、人工契約、最低洩漏檢查 | §6.1 的正反案例全部通過 |
| 3 | 由 V31 實作 | `brief`、`record`、`verify` 與回退 gate | 開始前補反例並送審 |
| 4 | 由 V31 實作 | 第一個工作包回填 | 曝露狀態維持未曝露 |
| 5 | 由 V31 實作 | `leak-scan`、`index` | 開始前先處理既有命中 |

- V28 先於本規格提交；兩份規格互相連結，須在同一次文件提交加入。
- 步驟 1 單獨提交即生效，且不依賴步驟 2。先做它的理由：六組矛盾已證實，每次派單都受影響，成本最低。
- 原訂步驟 2 先試用兩到三個工作包，再決定是否做步驟 3–5；使用者後來裁決直接完成（§1.1）。步驟 3–5 的驗收結果與未驗證項見 V31 §9、§12。

## 10. 風險、驗收與未驗證邊界

| 風險 | 處置 |
| --- | --- |
| 流程工具本身變成負擔 | §1.4 的必要性複審；沒有建立工作包的小改動不被 CI 阻擋 |
| 人工編輯 JSON 出錯 | 摘要、時間與編號由工具寫入；結構拒絕未知欄位；`gate` 一次列出全部問題 |
| 紀錄自洽但不屬實 | 工具不能判斷。審計是否獨立、結果碼是否正確、測試是否對準原失敗，仍由主控負責、使用者抽查 |
| 驗收摘要涵蓋整個倉庫，容易失效 | 刻意如此；收尾順序見 §3.4，提交後以 `landed` 凍結 |
| 確認審計增加往返 | 只核對差異；若多數確認審計沒有發現問題，納入 §1.4 的必要性複審 |
| CI 首次改跑全套後失敗 | 如實記錄，不縮回舊命令來變綠 |
| 審計模型不可用，使用者改派其他模型 | 由 V33 §2 處理：使用者逐次授權名單中的替代者，不必修改政策檔；獨立性與 blocker 規則不變 |
| 兩個 C 級工作包先後上鎖同一訊號 | 後者會被要求送審，屬預期行為 |
| 回退模型品質不同 | A、B 級強制實作後審計，驗收命令不變 |

```bash
npm run check
npm run devloop -- status
git diff --check
```

- 本規格屬 B 級且碰到敏感路徑：實作前後都須獨立審計。依 Gemini 覆核修改後的版本尚未複審。
- 完成後只能宣稱規則一致與離線契約成立。它能否降低返工或再現率為**未驗證**。

## 11. 審計意見處置

### 11.1 初稿審計（Codex GPT 6.3 Astra）

「Gemini 覆核」欄是第二輪對同一項目的判定；殘留部分的處置見 §11.2。屬於 V28 的項目見 [V28](2026-12-25-design-v28-deterministic-eval-and-snapshot-fixes.md) §8。

| 項目 | 處置 | 章節 | Gemini 覆核 |
| --- | --- | --- | --- |
| **B1** 回退條件無法由紀錄證明 | 採納，並依裁決保留回退：F1–F11 逐項對應欄位；派單前寫 `pending` 維持一次性；單一表列明授權能放行什麼；新增 `scope_violation` | §2.1、§6.1、§12 | 部分殘留，見 BL-5、MJ-4 |
| **B2** 驗收可能綁到未測試內容 | 採納：排除式輸入集合；執行前後與目前三個摘要相同；規格、範圍、政策與實作呼叫關聯；實作後審計完整條件 | §3.4、§4.3 | 部分殘留，見 BL-2 |
| **B3** C 級捷徑略過檢查 | 採納：不變量在每個後續狀態重算；未分類即失敗；取消以理由降級；補敏感路徑分級 | §2.2、§4.2 | 部分殘留，見 BL-4、MJ-2 |
| **B4** 基準無法判斷歸屬 | 採納：逐檔路徑、類型與摘要；NUL 分隔；重疊或同檔再改即停下；排他涵蓋驗收與覆核 | §3.5 | 部分殘留，見 MJ-3 |
| **B5** 再現鎖資料不足且過度限制 | 採納：每訊號獨立帳本、穩定身份、排序、去重與解除語義；不強迫 `changes_default` | §3.6、§3.7、§12 | 已解 |
| **B6** 結構、狀態機與命令不閉合 | 採納：完整型別與六種案例，已用暫存原型確認可接受；補人工更新契約；曝露授權單次有效 | §3.2、§4.1、§5.1、§12 | 部分殘留，見 BL-3、BL-4、MJ-4 |
| **B7** 快照承諾 | 屬 V28；本規格的驗收摘要採用同樣原則 | V28 §2.3 | 已解 |
| **M1–M6** | 屬 V28 | V28 §8 | 已解 |
| **M7** 未證明整套工具必要 | 採納：拆成兩個根源問題，比較四個方案，列出被取代步驟與停用條件；承認步驟 2 的證據只來自一輪開發 | §1.3、§1.4 | 已解 |
| **M8** 固定聲明可能不實 | 採納：依九項事實組句，`unknown` 即停止；明訂 C 級免審的適用條件；列出全部手冊行號 | §2.2、§2.6、§8.1 | 已解 |
| **M9** 離線與寫入隔離 | 採納：不用 `npx`；Git 參數範本；改用物件比對而不執行 `diff`；CLI 整合測試。寫入鎖只定義，隨步驟 3 實作 | §5.2、§6.1 | 已解 |
| **M10** CI 安裝 | 採納：統一安裝命令、固定 Python、維持淺層 checkout 並回報缺少歷史 | §2.4 | 已解 |
| **M11** 洩漏掃描 | 採納設計，分兩階段：最低檢查本輪與紀錄同時加入；完整掃描屬步驟 5。初稿「前四個目錄 0 命中」只適用於較窄的範圍，已改寫 | §5.3 | 已解 |
| **M12** 索引日期與 V3 | 採納：定義標準格式，歷史只報告；V3 版本註記列入改動清單 | §2.5、§5.4、§8.1 | 已解 |
| **M13** 首個工作包的推論 | 採納：分開程式事實、未複算量測與不能推論的事；V25／V26 分開身份；次數不寫死 | §7 | 已解 |
| **N1、N2** | 屬 V28 | V28 §8 | N1 已解；N2 殘留屬 V28 |
| **N3** 入庫順序 | 採納：與 V28 同一次文件提交 | §9 | 已解 |
| **N4、N5** 提交拆分 | 已完成 | — | 已解 |
| **N6** 跨檔清單 | 採納：補齊行號，並補入 TypeScript 準則 | §8.1 | 已解 |

保留或替代的部分：

- 沒有採用「由工具執行驗收」作為本輪內容，因為範圍限於步驟 1、2；以三個摘要相同取代，並明寫它的限制。
- C 級 Sonnet 遇安全拒絕不自動回退。這是依現行授權對象所作的保守解讀，使用者可另行擴大。

### 11.2 修訂稿覆核（Gemini 4 Neon High）

全部採納，沒有不同意見。修訂稿經 Gemini 4 Neon High 聚焦複核確認原阻塞全部解決；實作後審計見 §11.3。

| 項目 | 處置 | 章節 |
| --- | --- | --- |
| **BL-1** README 字樣 | 屬 V28 | V28 §3、§5 |
| **BL-2** 改規格後可略過重審 | 採納：`design_audit_invalid` 列為 `READY` 至 `ACCEPTED_OFFLINE` 的共同不變量。另加一項：審計必須早於它所涵蓋的實作呼叫，否則可以先實作再補審 | §4.2、§4.3、§6.1 |
| **BL-3** 結構的四個漏洞 | 採納：路徑拒絕 `.` 與結尾斜線；授權依 `kind` 逐項檢查；`workspace.after` 依 `pending` 檢查；自審比對正規化。反例已在原型中被拒 | §3.2、§6.1、§12 |
| **BL-4** `not_applicable` 卡住；上鎖 C 級矛盾 | 採納：只有 `signals` 模式要求預期；上鎖的 C 級須有規格並走 `AUDIT`。另訂明計算鎖定時忽略自己的修補 | §3.7、§4.1、§4.3、§12 |
| **BL-5** 回退授權的消耗語義；A 級 | 採納：要求 `consumedAt` 不為空並綁定中斷呼叫，防重用靠 F8；角色表分開 A 級與 `productMethodAssets: yes` 的 B 級 | §2.1、§6.1 |
| **MJ-1** 提交後受其他工作影響 | 採納：分成開發期與曝露期；進入曝露期須有 `landed`。另加檢查：曝露的產品提交須包含 `landed.commit` | §4.2、§4.3、§12 |
| **MJ-2** 紅線測試與敏感路徑 | 採納：三個測試檔、`launch.ts`、`launch/`、`opencode-plugin/` 與 `releaseProfile.ts` 都列為敏感；後者以整個 `composition/` 目錄涵蓋，因為同目錄的 `localEnv.ts` 載入 `.env`。依同一判準加入 `opencode-bridge/`。`test_removal_needs_b` 涵蓋 `tests/` 全部既有追蹤檔 | §2.2 |
| **MJ-3** 可執行位元與失敗條件 | 採納：成對比較；明列未追蹤檔來源；失敗條件與驗收摘要相同 | §3.5 |
| **MJ-4** 確認審計、編號、F9、帳本時機 | 採納：`openBlockers()` 對同階段全部審計累計，所以全新的空審計也不能清除原 blocker；引用與時間由結構檢查；F9 列出三種結果；帳本事件逐一訂明時機 | §2.1、§3.2、§4.3、§5.1、§12 |
| **MJ-5、MJ-6、MJ-7** | 屬 V28 | V28 §2、§8 |
| **NT-1** 行號 | 採納：補完整路徑與 `130-144` | §7 |
| **NT-2、NT-3** 註記與錨點 | 採納為實作注意事項 | §8.1 |
| **NT-4** 靜態核對通過 | 結構與政策已改動，因此重新核對一致性與路徑涵蓋 | §2.2、§12 |

### 11.3 實作後審計（Gemini 4 Neon High）

實作後審計發現 3 項 Blocker 與 3 項 Major，全部修復並補反例後複核可接受；另修 2 項非阻塞加固。

| 項目 | 處置 | 章節 |
| --- | --- | --- |
| 實作後 BL-1：預填 `landed` 可跳過開發期檢查 | 採納：只有本次驗收已提交且 `landed` 生效才進曝露期；新增 `landed_before_accepted`；補 `VERIFY` 預填、未提交即填、退回重驗、阻塞中填與阻塞返回反例 | §4.2、§4.3、§6.1、§12 |
| 實作後 BL-2：`real_run` 授權可重複使用 | 採納：依 `exposedCount` 與綁定目前摘要的授權未消耗／已消耗數量判斷；離開 `EXPOSED` 後仍檢查；阻塞返回視為新曝露 | §4.3、§6.1 |
| 實作後 BL-3：`readInside` 路徑穿越預讀 | 採納：在讀檔前正規化並拒絕 `..`、反斜線、NUL 與結尾斜線，回 `path_outside` | §5.2、§6.1 |
| 實作後 MJ-1：上鎖未覆蓋開發期後段 | 採納：`AUDIT` 至 `ACCEPTED_OFFLINE` 一律重查上鎖與 `root.lock` 意見 | §3.7、§4.2、§6.1 |
| 實作後 MJ-2：規格為空時授權匹配 | 採納：A 級授權要求目前 `specDigest` 非空且相符 | §4.2、§6.1 |
| 實作後 MJ-3：已提交帳本損壞靜默回空 | 採納：`HEAD` 帳本結構錯誤回 `committed_invalid`，與紀錄一致 | §5.1、§5.2、§6.1 |
| 複核加固：已提交 `landed` 可被清除或改寫；未驗收狀態可帶 `landed` | 採納：`landed` 提交後凍結（`record_changed: landed`）；無有效驗收紀錄時 `landed_state`；補 `EXPOSED → BLOCKED_USER → EXPOSED` 新授權測試 | §4.2、§6.1、§12 |
| 複核結論 | Gemini 4 Neon 聚焦複核確認 3 項 Blocker、3 項 Major 全解且無新阻塞，可接受 | — |

## 12. 結構定義

以下是 `scripts/devloop/record.ts` 的正式定義，兩者逐字一致，修改時須同步。狀態必填、轉移、引用、未解決的 blocker 與鎖定邏輯以此為準；需要讀取檔案或 Git 的檢查在 `gate.ts`，包括 `landed` 是否生效與內容是否相符（§4.2），以及曝露授權的消耗與綁定（§4.3）；這裡的 `landed_before_accepted` 只比對時間。

```ts
// 工作包紀錄與訊號帳本的結構（V29 §12）。只看得到單一檔案：需要 Git、帳本或目前工作區的檢查在 gate.ts。
// 錯誤訊息都是固定碼，不含欄位內容，因為紀錄可能誤填不該外流的文字。
import { z } from 'zod';
import { posix } from 'node:path';

// 匯出的子結構供 record-input.ts 重用：輸入檔與紀錄對同一欄位只有一種寫法。
export const text = z.string().trim().min(1).max(2000);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const commit = z.string().regex(/^[0-9a-f]{40}$/);
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);  // Git 物件編號
const at = z.string().datetime({ precision: 0 });       // UTC 到秒，例如 2026-12-25T00:00:00Z；固定長度，所以可直接比較字串
export const count = z.number().int().nonnegative();
export const wpId = z.string().regex(/^WP-\d{8}-\d{2}$/);
export const sigId = z.string().regex(/^SIG-[a-z0-9]+(?:-[a-z0-9]+)*$/);
const key = z.string().regex(/^[A-Za-z0-9.-]+\/[a-z0-9-]+$/);  // <設計編號或工作包編號>/<短名>
// normalize('.') 與 normalize('apps/') 都等於自身，所以 '.' 與結尾斜線要另外拒絕；'./**'、'apps//**' 去掉 '/**' 後也由此擋下。
const isPath = (p: string) => p !== '' && p !== '.' && !p.startsWith('/') && !p.endsWith('/') && !/[\\*?\0]/.test(p)
  && posix.normalize(p) === p && p.split('/')[0] !== '..';
export const file = z.string().refine(isPath);
const pattern = z.string().refine(p => isPath(p.endsWith('/**') ? p.slice(0, -3) : p));  // 只收精確檔案或 dir/**
const evidence = z.object({ text, refs: z.array(text) }).strict();
// 沒有新證據只有 null 一種寫法；空的 refs 會看起來像有證據。
const newEvidence = z.object({ text, refs: z.array(text).min(1) }).strict().nullable();
const effect = z.enum(['changes_default', 'opt_in', 'adds_visibility', 'none']);
const rootClass = z.enum(['implementation_error', 'premise_expired', 'design_direction', 'external_gap', 'insufficient_evidence']);
const fact = z.enum(['no', 'yes', 'unknown']);
const factName = z.enum(['boundaryChange', 'productMethodAssets', 'network', 'targetContact', 'challengeMaterials', 'realModelCalls', 'containers', 'credentials', 'realRun']);
export type FactName = z.infer<typeof factName>;
const unique = (xs: readonly unknown[]) => new Set(xs).size === xs.length;
const norm = (name: string) => name.trim().toLowerCase();

export const State = z.enum(['SIGNAL', 'TRIAGE', 'ROOT_REVIEW', 'DESIGN', 'AUDIT', 'READY', 'IMPLEMENT', 'VERIFY', 'POST_AUDIT', 'ACCEPTED_OFFLINE',
  'AWAITING_EXPOSURE', 'EXPOSED', 'CONFIRMED', 'RECURRED', 'OBSERVE_ONLY', 'EXTERNAL_GAP', 'CLOSED_NO_CHANGE', 'BLOCKED_USER']);
export type State = z.infer<typeof State>;

export const EDGES: Readonly<Record<State, readonly State[]>> = {
  SIGNAL: ['TRIAGE'], TRIAGE: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE'],
  ROOT_REVIEW: ['DESIGN', 'OBSERVE_ONLY', 'EXTERNAL_GAP', 'CLOSED_NO_CHANGE'],
  DESIGN: ['AUDIT', 'READY', 'ROOT_REVIEW'], AUDIT: ['READY', 'DESIGN'], READY: ['IMPLEMENT', 'DESIGN'],
  IMPLEMENT: ['VERIFY', 'DESIGN'], VERIFY: ['POST_AUDIT', 'ACCEPTED_OFFLINE', 'IMPLEMENT', 'DESIGN'],
  POST_AUDIT: ['ACCEPTED_OFFLINE', 'IMPLEMENT', 'DESIGN'], ACCEPTED_OFFLINE: ['AWAITING_EXPOSURE', 'VERIFY', 'IMPLEMENT', 'DESIGN'],
  AWAITING_EXPOSURE: ['EXPOSED'], EXPOSED: ['CONFIRMED', 'RECURRED', 'AWAITING_EXPOSURE'],
  OBSERVE_ONLY: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE'], EXTERNAL_GAP: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE'],
  CONFIRMED: [], RECURRED: [], CLOSED_NO_CHANGE: [], BLOCKED_USER: ['DESIGN', 'CLOSED_NO_CHANGE']   // 另可回到 blocked.from
};

/** 最近一次通過驗收的位置；由阻塞返回只是回到原處，不是新的驗收。沒有時為 -1。 */
export const lastAcceptance = (history: ReadonlyArray<{ from: State | null; to: State }>): number =>
  history.findLastIndex(h => h.to === 'ACCEPTED_OFFLINE' && h.from !== 'BLOCKED_USER');

const root = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('brief'), class: z.literal('implementation_error'), premise: evidence, mismatch: evidence, effect }).strict(),
  z.object({
    mode: z.literal('full'), class: rootClass,
    answers: z.object({ phenomenon: evidence, origin: evidence, rationale: evidence, premise: evidence, patchHistory: evidence, alternatives: evidence }).strict(),
    options: z.array(z.object({ id: text, kind: z.enum(['keep', 'replace', 'remove', 'other']), effect, reason: text }).strict()).min(3),
    chosen: text.nullable(), newEvidence, lockRationale: text.nullable()
  }).strict()
]);
/** 這次修補改變了什麼：簡查直接填寫，完整審查取自選定方案。尚未選定時為 undefined。 */
export const effectOf = (r: z.infer<typeof root> | null) => r === null ? undefined : r.mode === 'brief' ? r.effect : r.options.find(option => option.id === r.chosen)?.effect;

const base = z.object({
  commit, capturedAt: at,
  // listed 是只計路徑、不讀內容的檔案，所以沒有物件編號。
  entries: z.array(z.object({ path: file, tracked: z.boolean(), kind: z.enum(['file', 'listed', 'deleted']), executable: z.boolean(), oid: oid.nullable() }).strict()
    .refine(e => (e.kind === 'file') === (e.oid !== null)))
}).strict();

const scope = z.object({
  write: z.array(pattern).min(1), read: z.array(pattern), forbidden: z.array(pattern),
  taskKind: z.enum(['architecture', 'tooling', 'process_docs', 'readonly_analysis', 'data_processing', 'deploy_script']),
  facts: z.object({ boundaryChange: fact, productMethodAssets: fact, network: fact, targetContact: fact, challengeMaterials: fact,
    realModelCalls: fact, containers: fact, credentials: fact, realRun: fact }).strict(),
  // 值為 yes 的事實各有一筆實際涉及的內容。缺少或多出由 gate 檢查，讓草稿仍可計算摘要。
  factDetails: z.array(z.object({ fact: factName, detail: text }).strict()),
  boundaryRationale: text.nullable()
}).strict();

const level = z.enum(['A', 'B', 'C']);
const phase = z.enum(['design', 'post_implementation']);
export const actor = z.object({ provider: text, model: text, options: z.record(z.string(), z.string()) }).strict();
export const authorizationKind = z.enum(['boundary_change', 'fallback', 'real_run', 'audit_substitute']);
export const substituteReason = z.enum(['quota', 'unavailable', 'safety_refusal']);
/** 政策分流的理由。安全拒絕要停下回報使用者，所以不在其中；作者衝突只能由紀錄證實。 */
export const routeReason = z.enum(['quota', 'unavailable', 'author_conflict']);
/** 由誰代替首選審計。`after` 是較高順位審計者中斷的呼叫；沒有派出過則為 null。 */
const substitute = z.object({ phase, actor, reason: z.enum([...substituteReason.options, 'author_conflict']), after: count.positive().nullable() }).strict();
export const covers = z.array(z.enum(['boundary', 'settings']));
export const runGrant = z.object({ purpose: text, object: text, environment: text, provider: text, model: text, tokenBudget: count.positive(), maxRuns: count.positive() }).strict();
const authorization = z.object({
  id: count.positive(), kind: authorizationKind, at, grantedBy: z.enum(['user', 'policy']), evidence: text,
  binds: z.object({ workPackage: wpId, specDigest: digest.nullable(), scopeDigest: digest, callSeq: count.positive().nullable() }).strict(),
  covers, run: runGrant.nullable(), substitute: substitute.nullable(),
  consumedAt: at.nullable()
}).strict().superRefine((a, ctx) => {
  if ((a.kind === 'real_run') !== (a.run !== null)) ctx.addIssue({ code: 'custom', message: 'authorization_run' });
  // 分 kind 逐項檢查：把兩個條件合成一個布林值比較，會放行只錯一半的授權。
  const ok = a.kind === 'fallback' ? a.covers.length > 0 && unique(a.covers) && a.binds.callSeq !== null : a.covers.length === 0 && a.binds.callSeq === null;
  if (!ok) ctx.addIssue({ code: 'custom', message: 'authorization_fallback' });
  if (a.consumedAt !== null && a.consumedAt < a.at) ctx.addIssue({ code: 'custom', message: 'authorization_time' });
  const s = a.substitute;
  if ((a.kind === 'audit_substitute') !== (s !== null) || (s && (a.binds.specDigest === null || (s.reason === 'safety_refusal' && s.after === null)))) ctx.addIssue({ code: 'custom', message: 'authorization_substitute' });
  // 政策分流只涵蓋替代審計與自己的理由；使用者授權沿用原本的理由。
  if (a.grantedBy === 'policy' ? !s || !routeReason.safeParse(s.reason).success : s?.reason === 'author_conflict') ctx.addIssue({ code: 'custom', message: 'authorization_source' });
});
export type Authorization = z.infer<typeof authorization>;

export const usage = z.discriminatedUnion('availability', [
  z.object({ availability: z.literal('unavailable') }).strict(),
  z.object({ availability: z.literal('reported'), input: count, output: count, reasoning: count }).strict()
]);
export const role = z.enum(['design', 'audit', 'implement', 'review']);
export type Role = z.infer<typeof role>;
export const termination = z.enum(['ended', 'cancel_confirmed', 'cancel_unconfirmed']);
export const settings = z.object({ switchPrompt: z.enum(['none', 'not_accepted', 'accepted', 'unknown']), globalConfigChanged: fact }).strict();
export const residue = z.enum(['clean', 'reverted', 'kept', 'unknown']);
export const outcome = z.enum(['pending', 'completed', 'service_failure', 'safety_refusal', 'scope_violation', 'cancelled', 'incomplete', 'unknown']);
/** 派單當時的判斷依據，之後不改寫。紀錄只存目前的範圍、審計與授權；事後才重算，會把後來的內容當成派單時看到的。 */
const dispatch = z.object({
  historyLength: count.positive(),        // 派單時 history 的筆數。時間只到秒，不能用來分辨同一秒內的先後
  specPath: file.nullable(),
  promptDigest: digest,                   // 工具產生的整段派單文字
  level,                                  // 派單當時的級別
  scopeSensitive: z.boolean(),            // 只由當時的政策與範圍計算，不含工作區改動
  boundaryClear: z.boolean(),             // 九項事實全為 no，且敏感路徑已有理由
  auditRequired: z.boolean(),             // A、B 級實作，或派單時上鎖的 C 級實作
  audit: count.positive().nullable(),     // 實作派單當時最後一筆設計審計
  confirms: count.positive().nullable(),  // 審計派單所確認的原審計
  auditAuthorization: count.positive().nullable(),  // 放行替代審計者的授權；使用首選審計，或不是審計呼叫時為 null
  boundaryAuthorization: count.positive().nullable(),
  fallbackAuthorizations: z.array(count.positive()).max(2)
}).strict();
const call = z.object({
  seq: count.positive(), role, startedAt: at, endedAt: at.nullable(), actor,
  specDigest: digest.nullable(), scopeDigest: digest, policyDigest: digest, designDigest: digest, bodyDigest: digest, dispatch,
  fallbackOf: count.positive().nullable(), priorOutcomeDisclosed: z.boolean(),
  outcome, outcomeEvidence: text.nullable(), termination: termination.nullable(), settings,
  workspace: z.object({ before: digest, after: digest.nullable(), residue: residue.nullable() }).strict(),
  usage
}).strict().superRefine((c, ctx) => {
  const pending = c.outcome === 'pending';
  if ([c.endedAt, c.termination, c.workspace.after, c.workspace.residue].some(v => (v === null) !== pending)) ctx.addIssue({ code: 'custom', message: 'call_pending' });
  if (!['pending', 'completed'].includes(c.outcome) && c.outcomeEvidence === null) ctx.addIssue({ code: 'custom', message: 'call_evidence' });
  if (c.fallbackOf !== null && (c.role !== 'implement' || c.fallbackOf >= c.seq || !c.priorOutcomeDisclosed)) ctx.addIssue({ code: 'custom', message: 'call_fallback' });
  if (c.endedAt !== null && c.endedAt < c.startedAt) ctx.addIssue({ code: 'custom', message: 'call_time' });
});

export const findings = z.array(z.object({ id: text, severity: z.enum(['blocker', 'major', 'note']), ref: text, claim: text,
  disposition: z.enum(['open', 'fixed', 'rejected', 'deferred']), reason: text.nullable() }).strict());
export const notChecked = z.array(text).min(1);
const audit = z.object({
  id: count.positive(), callSeq: count.positive(), phase, confirms: count.positive().nullable(),
  specDigest: digest, scopeDigest: digest, policyDigest: digest, designDigest: digest, acceptanceDigest: digest.nullable(),
  authors: z.array(text).min(1), reviewer: text, findings, notChecked
}).strict().superRefine((a, ctx) => {
  if (a.authors.some(name => norm(name) === norm(a.reviewer))) ctx.addIssue({ code: 'custom', message: 'audit_self' });
  if ((a.phase === 'post_implementation') !== (a.acceptanceDigest !== null)) ctx.addIssue({ code: 'custom', message: 'audit_phase' });
  if (a.findings.some(f => ['rejected', 'deferred'].includes(f.disposition) && f.reason === null)) ctx.addIssue({ code: 'custom', message: 'audit_reason' });
  // 否則同一份審計可以先列 open，再以同編號 fixed 清除自己的 blocker。
  if (!unique(a.findings.map(f => f.id))) ctx.addIssue({ code: 'custom', message: 'audit_finding_duplicate' });
});
export type Audit = z.infer<typeof audit>;
/**
 * 同一階段到目前為止仍未解決的意見，以及最先提出它的審計者。後一筆審計漏列、或只調低嚴重度，都不算解決。
 * 任何審計者都能在核對後標 `fixed`；`rejected` 只有提出者本人有效，重列同一編號也不會取得這個權利，否則換一個審計者就能否決不利的意見。
 */
export function openFindings(audits: readonly Audit[], phase: Audit['phase'], counted: (f: Audit['findings'][number]) => boolean = f => f.severity === 'blocker'): Map<string, string> {
  const open = new Map<string, string>();
  for (const a of audits.filter(x => x.phase === phase)) for (const f of a.findings) {
    const by = norm(a.reviewer);
    if (f.disposition === 'fixed' || (f.disposition === 'rejected' && open.get(f.id) === by)) open.delete(f.id);
    else if (f.disposition !== 'rejected' && counted(f) && !open.has(f.id)) open.set(f.id, by);
  }
  return open;
}
export const openBlockers = (audits: readonly Audit[], phase: Audit['phase']): string[] => [...openFindings(audits, phase).keys()];

type AuditCall = Pick<z.infer<typeof call>, 'seq' | 'role' | 'startedAt' | 'actor' | 'specDigest' | 'scopeDigest'> & { dispatch: Pick<z.infer<typeof dispatch>, 'auditAuthorization' | 'confirms'> };
interface AuditTrail { id: string; authorizations: readonly Authorization[]; audits: readonly Audit[]; calls: ReadonlyArray<z.infer<typeof call>> }
export const PHASE_OF = { audit: 'design', review: 'post_implementation' } as const;
export const isAudit = (role: Role): role is keyof typeof PHASE_OF => role === 'audit' || role === 'review';
/**
 * 審計呼叫引用的授權是否成立。只看紀錄，派單前與落盤後共用；名單與適用範圍要讀政策，由 gate.ts 核對。
 * 「授權先於派單」不在這裡重查：`consumedAt` 不早於授權時間，又必須等於第一次派單的時間。
 * 確認審計可以對應改過的規格，但必須與原審計用同一筆授權，否則舊授權能借別人的審計略過規格摘要。首選審計兩端都是 null，走同一條規則。
 */
export function auditAuthorized(r: AuditTrail, c: AuditCall): boolean {
  const { auditAuthorization: id, confirms } = c.dispatch, a = id === null ? null : r.authorizations[id - 1], origin = confirms === null ? null : r.audits[confirms - 1];
  if (origin && r.calls[origin.callSeq - 1]?.dispatch.auditAuthorization !== id) return false;
  if (a === null) return true;
  return a?.kind === 'audit_substitute' && a.substitute !== null && isAudit(c.role) && a.substitute.phase === PHASE_OF[c.role] && sameActor(a.substitute.actor, c.actor)
    && a.binds.workPackage === r.id && a.binds.scopeDigest === c.scopeDigest && (origin ? true : a.binds.specDigest === c.specDigest);
}
const sameActor = (a: AuditCall['actor'], b: AuditCall['actor']) => a.provider === b.provider && a.model === b.model
  && JSON.stringify(Object.entries(a.options).sort()) === JSON.stringify(Object.entries(b.options).sort());
/** 替代授權的使用次數以（授權、確認對象）分組：每組一筆，只有第一筆是服務故障時才能以相同內容重試一次。 */
export function auditReused(calls: AuditTrail['calls'], c: AuditCall): boolean {
  const { auditAuthorization, confirms } = c.dispatch;
  if (auditAuthorization === null) return false;
  const [first, ...more] = calls.filter(x => x.seq < c.seq && x.dispatch.auditAuthorization === auditAuthorization && x.dispatch.confirms === confirms);
  if (!first) return false;
  return more.length > 0 || first.outcome !== 'service_failure' || first.endedAt === null || first.endedAt > c.startedAt || first.specDigest !== c.specDigest || first.scopeDigest !== c.scopeDigest
    || calls.some(x => x.seq > first.seq && x.seq < c.seq && x.role === c.role && x.outcome !== 'service_failure');
}

export const flakes = z.array(z.object({ test: text, failures: count.positive(), reruns: count.positive(), workPackage: wpId.nullable() }).strict());
const verification = z.object({
  id: count.positive(), implementSeq: count.positive(), command: text, exitCode: z.number().int(), startedAt: at, endedAt: at,
  digestBefore: digest, digestAfter: digest, specDigest: digest.nullable(), scopeDigest: digest, policyDigest: digest,
  // 只由 verify 產生；取不到數量時為 null，不以 0 代替。
  capture: z.literal('runner'), environment: z.object({ node: text, npm: text, python: text }).strict(), files: count.nullable(), tests: count.nullable(), flakes
}).strict().refine(v => v.endedAt >= v.startedAt, 'verification_time');

const signals = z.array(z.object({ id: sigId, patchKeys: z.array(key) }).strict()).min(1);
const expectations = z.array(z.object({ signal: sigId, denominator: text, expectedChange: text, noRegression: text, falsifier: text }).strict());
const exposure = z.discriminatedUnion('mode', [z.object({ mode: z.literal('signals') }).strict(), z.object({ mode: z.literal('not_applicable'), reason: text }).strict()]);

export const observation = z.object({ question: text, metric: text, reopenWhen: text }).strict();
export const blocked = z.object({ from: State, code: text, needs: text }).strict();
// 第 n 筆對應 history 中第 n 次進入 EXPOSED，各自引用一筆授權。
export const exposureEntry = z.object({ id: count.positive(), authorization: count.positive() }).strict();

export const WorkRecord = z.object({
  schema: z.literal(1), id: wpId, title: text, state: State, level, signals,
  root: root.nullable(), observation: observation.nullable(),
  base: base.nullable(), scope: scope.nullable(), spec: z.object({ path: file, digest }).strict().nullable(),
  expectations, exposure: exposure.nullable(),
  authorizations: z.array(authorization), calls: z.array(call), audits: z.array(audit), verifications: z.array(verification),
  blocked: blocked.nullable(),
  landed: z.object({ commit, at, verification: count.positive() }).strict().nullable(),
  exposures: z.array(exposureEntry),
  history: z.array(z.object({ at, from: State.nullable(), to: State, reason: text }).strict()).min(1)
}).strict().superRefine((r, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  r.history.forEach((h, i) => {
    const prev = i === 0 ? null : r.history[i - 1]!;
    if (h.from !== (prev?.to ?? null) || (prev && h.at < prev.at)) return fail('history_gap');
    if (prev === null) { if (h.to !== 'SIGNAL') fail('history_start'); return; }
    const back = prev.to === 'BLOCKED_USER' && h.to === prev.from;
    const block = h.to === 'BLOCKED_USER' && prev.to !== 'BLOCKED_USER' && EDGES[prev.to].length > 0;
    if (!back && !block && !EDGES[prev.to].includes(h.to)) fail('history_edge');
  });
  const last = r.history.at(-1)!;
  if (r.state !== last.to) fail('state_history');
  if ((r.state === 'BLOCKED_USER') !== (r.blocked !== null) || (r.blocked && r.blocked.from !== last.from)) fail('blocked');
  const now = r.blocked?.from ?? r.state, order = State.options.indexOf(now), upTo = (s: State) => order >= State.options.indexOf(s) && order <= State.options.indexOf('RECURRED');
  if (upTo('DESIGN') && !r.root) fail('need_root');
  if (['OBSERVE_ONLY', 'EXTERNAL_GAP'].includes(now) && r.root?.mode !== 'full') fail('need_full_root');
  if ((now === 'OBSERVE_ONLY') !== (r.observation !== null)) fail('observation');
  if (upTo('AUDIT') && (!r.scope || !r.base || !r.exposure || ((r.level !== 'C' || now === 'AUDIT') && !r.spec))) fail('need_scope');
  if (upTo('AUDIT') && r.exposure?.mode === 'signals' && r.signals.some(s => !r.expectations.some(e => e.signal === s.id))) fail('need_expectation');
  if (upTo('READY') && r.level !== 'C' && !r.audits.some(a => a.phase === 'design')) fail('need_design_audit');
  if (upTo('VERIFY') && !r.calls.some(c => c.role === 'implement' && c.outcome === 'completed')) fail('need_implement');
  if (upTo('POST_AUDIT') && r.verifications.length === 0) fail('need_verification');
  // DESIGN→READY 只給 C 級。只看最近一次離開 DESIGN，因為升級後會重新經過 DESIGN。上鎖的 C 級由 gate 拒絕，這裡看不到帳本。
  const design = r.history.map(h => h.to).lastIndexOf('DESIGN');
  if (design >= 0 && r.history[design + 1]?.to === 'READY' && r.level !== 'C') fail('audit_skipped');
  // 只看目前狀態不夠：OBSERVE_ONLY、CLOSED_NO_CHANGE 排在後面，卻可能從未驗收。從未驗收時由 SIGNAL 起算，因此必定不成立。
  const accepted = lastAcceptance(r.history), early = State.options.indexOf('ACCEPTED_OFFLINE');
  if (r.landed && r.history.slice(Math.max(accepted, 0)).some(h => State.options.indexOf(h.to) < early)) fail('landed_state');
  // 填寫時間早於這次驗收的 landed，指的是更早的內容。是否已先提交驗收，要讀 HEAD，由 gate 檢查。
  if (r.landed && accepted >= 0 && r.landed.at < r.history[accepted]!.at) fail('landed_before_accepted');
  if (upTo('AWAITING_EXPOSURE') && (!r.landed || r.exposure?.mode !== 'signals')) fail('need_landed');
  if (r.landed && !r.verifications[r.landed.verification - 1]) fail('ref_verification');
  // 沒有改變行為，就沒有可曝露的修補。
  if (r.exposure?.mode === 'signals' && effectOf(r.root) === 'none') fail('exposure_effect');
  const entered = r.history.filter(h => h.to === 'EXPOSED');
  if (r.exposures.length !== entered.length) fail('exposure_entry');
  if (!unique(r.exposures.map(e => e.authorization)) || r.exposures.some((e, i) => {
    const used = r.authorizations[e.authorization - 1], entry = entered[i];
    return used?.kind !== 'real_run' || (used.consumedAt !== null && entry !== undefined && used.consumedAt > entry.at);
  })) fail('exposure_authorization');
  if (r.root?.mode === 'full') {
    const { options, chosen, class: cls } = r.root;
    if (!unique(options.map(o => o.id)) || !(['keep', 'replace', 'remove'] as const).every(k => options.some(o => o.kind === k))) fail('root_options');
    if (chosen !== null && !options.some(o => o.id === chosen)) fail('root_chosen');
    if (chosen !== null && (cls === 'external_gap' || cls === 'insufficient_evidence')) fail('root_no_design');
    if (upTo('DESIGN') && chosen === null) fail('root_chosen');
  }
  if (!unique(r.signals.map(s => s.id)) || !unique(r.expectations.map(e => e.signal))) fail('duplicate');
  r.calls.forEach((c, i) => { if (c.seq !== i + 1) fail('call_seq'); });
  if (r.calls.some((c, i) => i > 0 && c.startedAt < r.calls[i - 1]!.startedAt)) fail('call_order');
  // 同一工作包同時只能有一個寫入者；前一筆未確認停止時，後一筆的 workspace.before 與殘留都無法歸屬。
  const writers = r.calls.filter(c => c.role === 'implement');
  if (writers.some((c, i) => writers.slice(0, i).some(p => p.endedAt === null || p.endedAt > c.startedAt || p.termination === 'cancel_unconfirmed'))) fail('call_overlap');
  if (r.audits.some((a, i) => i > 0 && a.callSeq <= r.audits[i - 1]!.callSeq)) fail('audit_call_order');
  if ([r.audits, r.verifications, r.authorizations, r.exposures].some(list => list.some((x, i) => x.id !== i + 1))) fail('id_order');
  const roleOf = (seq: number) => r.calls[seq - 1]?.role;
  if (r.calls.some(c => c.fallbackOf !== null && roleOf(c.fallbackOf) !== 'implement')) fail('ref_call');
  if (r.audits.some(a => roleOf(a.callSeq) !== (a.phase === 'design' ? 'audit' : 'review'))) fail('ref_call');
  if (r.verifications.some(v => roleOf(v.implementSeq) !== 'implement')) fail('ref_call');
  if (r.authorizations.some(a => a.binds.callSeq !== null && roleOf(a.binds.callSeq) !== 'implement')) fail('ref_call');
  for (const { at: when, substitute: s } of r.authorizations) {
    if (!s || s.after === null) continue;
    const broke = r.calls[s.after - 1], wanted = s.reason === 'safety_refusal' ? ['safety_refusal'] : ['service_failure', 'unknown', 'cancelled'];
    if (!broke || !isAudit(broke.role) || PHASE_OF[broke.role] !== s.phase) fail('ref_call');
    else if (broke.endedAt === null || broke.endedAt > when || !wanted.includes(broke.outcome) || norm(broke.actor.model) === norm(s.actor.model)) fail('authorization_substitute');
  }
  // 只核對這筆呼叫自身的一致性。與目前的規格、範圍或政策是否相同，由 gate 依「歷史」與「目前證據」分別判斷。
  if (r.calls.some((c, i) => {
    const d = c.dispatch, earlier = (id: number | null, phase: Audit['phase']) => { const a = id === null ? undefined : r.audits[id - 1]; return id === null || (a?.phase === phase && a.callSeq < c.seq); };
    const boundary = d.boundaryAuthorization === null ? null : r.authorizations[d.boundaryAuthorization - 1], next = r.history[d.historyLength];
    return (d.specPath === null) !== (c.specDigest === null)
      || d.historyLength > r.history.length || (i > 0 && d.historyLength < r.calls[i - 1]!.dispatch.historyLength)
      || r.history[d.historyLength - 1]!.at > c.startedAt || (next !== undefined && next.at < c.startedAt)
      || (c.role !== 'implement' && (d.audit !== null || d.auditRequired)) || !earlier(d.audit, 'design')
      || !auditAuthorized(r, c)
      || (!isAudit(c.role) && d.confirms !== null) || !earlier(d.confirms, c.role === 'audit' ? 'design' : 'post_implementation')
      || (boundary !== null && (c.role === 'design' || boundary?.kind !== 'boundary_change' || c.specDigest === null || boundary.binds.specDigest !== c.specDigest || boundary.binds.scopeDigest !== c.scopeDigest || boundary.at > c.startedAt))
      || (c.fallbackOf === null && d.fallbackAuthorizations.length > 0) || !unique(d.fallbackAuthorizations) || d.fallbackAuthorizations.some(id => r.authorizations[id - 1]?.kind !== 'fallback');
  })) fail('ref_dispatch');
  // 授權在第一次派單時消耗，之後不改寫；重試與確認審計沿用同一筆。
  if (r.authorizations.some(a => { const first = r.calls.find(c => c.dispatch.auditAuthorization === a.id); return first !== undefined && a.consumedAt !== first.startedAt; })) fail('ref_dispatch');
  // 政策分流的紀錄只隨派單建立：建立時間就是第一次派單的時間，沒有呼叫引用的就是孤立紀錄。
  if (r.authorizations.some(a => a.grantedBy === 'policy' && r.calls.find(c => c.dispatch.auditAuthorization === a.id)?.startedAt !== a.at)) fail('ref_dispatch');
  if (r.calls.some(c => auditReused(r.calls, c))) fail('authorization_reused');
  // 一筆授權只放行一次回退。
  if (!unique(r.calls.flatMap(c => [...new Set(c.dispatch.fallbackAuthorizations)]))) fail('authorization_reused');
  r.audits.forEach((a, i) => {
    // 確認對象在派單時就決定；收錄時才改，等於替審計者宣稱看過另一筆審計。
    if (a.confirms !== (r.calls[a.callSeq - 1]?.dispatch.confirms ?? null)) return fail('audit_confirms');
    if (a.confirms === null) return;
    const origin = r.audits.slice(0, i).find(o => o.id === a.confirms);
    if (!origin || origin.phase !== a.phase || norm(origin.reviewer) !== norm(a.reviewer)) return fail('audit_confirms');
    if (openBlockers(r.audits.slice(0, i), a.phase).some(id => !a.findings.some(f => f.id === id))) fail('audit_confirm_cover');
  });
  if (r.authorizations.some(a => a.binds.workPackage !== r.id)) fail('authorization_target');
});
export type WorkRecord = z.infer<typeof WorkRecord>;
export type Call = WorkRecord['calls'][number];
export type BaseEntry = NonNullable<WorkRecord['base']>['entries'][number];
/** 編輯到一半的紀錄還不能通過整份結構檢查時，digest 只需要這兩個欄位。 */
export const Draft = z.object({ scope: scope.nullable().optional(), spec: z.object({ path: file }).nullable().optional() });

/** 設計審計看過、但不在規格檔與範圍內的內容。`patchKeys` 落地時才填，納入會使審計必然失效。 */
export const DesignDraft = z.object({ level, signals, root, expectations, exposure });
export const designOf = (r: Pick<WorkRecord, 'level' | 'signals' | 'root' | 'expectations' | 'exposure'>) =>
  ({ level: r.level, signals: r.signals.map(s => s.id).sort(), root: r.root, expectations: r.expectations, exposure: r.exposure });

// ---------- 訊號帳本 ----------
export const runRef = z.object({ date: z.string().date(), productCommit: commit, ordinal: count.positive(), configDigest: digest.nullable(),
  source: z.enum(['metadata.json', 'progress.jsonl', 'control-audit.json']), fields: z.array(text).min(1) }).strict();
const event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('patch'), key, order: count.positive(), at: z.string().date(), workPackage: wpId.nullable(), commits: z.array(commit), effect, summary: text }).strict(),
  z.object({ type: z.literal('review'), key, order: count.positive(), at: z.string().date(), workPackage: wpId, class: rootClass, newEvidence }).strict(),
  z.object({ type: z.literal('exposure'), key, order: count.positive(), at: z.string().date(), patchKeys: z.array(key).min(1), eligible: count, recurred: count, runs: z.array(runRef) }).strict()
]);
export const Signal = z.object({
  schema: z.literal(1), id: sigId, title: text, definition: z.object({ signal: text, denominator: text }).strict(), events: z.array(event)
}).strict().superRefine((s, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (!unique(s.events.map(e => `${e.type}:${e.key}`))) fail('event_duplicate');
  s.events.forEach((e, i) => {
    if (i > 0 && e.order <= s.events[i - 1]!.order) fail('event_order');
    if (e.type !== 'exposure') return;
    if (e.patchKeys.some(k => !s.events.slice(0, i).some(p => p.type === 'patch' && p.key === k))) fail('exposure_patch');
    if (e.recurred > e.eligible || (e.eligible > 0 && e.runs.length === 0)) fail('exposure_count');
  });
});
export type Signal = z.infer<typeof Signal>;

export interface Lock { locked: boolean; recurredAt: number | null; pendingPatches: string[] }
/** 再現鎖：純函式，只看單一訊號的帳本。eligible = 0 的曝露不改變任何狀態。self 是正在判斷的工作包：它自己的修補與只涵蓋自己的確認，不能鎖住或解開自己。 */
export function lockOf(signal: Signal, self?: string): Lock {
  let recurredAt: number | null = null, pending: { key: string; order: number }[] = [];
  const orderOf = new Map<string, number>(), own = new Set<string>();
  for (const e of signal.events) {
    if (e.type === 'patch') {
      orderOf.set(e.key, e.order);
      if (self !== undefined && e.workPackage === self) { own.add(e.key); continue; }
      if (e.effect === 'changes_default') pending = [];
      else if (e.effect !== 'none') pending = [...pending, { key: e.key, order: e.order }];
    }
    if (e.type !== 'exposure' || e.eligible === 0) continue;
    // 再現不分涵蓋誰的修補：訊號再次出現就是事實。
    if (e.recurred > 0) { recurredAt = e.order; continue; }
    // 確認只清除它涵蓋的最後一個修補及更早的項目；再現之後，須涵蓋再現後才加入的修補才算確認。
    const covered = e.patchKeys.filter(k => !own.has(k));
    if (covered.length === 0) continue;
    const newest = Math.max(...covered.map(k => orderOf.get(k)!));
    pending = pending.filter(p => p.order > newest);
    if (recurredAt !== null && newest > recurredAt) recurredAt = null;
  }
  return { locked: recurredAt !== null || pending.length >= 2, recurredAt, pendingPatches: pending.map(p => p.key) };
}
```

## 13. 實作與驗收結果

- 提交：步驟 1 `b8b6ac73`；步驟 2 為本次提交（V29 步驟 2 與規格結果同步）。
- 主控獨立驗收（2026-12-25）：`npm run typecheck`、`npm run build`、`npm run check`（89 檔／3,316 項）、`npm run devloop -- status --json`（目前無紀錄，exit 0）、`git diff --check` 全部通過；`docs-lint`、`repo-boundaries`、`workflow-policy`、`root-instructions` 隨全套測試通過，未調高 lint 基線。
- `devloop.test.ts` 覆蓋結構、轉移、分級、審計與驗收綁定、基準與並行、再現鎖與帳本、回退 F1–F11、曝露授權、離線隔離與洩漏反例；`devloop-records.test.ts` 與 `repo-boundaries.test.ts` 覆蓋最低洩漏檢查。
- 實作後獨立審計：Gemini 4 Neon High 發現 3 Blocker、3 Major，全部修正後聚焦複核可接受；之後再加強已提交 `landed` 凍結與未驗收回歸，主控重跑全套通過。
- 觀察到的既有偶發失敗：`tests/contract/eval-diagnostics.test.ts` 偶發 1 ms 時序差異；未修改該測試，重跑通過並記錄。
- V30 加固（`2ec56c6f` 與 V30 B）：依 Codex 延遲覆核 14 項修正並同步本規格（逐筆實作與回退、設計審計綁定、`docs/gates` 不讀內容、`landed`/`exposures` 配對、刪除摘要、A1/A2 等）；Gemini 實作後審計無 Blocker／Major、可接受；全套 89 檔／3,442 項通過。
- V31 完成步驟 3–5（`brief`、`record`、`verify`、回退 gate 含 C 級回退、首個工作包回填、`leak-scan`、`index`）；Gemini 實作後審計 4 Major／4 Note 修復後可接受；整合 V32 後全套 92 檔／3,868 項通過。
- 邊界：步驟 1–5 的離線契約已完成；`brief`、`record`、`verify`、回退 gate、首個工作包回填、`leak-scan`、`index` 已由 V31 完成。遠端 CI、`codex.sh` 真實型號探測、`implementer-high` 實際派單與工作包流程降低返工／再現率的效益皆未驗證。
