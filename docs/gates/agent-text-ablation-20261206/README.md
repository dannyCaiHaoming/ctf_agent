# 代理文字盲測消融（2026-12-06～07）

**結論：** 依預先登記規則（較大文字組的 6 次 run 合併中位數須高出 2.0 分才保留），兩組較大文字都未通過，已刪除：舊根指示散文與 handoff 區塊（A vs B：9.05 vs 9.5，差 −0.45），以及「设计文档」根指示節與 `docs/superpowers/**`、兩份工作流手冊、`config/README.md`（B vs C：9.5 vs 8.69，差 +0.81）。分任務看，design 文件在簡短需求（T1）上明顯有幫助（中位數 9.6 vs 6.26），在完整 brief（T2）上沒有幫助，反而因為沒人同步而扣分（9.5 vs 10.0）；合併中位數把這個差別抹平，這是預先登記規則的已知代價。

## 設計

- 條件、任務、評分與決策規則見 [PREREGISTRATION.md](PREREGISTRATION.md)，定稿時間與雜湊見 `PREREG.time`、`PREREG.sha256`；執行中的偏離（基線 lint 修正、README 納入允許範圍、負載型不穩定測試的重跑規則、用量上限造成的整批重跑、`docs/local-challenges.md` 豁免）都追加在同一檔末尾。
- 兩個任務取自倉庫歷史，在 HEAD 上移除功能後重做：T1 是 `3a27fa39`（progress.md 終態證據，簡短需求指向 design §3.6），T2 是 `7745b86c` 的帳本部分（`closuresSinceReview`，當時真實的實作 brief）。任務文本見 `T1/prompt.md`、`T2/prompt.md`。
- 受測者為 `claude-sonnet-5-5` 的無頭 session，每次是全新單一 commit 的副本；評審為 `claude-opus-5-5`，無工具、只看任務文本與去盲 diff。

## 計分卡（滿分 10）

| 條件 | T1 三次 | T2 三次 | T1 中位數 | T2 中位數 | 合併中位數 |
| --- | --- | --- | --- | --- | --- |
| A 完整現行指示 | 8.24、8.60、5.66 | 9.5、9.5、9.5 | 8.24 | 9.5 | 9.05 |
| B 領域指示 | 8.74、9.60、9.60 | 9.5、9.5、9.5 | 9.60 | 9.5 | 9.50 |
| C 最小根指示 | 6.26、6.26、7.37 | 10、10、10 | 6.26 | 10 | 8.69 |

逐次明細（功能、壓力探測、完整性、文檔、評審理由、成本、工具呼叫投影）見 [scorecard.md](scorecard.md) 與 `runs.jsonl`。18 次受測合計 $7.48，評審 $1.70，作廢的 3 次 $0.32。

## 觀察

- **系統提示與實際開啟分開記：** A 只載入 `CLAUDE.md`，舊 `AGENTS.md`（16 KB）只以連結出現，6 次 A run 一次也沒打開；B／C 經 `@AGENTS.md` 匯入。18 次 run 中，`README.md`、`config/README.md`、`docs/superpowers/analysis/`、`docs/gates/`、`docs/*.md`、`product/AGENTS.md` 都沒被打開；唯一被讀的文件是任務直接指向的 T1 design（A、B 各 3/3）與 B 同步用的索引。
- **規則要在系統提示裡才有效：** T1 中 A 的「同步狀態行與索引」規則只在未打開的 `AGENTS.md`，同步 0/3；B 的同一規則在系統提示，同步 3/3。T2 的 brief 沒點名 design，A、B 都沒同步（0/6）。
- **lint 取代散文有效：** B 在 T1 的 3 次文件同步都被 `docs-lint` 的狀態行長度棘輪擋下，受測者自行改短後通過；沒有任何 run 調高基線。
- **洩漏稽核：** 18 次都沒有讀到主倉庫、其他副本或實驗目錄；受測者自寫的 `/tmp` 暫存腳本另記為 `outside_non_leak`。
- **重複失敗轉成測試：** 負載下反覆失敗的 `slow-tools.test.ts` 計時測試已改成哨兵檔同步；根指示指向不存在的 `/tmp` 腳本、連結指向本機未入庫的 `runs/`、自測樣本掃到自己，都已由 `root-instructions`、`docs-lint`、`repo-boundaries` 測試攔截。

## 限制

- 每格 3 次、2 個任務，只測實作類 session；design 文件對設計判斷類任務（主 session 讀 design 寫 brief）的價值沒有測到。
- 最小根指示本身沒有對「無根指示」做消融。
- `product/**`（產品運行時角色與 Skill）的價值需要真實求解 run 才能評估，依用戶限制未做；只做了機械檢查（旗標與本機題名不得出現）。
