---
spec_schema_version: 1
id: host-environment-adapter
title: "宿主環境 Adapter（mac-docker／windows-cage／windows-native）"
domain: launcher
status: active
depends_on:
  - independent-challenge-runs
  - probes-and-compaction-hardening
code_refs:
  - apps/launcher/src/host-env.ts
  - apps/launcher/src/launch.ts
  - apps/launcher/src/prepare.ts
  - apps/launcher/src/batch.ts
  - apps/launcher/src/run.ts
  - apps/launcher/src/job-tools.ts
  - apps/launcher/src/tool-image.ts
  - apps/launcher/src/crate-prefetch.ts
  - apps/launcher/src/dep-prefetch.ts
  - apps/launcher/src/dep-prefetch/archive.ts
  - apps/launcher/src/dep-prefetch/runtimes.ts
  - apps/launcher/src/dep-prefetch/types.ts
  - apps/launcher/src/prefetch-cli.ts
test_refs:
  - tests/tools/host-env.test.ts
  - tests/tools/jobs.test.ts
  - tests/agent/batch-cli.test.ts
  - tests/agent/limits.test.ts
  - tests/helpers/run.ts
implementation: integrated
verification: partial
created_at: "2027-01-01T16:30:00+09:00"
updated_at: "2027-01-01T16:42:00+09:00"
---

# 宿主環境 Adapter（mac-docker／windows-cage／windows-native）

**實作基準：`fa3ff425`（分支 `feat/host-env-adapter`，含 B1／B2 修正）。獨立審計狀態：實作後獨立審計 `BLOCK`（B1／B2）→ 修正 → 差異確認 `APPROVE`；B1／B2 已核銷；`verification: partial`。**

本文件記錄 launcher 宿主環境適配層（`HostEnvironment`）的長期能力設計與現況實碼對應。承接[跨題批次執行與單題 Run 生命週期隔離](independent-challenge-runs.md)與[Probes 並發修復與壓縮保真／配速加固](probes-and-compaction-hardening.md)的單題／批次準備與容器 job 執行架構。離線測試與 macOS 本地 Docker smoke 通過**不代表** Windows 原生真機、`windows-cage` 實際 cage 環境或真實求解效果已驗證。

---

## 1. 使用者原句、背景與設計目標

### 1.1 使用者原句與需求

> 用多模型协作流程，看看这次修改是否有问题，补一下design文档

本次能力需求（整合既有開發背景與實作目標）：

- 提供一鍵切換的宿主環境設定，涵蓋 `mac-docker`、`windows-cage`（Windows+cage 內的 Linux／POSIX 環境）、`linux-docker` 與 `windows-native`。
- 支援在 macOS（含 Apple Silicon + Docker Desktop）本地開發與調試，並為後續 Windows 原生（Windows + Docker Desktop）運行建立宿主側路徑映射、行程終止與 host job 禁用規則。
- 完整保留既有 Linux 與 Windows+cage 的執行行為，不改動容器內的 Linux 工具環境與安全邊界。

### 1.2 問題背景

在 commit `fa3ff425` 之前，launcher 假設宿主環境一律為 Linux／POSIX，導致跨宿主平台時存在以下耦合與缺口：

1. **Docker 呼叫與架構參數散落**：`tool-image.ts`、`job-tools.ts`、`crate-prefetch.ts`、`dep-prefetch.ts`、`dep-prefetch/archive.ts` 與 `prefetch-cli.ts` 各自硬寫 `'docker'`、宿主 `uid:gid` 與掛載格式，缺乏統一的宿主環境抽象層。
2. **宿主與容器路徑強制相同**：`ToolContainers.start()` 與 `JobManager` 假設宿主路徑可直接作為容器內 `-w` 與 `CTF_WORK`／`CTF_MATERIALS`／`CTF_PUBLISHED`／`CTF_CALLBACKS` 路徑；在 Windows 原生（`C:\...` 或 `\\server\share\...`）下無法對應容器內 Linux POSIX 路徑。
3. **行程群組終止綁死 POSIX**：`JobManager` 直接使用 `process.kill(-pid, signal)` 與 `process.kill(-pid, 0)`，在 Windows 原生不適用。
4. **缺少宿主環境與 host job 兼容性防呆**：Windows 原生沒有 Linux argv 環境可供 `--allow-host-jobs` 直接執行，先前未在準備階段或執行階段依宿主環境明確拒絕；也未驗證所選環境 profile 與實際 `process.platform` 是否一致。
5. **macOS 與 Node 26 測試環境差異**：macOS 暫存路徑存在 `/var` → `/private/var` 符號連結且不含原生 `setsid` 指令；Node 26 的 `fetch` 內部使用 v2 handler（`onResponseError`）且 `tsx` 會輸出 `DEP0205` deprecation warning。

### 1.3 設計目標與分級說明

