# 2026-12-19 V17 Web 批次未解題並發診斷與通用優化方向

**狀態：** 離線工程分析（2026-12-19）。本檔只沉澱結構化訊號、通用失敗模式與工程優化方向，不記錄 flag、解法、payload、利用鏈或單題可重放步驟；不對應任何真實模型授權，也不代表後續修復已實測。

## 0. 範圍、證據與口徑

- **對象：** V17（commit `61f8afa`、OpenCode `2.5.1`、`volcano-plan/volcengine/deepseek-v4.1-flash`、35 分／3M、並發開啟）10 題 web 批次中未解出的 6 題；同批另 4 題解出，證明 candidate／verification／trusted submission 路徑在該批可正常運作。
- **資料邊界：** 只讀 `state/run.json`、`progress.md` 摘要段落、`progress.jsonl` 結構化欄位、`evidence/control-audit.json`、`evidence/model-calls.json`、`evidence/completion-results.json`、`evidence/publications.json`。未讀 `evidence/messages-*.json`、原始 transcript、題目附件、`solution/` 或 flag 內容。
- **批次目錄：** `~/Documents/pentest-agent-run-data/eval-v17-web-20261219-batch10-35m/`（倉庫外）。
- **方法：** 依 [未解題診斷與能力缺口復盤手冊](../../unsolved-challenge-diagnosis-playbook.md) 五步流程，以 6 份獨立唯讀分析並行產出後，由主控交叉核對計數與 `seq`。

## 1. 先排除硬邊界

6 題共同條件：同版本、同模型、同預算、單次 run；全部 `status=completed`、`stopReason=completed`、`warnings=[]`、`targetUnreachable={}`；模型呼叫 failed／cancelled／retry／timeout 皆 0；皆 0 candidate、0 completion。

| 題目 | 耗時 | 模型呼叫 | Observable tokens | `finish=length`（output=0） | `job.run` | 工作簿終態（結構化計數） |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| bypassit2 | 23.9 分 | 196 | 686,486 | 22（20） | 62/64 | facts 5、refuted 1、answered 5、dropped 1 |
| ezbean | 31.3 分 | 174 | 639,090 | 18（13） | 46/64 | facts 11、open hyp 1、refuted 1、answered 3、dropped 1 |
| wee1 | 26.3 分 | 224 | 866,497 | 35（28） | 64/64 | facts 6、open hyp 1、refuted 1、tested_non_exec 1、answered 2、dropped 2 |
| Fileury | 20.7 分 | 205 | 519,946 | 40（36） | 64/64 | facts 1、open hyp 2、refuted 0、answered 2、dropped 2 |
| MHGA | 22.8 分 | 178 | 585,527 | 22（17） | 64/64 | facts 6、refuted 1、answered 3 |
| next-challenge | 30.6 分 | 148 | 602,063 | 21（16） | 33/64 | facts 12、supported hyp 1、answered 6、dropped 1 |

- 6 題皆在 deadline 前約 **3.8–14.3 分**結束；最高 token 用量 866K（上限 3M）。不是 deadline、總 token、環境供給、授權或網路阻塞。
- 6 題 `unreviewed_refutations=0`；最新 refuted 皆有進最後 Critic `reviewed_ids`（若有 refuted）。
- **合計：** 1,125 次模型呼叫中 **158 次 `finish=length`**，其中 **130 次 `output=0`**；平均每呼叫 input 約 2.1K tokens，遠低於 128K context。這不像 context window 不足，較像單次 reasoning／output 上限與續跑契約問題。

## 2. 六題結構化診斷

> 下列僅列宿主可觀察的結構化訊號與 `seq`；不列具體題面、端點、套件、利用步驟或解法。

### 2.1 bypassit2

- `finish=length` 22 次（20 次 output=0）；3 次 solver 任務失敗；`job.run` 62/64。
- 判別分支由 open 轉 `dropped`（seq 1663→1882），`hypotheses_test_writes=0`；最終 refuted #147 有 job 執行與發布（seq 1801/1804），但最後 Critic（seq 1929）自述關鍵子路徑未直測。
- Critic 對同一批 refs 多次 `artifact_source` 被拒（seq 1592/1595/1601/1603、1902/1908），稍後才可讀（seq 1918/1921）。
- 主要缺口：Gap 2／P5、Gap 3／P6（窄範圍語意型）、P1 工具可讀性與輸出截斷、尚有 11 分與 2 jobs 即收束。

