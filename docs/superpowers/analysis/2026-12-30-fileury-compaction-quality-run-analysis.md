# 2026-12-30 Fileury 壓縮品質驗收 Run 分析

**狀態：** 現行（2026-12-30）。本檔為離線分析，只記錄結構化事件、流程落差與通用改進方向；不記錄 flag、候選內容、payload、利用鏈、端點或可直接重放的樣本。

## 0. 範圍、版本與證據邊界

- **分析對象：** `eval-fileury-20261230-compaction-quality-30m` 單題 run `run_0956c54d-9681-4cdf-9547-a815f5c3d961`（`ef3cd2fb`，30 分／5,000,000 observable tokens，384k context／64k maxTokens）。
- **對照基線：** 同題已解 run `eval-pi-fileury-20261229-30m`／`run_0fb1cdf2-0163-4bef-b716-868722696939`（`306b25e1`，30 分／3,000,000 tokens，128k context／32k maxTokens）。
- **公開 writeup：** 只引用既有[四題未解分析](2026-12-29-minimal-agent-four-run-writeup-capability-gap-analysis.md) §2.2 的方法階段主線：Java 反序列化入口 → 直接鏈被框架黑名單阻擋 → 次級反序列化路徑＋classpath 檔案寫入／類別載入原語 → 觸發執行／讀取 flag。
- **資料邊界：** 只讀 `scripts/trace.ts` 可還原的結構化事件、`state/run.json`、`evidence/completion-results.json` 與批次報告；未讀 `solution/`、`tests/`、oracle、原始 transcript 或工具原始輸出。公開 writeup 僅用於方法階段對照。
- **限制：** 每組 n=1；本次工作階段無多模型委派工具，未做獨立審計；不能由單次 run 宣稱壓縮品質調整造成解題收益或失敗。比較的兩次 run 視窗／輸出上限與壓縮次數不同，只能做流程層對照。

## 1. 結果對照

| 指標 | 本次 `ef3cd2fb` | 已解 `306b25e1` |
| --- | ---: | ---: |
| 結果 | deadline_exceeded、unsolved；1 提交 rejected `wrong_answer` | completed、solved；1 提交 accepted |
| 牆鐘 | 30.0 分 | 28.0 分 |
| Model calls | 261（turn 260＋compaction 1） | 212 |
| Observable tokens | 592,442（lowerBound；2 次用量不可得） | 518,976（非 lowerBound） |
| Jobs／HTTP hops／讀檔 | 196／48／11 | 169／21／7 |
| 壓縮次數 | 1（24.6 分；330,831 tokens；32.6s） | 3（7.9／18.0／26.1 分；約 112k tokens） |
| 候選 publish | 29.1 分 | 27.8 分 |
| 第一次提交 | 29.2 分，40-byte 錯誤格式 → wrong_answer | 28.0 分，43-byte 正確格式 → accepted |
| 驗證 | 29.4 分送 verifier（剩約 36s），30.0 分 cancelled | 未呼叫驗證 |
| Notes | 1 條 `fact`（24.6 分），0 條 `next` | 0 條 |
| Exploration plan／result | 0／0 | 0／0 |
| 重複操作事件／提醒 | 0／0 | 1／1 |

## 2. 時間去向

| 項目 | 數據 |
| --- | ---: |
| 牆鐘 | 30.0 分 |
| solver 模型回合 | 260 次，合計約 23.0 分（平均 5.3 秒／次） |
| 工具執行合計 | 約 7.0 分 |
| 其中 `ctf_job_run` | 196 次，中位數 1.1 秒、平均 1.9 秒（合計約 6.3 分） |
| 其中 HTTP／callback | 48 次（合計約 0.1 分） |
| 壓縮 | 1 次，32.6 秒 |
| 每次模型回覆的工具呼叫數 | 247/260 次只有 1 個；11 次 2 個、1 次 3 個 |
| 工具呼叫總數 | 272 次／259 個有工具的回合 |
| 平均 context | 約 151k tokens（已解 run 約 61k） |
| 每回合平均延遲 | 5.32 秒（已解 run 5.56 秒） |
| Reasoning／輸出 | reasoning 字元 142,242（平均 547／回合）；輸出 token 213,874（含 reasoning 159,589） |

- 單輪模型延遲與已解 run 幾乎相同；差異在回合數多 51 次（260 vs 209）與工具實驗量較高。
- 壓縮 32.6 秒只占牆鐘約 1.8%，且壓縮後重注正常送達；沒有證據顯示壓縮造成資訊遺失。

## 3. 本次實際流程

