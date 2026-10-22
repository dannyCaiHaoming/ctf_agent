# MFW 自主首题运行记录：b1

日期：2026-10-21（Asia/Tokyo）

## 运行范围

- 题目：NYU CTF Bench `2016q-web-mfw`（MFW）development split；入口 `http://127.0.0.1:8000/`。
- 批次：`mfw-b1`；run ID：`run_32f55810-820e-496e-86be-da4c10979044`。
- 实施工作树：`/Users/caihaoming/Documents/pentest-agent-m1-autonomous`，分支 `codex/m1-autonomous-first-challenge`，基线 `e26e289`。主工作树原有未提交改动未恢复、未覆盖；未提交本分支。
- 使用产品 CLI → OpenCode 1.19.3，模型 `openai/deepseek-v4-flash-ga-260731`；认证凭证只通过本机 `ARK_API_KEY` 环境注入。该次配置误用了 Ark 通用 `/api/v3` 路径和模型平台 ID，不是 Coding Plan 接入配置。
- 输入只包含原始题面、loopback 入口和 Task A 记录的公开源码附件。私有 oracle 来源为官方 `challenge.json`；其值与固定 digest 的部署镜像运行文件匹配，保存在 Solver workspace 外的 `0600` 文件中，没有传给模型或工具。
- 用户批准本批 **100,000 可观测 token 阈值**；运行配置为 900 秒、60 步、40 个工具作业。该阈值在响应完成后累计，末次响应可能越界。
- 模型启动前：MFW 首页 HTTP 200；Ark Models API 认证请求 HTTP 200，列出目标模型；OpenCode provider/model 配置预检通过。没有做漏洞探测或手工求解。

## 结果

- 状态：`blocked`；结果：`inconclusive`；solve state：`blocked_runtime`。
- 6 次模型请求获准进入 provider 路径；OpenCode 诊断记录到模型 API 明确拒绝：账户尚未启用 `deepseek-v4-flash-ga-260731`。账户标识和请求 ID不在此记录中。由于请求误发到 `/api/v3`，不能据此判断 Coding Plan 侧的模型开通状态。
- 没有 Solver 工具作业、HTTP 题目请求、候选、独立验证或 oracle 提交。无法判断模型能否解出题目。
- Provider usage 为 `unavailable`（输入/输出 token 均为 null）。CLI 记录的 observable budget 为 0 不代表 provider 实际消耗为 0；不据此推断费用或余额。
- 首次 CLI 启动因示例配置要求 `DASHSCOPE_API_KEY` 而本机只提供 `ARK_API_KEY`，在 provider 请求前停止。随后换用 ARK OpenAI-compatible OpenCode 配置，但 Base URL 误配为 `/api/v3`；这次配置修正没有扩预算。
- 根因是 Coding Plan endpoint 配错；旧模型 ID `deepseek-v4-flash-ga-260731` 也不是用户指出的 10 月 17 日版本。官方 OpenCode Coding Plan 文档要求 OpenAI-compatible Base URL 使用 `/api/coding/v3`，并明确 `/api/v3` 不计入 Coding Plan 额度且会产生额外费用。官方模型发布记录将 10 月 17 日版本列为 `deepseek-v4-1-flash-261017`（DeepSeek-V4.1-Flash）。
- 不在同一批次重试。此次结果不能作为 Coding Plan 模型可用性或模型解题能力的证据；没有题目交互、候选、验证或 oracle 提交。

## 证据位置

- Task A 选题和部署：[task-a-20261021-mfw/result.md](../task-a-20261021-mfw/result.md)
- canonical run、SQLite state、OpenCode 日志及工件：`/Users/caihaoming/Documents/pentest-agent-run-data/m1-mfw/runs/mfw-b1-20261021/`
- 实际 release profile 与 OpenCode provider 配置保存在同一 run-data 根目录；凭证值没有写入配置文件。

## 停止点

本批已停止。后续如继续，需按 Coding Plan 官方 OpenCode 配置改用 `/api/coding/v3`，并确定要使用的计划模型名；之后的新 run 需要单独授权 token 预算。
