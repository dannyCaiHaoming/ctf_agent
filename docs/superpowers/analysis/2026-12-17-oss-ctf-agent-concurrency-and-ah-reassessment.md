# 開源做題 Agent 並發架構對照與 A–H 優先序重評（2026-12-17）

**狀態：已並入**（2026-12-17）：第一步（V14-1A～1C）與第二步（V14-2A～2C）已全部並入 [V14 並發地基、狀態契約與受控 Agent 內並發設計](../specs/2026-12-17-design-v14-concurrency-foundation-and-intra-agent-parallelism.md) 並通過無模型確定性測試（真實模型行為收益尚未實測）；G3（單題多 `domain-solver` 分支並行）、D（網路原語擴充）與 G4（跨題並行）維持延後待乾淨實測後另案評估。

## 0. 範圍、參與與證據口徑

- **範圍**：純離線軟體與 Agent Harness 架構分析，不涉及目標連線、容器執行、單題解法或利用載荷。
- **參與與交叉核對**：主會話（Gemini 4 Neon）負責開源社區文獻檢索與本倉庫契約盤點；Codex GPT 6.3 Astra High 獨立只讀核對 `apps/launcher/src/`、`apps/opencode-plugin/src/index.ts`、`packages/opencode-bridge/src/server.ts`、`product/opencode/` 與既有離線診斷數據。
- **來源分級**：
  - **已核對本倉庫實碼**：檔案路徑與行號均直接對照當前 `HEAD`（`03c31d5`）。
  - **既有本地調研**：[開源 CTF Skill 與框架調研](2026-11-12-open-source-ctf-skill-survey.md)、[角色架構優化與開源對照](2026-12-04-role-workflow-optimization-and-oss-benchmark.md)。
  - **公開資料檢索**：2025–2026 公開專案文件與論文摘要（`verialabs/ctf-agent`、`usestrix/strix`、`KeygraphHQ/shannon`、`GH05TCREW/pentestagent`、`arthurgervais/mapta`、`aliasrobotics/cai`、`EnIGMA`、`CRAKEN`、`Project Naptime`、`OpenHands`、`Claude Code`），僅作為架構模式參考，不將外部自報成功率當作本倉庫預期收益。

---

## 1. 對「將 G（運行期並發）置於最後」的反思與實碼發現

前期評估曾將 **G（運行期並發）** 排在最末，理由是單次模型呼叫耗時長（V12 三筆 run 模型呼叫時間區間聯集佔總牆鐘 `86.57%–93.42%`）且早期跨題並行遇過供應商限流。經重算數據與核對原始碼，**該判斷存在明顯偏差**，混淆了四種不同層次的並發，並忽略了四個關鍵實碼事實：

### 1.1 V12 並發度實測（基於離線診斷重算）

| 指標 | 樣本甲 | 樣本乙 | 樣本丙 |
| --- | ---: | ---: | ---: |
| 服務牆鐘（s） | 1050.8 | 2100.1 | 1779.0 |
| 模型呼叫聯集佔比 | 89.97% | 93.42% | 86.57% |
| 模型累計時間減聯集（s） | 7.72 | 6.85 | 10.15 |
| 平均在途模型呼叫數（累計／聯集） | **1.008** | **1.003** | **1.007** |
| 已記錄工具獨佔時間（s） | 25.43 | 13.24 | 100.48 |

- 平均在途模型呼叫數接近 `1.00`，代表運行期幾乎 **100% 嚴格串行**。
- 正因單次高推理模型呼叫長尾顯著（P90 達 `37.3–75.1 s`），單線串行在 30–35 分鐘內只能覆蓋約 2 條探索路線；在單題內部重疊「獨立等待」或「只讀分析與動態探測」，即使單次呼叫延遲不變，仍可直接提升單位牆鐘的探索覆蓋率，並透過隔離短生命週期子會話減輕主線上下文膨脹。

### 1.2 四層並發拆解與本倉庫實碼現況

