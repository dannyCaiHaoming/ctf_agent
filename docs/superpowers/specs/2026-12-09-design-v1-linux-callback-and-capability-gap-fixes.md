# Linux 遷移遺留、回連可達性與求解能力缺口修復設計 v1

**狀態（2026-12-12）：MVP-1 已提交（`9779a02`）並通過無模型確定性驗收（96 檔／1,395 項與離線自檢全綠）；兩支容器手動腳本已在 x86_64 Linux 實跑通過，MVP-2 的 closure 對照已以每組 1 次試跑，其餘實驗待授權。**

總設計依據：[核心設計 v1](2026-10-22-ctf-agent-design-v1.md)、[審計修復與可重現評估基線準備](2026-12-07-design-v1-audit-fixes-and-eval-baseline.md)（本文依其 §1.1 的「外部診斷實碼核驗」方法撰寫）。
設計：主 session，依使用者提供的 ChatGPT 分享分析（`https://chatgpt.com/s/t_6b1968e1d3e48191b6199926967de054`，該分析整合 Gemini 的結論，基於提交 `96da84e`），經 Codex GPT 6.2 Astra High 唯讀審計放行；實現：Claude Opus 5.5 High 依定稿規格實作 MVP-1（無安全攔截回退）；驗收：§5、§7（工作區未提交）。

---

## 1. 背景、目的與限制

### 1.1 背景與外部診斷實碼核驗

外部診斷把工作分為五級：環境遷移遺留與工具完整性、求解流程減負與預算合理化、跨領域知識與工具擴充、模型推理與多 Agent 協作、工具互動摩擦與評估。本節以 HEAD `b7f5ea4` 逐項核對，先分類再設計；分類為「已於近期落地」、「確認成立」、「需校正」、「證據不足」四種。

