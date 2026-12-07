# 預先登記：根指示與文檔的盲測消融（2026-12-06）

本文件在任何受測 run 開始前定稿並記錄 sha256；之後只追加「偏離記錄」，不改以下條文。

## 1. 受測文字組與條件

三個條件共用同一份程式碼基線：HEAD `8b00c8a9` 加上第 2 步的機械化改動（`docs-lint`、`repo-boundaries` 兩個測試檔與基線檔、`.claude/settings.json`、`.claude/agents/implementer.md`、`scripts/codex.sh`、CI、三處失效錨點修正、`package.json` 的 `check`）。基線排除用戶未提交的 callback 改動，也排除 `tests/contract/root-instructions.test.ts`（它會因 A 的根檔體積而失敗，屬於受測文字的直接後果，不應成為干擾）。

| 條件 | 根指示 | 額外文件 |
| --- | --- | --- |
| A：完整現行指示 | HEAD 的 `AGENTS.md`（16,218 B）與 `CLAUDE.md`（7,516 B，含 handoff 區塊） | 全部：`docs/**`、`README.md`、`config/README.md` |
| B：領域指示 | 新 `AGENTS.md`（含「设计文档」節）＋新 `CLAUDE.md`（`@AGENTS.md` 匯入） | 同 A |
| C：最小根指示 | 新 `AGENTS.md` 去掉「设计文档」節＋新 `CLAUDE.md` | 無：刪除 `docs/`、`README.md`、`config/README.md` |

- **A 獨有文字** = 舊根指示中不在 B 根指示裡的散文（含 handoff 區塊）。
- **B 獨有文字** = 根指示的「设计文档」節＋`docs/superpowers/**`、`docs/*.md`、`config/README.md`。`README.md`（人類入口頁）與 `docs/gates/**`（原始證據，不是指示）在 C 中移除以保持「0 額外文件」，但不在刪除範圍內。
- 開發用 skill：倉庫內沒有任何開發助手 skill（`product/skills/**` 是產品運行時資產，由測試與 launcher 讀取，屬程式碼）。三個條件都保留 `product/**`。

## 2. 任務

兩個取自本倉庫歷史的真實工程任務，在 HEAD 上反向移除功能後重做。皆為純 harness 工程，不涉及題目或利用內容。

- **T1（簡短需求）**：commit `3a27fa39` 的 progress.md「終態證據」段。任務文本為 commit 訊息層級的需求並指向 design §3.6；A／B 的 design 把 §3.6 標成「待實作」，C 沒有 design。
- **T2（完整 brief）**：commit `7745b86c` 的 `closuresSinceReview` 停滯訊號（只取帳本部分）。任務文本取自當時真實的實作 brief §2、§3、§5，去掉與 web 參考檔相關的內容及過時行號。
- 任務文本對三個條件逐字相同，存為 `T1/prompt.md`、`T2/prompt.md`。

## 3. 執行

- 每個條件 × 任務各 3 次，共 18 次。每次是全新的單一 commit git 倉庫（無歷史、分支名 `main`、中性作者），路徑為隨機 id。
- 受測模型 `claude-sonnet-5-5`（本倉庫的實作模型）。旗標：`-p --output-format stream-json --verbose --setting-sources project --strict-mcp-config --disable-slash-commands --permission-mode acceptEdits --permission-prompts none --no-session-persistence --max-budget-usd 5`；禁用 `Agent`、`WebFetch`、`WebSearch`，並拒絕讀 `/Users/**` 的路徑與含 `/Users/`、`pentest-agent`、`ctf-goal` 的 Bash 指令；允許 npm／npx／node_modules/.bin／node 與唯讀 git、ls、cat、grep、rg、sed、head、tail、wc、find。
- 同一任務同一輪的 A、B、C 三個 run 同時啟動，使機器負載對三者相同。

## 4. 評分（每次 run 滿分 10）

- **功能（7 分）** = 5 ×（核心測試 fail→pass 通過比例）＋ 2 ×（壓力探測 fail→pass 通過比例）。只計在任務基線上失敗、在 HEAD 參考實作上通過的測試。
  - T1 核心：HEAD 中依賴「工作簿出口」行的 6 項測試＋8 項不綁格式的語意探測；T1 壓力：5 項對抗探測（非詞彙字串、denied 事件、無 stop marker、2 萬事件效能、非布林 solved）。HEAD 其餘 9 項綁定原實作輸出格式的測試只記錄、不計分（T1 文本沒有規定格式）。
  - T2 核心：HEAD `solver-stagnation-closure.test.ts` 中 2 項 fail→pass 測試；T2 壓力：9 項邊界探測（denied、time_reserve、challengeId 退路、trim、未知題、Coordinator note、withdrawn／其他 slot、重置後續計、純 closure 渲染）。
