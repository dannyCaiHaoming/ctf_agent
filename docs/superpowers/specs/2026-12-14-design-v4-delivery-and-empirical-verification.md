# Delivery & Empirical Verification Redesign V4：交付鏈瘦身、實證重現驗證與子會話超時隔離設計

狀態（2026-12-14）：Phase A＋B 已提交 `ddc6563` 並通過 L1／L2 與雙臂 L3 授權對照（Arm A 4/4、Arm B 4/4 全解出）；Phase B 子會話隔離實跑未觸發。

本文件承接 [Capability Activation & Reliability V3](2026-12-13-design-v3-capability-activation-and-reliability.md) 與 [角色壓縮與確定性宿主流程](2026-12-04-design-v1-role-compression-and-deterministic-flows.md)，針對 V3 r2 四題離線實測暴露的後段交付瓶頸（`domain-solver` 已於 3/4 題獨立算出經宿主驗證器確認 `EXACT_MATCH` 的正確答案，卻因後段 `engineer`＋`verifier` 串行過重、`declaredDependenciesOnly` 形式化降級死鎖、以及子會話單筆超時殺全 run 導致正式提交 0/4），將驗證與交付鏈徹底改造為**「在獨立／乾淨環境下，重跑一次 PoC 或核對硬證據，回答能否實證重現（過濾假陽性）：能重現→`verified`，不能重現→`rejected`，缺證據→`inconclusive`」**。

所有改造嚴格遵守倉庫不變量：不自建模型迴圈或 fork OpenCode、宿主掌握裁判權威與提交帳本、模型自述絕不能改寫 `solved`、不可變候選位元組與跨版本 `wrong_answer` 黑名單完整保留、不調高任何契約或 lint 基線（`mvp2-plugin-descriptions.test.ts` 29 工具說明上限 `11,264` B 與 `domain-solver` 上限 `6,800` B 維持不變）。

## 1. 基線事實與已證實瓶頸（HEAD `b7f5ee5`）

### 1.1 V3 r2 實測根因摘要

- **核心求解非瓶頸**：r2 實跑四題離線任務（`v3-l3-reverse`、`v3-l3-misc`、`v3-l3-crypto`、`v3-l3-cross`）均達成 Phase 2 離線參考檔 4/4 送達，4/4 題 `domain-solver` 在 `81s–313s` 內提出候選，且獨立宿主驗證器核對落盤工件確認 3/4 題為 `EXACT_MATCH`。
- **四大後段工程瓶頸（已由實碼與結構化審計證實）**：
  1. **獨立 `engineer` 角色純做搬運打包且耗時失衡**：`apps/launcher/src/control-service.ts:2341` 將 `package.publish` 鎖給 `engineer`，每題額外消耗 3–10 次模型呼叫（`122s–213s`）；`v3-l3-reverse` 中 `engineer` 誤將 719 B 整篇報告打包為 `candidate` 且 `package.publish` 後仍多呼 2 次 `package.read` 耗盡 10 分鐘 deadline。
  2. **`verification-results.ts:53-54` 形式化元證明必降級死鎖**：只要 Verifier 照 `product/opencode/agents/verifier.md:40` 填入 `requirements.declaredDependenciesOnly: true`（或 `continuousIntegrity: true`），而宿主對容器 `job.run` 永遠無法證明 `undeclaredDependencies === 'proven_absent'`（`apps/opencode-plugin/src/index.ts:121` 明載 `integrity and undeclared deps stay unknown`），即便 Verifier 獨立重算完全一致（`v3-l3-misc`：`declaredJudgment: "verified"`、`candidateEqual: true`），仍 100% 被機械降級為 `inconclusive`。
  3. **Verifier 進場行政步驟過重且需手算 byte offset**：`control-service.ts:1513` 對 `verifier` 不提供初始投影，迫使 Verifier 先做 `package.read`×3（base64 分頁）＋`workspace.list`×3＋`package.prepare`＋手算 `comparison: { evidence, start, end }`（r2 實測觸發 `denied: verification comparison range`），單驗證角色耗掉 14 次呼叫／`300.2s`。
  4. **`oracle-first` 門檻過死＋子會話單筆超時全 run 報廢**：`completion-tools.ts:109` 僅允許 `attempts.kind === 'unlimited'` 走 `oracle-first`（5 次額度且未曾答錯仍強制跑 5 分鐘 Verifier）；`launch.ts`／`model-reliability.ts` 對子會話超時直接呼叫全 run `stopAll()`，導致 `v3-l3-cross`（Solver 124s 已算出正確答案）在後段 `engineer` 遇 94.9s 停滯時整題作廢。

### 1.2 受影響契約基線核對