| 分類 | 項目 | 實碼證據與校正 |
| --- | --- | --- |
| 確認成立（靜態＋本機合成測試） | 批次產生器遷移到 Linux 後未調整 callback 設定 | [alibaba-batch-config.py](../../../tests/manual/alibaba-batch-config.py) L449–457 只覆寫 `profileId`、`opencode`、`challenges`、`budget` 四個預算欄位與 `os`，`deployment.callback` 原樣繼承範本 [release-profile.eval-baseline.example.json](../../../config/release-profile.eval-baseline.example.json) 的 `bindHost`／`advertiseHost`，兩者皆為 `127.0.0.1`；compose override（L476–496）只把題目埠發布到宿主迴圈，沒有 `extra_hosts`，也沒有釘選題目網段。[callback-tools.ts](../../../apps/launcher/src/callback-tools.ts) L328 以 `bindHost` 監聽、L580 回傳 `advertiseHost`；[releaseProfile.ts](../../../apps/cli/src/composition/releaseProfile.ts) L271–277 只在萬用字元綁定或 `remote-competition` 模式要求非萬用字元 `advertiseHost`，迴圈位址可通過載入檢查。專案既有硬前提見[職務工具環境調研](../analysis/2026-11-21-job-tool-environment-survey.md) L117：接收端不能綁迴圈。下方合成測試證實題目容器連不到迴圈位址。**校正**：`os.platform` 在 HEAD 只做型別與必填鍵檢查（`releaseProfile.ts` L117、L134、L143），launcher 沒有消費者；問題實質是 `deployment.callback` 未依容器拓撲產生，改 `os` 欄位本身沒有執行期效果。 |
| 需校正 | 工具映像缺 GDB、radare2、QEMU、CFR、JADX、Binwalk、ExifTool、Foremost、SymPy、Z3、PARI/GP、pwntools、checksec | 本機 `ctf-tool-image:dev`（amd64，依 HEAD 的 [Dockerfile](../../../docker/tool-image/Dockerfile) 建置）的 `/opt/ctf-tools/inventory.json` 顯示上述工具皆為 `installed`：gdb-multiarch 15.1、qemu-x86_64／qemu-i386 8.2.2、radare2 5.5.0、CFR 0.152、JADX 1.5.7、pwntools 4.15.1、binwalk 2.3.3、exiftool、foremost、sympy／gmpy2／z3、gp；`needs_build` 只有 ghidra、dex2jar、smali、sagemath。映像內以非 root、不連網實測：`java`／`javac` 預設 21.0.13.1，Java 8／17／21 三套 amd64 路徑皆可執行。工具清單經 `job.run` 說明與 `inventory.json` 送達模型（[index.ts](../../../apps/opencode-plugin/src/index.ts) L176）。**缺口在知識層（沒有對應 Skill），不在工具層**；「工具能力與知識能力不匹配」的判斷成立，但範圍比外部診斷所寫的窄。 |
| 確認成立（文件層） | Dockerfile 的 AMD64 建置與舊 ARM64 註釋不一致 | [Dockerfile](../../../docker/tool-image/Dockerfile) L3–4 仍寫「Ubuntu ports (arm64)」，L21 註釋寫「keep the base digest multi-arch」，但 L24 `RUST_ARCH=x86_64-unknown-linux-gnu`、L43–44 安裝 `libc6-amd64-cross`／`libc6-i386-cross` 與交叉 gcc、L62–63 寫死 `java-21-openjdk-amd64` 路徑。現行建置只適用 x86_64，產物在本機正常（見上一行）；[inventory.py](../../../docker/tool-image/inventory.py) L5 註釋同樣過時，索引行仍寫「Ubuntu 24.04 ARM64」。 |
| 確認成立（靜態，未實跑） | `tool-image-check.mts` 仍假設 ARM64 主機 | [tool-image-check.mts](../../../tests/manual/tool-image-check.mts) L109 期待原生 gcc 產物 `arch` 為 `aarch64`（x86_64 必失敗）；L122–131 以交叉 gcc 加 qemu 執行 x86 程式；L160–161 標為 emulated；L249–265 以 arm64 為原生、amd64 為模擬啟動 busybox 服務。本輪未執行此腳本（arm64 映像需要 binfmt），實際失敗清單待實跑確認。 |
| 確認成立，數值校正 | 8/8 次 `solver.closure` 由單次執行的模型呼叫上限觸發 | 上限是 `solverClosureAfterModelCalls: 24`（範本值）；[control-service.ts](../../../apps/launcher/src/control-service.ts) L1850–1853 在 `domain-solver` 同一次執行的准入模型呼叫達 24 時進入 closure。外部診斷寫的「調用次數限制 8 次」是把 8 次 closure 誤作上限。停滯觸發（門檻 4，L1973–1983）為 0 次。closure 只拒絕 `http.request`、`http.batch`、`job.run`、`callback.create`（L227–228），其餘工具可用，且為單向直到該次執行交回。[審計修復設計 §4](2026-12-07-design-v1-audit-fixes-and-eval-baseline.md) 記錄 closure 後平均 5.25 次呼叫即交回、每次 closure 探索被拒 0–1 次，當時結論為不加硬停。 |
| 確認成立（有批次記錄） | Job 配額過緊 | `maxToolJobs: 16` 按 run 累計 `admittedJobs`，用盡時回 `job limit; remainingJobs=0`（`control-service.ts` L2283–2289），`remainingJobs` 隨進度摘要送達模型（L366、L1003）。12/08 基線 `MHGA` 與 `speed-web4` 用盡 16（後者同時用盡 120 calls）。放寬是否改變結果沒有驗證。 |
| 已於近期落地 | 已解題仍在 `stop_and_report` 觸發 Critic／候選提醒 | 提交 `4d37883` 已讓宿主綁定 judge 判定已解的題目略過提醒（`control-service.ts` L864–869）。Critic 由 Coordinator 派發，宿主只給非阻斷提醒（L853–858），不是機械式觸發；未審駁回、開放假設、開放問題、Critic 之後新增條目等提醒規則維持。 |
| 已於近期落地 | `method_index` 約 3 KB 已用八成 | 提交 `2350c5b` 將 `METHOD_INDEX_MAX_BYTES` 由 3,072 提為 6,144（[method-index.ts](../../../apps/launcher/src/method-index.ts) L7），並加入完整行、展開題型、精簡行、最小行的分層格式；現行 5 個 Skill 佔 2,456 bytes，約為新上限的四成。題型展開與 `KNOWN_SKILL_CATEGORIES`（含 reverse、pwn、crypto、misc、mobile）已存在。 |
| 確認成立 | Reverse／Misc／Crypto／Pwn 沒有專屬 Skill | `product/skills/` 只有 `python-runtime-diagnosis`、`recon-investigation`、`web-cve-playbook`、`web-exploitation`、`web-session-diagnosis` 五個，皆無 frontmatter `category`，題型由名稱前綴推斷。依題材判定題型、按需載入 Skill 的機制已由 [Skill 找得到、用得對](2026-10-24-design-v1-skill-discovery-and-use.md) 與 [Skill 參考檔隨載入送達](2026-11-29-design-v1-skill-reference-delivery.md) 實作，缺的是內容。 |
| 確認成立 | 65 筆拒絕中 `workspace path` 19 筆、`recon.note` 16 筆 | 與審計修復設計 §7 的基線記錄一致。`workspace path` 訊息見 `control-service.ts` L73（路徑須以 `materials/`、`work/`、`published/`、`callbacks/` 為根）；`recon.note` 規則見 [index.ts](../../../apps/opencode-plugin/src/index.ts) L34、L100 與 `control-service.ts` L2102–2105。細分原因的分佈不在倉庫（原始 run 資料不在本機）；[post-fix-verify.py](../../../tests/manual/post-fix-verify.py) 目前只計 `recon.note`、`http.batch`、`callback.create` 三類計數。 |
| 已確認存在，效果未驗證 | 以依角色指定模型做對照 | 提交 `9434169c` 已支援 `agent.<role>.model`（見 [config/README.md](../../../config/README.md)）。跨角色對照尚未執行，需使用者授權。外部診斷提到「較強模型曾試用仍未解出部分題目」，倉庫內沒有可核對的記錄，列為未核驗。 |
| 證據不足 | 近期架構調整造成負最佳化 | 倉庫只有 12/05（macOS）與 12/08（Linux）各一次批次記錄，平台、提交與設定都不同，各 n=1，無法把差異歸因於角色壓縮或 closure。外部診斷自己也標為待測。 |

