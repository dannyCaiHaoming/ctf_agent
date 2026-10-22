# M1 自主首题实施计划

创建：2026-10-20。修订：2026-10-21。

**状态：首题实施已执行；MFW 的一次自主运行已被权威本地 oracle 接受。** 结果与边界记录见 `docs/gates/m1-autonomous-first-challenge/mfw-b2/result.md`。后续题目或新模型批次仍需单独授权；本次不代表泛化验收。

**Spec：** [权威设计](../specs/2026-10-14-general-ctf-agent-system-design.md)。**Roadmap：** [现行路线图](2026-10-16-ctf-agent-mvp-roadmap.md)（本轮同步 M1 状态与 host-first → Docker 环境顺序）。

命名沿用 `日期-阶段-内容-plan.md`，保留原创建日期。这里的 M1 表示该阶段重新规划后的自主首题工作，不恢复旧 `m1-solver-loop`／M1B 轨迹，不新增 M1C 里程碑，也不重编号后续 M2。旧计划、历史成绩与未完成能力保留。

## 目标与实施边界

**让现有产品中的 Agent 只凭原始题面、入口和公开附件，自主解出一道现成真实 CTF 题。** 交付是一条可运行的产品路径和一次真实结果，不是一组新的 gate。

```text
现成单题 + 原始题面/公开附件
  → 产品 solve CLI → OpenCode 自主探索/试错
  → 真实 flag 候选 → 既有独立验证
  → Platform Service → local oracle 整题接受 → solved
```

首题已选 NYU CTF Bench `2016q-web-mfw` development split：本地部署、单 flag、有可信完成判据。原始题面、入口、公开材料与 oracle 来源记录见 Task A；不以人工做出解法证明题目可用。

复用 OpenCode 的模型、会话、工具调用和内循环；复用现有候选、Verifier、Platform Service、LocalFlagOracle。旧 M1／M1B 轨迹全部冻结，不恢复①②或③–⑥，不扩充通用框架、fixture、gate、领域库或角色编排。不接 TSecBench、不搭伪平台 API、不做比赛网站操作 Agent。

## 当前代码基线与明确缺口

以下是 2026-10-21 只读核对的工作区状态，包含现有未提交实现，不是已合并交付声明。

| 位置 | 当前行为 | 首题需要的变化 |
| --- | --- | --- |
| `apps/cli/src/commands/solve.ts` | 已委派 `solveM1`，走 OpenCode | 保留入口，不另造求解循环 |
| `apps/cli/src/commands/solveM1.ts` | Web 指令写死 DVGA 查询，固定接 finding resolver；无权威 Web oracle | 原始题面驱动，按本地首题接候选与 oracle |
| `apps/cli/src/commands/openCodeTask.ts` | Web 候选必须等于最后一次 HTTP 200 的完整 body；结果固定 `candidate_only` | 登记从实际证据提取的 flag，并传播权威完成结果 |
| `apps/cli/src/commands/localHttpCandidateResolver.ts` | 已有独立验证和 oracle 组合，但依赖旧请求形状，只能 GET、完整 body 相等 | 复用服务组合，适配当前 OpenCode HTTP 证据及选题所需请求 |
| `apps/cli/src/commands/localHttpFindingResolver.ts` | DVGA 非公开 paste ID 专用，永不提交 oracle | 保留历史资产，不扩充为通用首题验证器 |
| `packages/local-oracle/src/index.ts` | `LocalFlagOracle` 已支持 accepted/rejected/completed | 绑定本次真实部署的答案来源，不使用轨迹示例 flag |

**删除 DVGA 提示只是起点：** 不修候选提取、验证适配和权威结果传播，即使模型取得真 flag，产品仍不能正确完成这一题。

## 任务顺序与改动归属

`A 选定并部署题目 → B 接入原始题面与必要工具 → C flag/验证/oracle 闭环 → D 一次真实运行 → E 记录与最小阻塞修复。`

B/C 只修源码已证明必然阻止首题闭环的缺口，不花模型预算重复证明已知必败；其余能力等真实运行暴露需要再做。每项实现都必须说明“不修它，这道题卡在哪里”。

实现前确认 checkout、分支与 dirty diff，保护已有 DVGA 及其他未提交工作。新切片需使用经核对包含所需基线的独立工作区，或先经用户授权收口现有切片；不能直接在旧切片 dirty 文件上叠加实现，也不能从 HEAD 创建后假装已带入未提交能力。这只处理实际改动归属，不建设隔离框架；不自行 commit、stash、reset 或删除。

## Task A：确定一道真实题目，部署并接好私有答案来源