- `tests/contract/mvp2-plugin-descriptions.test.ts`：29 支託管工具說明總長須落在 `[6,000, 11,264]` B（現行 `11,259` B），`domain-solver` 活躍工具說明總長須 `<= 6,800` B（現行 `6,690` B）。因派單 1 先改插件說明、派單 2 才改 `product/opencode/opencode.json`，**派單 1 須同時在 `v4-delivery-and-verification.test.ts` 中預演「`domain-solver` 納入 `ctf_package_publish` 與 `ctf_package_read` 後活躍工具說明總長仍 `<= 6,800` B」之斷言**，確保兩單切換零紅燈且絕不調高測試基線。
- 既有受影響測試全清單（依派單精確歸屬見 §3）：`d-candidate-package.test.ts`、`d-verification-result.test.ts`、`d-trusted-completion.test.ts`、`d-artifact-handoff.test.ts`（L221）、`verifier-conditional.test.ts`（L39–52）、`role-compression-deterministic.test.ts`（L15/64/87/118/231）、`solve-roles-recording.test.ts`（L111）、`opencode-config.test.ts`、`role-review-closure.test.ts`、`mvp1-audit-fixes.test.ts`（L700）、`model-reliability.test.ts`。

## 2. V4 設計規格（Phase A ＋ Phase B）

### 2.1 V4-1：角色精簡（5 → 4 活躍角色）與精確候選防呆

1. **雙層停用 `engineer` 與宿主警告文案對齊**：
   - `product/opencode/opencode.json` 將 `agent.engineer.disable` 設為 `true`；保留 4 個活躍角色：1 主角色（`coordinator`）＋3 子角色（`domain-solver`、`verifier`、`recovery-critic`）。
   - `apps/launcher/src/control-service.ts` 的 `PRODUCT_DISABLED_ROLES` 更新為 `['intake', 'recon', 'reference', 'strategy', 'engineer'] as const`（`ROLES` 9 角色歷史清單不變）。
   - 權限邊界：`product/opencode/opencode.json` 授予 `domain-solver` `ctf_package_publish: "allow"` 與 `ctf_package_read: "allow"`；`ControlService` 允許 `['domain-solver', 'engineer']` 呼叫 `package.publish` 與 `package.read`（當 `engineer` 在 `disabledRoles` 中時自然在入口被 `role disabled` 拒絕，而未啟用 `disabledRoles` 的既有 D 介面測試完全向後相容）。`domain-solver` **維持禁止** `completion.request`、`verification.report`、`package.prepare`。
   - 同步修正 `apps/launcher/src/control-service.ts:955`（`coordinatorNoteWarnings`）：當 `this.disabledRoles.has('engineer')` 為真時，針對未處理的 `proposed` candidate 改提醒 `have domain-solver publish a candidate package or withdraw them, or set skip_review_reason`，不再提示派已停用的 `engineer`；未停用 `engineer` 時維持原提示相容既有測試。
2. **簡化並加固 `package.publish` 候選介面（`apps/launcher/src/candidate-package-tools.ts`）**：
   - 定義嚴格 ASCII 空白判定 `isAsciiWhitespace(byte)`：**僅限 `0x20`（space）、`0x09`（`\t`）、`0x0A`（`\n`）、`0x0D`（`\r`）**；**嚴禁使用 `<= 0x20`**，絕不吞掉 `0x00`（NUL）、其他二進位控制位元組或非 ASCII 空白（如 UTF-8 `U+00A0`）。
   - `candidate` 欄位保留 `{ ref, start, end }` 完整向後相容，同時允許 `start` 與 `end` 同時省略：
     - 兩者皆省略時，宿主對 `ref` 原始位元組僅剝除首尾 `isAsciiWhitespace` 取得精確區間 `[lo, hi)`（含 `0x00` 之二進位前尾不被剝離）；若剝除後 `lo >= hi`（純空白或空檔）則拒絕 `candidate package`。
     - 只給其中一端（僅 `start` 或僅 `end`）視為不合法參數並拒絕 `candidate package`。
   - `files` 與 `premises` 改為可選並預設 `[]`（原傳陣列完全相容）。
   - `candidateBoundaryFacts` 與 `candidateBoundaryWarnings` 同步改用 `isAsciiWhitespace` 檢查首尾空白，並新增 `containsNewline` 偵測：當候選位元組內部包含 `\n` 或 `\r` 且長度 `> 64` bytes 時，附加非阻斷警告提醒確認是否誤將整篇多行報告包成候選。
