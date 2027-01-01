# 2026-12-31 Fileury 多模型整合分析（並發、工具知識採用、記錄能力）

**狀態：** 離線唯讀分析（2026-12-31）。本檔記錄 Gemini 4 Neon High 與 Codex GPT 6.3 Astra High 的獨立分析、Codex 的整合與反證處置，以及主控對結構化事件的核對。**未修改產品程式、未連線目標、未啟動容器、未執行真實求解 run、未讀 `solution/`、`tests/`、oracle、flag、原始 transcript 或工具原始輸出。** 公開 writeup 對照沿用既有去敏分析的方法主線，不新增讀取參考解法；§1.2 Part B 能力歸因仍為「未對照（無授權／無預算）」。

## 0. 使用者原句與分析約束

- 原句一：「那就是并发没做好，我不可能让你再跑30分钟，我本来就是设想这些靶场题目，都是10分钟能解出来。另外就是添加的知识，skill，工具没有用上，这个需要检查为什么？是代码逻辑，agent描述提示词，还是运行时给llm的提示词或者叫输入有问题，做题记录是否有做每次llm 调度输入输出的记录，能否分析出来。现在的做题记录，是否足够分析从做题开始到结束的每一步？」
- 原句二：「为什么你没跑多模型协作的工作流，把上面的分析再做一次」
- 硬約束：**以 600 秒內取得可信成功結果為目標**，不把延長到 30 分鐘當成解決方案。
- 分析分工：依 `docs/multi-model-arch-dev-workflow.md` 方案 C 隔離雙分析——Gemini 4 Neon High 與 Codex GPT 6.3 Astra High 各自唯讀分析，Codex 整合並處置反證；主控核對結構化事件與邊界。兩位分析者只讀事實包與 repo 工程文件，不讀 `external_labs/`、`runs/`、`solution/` 或題目復盤文件，也不改檔。

## 1. 事實來源與版本

- 最新程式碼 HEAD：`3d795b85275d23659a92754331cb93fb503105c9`（含 `ce786f2e` 的並發／壓縮／路由與 `3d795b85` 的離線反序列化工具映像及知識更新）。
- 最新 run：`run_a40bce57-c3f0-4ba2-a87e-673419e1fd32`（20 分鐘、3,000,000 observable tokens、solver `volcano-plan/deepseek-v4.1-flash#high`、verifier `#off`、4 分支自動啟動、分支 HTTP `readonly`、`maxConcurrentModelRequests` 6、`maxContinuations` 2、工具映像 `ctf-tool-image:deser-v1`）。
- 對照 run：`run_efd2755c`（20m high）、`run_e51f2440`（20m thinking off）、`run_0fb1cdf2`（30m high、無分支、solved 27m58s）、`run_80ae7bb4`（30m high、無分支、solved 28m35s）。
- 歷史分母：結構化可用 18 筆（2 解出、16 未解）；另 14 筆舊多題批次缺 per-challenge 結果／用量，列未知不計入。解出 2 筆皆 30 分鐘、約 28 分鐘、無分支；20m／10m／5m 組全未解。時間、版本、思考設定、分支配置、工具映像都是混淆變數。

## 2. 主控核對後的關鍵結構化事實

### 2.1 最新 run 終態與用量

- `deadline_exceeded`、`stopReason=deadline`、1200.3s、`unsolved`、0 提交／0 驗證；`problems: []`、`traceComplete: true`。
- 363 model calls、1,305,308 observable tokens（lowerBound，1 次不可得）、214 准入 jobs、54 HTTP hops。
- 分支合計：218/363 calls（60.1%）、132/214 准入 jobs（61.7%）、約 788,089 observable tokens（60.4%）；lead 約 517,219 tokens、145 calls、82 准入 jobs、10 次 HTTP、1119s 模型等待（93.2%）。
- `queueWaitMs` 最大 1ms、僅 1 筆非零、總和 1ms：本次沒有模型並發名額排隊瓶頸。

### 2.2 分支與回報

| 分支 | 完成時間 | 訊息送出 | 首次送達請求 | calls | 准入 jobs | tokens | 備註 |
|---|---:|---:|---:|---:|---:|---:|---|
| branch-1-3（目標觀察） | 65s | 82s | 93 | 14 | 5 | 27,525 | 早回，資訊量低 |
| branch-1-4（材料盤點） | 125s | 127s | 110 | 20 | 8 | 76,322 | 早回，資訊量低 |
| branch-1-2（鏈驗證） | 580s | 586s | 270 | 76 | 51 | 229,407 | 唯讀 HTTP，僅 GET／OPTIONS |
| branch-1-1（靜態分析） | 908s | 916s | 336 | 108 | 68 | 454,835 | 861s 觸發壓縮 21.8s |

