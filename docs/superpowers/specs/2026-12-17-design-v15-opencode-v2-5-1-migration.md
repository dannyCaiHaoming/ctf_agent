# V15：OpenCode Runtime 遷移至 v2.5.1（方案 B）

狀態（2026-12-17）：已實作並通過 L1 無模型確定性驗收與 L2 真實 OpenCode v2.5.1 無模型探針（12/12）；真實模型解題行為尚未實測

> 目標版本：OpenCode `v2.5.1`（`@opencode/client@2.5.1`、`@opencode/plugin@2.5.1`、`effect@4.1.0`）。
> 本規格對應實作 Dispatch 1、Dispatch 2、Dispatch 3A 與 Dispatch 3B；所有驗證均為無模型確定性契約測試或本機 loopback mock 探針，未呼叫任何真實模型，亦未啟動題目容器。

## 背景與範圍

本輪將解題 harness 所承載的 OpenCode Runtime 由 `1.19.3` 遷移至 `2.5.1`（方案 B），維持薄控制層與宿主權威邊界，不自建 provider 求解循環、JSON 動作協議或 Agent 框架。

範圍包含：依賴版本鎖定、OpenCode Bridge 的 v2 設定載入／校驗／翻譯與公開 client 適配器、插件改寫為原生 v2 `Plugin.define` 與 Effect `Schema`、Launcher／`ControlService`／Episode Learning 的 v2 介面接線、產品資產與範例設定遷移、全量契約測試遷移、L2 真實引擎 loopback mock 探針，以及文件同步。

明確不做：不修改 `docker/tool-image/Dockerfile` 或重建 `ctf-tool-image:dev`；不引入 `@opencode/sdk` 或 `@opencode/core`；不啟動任何題目 Docker 容器或真實模型求解 run；不調高 `docs-lint`、`repo-boundaries`、角色位元組或插件描述位元組基線。

## 實測差異矩陣（1.19.3 → v2.5.1）

| 層面 | 1.19.3（遷移前） | v2.5.1（已離線實測） | 影響模組 |
| --- | --- | --- | --- |
| NPM 套件 | `@opencode-ai/plugin@1.19.0`、`@opencode-ai/sdk@1.19.0` | `@opencode/plugin@2.5.1`、`@opencode/client@2.5.1`、`effect@4.1.0` | `package.json`、`repo-boundaries.test.ts` |
| `--version` 與 `serve` | `1.19.3`；`--log-level=ERROR`；`opencode server listening on ...` | `opencode v2.5.1`；小寫 `--log-level=error`；`server listening on ...` | `packages/opencode-bridge/src/server.ts` |
| 環境隔離 | `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER` 等舊變數 | `OPENCODE_DISABLE_FILEWATCHER=true`；其餘由原生欄位與 `policies` 控制 | `packages/opencode-bridge/src/server.ts` |
| HTTP API | `/session/*`、`/agent`、`/skill` | `/api/session/*`（含 `/prompt`、`/synthetic`、`/interrupt`、`/active`、`/inbox`、`/message?order=asc`）、`/api/agent`、`/api/skill`、`/api/plugin` | `packages/opencode-bridge/src/v2-client.ts` |
| 設定 Schema（`additionalProperties: false`） | `permission`、`agent`、`provider`、`plugin`、`autoupdate`、`snapshot`、`compaction.prune`、`small_model`、`enabled_providers`、`disabled_providers`、`mcp: {}` | `permissions: Permission.Rule[]`、`agents`、`providers`（`package`、`settings`、`compatibility`、`capabilities.reasoning: { supported }`）、`plugins: [{ package, options }]`、`update: "disable"`、`snapshots: false`、`websearch: false`、`compaction: { auto: false }`、`skills: [dir]`、`policies` | `v2-config.ts`、`launch.ts`、`episode-learning.ts`、`product/opencode/opencode.json`、`config/opencode.*.example.json` |
| 插件載入 | 單檔 `entry.ts` 加 `node_modules` symlink | 目錄套件（`apps/opencode-plugin/package.json` 的 `exports: { ".": "./src/entry.ts" }`）；OpenCode 宿主直接注入 `effect` 與 `@opencode/plugin` | `apps/opencode-plugin/package.json`、`server.ts` |
| 插件鉤子與參數 | `tool`、`event`、`chat.message`、`chat.params`、`messages.transform`、`session.compacting`、`tool.execute.before/after` | `Plugin.define({ id, setup(ctx) })`：`ctx.tool.transform`（Effect `Schema`）、`ctx.tool.hook('execute.before'/'execute.after')`、`ctx.session.hook('prompt'/'context'/'compaction'/'retry'/'title'/'generate')`、`ctx.event.subscribe()` | `apps/opencode-plugin/src/index.ts` |
| 內建工具 | `task`（`subagent_type`、`task_id`、`background`、`metadata.sessionId`）、`read`（`filePath`）、`skill`（`name`） | `subagent`（永遠背景：`agent`、`sessionID`、`description`、`prompt`、`result.output.sessionID`）、`read`（`path`）、`skill`（`id`） | `control-service.ts`、插件、產品設定、`coordinator.md` |
| 背景通知與圖片 | `user` 訊息（`synthetic: true`）觸發 `chat.message`；`attachments: [{ url, mime, filename }]` | `synthetic` 收件匣訊息（不觸發 `prompt` hook，於 `context` hook 經 `ctx.session.context()` 取得 canonical `Session.Message.Synthetic.id`）；`result.content` 含 `{ type: 'file', uri, mime, name }` | 插件、`control-service.ts` |
| 重試與串流 | 503 重試無 `statusCode`；工具參數串流無 delta | `session.hook('retry')` 直接提供 `error.status`、`error.type`、`decision`；重試重入 `context` hook；`session.tool.input.delta` 實時發送 | 插件、`model-reliability.ts`、`model-reliability-check.mts` |