- **集中平台差異**：將所有宿主平台差異（docker 指令、容器 `--platform`、`--user`、容器路徑映射、掛載參數、行程群組訊號與 host job 支援度）收斂至單一模組 `apps/launcher/src/host-env.ts`。
- **明確防呆（fail-closed）**：profile 與當前 `process.platform` 不符、環境變數覆寫格式不合法，或在 Windows 原生啟用 `--allow-host-jobs` 時，一律以 `Blocked`（`blocked_configuration`）或 `JobRefused` 拒絕，不靜默降級。
- **零安全邊界擴張**：依[多模型開發工作流手冊](../../../multi-model-arch-dev-workflow.md) §2.1 核對，本次不新增或放寬工具、網路、沙箱、權限或預算（`boundaryChange: no`）；但改動觸及敏感 B 級路徑（`launch.ts`、`prepare.ts`、`batch.ts`、`run.ts`、`job-tools.ts`）與既有測試調整，依手冊須接受獨立審計（實作後獨立審計結論為 `BLOCK`（B1／B2），修正後經差異確認為 `APPROVE` 並已核銷 B1／B2，見 §9）。

---

## 2. 不可破壞的架構不變條件

1. **容器內固定為 Linux**：容器內執行環境（`/bin/sh`、`/usr/bin/env -i`、`/usr/bin/setsid`、`CONTAINER_PROLOGUE`、`TOOL_IMAGE_PATH` 與所有容器內 Python／shell 腳本）完全不變。
2. **掛載與容器安全護欄不變**：
   - `workDir` 為唯一可寫掛載；`materialsDir`、`publishedDir`、`callbacksDir` 與所有 prefetch mounts 一律維持唯讀（`:ro`）。
   - `ToolContainers` 仍強制套用 `--init`、`--network none`（除非明確覆寫）、`--cap-drop ALL`、`--security-opt no-new-privileges` 與 `DEFAULT_CONTAINER_LIMITS`。
   - prefetch 掃描與解壓容器維持 `--rm --network none --cap-drop ALL --security-opt no-new-privileges`。
3. **Host 計算與驗證，模型不做平台判斷**：`hostEnv` 只能由 CLI `--host-env`、環境變數 `CTF_HOST_ENV` 或程式選項傳入，並在 host 側由 `resolveHostEnvironment()` 解析與校驗。模型不得查詢、修改或決定宿主平台、docker 執行檔、容器 `--platform` 或 `--user`。
4. **Pi 公開 SDK／extension 邊界與預算契約不變**：不改動模型呼叫迴圈、工具集合、預算上限、批次靜態分配、獨立驗證與可信提交語義。
5. **憑證隔離不變**：`JobManager.childEnv()` 仍只傳遞白名單環境變數（`PATH`、`HOME`、`TMPDIR`、`LANG`、`CTF_WORK`、`CTF_MATERIALS`、`CTF_PUBLISHED`、可選 `CTF_CALLBACKS` 與受過濾的 `extraEnv`）；容器模式僅將其中的目錄值改為容器內路徑，控制憑證與宿主 `PATH` 永不進入容器。

---

## 3. `HostEnvironment` 介面與 Profile 對照表

### 3.1 公開型別與函式（`apps/launcher/src/host-env.ts`）

```ts
export type HostEnvName =
  | 'mac-docker'
  | 'linux-docker'
  | 'windows-cage'
  | 'windows-native';

export const HOST_ENV_NAMES: readonly HostEnvName[] = [
  'mac-docker',
  'linux-docker',
  'windows-cage',
  'windows-native'
];

export type HostPathStyle = 'posix' | 'win32';

export interface HostEnvironmentContext {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  gid?: number;
}

export function windowsContainerPath(hostPath: string): string;

export class HostEnvironment {
  readonly name: HostEnvName;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly docker: string;
  readonly containerPlatform: string | undefined;
  readonly containerUser: string | undefined;
  readonly supportsHostJobs: boolean;
  readonly pathStyle: HostPathStyle;

  containerPlatformArgs(): readonly string[];
  containerPath(hostPath: string): string;
  mountArgs(source: string, target: string, readOnly?: boolean): string[];
  signalGroup(pid: number, signal: NodeJS.Signals): void;
  groupAlive(pid: number): boolean;
}

export function resolveHostEnvironment(
  selection?: string,
  context?: HostEnvironmentContext
): HostEnvironment;

export function assertHostJobsAllowed(
  hostEnv: HostEnvironment,
  allowHostJobs: boolean | undefined
): void;
```

### 3.2 Profile 對照表

