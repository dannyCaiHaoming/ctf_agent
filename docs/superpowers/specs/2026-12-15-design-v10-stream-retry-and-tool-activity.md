# 串流工具活動、重試視窗與收束批次 V10（回溯整理）

**狀態（2026-12-17）：** 回溯整理，非原 V10 定稿；依提交 `5373119`、契約測試與既有紀錄重建，未新增審計或真實模型驗證。

## 來源與邊界

原 V10 設計定稿未隨提交入庫；本文件由提交訊息、原始碼 diff、[V10 契約測試](../../../tests/contract/v10-stream-retry-and-tool-activity.test.ts)與後續文件回溯整理。只寫可核對事實，未補造當時審計結果；V10 部分預設其後由 V11／V12 調整。

## 條目

### V10-1A 待執行工具呼叫的串流活動

- 版本／來源：`5373119`，修改 `apps/opencode-plugin/src/index.ts` 與 `model-reliability.ts`。
- 實際預設：`message.part.updated` 的 `tool` part 僅在 `state.status === 'pending'` 時回報正規化 `stream_activity(partType='tool-call')`；不讀 input／output／raw；`step-start`、`step-finish`、`snapshot`、`patch`、`compaction` 不視為上游進度；`streamingToolCall` 期間宿主閒置檢查延後至引擎 chunk timeout 與宿主 request limit。
- 原反例：本引擎未提供工具參數增量事件，長時間準備工具參數會被宿主誤判為模型流停滯；重複 pending 更新需受既有活動節流。
- 已驗：`v10` 契約測試覆蓋只回報正規化型別、無 raw 讀取、節流、其他本地 part 排除、宿主事件前進、重試或非工具活動重啟閒置檢查、重複 retry 忽略。
- 未曝露／未知：不同引擎版本是否同樣抑制工具增量事件未知；本回溯未重建真實環境誤判率。
- 替代決議：保留為事件來源正規化，不新增 provider 循環或旁路。

### V10-1B 允許重試的重設與寬限

- 版本／來源：`5373119`，修改 `model-reliability.ts` 與契約測試。
- 實際預設：`ENGINE_RETRY_GRACE_MS=5000`、`ENGINE_RETRY_GRACE_MIN_IDLE_MS=10000`；新 allowed retry attempt 前進時重設 `lastActivityAt` 與 `streamingToolCall`，重複輪詢不延長；已達重試上限（含最後一次允許嘗試）、零重試或閒置上限低於最小值不給寬限；不延遲 request limit。
- 原反例：引擎 chunk timeout 與宿主 stream idle 同值時，宿主先殺掉可重試呼叫；重試後仍沿用舊閒置時間導致立即失敗。
- 已驗：`v10` 契約測試覆蓋重試存活、最後一次允許嘗試、狀態輪詢與 retry part 重設、不倒退時間、超限仍停、已失敗呼叫不復活、request limit 不受寬限影響。
- 未曝露／未知：真實供應商重試分佈與 5 秒寬限是否足夠未知。
- 替代決議：保留上述常數與宿主 request deadline 邊界，未改 provider 設定。

### V10-1C 評估主檔可靠度界限

- 版本／來源：`5373119`，修改 `eval-primary` 範例、`config/README.md` 與 V8–V10 測試。
- 實際預設（當時）：`modelRequestTimeoutMs=360000`、`modelHeaderTimeoutMs=90000`、`modelStreamIdleTimeoutMs=90000`、`maxProviderRetries=3`、`maxChildReliabilityStops=6`；`solverClosureAfterTurnMs` 仍為 480000。
- 原反例：提交訊息只記載調整界限，未記錄具體原反例（未知）；V9 到 V10 的變化為 request 300000→360000（放寬）、header／idle 150000→90000（縮短）、maxProviderRetries 2→3（放寬）、maxChildReliabilityStops 4→6（放寬）。
- 已驗：`v10` 契約測試驗證載入值、turn closure、baseline 缺欄與 README 描述；V8/V9 測試同步使用集中期望。
- 未曝露／未知：真實模型收益未在回溯資料中獨立量測。
- 替代決議：V11 調整 turn 門檻、V12 改為 11 分鐘並加收束 grace，其餘界限保留至今。

### V10-2 收束期批次交回提示

- 版本／來源：`5373119`，修改 `domain-solver.md` 交回段與契約測試。
- 實際預設：`closure.state` 為 `closure` 或工具被 solver closure 拒絕時，合併同類寫入（先批次發布 artifact 再寫工作簿），1–2 回合內完成交回，不逐筆串行。
- 原反例：收束期逐筆串行發布與寫工作簿會耗盡允許回合與時間。
- 已驗：`v10` 契約測試檢查文字包含併發合併、artifact 發布、工作簿、1–2 回合與 closure reason。
- 未曝露／未知：模型實際遵循程度與縮短交回時間的效果未知。
- 替代決議：V11 未改此條；V12-2 另加宿主收束准入上限（達限拒絕 `model.call` 並停止子會話），V12-4 在同條附近補充收束寬限說明。

## 檔案與驗證

- 當時提交：`5373119`（8 檔案，+298/−18）。
- 當時提交訊息記載：`typecheck`、`build`、`test:deterministic`（97 檔／1,732 測）、`post-fix-verify.py --self-test`、反洩露掃描 0 命中。
- 本回溯整理未變更 V10 測試；V8–V12 測試集中引用獨立 fixture 為 V13-05（`0dfc55d`）所做。未宣稱重跑當時真實模型實驗。