### 2.2 ezbean

- 4 次同 outcome fingerprint 的 HTTP 結果觸發 stagnation closure（seq 631）與 closure cap（seq 700），當時 solver 已有尚未送出的探針；之後重派才繼續。
- 最後停止前仍有最便宜的判別對照未執行；Critic（seq 1746）自述屬高信度推斷非已證；Coordinator 於 seq 1794 收束。
- `finish=length` 18 次；1 次 child 空結果失敗（seq 1238）後 resume；Critic 讀取權多次被拒。
- 主要缺口：Gap 2／P5、Gap 1／P4（範圍措辭）、P1 stagnation 判定與截斷。

### 2.3 wee1

- 早期非判別否定由 Critic（seq 1165）抓到並 redirect；後續 #141（seq 1554）仍以靜態 file 支撐一個 `tested` premise（`tested_non_exec=1`），Critic（seq 1741）接受。
- `job.run` 64/64 在約 11.5 分耗盡；Critic 建議的 0-job 讀取被 workspace path policy 拒絕（seq 1802/1804）。
- `finish=length` 35 次（28 次 output=0）；2 次 child task 失敗（`multiple_assistants`、0 text）；#148 未測即以 dropped 關閉（seq 1760）。
- 主要缺口：Gap 3／P6、job 配額與渠道可見性、P1 輸出截斷與工具契約。

### 2.4 Fileury

- `finish=length` 40 次（36 次 output=0）；6 個 solver execution 中 4 個空終稿；`job.run` 64/64。
- 停止理由宣稱 job 用盡等於沒有可用觀測路徑，但宿主紀錄顯示最後一個 job（seq 1443）之後 HTTP 仍成功執行（seq 1451/1489/1507/1527）。
- 最後 Critic note（seq 1639）之後，Coordinator 又新增 dropped 條目（seq 1655/1670），再以 `skip_review_reason` 收尾（seq 1678）。
- static-analyst 12-call cap 後 `refs=0`；archive 成員路徑與 artifact 讀取多次被拒（seq 197/199/258/261、1615/1621）。
- 主要缺口：P1 輸出截斷／工具可讀性、停止契約與 post-Critic 變更覆蓋、證據類型標示與可讀性。

### 2.5 MHGA

- 最後 Critic（seq 1635）明確指出 refuted hypothesis 文字超出其 formal `scope`；fact 138 為有限搜索負面。
- 常數 HTTP 回應與 callback 0 事件缺少陽性對照（callback 自測 HTTP 被 scope 拒，seq 1456），仍被用於收束推論。
- `tested×1` 只覆蓋窄分支；早期條目 `evidence_refs` 為空、部分僅角色自述（Critic 1 seq 1282）。
- `job.run` 64/64，首個 solver 消耗 60 個；最後剩約 12 分時停止；`finish=length` 22 次。
- 主要缺口：Gap 1／P4、Gap 2／P5、Gap 3／P6、配額分配。

### 2.6 next-challenge

- 6 題中**最少已證實典型 Gap**的一題：終態負向 facts 有先行讀碼與 http/job 執行；最後 Critic（seq 1449）涵蓋最新負向 facts。
- `finish=length` 21 次，含 3 通 160–172 秒長截斷；`job.run` 33/64；接近 reserve 才收束。
- 小型呈現缺口：#108 supported+has_test 的 `evidence_kinds` 只有 file（同 execution 實際有 http/job）；Critic 後 dropped #140 未進 `reviewed_ids`。
- 主要缺口：輸出截斷摩擦、全稱否定缺 scope／filter 結構化欄位、Critic 後 dropped 覆蓋；不宜強行歸因 harness 阻塞。

## 3. 跨題共同模式

### 3.1 已證實