| Profile | 接受別名（不分大小寫） | `platform` 要求 | `docker` | `containerPlatform` 預設 | `containerUser` 預設 | `pathStyle` 與 `containerPath()` | `mountArgs(src, dst, ro)` | `signalGroup` ／ `groupAlive` | `supportsHostJobs` |
|---|---|---|---|---|---|---|---|---|---|
| `mac-docker` | `mac-docker`, `macos-docker`, `darwin` | `darwin` | `CTF_DOCKER` 或 `'docker'` | `undefined`（可由 `CTF_CONTAINER_PLATFORM` 覆寫） | `${uid}:${gid}`（無則 `'1000:1000'`；可由 `CTF_CONTAINER_USER` 覆寫） | `posix`：原樣回傳宿主路徑 | `['-v', `${src}:${dst}${ro ? ':ro' : ''}`]` | `process.kill(-pid, signal)` ／ `process.kill(-pid, 0)` | `true` |
| `linux-docker` | `linux-docker`, `linux` | `linux` | `CTF_DOCKER` 或 `'docker'` | `undefined`（可由 `CTF_CONTAINER_PLATFORM` 覆寫） | `${uid}:${gid}`（無則 `'1000:1000'`；可由 `CTF_CONTAINER_USER` 覆寫） | `posix`：原樣回傳宿主路徑 | `['-v', `${src}:${dst}${ro ? ':ro' : ''}`]` | `process.kill(-pid, signal)` ／ `process.kill(-pid, 0)` | `true` |
| `windows-cage` | `windows-cage`, `cage`, `windows+cage` | `linux`（cage 內 Node 為 Linux） | `CTF_DOCKER` 或 `'docker'` | `undefined`（可由 `CTF_CONTAINER_PLATFORM` 覆寫） | `${uid}:${gid}`（無則 `'1000:1000'`；可由 `CTF_CONTAINER_USER` 覆寫） | `posix`：原樣回傳宿主路徑 | `['-v', `${src}:${dst}${ro ? ':ro' : ''}`]` | `process.kill(-pid, signal)` ／ `process.kill(-pid, 0)` | `true` |
| `windows-native` | `windows-native`, `win32` | `win32` | `CTF_DOCKER` 或 `'docker'` | `undefined`（可由 `CTF_CONTAINER_PLATFORM` 覆寫） | `'1000:1000'`（可由 `CTF_CONTAINER_USER` 覆寫） | `win32`：`windowsContainerPath()` 映射至 `/ctf-host/…` | `['-v', `${src}:${dst}${ro ? ':ro' : ''}`]`（宿主原樣、容器用映射目標） | `execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' })` ／ `process.kill(pid, 0)` | `false` |

### 3.3 方法行為細則

- **`containerPlatformArgs()`**：當 `containerPlatform` 有值時回傳 `['--platform', containerPlatform]`，否則回傳 `[]`。
- **`containerPath(hostPath)`**：`posix` 直接回傳 `hostPath`；`win32` 轉交 `windowsContainerPath(hostPath)`。
- **`mountArgs(source, target, readOnly = false)`**：宿主側 `source` 原樣交給 Docker CLI，容器端 `target` 由呼叫方傳入 `containerPath()` 結果或固定容器掛載點（如 `/cache`、`/out`），唯讀時附加 `:ro`。
- **`signalGroup(pid, signal)`**：`win32` 呼叫 `execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })` 並忽略已結束錯誤；`posix` 呼叫 `process.kill(-pid, signal)` 並忽略已結束錯誤。
- **`groupAlive(pid)`**：`win32` 透過 `process.kill(pid, 0)` 檢查主行程（`EPERM` 視為存活）；`posix` 透過 `process.kill(-pid, 0)` 檢查整個行程群組（`EPERM` 視為存活）。

---

## 4. CLI、環境變數覆寫與接線範圍

### 4.1 選擇優先序與驗證規則

`resolveHostEnvironment(selection, context)` 的解析順序為：

1. **顯式參數**：CLI `--host-env <profile>`（映射到 `LaunchOptions.hostEnv`／`BatchOptions.hostEnv`／`PrefetchCliOptions.hostEnv`）。
2. **環境變數**：`CTF_HOST_ENV`。
3. **預設值 `'auto'`**：依 `process.platform` 自動對應：
   - `darwin` → `mac-docker`
   - `linux` → `linux-docker`
   - `win32` → `windows-native`
   - 其他平台 → 拋出 `Blocked('unsupported host platform: ...')`

防呆拒絕條件（一律拋出 `Blocked`；`launch.ts` 單題／批次 CLI 映射為退出碼 `2`，`prefetch-cli.ts` 在平台不符等配置拒絕時退出碼為 `1`）：

- 經 `trim()` 後為空字串 → `Blocked('empty host environment selection')`。
- 不在 `ALIASES` 與 `'auto'` 之內 → `Blocked('unknown host environment: ...')`。
- 所選 profile 要求的平台與當前 `platform` 不一致（例如在 `darwin` 或 `win32` 指定 `windows-cage`，或在 `linux` 指定 `mac-docker`）→ `Blocked('host environment <name> requires platform <expected>, current platform is <actual>')`。

### 4.2 環境變數覆寫

| 環境變數 | 作用 | 格式校驗與空值語義 |
|---|---|---|
| `CTF_DOCKER` | 覆寫 docker 執行檔路徑或指令名稱 | `trim()` 後非空採用；空或未設時退回 `'docker'` |
| `CTF_CONTAINER_PLATFORM` | 覆寫 `HostEnvironment.containerPlatform`（例如 `linux/amd64`、`linux/arm64`） | 未設沿用 profile 預設；空字串設為 `undefined`（不傳 `--platform`）；非空須符合 `/^[a-z0-9]+\/[a-z0-9_-]+$/i`，否則拋 `Blocked` |
| `CTF_CONTAINER_USER` | 覆寫 `HostEnvironment.containerUser`（例如 `0:0`、`1000:1000`） | 未設或經 `trim()` 後為空字串時視為未設定，沿用 profile 預設，不省略 `--user`；非空須符合 `/^\d+:\d+$/`，否則拋 `Blocked`（已由審計 B1 指出並修正，見 §7.2 與 §9） |

