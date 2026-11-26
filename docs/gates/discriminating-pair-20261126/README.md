# 判別實驗規則配對批次：執行與完整性記錄（2026-11-26）

> 本記錄含臂別對照，不得提供給盲評複核者。run 資料在倉庫外：`/Users/caihaoming/Documents/pentest-agent-run-data/discriminating-pair-20261126/`。本目錄只存計數、類別與路徑。

**狀態：18 個 run 已執行並通過完整性核對；盲評複核未執行（待用戶決定：約一小時唯讀複核收尾，或在 B §8.2 記 unknown 中止）。** 驗證對象是 commit `ca3b9298` 加的三處提示資產（recon.md、domain-solver.md、`discriminating-experiment` Skill）；協議見 `/tmp/ctf-goal/disc/verify-protocol.md`（不持久，關鍵數字已記於下）。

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

## 原始觀察（複核前的粗事實，不是驗收指標）

| 指標 | 結果 |
| --- | --- |
| 解出 | 0/18，兩臂皆 0（無方向性差異；解出依 B §8.2 不作判準） |
| Skill 調用 | 0/18（新 Skill 從未被載入；規則若有影響，來自角色檔常駐文字） |
| http.request | ac5a1bc0 規則臂 38–105、無規則臂 27–119；RustAction 規則臂 79–143、無規則臂 76–117 |
| 可觀測 tokens | 每 run 0.33M–0.86M |

兩點保留：歷史 ac5a1bc0 約 3/7 解出而本批 0/12，每 run 環境重置可能比歷史「髒靶機續跑」更難（兩臂同等），亦可能為小樣本雜訊；主指標（機制未證實且當時可判別的段數與段內 http）需盲評複核才能得出。

## 後續

- 臂別對照與複核 prompt 已持久化到批次目錄：`arm-map.json`、`review-prompt.md`；工具在批次 `tools/`；欄位定義沿用 [2026-11-25 複核](../discriminating-review-20261125/README.md)。
- 待用戶二選一：貼 `review-prompt.md` 給**全新** session 做約一小時唯讀複核，之後回寫 B §8.2 收尾；或直接記 unknown 中止。本記錄不構成執行授權。