## 架構不變條件

1. **僅走 OpenCode 公開介面**：以 `opencode serve` 子行程搭配 `@opencode/client@2.5.1`（Promise client）與 `@opencode/plugin@2.5.1`；不引入 `@opencode/sdk` 或 `@opencode/core`，維持行程隔離與免除原生 PTY 依賴。
2. **精確版本鎖定與 fail-closed**：`@opencode/client`、`@opencode/plugin`、`effect` 皆採精確 semver；`OPENCODE_RUNTIME_VERSION = '2.5.1'`；控制失敗、參數超界、未知鍵、插件載入失敗、身分衝突皆 fail-closed。
3. **零基線調高**：不調高 `docs-lint`、`repo-boundaries`、角色位元組上限（`coordinator.md <= 7,800 B`）與插件描述總位元組上限（`11,264 B`／domain-solver `6,800 B`）。
4. **宿主權威與安全邊界**：身份、hash、路徑、預算、憑證遮罩與完成判定全由宿主計算；不動 `AGENTS.md`、`CLAUDE.md`、`docs/local-challenges.md`、`docker/tool-image/Dockerfile` 與 `config/release-profile.eval-*.example.json`。

## 模組改動總覽

- **依賴與倉庫邊界**：移除 `@opencode-ai/plugin`、`@opencode-ai/sdk`；新增精確版本 `@opencode/client@2.5.1`、`@opencode/plugin@2.5.1`、`effect@4.1.0`；保留 `zod@3.23.8` 供 launcher 使用。新增 `apps/opencode-plugin/package.json`，由 `repo-boundaries` 檢查精確版本、subpath exports 與禁止匯入清單。
- **Bridge 設定**：新增 `packages/opencode-bridge/src/v2-config.ts`，實作外部 JSON 解析後的 AST 掃描（含 JSON Unicode 轉義後的 `{file:` 拒絕與憑證 env 引用規則）、頂層白名單、同義鍵衝突拒絕、provider／model 兩層 adapter 白名單、`parseModelRef` 與 `Object.hasOwn` 保留鍵契約、10 組 v1→v2 逐層翻譯、`policies` last-match-wins 排序與 `disabled_providers` 永遠勝出、`whitelist`／`blacklist` 轉為 `disabled: true` 與宿主有效准入集合，以及遞迴嚴格校驗 `assertV2ConfigStrict`。
- **Bridge Client 與啟動**：新增 `packages/opencode-bridge/src/v2-client.ts`（`@opencode/client@2.5.1` 適配器、分頁安全契約 `paginateAll`、session 訊息正規化 `normalizeV2Messages`／錯誤正規化、`prompt`／`synthetic` 分流、per-session 序列化切換與冪等 `messageID`、`abort` 的 `interrupted` 語義與 inbox 檢查、`session.status` 的 `busy` 映射）；`server.ts` 鎖定 `2.5.1`、改用小寫 log level 與 `OPENCODE_DISABLE_FILEWATCHER`，並加入插件就緒檢查與失敗分類。
- **插件**：`apps/opencode-plugin/src/index.ts` 改為 `Plugin.define({ id, setup })` 與 `createCtfAgentController` 純核心控制器；33 個受管工具以 Effect `Schema` 定義，3 個頂層嚴格工具與全部巢狀嚴格物件以 `strictStruct` 保留未知鍵並於解碼與 `execute.before` 兩層 fail-closed 拒絕；實作 prompt／context／compaction／retry／title／generate 鉤子、事件訂閱、遲到事件雙重隔離、合成背景通知的 canonical `synthetic` 驗證與冪等投影，以及 `workspace.view` 檔案內容映射。
- **Launcher 與 ControlService**：`launch.ts` 以 `toV2ServerConfig` 產出嚴格 v2 設定、注入插件／skills／skill policies，並以 `configDigest` 剝除 `plugin`／`plugins` 與正規化 skills 路徑；`control-service.ts` 移除舊 SDK 匯入，新增 `normalizeNativeToolArgs` 處理 `subagent`／`task`／`read`／`skill` 同義鍵衝突、`toolAfter` 雙拼寫辨識與衝突拒絕、pre-`tool.after` 四項 server-side 事實綁定、`task.event` 覆蓋續接 `running` 失敗、`receiveCompletion` 與 `chat.message` 的同 ID 重放快取、`wakeParent` 改送 v2 `<background-result kind="subagent">`，並接線 `effectiveAllowedModels` 於 `model.call` 准入。
- **Episode Learning**：`episode-learning.ts` 以 `learningServerConfig` 建構原生 v2 學習設定（`tools: []`、全禁 skill、不繼承求解角色與產品資產、僅啟用 `reference`）；學習 RPC `model.call` 回傳正整數 `admitNo: 1`；`modelOutputLimit` 支援 `providers`／`provider`、含 `/` 模型與 `#variant`；全零中止佔位維持 `unavailable` 且不退還預留；`normalizeV2Messages` 覆蓋 R2-02 兩種 `idle` 終態投影。
- **產品資產與範例設定**：`product/opencode/opencode.json` 遷移為原生 v2.5.1 嚴格設定（含 `permissions`、`agents`、`disabled: true`、僅 `coordinator` 持有 `subagent` allow）；`coordinator.md` 更新分派工具為 `subagent` 並維持位元組上限；4 份 `config/opencode.*.example.json` 遷移為 `providers`／`settings`／`policies`，`tests/manual/alibaba-batch-config.py` 同時支援 `providers`／`provider` 與 `settings`／`options`。
- **測試**：新增共用 v2 插件測試輔助 `tests/contract/helpers/v2-plugin-test-harness.ts`，遷移全部既有契約測試與 8 支手動腳本；新增 `tests/contract/v15-opencode-v2-migration.test.ts` 覆蓋驗收矩陣分組 1–12 及 L2／覆核回歸共 90 項；更新 `tests/manual/model-reliability-check.mts` 為 v2.5.1 原生設定、嚴格 `provider_error` 503 斷言、v2 `subagent`／背景通知腳本，以及 4 項 SF-06 引擎行為探針。