- 4 筆 `handoff.return` 的 `returned.status` 皆 `confirmed`，findings 數 7／8／7／8，無 `no_report`、無已知截斷；`reportSource` 在目前查詢層為 undefined，需再核對巢狀欄位與 blob 展開，不能直接判原始事件未記錄。
- lead 讀取分支 artifact 的時間為 919–921s（4 次）：branch-1-2 回報後約 339s 才讀產物，branch-1-1 約 11s。339s 只能證明產物讀取晚，不能證明期間完全沒有使用回報摘要。
- 分支工具錯誤：branch-1-3 `ctf_http_batch` 因 `timeout_ms` schema 被拒；branch-1-3／1-4／1-2 `ctf_branch_report` 因 `recommended_next` 超過 500 字元被拒後重送成功；branch-1-2 一次 workspace path 錯誤；branch-1-1 一次 `ctf_job_run` `denied: argv`。未見 readonly HTTP 方法被拒事件。
- `tool.start` ctf_job_run 215 次、`job.probes` 214 次；差異是 branch-1-1 一筆被 `denied: argv` 拒絕未准入。分會話准入 jobs：lead 82＋68＋51＋5＋8＝214，非記帳錯誤。

### 2.3 Lead 時間與多 probe

- 前 600 秒：84 次 model request、83 次 response、48 次 job start、4 次 HTTP start，模型等待 554.6s（92.4%）。
- 全程：145 次 request、模型等待 1119s；平均 7.72s／回合，p50 3.3s、p90 19.6s、最大 60.8s、≥20s 共 14 次；reasoning 149,478 tokens、output 192,635 tokens。
- 多 probe 分布：1 probe 178、2 probe 28、3 probe 8；多 probe 36/214（16.8%）。單 probe 中有多少可合併、多 probe 實際並發峰值仍缺判別證據。

### 2.4 知識／Skill／工具曝露

- `ctf_job_run` 工具描述在 361/363 次請求中包含工具清單（`ysoserial`、`marshalsec`、`serialization-dumper`、`phpggc`）與 `/opt/ctf-tools/inventory.json` 路徑；另 2 次為壓縮請求（request 328、356），無工具定義符合用途。
- 主要參考 `deserialization-and-chains` 於 11s 注入、request 30 送達，內容含四工具用法與 inventory 路徑；出現在 lead 145 次請求中的 133 次（req 30–356），1121s 壓縮後移出上下文；之後沒有手動 `skill` 重讀。
- 模型公開 reasoning／text 提及 `ysoserial` 4 次（req 33、39、47、202），req 39 明確表示判斷無須使用而自建；`marshalsec`／`serialization-dumper`／`phpggc` 0 次提及；inventory 路徑 0 次提及。
- `tool.start` 與 `job.probes` 參數中四工具關鍵字命中 0 次；`skill` 工具呼叫 0 次；`ctf_exploration_plan/result` 0 次；`ctf_note_write` 僅 1 次（664s）；`ctf_callback_create` 573s、poll 798s（間隔 225s、0 events）。
- 路由：`retrieval.inject` 4 筆（skill-index、`java-filtered-deser-chains`、`java-filtered-deser-cve-java`、`template-expression`）；`retrieval.defer` 2 筆：`jvm-file-write-exec`（seq 466，約 47s，`challenge_limit`）與 `callback-exfil-and-flag-enum`（seq 1799，573s，`challenge_limit`）。每題動態 reference 上限 3，先到先占，無替換機制；分支會話沒有 lead 的動態路由，只有手動 `skill` 工具。

## 3. 整合後最終判斷

