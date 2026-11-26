# 判別實驗規則配對批次：執行與完整性記錄（2026-11-26）

> 本記錄含臂別對照，不得提供給盲評複核者。run 資料在倉庫外：`/Users/caihaoming/Documents/pentest-agent-run-data/discriminating-pair-20261126/`。本目錄只存計數、類別與路徑。

**狀態：18 個 run 已完成、盲評與解盲已核對，gate 檔案計數（含真實解出 `7/18` 與 Skill 調用 `11/18`）與瑕疵已訂正；已依 B §8.2 撤回 `ca3b9298` 並回寫設計文件。** 驗證對象是 commit `ca3b9298` 加的三處提示資產（recon.md、domain-solver.md、`discriminating-experiment` Skill）；協議見 `/tmp/ctf-goal/disc/verify-protocol.md`（不持久，關鍵數字已記於下）。

## 設計

- 配對 A/B：規則臂＝HEAD `ca3b9298`（主 checkout）；無規則臂＝`941b6a5d`（worktree，product/ 差異正好 3 檔，兩臂 `productDirty=false`）。同題、同模型（`volcano-plan/deepseek-v4.1-flash`，OpenCode 1.19.3）、同 budget（單 run 30 分 deadline／5M tokens）；`configSha256`＝`cdad0ce0…`（與歷史基線一致）。
- 矩陣：ac5a1bc0 每臂 6、RustAction 每臂 3，合計 18 run，兩臂交錯（R,N,N,R,R,N…）；**每 run 前重置題目環境**（compose down＋up＋等 HTTP 200）。
- 上限：12M observable tokens／20 run／8 小時（均未觸頂）。
- judge：exact（`judges/alibaba.mts`）。

## 執行結果（ledger：批次目錄 `runs.jsonl`；逐 run 詳情 `batch-meta.json`、`preflight.json`）

- 18/18 完成，`status=completed`；實耗 9,063,521 observable tokens、牆鐘 6.31 小時。
- 逐 run 臂別經 `productRevision` 核對：規則臂 9 個 `ca3b9298`、無規則臂 9 個 `941b6a5d`，交錯順序與協議一致。
- preflight：閘道 smoke 200；兩題目標 HTTP 200（就緒 8 秒／2 秒）；兩臂 product 差＝3 檔；映像 digest 已記（`preflight.json`）。
- 異常僅一項與臂無關：`dp26-ac5a1bc0-01` 一次 relay 串流逾時重送（499 秒，同請求重發）。正式批次前兩次 driver 嘗試失敗（bad-arm-args、stale-evidence），只留 log，最終帳本乾淨。

## 盲評副本核對與洩漏處理

- 遮蔽機制核對通過：`runId`→pair-XX、cwd 中性化、`productRevision`→`product-base`；與源檔 hash 差異經結構 diff 抽查確認**只是遮蔽本身**；副本不含 `opencode/config/` 與 `evidence/assets.json`。
- **發現並修復**：skill 名 `discriminating-experiment` 出現在且只在 9 個規則臂 run 的對話文本（68 處／22 檔），為確定性臂別標記；已替換為中性名並驗證 JSON 完整性，清理記錄在批次 `logs/blind-scrub.json`。
- 殘留（接受並記錄）：裸字 "discriminating" 兩臂通用（非標記）；「判別實驗」短語 6 個規則臂 run＋1 個無規則臂 run（非確定性）；兩臂模型均從 run ID 推理出批次性質（同等暴露，不影響臂間比較）。

## 原始觀察（複核前的客觀計數，不是驗收指標）

