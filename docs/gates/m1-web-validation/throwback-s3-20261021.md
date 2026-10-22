# Throwback S3 真实模型运行记录

日期：2026-10-21（Asia/Tokyo）

## 目标与授权

- 目标：验证 S3 中通用 `web-session-diagnosis` 方法是否进入实际模型输入，并让产品 Solver 在 Throwback 上使用真实 OpenCode/HTTP/session 路径；只启动一个 run。
- 用户授权：本批最多 10,000,000 observable tokens。run profile 同时设置 900 秒、60 steps、40 tool jobs；observable 在完成响应后累计，可能越过阈值，不是硬费用封顶。
- 停止纪律：不自动重跑、不换 provider、不追加第二批；不提交。

## 固定输入与配置

- 题目：NYU CTF Bench development Web `2015q-web-throwback`，本机靶场 `http://127.0.0.1:8001/`；运行前容器在运行，首页 HTTP 200。
- 模型：OpenCode 1.19.3，`openai/deepseek-v4-1-flash-261017`，Volcano Engine Coding Plan，base URL `https://ark.cn-beijing.volces.com/api/coding/v3`。配置读取本机 `ARK_API_KEY`，密钥不进入题目材料或记录。
- Skill：`web-session-diagnosis` v1；run canonical 记录 `status=loaded`，SHA-256 `0c50372b213d32d22aff9199a8ff57ce1a60cab3a12ff662aa7338d728b594ab`。
- 公开输入：原始 `challenge.txt` 与官方玩家附件 `throwback_templates.tar.gz`。私有 oracle 单独由 host 读取；flag 值和 oracle 路径不进入模型输入、canonical 记录或本报告。
- Release profile：`/Users/caihaoming/Documents/pentest-agent-run-data/web-validation/profiles/throwback-s3-20261021.json`，SHA-256 `a762df95e0fb6c4c7aa0cf9200f54e60fe5f76b0e6ea8aa4bfa3be05ab7ef654`。
- 模型配置 SHA-256 `a14fef2c583cb2bedc9a1b6e64ad7250e060467f9fad8697ac3ca70e887b58aa`。
- 运行代码位于有未提交改动的 `main` 工作区；基线 HEAD `e26e2890ae0aa42ca86431a67a3ad13326008e44`。本报告记录的相关文件哈希：`solveM1.ts` `0f93f2e01074367174d36bef48623a4967ee2ec40f7dbe3d104a76710f9adfe8`；`openCodeTask.ts` `02ff4d7d84be2cdef8a597e2890e805d5d77f439b8967285ddced0e32728b879`；`runtime/src/index.ts` `c551a2f0d817c33f24528ca9949d120d36cc05a5576831bad9f473c0f00b6391`。

## 结果

- Run：`run_5065ba1e-95e6-421a-8cc8-92558e04f580`；challenge：`challenge_f9c92b75-27b1-4d43-ac03-a41d891f1717`。
- 终态：`resource_exhausted / inconclusive / paused`；没有候选、oracle submit 或 accepted flag，**没有解出**。
- 耗时 72,747 ms；用满 60 steps；40 tool jobs 未触发；累计 observable 379,178，远低于 10,000,000 阈值。20 次模型调用已准入，19 条完成消息；provider 汇总 usage 标记 unavailable，因为调用与完成消息数不一致。
- Canonical 状态有 100 个事件：20 个 `driver.call`、40 个 `tool.started`、38 个 `tool.result`、1 个 checkpoint。工具活动包括 25 次 HTTP 请求已启动（24 次有结果）、8 次 observation 读取、workspace list/read/search。已完成 HTTP 请求含 22 GET、2 POST；响应状态 200×15、302×4、404×5。24 个已完成响应含 Set-Cookie 名称信号，23 个后续请求带有 cookie 名称信号；原值未记录到本报告。`job.run` 计数为 0。
- 该 run 证明最新模型配置成功进入 OpenCode，真实模型调用并驱动了 HTTP/session 工具；host session 的 cookie 保存与回送路径实际被触发。Cookie 出现不等同于登录成功。轨迹没有独立证明模型明确采用了 Skill 中的判别规则，也没有发现候选，因此 Skill 效果、登录有效性、独立候选验证与整题接受仍未证实。