### 4.3 接線架構與逐檔職責

```mermaid
flowchart TD
    CLI["launch.ts / prefetch-cli.ts<br/>(--host-env)"] --> RESOLVE["host-env.ts<br/>resolveHostEnvironment()"]
    ENV["CTF_HOST_ENV / CTF_DOCKER /<br/>CTF_CONTAINER_PLATFORM / CTF_CONTAINER_USER"] --> RESOLVE

    RESOLVE --> PREP["prepare.ts<br/>assertDeployment / loadSharedAssets / prepare"]
    RESOLVE --> BATCH["batch.ts<br/>launchBatch preflight"]
    RESOLVE --> PCLI["prefetch-cli.ts<br/>runPrefetchCli"]

    PREP --> IMG["tool-image.ts<br/>inspectToolImage"]
    PREP --> CRATE["crate-prefetch.ts<br/>findLockfiles / prefetchCrates"]
    PREP --> DEP["dep-prefetch.ts<br/>prefetchDeps"]
    DEP --> ARCH["dep-prefetch/archive.ts<br/>findDepsMaterials / safeUnpackInContainer"]
    DEP --> RT["dep-prefetch/runtimes.ts<br/>prefetchRuntimes"]

    PREP --> RUN["run.ts<br/>executeSingleRun (trace run.start)"]
    RUN --> TC["job-tools.ts<br/>ToolContainers"]
    RUN --> JM["job-tools.ts<br/>JobManager"]

    PCLI --> IMG
    PCLI --> DEP
```

| 檔案 | 職責與 `fa3ff425` 改動摘要 |
|---|---|
| `apps/launcher/src/host-env.ts` | 新增核心模組：定義 `HostEnvName`、`HostPathStyle`、`HostEnvironment`、`windowsContainerPath()`、`resolveHostEnvironment()`、`assertHostJobsAllowed()` 與環境變數校驗 |
| `apps/launcher/src/launch.ts` | `LaunchOptions` 新增 `hostEnv?: string`；`VALUE_FLAGS` 新增 `'host-env': 'hostEnv'`（單題與 `--batch` 共用解析） |
| `apps/launcher/src/batch.ts` | `launchBatch()` 在純計算 preflight 階段先解析 `hostEnv`，並傳入 `assertDeployment(profile, deployment, options, hostEnv)` 以在建目錄與查映像前拒絕不相容組合 |
| `apps/launcher/src/prepare.ts` | `PreparedRun` 與 `SharedReadOnlyAssets` 新增 `hostEnv: HostEnvironment`；`assertDeployment()` 呼叫 `assertHostJobsAllowed()`；`prepare()`、`loadSharedAssets()`、`completeAssets()`、`prepareToolImage()` 與 `assemble()` 全鏈傳遞 `hostEnv` 至映像檢查、crate/dep prefetch 與各子 Run |
| `apps/launcher/src/run.ts` | 將 `prepared.hostEnv` 注入 `ToolContainers` 與 `JobManager`；於 `trace.event('run.start', ...)` 記錄 `hostEnv: prepared.hostEnv.name`（封閉列舉名稱） |
| `apps/launcher/src/job-tools.ts` | `JobContainers`、`ToolContainers` 與 `JobManager` 接收可選 `hostEnv`；`ToolContainers.start()` 使用 `hostEnv.docker`、`containerPlatformArgs()`、`containerUser`、`containerPath()` 與 `mountArgs()`；`JobManager` 在單一 `argv` 與 `runProbes` 路徑拒絕不支援的 host job，容器模式以 `containerPath()` 產生 `docker exec -w` 與 `childEnv()`，並以 `hostEnv.signalGroup()`／`groupAlive()` 回收行程群組 |
| `apps/launcher/src/tool-image.ts` | `inspectToolImage(image, hostEnv?)` 使用 `hostEnv?.docker ?? 'docker'` 與 `hostEnv?.containerPlatformArgs()` 檢查映像與讀取 `TOOL_INVENTORY_PATH` |
| `apps/launcher/src/crate-prefetch.ts` | `PrefetchOptions` 新增 `hostEnv?`；`findLockfiles()` 與 `prefetchCrates()` 傳遞 `hostEnv.docker`、`containerPlatformArgs()`、`containerUser` 與 `mountArgs()` |
| `apps/launcher/src/dep-prefetch/types.ts` | `DepPrefetchOptions` 新增 `hostEnv?: HostEnvironment` |
| `apps/launcher/src/dep-prefetch.ts` | `prefetchDeps()` 讀取 `options.hostEnv`，決定 `docker` 指令並傳遞至 `findDepsMaterials()` 與 `prefetchRuntimes()` |
| `apps/launcher/src/dep-prefetch/archive.ts` | `findDepsMaterials()` 附加 `containerPlatformArgs()`；`safeUnpackInContainer()` 使用 `containerPlatformArgs()`、`containerUser` 與 `mountArgs()` |
| `apps/launcher/src/dep-prefetch/runtimes.ts` | `prefetchRuntimes()` 接收 `hostEnv?` 並透傳給 `safeUnpackInContainer()` |
| `apps/launcher/src/prefetch-cli.ts` | `PrefetchCliOptions` 與 `parsePrefetchArgs()` 支援 `--host-env`；`runPrefetchCli()` 解析 `hostEnv` 並傳給 `inspectToolImage()`、`prefetchDeps()` 與 `verifyMountedRuntime()` |
| `README.md` | 補充「宿主環境」操作說明、profile 對照表、覆寫環境變數、Apple Silicon 建置命令與 Node 24／26 提示 |

