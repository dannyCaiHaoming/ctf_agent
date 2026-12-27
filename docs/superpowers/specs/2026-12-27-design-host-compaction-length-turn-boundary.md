# 宿主壓縮：`length` 截斷且帶工具呼叫的回合邊界門檻壓縮

**狀態（2026-12-27）：已實作並通過無模型驗收（108 檔／4,415 項、typecheck、build）與實作後獨立審計（Claude Opus 5.6 High APPROVE）；真實模型行為與解題率收益未驗證。**

## 1. 根源審查（Step 0 六題）

### 1.1 現象

基線版本（commit `61e9d029`）的 [`host-compaction.ts`](../../../packages/pi-bridge/src/host-compaction.ts) 中，`#midTurnPreparation` 對 `stopReason === 'length'` 一律回傳 `undefined`，即使該回合 `outcome === 'completed'` 且 `toolResults` 非空。

Pi 1.11.0 的公開行為：`length` 回應帶工具呼叫時，`pi-agent-core` 的 `agent-loop.js` 以 `failToolCallsFromTruncatedMessage` 為每個呼叫產生 `isError: true` 的 `toolResult`，以 `terminate: false` 續跑；`pi-coding-agent` 的 `agent-session.js` 隨後以 `outcome: 'completed'` 與非空 `toolResults` 派發 `turn_end`。宿主在這裡跳過門檻壓縮，下一次 primary 就帶著未壓縮的脈絡。

一次真實 run 的 `domain-solver` 執行（只取結構化欄位）：

- 某次 primary：prompt 106,157、output 22,869、`finish=length`、生效輸出上限 27,031。用量合計已超過門檻 96,000（128K 視窗的 75%），其後沒有 `compaction` 呼叫。
- 下一次 primary：prompt 110,433、`effectiveMaxTokens=1`、output 0、`finish=length`。
- 控制面在這次准入前記下 `context_pressure` closure（`engineMaxTokens=1`、`contextClosureMinOutputTokens=4096`），該執行以 `finish=length`、`textChars=0` 結束。
- 同一 run 另有一組相鄰呼叫以相同方式跳過壓縮。

### 1.2 引入來源

commit `c7be2c19`（執行引擎遷移至 Pi SDK）建立 `host-compaction.ts` 與這個排除。對應的設計是 [Pi SDK 引擎遷移](2026-12-26-design-pi-sdk-migration.md) §3.5；壓縮門檻與保留量的前身見 [V20 上下文壓縮](2026-12-22-design-v20-context-compaction.md) §4.1。

### 1.3 當時的理由

遷移規格 §3.5 原文：

> `length` 回應原樣保留，不另做摘要或重試，續寫交給既有的 run loop（根）與子結果分類（子）。

後半句「交給 run loop／子結果分類」只有在執行已經結束時才成立，所以這句話應限於**沒有工具呼叫、結束執行**的 `length`。同一節同時明定宿主的三條壓縮路徑包含長回合中途的 `turn_end` 門檻。實作註解寫成「回應完整、還會再呼叫模型」，把整句過度延伸為排除所有 `stopReason === 'length'`，沒有考慮 Pi 對帶工具呼叫的 `length` 會先產生錯誤 `toolResult` 再續跑。原句已改寫為限定範圍，避免新舊文字並存而互相矛盾。

### 1.4 前提現況

設計前提仍成立：

- 沒有工具呼叫的 `length` 仍原樣保留，0 壓縮、0 重試（本來就因 `!toolResults.length` 回傳 `undefined`）。
- 長回合工具循環只要還會再呼叫模型且達門檻，就應在 `turn_end` 壓縮。
- Pi 1.11.0 `compaction.js` 的 `getAssistantUsage` 只略過 `aborted`／`error`；原生的回合間壓縮（`_compactBeforeNextAssistantResponse`）也不排除 `length`。

沒有上下游版本前提過期。

### 1.5 補丁史

`host-compaction.ts` 自 `c7be2c19` 後只有 `370967b4` 改動（摘要請求單次化）。針對「`length` 回合邊界跳過壓縮」沒有先前的補丁。

### 1.6 根源類別

**實作錯誤**。設計意圖（長回合中途按門檻壓縮；結束執行的 `length` 不另做處理）是對的，實作卻把只適用於後者的規定套到所有 `length`。不是設計方向錯誤，也不是前提過期。替代方案見 §3。

