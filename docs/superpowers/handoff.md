---
spec_schema_version: 1
spec_ids: [multi-model-dev-workflow, compaction-lifecycle, batched-experiments-and-submission-guards, probes-and-compaction-hardening]
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-30T12:30:00+09:00"
---

# 當前開發交接

## 冷啟動或壓縮後先讀

- **焦點**　先對照使用者指定的工作。開發流程看[多模型工作流設計](designs/workflow/multi-model-dev-workflow.md)，產品線另有 probes 並發與壓縮保真修改。兩者分開驗收。
- **基準與差量**　核對時為 `cage_branch` 的 `23614715`（`236147156e1aab15ca1ec326d8da499211261ecd`）；除另有在途變更外應為 clean。最新真實驗收 run 為 `eval-fileury-20261230-hardening-30m`（同版本）。
- **判別證據**　先前紀錄有多 probe 呼叫，卻未啟用並行（`parallel: true` 仍 0 次）。不能由採用 probes 推論並行有效，也不能用讀檔次數單獨判斷壓縮品質。
- **驗證範圍**　下方數字只適用於各自版本；離線測試無法證明真實模型效果。最新 hardening run 只證明工程機制曝露，未解且 n=1。
- **下一步與停點**　接產品線查 [probes 並發修復與壓縮加固](designs/launcher/probes-and-compaction-hardening.md)（含真實驗收結果）。真實執行須另取授權；未解題重跑受模式 B／閘門限制。

恢復入口見 [AGENTS.md](../../AGENTS.md) 與[開發手冊](../multi-model-arch-dev-workflow.md#文件維護)。本次核對的 Codex Skill 為 `~/.codex/skills/fucxxx-codex-spec/SKILL.md`，恢復與收口參考在同目錄的 `references/`。子會話只回報，由主控合併交接。

## 按需查證

先前的壓縮品質調整與批次實驗及提交保障（A＋D）均未執行獨立審計。本次流程文件審計不涵蓋這兩項產品工作。

後續改版 `96dc1deb` 將 solver `ctf_job_run` 改為 required `probes` 陣列與 host `parallel`；`eval-fileury-20261230-probes-30m` 未解（deadline、0 提交、0 驗證），118 次 job 呼叫中 115 次使用 probes、7 次多 probe、parallel 0 次，D 未曝露；`npm run check` 27 檔 501 項通過。

最新改版 `23614715` 完成 probes 清理／每 probe 預覽／准入後扣額度與壓縮保真／重試／中點提醒加固（前後獨立審計 APPROVE，`npm run check` 27 檔 524 項通過）；`eval-fileury-20261230-hardening-30m` 未解（deadline、0 提交／0 驗證），無 provider／engine 錯誤；96 次 `ctf_job_run` 中 94 個准入 job 等於 `job.probes`（2 次 schema 拒單未扣）、18 次多 probe 中 39 個 probe 有 38 個短預覽、`parallel: true` 仍 0 次、1 次 custom 壓縮摘要保留 106 個 `toolCallId` 與 33 個頭尾省略標記、重注 1,716 bytes 保留最新寫入路徑、中點提醒送達 1 次；`length` 重試／headroom／容量拒單／容器逾時或 reap 未曝露。n=1 不宣稱解題收益。

- [批次實驗與提交保障](designs/launcher/batched-experiments-and-submission-guards.md)記錄各版結果。早期通過案例未觸發批次實驗與提交保護，不能歸因。配速與觀察折疊的進度另核對產品設計。
- [壓縮生命週期](designs/launcher/compaction-lifecycle.md)記錄既有方案。重注裁切修正尚缺真實行為驗證。來源標識、摘要欄名、`previousSummary` 上限與觀察折疊仍須按版本核對。已回退的 `216fb6c5` 不預設恢復。
- 舊批次 `c1e2f11d` 已停。接手依[模式 C](../multi-model-solving-workflow.md#模式-c歷史復盤與工程分流)離線核對，保留計次與停點。舊版未決項見[歷史資料索引](../archive.md)。先前交接全文可用 `git show 96dc1deb:docs/superpowers/handoff.md` 查閱。