**本機合成連通測試（無模型、未啟動任何題目映像）。** 環境為 x86_64 Linux、Docker 26.1.5、預設 bridge 網段 `172.17.0.0/16`；另建臨時網路 `172.23.0.0/16`（閘道 `172.23.0.1`）模擬題目網路，以拋棄式 `alpine:3.20` 容器對宿主上的臨時 HTTP 監聽發出請求，結束後容器與網路已清除。

| 宿主監聽綁定 | 容器側連線目標 | 結果 |
| --- | --- | --- |
| `127.0.0.1`（現行範本） | `127.0.0.1` | 失敗：容器內的迴圈位址指向容器本身 |
| `127.0.0.1` | `172.23.0.1`（題目網路閘道） | 失敗：迴圈監聽不經閘道 |
| `172.23.0.1`（題目網路閘道，非萬用字元） | `172.23.0.1` | 成功送達；同一埠以宿主區網位址連線被拒，隔離維持 |
| `0.0.0.0`（萬用字元） | `host.docker.internal`（需 `extra_hosts`） | 成功；不加 `extra_hosts` 時失敗；該名稱解析到預設 bridge 閘道，連不到只綁題目網路閘道的監聽；宿主區網位址亦可連，隔離較弱 |

結論：在 `local-docker` 部署下，迴圈 `advertiseHost` 是確定的靜態缺陷；可達且維持隔離的作法是把監聽綁在題目網路的閘道位址並以同一位址公告。這只證明本機拓撲，不能證明它是 12/08 未解題的原因（見 §5.3）。

### 1.2 目的

1. 把 Linux 遷移後的回連可達性缺口修成可重現的工程契約：批次產生器產出可達設定、宿主記錄可達性分類、以合成連通檢查把本節的手動測試固定為腳本。
2. 讓工具映像檢查與相關文件符合現行 x86_64 平台。
3. 為流程減負、知識擴充與模型對照定義一次只改一項的受控實驗，並寫明每項需要的授權。
4. 明確列出延後項與不做事項。

### 1.3 限制與不可破壞的不變條件

- 不開 host network、不移除容器隔離、不預設萬用字元綁定、不為單題建產品映像；對外回連維持預設關閉。
- 模型呼叫、會話、工具呼叫與多 Agent 只走 OpenCode 公開介面；身分、路徑、hash、預算與狀態由宿主計算，模型只做選擇、解釋與判斷。
- 連接題目服務、啟動真實求解 run、變更預算或角色模型，都需要使用者給出對象、環境、模型與 provider、token 預算；單次授權不延伸到下一次。
- 維持 5 個活躍角色、可信 judge 與獨立驗證、權限與工具隔離；不新增 Agent。
- 產品資產不寫單題解法；新增 Skill 只寫通用方法。
- 不調高任何 lint 基線，不削弱既有契約斷言；design 不引用 plan。

## 2. MVP-1：遷移遺留的確定性修復

### 2.1 當前核心目標

在不接觸題目目標、不呼叫模型的前提下完成四件事：批次設定在 Linux 可達、宿主可見回連設定的可達性分類、合成連通檢查可重跑、工具映像檢查與文件符合 x86_64。

### 2.2 設計與接口

#### 2.2.1 批次產生器的 Linux callback 設定

- 觸發條件：`platform_name == 'linux'`、範本 `deployment.mode == 'local-docker'`、範本 `deployment.callback.policy == 'allowed'` 且 `backend == 'local-listener'`。macOS 路徑輸出不變（見 §4）。
- 網路拓撲安全判定（於建立批次目錄前全數驗證）：`_candidate_common.py` 的 `compose_structure` 擴充白名單回傳頂層 `networks`（鍵名、`external`、`internal`、`has_ipam`、是否含插值或不可判定結構 `ambiguous`）與各服務的 `networks`（名稱列表、`null` 表示未宣告、或 `ambiguous: true`）、`network_mode`（`null`、`service`、`other`）與 `network_mode_target`（`service:<name>` 的安全目標服務名或 `null`）。判定規則：
  1. 非 `main` 服務若使用 `service:` 共享網路命名空間，其目標必須解析至保留的非 `main` 服務（不得指向已移除的 `main`、缺失服務、含插值目標或形成循環），否則以 `callback_network_unsupported` 拒絕；
  2. 其餘保留（非 `main` 且非 `service:` 共享）服務均不得使用非空 `network_mode`（如 `host`、`none` 或插值），且各服務之 `networks` 與所涉頂層網路定義不得含插值或不可判定結構；
  3. 收集整個 slot 所有保留非共享服務的有效網路聯集（未宣告 `networks` 者視為 `default`）：**整個 slot 的有效網路聯集大小必須恰好為 1**（例如兩服務分別只掛 `net_a` 與 `net_b` 時聯集為 2，須拒絕），且該唯一網路不可宣告為 `external: true`、`internal: true` 或既有 `ipam`，否則以 `callback_network_unsupported` 失敗並保留原隔離設定。