## 2. 根因與不可破壞的架構不變條件

根因：停止原因過濾把「回應被截斷」當成「不會再呼叫模型」。實際是否續跑由 Pi 依工具呼叫決定，而「這個回合完成且會續跑」已由既有的 `outcome === 'completed'` 與 `toolResults.length` 兩個條件表達。移除 `length` 後，過濾只剩 `error`／`aborted`。

不變條件：

1. 維持 `compaction.enabled=false` 與宿主三條壓縮入口；只用 Pi 公開函式（`compact()`、`buildSessionProjection()`、`findCutPoint()`、`shouldCompact()`、`calculateContextTokens()`、`estimateTokens()`）與 `turn_end` 邊界草稿介面；不 fork Pi、不自建 provider 循環或重試。
2. 壓縮准入、記帳、終態回報仍統一經 `ProviderGate`（`requestKind: 'compaction'`、provider 重試 0）與 `HostCompactionPort`；`HostCompaction`、`HostCompactionOptions`、`HostCompactionSettings` 的公開簽章不變。
3. 失敗封閉：壓縮準備、准入、摘要（錯誤、空白、只有 thinking、摘要本身被截斷）、草稿未寫入等任何失敗，一律不寫摘要、不落回 Pi 預設壓縮，登記 `pendingFailure='compaction'` 擋下一步主請求（中止除外）。
4. `length` 回應不經 `context_edit` 刪改；沒有工具呼叫的 `length` 維持 0 壓縮、0 重試；帶工具呼叫的 `length` 壓縮後保留呼叫與錯誤結果的配對。
5. 不改任何數值參數、config／profile、角色提示、Skill、產品資產、callback、closure／`context_pressure` 閘門；不新增單題內容，不調高 lint 基線。

關鍵風險核實：

- `findCutPoint` 不以 `toolResult` 為切點，最後一個合法切點是本次 `length` 回應，所以保留段起點不晚於它；摘要輸入不含本次截斷回應與錯誤結果。
- 沒有可摘要訊息時 `prepare()` 回傳 `undefined`，在 `gate.beginCompaction()` 之前返回，不申請准入、不記失敗。
- 切點落在本回合內部時沿用單一摘要請求（`singleSummaryPreparation`）。
- extension 順序固定為閘門、宿主壓縮、宿主 extension；邊界草稿在下一次 provider 呼叫前寫入，下一步看到壓縮後的投影。

## 3. 替代方案比較

| 方案 | 內容 | 裁定與理由 |
| --- | --- | --- |
| A | `#midTurnPreparation` 移除 `length` 排除，只保留 `error`／`aborted`；`toolResults` 非空與 `outcome === 'completed'` 兩個既有條件照舊 | **採用**：改動最小，沿用既有切點、單次摘要、准入與失敗封閉路徑 |
| B | 保留排除，改在 `agent_before_settle`、`context` hook 或 `ProviderGate` 觸發 | 捨棄：帶工具呼叫的循環不會 settle；`context` hook 沒有寫入邊界草稿的介面，也不能呼叫 `session.compact()`；在閘門觸發壓縮會破壞職責分離；刪除截斷回應違反原樣保留 |
| C | 同時改用投影估算（`projectedTokens` 或取兩者較大） | 捨棄：原始案例的 provider 用量（129,026）已遠超門檻，不是用量低估；改估算會改變一般回合的壓縮頻率並偏離 Pi 的估算方式，缺實證依據 |

## 4. 精確改動清單

| 檔案 | 改動 |
| --- | --- |
| [`host-compaction.ts`](../../../packages/pi-bridge/src/host-compaction.ts) | `#midTurnPreparation`：停止原因過濾移除 `length`，更新註解。估算式、切點準備、單次摘要、`#summarize` 與錯誤處理不動 |
| [`pi-provider-gate.test.ts`](../../../tests/contract/pi-provider-gate.test.ts) | 保留「length 停止且沒有工具呼叫」案例；在「HostCompaction：邊界路徑」新增三條案例（§5）與兩個測試輔助函式 |
| [Pi SDK 引擎遷移](2026-12-26-design-pi-sdk-migration.md) §3.5 | 把「`length` 回應原樣保留，不另做摘要或重試」限定為沒有工具呼叫、結束執行的情形，接續說明帶工具呼叫時的門檻壓縮 |
| [文檔索引](../README.md) | 新增本規格索引列 |