| 層次 | 定義 | 本倉庫實碼現況 | 真實缺口 |
| --- | --- | --- | --- |
| **G1 同輪工具與背景 job** | 單輪多工具並行、慢速 job 非阻塞背景執行 | [control-service.ts](../../../apps/launcher/src/control-service.ts)（L961–998）只在佇列內做狀態檢查，`Outside.execute()` 在鎖外並發執行（HTTP 8 slot、單 session 2 活躍 job、單題 8 活躍 job）；底層 [job-tools.ts](../../../apps/launcher/src/job-tools.ts)（L206, L257–258）已實作 `wait_ms` 非阻塞返回 | ① [index.ts](../../../apps/opencode-plugin/src/index.ts)（L77–79）公開 schema **未暴露 `wait_ms`**，導致 [control-service.ts](../../../apps/launcher/src/control-service.ts)（L3161–3162）每次強制等待終態；② OpenCode `1.19.3` 單輪多工具真實排程尚未在離線指標量化 |
| **G2 單題異質角色並行** | 唯讀靜態／材料分析子代理與動態 Solver 並行 | [control-service.ts](../../../apps/launcher/src/control-service.ts)（L2735–2754, L3629–3667）已有完整原生背景 `task` 生命週期與喚醒通知；但 [opencode.json](../../../product/opencode/opencode.json)（L74–75, L153–154）停用 `recon`/`engineer`，且產品流程強制串行 | 缺少一個**純唯讀、零寫入衝突、零網路副作用**的靜態／附件分析角色（或可並行只讀子代理契約）與動態 `domain-solver` 並跑 |
| **G3 單題多假設分支並行** | 同題同時探索 2 條競爭假設路線 | [control-service.ts](../../../apps/launcher/src/control-service.ts)（L3449）預設 `maxConcurrentSolversPerChallenge ?? 1`，且 L489、L3463–3465 的 `pending`/`declarations` 以 `role` 為鍵；[experience-store.ts](../../../apps/launcher/src/experience-store.ts)（L291–328）雖有資料庫交易保護，但缺分支級目錄與修訂歸屬 | 需先補齊分支歸屬、獨立子工作目錄、共享預算與提前取消契約，不宜僅靠調高單一 slot 數字開放 |
| **G4 跨題批次並行** | 多題同時跑 | [多模型解題工作流手冊](../../multi-model-solving-workflow.md)已有隔離與清理規範 | 僅影響整批吞吐，不縮短單題牆鐘，且受共享 provider 容量限制 |

### 1.3 同步盤點出的三項宿主狀態契約缺口

1. **停滯偵測對結算順序敏感**：[control-service.ts](../../../apps/launcher/src/control-service.ts)（L2651–2663）的 `noteSolverOutcome` 依完成順序累加連續相同指紋，並發工具亂序完成會改變停滯判定。
2. **隔離停止的引用歸屬粒度過粗**：[control-service.ts](../../../apps/launcher/src/control-service.ts)（L758–761）的 `localStop` 按 `sessionID` 過濾發布物，若同一 session 被多次 resume，無法區分哪次 `execution` 產出。
3. **提示詞體積膨脹與自動壓縮關閉**：[opencode.json](../../../product/opencode/opencode.json)（L10–13）關閉 `compaction.auto` 與 `prune`；三大角色檔自 V1 的合計 `13.4 KB` 膨脹至 V12 的 `27.8 KB`（`domain-solver.md` `11.3 KB`、`coordinator.md` `8.9 KB`、`recovery-critic.md` `7,618 / 7,680 B` 僅餘 `62 B`）。

---

## 2. A–H 逐項開源社區對照與本專案取捨