- 每個題目 slot 自 `172.20.0.0/14` 挑一個未使用的 `/24` 網段：排除現有 Docker 網路（`docker network ls` 加 `inspect`）、宿主 IPv4 路由表（`/proc/net/route` 與 `ip -4 route show`）及同批先前 slot 的網段，重疊即跳過；無可用網段時以 `subnets_unavailable` 失敗。
- compose override 增加頂層 `networks` 區塊，對該唯一目標網路加上 `ipam.config.subnet`；其餘服務定義照舊。
- profile 的 `deployment.callback` 設為 `{ policy: "allowed", backend: "local-listener", bindHost: <網段閘道>, advertiseHost: <網段閘道> }`；其餘欄位沿用範本與 launcher 既有行為。
- `batch-meta.json` 每 slot 記錄 `callback: { network, subnet, bindHost, advertiseHost }`（僅 Linux 釘選生效時）。
- `check_batch` 離線檢查（不啟動容器，並於所有檢查完成後再統一計算 `passed`）：
  1. `batch-meta.json` 必須存在且涵蓋 `oracles.json` 全部題目，缺項一律失敗（`batch_meta_missing`／`slot_missing`）；
  2. Linux、`local-docker`、`allowed`、`local-listener` 條件下，驗證 profile 的 `bindHost == advertiseHost`、非迴圈、非萬用字元、等於 `slot.callback.subnet` 閘道且與 `batch-meta.json` 一致；
  3. 必跑 `docker compose -f <compose> -f <override> config --format json`，僅在記憶體解析白名單化的 `networks.<name>.ipam.config[].subnet` 與預期值完全相等（絕不輸出原始渲染環境值或 `stderr` 原文）；`docker` 缺席時標為 `docker_unavailable` 並失敗，不假通過。

#### 2.2.2 宿主側回連設定分類

- `releaseProfile.ts` 以統一的 IPv4／IPv6 展開純函式統一 `isWildcardBind()`（涵蓋 `0.0.0.0` 與所有展開為全零的 IPv6 位址，如 `::`、`::0`、`0:0:0:0:0:0:0:0`、`::0.0.0.0`）、新增 `isLoopbackHost()`（涵蓋 `localhost`、`*.localhost`、尾隨點、`127.0.0.0/8`、展開為 `::1` 的 IPv6 與 `::ffff:127.0.0.0/104`），並匯出 `classifyAdvertiseScope(host)` 回傳 `wildcard`、`loopback` 或 `address`。`LocalPassiveCallbackBackend` 內部回退共用 `isWildcardBind()`，避免分類與實作漂移。
- `CallbackAvailability` 在 `status == "available"` 且 `backend == "local-listener"` 時由宿主計算可選欄位 `advertiseScope`（依設定層 `advertiseHost ?? bindHost ?? "127.0.0.1"` 分類，反映設定性質而非實測連通性；直接構造 manager 若只設 `bindHost: "0.0.0.0"` 則記 `wildcard`，即使 backend 內部公告會回退至 `127.0.0.1`）；`unconfigured`、`prohibited` 與 `remote-http-oast` 不帶該欄位。
- 保留顯式與有效部署模式分離：`launch.ts` 將原始 `profile.deployment` 傳入 `ControlService`（不再先正規化覆蓋掉未明寫 `mode` 的事實），`CallbackManager` 以顯式 `deploymentMode` 守衛 `httpStaticEnabled()`（維持三個入口皆在 reservation／backend 呼叫前 fail-closed），另以有效部署模式 `effectiveDeploymentMode` 計算警告。
- 可見時機與落盤契約：當有效部署模式為 `local-docker` 且 `advertiseScope == "loopback"` 時，宿主於啟動階段判定固定警告碼 `callback_advertise_loopback` 並記入 `timeline`（`startup_warning` 事件），執行中透過 `progress.read`、`challenge.list` 與 Coordinator 摘要的 `callback.advertiseScope` 可見；終態以單次 `control.callbackSnapshot()` 共用落盤至 `evidence/callbacks.json`（含 `advertiseScope` 與固定陣列欄位 `warnings`）與 `state/run.json`（含固定陣列欄位 `warnings`，無警告時為 `[]`），不阻斷啟動。是否改為 `blocked_configuration` 列在 §4。

#### 2.2.3 合成連通檢查腳本

- 新增 `tests/manual/callback-reachability-check.mts`，支援 `--bind <ip>`、`--port <num>`、`--subnet <cidr>`、`--image <alpine:3.20>`；不啟動題目映像、不修改防火牆、不呼叫模型。
- 行為：啟動臨時 HTTP 監聽、建立臨時 Docker bridge 網路與拋棄式 alpine 容器發出請求；當明確傳入迴圈綁定（如 `--bind 127.0.0.1`）時，腳本必報失敗並以非零退出；當綁定為網段閘道或特定位址時，驗收（1）內建迴圈負向反例確實執行了容器內探測且連線失敗（區分「容器探測被拒」與「容器本身啟動失敗」）、（2）目標綁定位址送達 HTTP 200、（3）宿主若有其他非迴圈、非該 bridge 的 IPv4 位址則同埠不可達（無額外區網位址時記 `skipped_no_lan_ip`）。`finally` 強制清除容器與網路並驗證無殘留；任一檢查失敗或殘留未清即非零退出。
- 用途：批次啟動前的前置檢查；所有字面測試位址遵守 `repo-boundaries.test.ts` 的保留範圍規則。