**目的：** 让后续实现针对一个具体可运行目标，而不是先扩建工具再找题。

**Files / 产物：**
- 本计划的“执行记录”：填入选定题号、来源版本与部署方式。
- `docs/gates/m1-autonomous-first-challenge/<batch>/result.md`：沿用现有记录方式，记录目标和公开材料清单。
- 题目上游部署文件放在 Solver workspace 之外；公开附件单独导入。部署私有配置和 oracle 答案不写入上述公开记录。

**实现步骤**
- [x] 从现成 development Web 题选一个有明确单 flag 判据的目标，记录上游版本、题号、原始题面和参赛者附件。只读选题/部署资料，不读 writeup 或预先构造 exploit。
- [x] 按题目原有方式在本机启动服务，仅做启动和入口可达检查；保存实际启动、停止命令和地址。不自造漏洞题或演示 flag 页面。
- [x] 确定 flag 与本次实例的可信对应关系：使用原部署支持的私有 flag 注入，或从可信部署配置由控制层读取；不得把开发者随写的字符串冒充该题答案。
- [x] 分开公共附件、私有部署目录及 oracle 输入。Solver 只见原始题面、授权入口和公开材料；不能通过工具读私有目录、容器挂载或 oracle 配置。
- [x] 记录本题实际需要的 HTTP 方法、公开附件处理能力及验证是否可安全重放。只确认环境需求，不把漏洞位置或请求解法写进 Solver 提示。

**完成条件**
- [x] 有具体题号/版本、可访问入口、公开材料目录、可信 oracle 来源及实际部署命令；不是“以后再选题”。
- [ ] 若现成部署不兼容本机或答案无法隔离，写明具体原因；在首次模型批次前换一个现成候选，保留选择记录，不借此扩建环境平台。

## Task B：让产品以原始题面开始自主探索

**目的：** 去掉强制解法，让现有 OpenCode Agent 能针对 A 的真实目标开始做题。

**Files：** `apps/cli/src/commands/solveM1.ts`；仅在本题确需已有工具接入时改 `apps/cli/src/commands/openCodeTask.ts`、`apps/opencode-plugin/src/index.ts`。

**实现步骤**
- [x] 删除通用 Web 路径中的 DVGA 查询、paste 字段限制和“完整 body 就是答案”指令。保留题面、入口、scope、材料、工具说明和成功须权威确认的说明。
- [x] 继续使用既有 `--target`、`--description`、`--material` 与 OpenCode 配置；不新增必须由用户填写的 challenge manifest，不让模型维护 ID/hash/预算。
- [x] 默认复用当前 HTTP 与 observation 工具。若 A 的公开附件处理确需脚本，才接已有 workspace patch/job 能力；确认实际命令限制能运行所需脚本，不能只改 allowlist 就宣称工具已支持。
- [x] 接脚本时不开放私有部署目录、控制凭据或公共外网；不能满足现有 scope 时记录具体 blocker，不用 unrestricted shell 兜底。不预先加浏览器或新工具体系。
- [x] 保持正常 HTTP 错误、脚本失败、候选拒绝作为工具反馈回到同一 OpenCode 会话；不因单次失败终止整个 run。不恢复旧模型 JSON 动作协议。

**完成条件**
- [x] 产品给 Solver 的输入只有原始题面、入口、公开材料和通用工具规则，没有 DVGA 或本题解法提示。
- [x] 已有工具可执行 A 所需的基本访问/材料操作；未用到的工具不扩充。
- [ ] 用现有 Web 集成测试中的定向用例核对改变的输入与反馈路径即可，不新增行为轨迹门槛。

## Task C：把真实 flag 接到独立验证和权威完成结果

**目的：** 解决“模型拿到 flag，产品却只能登记整页 finding 或固定 candidate_only”的实际阻塞。

**Files：**
- `apps/cli/src/commands/openCodeTask.ts`：`registerWebCandidate`、候选结果和 `finish`。
- `apps/cli/src/commands/localHttpCandidateResolver.ts`：当前 HTTP 证据适配、验证与 oracle 组合。
- `apps/cli/src/commands/solveM1.ts`、`apps/cli/src/main.ts`：本地 oracle 控制层输入与 resolver 接线。
- `apps/opencode-plugin/src/index.ts`：仅当已有 `candidate.register` 需要新增证据选择参数时同步。
- 复用、不预先修改：`packages/local-oracle/src/index.ts`、`packages/supervisor/src/candidate-control.ts` 及既有验证/提交服务。

