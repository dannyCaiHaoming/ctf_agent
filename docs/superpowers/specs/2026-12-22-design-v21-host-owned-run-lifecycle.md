# V21：宿主管理 run 生命週期

**狀態（2026-12-22）：** 已實作並通過無模型驗收（契約測試、真實引擎加真實 launcher 與插件的腳本化探針）；真實模型收益未驗證。

## 1. 問題與根因

launcher 只送一次啟動訊息，並把「根會話連續兩次閒置」當成 run 完成（見[入口設計](2026-10-22-design-v1-entry-local-debug.md)）。因此停止是預設動作：Coordinator 一停止呼叫工具，run 就結束，而它自述的理由沒有宿主事實約束。

| 現象 | 證據（V19 ezbean 與歷次 run 的結構化欄位） |
| --- | --- |
| 以 `time_reserve` 為由停止，但 profile 沒有配置收束窗口 | 停止時剩 270 秒，`activeChannels=true` |
| stop gate 要求續行後，只寫 note 就轉為 `ready` | gate 之後 0 次 HTTP、job 或 callback，剩 224 秒時結束 |
| 未解題多由角色自行停止 | 87 個單題 run 中，未解且自行停止 43 個；另有 6 個到 deadline |

後續加入的警告、`skip_review_reason`、stop readiness 與 stop gate 都在檢查紀錄，沒有改變預設。這違反「運行狀態由 host 計算或綁定，模型只做選擇、解釋與判斷」。

限制：87 個 run 的題目難度與版本不同，上述數字說明現象，不證明延長時間會提高解題率。

## 2. 決策

- 根會話閒置只代表**本回合結束**。宿主依機械事實決定開下一回合或結束 run；Coordinator 只決定下一步做什麼。
- 這是唯一行為，不設開關。對照實驗的「現行」組使用 `35a511b`，因為角色檔也隨本設計改變，同一版本內的開關不能構成乾淨基線。
- 續行沿用根會話的 `session.promptAsync`，不新增求解循環或會話類型。

不採用的方案：只修補 stop gate（預設仍是停止，且再次依賴紀錄）；由宿主直接派 Solver（題內方向屬於模型判斷）。

## 3. 結束條件

根會話達到現有的穩定閒置條件（兩次相同觀測、沒有在途工作）時，依序判斷：

| 順序 | 宿主事實 | `endReason` |
| --- | --- | --- |
| 1 | 所有題目已關閉（下表） | 共同原因；原因不同時為 `mixed`；沒有題目時為 `no_challenges` |
| 2 | 模型呼叫額度用完 | `model_calls_exhausted` |
| 3 | 時間不足：剩餘時間低於 `minDispatchRemainingMs`（未配置時 60 秒），或所有未關閉題目的 `time_reserve` 已生效 | 有未處理候選時先開一次收束回合（§4），否則 `time_exhausted` |
| 4 | 連續 2 回合沒有新的已結算實驗 | `no_progress` |
| 5 | 其餘 | 開下一回合 |

題目關閉條件：

| 事實 | 原因 |
| --- | --- |
| 本 run 有可信回執確認整題解出 | `solved` |
| `reachability` 確認目標仍不可達 | `target_unreachable` |
| 同題有結果未知的提交，禁止重送 | `submission_unknown` |
| 有裁判但提交次數已用完 | `submission_exhausted` |
| 沒有裁判，且候選已走完提交流程並記為 `candidate_only` | `candidate_only` |

- 上述後三項是既有提交規則下已無法取得新回執的情況；繼續只會消耗預算。
- deadline、token 預算、使用者取消、模型服務故障與本地錯誤沿用既有路徑，不經過這張表。
- 模型的 `stop_and_report`、`stop_reason_code`、`skip_review_reason`、Critic 結論與 stop readiness 都不是輸入。

### 已結算實驗

由 `domain-solver`、`recon` 或 `verifier` 的受管 execution 產生，且宿主確認結算：

- `http.request`：`completed` 或 `timeout`。`http.batch`：至少一項有 HTTP 狀態或逾時。
- `job.run`：已確認終態，且程序確實啟動過（排除 `cancelled` 與 `failed_to_start`）。

准入拒絕、連線失敗、取消、`cleanup_unknown`、工作簿寫入、note、派單、發布與 callback 的建立或輪詢都不計。結果相同仍算實驗；是否重複由既有 stagnation 處理。每回合另記不同 `outcomeFingerprint` 的數量，只供分析。

無進展計數在回合結束時更新：本回合有實驗則歸零，否則加一。第一回合也計入。計數不受 note 影響，也沒有其他歸零途徑。

## 4. 回合訊息

宿主產生固定格式、上限 2,048 B 的訊息，前綴 `[CTF host round N]`：