3. **工具說明預算守衛（`apps/opencode-plugin/src/index.ts`）**：
   - 同步更新 `package.publish`、`package.read`、`challenge.assign`、`verification.report` 與 `completion.request` 說明文字。
   - 嚴格保持 `mvp2-plugin-descriptions.test.ts` 全部必填安全片語、`TOTAL_MAX_BYTES <= 11,264` B 與 `DOMAIN_SOLVER_MAX_BYTES <= 6,800` B（包含派單 1 預演 `domain-solver` 含 `ctf_package_publish`＋`ctf_package_read` 之總長驗證，絕不調高上限）。

### 2.2 V4-2：Verifier 進場宿主自動 Prepare ＋ `verification_target` 投影

1. **自動 Prepare 生命週期與安全保證（`apps/launcher/src/control-service.ts`）**：
   - 於 `ControlService.prepareContext` 新增 `binding.role === 'verifier'` 分支，呼叫 `prepareVerifierContext(binding, body, signal)`。
   - 呼叫鏈守衛：進入自動 prepare 前先驗證 `this.live(binding)`、無 `stopReason`、未 `signal?.aborted`，並以 `const e = this.verifierExecution(binding)` 確認當前執行仍有效；prepare 期間與完成後皆重驗 `this.verifierExecution(binding).ref === e.ref`。
   - 快取與重用規則（`executionPreparations: Map<string, Promise<Preparation>>`，鍵為 `e.ref`）：
     - 首次投影自動執行一次 `packages.prepare(run, challengeId, e.version, roots.workDir, ...)`、登記至 `this.preparations` 並寫入 `package.prepared` 審計。
     - 若自動 prepare 失敗，立即從 `executionPreparations` 刪除該 `e.ref` 快取（不留下毒化 Promise）並按 fail-closed 規則拋錯。
     - `compacting` 重建時，若 `executionPreparations` 已有同 `e.ref` 的 preparation，先以 `packages.checkPrepared(roots.workDir, existing)` 驗證未遭竄改後直接重用（不重複建目錄）；若驗證失敗則清除快取並重新 prepare。
     - 既有手動 `package.prepare` 工具保留向後相容：若模型顯式呼叫，仍另建新的隔離 `verify-<id>` 目錄並獨立登記至 `this.preparations`，不覆蓋自動 prepare 紀錄。
2. **`verification_target` 有界、全欄位去敏與確定性截斷契約**：
   - 僅注入於 `verifier` 的首次完整投影（`!visible`）與 `compacting` 重建；後續同版本呼叫回傳 `{ version, unchanged: true }`（不重複注入）。
   - 所有模型可見文字欄位（`extraction`、`premises[]`、`candidate.preview`、`proposed_argv[]`、`files[].path`）一律先經 `redactProgressText(..., this.options.redactions)`（若有 `experienceStore` 亦經 `store.clean`）脫敏；**絕不包含任何宿主絕對路徑、Solver 私有推理或工作簿步驟**。
   - `candidate.preview` 規則：僅當候選位元組不含 `0x00` 且為合法 UTF-8 時產生文字預覽（最多 512 UTF-8 bytes，超長標 `preview_truncated: true`）；含 `0x00` 或非合法 UTF-8 則設 `preview: null`、`encoding: 'binary'`。
   - **嚴格 `<= 4,096` B 確定性截斷順序**（保證任何極端 `proposed_argv` 或 `files` 均無法突破 `VERIFIER_TARGET_MAX_BYTES = 4096`）：
     1. 縮減 `premises`（單項超過 256 字元先截短，仍超界則由尾端移除至 `[]`）；
     2. 縮減 `extraction`（先截為 128 字元，仍超界則省略為 `null`）；
     3. 清除 `candidate.preview`（設為 `null` 並標 `preview_truncated: true`）；
     4. 縮減 `proposed_argv`（先將每項截短至 64 字元，仍超界則由尾端移除至 `[]` 並標 `argv_omitted: N`）；
     5. 縮減 `files`（由尾端移除條目並標 `files_omitted: N`，最少保留至整體序列化 `<= 4,096` B）。
   - `context.presented` 審計僅記錄白名單摘要 `{ verifier_target: { package_version, preparation, file_count, candidate_size } }`，**絕不記錄候選預覽原文**。

### 2.3 V4-3：實證重現型 `verification.report` 契約（拆除形式化死鎖）

在 `apps/launcher/src/verification-results.ts` 與 `apps/opencode-plugin/src/index.ts`：

1. **實證模式與向後相容**：
   - `mode` 允許值擴充為 `'reproduce' | 'recompute' | 'evidence_audit' | 'replay' | 'llm' | 'unable'`，其中 `'reproduce'` 與 `'recompute'` 共用直接重現邏輯（`directReproduce`）。
   - `unable` 強制 `judgment === 'inconclusive'`；`llm` 與 `unable` 禁止附帶 `comparison`。