## 5. 無模型驗證計畫

層次：真實 Pi `AgentSession`＋`ProviderGate`＋`HostCompaction`＋腳本化 `ModelTransport`，全部在本機、不呼叫模型。

沿用且不改的既有保障（`pi-provider-gate.test.ts`）：沒有工具呼叫的 `length`（1 個請求、0 壓縮）、一般工具呼叫回合的中途壓縮、草稿未寫入偵測、摘要準備失敗與空白摘要的失敗封閉、切在工具呼叫回合內的單一摘要。

新增案例（視窗 10,000、保留量 1,000，故門檻 9,000；模型輸出上限 4,000）：

| 案例 | 情境 | 期望 |
| --- | --- | --- |
| 原始失敗反例 | 一個純文字回合後，第二回合 primary 回覆 `length` 加一個工具呼叫，用量 9,600 | 請求序列 primary、primary、compaction、primary；一個摘要請求，含先前歷史、不含錯誤結果；保留段起點是截斷回應 entry；下一次 primary 看得到摘要、截斷呼叫與錯誤結果，`engineMaxTokens` 為 4,000；回合正常結束；帳本 `completed`、上報 `ended` |
| 未達門檻 | 同情境，用量 120 | 0 壓縮、0 摘要、0 上報；下一步收到錯誤結果後完成 |
| 失敗封閉 | 原始失敗反例加 `prepareCompaction` 錯誤 | 不寫摘要、0 摘要請求、`pending` 為 `compaction`、下一步被閘門擋下且不送第三個 primary、上報 `context_prepare_failed` |

修復前基線：原始失敗反例與失敗封閉兩條失敗（下一次 primary 的引擎上限實為 1），未達門檻案例通過。

時間戳：Pi 估算脈絡時，回應的時間戳不早於前面的摘要就沿用其用量。腳本化 transport 若在同一毫秒內完成摘要，壓縮後的請求會誤沿用壓縮前的舊用量（凍結時鐘實驗得到引擎上限 1）；案例在回覆摘要前讓時鐘走過目前這一毫秒。

命令：實作代理跑 `npm run typecheck`、`npm run build`、`npx vitest run tests/contract/pi-provider-gate.test.ts`、`npx vitest run tests/contract/docs-lint.test.ts tests/contract/repo-boundaries.test.ts`；主控最終跑 `npm run check`。

未驗證邊界：無模型測試只證明工程控制流，不證明真實模型不再觸發 `length`，也不宣稱解題率提升。

## 6. 已知限制

- 若切點退回起點（沒有可摘要訊息），`prepare()` 回傳 `undefined`，不壓縮也不申請准入；下一步 `engineMaxTokens` 仍可能是 1，既有的 context pressure 保護照常運作。
- `length` 回合現在也可能產生壓縮。啟用 `solverCheckpointOnCompactionWithoutWorkbook` 時可能正常觸發 `post_compaction` 檢查點並開始累計寬限次數；復測時須與舊行為區分。
- 本次截斷回應必留在保留尾段；單則超大截斷回應加固定底噪仍逼近視窗時，上層的 `context_pressure`／overflow 保護仍可能結束該執行。

## 7. Non-Goals

- 不改壓縮門檻、保留量、預算、config／profile、角色提示、Skill 與產品資產。
- 不處理模型輸出被截斷本身：不重試、不刪改 `length` 回應。
- 不改用投影估算（方案 C）；不修改或 fork Pi。
- 不宣稱消除所有 `context_pressure` 或提升解題率；不做真實模型、容器、靶機或求解驗證。

## 8. 級別與審計

九項邊界事實全為 `no`。寫入 `packages/pi-bridge/src/host-compaction.ts`（`policy.json`：B 級敏感），整體為 **B 級敏感路徑**，不需 A 級授權。實作前與實作後均須獨立審計（首選 Claude Opus 5.6 High，設計者與實作者不得審）；實作首選 Claude Sonnet 5.6 Max。實作前與實作後獨立審計（Claude Opus 5.6 High，2026-12-27）結論均為 APPROVE、無 BLOCKER，建議已納入本規格。