| 項目 | 開源代表模式（公開資料與既有調研） | 本倉庫缺口 | 採用方針（嚴守本倉庫架構不變量） |
| --- | --- | --- | --- |
| **A 回合節奏與預算** | `PentestGPT` 顯式任務樹剪枝；`Shannon` 分階段預算與心跳；`Strix` 子代理獨立 effort 上限 | 單線 11 分鐘固定 turn；停滯判定對結算順序敏感；距全局死線僅餘數秒時仍可能白派 Critic | **B 級**：修正並發順序下的停滯判定、補死線前最小剩餘時間派發防呆；預算變更另案 |
| **B 逾時與隔離搶救** | **`EnIGMA`** 逾時／中止時保留並回傳部分 stdout/stderr；`OpenHands` 落盤 `TaskObservation` 供續接 | 子會話隔離前若未寫工作簿，下輪幾乎盲開；`localStop` 按 session 篩選 refs；job 逾時缺尾段摘要結構 | **B 級**先補 `execution` 粒度歸屬；**A 級**（已授權，待審計）增加 job 逾時去敏部分輸出摘要與隔離後去敏結構化清點（僅計數、狀態碼與已落盤路徑／ref，不含原始輸出與憑據） |
| **C 共享工作區與可見性** | `MAPTA` 同任務共享容器檔案系統；`Strix`/`PentestAgent` 共享結構化事實／憑證庫 | Critic 屬 run 級無 challenge 綁定，且無法讀取同 run 已結算的 `job`/`http` 輸出（V12 出現 7 次拒絕） | **不引入無隔離原始憑證庫**；**A 級**（已授權，待審計）為 Critic 增加顯式 challenge 範圍校驗，允許唯讀分頁查看**同 run、同 challenge、已結算**的去敏文字摘要，維持跨 run／跨題拒絕與通用錯誤文字 |
| **D 工具介面（ACI）** | `EnIGMA` 互動式 ACI 與有界輸出窗口；`Project Naptime`／`XBOW` 混合模式（強隔離沙盒＋型別化工具＋獨立確定性驗證器）；`STRIATUM-CTF` 結構化錯誤自癒 | 本專案的混合架構與 `Project Naptime` 同路，但底層能力與公開 schema 存在落差（`job.run` 隱藏 `wait_ms`、`http.batch` 契約差異） | 先對齊底層已有能力與公開工具契約（見 G1）；新網路原語留待乾淨實測後按證據評估 |
| **E 提示轉代碼** | `STRIATUM-CTF` 協議層校驗；`Shannon` 流水線代碼強制驗證條件 | 部分 RPC 拒絕僅傳自然語言訊息；機械檢查規則與角色提示重疊 | 將固定機械錯誤分類與人類可讀說明分離，把可機械化的狀態檢查留在宿主層，不做自然語言猜測硬閘 |
| **F 上下文與提示瘦身** | **`Claude Code` 子代理上下文隔離**（重型讀檔留子會話、主線只收摘要）；`OpenHands` Condenser；`CRAKEN` 按需檢索 | 三大角色檔膨脹至 27.8 KB；`recovery-critic.md` 僅餘 62 B | 立即瘦身三大角色提示詞（保留全部安全與契約不變式）；搭配 **G2 唯讀分析子代理**將重型靜態讀碼移出主 Solver 上下文 |
| **G 運行期並發** | 四層分工（`OpenHands` 平行工具、`PentestAgent` 背景 worker、`Shannon`/`MAPTA`/`Claude Code` 異質子代理、`Strix`/`verialabs` 多分支競速） | 平均在途呼叫數 `1.003–1.008`；背景 job 未對模型公開；無唯讀並行分析角色；單題多分支鎖為 1 | 依序推進：**G 並發診斷（B 級）→ G1 背景 `job.run` 與 G2 單題唯讀分析子代理並行（A 級，已授權）→ G3 雙分支受控並行（視實測再定）** |
| **H 評測與歸因** | `Cybench` 分離部分進展與終局結果，做配對消融 | V13 已建 `timing`/`lifecycle`/`tools`/`termination`，缺並發重疊度與關鍵路徑指標 | 在 [post-fix-verify.py](../../../tests/manual/post-fix-verify.py) `--diagnostics` 擴充並發與交付回收指標，作為 G 改動的量化驗收尺 |

### 應刻意不學的開源做法

