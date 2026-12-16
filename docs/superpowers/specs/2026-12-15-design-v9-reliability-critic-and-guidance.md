# 可靠性包絡、Critic 零筆記能見度與知識路由 V9（回溯整理）

**狀態（2026-12-17）：** 回溯整理，非原 V9 定稿；依提交 `93fb261`、契約測試與既有紀錄重建，未新增審計或真實模型驗證。

## 來源與邊界

原 V9 設計定稿未隨提交入庫；本文件由提交訊息、原始碼 diff、[V9 契約測試](../../../tests/contract/v9-reliability-critic-and-guidance.test.ts)與後續 V10–V13 文件回溯整理，僅記錄可核對事實，不重建當時未落盤的審計結論。V9 當時的預設值其後已由 V10／V11／V12 調整，本文記當時版本，不作為目前預設值。

## 條目

### V9-1 思考模型可靠度包絡

- 版本／來源：`93fb261`，修改 `eval-primary` 範例、`config/README.md` 與契約測試。
- 實際預設（當時）：`solverClosureAfterTurnMs=480000`、`modelRequestTimeoutMs=300000`、`modelHeaderTimeoutMs=150000`、`modelStreamIdleTimeoutMs=150000`、`maxProviderRetries=2`、`maxChildReliabilityStops=4`；其餘預算維持不變。
- 原反例：舊界線會在思考模型正常長回合完成前切入逾時或重試上限；測試以精確設定值與 `eval-baseline` 缺欄反例把關。
- 已驗：`v9` 契約測試驗證設定載入、README 描述與 baseline 未設定。
- 未曝露／未知：真實模型延遲收益未在回溯資料中重建，標為未知。
- 替代決議：其後 V10 再調為 360000／90000／90000／重試 3／子隔離 6，V11 調整單輪門檻，V12 再加收束期准入上限；原決議不沿用為現值。

### V9-2 Recovery Critic 零筆記能見度

- 版本／來源：`93fb261`，修改 `control-service.ts`、插件決策列與 `coordinator.md`。
- 實際預設：Critic execution 沒有被接受的 `progress.note` 時，`decisionFacts`／決策列回報 `criticNotesWritten=0`；存在待復核 closure 時附上最大值與 `criticReviewRecommended`；其他角色不帶此欄位。
- 原反例：Critic 未寫任何 note 即結束時，既有 hand-back 訊號可能被視為已完成復核；被拒的 note 或其他角色的 note 不得算入。
- 已驗：`v9` 契約測試覆蓋多題 closure 最大值、無待審情境、已有 note 的舊形狀、被拒／他人 note、無子會話 Critic、插件文字與 Coordinator 重派規則。
- 未曝露／未知：真實 run 中 Critic 零筆記出現頻率與重派效果未知。
- 替代決議：保留為防禦性訊號，未新增阻擋或語義推斷。

### V9-3 Critic 未發布資源拒絕提示

- 版本／來源：`93fb261`，修改 `control-service.ts`、`recovery-critic.md` 與契約測試；提示字串限用於同 run、同已載入題目的 settled `http`／`job` 資源。
- 實際預設：`auditMessage` 維持通用 `denied: artifact source`，不洩漏來源；僅對符合條件的 Critic `artifact.read` 附加固定提示；已發布 artifact 仍可正常讀取，跨 run／未知／其他錯誤維持通用拒絕。
- 原反例：Critic 將同 run 未發布的 http／job 資源 UUID 當作可讀 artifact 而收到無資訊拒絕。
- 已驗：`v9` 契約測試覆蓋固定提示、真實 http／job 擷取、已發布可讀、跨 run／未知／其他失敗維持通用拒絕與插件長度限制。
- 未曝露／未知：提示是否降低模型重試未知；V12 批次仍觀察到同類拒絕，其中僅部分可對回先前 job、其餘來源未證，於 V13 記錄為未消除摩擦。
- 替代決議：V13 審計維持發布邊界，不擴張未發布資源讀取。

### V9-4 通用 Web 知識路由

- 版本／來源：`93fb261`，修改 `web-knowledge-guidance.ts` 與契約測試。
- 實際預設：`http_connection_reset` 路徑對應兩個已安裝參考檔；`BUILD_NAMES` 加入通用設定／建置檔名（如 `config.ini`、`config.yml`、`makefile` 等），僅做整檔名比對。
- 原反例：連線重置只導向單一參考檔；常見設定檔名未觸發 `material_build_or_config`。
- 已驗：`v9` 契約測試覆蓋兩參考檔安裝狀態、各種大小寫與目錄、整檔名匹配、線上材料與離線材料邊界、所有理由同時存在時的位元組上限。
- 未曝露／未知：候選路由是否被模型實際消費未在回溯資料中量測。
- 替代決議：V10–V12 提交未修改 `web-knowledge-guidance.ts`，未移除這些通用路由；本次回溯未改路由。

## 檔案與驗證

- 當時提交：`93fb261`（10 檔案，+379/−20）。
- 當時提交訊息記載：`typecheck`、`build`、`test:deterministic`（96 檔／1,709 測）、`post-fix-verify.py --self-test`、反洩露掃描 0 命中。
- 本回溯整理未變更 V9 測試；V8–V12 測試集中引用獨立 fixture 為 V13-05（`0dfc55d`）所做。未宣稱重跑當時真實模型實驗。
