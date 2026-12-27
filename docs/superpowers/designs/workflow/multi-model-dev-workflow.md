---
spec_schema_version: 1
id: multi-model-dev-workflow
title: 多模型開發工作流與文檔生命週期
domain: workflow
status: active
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-27T11:32:00+09:00"
code_refs:
  - scripts/devloop/brief.ts
  - scripts/devloop/policy.json
test_refs:
  - tests/contract/devloop-write-brief.test.ts
  - tests/contract/workflow-policy.test.ts
  - tests/contract/root-instructions.test.ts
  - tests/contract/docs-lint.test.ts
implementation: integrated
verification: passed
verified_at: "2026-12-27T11:32:00+09:00"
---

# 多模型開發工作流與文檔生命週期

本文件記錄開發流程目前有效的決策與理由。規則全文只在開發手冊定義，這裡不重寫。

## 目標

- 由不同模型分擔排查、設計、審計與實作，整合驗收責任仍由主控承擔。
- 開發狀態能跨會話恢復，過程產物有固定的保存位置與清理時點。
- 開發流程只在開發層生效，不寫入 `product/`。

## 範圍與規則分工

| 事項 | 定義處 |
| --- | --- |
| 角色分工、事實聲明、中斷與回退、審計分級與驗收 | [開發手冊](../../../multi-model-arch-dev-workflow.md)，其中[中斷與回退](../../../multi-model-arch-dev-workflow.md#3-中斷處置與實作回退)與[審計分級](../../../multi-model-arch-dev-workflow.md#審計門檻與分級)各只有一處定義 |
| 型號、命令、路徑分級 | [policy.json](../../../../scripts/devloop/policy.json) |
| 派單前檢查與派單文字 | [brief.ts](../../../../scripts/devloop/brief.ts) |
| 做題批次防空轉閘門、四漏斗分診與雙軌隔離 | [做題手冊](../../../multi-model-solving-workflow.md)（[§4 批次防空轉閘門](../../../multi-model-solving-workflow.md#批次防空轉閘門模式-ab-共用)、[§5 隔離規範](../../../multi-model-solving-workflow.md#5-隔離規範多題並發與邊跑題邊開發)） |

## 前置排查與 Step 0

- 方案設計角色（Gemini 4 Neon）可在獨立會話直接受理問題點，完成唯讀排查與問題卡，回答 Step 0 六題並直接拍板根源類別與結論；也可由主控協調拍板。
- 結論為「證據不足」或「外部缺口」時直接回報使用者。
- Step 2 獨立審計仍須核對 Step 0 結論。參與排查、拍板或起草的模型都算作者，不得審同一工作包。
- **作者人工核對：** Step 0 前不寫 `record call`，工具不會自動識別作者。走工作包時，Step 1 須以 `record call` 收錄 `design` 呼叫；未收錄時，主控申請替代審計前須人工核對作者名單，不得對參與過的同一 Gemini 模型申請 `auditLastResort`，並在首筆審計的 `authors` 填入該模型。

## 派單聲明契約

- `brief.ts` 的 `STATEMENT_PROVIDERS` 是 `claudeAgent` 與 `codex`：只有派給這兩者的派單在開頭附【強制工程邊界聲明】。九項事實檢查適用全部角色與 provider，拒絕條件與錯誤碼不變。
- **本決定取代 [V31 規格](../../specs/2026-12-25-design-v31-v29-steps-3-5-and-c-fallback.md)中「派單文字第 1 段固定輸出【強制工程邊界聲明】」的規定。** V31 的其餘段落、摘要與回退條件不變。
- 不附聲明的實作回退（`opencode`）仍保留操作邊界：標頭 `限制：` 改用中性限制句，值為 `yes` 的事實以 `邊界例外：` 列出實際內容；A 級事實保留「該授權只放行修改程式，不是真實執行授權」。
- **已知取捨：** 唯讀且不附聲明的呼叫（Gemini 的 `design` 與 `auditLastResort`）同時省略 `yes` 明細與 `no` 禁止句（含不讀憑證、不讀題目材料、不連線目標、不連外網）；這些呼叫沒有寫入權限，讀取與連線邊界由根指令 `AGENTS.md` 與主控在派單正文補充承接。

## fucxxx-codex-spec 接入

- 上游：<https://github.com/dannyCaiHaoming/fuxxx-codex-spec>，commit `b4dccc9`（Skill 版本 0.5.0）。
- 用途：分流設計、計畫、實作、復核、恢復與收尾；小修走輕量路徑。多模型分工、聲明與回退仍依開發手冊。
- 資料根 `docs/superpowers/` 的分工：
  - `specs/` 承接 `devloop` 工作包的受審定稿與歷史紀錄；
  - `designs/` 保存長期能力決策快照，新結論回寫既有段落、取代舊描述；
  - [`handoff.md`](../../handoff.md)（單線）與 `handoffs/`（並行）只覆寫最新現況；
  - `plans/` 保存活動計畫，收尾回寫後移除；
  - `.devloop/<task-slug>/` 不入庫，結論回寫並收尾後清理。
- 其他機器未安裝此 Skill 時，按缺口回報，沿用開發手冊規則。
- **覆蓋缺口：** `designs/` 與 `handoff.md` 目前不在 `devloop leak-scan` 的規格強制檢查與 `index --check` 的自動覆蓋範圍內，由主控收尾時人工抽核洩露。

## 做題批次防空轉閘門

- **決策動機：** 原本的滾動補位建立在「大題庫、單一會話掃描」的前提上。改用長時自動化循環搭配小題集並跨會話重啟後，前提已過期：同一批未解題在沒有實質修復時被反覆重跑，整輪零解出、零提交後仍未停手。
- **四項硬規則：** 未解題跨批、跨重啟至多計次 1 次；每滿 1 輪或每 4 個完成 run 停下分診；命中四漏斗修復門檻後，未落實質修復不得再開下一輪；整輪 0 解出且 0 提交即熔斷。
- **計次與解鎖：** 產生批次前以每個 run 的 `evidence/challenges.json` 為主要來源彙整跨批計次，派發時做離線預檢；每項已審實質修復對每題只放行 1 次模式 B 復測；只改數值參數預設不視為實質修復。
- **已知殘餘風險：** 目前僅靠流程文件與預檢清單約束，尚未在腳本層硬鎖拒發。若後續長時自動化會話仍越過文字預檢重複跑題，須把該紀錄作為新證據回到 Step 0，評估升級為腳本層強制。
- 完整條文只在做題手冊 [§4](../../../multi-model-solving-workflow.md#批次防空轉閘門模式-ab-共用)／[§5](../../../multi-model-solving-workflow.md#5-隔離規範多題並發與邊跑題邊開發) 定義，此處不重複維護。

## Non-Goals

- 不改替代審計的授權條件。
- 測試治理沿用既有決策 [D1–D5](../../specs/2026-12-26-design-test-governance.md)，不另建 `check:essential`。

## 驗證邊界

- **工作流簡化與 `fucxxx-codex-spec` 接入輪次（2026-12-27，commit `c8feeef3`）**：經獨立審計（Claude Opus 5.6 High）實作前確認審計 `APPROVE`、Claude Sonnet 5.6 Max 於隔離 worktree 實作並整合回主工作區；主控執行完整 `npm run check`（`typecheck && build && vitest run`）通過 108/108 檔、4,390/4,390 項測試，`devloop index --check` 與 `devloop leak-scan` 皆 exit 0，可選結構檢查 `spec.py check`（上游 `b4dccc9`）回報 0 錯誤 0 警告；實作後獨立審計（Claude Opus 5.6 High）結論 `APPROVE`。
- **做題批次防空轉閘門輪次（2026-12-27，基線 `370967b4`）**：經獨立審計（Claude Opus 5.6 High）實作前審計、確認審計至最終差異確認 `APPROVE`（並由主控核實 `finalize.ts:143` 必寫 `completion-results.json`），Claude Sonnet 5.6 Max 實作 3 份流程文件；實作後獨立審計（Claude Opus 5.6 High）結論 `APPROVE`，收口吸收 N1–N5 後主控重跑完整 `npm run check`（`typecheck && build && vitest run`）通過 108/108 檔、4,412/4,412 項測試，`devloop index --check`、`devloop leak-scan` 與 `spec.py check`（0 錯誤 0 警告）皆 exit 0。真實長時會話對文字閘門與預檢清單的遵循度尚未實測。
- [派單測試](../../../../tests/contract/devloop-write-brief.test.ts)核對各 provider 是否附聲明、回退的中性限制與例外行。這些只證明工程與工具鏈行為，真實模型收到精簡派單後的遵循收益尚未實測。
