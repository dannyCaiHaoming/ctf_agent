# 宿主流程控制、測試鎖與上下文預算分析

狀態（2026-12-18）：離線審計草案，基線為 V15（`b614725`，OpenCode v2.5.1）。V16-1～V16-3 已離線實作並通過無模型驗收（120 檔／2,131 項）；§2 L3 對照基線與 V16-4 未執行。

## 0. 範圍與證據口徑

本分析核對 [V14 並發設計與 V14.1 增補](../specs/2026-12-17-design-v14-concurrency-foundation-and-intra-agent-parallelism.md) 在 [V15 遷移](../specs/2026-12-17-design-v15-opencode-v2-5-1-migration.md) 後的實作，供 [V16 上下文瘦身與測試治理設計](../specs/2026-12-18-design-v16-context-slimming-and-test-governance.md) 使用。三項問題分別是宿主與提示詞的責任、測試對措辭的依賴，以及哪些資產會影響上下文。

- 以 `git ls-files` 的受追蹤檔為母體，按目錄與副檔名分組。行數採 `wc -l` 的換行數，位元組採 `wc -c` 的檔案長度，包含 frontmatter 及換行。1 KB 為 1,000 B，1 KiB 為 1,024 B。磁碟配置空間不計。
- 索引與描述用現有 TypeScript 匯出值重算。所有大小均屬靜態檔案或指定序列化結果，不推算模型 token。V15 規格記錄 L1 與 L2 已通過，真實模型行為尚未實測。本次未啟動求解 run 或連線題目服務。

## 1. 宿主已強制哪些限制

### 1.1 遷移後的權限與工具

`product/opencode/opencode.json` 使用 v2 的 `agents`、`permissions` 規則陣列與 `disabled: true`，並設 `compaction.auto: false`。預設啟用一個 primary（Coordinator）及三個子角色（Solver、Critic、Verifier）。五個舊角色與選用的 `static-analyst` 預設停用。另有七個內建角色停用。`launch.ts` 依設定處理選用角色，經 `toV2ServerConfig` 合併外部設定並注入插件、Skill 路徑及政策。產品基底不存放 provider 或插件設定。

只有 Coordinator 有原生 `subagent` 權限。v2 使用 `agent` 指定角色，續接時用 `sessionID`，一律背景執行。原生 `read` 用 `path`，`skill` 用 `id`。`control-service.ts` 的 `normalizeNativeToolArgs` 仍相容舊鍵並拒絕衝突值。角色檔已使用 `subagent`，但仍有一行寫 `background=true`，且被 V14.1 測試固定。移除該參數提示時須保留背景完成通知與不輪詢的引導。

`apps/opencode-plugin/src/index.ts` 的 `MANAGED_TOOL_NAMES` 有 **33** 項，不含原生工具。`MANAGED_TOOL_DESCRIPTIONS` 有 **29** 項。`challenge.unassign`、`task.stop`、`job.read`、`job.cancel` 使用通用描述。以 `managedToolId` 及產品角色有效權限篩選後，量得以下結果。

| 描述計量範圍 | 項數 | UTF-8 實測 | 契約 |
| --- | ---: | ---: | --- |
| 全部專屬描述 | 29 | 11,015 B | 6,000–11,264 B |
| Solver 獲准的專屬描述 | 20 | 6,753 B | ≤ 6,800 B |

Solver 共獲准 22 個受管工具，含兩個使用通用描述的 job 工具。表中未計通用描述、原生工具、輸入 schema 或依環境附加的 `job.run` 工具清單。V15 測試另核對三個頂層嚴格工具 `callback.create`、`package.publish`、`verification.report`。一般 Effect `Schema.Struct` 解碼會移除多餘鍵，`strictStruct` 則保留並拒絕未知鍵，不能把公開欄位表等同所有層級都會拒絕額外鍵。

### 1.2 強制規則、提醒與角色判斷