| 判斷 | 證據強度 | 整合裁決 |
|---|---|---|
| lead 主要時間消耗是等待模型回應 | 已證實 | 前 600 秒等待 554.6s（92.4%）；全程 1119/1200s（93.2%） |
| 自動分支時間配置不適合短時限收斂 | 已證實 | 600s 配置下分支最晚可至 525s，回報後只剩 15s 收斂 |
| 分支缺少獨立累計用量分配 | 已證實 | 分支占 60% calls、61.7% 准入 jobs、約 60% tokens |
| lead 不知道分支具體分工 | 已證實 | 開場只告知分支數量，不列角度、焦點與預期回報時間 |
| 工具與主要參考未進入模型輸入 | 已排除 | 361/363 請求有工具摘要；主要參考在 133/145 lead 請求中 |
| 知識路由有額度阻擋 | 已證實 | 47s／573s 各一次 `challenge_limit`，未通知模型可手動讀取 |
| lead 與分支大量重複工作 | 合理假設 | 結構性重疊風險存在，尚未量化實際重複比例 |
| 分支搶占模型名額拖慢 lead | 本次不支持 | `queueWaitMs` 總和 1ms |
| readonly HTTP 直接導致失敗 | 未證實 | 無方法限制拒絕事件；branch-1-2 僅 GET／OPTIONS |
| 使用新工具即可 10 分鐘解出 | 未證實 | 工具適用性與結果對照未建立 |
| 現有紀錄足以重建宿主可觀測流程 | 已證實 | 請求、回應、工具、送達、交接與終態均有紀錄 |

## 4. 並發設計問題（10 分鐘目標）

1. **自動分支無短時間盒**：`solve.ts` 的 `autoStart()` 未傳 `timeout_ms`，`BranchSupervisor.start()` 落到 `Math.min(Infinity, reportBy)`。`branchCutoff` 算 `reportBy = deadline - verifyReserve - leadConverge`；600s 配置下 `verifyReserve=60s`、`leadConverge=15s`，`reportBy=525s`（占整題 87.5%），分支停止開新 job 約 505s，回報後只剩 15s 給 lead 收斂與驗證准入。20m run 中 branch-1-1 跑 908s、branch-1-2 跑 580s；換算到 10m 會拖到接近 525s 才收尾。自動分支仍有硬截止，缺少的是額外批次時間盒，不能說完全無截止。
2. **t=0 分工契約缺失**：`autoBranchRequests()` 提供各分支明確焦點與停止條件，但 `taskMessage()` 只告知 lead「已啟動 N 個分支」；`solver.md` 同時要求 lead 自行讀材料與調查，兩邊從零重疊。自動角度中的「鏈驗證」在尚無靜態結論時就開跑，需自行重做盤點；實際重複工作量仍待量化。
3. **分支無累計子預算**：分支只有時間限制，calls／tokens／jobs 共用全域預算；本次分支消耗 60% 資源。這次停止原因是 deadline、排隊 1ms，子預算不是本次直接失敗原因，但對短時限是資源治理缺口；系統已有部分在途 job／HTTP 名額保留，不能說完全沒有隔離。
4. **回報投遞正常，消費時機有疑問**：4 份回報皆 `confirmed` 且有 7–8 項 findings；訊息送出與送達時間正常（65→82s、125→127s、580→586s、908→916s）。lead 919–921s 才讀分支 artifact；339s 是回報到讀產物的間隔，不代表之前未使用摘要。3 次回報欄位超過 500 字元被拒後重送，增加額外回合成本。
5. **單回合成本是直接瓶頸**：lead 平均 7.72s／回合，前 600 秒已發 84 次請求、等待 554.6s；兩份分析提出的「70 或 77 回合上限」只能視為平均延遲下的粗略估算，實際前 600 秒已發出 84 次請求。多 probe 只占 36/214（16.8%），但尚無「單 probe 有多少彼此獨立」與「多 probe 實際峰值並發」的判別證據；呼叫占比不能直接換算節省時間。
6. **混淆變數**：20m 最新組有 4 分支＋新工具映像，30m 已解組無分支＋舊映像；版本、思考設定、時間與分支配置不同，不能由歷史成功組判定並發造成退步，也不能承諾修好並發即可 10 分鐘解出。

## 5. 知識／Skill／工具未採用的分層歸因

