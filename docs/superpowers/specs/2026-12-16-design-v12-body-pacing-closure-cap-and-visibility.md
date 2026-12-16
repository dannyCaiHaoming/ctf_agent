# 受限請求主體節奏、收束後准入上限與治理可觀測性 V12（回溯整理）

**狀態（2026-12-17）：** 回溯整理，非原 V12 定稿；依提交 `6582670`、契約測試、批次核對表與 V13 文件重建，未新增審計或真實模型驗證。

## 來源與邊界

原 V12 設計定稿未隨提交入庫；本文件由提交訊息、原始碼 diff、[V12 契約測試](../../../tests/contract/v12-body-pacing-closure-cap-and-visibility.test.ts)、V12 批次核對表與 V13 設計文件回溯整理。提交訊息記載當時經 Codex GPT 6.3 Astra High 與 OpenCode GLM 5.4 High 回退審計；本回溯不重驗該歷史授權或審計手續，也不把它沿用為新先例。預設值以提交與通路紀錄為準。

## 條目

### V12-1 受限 opt-in HTTP 主體節奏（body_pacing）

- 版本／來源：`6582670`，修改 schema、`releaseProfile.ts`、`launch.ts`、`control-service.ts`、`http-tools.ts`、`progress-ledger.ts`、插件描述與測試。
- 實際預設：`allowHttpBodyPacing=false`（四層一致、需顯式 `deployment.mode=local-docker`）；`body_pacing` 限單筆 `http.request`，`chunk_bytes` 1..65536、`interval_ms` 100..30000、段數 2..60、預計時長 ≤45000ms 且小於 `timeout_ms`，`follow_redirects=false`；每題最多 1 個、每 run 最多 2 個未結算 paced 請求；`http.batch` 拒絕含 `body_pacing`；插件 `http.request` 描述維持 492 B；進度帳本只記兩個整數。
- 原反例：單次 `req.end(body)` 無法表達慢速或分段送出主體；批次內 pacing、重定向、超界、非整數、非 local-docker 部署皆須拒絕，逾時/取消不得留下 timer。
- 已驗：`v12` 契約測試覆蓋閉集形狀、邊界、拒絕前不連線、實際 loopback 分段寫入與順序、content-length、逾時與取消清理、early response、backpressure、准入與並發席位、cleanup_unknown 保留席位、批次拒絕、ledger 整數、部署拒絕、launcher 轉交與描述預算。
- 未曝露／未知：V12 批次只有少數 live paced 呼叫，且部分短時完成無法證明實際寫入進度；是否帶來解出收益未知；不從呼叫數推斷功能無效。
- 替代決議：V13 審計不擴充並發 pacing；只校正 `http.batch` 描述為實際支援欄位與共用 timeout，維持預設關閉與既有上限。

### V12-2 收束後准入上限（closure grace cap）

- 版本／來源：`6582670`，修改預算欄位、狀態機、喚醒流程、可靠性追蹤與進度帳本。
- 實際預設：同一提交把 `solverClosureAfterTurnMs` 由 720000 改為 660000，並加入 `solverClosureGraceCalls=4`、`solverClosureGraceMs=180000`（共用 `eval-primary` 範例；`eval-baseline` 不帶新欄位）；到限時以本地原因 `solver_closure_grace_exhausted` 拒絕下一次准入、停止子會話、保留已發布內容與工作簿、對背景父會話做一次喚醒，不計入模型可靠度失敗。
- 原反例：進入 solver closure 後的收束尾段若無限追加模型呼叫，會佔用後續可派發回合與時間；同步與背景、停止失敗、原生通知先到、喚醒送達/佇列等生命週期皆需封閉處理。
- 已驗：`v12` 契約測試覆蓋 sync/background 呼叫與時間上限、等待解除、單次喚醒、原生通知優先、stopChild 失敗仍拒呼並喚醒、不污染 modelReliability、預設關閉、closure 前不觸發與帳本白名單分類。
- 未曝露／未知：V12 批次中 4 次 closure 有 2 次觸發 cap 並各有停止與喚醒紀錄；是否改善解出率未知。
- 替代決議：V13 保留此機制，只以離線診斷記錄實際 cap/停止/喚醒歸屬；不新增回合或調高預算。

### V12-3 機械可觀測性與非阻擋提醒

- 版本／來源：`6582670`，修改 `control-service.ts` 與契約測試。
- 實際預設：Coordinator 的 intake 在 pacing 開啟時帶 `http_body_pacing`，預取掛載存在時帶容器 target 路徑（最多 16 筆、每筆 ≤160 字元，不含 host source）；Coordinator 與 Recovery Critic 的 `progress.read` 帶 `httpBounds`、`prefetchedMounts`、`callbackUsage`；既有 stop warning 在剩餘保留前時間 ≥3 分鐘時附 `remaining_before_reserve_min` 提示，`skip_review_reason` 仍可略過。
- 原反例：模型對工具邊界或環境缺口的敘述可能失準；Coordinator 在仍可再審時提前停止；跨題 callback 建立數不可從摘要區分。
- 已驗：`v12` 契約測試覆蓋 intake/progress 欄位形狀與舊 shape 不變、mount 去重截斷、Critic intake 隔離、callbackUsage 分題計數、warning 時間門檻與 skip 例外。
- 未曝露／未知：V12 批次 callback 建立數仍為 0；只看欄位是否影響決策未知。
- 替代決議：V13 保留這些欄位並在離線診斷另記生命週期與工具歸因；不把警告升級為阻擋，不擴張讀權。

### V12-4 角色條文補強

- 版本／來源：`6582670`，修改 `domain-solver.md`、`recovery-critic.md`、`coordinator.md` 與契約測試。
- 實際預設：`domain-solver` 說明 `body_pacing` 前置條件與精確位元組 `body_path`、收束寬限上限、避免以局部負面結果關閉整個假說家族、檢查帶外通道是否建立；`recovery-critic` 要求每條 `required_checks` ≤160 字元並寫出區分假說，停止前檢查宿主 `httpBounds`／`prefetchedMounts`／`callbackUsage`／`timeReserve` 與精簡微輪；`coordinator` 限制以 `skip_review_reason` 跳過仍可執行的再審與微輪 redirect。
- 原反例：Critic 必查項超長被拒、單一窄變體否定外推、帶外通道可用卻未用、剩餘時間可在再審時被略過。
- 已驗：`v12` 契約測試檢查三份角色文字片語、通用拉丁識別碼限制與 `recovery-critic.md` ≤7680 bytes（實測 7618 B）；V13 另補 `required_checks` plugin/host 邊界與警告毫秒級邊界測試。
- 未曝露／未知：V12 批次仍有 1 次 `required_checks` 複合驗證拒絕與帶 open 條目的停止；模型遵循程度與收益未知。
- 替代決議：V13 僅保留機械事實與邊界測試，未再增加角色提示；V13-06 另行將 V11-3 具體條文改為通用描述，未搬移指紋至其他資產。

## 檔案與驗證

- 當時提交：`6582670`（18 檔案，+1135/−65）。
- 當時提交訊息記載：`typecheck`、`build`、`test:deterministic`（99 檔／1,821 測）、`post-fix-verify.py --self-test`、反洩露掃描 0 命中。
- V13-05 將 `http.batch` 描述校正為實際欄位與共用 timeout，並集中凍結 `eval-primary` 期望值；本回溯整理不改 runtime 行為。
