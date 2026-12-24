# V20：長會話上下文壓縮與准入前壓力閘門

**狀態（2026-12-22）：** 已實作並通過無模型驗收（契約測試、真實引擎加真實插件與 host 的腳本化探針）；真實模型收益未驗證。

## 1. 問題與根因

依據是 V19 ezbean run 的 `model.usage`、`model.call`、`context.pressure` 結構化欄位，以及 OpenCode 2.5.1 引擎行為。

- 第一個 Solver 會話 110 次呼叫，prompt 由 18,418 增至 312,654 token（設定上限 262,144）。終點構成：reasoning 49%、模型輸出 11%、初始內容 6%、其餘（工具結果與投影，相減所得）33%。
- 引擎把輸出額度夾為約 `max(1024, 上限×99% − prompt)`。48 次呼叫只剩 1,024，17 次 `length` 全在其中，14 次零輸出。
- 供應商接受了超過設定上限的 prompt，因此不會出現 overflow 錯誤來觸發恢復。

| 層 | 根因 |
| --- | --- |
| 歷史 | `compaction.auto=false` 同時關閉 overflow 恢復，沒有任何機制縮小歷史 |
| Reasoning | 帶 `tools` 的 DeepSeek 請求必須回傳歷史 `reasoning_content`，不能在 hook 中單獨刪除 |
| 告警 | `context.pressure` 只在 execution 終態評估，准入時不看輸出額度 |
| 協作 | 告警建議新會話，Coordinator 角色檔卻要求截斷時續接原會話 |

## 2. 引擎機制驗證

探針：[auto-compaction-probe.ts](../../../tests/manual/auto-compaction-probe.ts)。真實引擎、本地回應、零真實模型呼叫。

| 觀察 | 對設計的影響 |
| --- | --- |
| 工具循環中途到達門檻會壓縮並在同一 execution 繼續 | 不需 host 自行觸發 `session.compact` |
| 壓縮後請求不含舊 assistant 與 reasoning，工具配對完整 | 合乎供應商協議地移除 reasoning |
| 壓縮後原派單訊息不在請求與 `session.context` 中 | 必須由 host 重新錨定（§4.2） |
| `session.compaction.ended` 可晚於下一次 `context` hook | 不能只靠事件重置可見版本（§4.2） |
| `message.list` 的 `compaction` 訊息帶 token，正規化時被略過 | 壓縮用量沒有計入 observable budget（§4.3） |
| 摘要格式錯、摘要到上限、hook 拒絕都使 execution 以 `idle failed` 結束 | 失敗會收束，不懸掛；沿用 child 失敗路徑 |

## 3. 開源解題與滲透 agent 對照

只讀源碼或論文摘要，未執行外部代碼。