| 層次 | 判斷 | 證據與邊界 |
|---|---|---|
| Runtime 輸入（工具摘要與主要參考） | 不是主要原因 | 361/363 請求有工具摘要與 inventory 路徑；主要參考 req 30 送達、133/145 lead 請求包含；兩次無 tools 是壓縮請求；lead 1121s 壓縮不能解釋前 600s。 |
| 代碼邏輯（路由額度與分支路由） | 是明確原因之一 | `skill-routing.ts` 每回合 1 份、每題 3 份，跨回合先占、無替換；本次已注入 priority 90／85／66，後續 priority 78（47s）與 76（573s）因 `challenge_limit` 延後，沒有通知模型可手動讀取。分支會話沒有動態 SkillRouter，只有手動 `skill`。修正：不能說「低優先級擠掉高優先級」太強，已證實的是跨回合先占額度；直接提高配額也未必改善適用性。 |
| Agent 描述提示詞 | 次要原因，單獨修不夠 | `solver.md`／`branch.md` 已有按需讀 Skill、分支回報、證據固定與停止條件；缺口是 lead 不知道自動分支具體分工、缺少回報摘要與產物的取捨指引、沒有說明何時查完整工具清單、分支角色未重申回報欄位長度限制。但已有一般指引仍出現 0 次手動 `skill`，不能只靠疊提示詞。 |
| 工具適用性 | 重要競爭解釋，未判定 | 映像四工具覆蓋標準 Java／PHP 等序列化生態與標準串流；本次題目使用的序列化器是否在覆蓋面內尚未有工程證據。模型 req 39 明言不需 `ysoserial` 而自建；若工具不適用，0 次呼叫是正確排除而非缺陷。 |
| 模型採用 | 部分原因 | `skill` 0 次、exploration plan/result 0 次、note 僅 1 次（664s）；四工具直接呼叫 0 次、inventory 讀取 0 次；模型曾 4 次提及其中一項工具並至少一次主動排除。應保留三種可能：工具適用性不足、模型選擇不佳、資訊已曝光但沒轉成決策。 |

## 6. 記錄能力：足夠逐步分析與盲區

**結論：足以重建宿主可觀測的每一步，無法完整還原模型內部決策。**

- 本次 363 組 `model.request`／`model.response`、409 組 `tool.start`／`tool.end`、214 筆准入 job；`traceComplete=true`、`problems=[]`。
- `model.request` 在實際送出前記錄完整主體（messages、tools、thinking、max_tokens、stream options、context added/removed、queueWaitMs、retryOf）；`model.response` 記錄文字、公開 reasoning、toolCalls、finishReason、usage、latency、firstTokenMs、httpStatus、queueWaitMs、error。
- 工具事件記錄參數、raw、處理後 result、executed、exitCode、timedOut、processing、sourceTruncated、durationMs；`tool.delivered`／`tool.undelivered` 與 `message.delivered` 可確認結果是否真的進入下一次請求。
- `retrieval.inject`／`retrieval.defer`、`handoff.dispatch`／`handoff.return`、`compaction.*`、`exploration.*`、`job.probes`／`job.probes.settled`、`host.answer_format`、`run.start`／`run.end` 均有結構化事件；`blobs.jsonl` 去重保存內容；`state/jobs/` 保存 stdout／stderr 原始 bytes（各最多 1 MiB）；`evidence/` 與 `state/run.json` 保存提交、驗證、工具映像與終態。
- `scripts/trace.ts` 提供 `request <n>`、`response <n>`、`tool <call id>`、`memory`／`retrieval`／`exploration`／`compaction`／`cycles`／`handoff`／`omitted`／`stop`，可定向還原實際送出內容與上下文變化。
- 限制與盲區：
  1. 供應商未公開的內部推理不會出現；本次 347/363 筆 response 有 reasoning，16 筆沒有。公開 reasoning 也不等於完整內部決策。
  2. 秘密寫入前 redact（事件有 `redactions` 計數，保存非逐字原文）。
  3. job stdout/stderr 各 1 MiB、工具回傳文字 256 KiB 擷取上限；`omitted` 可查截斷與未送達。
  4. `turn_end` 在用量未知或上下文空間不足時直接返回，沒有專門事件說明通知為何延後。
  5. `ActionTracker` 僅追蹤 lead，缺少 lead 與分支重複讀檔／重複 job／重複 HTTP 的跨會話統計。
  6. `trace.ts` 缺少整體並發時間線與關鍵路徑摘要（模型等待、queueWait、工具耗時、壓縮、回報到首次讀取 ref 延遲）。
  7. `retrieval.defer` 沒有當時完整額度占用與優先度對照；`handoff.return` 的 `reportSource` 位置需再核對巢狀欄位與 blob 展開。
  8. deadline 時 4 筆工具結果未送達屬可辨識狀態，不是記錄缺失。

## 7. 建議優先序（尚未實作）