#### 2.2.4 `tool-image-check.mts` 平台自適應

- 原生 gcc 產物的期待 `arch` 改由 job 容器的 `uname -m` 推導（`x86_64` 對應 `amd64`，`aarch64` 對應 `aarch64`）。
- 修正既有檢查缺口：`q2_debug_all` 併入 `program_exit_ok`；新增 `checks.q4_cpu_loop_same_result = ok(native) && ok(emulated) && native.stdout === emulated.stdout` 並納入 `results.failed` 最終彙總（避免兩程序輸出皆空但其中之一非零退出時漏報）；`q4Service()` 所建服務容器併入 `finally` 清理清單；任一布林檢查失敗時腳本以非零退出（`process.exitCode = 1`）。
- `q4Service()` 的 `skipped` 僅限定於跨架構項目（非 arm64 主機且未傳 `--include-emulated-service`，或傳入後探測 binfmt 不可用時，將該跨架構服務項目記 `{ skipped: true, reason }`，不視為失敗）；實際執行時的埠占用、未就緒或清理失敗均計入失敗並以非零退出。
- `summary.json` 分列 `hostPlatform`（`platform`／`arch`）與 `containerArch`；模擬標記只在確實經 QEMU 執行時使用。

#### 2.2.5 文件與範本一致

- Dockerfile L3–4、L21 註釋改為「僅支援 x86_64 建置」；`inventory.py` L5 註釋改為反映 `needs_build` 由維護清單產生且目前以 x86_64 映像為主。
- 索引中工具映像行統一改為 x86_64 現況（移除殘留的「Ubuntu 24.04 ARM64」矛盾敘述）；[本地挑戰說明](../../local-challenges.md) 增一段 Linux 容器拓撲下的回連設定（迴圈只在呼叫端位於宿主時可用）。
- 範本的 `os.platform` 範例值由 `macos` 改為 `linux`，並在 [config/README.md](../../../config/README.md) 區分 Schema 與 loader：Schema 宣告 `os.platform` 列舉，目前 launcher 不據此選擇執行平台；callback 範本值維持迴圈（安全預設），由批次產生器負責產出可達設定。

#### 2.2.6 拒絕原因分佈的離線統計

- `post-fix-verify.py` 新增 `denialsByReason`：自 `control-audit.json` 同時統計 `op in ("tool.before", "tool.execute")` 且 `allow is False` 的稽核事件，輸出 `{ <tool_key>: { <reason_key>: count } }`（單位：稽核事件）。
- 防洩露白名單映射：因 `recon.note` 等路徑會將含動態資訊的 `NoteRefused.message` 記入頂層 `reason`，腳本**絕不直接照抄**原始 `reason`、`detail.error` 或未知工具名；工具名僅合併已知 plugin ID（`ctf_*`）與對應點分工具名，未知工具落入 `other`；原因僅映射到有限已知固定原因碼，缺失記 `unspecified`，其餘動態或未知原因落入 `other`。既有 `tools.*` 維持 `tool.execute` 原口徑以相容歷史數字；Markdown 報告表新增對應欄位。

### 2.3 普通實現細節

- 新增契約測試 `tests/contract/linux-callback-reachability.test.ts`：覆蓋統一的 `isWildcardBind`／`isLoopbackHost`／`classifyAdvertiseScope` 與直接構造 `CallbackManager` 的三類 `advertiseScope`（`loopback`、`wildcard`、`address`，含全零展開 IPv6、IPv4-mapped loopback、大小寫與尾隨點 `localhost`）；`launch()` 覆蓋合法 profile 的 `loopback` 與 `address`（啟動 `timeline` 與終態 `state/run.json`／`evidence/callbacks.json` 的 `warnings`，以及萬用公告／無顯式公告的萬用綁定由 `loadReleaseProfile` 拒絕）；覆蓋 `disabled`／`prohibited`／`remote-http-oast` 缺席 `advertiseScope`，三個讀取入口（`progress.read`、`challenge.list`、Coordinator 摘要）皆見 `advertiseScope`，以及 `launch()`／`ControlService`／`CallbackManager` 三入口對隱式模式 `allowCallbackHttpStatic` 的 fail-closed 拒絕。
- 同步更新 `tests/contract/dual-mode-callback.test.ts` 中 `local-listener` 案例對 `progress.read` 與 `challenge.list` 的精確預期鍵（新增 `advertiseScope`），維持 `disabled`／`prohibited` 三鍵不變。
- 批次產生器與 `post-fix-verify.py` 的離線檢查均以純合成 fixture 的 `--self-test` 覆蓋（含動態原因防洩露、多網路拒絕、缺失 metadata／slot、渲染失敗、非目標欄位誤匹配、macOS 未觸發分支與迴圈反例）。
- 合成連通檢查需要 Docker，屬手動腳本，不進入 `npm test`。

## 3. 後續批次：需授權的實驗與內容工作

### 3.1 MVP-2：流程減負的受控實驗