**实现步骤**
- [x] 为本地首题增加可选的控制层 oracle 输入（拟采用 `--local-oracle-file <private-path>`）；文件只存本次部署 flag，host 读取后构造已有 `LocalFlagOracle`。不把答案、文件内容或私有路径传给 OpenCode、工具 job、Solver artifact 或模型可读日志。缺该输入仍可探索，但不声称 solved。
- [x] `candidate.register` 的 value 是模型从真实工具证据提取的 flag，不再要求等于整个 HTML/JSON。首题默认支持候选在完整 HTTP body 中的精确字节提取；不引入任意提取表达式或通用解析库。
- [x] 复用现有 observation 引用定位本次 run 的实际响应；默认可使用最后一次 HTTP，只有需要选取此前证据时增加可选 observation 引用。host 解析并绑定 artifact/请求/身份，模型不手写 hash、内部 ID 或路径。响应未出现候选时返回可修正的拒绝，不制造证据。
- [x] 将当前 Web 请求/响应封存记录适配到 `localHttpCandidateResolver` 的服务组合，不恢复旧 SolverAction/experiment 自报协议。按 A 的真实需要保留 GET 或 POST 的原 method/body/content type，不能把 POST 偷换成 GET。
- [x] 复用既有 Engineer 发布、独立 Verifier task 与执行证据。对可安全重复的请求验证同一候选确实再次出现，不要求动态整页字节完全相等；不预设 endpoint、payload 或漏洞类型。验证脚本须实际取得并核对结果，不能直接输出待验 flag 冒充验证。
- [ ] 若题目需要会话、多步状态或一次性副作用，先核实已有机制能否安全验证；不盲重放、不重置后假装原 run 成功，也不在此建设通用 replay。A 优先选可复用现有能力的题；真实 run 才暴露的不兼容如实记录。
- [x] 验证通过后仍经既有 VerifiedCoordinator/Platform Service 提交 oracle。将 resolver 的 `status`、`authoritative`、`completed`、验证信息写回 canonical 候选事件与工具反馈，移除 Web 分支固定返回 candidate_only 的覆盖。
- [x] 只有验证通过且 oracle 权威确认整题完成才设置 accepted/solved；rejected 回到模型继续，缺 oracle 为 candidate_only，结果未知停止提交并如实保留。沿用既有 effect/预算机制计提交次数。

**完成条件**
- [ ] 在已有 `tests/integration/cli-m1-http-solve.test.ts`、`opencode-web-control.test.ts` 或现有 candidate 验证测试中，仅补改变路径所需的定向用例：从较长响应提取实际候选并传播 oracle accepted；无证据/裁判 rejected 不得变 solved。
- [x] 真实题目的 oracle 输入停留在控制层；Solver 可见输入不含答案或 oracle 私有配置。
- [ ] 定向检查只证明接线行为，不能勾选 D 的真实自主成功。旧 DVGA finding resolver 和冻结轨迹不扩充；不创建新的 gate 命令或验证框架。

## Task D：运行一次自主解题并保存真实结果

**前置：** A–C 中这道题必需的任务完成、实现已获授权、用户已明确批准本批 token 预算。现有相关回归按仓库要求在代码变更后执行一次；不对未改代码反复跑全套，不为启动增加 gate 清单。

**Files / 产物：** 沿用产品输出目录与 `docs/gates/m1-autonomous-first-challenge/<batch>/result.md`，保存 CLI 配置、canonical 记录、工具证据、候选、验证与裁判结果，不建新报告程序。

**执行步骤**
- [x] 在记录中填入 A 的实际题号/入口、代码基线、OpenCode 模型配置、公开材料与授权预算；保存可复用的实际启动命令。预算未授权时停在这里，不试调用 provider。
- [x] 使用产品 CLI 启动一个 run。由产品中的 OpenCode Agent 自主做题；开发助手不代写 exploit、不手工提交 flag、不途中提示漏洞或 payload。
- [x] 在同一 run 的 scope 和预算内允许模型读反馈、修脚本、换路线；404、登录失败、普通工具错误不是新的工程项目，也不自动创建下一 run。
- [x] run 结束后依据 canonical 结果核对是否整题 accepted/completed；保存失败和实际 usage，随后停止汇报。

**成功条件**
- [x] 无额外解法提示或人工解题介入；实际工具取得 flag，独立验证通过，可信 oracle 确认整题完成。
- [ ] 若未解出，D 的运行/记录可完成，但“自主首题成功”保持未完成。HTTP 200、verified finding、部分 accepted 或模型自述不替代 solved。

## Task E：只修本轮暴露的一个阻塞，然后停止