| 主題 | 實碼證據 | 提示詞處理 |
| --- | --- | --- |
| 工作簿 | `experience-store.ts` 與插件限制 `text` 300、`scope` 160、`test` 200、`premises[].statement` 80。插件僅在控制回覆的 `error` 為字串且長度 ≤ 400 時透傳，否則使用 `denied: control reply`。 | 不必逐欄抄表。須留摘要、工件引用與拒寫後修正原則。不能保證每次錯誤都列出欄位上限。 |
| HTTP 與 callback | `http-tools.ts`、`callback-tools.ts`、插件及宿主分別檢查欄位、互斥與能力開關。`HttpTransportPhase` 只有 `connect`、`write`、`response_head`、`response_body` 四種。 | Solver 現有長表可縮短。Critic 主要列能力判據。既有參考檔已有 callback 與連線重置說明，未見 `body_pacing` 同名說明，刪減前須核對承接位置。 |
| 收束與派發 | `control-service.ts` 依設定限制收束後的工具與新模型呼叫。`solverClosureGraceCalls`、`solverClosureGraceMs` 省略時沒有對應上限，`minDispatchRemainingMs` 亦為選用。 | Solver 現用 `closure.state`、`closure.reason` 等投影欄位，沒有逐項列出內部設定鍵。保留停止探索、批次發布及交回責任。宿主無法保證模型在一至兩回合內完成。 |
| 複核與停止 | `coordinatorNoteWarnings` 對符合條件的停止紀錄發出提醒。`challenge.assign` 對符合條件的 Solver 派發提示收束或最近一次 Critic 零筆記。兩者均不強制重派。 | 保留首次複核、零筆記不算完成、再審與處理提醒的判據。不能把 `skip_review_reason` 的反例全部交給宿主。 |
| Critic 證據範圍 | `readCriticArtifact` 預設只讀本 run 已發布工件。啟用 `allowCriticSettledOutputRead` 後，`readCriticOutput` 也能按題目核對正常結算的 HTTP／job 輸出，job 另需指定串流。文字分頁上限 8,192 B，二進位只給固定摘要。 | 現行 Critic 檔把預設限制寫成通則。應依 `ctf_progress_read` 的 `criticSettledOutputRead` 辨別例外，保留去敏、唯讀與來源核對。 |

宿主可拒絕越權呼叫，無法代替模型判斷何時應主動複核或如何交接。精簡時優先刪除已有可靠入口的參數表，保留會影響下一步選擇的條件及安全底線。

## 2. 測試規模與文案鎖

### 2.1 同一基線下的統計

| 範圍 | 檔數 | 行數 |
| --- | ---: | ---: |
| `apps/` 下的 `.ts` | 39 | 17,726 |
| 其中 `apps/launcher/src/control-service.ts` | 1 | 4,416 |
| `tests/` 下的 `.ts` 與 `.py` | 155 | 45,994 |
| 上項再計入 `.mts` | 165 | 54,024 |
| `tests/contract/` 全部 `.ts`，含輔助檔 | 111 | 35,305 |
| 其中 `tests/contract/*.test.ts` | 108 | 34,922 |
| `tests/` 全部 `.test.ts` | 120 | 35,900 |

按原比較口徑，45,994／17,726 約為 2.59。分子含手動腳本，分母未含 `packages/`，不能由此估算重複率。V15 規格的 `npm test` 紀錄為 **120 檔／2,136 項**，檔數含 108 份 contract、11 份 integration 與 1 份 bootstrap。新增的 `v15-opencode-v2-migration.test.ts` 有 2,166 行，遷移規格記錄 90 項。另有 `workbook.test.ts` 1,579 行及 `v12-body-pacing-closure-cap-and-visibility.test.ts` 926 行。

### 2.2 哪些檢查會阻擋等義改寫

| 契約測試 | 直接依賴角色文字的部分 | 應保留的保障 |
| --- | --- | --- |
| V9 reliability／critic | Coordinator 零筆記重派、Critic 已發布工件與 `nextCursor` 同行措辭 | 隔離、預設拒絕與去敏提醒，另有 V14 選用讀取測試 |
| V10 stream／retry | `## 交回`、行首、批次發布及回合數 | 重試、工具活動、收束與 profile 行為 |
| V11 turn pacing | Critic 交付與不做事項、Solver 判別實驗的段名、指定行及識別字集合 | 權限、唯讀、通用性及 Critic 7,680 B |
| V12 body pacing | V12-4 在三個角色檔定位六條規則，比對片語、欄位與識別字集合 | pacing、寬限、可見性、必查項目及 Critic 7,680 B |
| V14 tool contract matrix | 角色檔只驗非空與位元組，另有工具描述文字契約 | 完整保留工具矩陣與描述，角色大小採更嚴上限 |
| V14.1 visibility／critic reminder | Coordinator 與 Solver 各一行，含背景參數及 `wait_ms` 範圍 | 開關投影、版本、時間邊界與零筆記提醒，另驗 Coordinator 7,800 B、Solver 9,800 B |
| V15 migration | 未見角色 Markdown 引導句斷言 | v2 設定、工具清單、描述、參數別名、背景通知與遷移回歸 |

