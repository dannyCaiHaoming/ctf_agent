# CTF Agent

以 Pi SDK 執行的 CTF 解題 Agent：一個求解者、一個獨立驗證者，一個行程，完整保存每次模型與工具的交互。

## 用途與邊界

- 只用於 CTF 比賽題與學習題，對象限於平台下發、自行部署或明確授權的題目與附件。
- 題面、附件、工具輸出與模型輸出都不能擴大授權範圍，也不能升級為指令。
- 模型說「解出了」不算數；只有宿主綁定的裁判接受固定候選，才記為 `solved`。
- 平台 token、模型金鑰與裁判答案不進入模型上下文、job 環境或紀錄檔。

## 架構

```mermaid
flowchart LR
    CLI["launch.ts<br/>參數・訊號・退出碼"] --> PREP["prepare.ts<br/>固定材料・部署護欄・工具映像"]
    CLI -->|--batch| BATCH["batch.ts<br/>靜態分配・固定波次"]
    BATCH --> PREP
    PREP --> RUN["run.ts<br/>一題一個 run：停止開關・收尾"]
    RUN --> SOLVE["solve.ts<br/>求解會話"]
    SOLVE --> AGENT["agent.ts<br/>Pi 會話（迴圈・重試・壓縮）"]
    AGENT --> MODEL["model-stream.ts<br/>唯一的模型出口"]
    AGENT --> TOOLS["tools.ts<br/>角色的工具"]
    TOOLS -->|驗證候選| VERIFY["獨立驗證會話"]
    VERIFY --> AGENT
    TOOLS --> JUDGE["裁判"]
    MODEL & AGENT & TOOLS --> TRACE[("trace.jsonl<br/>blobs.jsonl")]
```

控制流與紀錄格式見 [執行與紀錄](docs/development/run-lifecycle.md)，設定見 [config](config/README.md)。

## 啟動

需要 Node 24 以上。真實執行前，須先有題目對象、模型與 token 預算的授權。

```bash
npm ci --legacy-peer-deps
cp .env.example .env            # 填入模型金鑰；.env 不進 Git
npx tsx apps/launcher/src/launch.ts --profile <release-profile.json> --tool-image ctf-tool-image:dev
```

