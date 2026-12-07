# CLAUDE.md

本檔只放 Claude Code 專屬的協作約定。工作模式、授權、預算、design／plan 規則與驗收見 [`AGENTS.md`](AGENTS.md)，按任務需要閱讀，這裡不複述。

## 文檔入口

- **倉庫開發規矩**：[`AGENTS.md`](AGENTS.md)。
- **架構與產品依據**：[核心設計 v1](docs/superpowers/specs/2026-10-22-ctf-agent-design-v1.md)。
- **現狀與教訓**：[現狀、教訓與遷移記錄](docs/superpowers/specs/2026-10-22-ctf-agent-current-state-and-migration.md)。

按任務讀相關章節，不預載整套 design 或歷史 run。`product/AGENTS.md`、角色與 Skill 是產品資產，不是給開發助手的角色指令。

## 工程會話的約定

Claude Code 會話開發 harness（host、控制層、OpenCode 接入、測試與文檔），解題由運行時的 Solver 完成。

- **說清操作對象。** 用工程對象本身的名字描述工作，例如「核對 launcher 的結果狀態」「修改 `packages/...` 的 trace 寫出」。
- **證據只給定位。** run 證據只引用路徑、結構化摘要和所需字段；需要原文時用 `jq`／`grep`／`sed -n` 取具體行，不整份讀入。
- **效率分析先取投影。** 延遲、token、tool call 次數與重複、交接輪數從 `progress.jsonl`、`control-audit.json`、`metadata.json` 計算；不為此整段讀入 transcript。
- **用詞按工程對象。** 寫 launcher、trace、tool call、預算、metadata 這類名字，不寫交戰語彙或行動代號；描述失準就改準確，不改事實。

### 回覆被中止時

- 保留已落盤結果，核對在途操作與副作用。
- 看中止前讀進了什麼：若是原始 run 輸出或題目材料，改用結構化摘要或具體字段繼續；屬於題目層面的部分拆到實驗模式的 session。
- 重試保持請求的對象、範圍與表述不變；確需改變時先向用戶說明。純工程任務仍反覆被中止時，向用戶說明位置與已完成部分，由用戶決定如何拆分。

## Plan 的 §0

- 簡單修改直接完成；需要 plan 時，§0 寫當前可交付目標、範圍、設計依據、完成條件與授權來源。
- 已授權範圍內連續完成必要修改與驗證；只在目標、設計或成本邊界改變、遇到阻塞或用戶指定暫停點時交回。
- 某步結果讓後續步驟失去意義時，停止無效步驟，改走 design 中的備案；沒有備案就說明待決差異。
- 結論回寫對應 design 章節，不另造交接文件。

## 模型分工與交接

- **思考與實現分模型。** 需求判斷、design、plan、交接 brief、驗收與證據判斷是思考；按已定 plan 修改代碼與測試是實現。

  | 用哪邊 | 思考 | 實現 |
  | --- | --- | --- |
  | Claude（預設） | Opus，在主 session | Sonnet |
  | codex（用戶明說用 codex 時） | `gpt-6.2-astra` | `gpt-6.2-sol` |

  - 開 Claude 實現 session 時，`start_session` 顯式傳 `model: "claude-sonnet-5-5"`；不傳會繼承主 session 的 Opus。用 Agent 子代理實現時同樣傳 `model: "sonnet"`。
  - 用 codex 時同樣顯式指定型號：思考 `codex exec -m gpt-6.2-astra -c model_reasoning_effort=high -s read-only`，實現 `codex exec -m gpt-6.2-sol -c model_reasoning_effort=high -s workspace-write`；brief 由 stdin 傳入，輸出用 `-o` 寫到 `/tmp/ctf-goal`。調用前先用「只回覆 OK」探測型號。sol 沙箱不能開 socket，要本地 server 的測試在沙箱外跑。
  - 實現方自己寫代碼與跑測試，不再轉派另一邊；用戶沒明說用 codex 時一律走 Claude。
  - 實現中遇到 design 矛盾、運行時除錯或證據判斷，停下回報主 session，不在實現側改設計。
  - 實現完成後由主 session 驗收：核對 diff 與測試結果，再回寫 design、刪除 plan。
- 失敗先判斷是規格、環境、接口還是能力原因；升級模型不代替診斷。
- 獨立並行或會與已有修改衝突的任務才開新 worktree。新 worktree 不含未提交修改，交接時明確傳遞所需差異；不為交接擅自 commit、stash 或 reset。
- 交接 brief 帶：目標與操作對象、設計依據與完成條件、工作區基線與修改歸屬、授權來源（涉及模型運行時帶目標、模型／provider、批次與剩餘預算）、證據定位、已知失敗與待驗證項。未經明確授權不 commit／push；跑完就停。

<!-- handoff:learnings:begin -->
## Session Learnings (auto-updated by handoff)

### Implicit Rules
- Reply to user in Traditional Chinese
- Commit/push only on explicit request; trailer Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
- Leave untracked docs/gates/workbook-smoke-20261116/check.err alone
- Challenge-level analysis goes to experiment-mode session via prompts the user pastes; engineering session uses only structured fields (seq, op, counts); prompts stored in /tmp/ctf-goal/experiment-*.md
- Run evidence at /Users/caihaoming/Documents/pentest-agent-run-data; progress.jsonl seq equals control-audit.json seq
- Codex astra: codex exec -m gpt-6.2-astra -c model_reasoning_effort=high -s read-only -o <file> - < brief; scratch in /tmp/ctf-goal (not persistent; write conclusions back to design)
- Tests: npm test (full), npm run test:deterministic, npx tsc --noEmit; doc anchors via python3 -I /tmp/ctf-goal/anchorcheck.py
- Tool image tag ctf-tool-image:dev, current id sha256:7605ef939bd3...; real-run prompts must check this id

### Key Decisions
- Decision: add the 'discriminating experiment first' rule to recon, domain-solver and a new Skill at the user's decision (commit ca3b9298) — Reason: user chose it over the review's marginal-value objection; B §8.2 records the reversal and the boundary exception
- Decision: candidate optional workbook hypothesis field `test` (<=200 chars, 'if true see X; if false see Y') in team decision §6.4 — Reason: all 15 segments could have written it; externalized state has OSS ablation support
- Decision: Coordinator view shows only has_test boolean — Reason: Coordinator view peak ~270 chars below 8K cap
- Decision: 'http since last hypothesis change' metric is offline report/acceptance only — Reason: >20 threshold hits only 5 of 15 segments
- Decision: target-unreachable counts only ECONNREFUSED on target origin, TCP recheck at threshold, Coordinator may stop_and_report — Reason: G §4.7; jobs run --network none so only http.request sees target
- Decision: thinking on Opus main session, implementation on Sonnet (start_session model claude-sonnet-5-5, Agent model sonnet); codex astra think / sol implement only when user says codex — Reason: user correction after sub-session ran on Opus
- Decision: tool image line closed — Reason: stop review found 0 of 8 stops caused by missing image tools
- Decision: G §5.4 main direction per-run host runner holding Docker behind narrow interface; not implemented — Reason: product control container does not exist yet
- Decision: batch HTTP product entry not built — Reason: expands autonomous probing beyond project boundary
- Decision: HTTP limits per-origin token bucket 20/s burst 50 + per-run 5000 hops, immediate refusal — Reason: safety value without capability expansion
- Decision: no coordinator redispatch dedupe — Reason: repeatedRoute is route-level not question-level
- Decision: removeAll counts container removed only if rm succeeds or Docker reports missing — Reason: cleanup errors must stay visible

<!-- handoff:learnings:end -->
