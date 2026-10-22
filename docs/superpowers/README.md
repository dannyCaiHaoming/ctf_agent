# 文档索引

通用 CTF 解题 Agent 项目的设计与计划文档。**开工先读 spec、roadmap 和当前里程碑 plan**；历史不作为待办。

**唯一当前主线：** [真实 Web 解题闭环与方法固化](plans/2026-10-20-m1-autonomous-first-challenge-plan.md)。MFW 首题已成功，Throwback、Seizure-Cipher 未解出；S1 长会话修复及 S2 cookie session/脱敏诊断均有无模型验证。Throwback S3 首次 run 因 60 steps 到顶停止；按用户要求移除额外限制后重试一次，run 持续 771 秒并越过 300 秒，最终无候选自然结束。两次均证明 OpenCode、10-17 模型与 HTTP/session 工具连通，但 Skill 方法效果和整题结果未证实。详见[初次运行](../gates/m1-web-validation/throwback-s3-20261021.md)与[重试记录](../gates/m1-web-validation/throwback-s3-retry-20261021/result.json)。旧 M1／M1B 轨迹仍冻结，历史“下一步”不再执行。

## 活文档与里程碑记录

| 文档 | 作用 |
| --- | --- |
| [`specs/2026-10-14-general-ctf-agent-system-design.md`](specs/2026-10-14-general-ctf-agent-system-design.md) | **权威设计 spec**：系统意图、架构、平台契约、状态与恢复、验证门槛。一切以它为准。 |
| [`plans/2026-10-16-ctf-agent-mvp-roadmap.md`](plans/2026-10-16-ctf-agent-mvp-roadmap.md) | **当前路线图**：把设计切成 M0→M5+ 的 MVP 里程碑，每个里程碑一份可验收产物。 |
| [`plans/2026-10-17-m0-host-foundation-plan.md`](plans/2026-10-17-m0-host-foundation-plan.md) | **M0 detailed plan — COMPLETE (2026-10-17)**：任务与验收均为可勾选候选框；T9b 后移 M2。 |
| [`plans/2026-10-18-m1-solver-loop-plan.md`](plans/2026-10-18-m1-solver-loop-plan.md) | **冻结／历史 M1 COMPLETE（仅轨迹①）**：OpenCode 独立验收 3/3，既有交付截至 `baed7fa` 已 push；新增偏移实现归档清理见 plan 文末。轨迹②–⑥属 M1b，进度见下一行。 |
| [`plans/2026-10-19-m1b-trajectory-2-plan.md`](plans/2026-10-19-m1b-trajectory-2-plan.md) | **冻结／历史 M1b 轨迹② COMPLETE**：百炼 DeepSeek v4 Flash 正式验收 3/3。 |
| [`plans/2026-10-20-m1-autonomous-first-challenge-plan.md`](plans/2026-10-20-m1-autonomous-first-challenge-plan.md) | **唯一当前主线**：记录 MFW 结果、S1/S2 状态、Throwback S3 真实 run 及 S4–S6 条件。旧 A–E 快照保留。 |
| [`plans/2026-10-20-m1b-trajectories-3-6-plan.md`](plans/2026-10-20-m1b-trajectories-3-6-plan.md) | **冻结历史**：保留 DVGA 与轨迹资料；原 §0.5 已被独立主线取代，不再是当前清单。 |

**当前边界：** Throwback S3 的累计 10M observable-token 批次已执行完毕（首次运行加用户明确授权的一次重试；累计可观测 3,406,307 tokens）。后续真实模型批次需新的单批授权。不启动 TSecBench，不提交；保留现有未提交改动。自主首题与 API 全流程分别取证，M0／M1 历史完成不代表陌生题自主求解。

## 目录约定

- `specs/` — 设计。当前只有一份权威版；`specs/archive/` 放被取代的前身。
- `plans/` — roadmap 与各里程碑 detailed plan；**每个里程碑启动时**才新增对应计划。`plans/archive/` 放废弃计划，`plans/history/` 放历史复盘，均不自动构成待办。
- `reviews/archive/` — 对 spec / plan 的历史评审，按评审对象命名。目前没有进行中的评审，故只有 archive。

## 工作流

1. 读权威 spec 建立全局认知 → 读 roadmap 看里程碑切分与验收门槛。
2. 当前切片复用现行 detailed plan；新里程碑另行授权后规划。实施 → 验证 → 汇报停止；提交/合并、下一切片及模型批次分别按授权执行。
3. review 的发现折回**当前里程碑的 plan**，不折回 roadmap、不推翻已验收的里程碑（避免旧计划那种「累加累加」死循环）。

## archive 里有什么

| 文档 | 说明 |
| --- | --- |
| [`specs/archive/2026-10-13-...design.md`](specs/archive/2026-10-13-ctf-solving-agent-design.md) | brainstorm 前身，已被权威设计取代。 |
| [`plans/archive/2026-10-15-...implementation.md`](plans/archive/2026-10-15-general-ctf-agent-system-implementation.md) | 旧的 391KB 单体计划，水平分层+累加膨胀导致死循环，已废弃。加固细节可按需取用。 |
| [`reviews/archive/2026-10-14-...design-review.md`](reviews/archive/2026-10-14-general-ctf-agent-design-review.md) | 对权威设计 spec 的分轮评审（可能含尚未处理的意见，需要时查阅）。 |
| [`reviews/archive/2026-10-15-...implementation-review.md`](reviews/archive/2026-10-15-general-ctf-agent-system-implementation-review.md) | 对上面那份单体计划的审计。 |