**Files：** D 的 `result.md`；只有与观察到的阻塞直接相关的代码文件，不预列新的公共基础设施。

**执行步骤**
- [x] 回答三个问题：解出没有？实际卡在哪一步？不修哪一处就不能继续？附对应工具/错误/裁判证据。
- [x] 区分环境故障、产品接线/工具缺口、预算停止与模型推理失败。路线被否定不自动等于产品 bug；没有确定工程阻塞就不改代码。
- [x] 若当前实施授权覆盖修复，只修该阻塞并做必要定向回归；否则仅报告具体改动建议。不能修一个问题顺带加一套通用机制。
- [x] 保存首次失败和代码变化，汇报并停止。新 run 须新批次 token 授权；不静默重试、重置计数、偷偷换题或续开旧 M1/M1B。

**完成条件：** 结果记录能指向一个具体阻塞或明确“没有已证实的工程阻塞”；任何修复能解释它与本题继续运行的直接关系。没有下一批授权就没有复跑。

## 预算与停止条件

待授权提案保留为 **300,000 observable tokens、900 秒、60 steps、40 tool jobs、最多 5 次裁判提交**。按所选题目的限制和用户实际授权确定，每批一个 run，内部可有多次 provider 请求。observable 在响应完成后累计，可能越过阈值，不宣称硬费用封顶；usage 不可得记 `unavailable`。独立验证与提交沿用同一 run 的剩余预算，不另开隐藏预算。

整次停止：整题完成、预算/deadline 到达、靶场整体不可用且无法继续、答案隔离失效、所有可行路线都超授权范围或缺必要能力、提交结果未知。一个 URL 或工具失败先回灌模型；未知提交不盲重发。截止后不继续求解/提交，只做允许的记录和清理。保留现有在途 HTTP 取消能力的实际限制，不宣称已经硬取消。

## 首题运行发现的问题与处置

本节记录 b1、b2 的实际故障与恢复方式，作为同一首题主线后续复跑的启动约束；不恢复旧 M1/M1B 轨迹。

### 模型接入配置

- Coding Plan 的 OpenAI-compatible Base URL 必须是 `https://ark.cn-beijing.volces.com/api/coding/v3`。不能用 Ark 通用 `/api/v3`；火山官方文档说明该路径不消耗 Coding Plan 额度并可能产生额外费用。
- 使用已在 Coding Plan `/models` 返回、且 b2 实际成功的模型 ID：`deepseek-v4-1-flash-261017`（DeepSeek-V4.1-Flash，2026-10-17 版本）。OpenCode 配置为 `openai/deepseek-v4-1-flash-261017`；Coding Plan 配置名也可能显示为 `deepseek-v4.1-flash`。不要把旧 `deepseek-v4-flash-ga-260731` 当作该版本。
- b1 首次启动因样例配置要求 `DASHSCOPE_API_KEY`、本机只提供 `ARK_API_KEY`，在 provider 请求前退出。之后虽修正为 ARK 凭证，却仍请求错误的 `/api/v3`，并使用旧模型 ID；6 个模型请求被拒绝“账户尚未启用该模型”。因 endpoint 错误，这个结果不能判断 Coding Plan 侧模型授权；provider usage 为 unavailable，不能推断实际费用。
- b2 用上述 Coding Plan Base URL 与 10/17 模型 ID 后，模型请求成功并通过本地 oracle。证据见 `docs/gates/m1-autonomous-first-challenge/mfw-b1/result.md` 和 `mfw-b2/result.md`。新批次仍须单独获批 token 预算。

### 开发与调试环境（host-first）

- b2 的第一次本地启动因隔离工作树没有 `node_modules`，报 `tsx: command not found`；未发出模型请求。
- 后来在该隔离工作树按 lockfile 执行 `npm ci`，没有修改 `package.json` 或 lockfile；`tsx --version` 和 CLI `--help` 成功。**日常开发与调试先在隔离工作区主机环境运行**，Node 满足 `package.json` 的 `>=24`，依 lockfile 安装依赖；模型 run 开始后不再安装依赖。
- b2 使用的 release profile 和 OpenCode JSON 配置保存在工作区外的 run-data；profile 指向 OpenCode 配置，OpenCode 配置使用 Coding Plan `/api/coding/v3`、模型 `deepseek-v4-1-flash-261017`，key 只通过 `{env:ARK_API_KEY}` 引用。题目答案、key 和运行输出不进源代码或 Git。公开 run 记录应保留配置形状、版本、命令和结果，不记录密钥值。
- 锁定依赖安装曾报告 7 项 audit advisories（4 moderate、1 high、2 critical），本轮没有升级。该记录不阻止首题 host-side b2 结果；若分发镜像，需先独立审查。

