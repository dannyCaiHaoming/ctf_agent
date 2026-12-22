# V18 `2023-web-ezbean` 未解 run 診斷分析（經 Codex 審計校正）

**狀態：** 離線工程分析（2026-12-21）。記錄 V18 `2023-web-ezbean` 未解 run 的結構化診斷、Codex 審計校正與分層修復方向；不含 flag 或可重放解法，真實模型收益尚未驗證。已依目前 `apps/` 程式碼（HEAD `c896afa`；`apps/` 相對 run commit `9b1f799` 淨變更為零）重新核對程式碼引用，核心機制與引用位置均仍成立。

## 0. 範圍、證據與審計

- **Run：** `eval-v18-web-20261219-ezbean-45m` / `run_ba09cba7-06ec-430c-8d4a-7548946e6e74`（commit `9b1f799`、OpenCode `2.5.1`、45m／3M）。
- **方法：** 依 [未解題診斷與能力缺口復盤手冊](../../unsolved-challenge-diagnosis-playbook.md)，以結構化事件逐筆核對；不讀原始 transcript 作逐字推論，不把模型自述當宿主事實。
- **審計：** Codex GPT 6.3 Astra High 獨立唯讀審計，已吸收四項重大校正（`P0-1`～`P0-4`）與修復排序建議。

### 問題索引（便於逐項理解）