2. **拆除形式化元證明阻斷器（解決 `v3-l3-misc` 死鎖）**：
   - 仍接受可選 `requirements: { continuousIntegrity, declaredDependenciesOnly }` 以相容舊呼叫端，但 `continuous integrity unknown` 與 `undeclared dependencies unknown` **移入非阻斷欄位 `hostChecks.advisories: string[]`**，不再寫入 `hostChecks.blockers`，亦**不再將 `verified` 降級為 `inconclusive`**。
   - 真正反映實證缺失的硬阻斷器全部保留於 `hostChecks.blockers`（會降級 `verified` → `inconclusive`）：
     - `replay unavailable`（僅 `mode === 'replay'`）
     - `no necessary evidence`（直接重現／證據審計無任何 `necessary: true` 證據）
     - `required premise unknown`（顯式宣告 `premises[].status === 'unknown'`）
     - `unresolved verifier issues`（顯式宣告非空 `issues`）
     - `prepared inputs changed_or_unreadable`（重跑期間準備目錄遭竄改）
     - `necessary source incomplete or unknown`（必要來源 `originalComplete !== true`）
     - `necessary job unsuccessful`（必要 job 非 `exited` 或 `exitCode !== 0`）
     - `recompute requires own version-bound job`（直接重現未引用本執行重跑之 job）
     - `missing candidate comparison`／`candidate bytes differ`（直接重現無法比對或輸出與候選不等）
     - `evidence_audit requires host-captured source`（防假陽性硬規則：現有 `evidence` 僅有 `kind: 'job' | 'artifact'`；當 `mode === 'evidence_audit'` 時，至少一條 `necessary: true` 證據必須是 `kind === 'job'`，或為 `kind === 'artifact'` 且其宿主綁定底層 `source.kind` 屬 `'http'` 或 `'job'`——禁止全部必要證據僅為 `source.kind === 'file'` 之工作區本地副本自證！）。
3. **免手算 byte offset 的嚴格位元組自動比對**：
   - `comparison` 擴充為可選物件：
     - `{ evidence: number, start: number, end: number }`（原有精確半開區間，100% 相容；單側 `start`/`end` 拒絕 `verification arguments`）；或
     - `{ evidence: number, match?: 'exact' | 'trimmed' | 'line' }`（`start`/`end` 省略時預設 `match: 'trimmed'`；不可與 `start`/`end` 混用）。
   - 當 `directReproduce` 模式下完全省略 `comparison`，且 `evidence` 中存在**唯一一條**滿足 `necessary === true && kind === 'job' && association` 的證據時，宿主自動對該條證據執行 `match: 'trimmed'` 比對；若存在 `0` 條或 `>= 2` 條此類證據卻省略 `comparison`，維持 `missing candidate comparison` 阻斷（絕不瞎猜！）。
   - 比對語義（僅使用 `isAsciiWhitespace`，絕不吞 `0x00` 或非 ASCII 空白）：
     - `exact`：`buf.equals(expected)`（嚴格逐位元組）。
     - `trimmed`：以 `trimAsciiWhitespace(buf)` 與 `trimAsciiWhitespace(expected)` 比對 `equals`，且兩者去空白後皆須非空。
     - `line`：若 `expected` 去首尾 ASCII 空白後仍包含 `\r` 或 `\n`（多行候選）或為空，直接判 `candidateEqual = false`；否則將 `buf` 依 `\r\n`／`\n`／`\r` 切行，存在任一行經 `trimAsciiWhitespace` 後與 `trimAsciiWhitespace(expected)` 逐位元組 `equals` 時為 `true`（純空白行永不匹配）。
   - `verification.read` 回傳的 `completionAdmission.limitations` 彙總 `[...r.hostChecks.blockers, ...r.hostChecks.advisories, ...invalid.blocking]` 維持審計透明；`effectiveJudgment` 與 `currentAvailability.usable` 僅受 `blockers` 與 `invalid.blocking`／`hardBlocking` 影響。

### 2.4 V4-4：務實化 `oracle-first` 與顯式 `requireVerification` 開關