每一項都是單一變數的對照：同一 9 題、同一模型與設定、其餘預算不變、每組至少 2 次；啟動前須取得使用者對對象、環境、模型與 provider、token 預算的授權。對照結果回寫本設計 §7。

| 實驗 | 唯一變數 | 觀察指標 | 判讀 |
| --- | --- | --- | --- |
| Job 配額 | `maxToolJobs` 16 → 32 | 解出數、實際 job 數、是否仍用盡、token | 用盡次數下降且解出數不降才保留；32 是實驗值，不是長期最佳解 |
| 單次執行呼叫上限 | `solverClosureAfterModelCalls` 24 → 48，另一組停用 | closure 次數、交回次數、Critic 派發次數、token、解出數 | 保留總時間與總 token 預算、權限隔離、可信驗證與真正停滯時的審查；只判斷強制交回是否妨礙有效進度 |
| Solver 語境延續 | closure 後以續接同題 Solver 取代新 session | 重建語境的 token、交回後首輪有效進度 | 先以離線資料估計重建成本，再決定是否實驗 |
| 較強 Critic | 只變更 `agent.recovery-critic.model` | Critic 糾正被採納次數、解出數、token | 在環境與流程干擾排除後才執行；Critic 不是第二個 Solver，資訊供給問題先於換模型 |

### 3.2 MVP-3：摩擦治理

- 依 §2.2.6 的分佈結果，對 `workspace path` 與 `recon.note` 的主要拒絕原因逐一處理：能由宿主決定的（例如路徑根提示帶上實際收到的前綴、`recon.note` 欄位規則指出出錯欄位）優先改為確定的錯誤回饋並加契約測試；不疊加提示詞，不放寬路徑與權限校驗。
- 每次修改以小型固定對照（同題、同模型、前後各至少 2 次）驗證拒絕數與有效進度。

### 3.3 MVP-4：跨領域知識擴充

- 內容：為 Reverse／Misc 先行、Crypto／Pwn 其後撰寫 Skill，每個 Skill 含技術特徵、前置條件、可用工具（引用 `inventory.json` 的實際條目）、結果判讀、常見誤判與驗證方式；不含任何單題解法。名稱以題型為前綴，沿用既有題型推斷。
- 機制不變：依題材判定題型、按需載入、`method_index` 分層格式均已存在；新增第一個非 Web Skill 時量測 `method_index` 位元組數，超出 6,144 才考慮兩層索引。
- 驗證需要含對應題型的授權題集；現行 9 題以 Web 為主，沒有合適題集時只做資產撰寫與無模型契約測試，收益記為未知。

## 4. 重要未知與候選

| 問題及其對目標的影響 | 候選與代價 | 最小驗證 | 成立／不成立／證據不足後的去向 |
| --- | --- | --- | --- |
| 12/08 未解題是否與迴圈 callback 有關：僅 `MHGA`、`speed-web2` 用過 callback，兩題皆未解，但原始資料不在本機且 n=1 | 候選 A：修復後同題重跑（需授權）；候選 B：只以合成檢查確認連通，不重跑 | A 比較兩題的 callback 事件數與結果；B 只證明連通 | 不論成立與否，迴圈公告在 `local-docker` 下都是靜態缺陷，MVP-1 照修；成因歸因保持未知 |
| 其他宿主（防火牆規則、rootless Docker、Docker Desktop）是否允許容器連到題目網路閘道 | 候選：把 §2.2.3 的腳本列為批次前置檢查；不成立時改以 `extra_hosts` 指向特定位址的替代拓撲 | 在授權跑題的宿主上執行合成檢查 | 不成立：記錄該拓撲並另立設計，不改為萬用字元綁定 |
| 多題同 run 的回連可達性：單一 `bindHost`／`advertiseHost` 只涵蓋一個題目網路 | 候選 A：同 run 各題共用釘選網路（改變題目間隔離語義）；候選 B：維持每 run 一題 | 盤點多題 profile 的實際使用情境 | 現行批次為每 run 一題，維持 B 並列為限制 |
| macOS 上迴圈公告是否曾可用：`127.0.0.1` 在容器內仍指向容器本身，12/05 的 callback 設定不明 | 候選：macOS 路徑不改，待有環境時以同一腳本驗證 | 在 macOS 執行合成檢查 | 證據不足：不改 |
| 是否把 `local-docker` 下的迴圈公告改為 `blocked_configuration` | 候選 A：啟動警告（本輪）；候選 B：阻斷，需調整兩份契約測試的 fixture | MVP-1 落地後觀察一批次的警告出現情況 | 先採 A；B 待首批修復後再議 |
| Job 32 與呼叫上限放寬的效益 | 見 §3.1 | 受控對照 | 不成立：回到 16 與 24 並記錄 |
| 較強 Critic 的效益 | `agent.recovery-critic.model` 單獨對照 | 受控對照 | 不成立：不換模型，先修資訊供給 |
| closure 後續接同題 Solver 的成本效益 | 同題續接與新 session 對照 | 先離線估計重建成本 | 證據不足：不改 |
| 非 Web Skill 的評估題集 | 另選授權題集 | — | 沒有題集：只做資產與契約測試 |