## 審計閉環

本規格由 Codex GPT 6.3 Astra High 進行 r1–r5 設計審計；r4 殘留的 R2-01 同源核驗、R2-02 雙情形閉環、R2-04 水位推進與無序號事件隔離、SF-02 分頁嚴格檢查於 r5 完成閉環並取得 `APPROVED`。實作後之契約測試、L1 無模型確定性驗收與 L2 loopback mock 探針依本規格第 4 節執行並如實記錄於下方驗證表。

## 實作分工與回退紀錄

- **Dispatch 1、Dispatch 2、Dispatch 3A**：由 Claude Opus 5.5 High 完成，涵蓋依賴與倉庫邊界、Bridge、插件、Launcher、`ControlService`、Episode Learning、產品資產、範例設定、全量 119 檔既有契約測試與 8 支手動腳本遷移；完成後 `npx tsc --noEmit` 為 0 錯誤。
- **回退紀錄**：Claude Opus 5.5 High 於 Dispatch 3A 後觸及 API 5 小時速率上限，依 `docs/multi-model-arch-dev-workflow.md` §3.2 回退流程改由 OpenCode DeepSeek V4.1 Flash Max 完成 **Dispatch 3B**，範圍嚴格限於 7 個檔案：`tests/contract/v15-opencode-v2-migration.test.ts`、`tests/manual/model-reliability-check.mts`、本規格，以及 `docs/superpowers/README.md`、`docs/multi-model-solving-workflow.md`、`README.md`、`config/README.md`。Dispatch 3B 未修改任何生產程式碼或設定範例。