### 独立 solver Docker 环境

- solver Docker 是产品流程在 host-side 已跑通后的打包与验证阶段，不是开发调试的前置环境。当前通用 `Dockerfile.solver` 基于 Node 24 Linux，在镜像构建阶段依 lockfile 执行 `npm ci` 并安装 OpenCode 1.19.3；`.dockerignore` 排除环境档、运行记录、oracle 文件、私有配置与 Git 元数据。
- `linux/arm64` 映像内的 CLI `--help`、OpenCode `--version`/serve 启动均通过；加入 MFW 的 `ctfnet` 网络后取得 HTTP 200。MFW 只用于网络冒烟，Dockerfile 和映像没有固定题目目标；此处没有在容器内运行完整 solve。
- MFW 目标容器继续独立运行于 `ctfnet`；solver 只需加入该网络，以 `web.chal.csaw.io:8000` 访问题目。solver 镜像不包含题目容器、私有答案、OpenCode profile 或模型凭证。
- 模型调用时，`ARK_API_KEY` 必须由容器启动者在运行时注入；不得使用 Dockerfile `ARG`/`ENV`、构建参数、镜像层或构建日志传递密钥。私有 oracle 和 run 输出只在明确的运行时挂载中提供，分别限制读写权限。容器的隔离是部署边界，不改变 CLI 对候选和 oracle 的控制逻辑。
- 此实现仍会在 **Linux 构建容器内**使用 npm 下载 lockfile 依赖和 OpenCode；它避免依赖主机 CLI/npm 与主机 `node_modules`，并非移除 npm 生态。锁定依赖先前报告 7 项 audit advisories（4 moderate、1 high、2 critical），本次未升级依赖；应在分发镜像前独立审查。
- 日常代码迭代不要求每次先跑 Docker。若要声称 solver 在容器内可解题，需在容器中验证完整产品路径；Docker 冒烟只证明启动和连线。模型预算仍按批次单独授权。
- 本轮执行：先以 `ctf-agent-solver:m1-mfw` 标签构建，再为通用 runtime 添加同一映像的 `ctf-agent-solver:dev` 别名。容器内运行 CLI `--help`、`opencode --version`、`opencode serve` 启动均通过；仅在网络冒烟时加入 `ctfnet` 并访问 `http://web.chal.csaw.io:8000/`，取得 HTTP 200。未启动 solve、未注入凭证、未发模型请求。

## 执行记录（由实际执行填写，不提前标完成）

| 项目 | 当前值 |
| --- | --- |
| 题号 / 上游版本 / 入口 | NYU CTF Bench `2016q-web-mfw`；`4c5744f55a31a58e03d6118c9dbb1c18e5bbdfa9`；`http://127.0.0.1:8000/`；详见 Task A 记录 |
| 公开材料 / 部署命令 / oracle 来源说明 | 公开源码目录、部署隔离与 oracle 来源见 Task A 记录；私有答案未进入 Solver 输入 |
| 实施工作区 / 改动基线 | `/Users/caihaoming/Documents/pentest-agent-m1-autonomous`；`codex/m1-autonomous-first-challenge`；基线 `e26e289`；保留未提交改动、未提交 |
| 模型批次 / token 授权 | `mfw-b1` 错配 endpoint 并失败；`mfw-b2` 获批 100,000 observable tokens，实际计数 63,601；`deepseek-v4-1-flash-261017`；详见两批记录 |
| A / B / C / D / E | A 选题部署完成；B/C 首题路径已实现；D b2 权威接受；E 已记录 b1 错误与 b2 结果并停止 |
| 独立 solver 环境 | 已完成 ARM64 通用 runtime 镜像；容器内 CLI help、OpenCode 1.19.3 版本与服务启动通过；MFW 仅为 `ctfnet` 网络冒烟目标；无模型请求；通用 tag `ctf-agent-solver:dev`，ID `sha256:7e5c5a015288ad55115573b5b25f4bcd668489f1b88b4137ea8563980706672f` |
| 自主首题成功 | 已证明一次：MFW 候选经独立重放验证并获本地权威 oracle 接受；不代表泛化验收 |

一题成功只证明该配置在该题上成功，不声明无训练污染或泛化通过率。结束后先汇报，不自动进入 M2。后续仍为 **API 接题 → OpenCode 自主解题 → 控制层 API 提交**；本地首题不冒充平台全流程完成，TSecBench 另需明确授权。