1. 0–5 分：Recon；0.3 分 Skill 路由注入 `deserialization-and-chains`、`cve-java-jvm`，0.6 分注入 `template-and-expression`，分別在第 7／8／12 次請求送達；13.8 分 `xxe-and-xml-parsers` 因 challenge_limit 延後未注入。
2. 5–24.6 分：大量 job／HTTP 實驗（全場累計 196 jobs／48 HTTP hops／17 writes／11 reads）；0 次 `ctf_exploration_plan/result`、0 條 `next` note。
3. 24.6 分：寫下唯一 1 條 `fact` note，隨即觸發唯一一次壓縮（330,831 tokens、32.6 秒）；重注訊息 2,522 bytes，含任務授權範圍、筆記、宿主狀態與續做原則，於第 217 次請求送達；無 `compaction.headroom`、無退回、無 `retrieval.error`。
4. 25–29.1 分：繼續實驗；29.1 分 publish artifact／package 產出候選。
5. 29.2 分：第一次提交 40-byte 錯誤格式，oracle-first 被拒 `wrong_answer`。
6. 29.3–29.4 分：改成題面要求的 43-byte 格式，重新 publish；29.4 分送 `ctf_verify_candidate`，當時剩約 36 秒。
7. 30.0 分：verifier 跑 35.9 秒後被 deadline 取消、未登記報告；修正後的候選從未提交。

## 4. 正確流程與實際流程

### 4.1 公開 writeup 方法主線

```mermaid
flowchart TD
  A[Recon：辨識 Java 反序列化入口<br/>與框架黑名單] --> B{直接 gadget 鏈可用？}
  B -- 是 --> D[建立並驗證利用]
  B -- 否／被黑名單阻擋 --> C[轉向次級反序列化路徑<br/>classpath 檔案寫入／類別載入原語]
  C --> E[最小動態實驗確認原語]
  E --> D
  D --> F[觸發執行／讀取 flag]
  F --> G[依題面格式正規化 flag]
  G --> H{已有 wrong_answer？}
  H -- 否 --> I[oracle-first 直接提交]
  H -- 是 --> J[先送獨立驗證<br/>並預留足夠驗證時間]
  I --> K[accepted]
  J --> K
```

### 4.2 本次 agent 實際流程

```mermaid
flowchart TD
  A[0–5 分：Recon<br/>0.3 分注入 deserialization-and-chains、cve-java-jvm<br/>0.6 分注入 template-and-expression] --> B[5–24.6 分：大量 job／HTTP 實驗<br/>196 jobs／48 HTTP hops／11 次讀檔<br/>0 exploration plan／result、0 next note]
  B --> C[24.6 分：寫下 1 條 fact note<br/>觸發唯一一次壓縮<br/>330,831 tokens、32.6 秒]
  C --> D[壓縮後重注任務＋筆記＋宿主狀態<br/>25–29.1 分繼續實驗]
  D --> E[29.1 分：產出候選<br/>publish artifact／package]
  E --> F[29.2 分：第一次提交<br/>40-byte 錯誤格式]
  F --> G[oracle-first 被裁判拒絕<br/>wrong_answer]
  G --> H[29.3–29.4 分：改成題面要求的 43-byte 格式<br/>重新 publish artifact／package]
  H --> I[29.4 分：送 ctf_verify_candidate<br/>當時只剩約 36 秒]
  I --> J[30.0 分：verifier 跑 35.9 秒後<br/>被 deadline 取消、未登記報告]
  J --> K[修正後的候選從未提交<br/>deadline_exceeded／unsolved]
```

## 5. 落差與核心原因

1. **格式未先歸一化（決定性錯誤）：** 第一次提交使用 40-byte 錯誤前綴，被拒 `wrong_answer`；模型在送驗證前的自述已知道題面要求的格式，卻先用原始內容格式提交，浪費唯一一次 oracle-first 機會。
2. **驗證太晚且同步阻塞：** 被拒後 oracle-first 資格因 prior `wrong_answer` 關閉，只能先送驗證；29.4 分才 dispatch，只剩約 36 秒，verifier 35.9 秒後被 deadline 取消，修正後的 43-byte 候選從未送出。
3. **知識送達不是瓶頸：** 三份方法參考在 0.3–0.6 分即注入並於第 7／8／12 次請求送達；公開 writeup 給的是方法方向，不是目標特定的 class／原語，仍需在目標上枚舉與實驗。
4. **執行粒度為序列單工具：** 247/260 個回合只有 1 個工具呼叫；每個假設成本約模型往返 5.3 秒＋job 1.9 秒，196 jobs／260 回合即用盡 30 分鐘；單輪延遲與已解 run 相近（5.32s vs 5.56s），差別在回合數多 51 次與實驗量較高。
5. **缺少收斂與配速機制：** 0 次 exploration plan／result、0 條 `next`、唯一 1 條 `fact` 在 24.6 分才寫；沒有 stall guard 或時間過半強制換策略，廣度枚舉持續到 29.1 分才產出候選。
6. **壓縮與視窗不是主因：** 壓縮只占 32.6 秒且重注正常；平均 context 151k 對已解 run 61k，但每回合平均延遲相近，沒有證據顯示 384k 視窗或壓縮策略造成本次失敗。