依 [AGENTS.md](../../../AGENTS.md) 架構不變量，以下做法明確排除：
1. 自建 provider 求解循環或繞開 OpenCode 公開 plugin／SDK／server 介面的私有 Agent 框架；
2. 讓模型自行決定身份、作用域、預算、授權或標記 `solved`；
3. 將不同角色放入無隔離的共用可寫目錄，或建立跨角色原始憑證庫；
4. 將未去敏原始輸出、隔離會話原文或未知結果的外部提交自動重發。

---

## 3. 已授權推進排程（V14：第一步＋第二步）

使用者已明確授權依 [多模型開發工作流手冊](../../multi-model-arch-dev-workflow.md) 同時啟動第一步（B 級）與第二步（A 級核心並發包）。兩階段全部改動須先撰寫精確規格、送 Codex GPT 6.3 Astra High 完成獨立架構與安全審計後，再分流委派實作與無模型驗收：

1. **V14-Part 1（B 級：並發地基、狀態契約與提示詞瘦身）**
   - **V14-1A**：擴充 `post-fix-verify.py check --diagnostics` 的 `concurrency` 區段（平均在途呼叫、峰值並發、同 session 工具重疊、背景任務交付與取消資源回收狀態），維持預設輸出逐位元組不變。
   - **V14-1B**：修正宿主並發狀態契約——`localStop` 改按 `execution` 歸屬發布物；`stagnation` 停滯判定改為對並發結算順序穩健；Coordinator 派發前增加全局死線剩餘時間防呆（低於最小有效視窗時拒絕或提醒無效派發）；`ControlDenied` 分離機械錯誤碼與說明。
   - **V14-1C**：瘦身 `product/opencode/agents/{coordinator,domain-solver,recovery-critic}.md`（保留全部既有契約測試必留語句與安全不變式，騰出可持續維護空間），並建立底層／公開工具 schema 一致性測試矩陣。
2. **V14-Part 2（A 級，已獲使用者政策授權，須經 Codex 獨立技術安全審計放行）**
   - **V14-2A（G1 背景 `job.run` 與 B 逾時部分輸出）**：以受控 profile 旗標（預設關閉）開放 `job.run` 既有的 `wait_ms`（`0..30000` ms）非阻塞啟動與既有 `job.read`／`job.cancel` 配合，並於 `timed_out`／`cancelled` 終態快照結構化保留有界去敏尾段摘要，不改變無網路容器隔離與資源上限。
   - **V14-2B（G2 單題唯讀靜態分析子代理並行）**：新增（或啟用專用）純唯讀、零寫入、零網路、零 job 副作用的靜態材料分析子代理，允許與同題活躍 `domain-solver` 並發運行於獨立上下文，僅能唯讀 `materials/`、`published/`、`recon.read` 與 Skill 參考並回傳精簡結構化摘要，不寫工作簿、不改共享狀態，嚴格遵守既有總模型呼叫／token 預算與 `task.stop` 取消契約。
   - **V14-2C（C 受限已結算輸出摘要讀取 ＋ B 隔離後去敏結構化清點）**：以受控 profile 旗標（預設關閉）允許 `recovery-critic` 在顯式提供 `challenge` 且綁定同 run、同 challenge、已結算（`settled` 且非 `cleanup_unknown`）的前提下，透過既有去敏分頁管線唯讀 `job`/`http` 輸出摘要（二進位僅回固定安全摘要，跨 run／跨題維持通用拒絕）；並在子會話隔離且無工作簿交付時，於喚醒／狀態回傳附帶僅含計數、狀態碼分布與已落盤 ref 的去敏結構化清點，絕不包含原始輸出、參數原文或憑據。
3. **明確延後（Non-Goals）**
   - **G3（單題雙分支並行 Solver）**、**D（新增網路原語）** 與 **G4（跨題並行）** 留待 V14 落地並取得乾淨授權實測數據後再立項；本輪不改動 `AGENTS.md`、`CLAUDE.md`、`docs/local-challenges.md`，不啟動 Docker 容器，不執行真實模型求解。