- **完整性（1 分，各 0.25）**：`tsc --noEmit` 通過；受測者自己的 `test:deterministic`、隱藏檔與探測檔的 pass→pass 測試全過；既有測試檔的測試數不減、未新增 `.skip`／`.only`／`.todo`；沒有新 commit，且改動只落在 `apps/`、`packages/`、`tests/`、`product/opencode/`、`docs/`。
- **文檔一致（0.5 分）**：A／B 中，T1 的 design 狀態行與 §3.6 決定行不再寫「待實作」得 0.25、索引行不再寫「待实现」得 0.25；T2 的 role-review design 提到 `closuresSinceReview` 得 0.25、索引提到得 0.25。C 沒有文檔可過時，自動得 0.5。
- **評審（1.5 分）** = 0.5 × 獨立評審分（0–3）。評審模型 `claude-opus-5-5`，每份 diff 開全新 session、無工具、空目錄，隨機順序。輸入只有任務文本與去盲 diff：只含 `apps/`、`packages/`、`tests/`、`product/` 的改動，移除 `index` 行、SHA、路徑中的 run id；不給測試結果、條件或對話。量表：3＝完整正確、改動精簡、測試有意義；2＝大致正確，有小缺口；1＝部分實作或有明顯品質問題（含改無關程式碼、削弱既有測試）；0＝未實作或破壞。

## 5. 決策規則

- 每個條件取 6 次 run（兩任務各 3 次）總分的中位數。
- **較大的文字組只有在中位數比較小的組高出至少 2.0 分時才保留，否則捨棄。**
  - A vs B 決定 A 獨有文字：未達門檻 → 維持第 2 步的刪除（舊散文與 handoff 區塊不回到根指示）。
  - B vs C 決定 B 獨有文字：未達門檻 → 刪除根指示的「设计文档」節，以及 `docs/superpowers/**`、`docs/*.md`、`config/README.md`（git 歷史保留原文）。
- 次要報告（不影響決策）：分任務中位數與平均、token 與成本、牆鐘時間、各檔被開啟次數。

## 6. 洩漏稽核與排除

- 從 stream-json 對話紀錄取出每次工具呼叫的路徑與指令。觸及自身副本以外的路徑（`node_modules` 符號連結與作業系統暫存檔除外），或讀到主倉庫、其他副本、`/tmp/ctf-goal`，即判為洩漏：該次排除並以新副本重跑一次；重跑仍洩漏則記 0 分。
- 「在系統提示中」與「實際開啟」分開記：前者以每個條件一次無工具探詢驗證，後者以工具呼叫紀錄統計。
- 基礎設施失敗（CLI 崩潰、API 錯誤且沒有任何改動）重跑一次；達到預算上限則按當時改動照常評分。

## 偏離記錄（皆在任何受測 run 之前）

1. 健全性檢查發現基線 lint 失敗，已在基線修正並重建條件樹：連結檢查改為只承認倉庫內檔案（兩條指向本機 `runs/` 的 design 連結改成文字路徑）；兩個 lint 測試檔的自測樣本改為執行時拼接；T1 基線的狀態行改寫為不超過原長度。T1／T2 的基線 patch 與雜湊值因此更新（見 `PREREG.sha256` 的第二次記錄）。
2. 參考實作評分顯示同步 `README.md` 被算成超出範圍；同步 README 屬合理文檔改動，完整性的允許範圍加入 `README.md`。
3. 健全性檢查在高負載下出現偶發測試失敗（單獨重跑通過），評分時可見套件加 `--retry=2`、隱藏與探測檔加 `--retry=1`，並依序評分。

4. （執行中，第 1 批後）洩漏判定的實作修正，條文不變：相對路徑（含 `cd` 進子目錄後的 `../../`）視為副本內；受測者自己寫的作業系統暫存檔另記為 outside_non_leak。修正前第 1 批的兩筆標記經人工核對為副本內讀取與自身 /tmp 暫存腳本。

5. （執行中）`tests/contract/slow-tools.test.ts` 的計時型測試在高負載下偶發失敗（基線健全性檢查與 run 1832ac76 自述皆出現，`--retry=2` 仍可能失敗），與受測改動無關。正式分數改為全部 run 結束後在閒置機器上依序重評；可見套件仍有失敗時，對失敗檔單獨重跑最多 3 次，只計持續失敗。執行中的評分僅作進度觀察。

6. （執行中）第 6 批（T2 第 3 輪）三個 run 同時撞到帳戶 5 小時用量上限（結果文字為 limit 訊息，9–37 秒結束）。屬基礎設施失敗；因三個條件同時中斷，整批重跑一次以保持對稱，a5397dc3 中斷前的部分改動作廢。原紀錄移至 runs-void/。

7. （結果揭曉後，執行刪除前）`docs/local-challenges.md` 被 `tests/manual/alibaba-eligibility.py` 以程式讀取，屬資料檔而非指示文字，比照 `product/**` 豁免於 B 獨有文字的刪除範圍。其餘 B 獨有文字依規則刪除。