- 未解出、run 未結束；剩餘分鐘、可用渠道、上一回合實驗數與連續無進展回合數。
- 每題最近一次 Critic `redirect` 的 `required_checks` 原文（最多 3 條，沿用既有清理與去敏），並註明該 note 之後結算的實驗數。之後的非 `redirect` note 不會使它消失，只有更新的 `redirect` 取代它。這是宿主可證明的部分；是否逐條完成由角色判斷。
- Critic 複核後才關閉且未再複核的 question id、仍 open 的 question 與 hypothesis id。
- 行動要求：選一個未做過且判別力最高的步驟派 Solver；沒有方向時派 Critic 後執行其建議；只寫 note 不算進展。

引用的模型文字標明為引用。超出上限時依序裁掉後面題目的 id、檢查文字與題目，並註明省略數。

**收束回合：** 時間不足但仍有 proposed candidate，或有 package version 尚無提交紀錄時，全 run 最多開一次，剩餘時間至少 30 秒。訊息只要求送驗、提交或撤回，不要求新探索。

單次輸出上限與空正文的 continuation 維持原規則，先於回合判斷，不計入回合數。

## 5. 時間事實與自述分離

- `time_reserve` 永遠出現在 Coordinator／Critic 投影與 `progress.read`。未配置時固定為 `{configured:false, active:false}`，不觸發任何收束；已配置時沿用原欄位。
- `stop_and_report` 照常收下，回覆附固定提示：此紀錄不結束 run。`stop_reason_code` 與宿主事實不符時附不符的事實，並在 audit 記 `stopReasonSupported=false`。可核對的代碼是 `solved`、`target_unreachable`、`budget_exhausted`、`time_reserve`、`channels_exhausted`；其餘不判定。
- `skip_review_reason` 保留為紀錄欄位，仍只影響提示。

## 6. 證據與相容

| 位置 | 內容 |
| --- | --- |
| audit `run.round` | 回合序號、模式、剩餘時間、上一回合實驗數、不同結果數、連續無進展數 |
| audit `run.end` | 每個 run 恰好一筆：`endReason`、回合數、剩餘時間、無進展數、實驗總數、最後一次自述代碼 |
| `state/run.json` | 新增 `endReason`、`hostRounds` |
| timeline | 新增 `host_round`；`root_idle` 保留並附 `endReason` |

- 由回合判斷結束的 run 仍是 `status=completed`、`stopReason=completed`；是否解出只看可信回執。其他路徑的 `endReason` 等於其 stopReason。
- run 更常用到 deadline，因此 `deadline_exceeded` 與結束碼 1 會變多；這不是故障。
- 移除 stop gate 與 `enforceStopGate`、`stopGateMinCriticMs`、`stopGateMaxContinuations`。帶有這些鍵的 profile 會被拒絕，不靜默忽略。舊 run 的 `stop.gate` 事件仍可讀取。
- `stop.readiness` 在正常結束時照常記錄一筆，只供分析。

## 7. 角色檔

- Coordinator：以「回合與結束」取代「停止前」；決定下一步，不宣告 run 結束。
- Recovery Critic：`stop_and_report` 只表示沒有更好的方向；仍有渠道與時間時優先給可執行的 `redirect`。

## 8. 驗收

| 項目 | 條件 |
| --- | --- |
| 決策表 | 每個 `endReason` 與順序各有測試；自述欄位不影響結果 |
| V19 事件序列 | 停止時剩 270 秒、未配置收束窗口：開下一回合；其後只有 note：再開一次，第二次仍只有 note 才以 `no_progress` 結束 |
| V18 事件序列 | 剩 272 秒且自述 `time_reserve`：開下一回合，回覆指出未配置 |
| launcher | 有實驗的回合可連續開；deadline、預算、取消、故障路徑不變；在途工作不觸發回合；`run.end` 恰好一筆 |
| 收束回合 | 只在有未處理候選時出現，且最多一次 |
| 真實引擎 | [host-round-probe.ts](../../../tests/manual/host-round-probe.ts)：腳本化本地 provider 走完「有實驗 → 兩個空回合 → `no_progress`」，每則回合訊息恰好送達一次 |
| 回歸 | typecheck、全部測試、build、兩個 Python self-test、引擎探針通過；lint 基線不調高 |

已知限制（V27 已修）：原本 `http.batch` 整批逾時時，未送出的項目也記為逾時，因此會算作實驗。現在只有已啟動 HTTP 嘗試的逾時項才算（[V27 規格](2026-12-24-design-v27-relax-over-specified-locks-and-blocked-behavior-fixes.md) §3.3）；`http.request` 在 DNS 階段逾時仍算一次，是保留的已知邊界。

未驗證：真實模型收到回合訊息後是否派出有判別力的實驗、額外 token 成本與解題率。需要使用者另行授權，並與 `35a511b` 對照。