---

## 5. 平台專項行為與測試環境適配

### 5.1 Windows-native 路徑映射與 host job 禁用

#### 路徑映射規則（`windowsContainerPath`）

將宿主 Windows 路徑的反斜線統一正規化為 `/`，依下列順序映射到容器內固定前綴 `/ctf-host`：

| 宿主路徑形式 | 範例輸入 | 容器內對應路徑 |
|---|---|---|
| 磁碟機絕對路徑 | `C:\Users\demo\run\work` 或 `D:/data/materials` | `/ctf-host/c/Users/demo/run/work`、`/ctf-host/d/data/materials`（磁碟代號轉小寫） |
| UNC 網路路徑 | `\\server\share\dir` | `/ctf-host/unc/server/share/dir` |
| 已帶前導 `/` 路徑 | `/tmp/demo/work` | `/ctf-host/tmp/demo/work` |
| 其他無前導 `/` 路徑 | `rel/work` | `/ctf-host/rel/work` |

容器側使用範圍：

- `ToolContainers.start()` 將 `workDir`、`materialsDir`、`publishedDir`、`callbacksDir`（若有）的掛載目標改為 `hostEnv.containerPath(...)`；prefetch 的只讀掛載目標本就是固定容器 POSIX 路徑（如 `/opt/ctf-deps/...`），維持原目標。
- `JobManager` 執行 `docker exec` 時，`-w` 使用 `this.containerPath(binding.workDir)`；`childEnv()` 在容器模式將 `HOME`、`TMPDIR`、`CTF_WORK`、`CTF_MATERIALS`、`CTF_PUBLISHED`、`CTF_CALLBACKS` 全數設為對應的容器路徑。

#### Host job 雙重禁止

Windows 原生沒有可與容器等價執行的 Linux argv 宿主環境，因此設兩道防線：

1. **準備期拒絕（`prepare.ts`／`batch.ts`）**：`assertDeployment()` 呼叫 `assertHostJobsAllowed(hostEnv, options.allowHostJobs)`，當 `allowHostJobs === true` 且 `!hostEnv.supportsHostJobs` 時立即拋出 `Blocked('host jobs are not supported in this host environment; use --tool-image')`。
2. **執行期防禦（`job-tools.ts`）**：即使程式化呼叫繞過 `prepare()` 直接建構無容器的 `JobManager({ hostEnv })`，`JobManager.run()` 與 `runProbes()` 在 `!container && !hostEnv.supportsHostJobs` 時也會拋出 `JobRefused('host jobs')`，避免在 Windows 原生誤啟動宿主程序。

### 5.2 macOS Docker Desktop 行為

- **預設不強制 `--platform`**：`mac-docker` 的 `containerPlatform` 預設為 `undefined`（無論 Apple Silicon `arm64` 或 Intel `x64`）。Docker Desktop 執行容器時會依本地映像架構自動選擇原生執行（`linux/arm64`）或模擬執行（`linux/amd64`），避免本地已有 `arm64` 開發映像時因硬塞 `--platform linux/amd64` 而觸發拉取錯誤或不必要的模擬開銷。
- **顯式覆寫**：遇多架構映像或需指定架構時，透過環境變數 `CTF_CONTAINER_PLATFORM=linux/amd64`（或 `linux/arm64`）傳遞 `--platform`。
- **建置工具映像**：目前 `docker/tool-image/Dockerfile` 仍為 `x86_64`-only；在 Apple Silicon 上建置該 Dockerfile 時須由使用者手動指定平台：
  ```bash
  docker build --platform linux/amd64 -t ctf-tool-image:dev docker/tool-image
  ```
  若本地已備有 `arm64` 映像，執行期無須指定 `--platform`。

### 5.3 Node 24／26 相容與 macOS 測試 Helper 調整

倉庫 `.nvmrc` 固定為 Node `24`（`package.json` `engines.node` 為 `>=24`）。在 macOS 與 Node 26.3.0 本地驗證時，為消除測試環境差異做了四處最小適配，**皆限定在 `tests/` 下，不修改任何產品執行期邏輯，也不削弱任何既有斷言或安全保障**：

