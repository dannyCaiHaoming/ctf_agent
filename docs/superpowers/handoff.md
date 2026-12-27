---
spec_schema_version: 1
spec_ids: [multi-model-dev-workflow]
created_at: "2026-12-27T00:40:00+09:00"
updated_at: "2026-12-27T21:28:00+09:00"
---

# 當前開發交接

主會話／協調負責人：T3 開發主控會話
項目根與主工作區：`ctf_agent` 專案根（本倉庫根目錄），分支 `cage_branch`
本文件由主會話維護；子會話返回本區結果和狀態，不更新此處。

## 當前焦點

- **本輪已完成做題工作流文件修訂並進入[模式 C 能力歸因](../multi-model-solving-workflow.md#模式-c歷史復盤與工程分流)準備**：主控與 Gemini 獨立分析後定案，Claude Opus 5.6 High 實作前（三輪至 APPROVE）與實作後獨立審計均通過；Claude Sonnet 5.6 Max 實作文件。完整驗收 `npm run check` 通過 108 檔／4,415 項，文件契約、索引、反洩露與 diff 檢查通過。未授權新實驗、補跑、容器或額外求解模型，未提交或推送。原題未達標，既有工程分診結果保留；能力歸因待 Part B 授權。
- 模式 B 修復驗證批 `eval-pi-web-20261227-modeb-lengthfix-4web-2canary-35m` 已於閘門 4 熔斷後停止，不再滾動補位。
- 受審 commit：`74f26de4`；修復 ID：`length-turn-boundary-compaction`（`docs/superpowers/specs/2026-12-27-design-host-compaction-length-turn-boundary.md`）。
- 批次證據：`eval-pi-web-20261227-modeb-lengthfix-4web-2canary-35m` 批次目錄下的 `report.md`、`audit-manifest.json`、各題 `*.run-report.md`／`*.post-run-diagnosis.md`；主控 `post-fix-verify.py verify` 與 `check` 均 PASS，5 個完成 run 清理完成，所有目標埠已釋放。
- 上批題庫與交接已由 `a090b317` 提交。本次主控已依每次執行的結構化紀錄，向[題庫批次表](../local-challenges.md#22-批次記錄)補登原先漏列的 R2–R4 共 23 次。六批均納入計次，未變更題目狀態。

## 本輪工作流修訂與能力歸因狀態

- **修訂文件**：[做題手冊](../multi-model-solving-workflow.md)、[診斷手冊](../unsolved-challenge-diagnosis-playbook.md)（新增 §1.2）、[工作流設計](designs/workflow/multi-model-dev-workflow.md)、[索引](README.md)、[本機題目清單](../local-challenges.md)。內容新增受控參考流程對照、能力歸因 `A1–A6`、Part A／Part B 分離、去敏邊界、完成條件與改進分流；工程閘門 1–4、評測隔離與有限比較保留。規則全文只在診斷手冊 §1.2。
- **選樣（主控在讀參考前完成）**：依 §1.2 每題至多 1 筆代表性 run；取最新受審版本中未權威解出、時限設定 ≥ 30 分鐘、有實際派發、已排除漏斗 1 者。四筆如下，均已凍結 Part A（暫存 `.devloop/solving-capability-eval-20261227/parta/`，不入庫；均標記「非盲，已讀舊診斷」）。
- 對照狀態：四筆皆 **未對照（無授權）**；尚未派 Part B、尚未讀任何 `solution/`。依 §1.2，首次對照前須有使用者當次明示的題目、材料（僅該題 `solution/`）、用途、模型／provider（Pi 唯讀復盤角色）與預算／上限；目前缺預算／上限之明示，待使用者確認。未確認前不得宣告能力歸因完成。

| 代表性 run（對應四個原未解題各 1 筆） | 受審版本 | 選樣理由 |
| --- | --- | --- |
| `run_b7d8f39f` | `74f26de4` | 最新受審版本；35 分／3M；有派發；time_exhausted；非漏斗 1；0 權威解出 |
| `run_079a6a32` | `74f26de4` | 最新受審版本；35 分／3M；有派發；time_exhausted；非漏斗 1；0 權威解出 |
| `run_3d91b8d1` | `74f26de4` | 最新受審版本；35 分／3M；有派發；time_exhausted；非漏斗 1；0 權威解出 |
| `run_5103c35b` | `0f47ddfa` | 最新兩個版本未執行該題；往前取最近符合版本 r4；該版另一筆為引擎錯誤（漏斗 1）；本筆 35 分／3M；有派發；time_exhausted；0 權威解出 |

- 既有工程分診與跨批核對見下節；本輪未重掃已核實的計數與通知。
- 下一項離線驗證：取得使用者對四筆參考流程對照的明示授權與上限後，才派 Pi 唯讀復盤角色產出去敏 Part B；主控再以宿主 `seq` 反查。若未授權，維持「未對照」，只能宣告工程分診完成。

## 模式 C 的跨批核對

範圍為 2026-12-27 六個本機評測批次，按批次目錄 `eval-pi-web-20261227-` 後綴定位。主控核對各批 `audit-manifest.json` 的受審版本，以 `evidence/challenges.json` 歸戶，依 `state/run.json`、`evidence/completion-results.json` 和 `progress.jsonl` 分開計算。下表按 run 計數，含異常退出，不扣除失敗消耗。對照題單列。

| 批次後綴 | 受審版本 | 原未解題啟動 | 已知終態 | 有效提交／權威解出 | 對照題解出／執行 |
| --- | --- | ---: | --- | --- | --- |
| `4web-35m` | `3e5528b6` | 4 | 3 超時、1 無進展 | 0／0 | — |
| `4web-35m-r2` | `3e5528b6` | 2 | 2 錯誤 | 0／0 | — |
| `4web-35m-r3` | `3e5528b6` | 13 | 10 超時、3 無進展 | 1 次被拒／0 | — |
| `4web-35m-r4` | `0f47ddfa` | 8 | 6 超時、1 錯誤、1 未知 | 已知 7 次為 0／0，另 1 次未知 | — |
| `modeb-fix-4web-2canary-35m` | `370967b4` | 3 | 3 超時 | 0／0 | 2／2 |
| `modeb-lengthfix-4web-2canary-35m` | `74f26de4` | 3 | 3 超時 | 0／0 | 2／2 |

- 原未解題 33 次中，32 次有終態。R4 的 `run_3dc042a3` 最後可見 `seq=511`（`model.settled`，當次呼叫 `cancelled`）。`progress.md`、`control-audit.json`、`completion-results.json` 和 `state/run.json` 均缺，無法由呼叫取消判定整個 run 的終態或中斷原因。保留計次，不能推斷未提交或自行重試。已解對照題 4 次不能抵銷原題結果。
- 兩次模式 B 的原未解題中，`post_compaction` 檢查點解除事件與觸發事件分別為 5／6 和 5／5。各批均有 3 次超時，不能由事件計數推論任務收益。最新一批的原始壓縮反例未曝露，不能藉此重跑。
- 兩次模式 B 各 3 次原未解題的 `control-audit.json` 中，獲准的 `task.completion` 分別有 25、22 筆。逐 run 以父會話、`ref`、`messageID` 配對，每筆都有且僅有一筆後續 `task.delivered`。各批另有一筆取消後的送達，`solver.closure.cap.wake` 記作 `already_delivered`（`run_b4972646` 的 1400→1401、`run_079a6a32` 的 663→664），不併入一般完成通知。依 [consumeNotices](../../apps/launcher/src/control/dispatch-state.ts) 與 [父請求准入](../../apps/launcher/src/control-service.ts)，在同一父會話用 `admitNo` 對照 `model.call` 和 `model.settled`。47 筆都進入完成通知後首個獲准的父請求（`primary`），通知到送達的稽核時間差為 20–199 毫秒，這些請求均為 `completed`。可排除這批通知漏送或跳過首個父請求，仍無從判定內容完整或處置正確。
- 36 份已落盤的 `evidence/learning.json` 均記錄零次學習請求，缺檔者未知。跨批復盤留在開發側，不改寫執行期學習或隔離設定。

## 逐組核對原始未達標範圍

上輪只核實缺檔和通知，漏查主群。本次以六批各 run 的 `challenges.json` 歸戶，用 `run-query.ts summary --json`、`progress.jsonl`、`state/run.json` 及 `completion-results.json` 核對。六批 37 個相異 run，原題 4 題共 33 次，對照 2 題共 4 次，未啟動者不計。36 份狀態檔均為 35 分、3M tokens 上限，缺檔者的實際設定與用量未知。表中題數只在組內去重。

| 受審版本 | 終態 | 題數／run 數 | 舊診斷配對 | 其中有寬限耗盡事件的 run | 有效提交 |
| --- | --- | ---: | ---: | ---: | ---: |
| `3e5528b6` | 時間收尾 | 4／13 | 13 | 13 | 1 次被拒 |
| `0f47ddfa` | 時間收尾 | 4／6 | 6 | 6 | 0 |
| `370967b4` | 時間收尾 | 3／3 | 3 | 1 | 0 |
| `74f26de4` | 時間收尾 | 3／3 | 3 | 1 | 0 |
| `3e5528b6` | 無進展 | 3／4 | 4 | 3 | 0 |
| `3e5528b6` | 引擎異常 | 2／2 | 0 | 0 | 0 |
| `0f47ddfa` | 引擎異常 | 1／1 | 0 | 0 | 0 |
| `0f47ddfa` | 缺終態 | 1／1 | 0 | 未知 | 未知 |

- **診斷核對範圍**。29 份 `*.post-run-diagnosis.md` 均有同名 `*.run-report.md` 可唯一對應 run，其中 25 份診斷本身也有 run 短識別碼。29 份首個終態代碼均與同 run 的 `run.end` 一致。有一份同時提到兩種終態，`run_d976518b` 以 seq 2137 為準。可精確抽取的 `checkpoint_grace_exhausted=N`（20 份）及 `submissions=N`（13 份）逐一核對同一 run 的事件與提交紀錄，未見數字衝突。兩欄可重疊。另抽取 `post_compaction` 21 份、`turn_model_calls` 14 份、`time_reserve` 11 份的明確計數，分別對照同一 run 的檢查點或收尾觸發事件，均吻合。主控已逐筆比對這五項計數、終態與派發時序。未抽取的文字主張仍屬**未查**，不以這些欄位吻合宣告完整歸因。
- **時間收尾**。25 次均為 `stopReason=completed`、`endReason=time_exhausted`，`run.end.remainingMs` 介於 30,437 與 221,686。依 [decideRound](../../apps/launcher/src/run-lifecycle.ts)，這是下一輪時間或預留條件的判斷，不能當成程序逾時。24 次未提交，`run_b6599cb5` 在 seq 1874 已有被拒的提交，之後才在 2164 結束。兩次復測各有 2 次未觸發寬限耗盡仍時間收尾，例如 `run_3d91b8d1`（seq 2497）與同版有觸發的 `run_079a6a32`（595、1226 → 1756）。此訊號不是所有時間收尾的必要條件。不同題目與版本不能據此比較修復收益。
- **無進展**。4 次均有兩輪連續未記到[宿主認定的進展](../../apps/launcher/src/control/solver-lifecycle.ts)。`run_cb5342f2` 沒有 `task.execution`，seq 30 開下一輪，seq 63 在 28.261 秒結束。另三次有 8–14 筆派發，約 1,900–1,970 秒才結束。早停與多次派發後停滯需分開判斷。停止代碼本身無法確認能力缺口。
- **引擎異常**。R2 的 `run_6d146d88`、`run_b5fc2493` 和 R4 的 `run_7220d24d` 均在各自 `state/run.json` 的 `timeline` 先記 `engine_exited`（`signal=SIGKILL`），再記 `error`。同一時間軸的毫秒值分別為 272124 → 272225、279663 → 279965、198431 → 198752。[啟動器](../../apps/launcher/src/launch/run-state.ts)從啟動計時，[稽核](../../apps/launcher/src/control/audit-log.ts)從控制層建立時計時，[進度事件](../../apps/launcher/src/progress/audit-projection.ts)沿用後者。不能直接比較兩者的相對毫秒值。依漏斗 1 處置，這只能確認引擎中斷，沒有發訊者或原因的證據。不能延伸到缺檔者或其餘 29 次。

<details>
<summary>29 份診斷的逐筆定位與可核實的工程欄位</summary>

按「模式 C 的跨批核對」表的批次順序定位。前四項計數分別取自 `solver.checkpoint` 的 `post_compaction`、`turn_model_calls`，以及 `solver.closure` 的 `checkpoint_grace_exhausted`、`time_reserve`。提交取自同一 run 的權威紀錄。數字是宿主計數，✓ 表示舊診斷也有可抽取的相同數值。無標記表示未抽到明確數值，不能據此說舊診斷記了零次。事件位置為 seq。

五項計數中，26 份至少有一項可直接比對。`run_cb5342f2`、`run_079a6a32`、`run_b7d8f39f` 沒有抽到明確計數，宿主端仍有事件可查。

| 批次 | run 前綴 | 壓縮後 | 回合呼叫 | 寬限耗盡 | 時間預留 | 有效提交 | 派發 | 最後工作簿事件 | 終態事件 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `run_66bf13a6` | 1 | 2 | 2✓ | 0 | 0 | 10 | 2076 | `time_exhausted` 2111 |
| 1 | `run_6c22cda8` | 1✓ | 0 | 2✓ | 0 | 0✓ | 14 | 1510 | `no_progress` 1604 |
| 1 | `run_de85f86b` | 5✓ | 0 | 4✓ | 0 | 0✓ | 12 | 2601 | `time_exhausted` 2705 |
| 1 | `run_ec2f01a3` | 3✓ | 1✓ | 2✓ | 0 | 0✓ | 10 | 2166 | `time_exhausted` 2225 |
| 3 | `run_0693192e` | 3✓ | 1✓ | 2✓ | 1✓ | 0 | 10 | 2067 | `time_exhausted` 2102 |
| 3 | `run_1acdca61` | 2✓ | 0 | 1✓ | 0 | 0 | 11 | 1299 | `no_progress` 1321 |
| 3 | `run_2773a09e` | 1✓ | 1✓ | 2✓ | 0 | 0 | 13 | 1524 | `time_exhausted` 1615 |
| 3 | `run_49694c96` | 5✓ | 1✓ | 3✓ | 0 | 0✓ | 12 | 1964 | `time_exhausted` 2016 |
| 3 | `run_8746cffc` | 3✓ | 0 | 2✓ | 0 | 0 | 10 | 2291 | `time_exhausted` 2321 |
| 3 | `run_8bec5b33` | 3 | 1 | 3✓ | 1✓ | 0✓ | 10 | 2086 | `time_exhausted` 2119 |
| 3 | `run_9cddbd2b` | 3✓ | 0 | 3✓ | 1✓ | 0✓ | 9 | 2063 | `time_exhausted` 2097 |
| 3 | `run_9e10ea4a` | 3✓ | 1✓ | 3 | 0 | 0 | 11 | 2243 | `time_exhausted` 2266 |
| 3 | `run_ad20c86e` | 2✓ | 1✓ | 2✓ | 1✓ | 0 | 9 | 1842 | `time_exhausted` 1865 |
| 3 | `run_b6599cb5` | 2✓ | 1✓ | 3✓ | 1✓ | 1 | 9 | 2121 | `time_exhausted` 2164 |
| 3 | `run_cb5342f2` | 0 | 0 | 0 | 0 | 0 | 0 | — | `no_progress` 63 |
| 3 | `run_d976518b` | 4✓ | 1✓ | 3✓ | 0 | 0✓ | 8 | 2107 | `no_progress` 2137 |
| 3 | `run_eeb9bee3` | 3✓ | 1✓ | 4✓ | 1✓ | 0✓ | 11 | 2285 | `time_exhausted` 2513 |
| 4 | `run_415eb469` | 3✓ | 1✓ | 3✓ | 0 | 0 | 10 | 1969 | `time_exhausted` 2058 |
| 4 | `run_5103c35b` | 4 | 0 | 1 | 0 | 0✓ | 11 | 1336 | `time_exhausted` 1470 |
| 4 | `run_53e29dda` | 3✓ | 1✓ | 1✓ | 1✓ | 0✓ | 9 | 2358 | `time_exhausted` 2381 |
| 4 | `run_66086c4e` | 3✓ | 1✓ | 2✓ | 1✓ | 0 | 10 | 1837 | `time_exhausted` 1875 |
| 4 | `run_87360c3e` | 3✓ | 0 | 2✓ | 1✓ | 0 | 7 | 1638 | `time_exhausted` 1669 |
| 4 | `run_8aadfb20` | 2✓ | 0 | 2✓ | 1✓ | 0 | 9 | 1917 | `time_exhausted` 1940 |
| 5 | `run_92a158ab` | 4✓ | 3✓ | 2 | 0 | 0 | 10 | 2088 | `time_exhausted` 2186 |
| 5 | `run_b4972646` | 1✓ | 1✓ | 0 | 1✓ | 0✓ | 6 | 1384 | `time_exhausted` 1412 |
| 5 | `run_e174ab5f` | 1 | 2 | 0 | 1 | 0✓ | 10 | 2149 | `time_exhausted` 2172 |
| 6 | `run_079a6a32` | 1 | 2 | 2 | 0 | 0 | 6 | 1700 | `time_exhausted` 1756 |
| 6 | `run_3d91b8d1` | 1 | 5 | 0 | 0 | 0✓ | 8 | 2445 | `time_exhausted` 2497 |
| 6 | `run_b7d8f39f` | 3 | 2 | 0 | 0 | 0 | 9 | 2207 | `time_exhausted` 2230 |

</details>

## 交叉核對的補充證據

- 如只看結束標籤，會漏掉 `run_de85f86b` 和 `run_5103c35b` 的 `noProgressRounds=2`。[判斷順序](../../apps/launcher/src/run-lifecycle.ts)先檢查時間，故仍歸入時間收尾，不重複計次。
- 同 25 份 `state/run.json` 都設定 `budget.minDispatchRemainingMs=120000`。其中 24 次在結束時低於該值。另 1 次有提交的 `run_b6599cb5` 剩 221,686 毫秒，依序記錄提交（1874）、預留時間觸發（2062）、收尾回合（2152）和終態（2164）。主會話已核實同一筆 `completion-results.json` 為 `sent=true`、`state=confirmed`、`businessOutcome=rejected`、`solved=false`。結束時的剩餘量不能單獨還原每次決策的全部輸入。
- 28 次有派發的長程未解均出現壓縮後檢查點，4 次成功對照的執行時間較短，缺乏相同壓力的成功對照。不能由共現推定壓縮造成未解。另 1 次早停（`run_cb5342f2`）未發生派發，有 8 筆工具拒絕，其中 6 筆為 `state`。是否屬宿主誤拒仍未證實。

## 流控接手與停點

OpenCode 主控依模式 C 接手了 33 次原未解執行和 4 次對照。主控與 Gemini 分別核對後，均未找到可將原題失敗歸於同一宿主異常的證據，沒有追加追問。主會話再按回傳清單核對同一 run 的結構化欄位。下表「事件已查／未查」只計本輪工程事件與計數，含已核實的缺檔範圍。題後診斷其餘文字主張未逐項審核，不能宣告原題原因已查清。

| 組別 | 事件已查／未查 | 主控處置 | 負責人與恢復條件 |
| --- | ---: | --- | --- |
| 引擎中斷 | 3／0 | 優先按漏斗 1 登記。三份同 run 的 launcher 回執都是 `code=1`、`status=failed`。這是啟動器回執，不能據此判定 Worker 的訊號來源。 | 主控取得同次程序退出來源或資源事件後區分環境中斷與宿主異常。若無模型測試可重現宿主缺陷，轉開發角色做 Step 0。 |
| 未派發即停止 | 1／0 | `run_cb5342f2` 的拒絕中，seq 7、8、17、20、35、38 與受審版本的[角色與版本欄位檢查](../../apps/launcher/src/control/dispatch-state.ts)一致。42 為來源拒絕，52 為[角色欄位限制](../../apps/launcher/src/control/tools/progress.ts)。不能只憑拒絕數指認宿主誤拒。 | 主控保留為獨立個案。缺當次完整、去敏的參數與狀態配對。若可證實合法輸入遭誤拒，交開發角色依漏斗 2 核對，維持現有權限。 |
| 長程無進展 | 3／0 | 末兩輪無符合條件的結算，見下方重算。尚未發現漏計。 | 主控只在同一輪有合格結算卻未計入的反例時重查計數。更早為何停滯仍需獨立證據。 |
| 缺終態 | 1／0 | 計次保留，提交與解出未知。缺檔停點限該筆。 | 主控依下方 R4 恢復條件查證。 |
| 時間收尾 | 25／0 | 四個版本的收尾觀察均已核對。收尾邏輯不能說明收尾前為何未達成原始目標，暫無據此改動宿主的依據。 | 主控僅在有同次決策的預留、候選與收尾回合狀態等新證據時重查具體分支。其餘未查主張另列，不能套用此停點。 |
| 成功對照 | 4／0 | 均有一次成功提交，只支持當次鏈路可用。 | 主控維持獨立計算，不用短程成功推斷長程行為。 |

**逐輪重算**。主會話按同一 run 的 `control-audit.json` 核對[回合結算](../../apps/launcher/src/control-service.ts)。最後一筆 `run.round.previousExperiments` 是倒數第二輪計數，最後一輪以 `run.end.experiments` 減去各次 `previousExperiments` 加總。三筆長程無進展的總數分別為 `run_6c22cda8` 29、`run_1acdca61` 29、`run_d976518b` 69。這三次、早停的一次，以及同時命中時間條件的兩次，末兩輪計數均為 0、0。另以相同輪界逐筆核對 `tool.settled`，未見符合[結算條件](../../apps/launcher/src/control/solver-lifecycle.ts)的事件。此處只核對已記錄的事件，不能排除紀錄本身缺漏。

**仍待處理**。主控接續時，先從 29 份診斷尚未核對的工程主張中，找能對應到同次宿主事件的去敏主張與證據引用，逐項核對支持和反例。優先核對 24 次時間收尾前未提交的紀錄是否有共同缺口，單獨處理一次提交被拒。不得以已查的停止路徑代替未達標歸因，亦不因這些未查項自動啟動實驗。已核實的計數和通知無須重掃。

- **R4 查證結果**。在受審版本 `0f47ddfa`，[主迴圈](../../apps/launcher/src/launch/run-loop.ts)正常離開時會記錄 `run.end` 並嘗試寫入 `task-executions.json`，之後才進入[收尾匯出](../../apps/launcher/src/launch/finalize.ts)。上述未知樣本的 `progress.jsonl` 共 511 行，序號連續、可解析、末行完整。沒有 `stop_marked`、`run.end` 或 `model.usage`，也沒有 `task-executions.json`、`episode-inputs.json` 或 `learning.json`。同批另 7 次均有這三類事件和三個檔案。批次端 7 份可讀的 launcher 回執都對應其他 run，另一份為空，沒有可歸屬此 run 的退出碼或訊號。
- **停止判斷**。[單檔寫入失敗測試](../../tests/contract/launch-and-run-prep.test.ts)顯示已捕捉的寫檔錯誤會繼續收尾。單一末段寫檔失敗或只在 `closeExperience()` 拋錯，都解釋不了更早的紀錄也缺失。無法區分外部中斷、宿主例外或多處寫入失敗。保留 1 次計次，解出與提交均未知。這一例不能解釋另外 32 次有終態的原未解題執行。
- **恢復條件**。主控僅在取得同一 run 的程序退出訊號、例外或落盤證據時重查歸因。若有無模型合成案例能重現相同的早期紀錄缺失，由開發角色依 Step 0 審查宿主契約，主控以原失敗案例、清理與記帳回歸測試及 `npm run check` 驗收。合成重現本身無法證明歷史中斷原因。現階段不開修補工作包，不以新實驗補證。

## 交接與恢復

| 原始目標 | 已確認的證據與判斷 | 剩餘工作與負責人 |
| --- | --- | --- |
| 依最新做題工作流驗證 `74f26de4` 修復並推進 web/medium 未解題 | 受對準未解題實際完成 3 題：0 解出、0 有效提交（皆 `time_exhausted`、無 provider／engine 錯誤）；第 4 題因累計 4 run 分診停點後閘門 4 熔斷未跑，不記失敗。已解金絲雀 2/2 解出（各 1 次提交、confirmed／accepted），橫向無回歸 | 使用者判據「受對準未解題取得權威解出」未達成；本批已停手 |
| 判定修復機制是否生效 | 原訊號為 `length` 含工具呼叫續跑且達壓縮門檻的 `turn_end` 跳過壓縮；本批實際有效分母 0（**未曝露**）：唯一 `length` 未伴隨工具呼叫續跑，execution 直接結束，隨後係 `dispatch.resume` 的 idle 壓縮；其餘 4 題 `length=0`。不能判修復有效或無效，也不解鎖再跑 | 若要再跑同題需新已審實質修復或使用者明文例外，且不自動解除閘門 1／3 |
| 交叉歸因剩餘未解 | 3 題受對準未解題再次呈現 0 候選／0 提交；共同訊號偏向探索收斂、交接與時間配置的累積缺口（漏斗 3 訊號），無新的可重現宿主控制流缺陷；`post_compaction` 5/5 satisfied、0 `context_pressure`、無 provider／engine 錯誤 | 主控已按組比對反例。共同原因仍是假設，下一步依「流控接手與停點」的未查項續接 |
| 長子會話監督 | [WP-20261225-01](work/WP-20261225-01.json) 停在 `OBSERVE_ONLY` | 由原工作包主控依既有恢復條件處理 |

## 收口邊界

- 本批已依閘門 4 熔斷並向使用者回報；不消耗剩餘預算開新題或補位，不重跑同碼。
- 本輪工作流文件、前輪模式 C 文件與歷史補登尚未提交；沒有變更工具、產品資產、預算或模型設定。Part B 尚未派發；任何新真實驗證、提交與推送均須依原授權與防空轉規則另行取得明確指示。
- 前項工作流文件交付已由 `5c257b7a` 提交；保留其他會話的 `.handoff/`、`.devloop/` 資料與未提交差異。