- 在 `apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、`apps/launcher/src/control-service.ts`（`RunBudget`）與 `apps/launcher/src/launch.ts` 新增可選布林欄位 `budget.requireVerification?: boolean`（預設 `false`）。
- 在 `apps/launcher/src/completion-tools.ts`（`submissionSnapshot` 與 `request` 共用單一 `oracleFirstEligibility` 函式，並與 `status(..., excludeIntent)` 共用即時帳本計算）：
  - `remaining` 嚴格由 `status()` 計算：扣除 `usedBeforeRun` 及持久化歷史中所有非 `not_sent`/`candidate_only` 之紀錄（含在途預留 `attemptReserved`），且在 `request()` 內以 `excludeIntent` 排除本次自身鎖。
  - `oracle-first`（省略 `result` 直接呼叫 `completion.request`）放行條件：
    1. `requireVerification !== true`（為 `true` 時回報 `'verification required by run policy'`）；
    2. 無 `recoveryError`、`scopeIssue`、同題 `unresolved`（`intent`/`sent`/`unknown`）或在途 `busy` 鎖；
    3. 存在宿主 `judge` 且 `limits` 合法、無 `cooldownMs`／`notBefore`／`blockedReason`；
    4. `attempts.kind === 'unlimited'`，**或**（`attempts.kind === 'limited'` 且 `remaining !== null && remaining >= 2`）；
    5. 同一 `(challenge, judgeScope)` 歷史中**沒有**任何已確認之 `wrong_answer`。
  - 任一條件不滿足（如剩餘 `<= 1` 次、曾 `wrong_answer`、無 judge、`attempts.kind === 'unknown'`、有冷卻或 `requireVerification: true`）一律拒絕並回傳 `verification required: ...`，強制轉交獨立 Verifier。

### 2.5 V4-5（Phase B）：子會話模型超時／斷流隔離恢復（完整覆蓋 `sync` 與 `background` 交回）

1. **配置欄位**（`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、`RunBudget`、`ModelReliabilityConfig`）：
   - 新增可選 `budget.maxChildReliabilityStops?: number`（安全整數 `0..10`）。
   - 預設規則：當啟用任一 `model*TimeoutMs` 或 `maxProviderRetries` 且 `maxChildReliabilityStops` 省略時，有效值為 `2`；顯式設 `0` 時停用隔離（子會話超時直接全停）；全部可靠性欄位省略時為 `null`。
2. **分級判定與 `launch.ts` 雙檢查點統一處理（`model-reliability.ts`、`launch.ts`）**：
   - `ModelReliabilityTracker` 新增 `checkDetailed(statuses, now, options?: { rootSessionId?: string })`（保留原 `check(statuses, now)` 向後相容）：
     - 若超時／斷流／`provider_error` 發生在 **root 會話**（`sessionID === rootSessionId` 或未提供 `rootSessionId`），或 `childIsolatedStops >= maxChildReliabilityStops`（含 `0`）→ 鎖定全 run 並回傳 `{ action: 'stop_run', reason, sessionID, admitNo }`（100% 保留 V3 L2 7/7 單 root 行為）。
     - 若發生在**非 root 子會話**且 `childIsolatedStops < maxChildReliabilityStops` → 僅結案該筆請求（記錄 `outcome`、`timeoutSource`、`unavailable` usage 與 `model.settled` 審計，**不鎖定全 run**），`childIsolatedStops++`，回傳 `{ action: 'isolate_child', reason, sessionID, admitNo }`（同一次異常請求結案後即離開 `active`，不會在下一輪 tick 重複計數）。
   - `launch.ts` 主迴圈抽取共用輔助 `pollReliability(statuses, now)` 同時用於**兩處檢查點**（L564 主迴圈與 L574 `rootResult.hasError`）：遇 `isolate_child` 時呼叫 `await control.isolateChildReliabilityStop(hit.sessionID, hit.reason)` 並繼續迴圈（直到無更多可隔離子會話或遇 `stop_run`）；遇 `stop_run` 才進 `stopFor(reason)`。