| 項目 | 做法 | 本設計的取捨 |
| --- | --- | --- |
| [Strix](https://github.com/usestrix/strix/blob/main/strix/llm/compaction.py)（`40703ea`） | 接近視窗時摘要舊段、保留近期原文；序列化時丟棄 reasoning；摘要要求逐條列出發現、死路與精確值；overflow 時強制壓縮 | 採用保留準則；引擎模板沒有死路一項，由 hook 補上 |
| [verialabs/ctf-agent](https://github.com/verialabs/ctf-agent/blob/main/backend/agents/codex_solver.py)（`3366d56`） | 小於 200K 視窗的模型在 70% 時呼叫原生壓縮；overflow 視為終止 | 同樣用原生壓縮；門檻取 75% |
| [PentestAgent](https://github.com/GH05TCREW/pentestagent/blob/main/pentestagent/llm/memory.py)（`2a00077`） | 在可用預算的 60% 時增量摘要、保留最近 10 則；切點不落在工具配對中間 | 配對由引擎保證 |
| [PentAGI](https://github.com/vxcontrol/pentagi/blob/main/backend/pkg/csum/chain_summary.go) | 按段落與位元組上限摘要；目前段落 50 KiB、單對 16 KiB；為需要 `reasoning_content` 的供應商保留一則 | 佐證不能直接刪 reasoning |
| [NYU CTF agents](https://github.com/NYU-LLM-CTF/nyuctf_agents/blob/main/nyuctf_multiagent/conversation.py)（`612190f`） | 只留最近 5 個工具結果，單則 25,000 字元 | 不採用：本項目最大宗是 reasoning，逐步遮蔽又會破壞前綴快取 |
| [CHAP](https://www.ndss-symposium.org/wp-content/uploads/lastx2026-42.pdf) | 交接摘要給全新 agent；摘要報告成功率 27.3%→36.4%、token −32.4%，樣本僅 11 題 | 支持飽和會話改派新會話；同時提示交接會丟資訊 |

## 4. 設計

### 4.1 啟用原生壓縮

[opencode.json](../../../product/opencode/opencode.json) 設為 `auto: true`、`background: false`、`buffer: "25%"`、`keep.tokens: 15000`。學習用引擎保持 `auto: false`。

- 262,144 視窗下預留 65,536，可容納 32,000 輸出與實測最大單步增長 21,464；引擎預設 15% 只有 39,321，不足。
- 關閉背景摘要，避免並行呼叫干擾准入與記帳。

### 4.2 插件：壓縮前後的狀態連續性

`context` 與 `compaction` 兩個 hook 共用同一套請求修飾，使兩種請求的前綴一致。

- **背景完成通知：** 壓縮前先接收尚未處理的通知並附上完成事實，避免通知被摘要吞掉而永不送達；其 id 隨壓縮的 `model.call` 送出。
- **重新錨定：** `session.context` 出現新的 `completed` compaction 時，在 checkpoint 訊息後附上最近一次派單原文（最多 8,192 B，超出則標明截斷）與完整 host 投影。內容按 compaction id 只計算一次，之後逐字重用，保持前綴穩定。找不到對應 checkpoint 訊息時拒絕請求。
- **可見版本：** 以 compaction id 判定重置；晚到的 `ended` 事件不得清掉已重新送達的版本。
- **保留準則：** 壓縮 hook 附上固定文字，要求在既有模板段落內逐條保留已試失敗的路線及原因、精確值、artifact ref、工作簿條目 id 與未完成 job。不新增模板標題，不含題目專屬內容。

### 4.3 記帳與可靠性

- `session.messages` 在 `data` 之外另回傳 `compactions`（id、狀態、時間、token），不混入訊息列表，結果分類器不變。`completed` 與 `failed` 的用量都計入會話用量與 observable budget；缺 token 時標記不完整，不填 0。
- 壓縮事件轉成模型事件：`started`／`delta` 是串流活動，避免閒置計時誤判；`ended`／`failed` 結算該次壓縮呼叫並回填用量。事件晚到時仍歸屬原壓縮呼叫，不得結算後續的 primary 呼叫。
- `roleMaxOutputTokens` 不套用於壓縮呼叫：摘要被截斷會使整個 execution 失敗。壓縮仍受剩餘 token 預算限制。
- `context.pressure` 只評估最後一次壓縮之後的呼叫，避免對已壓縮會話繼續建議新會話。

### 4.4 准入前壓力閘門

新增選填預算 `contextClosureMinOutputTokens`（1,024–16,384）。缺省時行為不變。宣告的模型輸出上限不大於此值時，啟動前拒絕設定。

- primary 准入時，引擎回報的 `maxTokens` 不大於此值即為飽和；直接使用引擎事實，不另行估算 token。
- `domain-solver` 飽和時進入既有單向收束，原因 `context_pressure`；已准入的呼叫照常送出。
- 會話最後一次 primary 呼叫飽和，且其後沒有成功壓縮時，拒絕以原 `task_id` 續接任何角色，並提示新建會話。
- Coordinator 角色檔改為：出現 `context_pressure` 或續接被拒時新建會話，優先於截斷短續接。

正常情況由 §4.1 先觸發；本閘門只處理壓縮未生效或設定過小的情況。

## 5. 驗收

- 契約測試覆蓋 §4 每一條，含事件早到、晚到、重複壓縮、壓縮失敗、重試與 Coordinator 背景通知。
- 探針加入真實產品插件與 `ControlService` 的組合，確認壓縮後首個請求含派單原文與完整投影、後續前綴不變、用量入帳、無逾時誤判。
- 缺省 `contextClosureMinOutputTokens` 時，既有審計形狀不變；lint 基線不調高。

## 6. 限制

- 摘要由模型產生，可能遺漏；可信事實仍以工作簿與 artifact 為準。
- 壓縮次數、摘要品質、快取成本與解題率需要另行授權的真實 run 才能判斷。
- 摘要格式錯時引擎自行重試一次；仍失敗則按 provider 錯誤處理：child 在隔離額度內可重派，root 會停止整個 run。
- 壓縮呼叫計入全域模型呼叫總數、觀察 token 與用量記帳。自 V27 起不再計入回合呼叫數、`staticAnalystMaxModelCalls` 與 `solverClosureGraceCalls`，也不觸發 `turn_model_calls`；`solverClosureGraceMs`、時間觸發與唯一 execution 檢查仍適用（[V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3）。
- `context_pressure` 收束與其他非 `time_reserve` 收束一樣，計入 Critic 複核建議。
- 探針的 host 模式以 Coordinator 會話執行；`domain-solver` 閘門與續接拒絕只有契約測試覆蓋。
- 大型工具輸出改存 artifact、reasoning 強度調整不在本輪。