| 測試檔案 | 調整內容 | 原因與不削弱說明 |
|---|---|---|
| `tests/helpers/run.ts` | `batchFixture()` 對 `temp.tempDir('batch-run-')` 套用 `realpathSync(...)` | macOS 的暫存目錄位於 `/var/folders/...`（符號連結至 `/private/var/folders/...`），產品 `resolveReal()` 會解析真路徑；統一 fixture 基準目錄為真路徑，確保路徑歸屬與隔離斷言一致 |
| `tests/tools/jobs.test.ts` | 新增 `setsidShim(dir)`，僅於 `process.platform === 'darwin'` 時用於 `probes-held-pipe` 與 `statefulDocker` 模擬容器測試 | macOS 宿主沒有 GNU `setsid` 指令；以 Node `spawn(..., { detached: true })` 建立新 session 模擬 `setsid`／`setsid -w`，保留原「子行程脫離行程組後仍持有 pipe」與「容器 prologue pid 檔／`.missing` 回收」測試保障；容器內真實程式碼仍使用 `/usr/bin/setsid` |
| `tests/agent/limits.test.ts` | 中止後傳輸層停下測試相容 `handler.onError`（Node 24）與 `handler.onResponseError`（Node 26 `undici` v2 handler） | Node 26 內建 `fetch` 改採 v2 handler 介面；兩者皆模擬同一事件「傳輸層回報停下」，保留「未回報停下前不可釋放 model slot、回報後只歸還一次」的嚴格斷言 |
| `tests/agent/batch-cli.test.ts` | 子行程 Node 參數前加入 `--disable-warning=DEP0205` | Node 26 載入 `tsx` 時會印出 `DEP0205` deprecation warning 到 `stderr`；測試僅抑制此一 warning，保留 CLI `stderr` 進展行與錯誤輸出格式的全部斷言 |

---

## 6. 驗證紀錄

### 6.1 離線全套檢查（主控實測）

- **基準實作（commit `fa3ff425`）**：
  - **執行環境**：macOS `arm64`、Node `26.3.0`、Docker `29.5.3`。
  - **指令與結果**：`npm run check`（`npm run typecheck && npm run build && vitest run tests/agent tests/tools`）**34 檔 795 項全數通過**。
- **B1／B2 修正後驗證**：
  - **執行環境**：macOS `arm64`、Node `26.3.0`。
  - **指令與結果**：`npm run check`（`npm run typecheck && npm run build && vitest run tests/agent tests/tools`）**34 檔 796 項全數通過**。
  - **新增案例**：於 `tests/tools/host-env.test.ts` 補齊「`CTF_CONTAINER_USER` 空字串仍帶 profile 預設 `--user`」最終 docker 參數案例（覆蓋 `ToolContainers` 與 `safeUnpackInContainer`，分別驗證 `mac-docker` 帶入顯式 `uid:gid` `4242:4343` 與 `windows-native` 帶入 `1000:1000`）。
  - **驗證備註**：驗證期間 `tests/agent/compaction.test.ts` 曾出現一次順序相依失敗（單檔重跑與最終全套均通過，非本次修改範圍）。
- **新增覆蓋（`tests/tools/host-env.test.ts`）**：
  - `auto` 依 `darwin`（`arm64`／`x64`）與 `linux` 解析對應 profile，`mac-docker` 預設不強制 `--platform`。
  - `windows-cage`（含 `cage`／`windows+cage` 別名）要求 `platform: 'linux'`，於 `darwin` 與 `win32` 拋 `Blocked`；`mac-docker` 於 `linux` 拋 `Blocked`。
  - `windows-native` 的磁碟機、UNC、前導斜線與含空白路徑映射、`mountArgs` 格式與 `assertHostJobsAllowed` 拒絕。
  - `CTF_DOCKER`、`CTF_CONTAINER_PLATFORM`、`CTF_CONTAINER_USER` 覆寫、空字串處理與非法值拒絕。
  - `parseLaunchArgs`／`parseCliArgs` 的 `--host-env` 單題／批次解析、缺值拒絕與 `CTF_HOST_ENV` 預設回退。
  - `ToolContainers` 使用 `hostEnv` 產出 `--platform`、`--user` 與 Windows 掛載參數；`CTF_CONTAINER_USER` 空字串時 `ToolContainers` 與 `safeUnpackInContainer` 仍帶 profile 預設 `--user`（`4242:4343` 與 `windows-native` `1000:1000`）；`JobManager` 容器模式使用映射後的 `-w` 與 `CTF_*` 環境變數，以及 Windows 原生無容器時拋 `JobRefused`。

### 6.2 真實 Docker Smoke（主控於 macOS arm64 實測）

主控於上述 macOS `arm64` + Docker Desktop `29.5.3` 環境完成以下離線容器鏈路煙霧驗證（不連線任何題目或真實模型）：

- 以本地 `ctf-tool-image:dev`（`linux/arm64`）執行 `inspectToolImage()` 成功取得 image ID 與工具清單。
- `ToolContainers` 建立與移除容器正常運作。
- `--user 501:20` 與唯讀掛載（`:ro`）在 macOS Docker Desktop 下正常生效。
- 容器內 `setsid` 行程群組建立與回收正常。
- 本地 `linux/amd64` 映像於不傳 `--platform` 情況下可由 Docker Desktop 自動模擬執行。
- 在 macOS 上指定 `--host-env windows-cage`（或 `CTF_HOST_ENV=windows-cage`）正確被 `blocked_configuration` 拒絕。

### 6.3 驗證邊界聲明