| 優先序 | 類別與建議 | 分級／授權 | 預期驗收與反證 |
|---|---|---|---|
| P0 | 建立離線分析報表：前 600 秒與分會話時間拆解、交接延遲、重複操作、實際 probe 並發、回報來源欄位核對 | `scripts/` B，前審，免額外授權 | 與既有事件總數、時間、用量對齊；若分支重複量低，降低分工重疊假設權重。 |
| P0 | 重審自動分支時間盒、回報窗口與 lead 收斂時間；600 秒內完成可信結果列為判據，保留獨立驗證與可信提交 | `solve.ts`／`budget.ts` 敏感 B，前後審，免額外授權 | 合成時鐘覆蓋 600 秒、短時限、取消、遲到回報；若提早回報只增加未完成比例，否定該配置。 |
| P0 | lead 開場訊息列出實際分支名稱、焦點與預期回報時間；派發／拒絕狀態精確對齊 | `solve.ts` 敏感 B，前後審 | 若資訊完整後仍有相同比例重複，轉查模型採用。 |
| P1 | 評估分支累計用量控制與 lead 剩餘資源保障；若始終無資源競爭，不優先加硬子配額 | 敏感 B，前後審，限收緊既有邊界 | 全域計費不變、不漏算重試與在途請求；若本次型態無資源競爭，降低優先序。 |
| P1 | 補齊路由額度占用、延後原因與未展開參考索引提示；評估是否為分支接入輕量路由 | 單改路由 B 前審；涉 `agent.ts`／`solve.ts` 為敏感 B 前後審 | 重現先注入低優先級、後出現高優先級情況；缺適用性證據不直接提高配額。 |
| P1 | 補強 solver／branch 提示：分支分工、回報摘要與產物取捨、工具清單查閱時機、回報欄位長度；與宿主改碼分開派單 | `product/` B，前審 | 檢查提示與工具契約一致，不強制無條件讀所有產物；若已有資訊仍不採用，停止堆疊提示。 |
| P2 | 補 `notice.deferred`、並發／耗時視圖、跨會話重複統計與 defer 脈絡 | 涉 `agent.ts` 為敏感 B 前後審；`scripts/` 非敏感 B | 合成事件能區分未匹配、額度阻擋、空間不足、已送未採用，保留去敏與截斷。 |
| P2 | 文件與離線案例 | 純文件／符合規範新增案例 C，免審 | 驗證計數、交接與時間邊界；不能用合成案例宣稱真實效果。 |
| 暫緩 | 放寬 HTTP、工具、網路或預算邊界（含分支 `shared` HTTP） | A，須使用者授權與前後審計 | 本次無證據支持放寬，維持現況。 |

## 8. 反證與限制摘要

- 修正「低優先級擠掉高優先級」：已證實的是跨回合先占額度，不能過度描述為排序替換；刪除一項只釋出一個名額，不能保證新增參考適用或改善結果。
- 修正「4 個新工具 0 呼叫＝未採用缺陷」：n=1 且模型明言判斷不需要；工具適用性是強競爭解釋，不能外推為工具整合失敗。
- 修正「branch readonly 是主瓶頸」：沒有方法限制拒絕事件；`branch.md` 原本就要求鏈驗證分支在本地做 PoC、做不到的寫進 `recommended_next`；不能把唯讀限制直接當成失敗原因。
- 修正「339 秒延遲＝之前未用成果」：回報訊息本身含摘要、findings、引用與建議；339 秒只能證明 artifact 讀取較晚。
- 修正「70／77 回合上限」：依平均延遲的粗略估算，實際前 600 秒已發 84 次請求；不能當硬上限。
- 修正「215 vs 214 job 是記帳錯誤」：一筆 `denied: argv` 未准入，准入 214 正確。
- 不能宣稱已找出全部失敗原因或任何單一修改即可 10 分鐘解出；需要另取授權以可比設定做真實 run 驗證效果，且不得以延長到 30 分鐘作為解法。

## 9. 參考

- 既有去敏公開 writeup 方法主線與四題能力落差：[2026-12-29 分析](2026-12-29-minimal-agent-four-run-writeup-capability-gap-analysis.md)
- 先前壓縮品質分析：[2026-12-30 Fileury 壓縮品質 Run 分析](2026-12-30-fileury-compaction-quality-run-analysis.md)
- 先前 10 分鐘缺口補齊分析：[2026-12-31 Fileury 缺口補齊 10 分鐘 Run 分析](2026-12-31-fileury-gapfill-10m-run-analysis.md)
- 先前模式 C 初步分診：[2026-12-31 Fileury 近期 Run 模式 C 分診](2026-12-31-fileury-latest-runs-modec-analysis.md)
- 工程紀錄格式：[執行與紀錄](../../development/run-lifecycle.md)
- 多模型開發工作流：[多模型開發工作流手冊](../../multi-model-arch-dev-workflow.md)
- 多模型做題工作流：[多模型做題工作流手冊](../../multi-model-solving-workflow.md)
