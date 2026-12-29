---
spec_schema_version: 1
spec_ids: [multi-model-dev-workflow]
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-29T15:10:00+09:00"
---

# 當前開發交接

產品基準 `baf9af81`。單行程執行求解與獨立驗證，控制流和 trace 格式見[執行與紀錄](../development/run-lifecycle.md)。

## Skill 路由與探索審計

主控依前次四題分析補上兩項能力（未提交，工作樹變更含 10 個修改檔與 9 個新增檔）：

- **宿主 Skill 路由**：`apps/launcher/src/skill-routing.ts` 以通用技術指紋（詞界、同觀察必要 tag）從工具結果白名單匹配既有 reference；每回合最多 1 份、每題最多 3 份、單檔 ≤20,480 bytes，與 `skill` 工具共用 `loadedSkills`，經 `turn_end` entries 或壓縮合併訊息注入並記 `retrieval.inject`／`retrieval.defer`；verifier 不注入。
- **探索審計**：`apps/launcher/src/exploration.ts` 與 solver-only `ctf_exploration_plan`／`ctf_exploration_result`（每題 plan 上限 8、候選 3–5、active 含 refuted）；`ActionTracker` 以正規化參數＋完整結果摘要偵測重複操作，非阻擋提醒，跨壓縮改提示先寫 note；壓縮合併注入有效探索帳本（最新 12 筆/6 KiB，只記實際寫入的 id）。`turn_end` 先檢查 context 餘量，不足時 pending 留待壓縮或下一回合；finish 後不重注。
- **驗收**：前後審計由獨立 Opus 5.6 High 完成，最終 APPROVE（期間修正 X1、A1-A3、B1-B2、路由詞界/JS 識別字誤觸發、inject items 與 budget 回歸測試）。`npm run check` 25 檔 386 項通過；`npm run debug:skill-routing` 33 例 PASS；`git diff --check` 乾淨。四類核心案例（Java 過濾反序列化、JNDI/JDBC/Hessian、RSC/Flight、HTTP parser＋寫檔）全數命中預期 reference，保留案例（PHP/模板/SQL/JWT/XXE/逆向/密碼學/鑑識）不誤中。
- **未驗證／後續**：只做離線 fixture 與假模型驗證，未呼叫真實模型或連線題目；真實模型是否採用注入內容與解題率需另取授權。

## 上下文壓縮方案 A

使用者選定先做方案 A，已實作並通過實作後審計（Opus 5.6 High APPROVE）：

- 新增 `apps/launcher/src/compaction.ts`：`computeCompactionSettings`（15% reserve、上限 32k、小視窗保底，16k 等價 4000/4000）、宿主快照（task、notes、exploration、writtenFiles、publications、loadedSkills）、CTF 固定欄名摘要 prompt（task/host-state/previous-summary 全額保留，僅對話頭尾截斷；custom_message 2000 字裁切）、回應白名單驗證。
- `agent.ts`：solver 在 `session_before_compact` 以 `ctx.modelRegistry.complete`（同模型、thinking off、走 model-stream）產生摘要；verifier 走 Pi 預設；fallback/cancel 狀態、連續 2 次自訂失敗後轉 default、`compaction.end` 記 `source`/`fallbackReason`/`cancelReason`；壓縮期間 onResponse 不記 toolCall origin。
- `solve.ts`：每次壓縮直接重注任務區塊（授權目標、提交限制、題面原文，題面標明資料非授權來源；statement 先讀一次、8 KiB 上限）與既有 notes/exploration/pending/loaded skills；分段落容錯。
- 測試：`tests/tools/compaction.test.ts`（31）、`tests/agent/compaction.test.ts`（22），`npm run check` 27 檔 439 項全過；`debug:skill-routing` 33/33；`git diff --check` 乾淨。分析見 [context 壓縮策略分析](../analysis/2026-12-29-context-compaction-strategies-and-options.md)。
- 非阻塞殘留（已記錄於 run-lifecycle/分析文件，暫延後）：N1 極小視窗＋長題面在最終回覆後反覆壓縮；N2 32k 以下摘要請求可能超窗後 fallback；N3 對話空間極小時仍可能送自訂摘要；N5 超長快照裁切可能先丟證據代號；方案 B（context hook 觀察折疊）與方案 C 尚未實作。

## 開發流程清理

主控統籌設計與驗收，Claude Sonnet 5.6 分別處理手冊、程式清理與歸檔。主控核對歸檔 10,329 檔與退休工具及專用測試 36 檔，保留批次基線三檔。改前及改後產品測試均為 19 檔 327 項通過，改後 `npm run check`、未使用宣告與手動腳本型別檢查通過。現行入口與手冊共 16 份文件，127 個相對連結及錨點核對通過。Bash 與 zsh 均已驗證歸檔取回與合成 trace 欄位篩選。Claude Opus 5.6 High 實作後審計發現三個設定檔漏列敏感 B，補齊後差異複核通過（B1 已關閉）。本次僅做離線驗收。

- [工作流設計](designs/workflow/multi-model-dev-workflow.md)記錄分工和決策。[歸檔索引](../archive.md)保存舊規格、批次與證據的原始版本。
- 舊架構最後記錄的 `c1e2f11d` 批次已因四題均無提交、無解出而停批。接手時依[做題手冊](../multi-model-solving-workflow.md)的模式 C 先做離線核對，保留原計次與停點。舊版結果和未決項見歸檔提交的同路徑交接。本次不啟動真實執行。
- 開發 Skill 入口為 `~/.codex/skills/fucxxx-codex-spec/SKILL.md`，各階段能力位於同一技能根。資料根為 `docs/superpowers/`。