## 5. 驗收

### 5.1 MVP-1 核心成功場景與原始失敗反例

| 項目 | 必須通過的正向場景與原始失敗反例 |
| --- | --- |
| 批次產生器 | （1）Linux、`local-docker`、callback 允許時，profile 的 `bindHost` 與 `advertiseHost` 等於該 slot 的網段閘道，非迴圈、非萬用字元，override 含該網段，`batch-meta.json` 有記錄，`docker compose config --format json` 結構驗證該網路的 `ipam.config[].subnet` 一致；（2）macOS 路徑輸出不變；（3）建目錄前以 `callback_network_unsupported` 拒絕「兩服務分屬兩網」、「共享引用指向已移除的 `main`」、含插值或不可判定網路、`external`／`internal`／既有 `ipam` 拓撲；（4）反例：`bindHost` 為迴圈、缺少 `batch-meta.json`／slot、渲染失敗或子網僅出現於無關欄位時，`check_batch` 一律失敗且不輸出原始 stderr 或環境值。 |
| 合成連通檢查 | （1）閘道綁定時容器請求送達，且內建迴圈反例證實容器確已執行探測但連線被拒；（2）特定位址綁定時宿主區網位址不可達（無額外區網位址時記 `skipped_no_lan_ip`）；（3）反例：明確以 `--bind 127.0.0.1` 執行時回報失敗並以非零退出；（4）結束後沒有殘留容器與網路。 |
| 宿主回連分類 | （1）`isWildcardBind`／`isLoopbackHost`／`classifyAdvertiseScope` 與直接構造 `CallbackManager` 對全零展開 IPv6、迴圈、萬用字元、特定位址三類一致；`launch()` 驗證合法 `loopback` 與 `address`，並驗證萬用公告由 `loadReleaseProfile` 拒絕；（2）`local-docker` 加迴圈時啟動 `timeline` 記 `startup_warning`，終態 `state/run.json` 與 `evidence/callbacks.json` 的 `warnings` 含 `callback_advertise_loopback`，執行中 `progress.read`、`challenge.list` 與 Coordinator 摘要皆帶 `advertiseScope`；（3）`disabled`、`prohibited` 與 `remote-http-oast` 不帶 `advertiseScope`；（4）三入口對隱式模式 `allowCallbackHttpStatic` 維持 fail-closed 拒絕；（5）`dual-mode-callback.test.ts` 同步更新後全綠。 |
| `tool-image-check.mts` | （1）x86_64 主機上原生 gcc 產物的 `arch` 期待 `amd64` 並通過；（2）非 arm64 主機上未傳 `--include-emulated-service`（或 binfmt 不可用）時僅跨架構服務項記 `skipped`；（3）`summary.json` 分列 `hostPlatform` 與 `containerArch`；（4）`q2_debug_all` 含 `program_exit_ok`、`checks.q4_cpu_loop_same_result` 進入最終失敗彙總（輸出相同但非零退出時整支腳本非零退出）、服務容器納入 `finally` 清理、任一檢查失敗以非零退出。 |
| 文件與範本 | Dockerfile、`inventory.py`、索引行、本地挑戰說明與範例值的敘述與現況一致；`docs-lint.test.ts` 與 `repo-boundaries.test.ts` 全綠。 |
| 拒絕分佈統計 | 以含 `tool.before`／`tool.execute` 兩階段拒絕、無 `reason` 舊格式、動態敏感 `reason`、未知工具、`allow: true` 與空／損壞 audit 的離線 fixture 驗證 `denialsByReason` 計數正確，動態字串落入 `other` 且不出現於 JSON／Markdown 輸出，既有 `tools.*` 口徑不變。 |

### 5.2 局部與整合驗收要求

- `npm run typecheck`、`npm run build`、`npm run test:deterministic`、`npm test` 全部通過，不調高任何 lint 基線。
- 合成連通檢查與 `tool-image-check.mts` 在 Linux 宿主上手動執行並記錄結果；兩者都不啟動題目映像。
- 修改 `availability()` 欄位時，核對 `r31`、`r33` 與 dual-mode callback 契約測試全數通過。

### 5.3 本輪不證明什麼

- 合成連通測試只證明本機預設 bridge 拓撲下的可達性，不證明其他宿主、防火牆或 rootless Docker 的行為。
- 不證明迴圈 callback 是 12/08 未解題的原因；該批次在另一部機器執行，原始 run 資料不在本機，且只有兩題使用 callback。
- 不證明任何真實模型行為：預算放寬、語境延續、較強 Critic、新 Skill 的收益都要在授權 run 中獨立驗證。
- macOS 路徑沒有測試。

## 6. 延後項與明確不做