1. [核心根因 1：跨 `parentID` 的子會話結果歸因缺口](#核心根因-1跨-parentid-的子會話結果歸因缺口)
2. [核心根因 2：高 context 壓力下的 1,024-token 低輸出截斷、`cache.read` 觀測盲區與 `recon.read` 輸出超界](#核心根因-2高-context-壓力下的-1024-token-低輸出截斷cacheread-觀測盲區與-reconread-輸出超界)
3. [核心根因 3：過寬否定缺 `scope`、跨 slot 失效契約缺失與 Coordinator 轉述偏差](#核心根因-3過寬否定缺-scope跨-slot-失效契約缺失與-coordinator-轉述偏差)
4. [核心根因 4：Tier-1 靜態 TCP 回應邊界與後段未驗證](#核心根因-4tier-1-靜態-tcp-回應邊界與後段未驗證)
5. [分層修復方案與建議順序](#三分層通用解決方案與建議實作順序)

---

## 一、正確解題階段 vs V18 實際運行流程逐段比對

先排除外圍硬邊界：本 run `status=completed`、`stopReason=completed`、`solved=false`、`submissions=0`、`candidates=0`，總耗時 **41.3 分（2,478.9s，距 deadline 仍剩 222.8s）**，`375` 次模型呼叫（0 失敗／0 重試／0 隔離），`112` 個 tool jobs，`7` 次 `callback.create`，`4` 次 Recovery Critic，表觀 observable tokens `947,492 / 3,000,000`（`lowerBound=true`；另計 `cache.read` 合計 `36,105,728`）。

| 階段 | 參考正確流程要求 | V18 實際執行軌跡（`seq`／時間） | 偏差與工程歸因 |
|---|---|---|---|
| **1. 附件與入口盤點** | 確認 `/read` 入口、過濾規則、目標類別與運行環境依賴差異 | `t=13.1–162.5s`：`static-analyst` 跑 12 步，遇 5 次 `policy`＋1 次 `other` 拒絕，最終 `finish=stop` 寫出 **7,671 字元**報告並於 `seq=371` 交付 Coordinator；但 `seq=368` 宿主 `resultFacts` 歸類為 **`unknown / multiple_assistants / textChars=0`** | **宿主結果歸因缺口**（非報告丟失）：`t=45.3s` 出現第二筆 `user` 訊息致 `parentID` 切換，[child-result.ts](../../../apps/launcher/src/child-result.ts) 只收原始 `userMessageID` 的直接子訊息而漏看最終 `stop` |
| **2. 源碼與部署行為對齊、觸發外連回呼** | 辨識附件精簡源碼（4 支 `.java`、無 `pom.xml`、缺 `toString()` 與顯式 SUID）與容器實作差異，建立可達回呼鏈 | `seq=604 (t=409s)` 發現附件特徵回 `error`；`seq=1529 (#122，有 scope)` 與 `seq=2251 (#191，缺 scope)` 兩度寫出過寬否定；Critic #2（`seq=1664`）另記 Coordinator 轉述與工作簿 `#40/#120` 矛盾（`capabilityGap=coordination`）；至 `seq=2952 (t=2292.1s)` 才於 `#266` 推翻 `#191` 並觀測到外連回呼 | **雙重放大效應**：<br>① **Context 壓力與低輸出截斷**：4/4 Solver 會話在 `input+cache.read` 跨過 `~125.7K–132.8K` 後全數觸發 `finish=length`，51 次中 50 次精確卡死 `output+reasoning=1024`（44 次 `output=0`），6 次 execution `failed`、3 次 `completed` 被誤判 `incomplete`；<br>② **工作簿過寬否定與協調失真**（Playbook P4／P5） |
| **3. 外連協議回應與取得目標輸出** | 在外連建立後，確認目標實作版本並以相容協議／回應完成後續互動並取回結果 | `seq=2927 (t=2274.8s)` `izAZ62wh` 首次 `length`（第 56 步，`prompt=125,736`）；`seq=2952 (t=2292.1s)` 寫 `#266`；`seq=2964` `#12` 正常 `stop`；後續 resume `#13`（`seq=3017 #271`）與 `#14`（`seq=3050 #272`）僅間隔 **79.6s** 即轉入 Critic #3（`seq=3136`）與 finalize | **時間窗口壓縮＋靜態協議邊界未確證**：<br>① 後段活動窗口偏短且伴隨密集 1,024 截斷與 `resultFacts` 假陰性（`#13/#14` 實際末筆均為非空 `stop`，卻被宿主報成 `length / textChars=0`）；<br>② `callback.create` 的 TCP 模式為**靜態預填序列**（`responses[]`＋`tcp_framing`，`responsesQueued` 僅證寫入 socket，不證對端處理），後續階段未充分驗證 |
| **4. 收尾與停止閘門** | 有可行觀察通道與未驗證假設時不提早收束，或完整複核後有據停止 | `seq=3165 (t=2442.7s)` V18 `stop.gate` 成功攔截 6 筆未審 closed questions（觸發 Critic #4 `seq=3196`）；`seq=3218 (t=2477.2s，剩 222.8s)` 因 continuation 上限 `exhausted` 放行停止，`seq=3219` 記 `activeChannels=true`、`open_hypotheses=2`、`skipReviewUsedWithActiveChannels=true` | Stop Gate 機械攔截有效，但前段已耗掉 ~38 分且剩餘時間逼近收束門檻，無候選可提交（`candidates=0`） |

---

## 二、一針見血的核心根本原因（經 Codex 審計校正版）

> **核心總結**：本次未解出並非「模型完全找不到線索」或「總預算不足」，而是由 **兩大高影響宿主／配置機械缺陷** 與 **兩項流程／邊界缺口** 交疊造成。現有證據不足以歸因於單一主因，也不可宣稱修完某一項即可保證解出完整鏈（`candidates=0`，後續打包與驗證階段均屬未實測）。

### 核心根因 1：跨 `parentID` 的子會話結果歸因缺口

- **系統級最嚴重**：[child-result.ts](../../../apps/launcher/src/child-result.ts) 僅篩選 `parentID === source.userMessageID` 的直接子訊息；當子會話執行期間出現第二個 trigger（v2 的 `user` 或 `synthetic`，bridge 兩者都投影成 `role: 'user'`）導致後續 assistant 的 `parentID` 切換時，所有正常完成的終態都掉出分類集合。
  - 目前程式碼位置：來源凍結於 [control-service.ts](../../../apps/launcher/src/control-service.ts) 的 `freezeChildSource`／`freezeSyncSource`（第一個 `chat.message` hook 的 `messageID` 成為 `source.userMessageID`；只有後續 hook 再帶不同 `messageID` 才會標成 `conflict / different_user`）。背景完成通知在 `receiveCompletion` 讀取子會話訊息後呼叫 `classifyChildResult`，同步路徑在 `toolAfter` 的 `ordinaryCompleted` 分支同樣呼叫它。
  - v2 訊息正規化：`packages/opencode-bridge/src/v2-client.ts` 的 `normalizeV2Messages`／`resolvePendingParent` 把上一個 assistant 之後累積的 `user`／`synthetic` 都視為 trigger；只有一個 trigger 時綁它，多個 trigger 時容忍「最多一個 `user` 加若干嚴格遞增時間的 `synthetic`」並綁到**最後一個** trigger（測試明確鎖定 `user1 + synthetic2 → parentID = synthetic2`）。因此即使 raw 只有一個真正的 user 提示，只要中途多一筆 synthetic，後續 assistant 的 `parentID` 就會偏離宿主凍結的第一個 `userMessageID`；該 synthetic 若未走 `chat.message` 更新來源，更不會轉成 `source_conflict`，而是靜默漏看。
  - 分類器第一層過濾在 `classifyChildResult` 的 `relevant`（[child-result.ts](../../../apps/launcher/src/child-result.ts)）：只留 `id === source.userMessageID` 或 `role === 'assistant' && parentID === source.userMessageID`；第二層 `assistants` 再要求同一個 `parentID`。因此第二批 assistant 不是被判為衝突，而是整個從 `unique` 集合消失，後面的 V18 多終態挑選（只作用於同 `parentID` 的 `assistants`）也看不到它。
  - 分類結果的下游投影：背景路徑先寫入 `resultFacts`，父會話 `chat.message` 時由 `completionDisplays` 取 `completeness / reason / finish / textChars` 投影給 Coordinator（`unknown` 時 `textChars` 為 `null`）；同步路徑由 `syncDisplay` 取同一份事實。原生完成通知仍已交付，錯的是宿主事實投影。
  - **與並發能力關係的邊界：** 這不是「同題多個子會話並行」互相污染（每個 child session 有獨立 sessionID/source）；直接成因是單一子會話內出現第二個 trigger 與 v2 bridge／v1 單一 `userMessageID` 分類契約不匹配。V14 的並行角色／背景派工與 V15 的背景 subagent、合成收件匣訊息會增加合成 trigger／喚醒的出現機會，背景完成通知與宿主喚醒也可能改變訊息排列，但並發本身不是充分或唯一原因；即使並發全關，只要同一子會話中途有第二個 trigger，缺陷仍會觸發。
- 實測 11 次 Solver execution 中，**6 次 `failed`**（4 次 `multiple_assistants`、2 次 `length`），**3 次 `completed`（`#7`、`#13`、`#14`）實際末筆皆為非空 `stop`（139／146／72 字元，完成通知 247–321 字元皆已交付），卻被宿主歸類成 `incomplete / length / textChars=0`**；`static-analyst`（`3kps0TPX`）同樣末筆 `stop` 7,671 字元且完成通知 7,846 字元已於 `seq=371` 交付，卻被歸類成 `unknown / multiple_assistants / textChars=0`。這會直接誤導 Coordinator 決策、誤判空交付並干擾任何基於 `empty_result` 的閘門策略。

### 核心根因 2：高 context 壓力下的 1,024-token 低輸出截斷、`cache.read` 觀測盲區與 `recon.read` 輸出超界

- 4/4 `domain-solver` 會話均在真實 prompt（`input + cache.read`）超過 ~125.7K–132.8K 時首次出現 `finish=length`（1-based 呼叫序號）：`7tgtxkpt` 第 33 步（`125,763`，峰值 `158,362`，12 次）、`kS49gt9M` 第 17 步（`126,283`，峰值 `218,675`，28 次）、`e8gYk53e` 第 59 步（`132,798`，峰值 `144,791`，6 次）、`izAZ62wh` 第 56 步（`125,736`，峰值 `142,548`，5 次）。
- 全 run 共 **128 次**呼叫 `prompt >= 128,000`，全部呼叫的 `output + reasoning` 均不超過 `1,024`；51 次 `finish=length` 中 **50 次精確為 `1,024`**（44 次 `output=0`），唯一例外為 `izAZ62wh` 首次截斷（`1,191`）。宿主 `maxOutputTokens` 最低仍有 `2,053,660`，已排除是宿主剩餘 observable budget 直接壓低。
- **配置與盲區**：[alibaba-batch-config.py](../../../tests/manual/alibaba-batch-config.py) 硬寫 `limit.context=128000`；[model-reliability.ts](../../../apps/launcher/src/model-reliability.ts) 未計入 `cache.read`（使單次 prompt 膨脹在表觀指標中不可見）；同時 [experience-store.ts](../../../apps/launcher/src/experience-store.ts) 的 `recon.read` 24,000 B 限制未包住首筆、`index`、額外欄位與 [control-service.ts](../../../apps/launcher/src/control-service.ts) 的外層包裝，導致 `kS49gt9M` 第 5–9 步五次 `recon.read` 合計回傳 **115,645 B**（單次最高 `43,658 B`），大幅推升 context 壓力。
- **證據邊界註記：** 因本次日誌未直接記錄 OpenCode 發往供應商的最終 `max_tokens` 請求體與生效的 `compaction.auto`，上述屬「高度符合 context 壓力下的低輸出額度現象」，而非已 100% 鎖死供應商／引擎內部公式之因果。

### 核心根因 3：過寬否定缺 `scope`、跨 slot 失效契約缺失與 Coordinator 轉述偏差

- `#191` 缺 `scope`（`refutationsMissingScope: 1`）且將局部簽章測試外推為整個部署類別不可用；更關鍵的是 [experience-store.ts](../../../apps/launcher/src/experience-store.ts) 現行規則禁止 `facts` 直接 `supersedes` `refuted`，即使 `#266` 後續推翻 `#191`，也缺乏跨 slot 機械失效機制。
- Critic #2（`seq=1664`）記錄 Coordinator 轉述與工作簿 `#40/#120` 矛盾，造成無效分派。

### 核心根因 4：Tier-1 靜態 TCP 回應邊界與後段未驗證

- [callback-tools.ts](../../../apps/launcher/src/callback-tools.ts) 的 TCP 模式僅能按順序回送預填靜態 `responses[]`（HTTP 另支援靜態精確子路徑映射），且其 `responsesQueued` 僅代表寫入本機 socket，無法證明對端成功收取或解析。結合後段時間窗口偏短，現有證據只足以確認「存在靜態協議能力邊界且後續階段未充分驗證」，不能把該邊界定性為唯一失敗原因。

---

## 三、分層通用解決方案與建議實作順序

依 Codex 審計校正，建議修復順序為：

**A3 → A1 / A2 → B1 / B2 → 續接與停止策略 → A4 / C**

（先修準確觀測與結果歸因，否則無法可靠判斷哪個會話該強制開新 session。）

### 第一優先：宿主機械層（A3 → A1 / A2）

1. **A3（最高優先）修復子會話跨 `parentID` 結果歸因**
   - 修正 [child-result.ts](../../../apps/launcher/src/child-result.ts) 與會話事件關聯，使同一可信 execution 區間內因中途 `user`／合成訊息切換 `parentID` 而產生的合法終態（覆蓋 `static-analyst` 與 Solver `#7/#13/#14`）能正確歸因。
   - 嚴守可信 execution 邊界（絕不無條件取最後一筆 assistant），並將 `resultFacts` 分類與原生完成通知交付分開測試。
   - 查明本 run 中子會話第 5 步附近第二個 trigger 的實際來源（raw `user` 還是 `synthetic`、由哪個宿主／引擎路徑寫入；已排除 `static-analyst` 末呼叫提醒，因當時上限 30、僅用至第 5 步）。

2. **A1 分離三種 Token 口徑與修正 `limit.context` 配置**
   - 在 [alibaba-batch-config.py](../../../tests/manual/alibaba-batch-config.py) 與設定範本中改為可配置 `--context-limit`（對齊模型實際規格，不硬寫 `128000`）。
   - 於 [model-reliability.ts](../../../apps/launcher/src/model-reliability.ts)／`model-calls.json`／`replayMetrics` 明確拆開三項觀測：**observable budget 用量（維持既有口徑）**、**cache-aware prompt 大小（`input + cache.read`）**與**請求實際 `maxTokens`**（缺失／不可得記 `unavailable`）。
   - 待 A3 歸因修準後，再搭配可配置門檻的 `context_pressure` 警示與新建會話引導（避免單次偶發 `length` 即誤鎖合法續接）。

3. **A2 對 `recon.read` 最終序列化輸出實施總位元組硬上限**
   - 修正 [experience-store.ts](../../../apps/launcher/src/experience-store.ts) 與 [control-service.ts](../../../apps/launcher/src/control-service.ts)，將位元組上限套用在**最終完整回傳物件**（涵蓋首筆、完整 `index`、annotation／coverage、`process_storage` 與 `export`）。
   - 確保超大首筆與 cursor 分頁仍能保證前進不卡死。

### 第二優先：工作簿與協調契約層（B1 / B2）

4. **B1 派單以宿主權威 ID 投影取代 Coordinator 自由轉述**
   - Coordinator 派單僅引用條目 ID，由宿主投影提供權威版本、有效狀態、`scope` 與 `evidence provenance`，消除轉述翻轉事實的空間（同時保留角色決策權）。

5. **B2 補齊 `refuted` 必填 `scope` 與跨 slot 失效契約**
   - 涵蓋 `refuted` 與 `hypotheses.refuted`（[control-service.ts](../../../apps/launcher/src/control-service.ts) 已有 warning，不再只疊提示詞）。
   - 在 [experience-store.ts](../../../apps/launcher/src/experience-store.ts) 設計明確的**跨 slot 失效關係**與可信引用檢查，使新 `facts` 推翻舊 `refuted` 時能在 Critic 視圖清楚標示失效。

### 第三優先：能力邊界呈現與通用方法（A4 / C）

6. **A4 明確化 `callback` 能力快照與觀測限制**
   - 在 `capabilitySnapshot` 分協議明示：TCP 為靜態預填序列（`responsesQueued` 不證對端解析）、HTTP 為靜態精確子路徑映射。
   - 是否另案評估受控動態協議回應能力，須先由產品邊界決策確認（本 run 不足以單獨證明其必要性）。

7. **C 通用方法查重後再決定**
   - 針對「提供源碼與運行實作存在漂移時的快速判別」，先核對既有 `product/skills/` 參考檔（如 `source-version-and-behavior-comparison.md`）是否已有同義條文，避免重複疊詞；絕不引入單題名稱或類別特徵。

---

## 後續建議

若認可上述經 Codex 審計收斂的結論與修復順序，下一步可依 [多模型開發工作流手冊](../../multi-model-arch-dev-workflow.md) 開啟 **V19**（A3 子會話跨 `parentID` 歸因＋A1/A2 Context／`cache.read` 觀測與 `recon.read` 總上限＋B1/B2 工作簿跨 slot 失效契約）的正式設計、審計與無模型契約實作；同時需確認 A4（雙向動態協議回呼）要維持標記為環境邊界，還是後續另案評估。
