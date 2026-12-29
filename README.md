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
    CLI["launch.ts<br/>設定・停止開關・收尾"] --> PREP["prepare.ts<br/>固定材料・部署護欄・工具映像"]
    PREP --> SOLVE["solve.ts<br/>每題一個求解會話"]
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
- 其他參數：`--runs-root`、`--run-id`、`--deadline-ms`、`--experience <isolated|檔案>`、`--product`、`--crate-cache`、`--dep-cache`、`--dep-proxy`、`--dep-timeout-ms`、`--allow-fake-ip-proxy`。
- `Ctrl-C` 或 `SIGTERM` 會停止所有會話與 job，並照常寫出結果。
- 執行期間每 5 分鐘向 stderr 寫一行 `[progress]` 精簡進展（best-effort）；stdout 只輸出最終結果 JSON。`prepare` 階段與不滿 5 分鐘的 run 沒有進展行，預設 profile（`wallClockMs` 300000）最多在截止瞬間出現一行。stderr 為管道且讀端停滯時，在途寫入可能延後行程退出，不影響結果；終端機輸出被暫停（如 Ctrl-S）時，寫入會同步阻塞整個行程直到恢復輸出。
- 裁判只能由程式傳入 `launch({ completionJudges })`；從命令列啟動時沒有裁判，提交只會記為 `candidate_only`。
- run 資料預設放在 `~/.ctf-agent/runs/<run id>/`，不能放在倉庫裡。

## 查看一次執行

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
