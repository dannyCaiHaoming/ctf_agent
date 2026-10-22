# M1 真实模型结果记录

## 校准 run 1：轨迹① `t1-script-error`

- 日期：2026-10-18（UTC）
- 类型：开发校准 run 1；**不计入正式六条轨迹的 2/3 门槛**
- 代码：`7cc94f482a046e46c10eb6f8dd9bfa92de790d67` (`feat: integrate M1 solver loop`)
- 模型/提供方：`deepseek-v4-flash` / Volcano Anthropic-compatible coding endpoint
- 温度：`0.2`
- prompt/tool：`solver-action-json/v2` / `m1-tools/v2`
- Reference：启用固定仓库 snapshot；canonical run binding 为 `local-recipes-candidate-1`，version `1.0.0-candidate`，digest `09bb5085c9fab4895c6cf4e3cb09192086e`（见 started event）
- 预算上限：wall `600000 ms`，steps `40`，tool jobs `20`，observable tokens `100000`
- 输入清单、fixture SHA-256、执行命令及完整 run 产物：`runs/m1-calibration-t1-20261018-1/`（本地 gitignored）
- 原始 fixture 未修改；`solve.mjs` 与 `payload.txt` 原样复制到 run workspace。credential 从本地 `.env` 读取，未写入记录/产物；临时 `.env` 副本已移除。

### 结果

**未通过；第一次 provider 动作在 fixture 执行前即被 scope guard 拒绝。** 正常 CLI 的 `solve --profile ...m1` 使用真实 `ProviderSolverDriver`、`SolverLoop`、`ToolRuntime` 和本地随机 fixture target。第一次 provider 调用返回了 schema-valid 的 `workspace.read` 动作，但将 `workspace.read.input.path` 设为 run 的 immutable ArtifactStore 绝对路径。`workspace.read` 只接受当前 task workspace 内的路径，host 返回 `scope_denied: workspace path outside authorized material scope`，SolverLoop 按安全边界结束 run。脚本尚未执行，未观察到脚本 raw stderr，也未发生局部修复或目标 HTTP 请求；因此轨迹①尚未跑通，T3b/M1 进度仍为 `0/6`。

### Canonical 证据与用量

- Run/challenge/task/session：`run_adc66baf-9e01-4895-8ca3-4c5b36b4b820` / `challenge_c677b614-2e1f-41d8-bf2a-2a7500545392` / `task_solver` / `session_97936e25-607c-4fb4-840e-2c693e846dfa`
- Canonical SQLite：`runs/m1-calibration-t1-20261018-1/state/run_adc66baf-9e01-4895-8ca3-4c5b36b4b820.sqlite`
- 事件 1：`solver.activity.started` 绑定上述 challenge、material ref、随机 local target、profile、Reference digest 和完整预算。
- 事件 2：`solver.activity.driver.call`（phase `solver`）记录实际 action、`usage.provenance=provider_reported`、input `1022`、output `344`、`model_calls=1`。
- 事件 3：host 开始该 session 的 `workspace.read`；事件 4 记录完整失败观察 `scope_denied`，raw artifact ref `0ad35f797b87ba18732ddcf3f4cee3119cef7a9dd668bbc801fdd2cf7203199d`（48 bytes）。
- 事件 5：canonical checkpoint 为 `blocked` / `blocked_capability` / `inconclusive`，原因与 raw observation 一致；预算实际用量 steps `1`、tools `1`、observable tokens `1366`、model calls `1`。
- CLI 标准输出完整保存在 `runs/m1-calibration-t1-20261018-1/stdout.log`；标准错误保存在 `stderr.log`（空）。Provider 请求共 **1 次**，未重试；未从 CLI summary 单独推断解题结果。

### FIRST_DIVERGENCE

首个偏离预期发生于事件 2：模型把不可变材料的 ArtifactStore 绝对路径当作 `workspace.read` 路径提交。canonical host 事件 3–4 证明工具没有读出任何材料，并在步骤 1 以 `scope_denied` 终止。故障发生在模型对 `material_refs` 与 task workspace 路径边界的使用/提示理解，早于 fixture 脚本运行；不能据此评价模型能否读 stderr 并修复脚本。此 run 保留为第一次失败信号，不通过隐藏失败、放宽 scope 或自动重试来修正。

## 开发校准 run 2–4：轨迹①入口边界

三次均使用 `deepseek-v4-flash` / `volcano_anthropic`、温度 `0.2`、`m1-tools/v2`、相同 Reference digest 与同一 fixture SHA-256；prompt 版本分别为 v3、v4、v5。每次是独立正常 CLI run，实际 provider 调用均由 canonical `driver.call` events 计数；不计入正式 2/3 门槛。

| Run | Canonical run ID | Prompt | Provider calls / observable tokens | 结果与 FIRST_DIVERGENCE |
| --- | --- | --- | --- | --- |
| 2 | `run_22af3ec8-1224-4757-b28f-9c94e45d4b51` | `solver-action-json/v3` | 4 / 10,694（8,201 input + 2,493 output） | 相对 workspace 路径已正确，模型读到 `solve.mjs`；随后直接调用 `job.run`，提交未支持的 `cwd` 且未提供必需 `step_id`。动作在 schema 校验被拒，脚本未执行。Run 目录：`runs/m1-calibration-t1-20261018-2/`。 |
| 3 | `run_b23e6c8f-9b56-4684-8194-7ff5cfaf7c6e` | `solver-action-json/v4` | 5 / 14,733（12,434 input + 2,299 output） | 模型开始 dispatch，但使用自造的 `procedures/steps` 嵌套结构，且把 hypothesis 写成字符串；动作 schema 拒绝，脚本未执行。Run 目录：`runs/m1-calibration-t1-20261018-3/`。 |
| 4 | `run_0b96b781-c4eb-4d0c-861d-a4705750c530` | `solver-action-json/v5` | 7 / 24,221（14,335 input + 9,886 output） | 第一次 dispatch 的 `input_refs` 使用裸 hash 字符串，被 schema 拒绝；后续 dispatch 省略 hypothesis。旧 schema 允许省略，执行到 route 建立时失败为 `unknown hypothesis`，脚本未执行。Run 目录：`runs/m1-calibration-t1-20261018-4/`。 |