> [!IMPORTANT]
> 上述離線 `npm run check` 與 macOS Docker smoke 通過**僅證明工程接線、型別契約與 macOS 本地容器鏈路**，**不代表**：
> 1. Windows 原生真機（Windows + Docker Desktop）的 bind mount、檔案權限、路徑解析或 `taskkill` 行為已驗證。
> 2. `windows-cage` 已在實際 cage 環境內驗證（待驗項包含 cage 內路徑對 Docker daemon 是否可見、`uid` 對應與 bind mount 權限）。
> 3. 任何真實模型呼叫、真實題目求解或端到端解題效果已驗證。

---

## 7. 限制、待驗項與已知實碼觀察

### 7.1 已知限制與待驗項

1. **Windows 原生尚未真機驗證**：`windows-native` 尚未在真實 Windows + Docker Desktop 環境實測（含 Windows 路徑傳入 `docker.exe -v`、磁碟共用權限、`--user 1000:1000` 寫入 `workDir` 的檔案權限、以及 `prefetch-cli`／`crate-prefetch`／`dep-prefetch` 的實際容器掛載）。
2. **`taskkill` 與路徑映射僅有測試覆蓋**：`windowsContainerPath()` 與 `ToolContainers`／`JobManager` 參數組裝由離線單元與 fake-docker 測試覆蓋；`signalGroup()` 呼叫 `taskkill /PID <pid> /T /F` 尚未在 Windows 真機實測。此外，`groupAlive()` 在 `win32` 下以 `process.kill(pid, 0)` 實作，只能探測主行程是否存活，無法像 POSIX `process.kill(-pid, 0)` 一樣探測已脫離但仍存活的孫行程（對容器模式影響受限，因容器內行程回收在 Linux 容器內進行，宿主端 `signalGroup` 僅用於結束本機 `docker exec` client）。
3. **`windows-cage` 需 Linux platform 且尚未在實際 cage 內驗證**：該 profile 專供 Windows+cage 內的 Linux Node 環境使用，於 macOS 或 Windows 原生指定時會被 `blocked_configuration` 拒絕；此外，`windows-cage` 尚未在實際 cage 內實測，待驗項包含 cage 內路徑對 Docker daemon 是否可見、`uid` 對應與 bind mount 權限。
4. **Windows 原生不支援 host job**：`--allow-host-jobs` 在 `windows-native` 一律拒絕，必須透過 `--tool-image` 在 Linux 容器內執行工具。
5. **Windows 原生檔案系統與權限語義差異**：在 Windows 原生環境下，開檔旗標 `O_NOFOLLOW`（用於 `workspace-tools.ts`、`artifact-tools.ts`、`dep-prefetch/files.ts` 等安全讀取路徑）不生效，因此不提供與 POSIX 同等的開檔防符號連結替換保護——開檔前的 `lstat`／`realpath` 檢查仍在，但僅 `artifact-tools.ts` 的 `snapshotFile()` 在讀取後另有路徑與身分複查，`workspace-tools.ts` 與 `dep-prefetch/files.ts` 開檔後僅以 `handle.stat()` 確認為一般檔案；此外，`0600`／`0700` 權限模式不等同 Windows ACL，無法單靠 POSIX mode bits 提供等價的權限隔離。
6. **`defaultInspectArch` 未納入 `CTF_CONTAINER_PLATFORM` 的架構判斷限制**：`dep-prefetch` 的 `defaultInspectArch()`（`apps/launcher/src/dep-prefetch/archive.ts`）直接讀取本地映像的預設 `{{.Os}}/{{.Architecture}}`，不參考 `CTF_CONTAINER_PLATFORM`（`hostEnv.containerPlatform`）；若本地為多架構映像且以 `CTF_CONTAINER_PLATFORM` 指定不同架構執行容器，runtime 預取可能下載到與實際容器架構不符的產物。
7. **Node 26 直接執行 CLI 的警告**：雖然 `npm run check` 在 Node 26.3.0 可通過，但直接以 `npx tsx` 啟動 CLI 時可能多印出 `tsx` 的 `DEP0205` deprecation warning；日常執行仍建議使用 `.nvmrc` 指定的 Node 24。

### 7.2 已知實碼觀察與審計修訂

以下記錄針對 commit `fa3ff425` 核對出的條目；第 1 項已由獨立審計 B1 指出並納入修正，第 2、3 項保留為非阻塞觀察／建議：

1. **`CTF_CONTAINER_USER=""` 空字串最終語義（已由審計 B1 指出並修正）**：原 `fa3ff425` 中 `resolveHostEnvironment()` 將空字串設為 `undefined` 且 `README.md` 寫為「交給映像預設」，但各呼叫端（`ToolContainers.start()`、`prefetchCrates()`、`safeUnpackInContainer()`、`verifyMountedRuntime()`）皆以 `??` 回退至宿主 `uid:gid`（或 `1000:1000`），導致規格、文件與實作不一致。經審計 B1 指出並由主控決議後，最終語義統一為：`CTF_CONTAINER_USER` 經 `trim()` 後為空字串時視為未設定，沿用 profile 預設，不省略 `--user`；程式、測試、`README.md` 與本設計文件已同步修正，並經差異確認核銷（見 §9）。
2. **（非阻塞觀察）掃描階段掛載未經 `hostEnv.mountArgs()`**：`findLockfiles()`（`apps/launcher/src/crate-prefetch.ts`）與 `findDepsMaterials()`（`apps/launcher/src/dep-prefetch/archive.ts`）目前直接組裝 `['-v', `${m.dir}:/m/${i}:ro`]`，未統一呼叫 `hostEnv.mountArgs(m.dir, `/m/${i}`, true)`。現行 `mountArgs()` 輸出與之相同，但若未來針對 Windows 調整掛載參數語法，此兩處可能產生行為分岔。
3. **（非阻塞建議）敏感路徑表同步評估**：`apps/launcher/src/host-env.ts` 承擔容器平台／user 參數、宿主平台防呆與 host job 准入判斷，建議於審計結案時評估是否補列入[多模型開發工作流手冊](../../../multi-model-arch-dev-workflow.md)的敏感 B 級路徑表。