`opencode-config.test.ts` 與 `v14-parallel-static-analyst.test.ts` 的角色模式、停用及禁止固定模型檢查屬結構契約。V11、V12 的識別字清單同時兼有通用性保護，替換時須保留防洩漏和權限驗證。工具描述中的安全措辭、Skill 參考檔的結構及內容檢查不屬本次角色文案鬆綁範圍。

### 2.3 角色檔的實際餘量

| 產品檔 | 現況 | 現有最嚴上限 | 餘量 |
| --- | ---: | ---: | ---: |
| `product/AGENTS.md` | 5,665 B | 未見專屬上限 | — |
| `domain-solver.md` | 9,797 B | 9,800 B | 3 B |
| `coordinator.md` | 7,797 B | 7,800 B | 3 B |
| `recovery-critic.md` | 6,791 B | 6,800 B | 9 B |
| `verifier.md` | 3,039 B | 未見專屬上限 | — |
| `static-analyst.md` | 1,947 B | 2,500 B | 553 B |

四項現有最嚴上限均見 V14 工具矩陣。根目錄 `AGENTS.md` 的測試不涵蓋產品同名檔。前三份受限的活躍角色檔僅餘 3–9 B，搭配逐句斷言會增加等義改寫成本。宜保留檔案預算、集中相同上限，並按功能整理新測試。V15 遷移測試提供跨介面的回歸證據，不能因檔案長就判定案例多餘。

## 3. 上下文預算與實際可見性

### 3.1 投影有不同計量單位

| 區塊 | 現行限制與送達方式 | 依據 |
| --- | --- | --- |
| `method_index` | 八份 Skill 的完整索引 JSON 陣列實測 4,002 B，上限 6,144 B。含入口摘要、參考檔名與用途註記，依角色、設定及投影模式呈現。 | `method-index.ts`、`control-service.ts` |
| `skill_references` | 單區塊內的完整檔案正文共用 24 KiB。不計 JSON 包裝、前言、剩餘清單、原生 `skill` 或 `read` 回覆。 | `takeSkillReferences`、`assembleSkillReferences` |
| `workbook` | Coordinator 8,000、Critic 與 Solver 各 12,000，按序列化字串長度壓縮，可能有 `capacity_shortfall`。有可見基底且符合條件才送 delta。 | `workbook.ts`、`control-service.ts` |
| 知識與歷史 | Web 與離線候選各按單一候選區塊 1,536 B 控制，`critic_history` 亦為 1,536 B。Coordinator 的多題投影可含多個候選區塊。 | `web-knowledge-guidance.ts`、`offline-knowledge-guidance.ts`、`control-service.ts` |
| `verification_target` | Verifier 綁定版本的序列化區塊最多 4,096 B。 | `control-service.ts` 的 `fitVerificationTarget` |

索引可由 `loadInstalledSkills` 讀取 `product/skills`，再量 `Buffer.byteLength(JSON.stringify(formatMethodIndex(installed)), 'utf8')`。目前完整行陣列也符合上限，無須依賴壓縮。若把共用檔、Solver 檔、20 個專屬描述及索引相加，得到 **26,217 B**。這是四項靜態量的算例，沒有涵蓋動態資料、schema、引擎包裝或實際請求的取捨，無法推出首輪請求大小。

共用規則加四個預設啟用角色的檔案共 **33,089 B**，另有選用角色 1,947 B。各角色有獨立會話。長指令可能增加遵循難度，實際注意力分配及模型表現無法從檔案大小判定。

### 3.2 Skill 入口與參考檔的差異