3. **`ControlService.isolateChildReliabilityStop(sessionID, reason)` 完整狀態機（無死鎖、無假重複）**：
   - 冪等守衛：若目標非活躍非 root 子綁定，或已登記於 `isolatedChildStops` Map，直接返回既有 Promise，絕不重複計數或重複寫審計。
   - 復用既有 `reconStop` 交回模式：在 `Execution` 新增可選欄位 `reliabilityStop?: { reason: string; refs: string[]; result?: TaskStopResult }`：
     1. 計算該題此子會話已發布的 `refs`（保留所有已落盤的 `publications`、`packages`、`workbook` 條目完好無損）；
     2. 寫入 `e.reliabilityStop = { reason: 'child_' + reason, refs }` 與 `e.resultFacts = unknownChildResult(e.source, 'child_' + reason)`；
     3. 呼叫既有 `stopChild(binding)` 撤銷子會話、取消其資源並限時 `abortSession(childID, 4000)`，將結果回填 `e.reliabilityStop.result`；同時記錄 `model.child_isolated` 審計（加入 `progress-ledger.ts` 白名單投影）。
     4. **背景（`background`）派單交回與遲到通知處理**：
        - `stopChild` 將 `e.state = 'cancelled'`、`e.delivered = true`、`e.delivery = 'stop_reply'`（立即解除 `hasOutstandingWork()` 阻塞！）。
        - 擴充 `receiveCompletion`（`control-service.ts:2971`）與 `chat.message`（`control-service.ts:586`）：令 `const localStop = e.reconStop ?? e.reliabilityStop`；當 OpenCode 原生發出該被中止背景任務的第一則失敗／結束通知時，允許單次消費並透過 `completionDisplays` 帶著 `{ ..., localStop }` 交回 Coordinator，**不會誤觸 `duplicate completion`**；若之後再有第二次重複或遲到通知（`e.noticeMessageID` 已有值），照既有規則記錄 `task.completion.ignored`（`duplicate or late`）並拒絕，絕不覆寫或喚醒兩次！
     5. **同步（`sync`）派單交回與 `hasOutstandingWork` 解除**：
        - `settleSync()`（`control-service.ts:2903`）僅更新 `Execution.state`，不會修改 `SyncCall.state`；因此隔離時若存在對應 `childID` 且 `state !== 'done'` 的 `SyncCall`，**必須直接設定 `syncCall.state = 'done'`**、`syncCall.facts = unknownChildResult(syncCall.source, 'child_' + reason)` 並清除其 `pending` 等待項，確保即便沒有後續 `tool.after`，`hasOutstandingWork()`（L506）亦立即解除阻塞且 `taskEvent`（L2912）不會將 `syncCall.facts` 覆寫為 `native_error`。
        - 明確區分兩種後續路徑的交回能力：
          - **有 `tool.after`**：於 `tool.after`（L3032）將既有 `execution?.reconStop` 擴充為 `const localStop = execution?.reconStop ?? execution?.reliabilityStop`（守衛依 `!c.displayed` 而非 `c.state !== 'done'`），允許單次透過插件 L324–325 渲染 `syncDisplay`（含 `localStop` 事實）交回 Coordinator，並忽略重複／遲到回呼。
          - **僅有 `task.event`（`state: 'error'`）而無 `tool.after`**：插件 L277 僅上報事件、不消費回傳值（不渲染 `syncDisplay`），Coordinator 依 OpenCode 原生工具錯誤與後續投影得知子工作未完成，而宿主已由 `syncCall.state = 'done'` 與 `stopChild` 完整解除在途阻塞且保留 `child_*` 事實與已落盤工件。
   - `state/run.json.modelReliability` 新增 `childIsolatedStops: number` 欄位，維持結構化可觀測。

### 2.6 產品角色瘦身（`product/opencode/agents/`）

- **`verifier.md`**：瘦身至簡明 4 步實證重現 SOP（看宿主注入的 `verification_target` → 讀核心腳本確認非硬編碼回顯作弊 → `reproduce` 重跑 1 次或 `evidence_audit` 核對宿主捕獲硬證據 → 一次 `verification.report` 交回 `verified`/`rejected`/`inconclusive`，明確說明無須手動 `package.prepare`、無須 `package.read` 重讀已在投影中的摘要、無須手算 byte offset、不填形式化元證明阻斷）。
- **`domain-solver.md`**：補上簡短一步——確認候選後直接呼 `ctf_package_publish` 固定精確候選位元組（禁止把整篇報告當候選，可省略 `start`/`end` 交宿主去首尾 ASCII 空白）並交回 `version`，維持不自宣 `solved` 邊界。
- **`coordinator.md`**：移除 `engineer` 派單流程，改為 `domain-solver` 產出 `version` 後依 `submission_snapshot.oracle_first.eligible_now` 直接 `completion.request` 或派 `verifier`；若子會話因 `child_model_*` 隔離中止，核對工作簿與已落盤工件後最多重派一次。
- **`product/AGENTS.md`**：同步活躍角色清單（移除 `engineer`）。

## 3. 嚴格串行派單切分與驗證計畫

因三單共享 `control-service.ts` 及產品契約，嚴格按 **1 → 2 → 3 串行交接**，且遵循工作流 §2.2 將 `product/` 檔案獨立於派單 2：

