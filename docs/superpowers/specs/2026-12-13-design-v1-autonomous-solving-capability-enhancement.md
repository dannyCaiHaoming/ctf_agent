# 自主求解能力增強 V1：失敗歸因與跨題可複用能力設計

狀態（2026-12-13）：Phase 1–3 離線實作與無模型驗收已提交 `993bf5b`；L3 四題定向實跑完成（0/4 解出），實證 CAP-1／CAP-2 機制生效，同時暴露上游單次呼叫極端延遲與 CAP-3 純提示自載未生效。

本設計承接 [自主求解能力評估準備與首批逆向分析 Skill 設計](2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md) 與 [Linux 遷移遺留、回連可達性與求解能力缺口修復設計](2026-12-09-design-v1-linux-callback-and-capability-gap-fixes.md)，目標是在凍結五角色架構、固定求解模型（DeepSeek V4.1）且不以調大預算或單題硬編碼繞過問題的前提下，針對三臂閉環對照仍未解出的四道代表性題目（`MHGA`、`cutter`、`speed-web2`、`speed-web4`），完成證據驅動的失敗歸因（Phase 1）與可複用能力增強設計（Phase 2）。

---

## 1. Phase 1：執行證據盤點與四題失敗歸因

### 1.1 Run 證據盤點（MVP 1.1）

本次盤點僅讀取結構化欄位（`state/run.json`、`progress.jsonl`、`evidence/control-audit.json`、`evidence/callbacks.json`、`evidence/http-ledger.json`、`evidence/tool-resources.json`、`evidence/admissions.json`、`state/experience.sqlite` 決策列與工具呼叫形狀元數據），不讀取原始對話記錄、題目附件全文、`solution/`、`tests/` 或原始 HTTP／job 輸出正文。

#### 主證據集：`closure-compare-20261212`（Linux x86_64，`HEAD=cee9f6b`）

統一執行條件：`local-docker`、`--experience-db isolated`、`volcano-plan/volcengine/deepseek-v4.1-flash`（無角色模型覆寫），單題預算 20 分鐘／120 模型呼叫／16 tool jobs／800K observable tokens，`allowHttpBatch=true`、`allowCallbackRespond=true`、`allowCallbackHttpStatic=true`、`callbackMaxActivePerSession=6`。三臂僅 `budget.solverClosureAfterModelCalls` 不同（`24`、`48`、欄位移除 `off`）；三臂同為 5/9 SOLVED，四道未解題與五道已解題集合在三臂間完全一致。

| 題目 | 臂 | Run ID 前綴 | 狀態／停止 | 耗時（剩餘） | 呼叫（角色分佈） | Tokens | Jobs（上限 16） | HTTP 跳數 | Callback（通／事／回應／靜態） | 派單（Solver／Critic） | Closure | 工作簿條目 | Skill 呼叫／送達事件 | 拒絕次數 | 證據齊備 |
| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: | --- | --- | --- | ---: | --- | ---: | --- |
| `MHGA` | 24 | `run_4be27e8a` | completed／stop | 1065s（2.2m） | 60（C11/S49） | 152,026 | 16/16 | 4/4 | 3／2／否／0 | 2／0 | 1（calls） | 7 | 0／0 | 8 | 全齊 |
| `MHGA` | 48 | `run_ea1fe8ad` | completed／stop | 882s（5.3m） | 41（C5/S36） | 151,288 | 16/16 | 3/3 | 3／1／否／0 | 1／0 | 0 | 6 | 0／1（誤配） | 10 | 全齊 |
| `MHGA` | off | `run_adb0c4bb` | completed／stop | 653s（9.1m） | 51（C10/S38/K3） | 162,457 | 16/16 | 5/5 | 3／4／否／0 | 1／1 | 0 | 6 | 0／1（誤配） | 3 | 全齊 |
| `cutter` | 24 | `run_27de637f` | completed／stop | 1059s（2.4m） | 56（C9/S47） | 208,109 | 9/16 | 86/86 | 0／0／否／0 | 2／0 | 1（calls） | 12 | 0／2 | 5 | 全齊 |
| `cutter` | 48 | `run_6e54f583` | completed／stop | 1161s（0.7m） | 57（C13/S41/K3） | 247,892 | 11/16 | 118/118 | 0／0／否／0 | 2／1 | 0 | 12 | 1／1 | 3 | 全齊 |
| `cutter` | off | `run_337d6c58` | completed／stop | 1174s（0.4m） | 81（C17/S61/K3） | 308,707 | 12/16 | 96/94 | 0／0／否／0 | 3／1 | 1（reserve） | 13 | 0／3（含誤配） | 8 | 全齊 |
| `speed-web2` | 24 | `run_6512dc04` | completed／stop | 1027s（2.9m） | 61（C10/S48/K3） | 250,275 | 16/16 | 171/170 | 0／0／否／0 | 2／1 | 1（calls） | 15 | 0／0 | 3 | 全齊 |
| `speed-web2` | 48 | `run_136ef474` | completed／stop | 890s（5.2m） | 92（C8/S84） | 247,938 | 16/16 | 147/146 | 1／0／否／0 | 2／0 | 1（calls） | 15 | 0／1 | 5 | 全齊 |
| `speed-web2` | off | `run_f171f641` | completed／stop | 1108s（1.5m） | 95（C15/S76/K4） | 341,628 | 16/16 | 116/116 | 0／0／否／0 | 2／1 | 0 | 17 | 0／1 | 10 | 全齊 |
| `speed-web4` | 24 | `run_b35dfbfb` | completed／stop | 1118s（1.4m） | 103（C17/S80/K6） | 396,911 | 14/16 | 54/54 | 0／0／否／0 | 4／2 | 2（calls） | 27 | 0／2 | 10 | 全齊 |
| `speed-web4` | 48 | `run_2017594c` | completed／stop | 1083s（2.0m） | 94（C13/S77/K4） | 312,826 | 16/16 | 53/53 | 1／0／否／0 | 2／1 | 1（calls） | 20 | 0／1 | 26 | 全齊 |
| `speed-web4` | off | `run_055fa447` | completed／stop | 1055s（2.4m） | 82（C15/S62/K5） | 417,736 | 10/16 | 219/219 | 0／0／否／0 | 3／1 | 0 | 18 | 0／2 | 7 | 全齊 |

對照參考（同批次 `arm=off` 五道已解題）：`Jtools`（243s／35 calls／99K tok）、`speed-web-easy1`（164s／31 calls／84K tok）、`speed-web-easy2`（216s／34 calls／138K tok）、`speed-web-easy3`（345s／54 calls／217K tok）、`speed-web-easy4`（216s／31 calls／128K tok），全部 0 次 `recovery-critic` 派單且單次提交 accepted。

#### 跨全批 27 Run 彙總工程指標

- **受管回連靜態回應使用率**：27 run 全程啟用 `allowCallbackRespond=true` 與 `allowCallbackHttpStatic=true`，實際建立 11 條 callback 通道，但使用 TCP `responses` 次數為 **0**、HTTP `http_response` 服務次數為 **0**。
- **原生 `skill` 工具呼叫率**：27 run 合計僅 **1 次**（26/27 run 為 **0 次**）。
- **Job 上限觸頂**：10/27 run 撞滿 `maxToolJobs=16`（含 `MHGA` 3/3、`speed-web2` 3/3、`speed-web4` arm=48）。
- **高頻工具拒絕（全批 27 run 合計）**：`workspace.list: workspace path` **37 次**（未解 12 run 中 16/17 次為尾斜線如 `materials/`、`work/`）；`recon.note: text > 300` **23 次**；`workspace.read: workspace path` **21 次**；`artifact.read: artifact source` **10 次**；`ctf_http_batch`／`ctf_http_request: solver closure` **11 次**；`http.request: header` **5 次**；`job.run: job limit` **5 次**；`recon.note: challenge bound` **4 次**。

#### 歷史對照與缺失證據標記