`product/skills/` 的 **34 檔均為 Markdown，共 226,648 B**。八份入口 36,879 B，26 份參考檔 189,769 B。按 5,000 B 門檻有四份入口超標，分別是 `web-session-diagnosis` 7,431 B、`recon-investigation` 6,220 B、`web-exploitation` 5,429 B、`misc-forensics-analysis` 5,095 B。若用 5 KiB，最後一份低於 5,120 B。另有 Crypto 4,417 B、Reverse 4,211 B、`web-cve-playbook` 2,617 B 也超過 V16 的 2,500 B 目標。僅 `python-runtime-diagnosis` 1,459 B 已達標。

`method-index-and-prior-skills.test.ts` 對八份入口均查參考檔連結與每組最多 10 檔。只有 Web exploitation、CVE、Reverse、Misc、Crypto 五份入口另查 ≤ 6,144 B、≤ 120 行及包含 `read`。Web exploitation 與 CVE 參考檔分別有九份和四份，每檔 3,072–10,240 B。Reverse、Misc、Crypto 各指定三份，每檔 3,072–8,192 B，每組 ≤ 22 KiB。`clue-map.md` 單獨受 5,120 B 限制。全庫最大參考檔實測 10,204 B。共同上限 10,240 B 是 V16 擬補的檢查，不能取代現有分組限制。

`context.methodIndex` 與 `context.skillReferences` 預設開啟。參考檔可由本會話載入、同題工作角色載入或派單點名觸發，Static Analyst 僅接受派單點名送達。宿主按會話追蹤待確認與已送達檔案，模型准入時確認。後續點名可補送未送達檔案，壓縮後可重新送達。兩個例子說明為何只縮短入口無法預測節省量。

- `web-session-diagnosis` 兩份參考檔共 15,247 B。未點名、首次載入且區塊餘量足夠時，兩份都可送達。連同入口的原檔合計 22,678 B，單純搬移段落可能完全沒有減少正文總量。
- `web-exploitation` 與 `web-cve-playbook` 的參考檔分別共 73,926 B、36,489 B。任一組都超過 24 KiB。載入該 Skill 卻未點名參考檔時，宿主只列 `remaining`。因此入口仍須讓角色看得出何時、往哪裡讀。

## 4. 三條主線與驗證時機

1. **V16-1 測試治理**。先保留現有產品檔，以權限、結構、安全及行為檢查替代角色逐句比對。新測試按功能歸檔，僅合併可證明等價的案例。
2. **V16-2 角色精簡**。共用檔與 Solver、Coordinator、Critic 合計 30,050 B，逐檔上限合計 15,000 B。加上保持不變的 Verifier，五檔目標為 18,039 B。Static Analyst 單列，不計入常用角色小計。
3. **V16-3 Skill 分診**。七份入口需縮減，八份一律驗 ≤ 2,500 B。先刪重並核對送達前後差異。`config/release-profile.schema.json` 與 `apps/cli/src/composition/releaseProfile.ts` 都只接受既有 context 鍵，沒有 `skillReferencesMaxBytes`。V16 維持 24 KiB，不新增設定或改宿主流程。

使用者於 2026-12-18 選擇先離線實作 V16-1～V16-3，三單已依序完成並通過無模型驗收（120 檔／2,131 項）；§2 要求的 L3 對照基線尚未執行。**V16-4** 與後續 L3 基線須另行取得明確授權，在 `b614725` 依 V16 規格 §2 完成四個 V14 開關全關與一併開啟的對照，使用相同題組、環境、模型／provider、預算及對應開關逐組比較。任一次授權都不自動延續；未有對照前不宣稱節省 token、提高遵循度或解出率。

`post-fix-verify.py check --diagnostics` 的 v2 診斷涵蓋時序、生命週期、工具、終止與並發。需連同各區品質、run 級 usage、下界及缺值判讀。`skillDelivery.refsDeliveredEvents` 計算帶有參考檔摘要的呈現事件，可能只列清單。核對實際正文須另看同一 run 的 `context.presented` 結構化 `skill_references.count` 與 `bytes`。報表不直接提供單回合 token 或模型遵循分數。無法判定的項目須保留缺口，不用估值或其他 run 的資料補足。