1. **輸出截斷與空終稿（6/6）**：158 次 `finish=length`、130 次 output=0；宿主 `failedCalls=0` 未把它列為失敗或警告，部分 child 任務因此空結果／失敗／續跑。
2. **配額與跨渠道可見性（4/6 高壓或耗盡）**：wee1、Fileury、MHGA 64/64，bypassit2 62/64；角色對「哪個渠道仍可用」的判斷可能與宿主事實矛盾。
3. **證據出處、判別力與範圍（至少 5/6）**：Gap 2／P5（非判別實驗）、Gap 1／P4（範圍膨脹）、Gap 3／P6（static premise 被計入 tested 或窄範圍執行支撐 wider 主張）；Critic 多次無法讀取 refs／artifacts。
4. **停止前殘差與 post-Critic 變更（4/6 有訊號）**：6 題皆提前停止；雖 `unreviewed_refutations=0`，但 answered／dropped／post-Critic 變更未完整進最後 Critic 視野；`skip_review_reason` 可覆蓋宿主可執行性事實。
5. **工具契約與 stagnation 摩擦（5/6）**：workspace／artifact 可讀性不一致、`tool.before` 與 `tool.execute` 判定不一致、static-analyst cap 後交接缺口、stagnation fingerprint 過粗。

### 3.2 未證實或未見

- 環境依賴／映像阻塞、授權／網路阻塞、deadline 或總 token 上限截斷：未見。
- P2 知識送達斷裂：未見一致證據；多題有 skill／reference 訊號，但是否轉化為決策改變未驗證。
- Gap 4／P7 舊掃描早於讀碼：未見明確時序倒置；但結構化欄位缺 scope／filter，全量否定不可機械審計。
- Gap 5／P8 經典「未審新否定即停止」：6 題 `unreviewed_refutations=0`，未見。
- P10 多子項流失、P11 facts→facts 暗改口：未見明確形態；P9 的 answered 過寬與 post-Critic dropped 覆蓋為相鄰風險。

## 4. 通用優化方向（P0–P5；先不做多模型）

> 所有方向均應落在宿主機械層、工作簿 schema／角色契約與通用方法資產；不得寫入單題名稱、端點、套件、payload 或解法指紋。先不做多模型競速／多模型 lane／模型路由；角色能力優化限於同一模型下的契約、context 與流程。

| 優先級 | 方向 | 核心改動 | 驗證方式 |
| --- | --- | --- | --- |
| **P0** | 離線 replay 與失敗指標 | 以 6 題結構化 run 為 fixture，建立 truncation、job burn、scope、evidence readability、post-Critic writes、stop readiness 偵測與報表 | 無模型 replay + 契約測試 |
| **P1** | 宿主機械層 | `finish=length`／空 child result 警告與續跑；分渠道 capability snapshot；job／驗證配額保留；host-derived evidence provenance；stop gate；stagnation fingerprint 修正；ref 可讀性一致化 | 無模型契約測試 + L1/L2 |
| **P2** | 流程與角色契約 | 探索／整合兩階段；微輪契約（假設→預測→工具→artifact→短結果）；Critic stop-reviewer mode；候選前 readiness；post-Critic 變更覆蓋 | 無模型契約測試 + 既有 run replay |
| **P3** | Skill／Reference | 通用方法卡（判別實驗、負面主張、artifact-first、配額感知、callback 陽性對照、source/runtime 分歧）；knowledge funnel 量測 delivered→read→applied | 契約測試 + 文件索引；真實收益另需授權 |
| **P4** | 同一模型下的 agent 能力（不做多模型） | 角色 context 分區、Critic 獨立 context、結構化 workbook schema、停止理由分欄、pre-mortem／判別預測欄位；暫不做多模型競速與跨模型路由 | 無模型契約測試；模型行為另驗證 |
| **P5** | LLM context／輸出長度 | 量測 per-call prompt/reasoning/output；角色輸出上限與續跑；phase compaction；大型 tool output 轉 artifact pointer；避免只換更大 context | 契約測試 + L2；真實 run 另授權 |

### 4.1 明確非目標

- 不新增自建 provider 求解循環、JSON 動作協議或 Agent 框架；維持 OpenCode 公開 plugin／SDK／server 介面與宿主權威。
- 不啟動 Docker 題目、不連線目標、不跑真實模型；本輪僅工程實作與無模型驗證。
- 不寫入單題解法、flag、payload、端點或題目專屬提示。
- 不調高 `docs-lint`、`repo-boundaries`、角色位元組或插件描述位元組基線。
- 暫不做多模型競速、多模型 lane、跨模型路由、SFT／GRPO／GEPA 或 live CTF 評測整合。