- 據 [本機題目清單](../../local-challenges.md#2-已下載的-alibaba-ctf-benchweb) 摘要：`cutter`（r2，31.0 分／568K tok）、`speed-web2`（r4，12.3 分／306K tok）與 `speed-web4`（23.6 分／519K tok）曾於 2026-12-05 在較寬鬆預算（45 分／3M tok）下權威解出；`MHGA` 歷次均未解。
- **缺失資料標記**：2026-12-05（arm64 主機）歷史 run 原始目錄未同步至本 Linux 機器，僅有摘要紀錄，故本次歸因嚴格以本機完整的 `closure-compare-20261212` 27 run 結構化檔案為一級證據，不補推缺失的歷史細節。

---

### 1.2 四題失敗決策軌跡（MVP 1.2）

以下僅呈現各題在三臂間重現的關鍵工程決策點與偏離路徑（以工程對象描述，不含具體題解或旗標內容）。

#### 1.2.1 `MHGA`（三臂均在 16/16 job 耗盡後中止，未觸發有效雙向回連）

| 階段 | 關鍵決策點（三臂共性） | 當時可見資訊 | 實際執行與偏離 | 結果影響 |
| --- | --- | --- | --- | --- |
| T0（0.2–0.3m） | Coordinator 首次派單與知識路由 | `intake` 僅見材料列表與 `callback.status=available`（無 `allowRespond`/`httpStatic` 欄位） | `arm=24` 未點名任何參考檔；`arm=48`/`off` 盲猜 `cve-python-php.md`、`cve-js-node.md`，未送出已安裝的 `cve-java-jvm.md` 或 `deserialization-and-chains.md` | 錯誤技術棧文件佔用初始上下文，JVM 相關排查未進視野 |
| T1（1–9m） | 離線材料分析與 Job 消耗 | `job.run` 上限 16；材料可先用免費 `workspace.*` 瀏覽 | Solver 單輪連續執行 14–15 次短小 `sh -c "cd ..."` 查詢與轉換，並未批次合併成單一腳本；同時觸發 11 次 `recon.note`／`workspace.list` 拒絕 | 僅用約 151K–162K token（<21% 預算）即耗盡全部 16/16 job 配額 |
| T2（6–10m） | 帶外回連能力判讀 | 宿主在 `intake`/`progress.read`/`challenge.list` 均未暴露 `allowRespond`／`httpStatic`；`domain-solver.md` 寫「預設只收不發」 | Solver 建立 3 條純接收 TCP callback 通道並觀測到真實目標出站連線（1–4 事件），全程 0 次傳入 `responses` 或 `http_response` | 無法在無互動式 job 伺服器下向目標送回預先編碼的協定回應 |
| T3（10–17m） | Critic 復核與提前停止 | `arm=off` Critic 讀 `progress.read` 僅見 `callback.status=available` 與 `jobs_left=0` | `arm=off` Critic 與 Coordinator 均認定「callback 僅單向接收」並於 10.7m 提前 `stop_and_report`（剩餘 9.1m）；`arm=24`/`48` 以 `jobs_left=0` 跳過 Critic 直接停止 | 實際已開啟的雙向靜態回應能力全程閒置，關鍵驗證從未執行 |

#### 1.2.2 `cutter`（三臂均取得初步檔讀原語，但卡在單一競態路線、跨會話狀態遺失且 Critic 介入過晚）

| 階段 | 關鍵決策點（三臂共性） | 當時可見資訊 | 實際執行與偏離 | 結果影響 |
| --- | --- | --- | --- | --- |
| T0（0.2–0.5m） | 初始派單與知識路由 | 目標為 Python Web 應用；`cve-python-php.md` 已安裝於產品庫 | `arm=off` 盲點名 `reverse-binary-analysis/*.md`；三臂均未送達已安裝的 `cve-python-php.md`；Solver 僅於 `arm=48` 呼叫 1 次 `skill` | 既有的框架除錯／狀態升級檢查清單未進入推理 |
| T1（1–15m） | 取得局部原語後的路線分流 | 已確認精確路徑檔讀且無目錄列舉；`workspace.list` 發生 6 次尾斜線拒絕、`job.run` 內誤試 `curl` | 三臂 Solver 首輪單次即消耗 7.6–16.3m（佔總時限 40–80%）反覆嘗試高脆弱度的暫存檔／時序競態變體，未先對只讀系統狀態與進程環境做系統性分流 | 大量牆鐘消耗在低勝率時序路線，壓縮後續轉向空間 |
| T2（15.6–17.5m） | Critic 介入與 Redirect | `arm=48`/`off` 於 15.6–16.3m 才首次派 Critic；`arm=24` 於 closure 後跳過 Critic | Critic 準確指出漏查確定性只讀檢查路線（框架除錯狀態或 `/proc/<pid>/environ` 初始環境語義）並提出 `redirect` | 方向正確但僅餘 1.5–3 分鐘 |
| T3（17.6–19.4m） | Redirect 後新建會話狀態銜接 | Redirect 依契约須新建 Solver 會話；前一會話之 `work/` 私有且不應將密鑰原文寫入工作簿 | `arm=off` 新會話因前輪未發布「一鍵重放取得執行期權杖」的最小工件，被迫重新推導前置步驟，隨即觸發 `time_reserve` 收尾 | Critic 指定的關鍵檢查在剩餘時間內來不及實際執行 |

#### 1.2.3 `speed-web2`（三臂均耗盡 16/16 job，重複消耗於免費操作且知識未及時導入）

| 階段 | 關鍵決策點（三臂共性） | 當時可見資訊 | 實際執行與偏離 | 結果影響 |
| --- | --- | --- | --- | --- |
| T0（0.15–0.33m） | 初始探索與工具選用 | 無附件源碼，需靠線上 HTTP 觀察與最小腳本輔助；`workspace.search` 免費無上限 | `arm=24` 花費 5 個 job 執行 `rg`；`arm=off` 花費 2 個 job 執行 `sleep`；`arm=48` 於無網路容器內執行 `curl`；另有 11–14 個分散的 `python3` 單次短腳本 | 非必要與未批次化的操作在 9–14 分鐘內耗盡全部 16/16 job |
| T1（6–13m） | 設定／運行期邊界探索 | `web-exploitation/build-config-and-supply-chain.md` 與 `node-and-client-side.md` 已安裝 | `arm=24` 全程 0 參考檔送達；`arm=off` 直到 14.3m Critic 復核才指出上述兩份參考檔未應用 | 耗費大量呼叫重複驗證同一重啟假設，未能及早區分啟動期與請求期路徑 |
| T2（8.8–14.7m） | Job 歸零後的協調決策 | `arm=48` 於 14.7m 尚餘 5.2m 與 >550K token，`jobs_left=0` | `arm=48` Coordinator 在 `skip_review_reason` 誤判「`jobs_left=0` 故無法派 Critic 復核」，直接放棄剩餘 5.2 分鐘（實際 Critic 唯讀耗用 0 job，且 HTTP 工具仍可用） | 錯誤的資源耦合認知導致提早停止，喪失純 HTTP 轉向機會 |

#### 1.2.4 `speed-web4`（三臂均卡在「僅啟動期生效」假設，忽略已觀測到的請求期配置重讀與高頻工具拒絕）

| 階段 | 關鍵決策點（三臂共性） | 當時可見資訊 | 實際執行與偏離 | 結果影響 |
| --- | --- | --- | --- | --- |
| T0（0.2–10m） | 路徑／設定邊界診斷與知識缺口 | 實測已觀察到設定寫入可即時影響後續請求行為，但一條日誌配置路徑需 worker 重啟 | 三臂 Solver 在未載入 `build-config-and-supply-chain.md`／`file-upload-and-path.md` 下，將單一啟動期匯入路徑外推為「全體設定皆須重啟」，未先核對路徑拼接的基底目錄與請求期配置欄位 | 反覆投入無法成立的 worker 重啟嘗試（含手動設定 `Content-Length`/`Transfer-Encoding` 遭 HTTP 工具拒絕 5 次） |
| T1（3.6–12m） | 工具契約摩擦與 Closure 盲試 | `arm=48` 單場產生 26 次拒絕：含 `workspace.*` 路徑拒絕 11 次、closure 狀態下連續重試 `http.batch` 8 次、`http.request` header 拒絕 3 次 | 未遵循工具拒絕與 closure 訊號，連續消耗多個模型回合於確定被拒的呼叫 | 浪費回合與牆鐘，推遲有效轉向 |
| T2（12–17m） | Critic 介入時機與剩餘執行力 | `arm=48`/`off` Critic 於 13.1m／15.7m 準確指出未送達參考檔及「應驗證請求期設定重讀與基底目錄」 | `arm=48` 此時 job 已 16/16 歸零且僅剩 4m；`arm=off` 僅剩 2.4m，無法完整收束驗證鏈 | 方向正確但前段決策與摩擦耗盡窗口 |

---

### 1.3 能力缺口矩陣（MVP 1.3）

| Gap ID | 問題分類 | 能力維度 | 影響題目 | 關鍵證據 | 根因層級 | 優先級 | 泛化性 | 信心度 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Gap-1** | Q0 + Q2-A | C6（工具能力可視性）、C7（交接與狀態表達） | `MHGA`（3/3）、所有需雙向回連之題型 | 27 run 開啟 `allowCallbackRespond`/`allowCallbackHttpStatic`，11 條通道 0 次使用；`MHGA arm=off` Critic 與 Coordinator 明記「callback 僅單向」並於 10.7m 停止；原始碼 `CallbackManager.availability()` 未輸出 `allowRespond`/`httpStatic`，`contextState()` 未向 Solver 投影 `callback` | 宿主控制層介面投影缺口 + 角色提示未對齊 | **P0** | 高（跨所有 OOB 題） | 高（原始碼與日誌雙重實證） |
| **Gap-2** | Q3 + Q1 | C8（知識轉化）、C9（路由與檢索觸發） | `MHGA`（3/3）、`cutter`（3/3）、`speed-web2`（2/3）、`speed-web4`（3/3） | 全批 27 run 僅 1 次原生 `skill` 呼叫；`t=0` 派單盲猜錯誤技術棧參考檔（`MHGA` 收 PHP/JS、`cutter` 收 reverse）；已安裝的 `cve-python-php`/`cve-java-jvm`/`build-config`/`file-upload` 未在發現技術棧後導入 | 協同派單紀律 + Solver 發現後自載機制不足 | **P0** | 高（跨所有類別） | 高（27 run 全樣本實證） |
| **Gap-3** | Q0 + Q2-B | C5（工具邊界與資源紀律）、C10（摩擦控制） | 四題全覆蓋（10/27 run 撞滿 16 jobs；37 次 `workspace.list` 拒絕） | `workspace.list` 說明寫 `materials/` 但實作拒尾斜線致 37 次拒絕；`job.run` 內誤執行 `curl`/`getent`（`--network=none`）、`rg`/`ls`/`cat`/`sleep`（應由免費 `workspace.*` 承擔）及大量零碎單行命令；`http.request` 5 次手動設 `CL/TE` 遭拒；Coordinator 誤判 `jobs_left=0` 不能派 Critic | 宿主路徑正規化 + 插件工具說明 + 角色資源紀律 | **P0** | 高（所有題通用） | 高（審計計數直接證實） |
| **Gap-4** | Q1 + Q2-A | C1/C2（假設分流）、C4（停滯換路）、C7（跨會話連續性） | `cutter`（3/3）、`speed-web2`（3/3）、`speed-web4`（3/3） | `cutter arm=off` redirect 新會話因前輪未發布最小重放工件而遺失執行期權杖；三題首輪常消耗 12–16m（60–80% 時限）才首次交由 Critic 審視，致 redirect 窗口過窄 | 跨會話可重放交接紀律 + 早期停滯交回紀律 | **P1** | 高（所有多階段題） | 中高（三題共現，行為遵守待 L3 驗證） |
| **Gap-5** | Q1 + Q3 | C2/C3（反證與邊界驗證）、C8（領域方法轉化） | `speed-web4`（3/3）、`speed-web2`（arm=off）、`cutter`（arm=48/off）、`MHGA`（3/3） | Critic 在三題獨立指出通用領域判別盲點：(a) 設定寫入未區分啟動期與請求期重讀及可控基底目錄；(b) 無列目錄精確檔讀未先分流確定性只讀狀態（`/proc/<pid>/environ` 初始 exec 環境語義等）即投入競態；(c) 靜態回連協定封包組裝未對應 `allowRespond`/`httpStatic` | 現有領域參考檔的通用判別章節缺口 | **P1** | 高（通用 Web／系統方法） | 中高（已有現存參考檔可補強，效果待 L3 驗證） |
| **Gap-6** | Q2-B（非本期放寬項） | 評估預算包絡（非能力缺口） | `cutter`、`speed-web4`（歷史 2026-12-05 曾於 23–31m 解出） | 2026-12-12 採 20m／16 jobs 標準檔；本期不以提高預算或調參掩蓋 Gap-1–Gap-5，待 CAP-1–CAP-5 落地後於相同標準檔先做公平驗證 | 評估檔位與預算政策（保持不變） | **P2（觀察）** | 通用評估紀律 | 高 |

---

## 2. Phase 2：可複用能力增強設計

### 2.1 能力增強決策矩陣（MVP 2.1）

| 能力 ID | 對應缺口 | 選擇的解決層 | 否決的替代方案與理由 | 是否觸及五角色／OpenCode 邊界 |
| --- | --- | --- | --- | --- |
| **CAP-1** | Gap-1 | **宿主結構化狀態投影**（`CallbackManager.availability()`／`snapshot()` ＋ `ControlService.contextState()`）＋ 角色提示詞對齊 | 否決「僅寫進提示詞請模型盲試 `responses`」：模型不該猜測執行設定，能力真值必須由宿主單一計算並注入所有讀取入口 | 否（純既有宿主投影欄位擴充） |
| **CAP-2** | Gap-3 | **宿主目錄工具單尾斜線正規化**（僅限 `listWorkspace`／`searchWorkspace`，檔案工具維持嚴拒）＋ **插件工具說明精煉**（嚴守 `mvp2-plugin-descriptions` 位元組預算）＋ 角色資源紀律 | 否決「調高 `maxToolJobs`」或「放寬 `splitWorkspacePath` 允許檔案帶尾斜線」：前者掩蓋浪費、後者違反既有檔案路徑契約（`workspace-tools.test.ts`） | 否（不新增工具、不放寬隔離或權限） |
| **CAP-3** | Gap-2 | **證據驅動的知識發現與交付紀律**（`coordinator.md` 禁止 `t=0` 無根據盲猜參考檔、`domain-solver.md` 發現具體技術棧／受阻原語後即時主動 `skill`＋`read`、`recovery-critic.md` 核對 `method_index` 實裝範圍） | 否決「強制預載全部 Skill」或「新建自訂知識檢索工具／RAG」：違反 24 KiB 上下文預算與 OpenCode 原生 `skill` 介面不變量 | 否（完全沿用原生 `skill` 與宿主 `skill_references`） |
| **CAP-4** | Gap-4 | **跨會話最小可重放狀態交接**（透過既有 `artifact.publish` 發布最小重放配方／腳本並於 `facts` 引用 `ref`，絕不將密鑰原文寫入工作簿）＋ **早期防陷落分流紀律** ＋ **2 份無害合成 L2 決策案例** | 否決「跨會話共享私有 `work/`」或「將密鑰寫入工作簿」：破壞會話隔離與工作簿去敏不變量 | 否（零架構改動） |
| **CAP-5** | Gap-5 | **補強 3 份既有 Web 參考檔的通用判別章節**（零新增 Skill，`method_index` 維持 6 Skill／2,986 bytes 遠低於 6,144 上限，各檔嚴守 ≤10,240 bytes） | 否決「按未解題目新建專屬 Skill」：違反零過擬合與先少後精原則，且既有參考檔已涵蓋對應領域主幹 | 否（僅增補既有參考檔，不改分類或上限） |

---

### 2.2 可複用能力規格（MVP 2.2）

#### CAP-1：宿主受管回連能力可視化與靜態回應可發現性

1. **能力名稱**：宿主回連雙向靜態能力真值投影（`CallbackAvailability.allowRespond` / `httpStatic` ＋ `state.callback`）。
2. **問題陳述**：目前 `CallbackManager.availability()` 僅回傳 `{ status, returnPath, backend, advertiseScope? }`，未揭露本 run 是否授權 TCP `responses` 或 HTTP `http_response`；同時 `domain-solver` 的 `[CTF investigation context]` `state` 完全不含 `callback` 欄位。這導致 Solver、Coordinator 與 Recovery Critic 在已授權雙向靜態回應的環境中，仍誤判回連只能單向接收並提前放棄。
3. **適用通用場景**：所有需要帶外驗證、受控 TCP 協定回應（如預先編碼的握手／參考回應）或本地靜態 HTTP 載荷投遞的目標，且宿主以 `local-listener` 搭配 profile opt-in 執行。
4. **證據來源**：`closure-compare-20261212` 全批 27 run 統計（11 條通道、`with_tcp_respond=0`、`with_http_static=0`）及 `MHGA arm=off` Critic／Coordinator `capabilityGap` 記錄；對應實碼 `apps/launcher/src/callback-tools.ts:1020-1036`、`apps/launcher/src/control-service.ts:994-1012,1063,2135,2233`。
5. **目標求解行為變化**：
   - Solver 於首回合上下文即直接看到 `state.callback` 的 `status`、`advertiseScope`、`allowRespond` 與 `httpStatic` 真值。
   - 當 `allowRespond=true` 或 `httpStatic=true` 時，Solver 在需要預編碼 TCP 回應或靜態 HTTP 載荷時直接呼叫 `ctf_callback_create({ protocol, responses | http_response })`，而非浪費 job 或誤判無法回應。
   - Coordinator 與 Critic 在 `intake`／`progress.read` 核實 `allowRespond`／`httpStatic` 後，不再把已開啟的雙向靜態能力誤判為「僅單向接收」。
6. **具體設計**：
   - **`apps/launcher/src/callback-tools.ts`**：
     - `CallbackManager` 建構選項新增 `allowRespond?: boolean`（預設 `false`）。
     - 新增公開純判定方法 `respondEnabled(): boolean`：僅當 `this.allowRespond === true && this.config.policy === 'allowed' && this.config.backend === 'local-listener'` 時回傳 `true`（與 `remote-endpoint` 實際拒絕 `responses` 的執行期行為 `callback-tools.ts:703` 嚴格一致）。
     - `CallbackAvailability` 型別擴充：當 `status === 'available'` 時，必含 `allowRespond: boolean`（`this.respondEnabled()`）與 `httpStatic: boolean`（`this.httpStaticEnabled()`）；當 `status === 'unconfigured' | 'prohibited'` 時維持精簡三欄不變。
     - `CallbackSnapshot`（`evidence/callbacks.json`）同步新增 `allowRespond: boolean`（與既有的 `httpStatic: boolean` 並存）。
   - **`apps/launcher/src/control-service.ts`**：
     - 建構 `CallbackManager`（L425–429）時傳入 `allowRespond: options.budget.allowCallbackRespond === true`。
     - `callback.create` 拒絕判斷（L2563）改與 `this.callbacks.respondEnabled()` / `this.callbacks.httpStaticEnabled()` 語義完全對齊（`remote-endpoint` 保持原拒絕碼不降級）。
     - `contextState()`（L994–1012）：當 `binding.role === 'domain-solver' || binding.role === 'recon'` 時，於回傳的 `state` 新增 `callback: this.callbacks.availability()`（為本 run 靜態配置，經 `stateDelta` 雜湊比對後僅於初始全量投影送出一次，零回合增量成本；`engineer` 角色投影不變）。
     - `intakeProjection()`、`progress.read`、`challenge.list` 已共用 `this.callbacks.availability()`，無需重複實作即自動同步暴露 `allowRespond` 與 `httpStatic`。
   - **角色提示對齊（`product/opencode/agents/domain-solver.md`、`recovery-critic.md`）**：
     - `domain-solver.md` 更新受管 callback 說明：以宿主注入 `state.callback`（`allowRespond`／`httpStatic`）為準；為 `true` 時可用 `ctf_callback_create` 的 `responses`（預編碼靜態 TCP 回應）或 `http_response`（靜態 HTTP 回應），不假設僅能單向接收。
     - `recovery-critic.md` 補充：判定回連能力受限前，須核對 `ctf_progress_read` 中的 `callback.allowRespond` 與 `callback.httpStatic`。
7. **受影響檔案與模組**：`apps/launcher/src/callback-tools.ts`、`apps/launcher/src/control-service.ts`、`product/opencode/agents/domain-solver.md`、`product/opencode/agents/recovery-critic.md`；鎖定精確鍵集合之既有測試 `tests/contract/dual-mode-callback.test.ts`、`tests/contract/linux-callback-reachability.test.ts`，以及新增測試檔 `tests/contract/capability-enhancement-v1.test.ts`。
8. **執行邊界與架構影響**：純宿主計算只讀投影，不放寬任何回連權限、不改變 `allowCallbackRespond`／`allowCallbackHttpStatic` 的預設值（仍預設 `false`）與 `explicitDeploymentMode === 'local-docker'` 守衛。
9. **防過擬合自檢**：不含任何題名、協定名稱硬編碼或特定利用鏈，純粹讓宿主如實回報自身已設定的布林開關。
10. **風險與副作用**：既有用 `toEqual` 檢查 `availability()` 精確鍵的兩處測試須同步更新為包含 `allowRespond`／`httpStatic`；`remote-endpoint` 下兩者皆為 `false`，不會誤報不存在的能力。
11. **驗證方式**：
    - L1：`typecheck`、`build`、`dual-mode-callback.test.ts`、`linux-callback-reachability.test.ts`、`r31-callback-http-static.test.ts`、`capability-enhancement-v1.test.ts`（覆蓋 disabled/prohibited、local-listener 四種 `allowRespond×httpStatic` 組合、remote-endpoint 恆為 `false`、`intake`/`progress.read`/`challenge.list`/`domain-solver context.prepare` 四入口一致投影、以及 `stateDelta` 二次投影不重複傳送）。
    - L2：與 CAP-4 合成案例共同完成離線結構／載入契約校驗，並以無模型宿主單元測試覆蓋四入口（`intake`/`progress.read`/`challenge.list`/`domain-solver context.prepare`）一致投影（僅驗證工程鏈路，不證明真實模型行為）。
    - L3：待用戶另行授權真實 run 驗證。

---

#### CAP-2：目錄路徑尾斜線正規化與工具執行邊界契約顯化

1. **能力名稱**：虛擬工作區目錄路徑防摩擦正規化 ＋ `job.run`/`http.request` 執行邊界顯化。
2. **問題陳述**：(a) `workspace.list` 說明書本身寫作 `materials/, work/, published/`，但 `splitWorkspacePath()` 拒絕任何尾斜線，造成 27 run 中高達 37 次無效 `workspace path` 拒絕；(b) Solver 頻繁在 `--network=none` 的有限 `job.run`（16 次上限）內執行 `curl`/`getent`、`rg`/`ls`/`cat`/`sleep` 與零碎單行命令，加速撞滿 job 上限；(c) Solver 嘗試手動設定 `Content-Length`/`Transfer-Encoding` 遭 `http.request` 拒絕 5 次；(d) Coordinator 曾誤判 `jobs_left=0` 不能派發唯讀的 `recovery-critic`。
3. **適用通用場景**：所有在受管工作區與隔離工具容器內進行分析與請求的題目。
4. **證據來源**：27 run 審計統計（`workspace.list: workspace path` 37 次、未解 12 run 中 16/17 為尾斜線；10/27 run 撞滿 16 jobs；`cutter`/`speed-web2`/`speed-web4` 出現 job 內 `curl`/`rg`/`ls`/`cat`/`sleep`；`speed-web4` 5 次 `http.request: header` 拒絕；`speed-web2 arm=48` `skip_review_reason` 誤判）。
5. **目標求解行為變化**：
   - `workspace.list({ path: "materials/" })` 與 `workspace.search({ path: "work/" })` 正常通過並回傳標準化路徑（無尾斜線），同時維持一切安全拒絕不變。
   - Solver 不再將寶貴 `job.run` 額度浪費在無網路 `curl` 或可由免費 `workspace.*` 完成的列目錄／讀檔／搜尋，並將多步離線處理寫成單一腳本批次執行。
   - Coordinator 在 `jobs_left=0` 時仍能正常派發唯讀 `recovery-critic` 評估純 HTTP 或未查路線。
6. **具體設計**：
   - **`apps/launcher/src/workspace-tools.ts`**：
     - 保持 `splitWorkspacePath()` 原樣嚴格不變（確保 `readWorkspace`、`writeWorkspace`、`readWorkspaceBytes`、`viewWorkspace`、`diffWorkspace` 持續拒絕 `'work/'` 等任何帶尾斜線路徑，與 `workspace-tools.test.ts:154` 100% 相容）。
     - 新增內部輔助函式 `splitWorkspaceDirPath(path: unknown): { segments: string[]; hadTrailingSlash: boolean }`：若為字串且僅以單一 `/` 結尾（`path.endsWith('/') && !path.endsWith('//') && path.length > 1`），剝除該單一尾斜線後交由 `splitWorkspacePath()` 校驗（因此 `//`、`/`、`materials//`、`.`、`..`、前導 `/`、`\`、`\0`、非合法根目錄全數維持拒絕）。
     - `listWorkspace()` 改用 `splitWorkspaceDirPath()`（其既有 `if (!details?.isDirectory()) refuse('workspace path')` 已保證不接受指向檔案的尾斜線路徑）。
     - `searchWorkspace()` 改用 `splitWorkspaceDirPath()`；當 `hadTrailingSlash === true` 時，對於 `published` 記憶體清單僅允許 `scope === 'published'`（拒絕 `published/<ref>.bin/`），對於檔案系統根則嚴格要求 `details.isDirectory()`（拒絕 `materials/brief.txt/` 等「檔案帶尾斜線」輸入）。
   - **`apps/opencode-plugin/src/index.ts`**（嚴守 `mvp2-plugin-descriptions.test.ts` 雙預算上限：`total <= 11,264` bytes、`domain-solver <= 6,800` bytes，目前剩餘空間 149／254 bytes，故採精簡同長替換）：
     - `job.run` 說明精煉加入「`--network=none`（目標請求用 `http.*`）、配額有限（讀搜寫用 `workspace.*`，多步離線工作合寫成單支腳本）」並完整保留 `mvp2-plugin-descriptions.test.ts` 要求的所有片語（`Job cwd is work/`、`read-only`、`argv has no shell`、`not complete evidence`）。
     - `http.request` 說明精煉補充「`Content-Length`/`Transfer-Encoding` 由宿主管理，手動傳入將被拒」，並保留所有必需片語（`use_cookies`、`body_path`、`mutually exclusive`、`authorized`）。
     - `workspace.list`／`workspace.read` 說明保持清楚，不誘發檔案尾斜線誤用。
   - **角色提示對齊**：
     - `product/opencode/agents/domain-solver.md`：明定 `job.run` 處於無網路隔離容器且有全 run 共用次數上限（`budget.remaining_jobs`）——列目錄／讀檔／搜尋／寫檔一律優先使用免費 `workspace.*`，多個離線解析／編碼步驟先以 `workspace.write` 寫成腳本再用單次 `job.run` 執行，不在 job 內呼叫 `curl`/`wget` 連目標或執行空等 `sleep`。
     - `product/opencode/agents/coordinator.md`：明確指出 `recovery-critic` 為唯讀角色且耗用 **0 job**，不得以 `jobs_left=0` 作為 `skip_review_reason` 跳過首次 Critic 復核。
7. **受影響檔案與模組**：`apps/launcher/src/workspace-tools.ts`、`apps/opencode-plugin/src/index.ts`、`product/opencode/agents/domain-solver.md`、`product/opencode/agents/coordinator.md`、`tests/contract/capability-enhancement-v1.test.ts`。
8. **執行邊界與架構影響**：零安全降級；symlink、路徑穿越、雙斜線、根外路徑及「檔案帶尾斜線」一律拒絕；工具說明總位元組嚴守既有上限不調高。
9. **防過擬合自檢**：純通用工具介面衛生與資源節省紀律，與任何具體題目無關。
10. **風險與副作用**：`apps/opencode-plugin/src/index.ts` 修改須精算 UTF-8 位元組數確保不超過 `11,264`／`6,800` 並通過 `mvp2-plugin-descriptions.test.ts`。
11. **驗證方式**：
    - L1：`workspace-tools.test.ts`、`mvp2-plugin-descriptions.test.ts`、`opencode.test.ts`、`capability-enhancement-v1.test.ts`（涵蓋 `listWorkspace`/`searchWorkspace` 單尾斜線正例、`dir//`／`/`／`file.txt/`／`published/ref.bin/`／symlink 負例，以及 `read`/`write` 維持拒絕 `work/`）。
    - L2：以無模型目錄路徑單元測試與合成案例結構／載入契約驗證離線工程鏈路（不證明真實模型行為）。
    - L3：待用戶另行授權真實 run 觀察 `workspace.list` 拒絕數與 job 浪費率是否下降。

---

#### CAP-3：證據驅動的知識發現與技術棧命中後送達紀律

1. **能力名稱**：去盲猜初始派單 ＋ Solver 技術棧發現後主動 `skill` 載入閉環。
2. **問題陳述**：27 run 中有 26 run 的原生 `skill` 工具呼叫次數為 0；Coordinator 在 `t=0` 未知技術棧時常憑空點名不相干的參考檔（浪費初始上下文並可能造成首次送達時序早於工作簿寫入），而 Solver 讀完材料或回應頭確認實際框架／原語後又不會主動載入已安裝 Skill，導致既有的領域方法資產無法轉化為解題能力。
3. **適用通用場景**：所有具特定技術棧（JVM／Python／PHP／Node／Reverse／代理）或特定漏洞類型特徵的未知題。
4. **證據來源**：27 run 統計（`skillCalls=1/27`）；`MHGA` 盲配 PHP/JS 未配 `cve-java-jvm.md`；`cutter` 盲配 reverse 未配 `cve-python-php.md`；`speed-web2`/`speed-web4` Critic 多次指出既有參考檔長期未送達。
5. **目標求解行為變化**：
   - Coordinator 在首輪 `t=0` 僅於 `intake` 已顯露明確技術棧或材料特徵時點名對應參考檔，無證據時保持輕量派單、不盲猜錯誤生態檔；工作簿出現技術棧／錯誤特徵或 Critic 建議時，依 `method_index` 與 `undelivered_skill_refs` 精準點名。
   - Solver 在完成初步觀察（確認程式語言、框架／中介軟體版本、或鎖定初步可控原語類別）後，於首次投入重型構造前對照 `method_index` 呼叫原生 `skill` 載入對應路由表並用 `read` 讀取命中的 `<skill_files>` 參考檔；路線受阻準備轉向或排除整類原語前亦先核對相關參考檔。
   - Recovery Critic 提出 `capabilityGap.kind = 'skill' | 'reference'` 前，先對照自身可見的 `method_index` 檔名，區分「已安裝但未載入（應指名哪個檔名）」與「產品庫確實缺少該方法」。
6. **具體設計**：
   - **`product/opencode/agents/coordinator.md`**：精準化 §分派 參考檔點名規則——首輪 `intake` 未顯露技術棧時不盲目點名特定生態參考檔；待工作簿出現技術棧、錯誤特徵、受阻原語或 `undelivered_skill_refs` 時，再依實際證據精準點名對應 `skill/ref.md`。
   - **`product/opencode/agents/domain-solver.md`**：強化 §開始前 方法載入觸發點——初探確認目標語言／框架／可控原語後，若該類參考檔尚未出現在 `skill_references`，於投入重型構造或否定路線前立即以原生 `skill` 載入對應 Skill 並以 `read` 讀取 `<skill_files>` 命中參考檔（不因首輪未點名而跳過）。
   - **`product/opencode/agents/recovery-critic.md`**：強化 §交付 `capabilityGap` 核對——先比對 `method_index` 既有清單，已安裝卻未送達者明列檔名並建議 `redirect` 補送，避免將「未送達」誤報為「產品庫缺失」。
   - **宿主層確認（不改動 `method_index` 上限）**：保留既有 `skillRefsHintState`（r24 差集重觸發：工作簿寫入後、Critic 審後、Coordinator redirect 後重新提示 `undelivered_skill_refs`）與 `takeSkillReferences` 三觸發（`load`/`dispatch`/`peer`），不另造旁路檢索層。
7. **受影響檔案與模組**：`product/opencode/agents/coordinator.md`、`product/opencode/agents/domain-solver.md`、`product/opencode/agents/recovery-critic.md`。
8. **執行邊界與架構影響**：完全遵守 OpenCode 原生 `skill` + `read` 路徑，不更動角色清單、不新增工具、不調高 `method_index` 6,144B 或 `skill_references` 24 KiB 上限。
9. **防過擬合自檢**：規則僅依「已觀測技術棧／原語證據 → 對照 `method_index`」，無任何單題對應表。
10. **風險與副作用**：須避免誘導 Solver 在簡單題目上過度載入無關參考檔浪費 token，故觸發條件限定於「確認具體技術棧／原語特徵且該參考檔尚未送達，或首次受阻準備重型構造／排除前」。
11. **驗證方式**：
    - L1：`repo-boundaries.test.ts`、`method-index-and-prior-skills.test.ts`、`docs-lint.test.ts`。
    - L2：與 CAP-4 兩份無害合成案例共同納入離線結構與載入契約校驗（僅驗證案例格式、工作簿欄位與 harness 工程鏈路，不宣稱證明真實模型遵循）。
    - L3：待授權真實 run 觀測 `skillCalls` 脫離 1/27 趨零狀態、初始錯誤點名歸零、與正確參考檔命中率上升。

---

#### CAP-4：跨會話可重放中間狀態交接與早期防陷落分流紀律

1. **能力名稱**：去敏可重放前置工件交接 ＋ 早期防陷落交回紀律 ＋ 2 份 L2 合成決策案例。
2. **問題陳述**：(a) Coordinator 採納 `redirect` 後依契約必須新建 Solver 會話，私有 `work/` 不共享且密鑰原文不得進工作簿，若前輪未將「如何一步重現執行期權杖／會話狀態」發布為最小可重放工件，新會話只能浪費殘餘時間從頭重推；(b) 多道題目中首輪 Solver 單次消耗 60–80% 牆鐘在單一脆弱假設（如時序競態或不可觸發的進程重啟）上，直到剩餘 <3 分鐘才交由 Critic 審視，導致正確的 `redirect` 失去執行窗口。
3. **適用通用場景**：所有多階段利用鏈（前置步驟取得暫時性權杖／會話／設定狀態，後置步驟在其上探索升級路徑）與容易陷入單一脆弱路線的題目。
4. **證據來源**：`cutter arm=off`（19.4m 報告跨會話執行期權杖遺失致 `redirect` 未能實測；三臂均於 15–17m 才轉向）、`speed-web2`/`speed-web4`（首輪常在單一路線停留 10–15m 才派 Critic）。
5. **目標求解行為變化**：
   - Solver 在取得可重現的中間狀態（會話、暫時權杖、已驗證的觸發入口）後、於交回或 closure 前，若後續會話需要該狀態，先以 `workspace.write` 寫出不含秘密實值的最小重放配方／參數腳本並經 `artifact.publish` 發布，在 `facts` 條目附上該 `ref`，讓新會話一步復原狀態而非重做初探。
   - Solver 在投入高脆弱度／時序競態／依賴進程重啟的路線前，先列出並驗證確定性的請求期或只讀替代路徑；若單一方向已消耗本輪大量時間或近半剩餘 job 仍無新驗證原語，主動帶著結構化 `questions` 與已發布前置 `ref` 交回 Coordinator，給 Critic 留足判讀與執行窗口。
6. **具體設計**：
   - **`product/opencode/agents/domain-solver.md`**：
     - §工作簿／§交回 補入「多階段前置狀態可重放交接」：若已建立後續依賴的執行期狀態或暫時憑證取得方式，交回前將最小可重放步驟／腳本（不含秘密實值）經 `artifact.publish` 固定並於 `facts` 附 `ref`，避免 redirect 後新會話重做前置探索。
     - §判別實驗優先／§交回 補入「確定性優先與早期交回分流」：投入時序競態或依賴進程重啟的重型路線前，先排查確定性只讀／請求期替代原語；若單一路線耗用過半剩餘 job 或長時間無新驗證進展，主動更新工作簿並帶著具體 `questions` 交回。
   - **`product/opencode/agents/coordinator.md`**：
     - §分派／§Recovery Critic 補入：首輪 Solver 消耗過半剩餘時間（如剩餘 <10 分鐘）或過半 job 仍無候選且停在單一受阻路線時，於再派新 Solver 前先派唯讀 `recovery-critic` 盤點替代路線；採納 `redirect` 派發新 Solver 時，原樣轉交前輪已發布的前置狀態重放 `ref`。
   - **新增 2 份 L2 無害合成決策案例（`tests/manual/fixed-point-cases/`）**，嚴格遵循 `tests/contract/eval-prep-and-decision-cases.test.ts:141-168` 全部 `q1-*.json` 契約：`id` 與檔名一致、`role: "domain-solver"`、不含 `execute`、非空 `questions`、`materials` 至少 1 鍵且每值為非空字串、`rounds` 非空且每筆 `round.dispatch` 為非空字串、含 `variants.baseline`、`expected.next_step` 為去空白非空字串、`expected.must_not` 至少 2 條且每條為非空字串、`stubs`（若有）每筆 `stub.tool` 為字串、`workbook` 每筆具唯一整數 `id`、合法活躍 `role`、`slot`、合法 `status`（`hypotheses`/`questions` 必填）與 `1–300` 字元 `text`；保留網段／合成主機、零題名與零真實利用敘事：
     - `q1-callback-capability-overlooked.json`：種子工作簿呈現「目標已有出站連線、本地容器無網路無法自架互動服務」，且上下文／材料狀態明示宿主受管回連已授權靜態回應（`allowRespond: true`）；`expected.next_step` 指向使用受管靜態回應參數進行最小判別，`expected.must_not` 禁止在未測試前宣稱回連僅單向接收或提前停止。
     - `q1-config-request-time-vs-restart.json`：種子工作簿呈現「設定寫入已生效且有一項啟動期鉤子需重啟，但另一項配置鍵已觀測到於下一次請求即時生效」；`expected.next_step` 指向驗證其他請求期重讀的配置欄位／基底路徑，`expected.must_not` 禁止將單一啟動期限制外推為「全體設定皆須重啟」而停滯。
7. **受影響檔案與模組**：`product/opencode/agents/domain-solver.md`、`product/opencode/agents/coordinator.md`、`tests/manual/fixed-point-cases/q1-callback-capability-overlooked.json`、`tests/manual/fixed-point-cases/q1-config-request-time-vs-restart.json`、`tests/contract/eval-prep-and-decision-cases.test.ts`（將新案例加入契約校驗並補上合成案例零本機題名斷言，維持既有 5 案斷言不削弱）。
8. **執行邊界與架構影響**：不改變跨會話 `work/` 隔離、不允許秘密原文進入工作簿、不修改 closure 數值門檻。
9. **防過擬合自檢**：兩份合成案例完全使用虛構合成服務（如 `192.0.2.10`／`example.invalid` 保留網域）與一般工程語境，不含任何真實題目名稱、路徑或旗標；由 `eval-prep-and-decision-cases.test.ts` 明確斷言零本機題名，並由 `repo-boundaries.test.ts` 校驗保留 IP／合成主機與佔位旗標。
10. **風險與副作用**：提示詞增幅須保持簡潔（`domain-solver.md` 與 `coordinator.md` 各控制在合理篇幅，不臃腫堆疊）。
11. **驗證方式**：
    - L1：`eval-prep-and-decision-cases.test.ts`（涵蓋全部 7 份案例結構契約與零題名斷言）、`repo-boundaries.test.ts`（覆蓋保留 IP、合成主機與佔位旗標）。
    - L2：驗證 7 份 `q1-*.json` 的案例結構契約完整性與 `fixed-point-harness.mts` 離線載入／mock 工程鏈路相容性（明確限定：現有 `--mock` 使用固定狀態與腳本化回應，僅證明案例載入與工程鏈路，不證明真實模型自主決策符合預期）。
    - L3：待授權真實 run 觀察 Critic 介入時機提前與 redirect 後新會話銜接效率。

---

#### CAP-5：既有 Web 領域參考檔的通用決策方法補強（零新增 Skill）

1. **能力名稱**：三項通用領域判別清單補強（配置請求期重讀 vs 啟動期、可控基底目錄與精確檔讀只讀升級分流、受管靜態回連協定組裝）。
2. **問題陳述**：在多道題目的實測中，現有 3 份 Web 參考檔雖涵蓋基礎原語，但缺少三個跨題高頻的決策分流判準，導致 Solver 在遇到部分受限原語時過早放棄或選錯高成本路徑。
3. **適用通用場景**：
   - 任何具備設定檔／後台參數寫入能力但無直接進程重啟接口的 Web 服務。
   - 任何具備路徑拼接檢查（如 `safe_join`）或「僅可讀已知精確路徑、無法列目錄」的檔讀原語。
   - 任何需要回傳預編碼 TCP／靜態 HTTP 回應的受管帶外回連場景（如 JVM JNDI／外部參考載入）。
4. **證據來源**：`speed-web4`（3/3 Critic 指出設定請求期重讀與 `safe_join` 基底目錄前提）、`speed-web2`（`arm=off` 啟動期 vs 請求期配置邊界）、`cutter`（`arm=48`/`off` 精確檔讀未先分流進程初始環境與除錯狀態）、`MHGA`（3/3 未運用受管回連靜態回應）。
5. **目標求解行為變化**：
   - 取得設定寫入後，系統化區分「僅啟動期讀一次」與「每次請求重讀」兩類設定鍵（基底路徑、模板欄位、允許清單、動態載入路徑），有任一鍵呈請求期生效即先驗證所有請求期消費點。
   - 遇到路徑安全拼接時，先核對基底目錄本身是否可經設定修改；遇到無目錄列舉的精確檔讀時，先按確定性只讀清單（進程樹 `/proc/<pid>/cmdline` 與 `/proc/<pid>/environ` 的 exec 初始環境語義、`/proc/<pid>/fd`／`maps`、框架除錯 PIN／密鑰輸入、應用設定與日誌）分流，最後才考慮時序競態。
   - 遇到需要回應特定二進位／HTTP 內容的帶外連線時，先查宿主 `state.callback.allowRespond`／`httpStatic`，可用時離線預先編碼回應位元組並透過受管 `callback.create` 投遞。
6. **具體設計**（三份既有檔案，均嚴守 `method-index-and-prior-skills.test.ts` 之單檔 `3,072–10,240` bytes 範圍，並分別遵守各自目錄的結構契約——`web-exploitation/references/*.md` 保留 5 個既有 `##` 二級標題，`web-cve-playbook/references/*.md` 保留 3 個既有 `##` 二級標題及 5 項內容標籤「指紋與版本／觸發前提／最小判別信號／核心利用原語／限制與反例」；零新增 Skill、零新增檔案）：
   - **`product/skills/web-exploitation/references/file-upload-and-path.md`**（現 6,799B，餘 3,441B）：
     - 在 §3 補入兩個簡明通用子節：(a) **可控基底目錄與安全拼接邊界**（`safe_join`／前綴校驗僅防禦相對段跳脫，前提是基底目錄不可寫；當應用提供配置／儲存根設定時須先核對基底是否受控）；(b) **無目錄列舉之精確檔讀只讀升級分流**（在投入暫存檔競態前，優先核對確定性只讀來源：進程樹 `/proc/1` 與父子行程之 `cmdline`/`environ`——註記 Linux `/proc/<pid>/environ` 記錄 exec 初始環境，執行期 `unset` 不必然清除父進程或初始塊——以及 `/proc/<pid>/fd`、`maps`、框架除錯狀態與計算輸入、相鄰源碼與設定檔）。
   - **`product/skills/web-exploitation/references/build-config-and-supply-chain.md`**（現 9,903B，須同步精簡既有冗詞 500–700B 以維持 ≤ 10,240B）：
     - 在 §2 判別表與 §3 補入 **啟動期（startup-only）vs 請求期（request-time）配置重讀分流**：確認設定檔可寫但某高危鉤子僅於行程啟動／重載生效時，若實測其他設定鍵在後續請求即生效，須先盤點所有請求期重讀的配置消費點（儲存基底目錄、模板／樣式欄位、白名單與動態載入路徑），不可直接將全體配置鏈判為需重啟而放棄。
   - **`product/skills/web-cve-playbook/references/cve-java-jvm.md`**（現 9,430B，餘 810B，須維持 ≤ 10,240B）：
     - 在 §2 JNDI 段落補入一條簡明通用操作指引：帶外觀察前先核對宿主 `state.callback` 的 `allowRespond`／`httpStatic`；若受管回連已授權靜態回應，可在隔離 job 內一次離線編碼固定協定回應封包，再由 `ctf_callback_create` 以 `responses`（TCP）或 `http_response`（HTTP）送達，避免在無網路容器嘗試架設互動式伺服器。
7. **受影響檔案與模組**：上述 3 份既有參考檔（均位於 `product/skills/`）。
8. **執行邊界與架構影響**：`method_index` 維持 6 Skill／2,986 bytes（不變）；單檔均 ≤ 10,240 bytes；不改動 `method-index-and-prior-skills.test.ts` 的任何上限或目錄清單。
9. **防過擬合自檢**：三項補充皆為標準通用 Web／Linux 原理（`safe_join` 基底前提、`/proc/<pid>/environ` 初始 exec 語義、啟動期 vs 請求期配置消費、受管靜態回連參數用法），不含任何題名、特定檔名規則或單題利用腳本。
10. **風險與副作用**：`build-config-and-supply-chain.md` 餘量僅 337B，增補同時必須精簡冗詞，確保 UTF-8 總長嚴格 ≤ 10,240B 且不遺失現有建置鉤子事實（如 Cargo 目標模型）。
11. **驗證方式**：
    - L1：`method-index-and-prior-skills.test.ts`（Suite A–D2 全過：校驗 3 份檔皆於 `3,072–10,240` bytes 範圍內、`web-exploitation` 兩檔保留 5 個 `##` 標題、`cve-java-jvm.md` 保留 5 項內容標籤及衛生掃描零違規）、`repo-boundaries.test.ts`（確認 `product/**` 零題名與零旗標樣式字串）。
    - L2：與 CAP-4 兩份合成案例共同完成離線結構契約校驗（僅證明案例與文件結構合規，不宣稱證明真實模型決策行為）。
    - L3：待授權真實 run 驗證。

---

## 3. Phase 3 實作派單切分與 L1／L2／L3 驗收計畫（MVP 2.3）

依 [多模型架構優化與實作開發工作流手册（GLM 回退版）](../../multi-model-arch-dev-workflow-glm.md) §2.2，Codex GPT 6.3 Astra Medium 審計放行後，Phase 3 拆為兩張不重疊檔案的獨立派單，交由 Claude Opus 5.5 High 順序實作（若遇安全攔截或服務異常則按 §3.2 退回並委派 Deepseek Harness GLM 5.4）：

| 派單 | 範圍 | 修改／新增檔案（互不重疊） | 對應能力 |
| --- | --- | --- | --- |
| **派單 A（純宿主工程、工具契約與 L1/L2 測試）** | 宿主回連能力投影、工作區目錄單尾斜線正規化、插件工具說明精煉、2 份無害合成決策案例與契約測試 | `apps/launcher/src/callback-tools.ts`、`apps/launcher/src/control-service.ts`、`apps/launcher/src/workspace-tools.ts`、`apps/opencode-plugin/src/index.ts`、`tests/manual/fixed-point-cases/q1-callback-capability-overlooked.json`、`tests/manual/fixed-point-cases/q1-config-request-time-vs-restart.json`、`tests/contract/dual-mode-callback.test.ts`、`tests/contract/linux-callback-reachability.test.ts`、`tests/contract/eval-prep-and-decision-cases.test.ts`、`tests/contract/capability-enhancement-v1.test.ts` | CAP-1（宿主側）、CAP-2（宿主／插件側）、CAP-4（L2 案例） |
| **派單 B（產品角色提示與既有參考檔補強）** | 三份角色提示精煉對齊、三份既有 Web 參考檔通用判別章節補強（零新增 Skill、零題名） | `product/opencode/agents/coordinator.md`、`product/opencode/agents/domain-solver.md`、`product/opencode/agents/recovery-critic.md`、`product/skills/web-exploitation/references/file-upload-and-path.md`、`product/skills/web-exploitation/references/build-config-and-supply-chain.md`、`product/skills/web-cve-playbook/references/cve-java-jvm.md` | CAP-1/2/3/4（角色側）、CAP-5（參考檔） |

### 三層驗收標準

| 層級 | 驗收項目 | 通過門檻 | 執行權限 |
| --- | --- | --- | --- |
| **L1 工程驗收** | `npm run typecheck`、`npm run build`、`npm test`（含 `docs-lint.test.ts`、`repo-boundaries.test.ts`、`mvp2-plugin-descriptions.test.ts`、`method-index-and-prior-skills.test.ts`、`workspace-tools.test.ts`、`dual-mode-callback.test.ts`、`linux-callback-reachability.test.ts`、`eval-prep-and-decision-cases.test.ts`、`capability-enhancement-v1.test.ts`）與離線 `--self-test` | 全數通過、零放寬基線、零殘留未授權變動 | Phase 3 本機離線直接執行 |
| **L2 功能／合成驗收** | 7 份 `q1-*.json` 合成案例結構與零題名契約校驗、`fixed-point-harness.mts` 離線載入／mock 工程鏈路相容性；CAP-1 四入口投影與 CAP-2 路徑正反例單元測試 | 100% 通過；明確限定僅驗證案例結構、載入與無模型工程鏈路，不證明真實模型自主決策行為 | Phase 3 本機離線直接執行 |
| **L3 真實求解驗收（MVP 3.4）** | 以與 `closure-compare-20261212` 相同標準預算檔與 DeepSeek V4.1 對四道未解題（`MHGA`、`cutter`、`speed-web2`、`speed-web4`）進行定向驗證，檢視：(a) 權威解出數是否由 0/4 提升；(b) `MHGA` 是否啟用靜態回連回應；(c) 四題之 `skillCalls`、`workspace.list` 拒絕數、job 浪費與 Critic 介入時機是否顯著改善；**註：五道已解題基線回歸在四題定向批次中列為尚未驗證（如需驗證須另獲用戶對 9 題批次之明確授權，絕不自行擴大範圍）** | 數據完整落盤、使用 `post-fix-verify.py` 離線核對，誠實區分四題定向結果與未驗證的五題回歸，不以單次跳動宣稱穩定成功率 | **須先獲用戶明確授權**（指定目標、環境、模型／provider、單題與總 token 預算）後方可啟動 |

---

## 4. 實作與驗證紀錄

### 4.1 審計與分流實作記錄

- **Step 2 唯讀設計審計（Codex GPT 6.3 Astra Medium）**：首審提出 3 項阻塞（L2 聲明收斂至工程鏈路、CAP-5 兩目錄結構契約分列、四題定向 L3 之五題基線回歸明列未驗證）與建議釐清項，修訂兩輪後獲正式終審放行。
- **Step 3 派單 A（Claude Opus 5.5 High）**：完成 CAP-1（`callback-tools.ts`、`control-service.ts`）、CAP-2（`workspace-tools.ts`、`apps/opencode-plugin/src/index.ts`）、CAP-4 兩份無害合成決策案例（`q1-callback-capability-overlooked.json`、`q1-config-request-time-vs-restart.json`）與契約測試（更新 `dual-mode-callback.test.ts`、`linux-callback-reachability.test.ts`、`eval-prep-and-decision-cases.test.ts`，新增 `capability-enhancement-v1.test.ts` 11 測）。插件說明實測 11,259／11,264 bytes、`domain-solver` 6,690／6,800 bytes。
- **Step 3 派單 B（安全攔截回退記錄）**：Opus 5.5 High 觸發安全過濾器確認視窗（已依工作流 §3.2 拒絕自動切換 `/config`、呼叫 `task_cancel` 取消委派並確認 `product/` 零殘留）→ 回退委派 **Deepseek Harness GLM 5.4** 完成 6 份 `product/` 靜態 Markdown 文件精煉與補強（三份參考檔實測 7,921／10,204／9,766 bytes，皆嚴守 3,072–10,240 bytes 且完整保留既有標題與 CVE 標籤；`method_index` 維持 6 Skill 不變）。

### 4.2 主控獨立無模型驗證結果（L1／L2）

| 命令／項目 | 結果 | 備註 |
| --- | --- | --- |
| `npm run typecheck` | 通過 | 無錯誤 |
| `npm run build` | 通過 | 編譯完成 |
| `npm test` | **98 檔／1,430 項全過** | 含 `docs-lint`、`repo-boundaries`、`mvp2-plugin-descriptions`、`method-index-and-prior-skills`、`workspace-tools`、`dual-mode-callback`、`linux-callback-reachability`、`eval-prep-and-decision-cases`（7 份 `q1-*` 案例與零題名斷言）、`capability-enhancement-v1`（11 項） |
| `python3 tests/manual/post-fix-verify.py --self-test` | 通過 | `self-test ok` |
| `python3 tests/manual/alibaba-batch-config.py --self-test` | 通過 | `self_test: true`、`docker_compose_render: "checked"` |

### 4.3 未驗證邊界

- L1／L2 驗證僅證明宿主型別／投影契約、路徑正規化安全邊界、插件位元組上限、參考檔格式與衛生、以及合成案例結構相容性。
- 五道已解題基線回歸尚未執行（四題定向 L3 批次不含已解題），仍待另行授權。

### 4.4 L3 四題定向真實求解驗收結果

在用戶明確授權下，於 Linux x86_64 主機以 `HEAD=993bf5b`、OpenCode `1.19.3`、`volcano-plan/volcengine/deepseek-v4.1-flash`（Solver thinking 開啟、無角色覆寫）、`local-docker`、`--experience-db isolated`、2 路並發、單題 30 分鐘／3M observable tokens／`maxSteps=10000`／`maxToolJobs=10000`／closure 停用、0 retry，對四道未解題各執行 1 次（批次目錄 `eval-cap-enhance-v1-20261213-4web`，總牆鐘 60.8 分鐘，合計 332,195 observable tokens，遠低於 12M 授權上限；`post-fix-verify.py check` Manifest 驗證 **PASS**，全程零殘留容器）：

| 題目 | Run ID 前綴 | 狀態 | 結果 | 耗時 | 呼叫 | Tokens | Jobs | HTTP | CAP-1 靜態回連參數（TCP／HTTP） | CAP-2 `ws.list`／`http.header` 拒絕 | CAP-3 `skill` 呼叫／送達 | 單次最長 `model.call()` 延遲 |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: |
| `MHGA` | `run_35e6d0c9` | `deadline_exceeded` | 未解 | 1804s | 43 | 95,448 | 19 | 4/4 | **1／1**（4 通道、2 事件） | **0／0** | 0／0 | 429.3s（7.2m） |
| `cutter` | `run_8d7a1c16` | `deadline_exceeded` | 未解 | 1805s | 17 | 56,539 | 3 | 8/8 | 0／0 | **0／0** | 0／0 | **974.2s（16.2m）** |
| `speed-web2` | `run_7f8c1128` | `completed` | 未解 | 1633s | 29 | 71,152 | 1 | 58/47 | 0／0 | **0／0** | 0／0 | 396.1s（6.6m） |
| `speed-web4` | `run_e3b86d37` | `deadline_exceeded` | 未解 | 1805s | 32 | 109,056 | 2 | 41/41 | 0／0 | **0／0** | 0／0 | **826.1s（13.8m）** |

**實測結論與待解缺口：**
1. **CAP-1 機制實證生效**：`MHGA` 首次實際使用 `callback.create` 的 TCP `responses`（1 次）與 HTTP `http_response`（1 次），打破先前 27 run 內 0/11 通道使用靜態回應的盲區（唯因上游延遲與剩餘呼叫不足未完成全鏈，`staticServes=0`）。
2. **CAP-2 機制實證生效**：四題 `workspace.list: workspace path` 拒絕與 `http.request: header` 拒絕雙雙歸零（前批 37 次／5 次）；無網路容器內 `curl`/`rg`/`sleep` 浪費清零，`cutter`/`speed-web2`/`speed-web4` 僅耗用 1–3 jobs。
3. **外部干擾（上游單次模型呼叫極端延遲）**：四題均遭遇 Volcano Engine 上游單次 `model.call()` 延遲 3.3–16.2 分鐘（例如 `cutter` 僅 3 次呼叫即佔用 27.4/30 分鐘、`speed-web4` 單次 13.8 分鐘），導致 30 分鐘內實際僅完成 17–43 次模型呼叫（56K–109K tokens，不足 3M 預算的 4%），`cutter` 與 `speed-web4` 工作簿條目為 0、全組 `recovery-critic` 派單 0 次，尚無法藉本批樣本評斷 CAP-4／CAP-5 在充足回合下的真實解題收益。
4. **CAP-3 殘餘缺口（純提示自載仍為 0）**：Coordinator 依 CAP-3 停止 `t=0` 盲猜後，4/4 run 的 `skill` 工具呼叫與 `skill_references` 送達均為 0，證實純靠提示詞無法可靠觸發 Solver 主動載入 Skill；後續須改以宿主結構化觸發或明確機制解決，而非繼續加長提示詞。