| 派單 | 範圍與完整檔案清單 | 核心驗證（L1／L2） |
| --- | --- | --- |
| **派單 1（`V4-P1-HOST-DELIVERY`，純工程、零 `product/` 修改）** | 修改：`apps/launcher/src/candidate-package-tools.ts`、`apps/launcher/src/verification-results.ts`、`apps/launcher/src/completion-tools.ts`、`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、`apps/opencode-plugin/src/index.ts`、`apps/launcher/src/control-service.ts`（自動 prepare、`verification_target`、`domain-solver` 授權 `package.publish`/`package.read`、`requireVerification`、L955 條件文案）、`apps/launcher/src/launch.ts`；同步受影響既有測試：`tests/contract/{d-candidate-package,d-verification-result,d-trusted-completion,d-artifact-handoff,verifier-conditional,role-compression-deterministic,solve-roles-recording}.test.ts`；新建：`tests/contract/v4-delivery-and-verification.test.ts`（含預演派單 2 新權限集合之 `<= 6,800` B 斷言，以及單側 range／NUL／非 ASCII 空白／純空白行／多 job／含換行候選／`remaining` 扣除等全部邊界測試）。 | `typecheck`、`build`、全套 `npm test`（含 `mvp2-plugin-descriptions` 嚴守 `<= 11,264` B 與 `<= 6,800` B、`docs-lint`、`repo-boundaries`）。 |
| **派單 2（`V4-P2-PRODUCT-ROLES`，產品 4 角色與提示瘦身）** | 修改：`product/opencode/opencode.json`、`product/opencode/agents/{verifier,coordinator,domain-solver}.md`、`product/AGENTS.md`、`apps/launcher/src/control-service.ts`（`PRODUCT_DISABLED_ROLES` 納入 `'engineer'`）；同步測試：`tests/contract/{opencode-config,role-compression-deterministic,role-review-closure,mvp1-audit-fixes}.test.ts`。 | `typecheck`、`build`、全套 `npm test`（含 `opencode-config`、`mvp2-plugin-descriptions`、`repo-boundaries`、`docs-lint`），零基線調高。 |
| **派單 3（`V4-P3-CHILD-ISOLATION`，純工程 Phase B）** | 修改：`apps/cli/src/composition/releaseProfile.ts`、`config/release-profile.schema.json`、`apps/launcher/src/model-reliability.ts`、`apps/launcher/src/control-service.ts`、`apps/launcher/src/launch.ts`、`apps/launcher/src/progress-ledger.ts`、`tests/contract/model-reliability.test.ts`（補齊 `background` 單次交回＋重複遲到拒絕、`sync` 設 `syncCall.state = 'done'` 覆蓋「有 `tool.after` 渲染 `syncDisplay`」與「僅有 `task.event` 錯誤、無 `tool.after` 仍解除 `hasOutstandingWork()` 且不被 `native_error` 覆寫」、工件保留、`launch.ts` 兩處檢查點、隔離計數上限與 root 超時全停測試）。 | `typecheck`、`build`、全套 `npm test`＋L2 真實 OpenCode `1.19.3` `tests/manual/model-reliability-check.mts --json`（7/7 零回歸）。 |

## 4. 驗收層次與誠實邊界

- **L1（無模型確定性契約）**：全套 `npm test`（含 `v4-delivery-and-verification.test.ts` 與子會話隔離測試）證明 4 角色權限、自動 prepare、`verification_target` 去敏有界（`<= 4,096` B）、移除形式化死鎖、嚴格 ASCII 空白與自動 `candidateEqual` 比對、`evidence_audit` 防 `file` 副本自證、`oracle-first`（含 `remaining >= 2` 與 `requireVerification: true`）及 `sync`/`background` 子會話超時隔離機制成立。
- **L2（真實 OpenCode `1.19.3` 與容器執行期，零真實模型）**：`tests/manual/model-reliability-check.mts --json` 7/7 情境與 `tests/manual/capability-v3-l3-tasks.mts --verify-container --json` 4/4 全過。
- **L3（真實 DeepSeek V4.1，已授權完成雙臂對照，見 §5）**：於 `HEAD=ddc6563` 執行 4 項無害離線任務雙臂實跑（Arm A `requireVerification=false` 與 Arm B `requireVerification=true`），均達 **4/4 正式可信提交 SOLVED**。

## 5. 授權 L3 雙臂對照實測結果（`HEAD=ddc6563`）

### 5.1 實驗條件與總體對比

- **對象與環境**：4 項無害離線任務（`v3-l3-reverse`、`v3-l3-misc`、`v3-l3-crypto`、`v3-l3-cross`）；`volcano-plan/volcengine/deepseek-v4.1-flash`（Coordinator 關思考、子角色開思考）；隔離 `ctf-tool-image:dev`（`--network none`）；可靠性參數與 V3 r2 一致（`180s/90s/retries=1`）並啟用 `maxChildReliabilityStops=2`；本地裁判 `attempts: limited(5)`。
- **預算遵守**：Arm A 硬上限 `350K` tok（實耗 `195,486`，`4/4 reported`）；Arm B 硬上限 `400K` tok（實耗 `354,389`，`4/4 reported`）；兩臂皆零超支、零中斷。

| 批次 | 設計版本與策略 | 正式 SOLVED | 總耗時（s） | 總 Tokens（reported） | 總模型呼叫 | `autoPrepared` / `manualPrepared` | Verifier `candidateEqual=true` | `childIsolatedStops` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **V3 r2**（`158a535`） | 5 角色含 Engineer ＋ 舊 Verifier | `0 / 4`（工件命中 `3/4`） | `1,922.4` | `295,636` | `105` | `0` / `1` | `1 / 1`（遭 `undeclared deps` 降級） | 不適用 |
| **V4 Arm A**（`ddc6563`） | 4 角色 ＋ `requireVerification=false`（`oracle-first`） | **`4 / 4`** | **`291.2`**（快 6.6×） | **`195,486`**（-33.9%） | `79` | `0` / `0` | 免派 Verifier（`4/4 oracle-first`） | `0`（無超時） |
| **V4 Arm B**（`ddc6563`） | 4 角色 ＋ `requireVerification=true`（強制獨立 Verifier） | **`4 / 4`** | **`665.5`**（快 2.9×） | `354,389` | `131` | **`4` / `0`** | **`4 / 4`**（`0` 條 `advisories` 死鎖） | `0`（無超時） |

### 5.2 逐題明細（Arm A vs Arm B）

| 任務 | Arm A（耗時 / calls / tok / 提交路徑） | Arm B（耗時 / calls［Coord/Solver/Verif］ / tok / Verifier 結果） |
| --- | --- | --- |
| `v3-l3-reverse` | `59.7s` / `16`（6/10/0） / `48,199` / SOLVED（`oracle-first`） | `184.2s` / `30`（11/12/7） / `83,225` / SOLVED（`reproduce`，`auto: true` `trimmed`，`candidateEqual=true`，`verified->inconclusive`：含自報 `unknown` premise／`issues`） |
| `v3-l3-misc` | `84.1s` / `24`（6/18/0） / `53,618` / SOLVED（`oracle-first`） | `166.2s` / `40`（13/15/12） / `100,717` / SOLVED（`reproduce`，`exact`，`candidateEqual=true`，`verified->inconclusive`：含自報 `issues`） |
| `v3-l3-crypto` | `76.1s` / `19`（5/14/0） / `50,968` / SOLVED（`oracle-first`） | `117.7s` / `31`（13/11/7） / `88,309` / SOLVED（`reproduce`，`trimmed`，`candidateEqual=true`，**`verified->verified`**） |
| `v3-l3-cross` | `71.3s` / `20`（6/14/0） / `42,701` / SOLVED（`oracle-first`） | `197.4s` / `30`（11/8/11） / `82,138` / SOLVED（`reproduce`，`trimmed`，`candidateEqual=true`，**`verified->verified`**） |

### 5.3 實證結論與未覆蓋邊界

- **已於真實 DeepSeek V4.1 實證成立**：
  1. 停用 `engineer` 改由 `domain-solver` 直接 `package.publish`：8/8 題皆一次產出精確候選包（零 `wrong_answer`、零整篇報告誤打包）。
  2. Verifier 自動 prepare ＋ `verification_target`：Arm B 4/4 題 `autoPreparedCount=1`、`manualPreparedCount=0`，Verifier 呼叫數由 V3 r2 的 `14 calls / 300.2s` 降至 `7–12 calls`，零 `comparison range` 錯誤。
  3. 實證重現與去死鎖：Arm B 4/4 題使用 `mode: 'reproduce'` 且 `candidateEqual=true`（含 `v3-l3-reverse` 首例 `auto: true` 自動比對）；`advisories` 零降級死鎖（`crypto`/`cross` 直接 `verified->verified`，`reverse`/`misc` 因模型主動填寫 `unknown`/`issues` 而如實標 `inconclusive` 且不誤阻提交）。
  4. `oracle-first` 與 `requireVerification` 開關：Arm A 4/4 走 `oracle-first` 較 Arm B 省 `56.2%` 時間與 `44.8%` tokens；Arm B 4/4 強制經獨立 Verifier 並同樣達成 100% 正式解出。
- **誠實未覆蓋邊界**：
  - 兩臂 8 次實跑中上游延遲皆穩定（Arm A 最長單次 `13.2s`、Arm B 最長 `41.0s`，`failedCalls=0`），**Phase B 子會話超時隔離（`childIsolatedStops`）在本次真實 L3 中未觸發**，目前僅由 L1 確定性契約測試與 L2 OpenCode Mock 7/7 零回歸證明。
  - Web 歷史 9 題基線回歸尚未另行授權實測，不外推至線上 Web 題解出率。