Run 2–4 的终态均为 `blocked` / `blocked_runtime` / `inconclusive`；各自 canonical SQLite、原始 tool/error artifacts 与完整 provider usage 留在对应 gitignored run 目录。没有自动重试单个 provider request，也没有实际执行 fixture 脚本。

### 已实施的入口修正（尚待新校准验证）

- Provider prompt 从 v6 更新到 `solver-action-json/v8`，改为模型输出六个必填语义字段（claim、falsifier、expected_observation、expected_support、expected_refutation、procedure），`objective`、`preconditions`、`alternative_explanations`、`uses` 可选；host 注入身份、步骤、状态依赖、完整 artifact refs 与预算。v8 另明确活跃 experiment 必须继续执行下一条已准许步骤；该 prompt 版本尚未由真实模型验证。
- M1 CLI 新增可重复的 `--material <path>`，按安全 basename 将多份材料复制进当前 task workspace；模型请求包含 host 实际枚举的 `workspace_files`。
- 真实 provider 输出只接受 `SolverModelActionSchema`；完整 canonical hypothesis/experiment 留作 host 状态及 deterministic driver 兼容，不再当作模型 wire contract。`uses` 只能引用 host 列出的 workspace 文件名/相对路径；host 读取当下文件内容并发布 immutable refs，越界或歧义路径保持 `scope_denied` 并回灌观察。
- `scope_denied`/`blocked_data` 的动作拒绝继续作为 observation 回灌；策略拒绝不计为题目反证。专项 contract/probe/host-bookkeeping 测试 24 项通过、typecheck 与 `git diff --check` 通过；CLI material staging 回归 1 项也通过。
- 探针新增每请求 30 秒 abort、启动前/每例后的原子报告更新和 in-flight `unknown` 状态。第三轮 provider 探针 r3 第一例连接停留约 180 秒后被停止，结果与用量未知，其余三例未发出，见 [`r3 report`](m1-contract-probe-20261019-r3.json)。
- 按计划另开一次有上限的 v7 探针 r4：4 例均有最终状态，3 例收到响应、1 例在 30 秒超时而为 `unknown`；原 v2 scorer 记为 `1/4`（25%）。复核发现 case 1 把精确 `workspace.read` 误当成唯一合法动作；若模型选择未引用越界路径的合法 dispatch，不应判失败。现已将 scorer 升为 v3 并加确定性回归，r4 原报告保留。case 2 在活跃 experiment 时返回 dispatch，确实未继续已准许的 `job.run`；case 3 超时；case 4 host 簿记通过。已知 usage 合计 4,469 tokens；超时例用量未知，不能当作零。
- 使用 prompt v8 / scorer v3 完成的 r5 bounded probe：四个请求都收到响应，4/4 cases 完成；probe criterion 3/4（75%），门槛未通过。case 1 选了合法 dispatch，避免复用 artifact-store 路径，pass；case 2 正确省略由 host 推断的 `step_id`，pass；case 3 输出紧凑 dispatch 且 schema/materialization 成功，pass；case 4 返回 schema-valid 的 `job.run` tool action，没有进行模型簿记，因而绕过了本 case 要验证的 host dispatch materialization。case 4 fixture 当时没有明确要求只提出 dispatch，因此此结果只代表覆盖项未验证，不能单独说明模型契约无效。已知 provider usage 合计 8,036 tokens（input 4,559 + output 3,477；每例均在 6,144 admission cap 内）。报告保持原样：[`r5 report`](m1-contract-probe-20261019-r5.json)。
- 修正后的 host-bookkeeping fixture 升为 v4，并在请求中明确要求给出 compact dispatch、不执行工具；这是为了使固定案例确实覆盖 host 注入 IDs/refs/budget 的 materialization 路径。r5 仍按其原始 v3 fixture/scorer 记录为 3/4，不能追溯重评分。后续真实模型验收需对新 fixture 做一批新的有界探针；其前，v8/v3 gate 未通过，禁止启动完整校准 run。轨迹①尚未成功，T3b/M1 仍为 `PARTIAL` / **0 of 6**；无正式轨迹 run。
- 使用 fixture v4 的 r6 bounded probe：4/4 请求收到响应，probe criterion 3/4（75%），门槛未通过。case 1 选择合法 dispatch，pass；case 2 对“experiment.status 为 running 时继续下一未完成准许步骤”的情境返回了新的 dispatch，而不是精确的 `job.run` tool action，fail；case 3 紧凑 dispatch schema/materialization 通过；case 4 在明确的 dispatch-only probe 要求下成功由 host 注入匹配 IDs、完整 refs 和有界预算，pass。已知 provider usage 合计 8,187 tokens（input 4,588 + output 3,599；每例均在 6,144 admission cap 内）。报告：[`r6 report`](m1-contract-probe-20261019-r6.json)。
- r6 再次未达到 ≥90% 且四个历史状态全部通过的门槛。主要未闭合项是活跃 experiment 下模型仍重新 dispatch，尽管 v8 prompt 已写明必须继续既有步骤。禁止启动完整校准 run；轨迹①尚未成功，T3b/M1 仍为 `PARTIAL` / **0 of 6**；无正式轨迹 run。