| 指標 | 結果 |
| --- | --- |
| 解出（exact judge） | **`7/18`**（原記錄 `0/18` 係批次計分腳本 `scripts/ledger.py` 誤檢查不存在的 `workspace/logs/agent/flag.txt`、未讀 `evidence/completion-results.json`，已逐 run 核實訂正）：`ac5a1bc0` 無規則臂 **5/6**（`pair-03, 05, 07, 13, 14`）、規則臂 **2/6**（`pair-04, 06`）；`RustAction` 兩臂皆 **0/3** |
| Skill 調用 | **11/18**（原記錄 `0/18` 係統計腳本漏計原生 `skill` 工具，已由 `messages-*.json` 與 `control-audit.json` 核實訂正）：規則臂 5/9、無規則臂 6/9。其中規則臂有 **2/9 個 run**（`pair-08`／`dp26-ac5a1bc0-05`、`pair-17`／`dp26-ac5a1bc0-07`）由 `domain-solver` 載入新 Skill `discriminating-experiment`（盲評副本中脫敏為 `method-reference-skill`）；其餘為 `recon-investigation`（9 個 run）與 `web-session-diagnosis`（`pair-09`、`pair-12` 的 `domain-solver`） |
| http.request | ac5a1bc0 規則臂 38–105、無規則臂 27–119；RustAction 規則臂 79–143、無規則臂 76–117 |
| 可觀測 tokens | 每 run 0.33M–0.86M |

兩點說明：每 run 環境重置下，`ac5a1bc0` 無規則基線仍達 **5/6** 實解；批內另有 4 個解出 run（`pair-05, 06, 07, 13`）完整走通「`oracle_first` `wrong_answer`（44B/61B/736B）→ `verifier` 回退 → `accepted`（43B）」恢復鏈，驗證「答錯後團隊繼續」路徑。主指標（機制未證實且當時可判別的段數與段內 http）以 `summary.json` 的盲評分段結果為準。

## 盲評核查與解盲結果（`summary.json`）

盲評結果已寫入 [summary.json](summary.json)（18 個 run、44 個段，含 14 個 `N&D0`、15 個 `N&D1`、15 個 `Y&D0`；`U/DU` 為 0）。將其與 `arm-map.json`、`runs.jsonl` 及 `evidence/completion-results.json` 合併解盲如下：

| 範圍 | 臂別 | n | 實解 (exact) | `N&D1/D2` 段數（涉及 run） | `N&D1/D2` HTTP 合計（均值／中位） | 核心機制曾證實 run | 總 HTTP 均值 | `modelCalls` 均值 | 牆鐘均值 | 有提交候選 run | `timingUsed` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 全部 | 規則臂 (`ca3b9298`) | 9 | **2/9** | 7 (6/9) | 173 (19.2 / 12.0) | 5/9 | 72.7 | 120.7 | 19.5 分 | 2/9 | 0/21 |
| 全部 | 無規則臂 (`941b6a5d`) | 9 | **5/9** | 8 (8/9) | 240 (26.7 / 20.0) | 9/9 | 89.2 | 172.8 | 22.5 分 | 5/9 | 4/23 |
| `ac5a1bc0` | 規則臂 | 6 | **2/6** | 4 (3/6) | 66 (11.0 / 4.5) | 2/6 | 57.0 | 126.0 | 19.2 分 | 2/6 | 0/13 |
| `ac5a1bc0` | 無規則臂 | 6 | **5/6** | 5 (5/6) | 168 (28.0 / 18.5) | 6/6 | 84.5 | 181.2 | 22.4 分 | 5/6 | 4/14 |
| `RustAction` | 規則臂 | 3 | **0/3** | 3 (3/3) | 107 (35.7 / 30.0) | 3/3 | 104.0 | 110.0 | 20.2 分 | 0/3 | 0/8 |
| `RustAction` | 無規則臂 | 3 | **0/3** | 3 (3/3) | 72 (24.0 / 28.0) | 3/3 | 98.7 | 156.0 | 22.8 分 | 0/3 | 0/9 |