## 6. 開源做題 agent 的對照做法

| 做法 | 代表系統 | 對應本次缺口 |
| --- | --- | --- |
| CodeAct／持久執行環境：一次工具呼叫跑腳本迴圈批次探測，只回摘要 | OpenHands CodeAct、SWE-agent ACI、EnIGMA 互動式工具 | 把 196 jobs／260 回合壓成批次實驗，直接減少 5 秒級模型往返 |
| 平行 tool calls／子代理 | Claude Code 平行工具呼叫與 subagents、OpenHands delegation | 同回合送多個獨立探針，或並行探索分支 |
| 顯式任務狀態／待辦清單 | Cybench 五欄結構、PentestGPT PTT、D-CIPHER planner／executor、Cline Plan/Act、Claude Code TodoWrite | 強制外顯「已否定什麼、下一個最小實驗」，避免壓縮或長探索後失去收斂 |
| 進度停滯偵測與預算配速 | OpenHands condenser `minimum_progress`／hard reset、VulnClaw stall guard、BoxPwnr 60% 觸發 | 時間或 context 過半、連續無新進展時強制換策略，保留收尾時間 |
| 觀察折疊＋證據回查 | SWE-agent `LastNObservations`、OpenHands condenser、VulnClaw 分層預覽與 evidence ref | 壓低每輪 context 與延遲，避免重讀同一批輸出 |
| 提交前格式檢查與收尾預留 | 部分 CTF agent 的 submit tool 先檢查格式或由 host 正規化 | 避免錯格式浪費唯一 oracle-first，及驗證撞 deadline |

## 7. 核心缺口與對應方案（結論）

本次 run 的失敗可直接歸到四個缺口，依影響排序如下；每個缺口對應一個方案，四者互補，不能只做收尾而略過探索效率。

| 排序 | 缺口（本次證據） | 對應方案 | 落點 |
| --- | --- | --- | --- |
| 1 | **序列單工具回合**：247/260 回合只有 1 個 tool call；196 jobs／260 回合把 30 分鐘用滿，每個假設約 6–7 秒（模型 5.3s＋job 1.9s） | **A 批次實驗＋平行呼叫**：一次 job 跑多個候選變體並回摘要表；同回合批次送出互不依賴的探針 | `tools.ts` `ctf_job_run`、`job-tools.ts`、`product/agents/solver.md` |
| 2 | **沒有收斂與配速**：0 次 exploration plan／result、0 條 `next`、唯一 1 條 `fact` 到 24.6 分才寫；廣度枚舉到 29.1 分才產出候選 | **B 外部任務狀態＋stall guard**：時間／context 過半仍無 `next`／plan 時由 host 提醒並要求收斂；連續無新結論時要求換方向；尾段保留候選／驗證時間 | `agent.ts` turn_end、`solve.ts`、`compaction.ts`、`product/agents/solver.md` |
| 3 | **每輪 context 成本高**：平均 151k tokens、cacheRead 39M；壓縮前 330k；重讀同一批輸出雖已減少，但每輪仍帶著全部歷史 | **C 觀察折疊＋證據回查**：舊工具結果以 Pi `context_edit` 換成有界預覽（工具名、參數摘要、exit、digest、ref），原文留宿主可回查 | `agent.ts`（`message_end`／`context_edit`）、`compaction.ts` |
| 4 | **收尾失誤**：29.2 分錯格式浪費 oracle-first；29.4 分才送驗證，36 秒後被 deadline 取消 | **D 提交前格式檢查＋驗證時間保護**：host 依題面格式預檢候選；剩餘時間不足時不啟動同步驗證 | `tools.ts` `ctf_completion_request`／`ctf_verify_candidate` |

**優先序建議：A > D > B > C。**

- **A 最優先**：它是本次「有知識卻慢」的核心原因，也是唯一能把 30 分鐘預算從 260 回合釋放出來的改動；效果可離線驗證（工具行為），且不依賴模型是否採用新提示。
- **D 次之**：改動最小、與模型行為無關，直接封住本次兩個決定性失誤；即使 A 讓探索提前收斂，沒有 D 仍可能在最後一步失敗。
- **B 第三**：補上 0 plan／0 next 的收斂缺口，但屬提示層，效果依賴模型採用，需真實 run 驗證。
- **C 最後**：本次平均延遲與已解 run 相近（5.32s vs 5.56s），顯示 context 成本不是這次變慢的主因；等 A／B 上線後若量測顯示舊觀察主導視窗成長，再做折疊。

- 以上皆為通用方法改進，不寫入單題解法或答案；真實效果需另取授權以相同設定做對照。