## L1＋L2 驗證結果表

| 檢查 | 結果 | 備註 |
| --- | --- | --- |
| `npm run typecheck` | 通過（0 錯誤） | 全倉庫 TypeScript 型別檢查 |
| `npm run build` | 通過（exit 0） | 產出 `dist/` |
| `npm test` | 通過（120 檔／2,136 項） | 含新增 `v15-opencode-v2-migration.test.ts`（90 項）、`docs-lint` 與 `repo-boundaries`，零基線調高 |
| `python3 -B -I tests/manual/post-fix-verify.py --self-test` | 通過（`self-test ok`） | 離線核對腳本自檢 |
| `python3 -m py_compile tests/manual/alibaba-batch-config.py` | 通過（exit 0） | 批次設定腳本語法檢查 |
| L2 `model-reliability-check.mts`（真實 OpenCode v2.5.1，loopback mock，0 真實模型 token） | **通過（12/12）** | 修復下方 4 項 L2 實測揭露缺陷後全數通過：7 一般可靠度場景（含 `provider_error` 嚴格斷言 `httpStatusCode === 503`）＋`background_child_isolation`（`subagent`＋原生 `interrupted`／宿主喚醒配對）＋4 項 SF-06 引擎探針，0 殘留 socket、0 殘留行程 |
| 真實模型解題行為 | **尚未實測** | 本輪僅執行無模型 L1 與 loopback mock L2；任何模型遵循、解題率或成本收益均未驗證 |

### L2 實測揭露並已修復之 4 項生產碼缺陷

1. **插件入口解析（已修補）**：根目錄 `tsconfig.json` 將 `@ctf/opencode-plugin` 映射到 `apps/opencode-plugin/src/index.ts`；已於 `apps/opencode-plugin/src/index.ts` 補上 `export default pluginModule`，使 OpenCode v2.5.1 無論由 `package.json` `exports` 或 `tsconfig` 路徑解析皆可載入預設插件定義。
2. **訊息分頁游標與排序（已修補）**：OpenCode v2.5.1 拒絕同時帶 `order` 與 `cursor`（`InvalidCursorError: Cursor cannot be combined with order`）；`packages/opencode-bridge/src/v2-client.ts` 的 `session.messages` 改為僅首頁（`cursor === undefined`）帶 `order: 'asc'`，後續頁僅傳 `cursor`。
3. **串流閒置錯誤帶 `status: 200`（已修補）**：OpenCode v2.5.1 對已收 200 標頭後 SSE 閒置中止的重試／錯誤回報帶有 `status: 200`；`apps/launcher/src/model-reliability.ts` 的 `timingReason` 改為僅允許 `httpStatusCode === null || 200` 在達到實際時間門檻（短時限容差封頂）或該次嘗試具明確超時訊號時重分類為 `model_stream_stalled`／`model_request_timeout`，1xx／3xx／4xx／5xx 與非超時網路重設皆維持 `provider_error`。
4. **背景隔離喚醒與原生取消通知並存（已修補）**：背景 `subagent` 被宿主中止後，OpenCode v2.5.1 會原生向父會話收件匣送出 `state="interrupted"` 合成通知，與宿主 `wakeStoppedChildParent` 的 `state="error"` 合成喚醒並存；已改由 `wakeStoppedChildParent` 預先固定並記錄 `isolationWakeMessageID`，`ControlService.receiveCompletion` 對同一 `localStop` 執行容許至多一則配對的非完成 companion 通知而不重派或誤拒，第三則或 `completed` 通知仍維持 `duplicate completion` 拒載。

上述 4 項均已於 `tests/contract/v15-opencode-v2-migration.test.ts`（Group 13）補齊無模型回歸測試，並重跑 L2 實測通過 **12/12**。