| 能力 | 當前為何不需要／不納入 | 重新考慮的具體觸發條件 | 延後後仍須遵守的限制 |
| --- | --- | --- | --- |
| 非 HTTP 題目的受管目標互動（原始 TCP、互動式服務） | 需要獨立的能力邊界與安全設計，會擴大容器網路與工具面 | 授權題集中出現既有工具無法處理的非 HTTP 題，且已另立設計與合成測試 | 不移除網路隔離，由宿主強制白名單 scope 與審計 |
| RAG／向量庫、兩層 `method_index` | 分層格式已把上限提為 6,144 bytes，現用四成 | 新 Skill 使索引超出上限且分層格式仍不足 | 先壓縮摘要，再考慮結構調整 |
| 多架構工具映像建置、ghidra／sagemath／dex2jar／smali | 專案已遷移到 x86_64；四個 `needs_build` 項目沒有 Ubuntu 套件或體積過大 | 授權 run 中有題目確定需要 | 不盲目安裝工具，不為單題建產品映像 |
| 萬用字元綁定加 `host.docker.internal` 作為預設 | 隔離較弱（宿主區網位址可連） | 某宿主無法釘選網段且經安全評估 | 只能作為明確選擇，不得成為預設 |
| 新增 Agent、再壓縮為 4 角色、全面換貴模型、Critic 充當第二個 Solver | 破壞最小權限邊界或在環境與流程問題排除前以換模型代替診斷 | §3.1 對照顯示角色模型是剩餘瓶頸 | 維持 5 個活躍角色與最小權限邊界 |
| 大型評估平台、把 writeup 內容寫進 Skill、放寬路徑與權限校驗 | 以現有離線腳本與小型固定對照即可；writeup 屬單題解法；校驗是安全邊界 | — | 沿用 `post-fix-verify.py`、`run-cost-breakdown.py` 等既有腳本 |

## 7. 驗證和實施結論

| 結論 | 基線／條件 | 驗證層次與結果 | 證據位置 | 未覆蓋或限制 |
| --- | --- | --- | --- | --- |
| 外部診斷核驗與設計定案 | `b7f5ea4`（外部分析基於 `96da84e`） | 靜態實碼核驗完成；工具映像 inventory 與映像內執行實測通過；本機合成連通測試證實迴圈公告不可達、閘道綁定可達。未修改產品碼，未啟動真實模型 run | 本設計 §1.1 | `tool-image-check.mts` 未實跑；12/08 原始 run 資料不在本機 |
| MVP-1 實施與確定性驗收 | `b7f5ea4`（其後提交為 `9779a02`） | Codex GPT 6.2 Astra High 三輪唯讀設計審計放行；Claude Opus 5.5 High 實作完成；主控獨立驗證 `npm run typecheck`、`npm run build`、`npm test`（96 檔／1,395 項，含 `linux-callback-reachability.test.ts` 11 項、`docs-lint`、`repo-boundaries`）及 `post-fix-verify.py`／`alibaba-batch-config.py --self-test`（含 `docker compose config` 靜態渲染）全數通過 | §2、§5.1；[linux-callback-reachability.test.ts](../../../tests/contract/linux-callback-reachability.test.ts) | 兩支容器手動腳本其後於另行授權後在 x86_64 Linux 主機實跑通過（2026-12-12，腳本版本同 `9779a02`）：`callback-reachability-check.mts` 4 項全過，`tool-image-check.mts` 40 項全過，結果記於 [12-12 設計](2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md) §6 與 [工具映像與架構](2026-11-21-design-v1-tool-image-and-architecture.md) §6。真實模型行為收益尚未實測；macOS 實機未測 |
| MVP-2 單次執行呼叫上限對照（24／48／停用） | `cee9f6b`；2026-12-12 另行授權，每組 1 次，低於 §3.1 每組至少 2 次的下限；其餘條件見 12-12 設計 §6 | 已執行：27 run 全部完成，三臂同為 5/9 SOLVED，解出與未解的題目集合相同；`turn_model_calls` closure 分別在 5／2／0 個 run 觸發，沒有未解題因此解出；observable tokens 為 1.78M／1.52M／1.90M | 12-12 設計 §6；run-data `closure-compare-20261212/`（倉庫外） | 每組只有 1 次，同一題的 tokens 在三臂間可相差約 1.9 倍，不足以判讀 §3.1 所列的 closure 次數、交回次數、Critic 派發與 token 指標。24 臂 2 個、48 臂 1 個 run 在 closure 後全程沒有 Critic 審查，成因未定 |
| MVP-2 其餘三項、MVP-3 與 MVP-4 | 待使用者授權 | 未執行 | §3 | 每項需單獨授權與對照 |

## 8. 總設計與文件入口同步

- 在 [文档索引](../README.md) 的「按任務查找 design」表新增本設計一行。
- 索引中兩行受本次核驗影響，已同步：工具映像行補上 x86_64 建置的現況；Web 知識資產行的 `method_index` 上限說明補上 `2350c5b` 的調整。
- 姊妹設計的狀態行已於 MVP-1 落地後更新（2026-12-12）：[工具映像與架構](2026-11-21-design-v1-tool-image-and-architecture.md) 記錄 `tool-image-check.mts` 在 x86_64 實跑的結果；[G 最小版](2026-10-23-design-v1-g-solver-minimal.md) 補上 Linux 容器拓撲下的迴圈公告缺口。兩份狀態行都受既有長度基線限制，改寫時不調高基線。
- §7 第二行已改為實際的提交與手動檢查結果；本設計不授予真實模型 run、題目連線或預算變更權限。
