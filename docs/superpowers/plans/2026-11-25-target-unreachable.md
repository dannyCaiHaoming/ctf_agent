# 傳輸錯誤分類與目標不可達：實現計畫

依據：[G §4.7](../specs/2026-10-23-design-v1-g-solver-minimal.md#47-傳輸錯誤分類與目標不可達候選未實作)、[團隊決策 §6.1](../specs/2026-11-07-design-v1-team-decision-context.md#61-題目工作簿第一片) host 事實欄、[團隊決策 §6.3](../specs/2026-11-07-design-v1-team-decision-context.md#63-候選與收尾)「目標不可達時的收尾」。類型：實現 plan，design 已定，不需要驗證 plan。

## 0. 目標、範圍與授權

- **目標：** 讓 `http.request` 的傳輸錯誤帶固定代碼；同一 target origin 持續拒絕連線並經 TCP 複核後，host 記錄 `target.unreachable` 事實，呈現給 Coordinator，並讓 Solver 的拒絕句帶交回提示；Coordinator 角色檔允許據此收尾，報告的停止歸因能算出 `target_unreachable`。
- **範圍：** `apps/launcher`（http-tools、新的不可達判定模組、control-service、launch、run-prep）、`apps/cli` 的 profile 校驗、`product/opencode/agents/coordinator.md`、`tests/manual/_candidate_common.py`、對應的 `tests/contract` 測試。不改 5xx 與 timeout 的回傳與結算，不改 job 網路，不新增 run 的 stopReason 或結果狀態，不加按題目的門檻覆蓋。
- **完成條件：** 第 2 節的確定性測試全部通過；`npm run test:deterministic`、`npx tsc --noEmit`、`npm test` 通過；結論回寫 design 後刪除本計畫。
- **授權來源：** 用戶 2026-11-25 要求「拆實現 plan」。本計畫只授權寫 plan；開始實作要用戶另行確認。真實模型 run（含本地題目中途停容器）不在本計畫內，要另行授權。未經明確要求不 commit／push。

## 1. 工作安排

| 步驟 | 修改位置 | 內容 | 判據 |
| --- | --- | --- | --- |
| 1 錯誤分類 | `apps/launcher/src/http-tools.ts` 的請求 catch（現在一律 `HttpRefused('network')`） | 讀 Node `error.code`：`ECONNREFUSED`→`connection refused`，`ECONNRESET`／`EPIPE`→`connection reset`，`ENOTFOUND`／`EAI_AGAIN`→`dns failure`，`EHOSTUNREACH`／`ENETUNREACH`→`host unreachable`，其餘仍 `network`。`onHop` 增加 `'refused'` 事件，帶本跳實際連線的地址 | 拒絕句、審計 `auditMessage`、資源結算與 `HttpLedger.settled` 都是新代碼；`timeout`、`cancelled`、限額拒絕與有回應的路徑不變 |
| 2 不可達判定 | 新增 `apps/launcher/src/target-reachability.ts`（純邏輯，注入時鐘與探測函數）；`run-prep.ts` 導出 `checkReachable` | 每個 challenge 一份狀態：`refused` 事件計數並記 `firstSeenAt`；`responded` 歸零並解除已成立的事實；其他結果不動。達到次數門檻且 `last - firstSeenAt ≥ spanMs` 時，對步驟 1 帶來的地址發一次探測，同一時間只有一個探測。探測連不上即成立事實 `{kind, origin, firstSeenAt, count, confirmedAt}`；連得上則歸零 | 狀態轉移由單元測試覆蓋（第 2 節） |
| 3 接入控制層 | `control-service.ts`：`onHop` 處（現接 `httpLedger.hopStarted／hopResponded`）、HTTP 拒絕的 catch、`ControlDenied` | 事件轉給判定模組；事實成立與解除各寫一筆審計 `target.unreachable`（`detail` 含 `state: established／cleared`、origin、計數與時間）；事實成立期間，`connection refused` 的拒絕句附固定提示，只含 host 時間：目標端口自 `firstSeenAt` 起持續拒絕連線，請交回 Coordinator | 審計可離線重建事實區間；提示不含請求內容 |
| 4 Coordinator 呈現 | `control-service.ts` 的 `prepareCoordinatorContext` 組 `host` 處 | 事實成立時在該題 host 加 `target_unreachable: {origin, first_seen_at, count, confirmed_at}`，解除時移除；沿用現有標頭 hash，變化時以標頭 delta 送出 | 成立與解除各觸發一次標頭變化，其他時間版本不變 |
| 5 配置 | `apps/cli/src/composition/releaseProfile.ts` 的 budget 鍵；`launch.ts` 傳 ControlService 選項處（現傳 HTTP 限額）；ControlService 預設值 | 新增 `budget.targetUnreachableRefusals`（整數 ≥0，0 關閉，預設 10）與 `budget.targetUnreachableSpanMs`（正整數，預設 300000）；探測超時沿用題目清單的 `reachabilityTimeoutMs` | 非法值拒絕啟動；未配置時用預設值且開啟 |
| 6 metadata | `launch.ts` 寫 metadata 處（現有 `stopReason`、`usageTotal`） | 加 `targetUnreachable`：每題最後一次成立與解除的時間、origin、計數；沒有發生時為空物件 | metadata 與審計一致 |
| 7 角色檔 | `product/opencode/agents/coordinator.md` 的「無候選時結束」 | 照團隊決策 §6.3 加一條：host 事實出現 `target_unreachable` 時可直接 `stop_and_report`，不受剩餘時間限制、不必先派 Critic，`capabilityGap` 記 environment；有 proposed 候選時照舊先派 Engineer 或請 Solver 撤回 | 文字與 §6.3 一致；角色檔行為不在確定性測試範圍 |
| 8 停止歸因 | `tests/manual/_candidate_common.py` 的 `stop_attribution` | 最後一筆 Coordinator note 為 `stop_and_report`，且其 seq 之前該題最後一筆 `target.unreachable` 是 `established`，歸因加 `target_unreachable`；`HOST_STOP_REASONS` 不變 | 用合成審計核對：成立未解除→有；已解除→無；無事實→無 |

## 2. 測試

確定性測試放在 `tests/contract`，不呼叫模型、不連外部服務：

- **錯誤分類（`http-tools.test.ts`）：** 本地 server 監聽後關閉端口，請求得到 `connection refused`；server 銷毀連線得到 `connection reset`；5xx 回應與 timeout 的回傳、結算和現有測試結果不變。
- **判定模組（新增 `target-reachability.test.ts`）：** 注入時鐘與探測。9 次拒絕不觸發；10 次但時距不足不觸發；時距足夠才探測；探測失敗成立事實、成功則歸零；任一回應歸零並解除；timeout 和其他錯誤不影響計數；門檻為 0 時完全不觸發；同時只發一個探測。
- **控制層接入（沿用 `control-service.test.ts` 或 `http-lifecycle.test.ts` 的 HTTP 夾具）：** 先回應再關閉端口，經 ControlService 走完整 `http.request`，注入時鐘跨過門檻後斷言：審計有 `target.unreachable` established、Coordinator 上下文標頭出現 `target_unreachable`、後續拒絕句帶提示；重新開端口並收到回應後，審計有 cleared、標頭移除。metadata 的 `targetUnreachable` 由 ControlService 的快照函數提供，在同一測試斷言快照與審計一致；`launch.ts` 只負責寫出。
- **profile 校驗：** 沿用 releaseProfile 現有測試，加新鍵的合法與非法值。
- **停止歸因：** `python3 -I` 載入 `_candidate_common.py`，用三份合成審計核對步驟 8 的三種結果；如果 `tests/manual` 沒有可掛的測試入口，就在交付說明裡附核對命令與輸出。

## 3. 驗證與退出條件

- 依序完成步驟 1–6 與對應測試，再做 7、8。某步驟發現 design 有矛盾（例如探測地址拿不到、標頭 delta 無法表示移除）時停下，回報差異，不在 plan 裡自行改定設計。
- 交付前跑 `npm run test:deterministic`、`npx tsc --noEmit`、`npm test`，失敗照實回報。
- 完成後回寫：G §4.7 與團隊決策 §6.3 的狀態改為「已實作、無模型驗收通過，角色檔行為與真實 run 未驗證」，標題去掉「候選，未實作」並同步修正指向這兩節的錨點（團隊決策 §6.1、E §1、README）；結論轉入後刪除本計畫。

## 4. 執行結果

未執行。

## 5. 交接

機械修改（步驟 1、5、6、8）可以交給較便宜的模型；步驟 2–4 涉及狀態與控制層接口，用能力合適的模型。交接 brief 要帶本計畫路徑、design 依據、工作區基線（`0c5f07af` 之後）、「不 commit／push、跑完即停」。真實 run 觀察要另寫目標、模型／provider、題目與預算，由用戶授權。