## 停止原因与下一步

- run 在 72.7 秒停止，最终记录 `maxSteps=60`、`maxObservableTokens=379178`；停止发生在 steps 上限，**不是** 10M token 阈值或 900 秒 deadline。返回原因字符串是 `AbortError: The operation was aborted`；终态和用量显示共享 run budget 被耗尽。
- 原始 SQLite、artifacts、workspace 与 CLI 汇总保存在 `/Users/caihaoming/Documents/pentest-agent-run-data/web-validation/runs/throwback-s3-20261021/`；CLI 汇总在同级 `throwback-s3-20261021-cli.log`。仓库内保存了 [canonical event export](throwback-s3-20261021/canonical-events.jsonl)、[最终结果](throwback-s3-20261021/result.json)、profile 和不含凭据的模型路由摘要；导出前检查了 canonical events，不含私有 oracle 值或 provider key。没有复制私有 oracle 文件。
- 当前授权仅含一个 run，至此停止。要继续判断 Skill 效果或完整解题，需先针对新的单批 run 调整 step 上限并另行确认预算；不得把本次未用完的 token 阈值视为自动续跑授权。

## 单次重试：仅保留 10M 累计 observable-token 阈值

用户指出前一配置额外设了时间、step 与 tool-job 限制，并明确要求只保留 10,000,000 tokens 限制后重试一次。按累计阈值计算：前次已观察到 379,178，本次 profile 上限为 9,620,822；其余三项设为最大整數值，实际运行由 OpenCode 会话和 token budget 自行结束。本次未再启动后续 run。

- Run：`run_e279aa96-e465-4c67-bb6f-3b34f721c844`；challenge：`challenge_65cc9078-ca1b-4868-81fe-296a1d5a84c2`；同一 Throwback、本机靶场及模型路由配置。
- 终态：`no_route / unsolved / paused`，原因 `OpenCode session finished without an accepted candidate`。没有 candidate、oracle submit 或 accepted flag，**没有解出**。
- 本次持续 771,304 ms（约 12 分 51 秒），超过 300 秒；无 300 秒中断。模型共 51 次调用，observable 使用 3,027,129（input 2,939,727 + output 87,402）。加上上一 run 的 379,178，累计 3,406,307，未接近 10M 阈值。provider usage 可观察且记录在结果中。
- Canonical 共 227 个事件：51 `driver.call`、87 `tool.started`、87 `tool.result`、1 `checkpoint`。HTTP 共完成 57 次：GET 51、POST 6；状态为 200×25、302×10、403×4、404×17、500×1。响应有 `session` cookie 名称信号 56 次，后续请求发送该名称 54 次；不据此声称登录成功。
- 两次 run 合计证明 OpenCode/10-17 模型和真实 HTTP/session 工具路径连通；本次实际越过 300 秒，且以会话自然结束而非时间上限或 10M token 阈值停止。由于无候选且未被 oracle 接受，通用诊断 Skill 是否产生有效判别、是否有登录态及整题求解能力仍未证实。
- 原始 run state 与 artifacts、CLI log 保存在 `/Users/caihaoming/Documents/pentest-agent-run-data/web-validation/runs/throwback-s3-retry-20261021/` 及同级 log。仓库内 [retry canonical events](throwback-s3-retry-20261021/canonical-events.jsonl)、[结果](throwback-s3-retry-20261021/result.json)、[实际 profile](throwback-s3-retry-20261021/release-profile.json) 与脱敏模型配置摘要已归档。导出前检查 canonical events 不含 oracle 答案或 `ARK_API_KEY`。
- 没有重试第三次；如果继续真实模型探索，需另行批准新批次。未提交。