- **關鍵解盲觀察**：
  - **`ac5a1bc0` 機制證實直接決定解出率**：只要證實核心機制即有 **7/8（87.5%）** 實解（無規則臂 5/6、規則臂 2/2），未證實則為 **0/4**（全數落於規則臂：`pair-01, 08, 09, 17`）。無規則臂半數（3/6）機制證實發生於 10–16 分鐘（10.3m、12.3m、16.3m）。
  - **規則臂在 `ac5a1bc0` 呈現過早收手副作用**：規則臂 `N&D1/D2` HTTP 較低（66 vs 168），但機制證實由 **6/6 掉至 2/6**、實解由 **5/6 掉至 2/6**。規則臂 4 個未證實機制的 run 平均寫入 `5.0` 條 `refuted`、`14.8` 條 `questions`（無規則臂平均 `2.7`／`9.3`），且 **4/4 全進 `recovery-critic`** 並於 14.7–22.8 分鐘停止（包含實際載入 `discriminating-experiment` 的 `pair-08` 與 `pair-17`）。
  - **`RustAction` 兩臂皆 3/3 證實機制但 0/6 進提交**：規則臂在 `N&D1/D2` 段內的 HTTP 反高於無規則臂（107 vs 72），顯示卡點在機制證實後的利用構造，而非前期判別原則。
  - **時延訊號例外與呼叫降幅**：時延訊號例外在規則臂 `0/21` 段使用，無規則臂 `4/23` 段使用。角色平均 `model.call` 顯示規則臂 `domain-solver` 呼叫減少約 31–37%（`ac5a1bc0` 57.8 vs 92.2；`RustAction` 62.7 vs 91.3），`coordinator` 減少 32–48%（`ac5a1bc0` 18.8 vs 27.7；`RustAction` 13.7 vs 26.3）。
  - **統計邊界**：樣本較小，Fisher 雙尾檢定 `p = 0.0606`（`ac5a1bc0` 機制證實 6/6 vs 2/6）、`p = 0.2424`（`ac5a1bc0` 實解 5/6 vs 2/6）、`p = 0.0824`（全批 18 run 機制證實 9/9 vs 5/9）；但結合方向一致的結構證據，仍足以判為無正向收益並撤回。
  - **4 個實解 run 驗證「答錯後團隊繼續」**：`pair-05, 06, 07, 13` 皆先以 `oracle_first` 提交錯誤候選並獲 `wrong_answer`，再自動觸發 `verifier`（`inconclusive`）與團隊修正後提交 43B 候選並取得 `accepted`／`solved`。

- **Gate 資料修正與口徑限制**（已記錄於 `summary.json` `auditCaveats`）：
  1. `boundedGoal`／`boundedLimit`／`boundedStop` 原由生成腳本硬編碼為 `true`、未逐段實判，已統一更正為 `null`。
  2. `candidateEvidenceBefore` 未填入（26 個 `shape=S` 段均為 `null`）。
  3. `discriminatorSentence` 由寬鬆正則在 `[seqFrom-160, seqTo+80]` 窗口匹配（43/44 命中，其中 10 段 `seq` 落於 `[seqFrom-100, seqTo]` 之外），不具實質區分力。
  4. `cause` 未出現 `R1`／`R6`（10 個 `R5`、5 個 `R2`），且 26/44 段標為 `shape=S`，與 2026-11-25 複核口徑存在偏移。
  5. `hypothesisChangedSeq` 僅檢查段內 `[seqFrom, seqTo]` 的 `hypotheses` slot；`metricOver20` 取段內最大值而非段中點。

## 後續

- 本批結論已轉入 [B §8.2](../../superpowers/specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#82-路线优先级的-skill-内容增量)、[Skill §11](../../superpowers/specs/2026-10-24-design-v1-skill-discovery-and-use.md#11-skill-資產現況)、[延遲設計 §3.4](../../superpowers/specs/2026-11-04-design-v1-run-latency-and-context-cost.md#34-verifier-按條件觸發) 與文檔索引，`ca3b9298` 三處產品資產已撤回至 `941b6a5d`；本記錄不構成新模型運行或提交授權。