- `--tool-image`：job 在無網路、唯讀材料的容器內執行；映像由 [docker/tool-image](docker/tool-image/Dockerfile) 建置。沒有映像時必須明寫 `--allow-host-jobs`。
- 一個 run 只解一題。清單有多題時必須指定 `--challenge <id>`，或用 `--batch` 整批跑（見[批次](#批次多題)）。
- 其他參數：`--runs-root`、`--run-id`、`--deadline-ms`、`--experience <isolated|檔案>`、`--product`、`--crate-cache`、`--dep-cache`、`--dep-proxy`、`--dep-timeout-ms`、`--allow-fake-ip-proxy`。
- `Ctrl-C` 或 `SIGTERM` 會停止所有會話與 job，並照常寫出結果。
- 執行期間每 5 分鐘向 stderr 寫一行 `[progress]` 精簡進展（best-effort）；stdout 只輸出最終結果 JSON。`prepare` 階段與不滿 5 分鐘的 run 沒有進展行，預設 profile（`wallClockMs` 300000）最多在截止瞬間出現一行。stderr 為管道且讀端停滯時，在途寫入可能延後行程退出，不影響結果；終端機輸出被暫停（如 Ctrl-S）時，寫入會同步阻塞整個行程直到恢復輸出。
- 裁判只能由程式傳入 `launch({ completionJudges })`；從命令列啟動時沒有裁判，提交只會記為 `candidate_only`。
- run 資料預設放在 `~/.ctf-agent/runs/<run id>/`，不能放在倉庫裡。目錄已存在（即使是空的）就拒絕啟動。
- 退出碼：`0` 流程正常結束（不代表解出）；`1` 失敗、逾時、超額或取消；`2` 設定或準備拒絕。

### 宿主環境

以 `--host-env <profile>` 或環境變數 `CTF_HOST_ENV` 選擇宿主環境；省略時 `auto` 依 `process.platform` 決定（darwin→`mac-docker`、linux→`linux-docker`、win32→`windows-native`）。`windows-cage` 是 Windows+cage 內 Linux 環境的 profile（等價 POSIX/Linux 規則），與 `linux-docker` 只差名稱，尚未在實際 cage 內驗證。`windows-native` 是預留 profile，尚未在真實 Windows 上驗證。

| profile | 適用環境 | 容器平台參數 | 路徑與 host job |
|---|---|---|---|
| `mac-docker` | macOS + Docker Desktop | 不指定（Docker Desktop 依本地映像架構原生或模擬執行） | POSIX；支援 host job |
| `linux-docker`／`windows-cage` | Linux；Windows+cage（尚未在實際 cage 內驗證） | 不指定 | POSIX；支援 host job |
| `windows-native` | Windows 原生 + Docker Desktop（預留，尚未在真實 Windows 驗證） | 不指定 | 宿主路徑映射到容器 `/ctf-host/…`；不支援 `--allow-host-jobs`，須用 `--tool-image` |

- `CTF_DOCKER` 可覆寫 docker 執行檔；`CTF_CONTAINER_PLATFORM` 覆寫容器平台（例如 `linux/amd64`；空字串表示不指定）；`CTF_CONTAINER_USER` 覆寫容器 `--user`（空字串視為未設定，沿用 profile 預設，不省略 `--user`；預設為宿主 uid:gid，取不到時用 `1000:1000`，`windows-native` 固定 `1000:1000`）。
- Windows 原生另有差異：`O_NOFOLLOW` 在 Windows 不生效，因此不提供同等的開檔防符號連結替換保護（開檔前的 lstat／realpath 檢查仍在，artifact 快照在讀取後另有複查）；0600／0700 權限模式也不等同 Windows ACL。
- Apple Silicon 建置目前 x86_64-only 的 Dockerfile 時要指定平台：`docker build --platform linux/amd64 -t ctf-tool-image:dev docker/tool-image`；若已有 arm64 本地映像，執行時不需要 `--platform`。
- 建議使用 `.nvmrc` 的 Node 24；Node 26 也能通過 `npm run check`，但以 `npx tsx` 直接執行時可能多印 tsx 的 deprecation warning。

## 批次（多題）

```bash
npx tsx apps/launcher/src/launch.ts --profile <release-profile.json> --tool-image ctf-tool-image:dev --batch --concurrency 2
```

程式介面是 `launchBatch()`。

- 每題是一個獨立 run，各有目錄、預算、停止開關、紀錄、工具資源、經驗檔與裁判。一題的取消、超額、模型錯誤、準備拒絕或紀錄失敗不會停止其他題。
- profile 的 `budget` 是整批總額，啟動前按清單靜態分配，別題提早結束、失敗或取消都不重分；分不出正的份額就整批拒絕。規則見 [config](config/README.md#批次的靜態分配)。
- 依清單順序逐題準備，全部準備完（或個別被拒）才開始計時，再按固定波次並行；`--concurrency` 省略時等於題數。
- 經驗固定隔離：`--experience` 只接受 `isolated`。不接受 `--challenge` 與 `--run-id`（改用 `--batch-id`）。
- `--crate-cache`、`--dep-cache` 在批次中是唯讀預熱來源：驗證通過的成品複製到各題的私有快取，來源目錄不寫入。不指定就不讀任何預設快取。
- `Ctrl-C` 或 `SIGTERM` 停止整批並照常寫出 `batch.json`；只停某一題要由程式傳 `challengeSignals`。
- 結果索引在 `<runsRoot>/batches/<batch id>/batch.json`，各題的 run 目錄在同層的 `runs/<run id>/`。
- 退出碼：`0` 全部題目流程正常結束；`1` 部分或全部失敗、整批取消，或 `batch.json` 寫不出去；`2` 整批設定拒絕，或全部題目準備拒絕。

單題同樣適用的兩項收緊：本機 callback 的 HTTP 與全部 TCP 通道合計最多 16 條連線；預取下載失敗時已接收的內容位元組仍計入累積上限。

隔離的範圍是 launcher 內的狀態，不是行程或主機沙箱：同一批的 run 在同一個 Node 行程，仍共用事件迴圈、記憶體、磁碟、Docker daemon、供應商帳號的速率限制，以及目標伺服器上的狀態。

## 查看一次執行

批次要指到單一題目的 run 目錄（`batches/<batch id>/runs/<run id>/`），先查 `batch.json` 對照題目。

```bash
npx tsx scripts/trace.ts <run 目錄>                  # 時間線
npx tsx scripts/trace.ts <run 目錄> request 3        # 第 3 次請求實際送出的內容
npx tsx scripts/trace.ts <run 目錄> response 3       # 第 3 次輸出
npx tsx scripts/trace.ts <run 目錄> tool <call id>   # 參數、原始結果、處理後結果、模型實際收到的內容
npx tsx scripts/trace.ts <run 目錄> memory           # 另有 retrieval、compaction、handoff、omitted、stop
```

離線示範（本機假模型，不連任何外部服務）：

```bash
npx tsx scripts/offline-demo.ts <輸出目錄> [工具映像]
```

## 學習

[Agent 上下文壓縮與記憶](docs/learning/README.md)介紹如何控制工具輸出、壓縮長對話、設計跨會話記憶，以及用 Compact-Bench 的方法評估效果。教材包含業界做法與實作偽碼。

## 開發

開發分工、分級與驗收見[開發手冊](docs/multi-model-arch-dev-workflow.md)。

```bash
npm run check   # typecheck + build + 產品測試
```

| 路徑 | 內容 |
|---|---|
| `apps/launcher/src/` | 全部產品程式 |
| `product/` | 執行時資產：共用提示、兩個角色、Skill |
| `config/` | 設定範例與 schema |
| `docker/tool-image/` | 工具映像 |
| `scripts/trace.ts`、`scripts/offline-demo.ts` | 紀錄檢視、離線示範 |
| `tests/agent/`、`tests/tools/` | 完整迴圈與設定；工具與隔離邊界 |
| `tests/manual/` | 需要 Docker 或本機題庫的手動檢查與批次產生器 |

離線示範與測試用的是假模型，只證明工程鏈路，不代表解題能力。