---

## 8. Non-Goals

以下項目明確不納入本設計與本次改動：

1. **不實作 Windows 原生 host job 執行器**：不為 Windows 原生建置 cmd／PowerShell 工具執行或行程樹相容層；Windows 原生統一走 `--tool-image` Linux 容器。
2. **不改寫 `docker/tool-image/Dockerfile` 的 arm64 建置**：不變更現有 x86_64-only Dockerfile 與工具鏈安裝腳本；Apple Silicon 建置時由使用者明確指定 `--platform linux/amd64`。
3. **不新增或放寬工具、權限、網路、沙箱或預算**：維持現有容器隔離參數、唯讀掛載、`--network none` 與所有資源配額不變。
4. **不修改容器內 Linux 腳本與契約**：`CONTAINER_PROLOGUE`、`/usr/bin/setsid`、`TOOL_IMAGE_PATH` 與容器內 prefetch Python 腳本維持純 Linux 實作。
5. **不涵蓋真實求解效果評估或 Windows CI 建置**：Windows 真機驗證與真實模型驗證另行安排並取得對應授權。

---

## 9. 獨立審計與差異確認紀錄

> [!NOTE]
> **目前狀態：實作後獨立審計 `BLOCK`（B1／B2）→ 修正 → 差異確認 `APPROVE`；B1／B2 已核銷；`verification: partial`。**
> 本次為針對 commit `fa3ff425` 的**實作後獨立審計**（無實作前審計紀錄）。初審阻塞項 B1／B2 已完成修正、離線全套檢查與差異確認核銷；未驗證範圍維持 `verification: partial`（見 §6.3 與 §9.2）。

### 9.1 實作後獨立審計

- **審計階段**：實作後獨立審計（無實作前審計紀錄）
- **審計對象**：commit `fa3ff425`（分支 `feat/host-env-adapter`）及本設計文件初版
- **審計模型**：Claude Opus 5.6 High（非作者獨立審計）
- **審計結論**：`BLOCK`（B1／B2）
- **阻塞項與修正摘要**：
  - **B1（`CTF_CONTAINER_USER=""` 語義與實作／文件不一致）**：原實作於空字串時將 `containerUser` 設為 `undefined` 且 `README.md` 標示為「交給映像預設」，但容器呼叫端皆以 `??` 回退至宿主 `uid:gid`（或 `1000:1000`），實際仍傳入 `--user`。**修正摘要**：最終語義定案為「空字串視為未設定，沿用 profile 預設，不省略 `--user`」，同步更新程式、補最終 docker 參數測試，並對齊 `README.md` 與本設計文件（§4.2、§7.2）。
  - **B2（未驗證環境與 Windows 原生差異揭露不足）**：`README.md` 將未經真機驗證的 `windows-native` 與未在實際 cage 內驗證的 `windows-cage` 與已測環境並列而未標示未驗證狀態，且設計文件缺少 `windows-cage` 實機待驗項與 Windows 原生檔案／權限差異說明。**修正摘要**：於 `README.md` 明確標示 `windows-native`（預留、未經真機驗證）與 `windows-cage`（尚未在實際 cage 內驗證）並揭露 Windows 原生 `O_NOFOLLOW` 與權限模式差異；本設計文件同步補齊 §4.1（`launch.ts` 與 `prefetch-cli.ts` 退出碼區分）、§6.3（`windows-cage` 驗證邊界）與 §7.1（`windows-cage` 待驗項、Windows 原生 `O_NOFOLLOW`／ACL 差異及 `defaultInspectArch` 架構判斷限制）。
- **目前狀態**：B1／B2 `fixed`（差異確認 `APPROVE`）

### 9.2 差異確認

- **確認階段**：B1／B2 修正後差異確認
- **確認對象**：B1／B2 修正 diff（程式、測試、`README.md` 與本設計文件）及主控 `npm run check`（34 檔 796 項）驗證證據
- **確認模型**：Claude Opus 5.6 Medium
- **確認結論**：`APPROVE`（B1／B2 均 `fixed`，無新阻塞）
- **核銷紀錄與備註**：
  - B1、B2 均確認 `fixed` 並核銷，無新增阻塞項。
  - 審計者未重跑完整 `npm run check`，沿用主控 34 檔 796 項通過之驗證證據（見 §6.1）。
  - `verification` 維持 `partial`：仍未驗證 Windows 原生真機、實際 `windows-cage` 環境、B1／B2 修正後之真實 Docker 執行與任何真實模型行為。
