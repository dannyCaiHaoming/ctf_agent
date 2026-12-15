# 角色壓縮與確定性宿主流程設計

狀態（2026-12-04）：已落地並通過無模型契約驗收；真實模型行為、token 節省與跨題解出率收益仍未驗證。

本文件是[核心設計 v1](2026-10-22-ctf-agent-design-v1.md#h-控制層最小能力接口與角色權限)的子文件，涵蓋角色清單精簡與可由宿主確定完成的流程上移；實作細節與契約邊界以本文件為準。所有設計維持 OpenCode 原生 `task`／`skill` 與薄控制層，不新增自建求解循環或 JSON 動作協議，不削弱獨立 Verifier 與宿主可信提交邊界。

## 1. 背景與核心原則

r6–r18 顯示大量流程異常源自兩類重複設計：一是過多能力重疊的角色（九角色與 `product/AGENTS.md` 合計 52,279 bytes，僅 `coordinator.md` 達 15,211 bytes），二是讓模型透過多輪派單與提示詞自覺去維護本可由宿主判定的前提條件。已排除「靠繼續追加提示詞約束九角色」的做法，因為既有規則與工具重疊本身就是誤派與競爭的根源。

本次改動遵循三條邊界，不將它們混為同一層保證：

1. **角色能否發出操作**：由產品設定與宿主控制服務共同限制，不能只靠靜態設定檔隱藏選單。
2. **某次操作是否發生**：由執行紀錄、審計與事件流追蹤，不等同於可重讀的證據正文。
3. **哪段不可變內容支持判斷**：繼續由固定產物（`artifact.publish`／`package.publish`）承載雜湊、範圍與來源。

## 2. 角色壓縮：保留五個活躍產品角色

**決定：產品預設啟用 5 個角色（1 個主角色 `coordinator`，4 個可派子角色 `domain-solver`、`engineer`、`verifier`、`recovery-critic`），停用 4 個冗餘角色（`intake`、`recon`、`reference`、`strategy`）。**

> 被替代範圍：本節「`engineer` 活躍」已由 [V4 交付鏈瘦身設計](2026-12-14-design-v4-delivery-and-empirical-verification.md)替代。現行產品停用 `engineer`（`PRODUCT_DISABLED_ROLES` 與 `opencode.json` 一致），活躍角色為 1 個主角色加 `domain-solver`、`verifier`、`recovery-critic` 3 個子角色；下表保留為本設計當時的決策紀錄。

| 角色 | 新狀態 | 理由與承接方式 |
| --- | --- | --- |
| `coordinator` | 活躍（`primary`） | 全局協調、工作簿問題維護、派單、驗證讀取與可信提交。 |
| `domain-solver` | 活躍（子角色） | 統一承擔探索與求解，並保留覆寫歷史 `recon` 假設的例外。 |
| `engineer` | 活躍（子角色，受宿主前提保護） | 維持最小權限與封包 schema 1 的 `engineer` 生產者溯源；僅在該題工作簿有活躍 `proposed` 候選時允許宣告。 |
| `verifier` | 活躍（子角色） | 維持完全獨立、零 HTTP、綁定固定候選版本的審閱與本地重算邊界。 |
| `recovery-critic` | 活躍（子角色） | 維持獨立唯讀復核、前提審查與停滯換路建議。 |
| `intake` | 停用 | 由宿主直接注入去敏的 `intake` 投影取代。 |
| `recon` | 停用 | 與 `domain-solver` 工具清單完全相同（19 項 `ctf_*` 受管工具與原生權限全一致）；合併消除雙軌交接與跨角色更新摩擦。 |
| `reference` | 停用 | 由 `method_index` 與 `skill_references` 自動送達取代；`domain-solver` 直接調用 `skill` 與經驗檢索。 |
| `strategy` | 停用 | 歷史實測零調用；方向與換路已由 `coordinator` 與 `recovery-critic` 承接。 |

**已否決方案：將 `package.publish` 併入 `domain-solver`（四角色方案）。** 原因有二：第一，會讓同一角色同時持有對外網路／作業權限與候選封包發布權限，削弱最小權限隔離；第二，封包 schema 1 會將發布者會話寫入 `engineer` 欄位且 `package.read` 會核對該欄位，直接放寬權限會造成生產者身分語義錯位。此外，倉庫既有[角色流程調研](../analysis/2026-12-04-role-workflow-optimization-and-oss-benchmark.md)將相同預算下的四角色與五角色淨收益列為未覆蓋，本設計不主張四角色必然優於五角色。

**雙層授權分離（歷史相容與產品授權分開）：**

- **歷史可解析集合**：`ROLES` 保留全部 9 個名稱，供歷史 run 證據、審計紀錄、工作簿舊 `recon` 條目與低階契約測試繼續讀取。
- **產品可授權集合**：`product/opencode/opencode.json` 對 `intake`、`recon`、`reference`、`strategy` 明確標記 `"disable": true`；啟動器 `launch.ts` 從產品設定讀取所有停用角色傳入 `ControlServiceOptions.disabledRoles`。`ControlService` 在 `challenge.assign`／`challenge.unassign`、原生 `task` 新派／續接與工具執行入口一律拒絕停用角色（回傳固定拒絕碼與目前可派子角色清單）。
- **明確區分 `engineer` 的 `proposed` 條件口徑**：現行 `checkDeclaration` 的檢查是**派單宣告前提**（當工作簿啟用且同題無活躍 `proposed` 候選時拒絕宣告 `engineer`），不是發布後回溯撤銷鎖；撤回候選後重新宣告會遭拒，而 `package.publish` 仍獨立核對固定候選位元組、範圍與雜湊。

## 3. 確定性宿主流程

### 3.1 Coordinator 專屬的去敏 `intake` 投影

**決定：宿主在 `ControlService` 為 `coordinator` 注入精簡、去敏的 `intake` 區塊，取代每輪啟動 `intake` 子代理的流程。**

- **首輪可見**：現行 `prepareCoordinatorContext` 會過濾尚未產生 execution 或工作簿條目的題目，導致全新 run 首輪看不到題目標頭。改由 `intake` 作為外層區塊（與 `method_index` 同層、獨立於工作簿 8K 字元上限），涵蓋本次 run 全部已準備題目，使首輪 `chat.message` 即可見；`workbook` 關閉時 Coordinator 走 `prepareReferenceContext` 亦同樣附帶 `intake`。
- **角色可見邊界**：`recovery-critic` 不接收 `intake` 區塊，維持既有僅看活躍題目工作簿與 `method_index` 的唯讀範圍。
- **資料最小化與去敏**：`intake` 只包含有明確消費者的宿主欄位——run 層 `deployment`（`mode`、`route`）與 `callback` 可用性摘要（無憑據）；每題只含 `id`、去敏且截斷的 `title`、`target`（無網路目標或去敏協議／主機，加 `extra_target_count`）、`reachability_checked_at`、`materials`（總數與最多 16 個去敏檔名）及 `submission_snapshot`。**不注入題面正文、原始 URL 查詢參數或宿主路徑。**
- **版本失效一致性**：將 `intake` 雜湊納入 Coordinator 的投影版本計算。每當 `submission_snapshot` 或題目環境狀態改變時，版本必隨之變更並在差量（`delta`）或全量（`full`）中重新送出 `intake`，避免 `unchanged` 留下過期的提交狀態；靜態無變動時仍回傳 `unchanged`。

### 3.2 同題單一活躍 Solver 互斥

**決定：`ControlService` 預設限制每題同時最多 1 個活躍 `domain-solver` 執行（`maxConcurrentSolversPerChallenge`，預設 `1`）。**

- **涵蓋全部未結算狀態**：計算同題活躍 `domain-solver` 時，同時納入 `state === 'starting'`、`state === 'running'` 的執行紀錄，以及所有尚未綁定完成或處於未知啟動結果的 `pending` 派單（不僅計 `running`）。
- **雙點強制與續接語義**：`challenge.assign` 提早拒絕衝突宣告；`registerDispatch` 在新派 `task` 與跨會話續接（不同 `task_id` 對應同一題）時再次作排他核對，避免兩次請求之間的競爭視窗。既有「同一子會話仍在執行時禁止重複續接」規則維持不變；同題已結算或經 `task.stop` 停止後，即可宣告並啟動下一輪 `domain-solver`。
- **契約語義界定**：此規則保證的是「每題同時最多一個活躍 `domain-solver` 執行」，而非「工作簿全域單一寫者」（Coordinator 仍寫入／關閉 `questions`，歷史紀錄仍保持原作者）。

### 3.3 題目提交狀態快照（`submission_snapshot`）

**決定：在 Coordinator 的 `intake` 與題目標頭 `submission` 呈現宿主即時計算的提交狀態快照，供 Coordinator 判斷走直接提交或先派 Verifier，但絕不作為 `completion.request` 的授權依據。**

- **沿用既有口徑**：快照直接由 `CompletionRequests` 衍生，欄位包含 `judge_available`、`allowed`（此次能否新送出）、`remaining`、`next_allowed_at`、`in_flight`、`unknown_pending`、`reasons`，以及 `oracle_first: { eligible_now, verification_required_reasons }`（依 `judge` 存在性、`attempts.kind === 'unlimited'`、無冷卻或封鎖、無歷史 `wrong_answer` 與 `status.allowed` 計算）。
- **嚴格時效與不繞過邊界**：`submission_snapshot` 是**產生當下的資訊快照**，不是授權憑證。`CompletionRequests.request()` 永遠不讀取此快照，送出前一律即時重查固定候選位元組、雜湊、同內容歷史命中、同題未決／並行鎖與規則，並保留「已命中歷史結果」與「可新送出」的區別。

### 3.4 保留固定產物證據契約與非阻斷洗白提醒

**已否決方案：允許在 `recon.note` 的 `evidence_refs` 或 `tested` 前提直接引用裸 `job`／`http` 句柄。** `outputSources` 是程序內記憶體表，且 `job` 在 `onRegistered`（結算前）即寫入；若直接把裸句柄當成內容證據，會把「Critic 前已開始作業」誤判成「Critic 前已有可檢核結果」（破壞 `pre_critic_refs`），放寬跨 session 隔離，並在程序重啟後無法重建原內容。

**替代決定**：維持 `artifact.publish` 為唯一的內容證據契約。當 `recon.note` 寫入 `refuted` 條目或 `status: 'refuted'` 的假設，且有 `tested` 前提只引用 `source='file'` 產物（即 `tested_non_exec_count > 0`）時，宿主在工具回覆附帶非阻斷 `warnings` 提醒直接以 `artifact.publish(source='job'|'http')` 發布實驗輸出；不阻斷寫入，也不取代 Critic 對前提與內容是否相符的獨立審閱。

## 4. 提示詞瘦身與必留不變式

停用 4 個冗餘角色並移除已由宿主強制或雙軌 `recon` 遺留的重複說明後，目標將 `product/` 總體積由 52,279 bytes 壓至約 24 KB 以下，其中 `coordinator.md` 由 15,211 bytes 壓至 ≤ 5,000 bytes（此為磁碟檔案大小；單次模型呼叫的實際 token 節省待真實 run 量測）。r20 收口後上限放寬為 `coordinator.md` ≤ 5,600 bytes：新增的五條宿主契約（`method_index` 點名 reference 檔、`ctf_recon_note` 建卡、`redirect` 後新會話、Critic 不與活躍 Solver 並行、`skip_review_reason`／`warnings`）在合併重疊舊句後仍需約 120 bytes，見[角色復核閉環 §3.4](2026-12-04-design-v1-role-review-and-coordination-closure.md#34-r20-收口模型呼叫-closureredirect-後新會話與停止前非阻斷提醒)。停用的 4 份角色檔（`intake.md`、`recon.md`、`reference.md`、`strategy.md`）保留合法 frontmatter 與單行停用說明，以相容靜態檔案掃描與歷史手動腳本。

瘦身過程中以下 6 項核心不變式**不可刪減或改弱**：

| 必留不變式 | 驗收要求 |
| --- | --- |
| 身分、隔離與去敏 | run／challenge／session／execution 由宿主綁定；筆記與進度摘要不含憑據、候選原文或完整輸出。 |
| 固定產物交接 | 候選封包綁定版本、精確 byte 區間、大小與雜湊；保留截斷與未知來源標記，舊版本可獨立讀回。 |
| 獨立審閱 | Verifier 僅對已綁定版本區分直接核實、LLM 審閱與無法確定；讀取失敗不得記為已審閱；報告不改 `solved`。 |
| 提交副作用 | 固定位元組、同題互斥、送出前落盤意圖、未知結果阻止盲目重送；只有關聯的權威回覆可建立整題成功。 |
| 工作簿歷史 | 原作者、被取代鏈、活躍版本與固定引用可追溯；歷史 `recon` 條目與已落盤 `decision` 語義保留。 |
| 失敗歸因與 `progress.md` | 宿主停止、角色判斷、候選發布、驗證紀錄、提交紀錄與 `solved` 分列；保留 `0`、`unavailable`、`unknown` 三者區別。 |

## 5. 契約遷移與分層驗收順序

按風險由低到高分四層驗收，避免只靠修改角色名稱讓舊測試通過：

1. **固定資料與副作用基線**：先確認 `d-candidate-package`、`d-verification-result`、`d-trusted-completion`、`progress-ledger` 原封不動通過，保留篡改、錯綁、並行、持久化失敗等反例。
2. **歷史相容與產品授權分離**：保留 `g-team-integration` 對 9 角色底層能力的測試；同步更新 `opencode-config` 驗證 1 主角色 + 4 活躍子角色 + 4 停用角色，並新增契約測試確認 `ControlService` 傳入 `disabledRoles` 與 `launch.ts` 讀取產品設定時，對停用角色的宣告與直接 `task` 派發一律拒絕。
3. **互斥與交易一致性**：用合成案例驗證同題 `domain-solver` 在 `starting`、`running`、`pending`（含未知啟動結果）與跨會話續接下皆無法併發啟動第二個實例，且結算／停止後可接續啟動；驗證 `recon.note` 對純 `file` `tested` 前提回傳非阻斷 `warnings` 而不放寬固定產物檢查。
4. **投影與提示詞瘦身**：分別驗證全新空 run 首輪（`executions=0`、工作簿空）、已有條目、`compacting`、提交狀態變化打破 `unchanged`、多題 8K 上限、Critic 看不到 `intake`，以及 `product/` 檔案大小與既有 `model.test.ts` 契約檢查。

## 6. 驗收結果與剩餘邊界

已完成全部兩階段實作並通過無模型確定性驗收（2026-12-04）：

- **型別檢查、建置與確定性測試**：`npm run typecheck`、`npm run build`、`npm run test:deterministic` 全數通過（**64 檔／1,055 項通過，0 失敗**），含新建 `tests/contract/role-compression-deterministic.test.ts`（18 項）與對齊遷移後的 `opencode-config`、`launch-evidence`、`dual-mode-callback`、`role-review-closure`、`index-summary`。
- **固定基線保留**：`d-candidate-package`（15）、`d-verification-result`（24）、`d-trusted-completion`（65）、`progress-ledger`（30）與 `g-team-integration`（5）原封不動通過。
- **提示詞體積實測（磁碟位元組）**：`product/AGENTS.md` + 9 份角色檔合計由 **52,279 bytes → 24,189 bytes（-53.7%）**，其中 `coordinator.md` **15,211 → 4,981 bytes（-67.3%）**，`product/AGENTS.md` **8,682 → 5,433 bytes**，`domain-solver.md` **6,684 → 3,846 bytes**，`engineer.md` **2,694 → 1,629 bytes**，`verifier.md` **5,182 → 3,863 bytes**，`recovery-critic.md` **5,972 → 3,706 bytes**，4 份停用角色檔合計 **7,854 → 731 bytes**；不含題目特徵與密鑰。
- **r20 收口後體積**：`coordinator.md` **5,103 bytes**、`domain-solver.md` **4,288 bytes**、`recovery-critic.md` **4,011 bytes**，`product/AGENTS.md` + 9 份角色檔合計 **25,058 bytes**；仍不含題目特徵與密鑰。
- **剩餘未驗證邊界**：上述通過僅證明無模型工程鏈路、宿主授權與契約不變式成立，不能推論真實模型遵循度、實際輸入 token 節省量、多題解出率變化，或四角色與五角色在同預算下的淨收益差異；真實行為與效能收益需另行授權 run 驗證。