## 5. 開源參考與取捨

既有調研已覆蓋 EnIGMA、D-CIPHER、PentestGPT、Cybench、CAI、VulnClaw、HackSynth、AIxCC CRS 等，見 [開源 CTF skill 調研](2026-11-12-open-source-ctf-skill-survey.md)、[角色流程與 OSS 對照](2026-12-04-role-workflow-optimization-and-oss-benchmark.md) 與 [並發架構與 A–H 重評](2026-12-17-oss-ctf-agent-concurrency-and-ah-reassessment.md)。

本次補充查閱的專案（README 宣稱均為自報，未獨立驗證；只借設計，不直接搬程式）：

| 專案 | 可借鑑 | 限制／取捨 |
| --- | --- | --- |
| [verialabs/ctf-agent](https://github.com/verialabs/ctf-agent) | 多模型同題競速、coordinator 讀 solver traces、cross-solver message bus | 52/52 為自報且無消融；本輪不做多模型，僅記錄為後續候選 |
| [CTFusion](https://github.com/kaist-hacking/CTFusion) | live CTF 評測、per-agent isolation、first-correct submission | 研究原型；本輪不做 live 評測，只借評測邊界概念 |
| [open-ctf-env](https://github.com/westonbrown/open-ctf-env) | trajectory、SFT／GRPO／GEPA、process reward | 訓練結果仍在進行；本輪不做 post-training |
| [Opencode-for-CTF](https://github.com/h1kibi/Opencode-for-CTF) | `Evidence.md`、route policy、fast/expert lanes、shared-state concurrency、引用式 RAG | 僅支援 OpenCode 1.19.4、2.x 不支援；只借概念，不整合程式 |
| [trove-skill](https://github.com/vestjoe/trove-skill) | 每個值回到來源 quote、區分 tool／AI／使用者來源 | 工具 parser 偏滲透測試；只借 evidence provenance 原則 |
| [ais3-llm-seceval](https://github.com/Sean-Hawks/ais3-llm-seceval) | final flag 與 intermediate progress 分開評估、failure stage、claim-evidence ledger | 評測資料集與 harness，不是 runtime |

## 6. 建議落地順序與驗收

1. **P0：** 建立離線 replay 與失敗指標，先把 6 題結構化 run 轉成可重複的契約測試 fixture。
2. **P1：** 修宿主機械層（截斷、渠道矩陣、配額保留、evidence provenance、stop gate、stagnation、可讀性）。
3. **P2：** 修流程與角色契約（兩階段、微輪、stop reviewer、候選前 readiness、post-Critic 覆蓋）。
4. **P3：** 補通用方法卡與 knowledge funnel，不寫單題提示。
5. **P4／P5：** 同一模型下的角色 context 分區、結構化 schema 與輸出長度／compaction；不做多模型。

**驗收判據（無模型層）：**

- `npm run typecheck`、`npm run build`、`npm test` 全綠，`docs-lint`／`repo-boundaries` 基線不調高。
- 對 6 題既有 run replay，能機械偵測 `finish=length`／output=0、channel 剩餘量、不可讀 ref、scope 缺失、post-Critic writes、stop readiness 缺口。
- 新契約測試覆蓋正向場景、原始失敗反例與邊界條件；不得以削弱既有斷言換取通過。
- 真實模型行為收益、解題率與成本變化不在本輪驗證範圍，需另行取得對象、模型與預算授權後再測。

## 7. 紅線自檢

- **無寫死派單：** 未提出任何單題下一輪必測路線或一次解出驗收點。
- **無通用資產過擬合：** 未把題目名稱、端點、套件、指令或解法寫入產品資產；本檔僅保留結構化訊號與通用工程方向。
- **`seq` 時序：** 本檔引用的先後關係皆以 `progress.jsonl` 的 `seq` 核對；未把舊掃描當作新讀碼後重掃。
- **混淆變量：** 6 題同模型、同版本、同預算、單次 n=1；不寫成模型能力排序或單一「唯一問題」。
- **日期與索引：** 本檔日期 2026-12-19；後續設計／實作狀態待對應規格完成後再同步索引。
