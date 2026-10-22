# 文档索引

通用 CTF 解题 Agent 项目的设计与计划文档。**开工先读 spec、roadmap 和当前里程碑 plan**；历史不作为待办。

**最近完成的主线：** [M1 自主首题](plans/2026-10-20-m1-autonomous-first-challenge-plan.md) 已记录 MFW b2 获本地权威 oracle 接受。该结果只证明这一题的一次成功；不代表泛化能力，也不自动启动 M2 或新模型批次。旧 M1／M1B 轨迹继续冻结。

## 活文档与里程碑记录

| 文档 | 作用 |
| --- | --- |
| [`specs/2026-10-14-general-ctf-agent-system-design.md`](specs/2026-10-14-general-ctf-agent-system-design.md) | **权威设计 spec**：系统意图、架构、平台契约、状态与恢复、验证门槛。一切以它为准。 |
| [`plans/2026-10-16-ctf-agent-mvp-roadmap.md`](plans/2026-10-16-ctf-agent-mvp-roadmap.md) | **当前路线图**：把设计切成 M0→M5+ 的 MVP 里程碑，每个里程碑一份可验收产物。 |
| [`plans/2026-10-17-m0-host-foundation-plan.md`](plans/2026-10-17-m0-host-foundation-plan.md) | **M0 detailed plan — COMPLETE (2026-10-17)**：任务与验收均为可勾选候选框；T9b 后移 M2。 |
| [`plans/2026-10-18-m1-solver-loop-plan.md`](plans/2026-10-18-m1-solver-loop-plan.md) | **冻结／历史 M1 COMPLETE（仅轨迹①）**：OpenCode 独立验收 3/3，既有交付截至 `baed7fa` 已 push；新增偏移实现归档清理见 plan 文末。轨迹②–⑥属 M1b，进度见下一行。 |
| [`plans/2026-10-19-m1b-trajectory-2-plan.md`](plans/2026-10-19-m1b-trajectory-2-plan.md) | **冻结／历史 M1b 轨迹② COMPLETE**：百炼 DeepSeek v4 Flash 正式验收 3/3。 |
| [`plans/2026-10-20-m1-autonomous-first-challenge-plan.md`](plans/2026-10-20-m1-autonomous-first-challenge-plan.md) | **已完成并留档**：MFW 选题部署、产品接入、oracle 闭环、一次真实自主运行和结果记录；另记录 host-first 开发与 Docker 打包顺序。 |
| [`plans/2026-10-20-m1b-trajectories-3-6-plan.md`](plans/2026-10-20-m1b-trajectories-3-6-plan.md) | **冻结历史**：保留 DVGA 与轨迹资料；原 §0.5 已被独立主线取代，不再是当前清单。 |

开发采用 **host-first → Docker 验证**：先在隔离工作区记录并使用主机开发依赖、命令和外部配置，便于迭代调试；产品流程跑通后，再封装实际需要的工具依赖并验证 Docker 内路径。当前 solver 镜像只有启动与靶场网络冒烟证据，尚无容器内完整求解证据。后续模型批次须单独获 token 预算授权；M2／TSecBench 未启动，变更与提交仍按用户授权执行。自主首题、Docker 整题运行与 API 全流程属于不同证据。

## 目录约定

- `specs/` — 设计。当前只有一份权威版；`specs/archive/` 放被取代的前身。
- `plans/` — roadmap 与各里程碑 detailed plan；**每个里程碑启动时**才新增对应计划。`plans/archive/` 放废弃计划，`plans/history/` 放历史复盘，均不自动构成待办。
- `reviews/archive/` — 对 spec / plan 的历史评审，按评审对象命名。目前没有进行中的评审，故只有 archive。

## 工作流

1. 读权威 spec 建立全局认知 → 读 roadmap 看里程碑切分与验收门槛。
2. 启动某个里程碑 → 在 `plans/` 生成它的 detailed plan → 实现 → 验收 → 合并 → 开下一个。
3. review 的发现折回**当前里程碑的 plan**，不折回 roadmap、不推翻已验收的里程碑（避免旧计划那种「累加累加」死循环）。

## archive 里有什么

| 文档 | 说明 |
| --- | --- |
| [`specs/archive/2026-10-13-...design.md`](specs/archive/2026-10-13-ctf-solving-agent-design.md) | brainstorm 前身，已被权威设计取代。 |
| [`plans/archive/2026-10-15-...implementation.md`](plans/archive/2026-10-15-general-ctf-agent-system-implementation.md) | 旧的 391KB 单体计划，水平分层+累加膨胀导致死循环，已废弃。加固细节可按需取用。 |
| [`reviews/archive/2026-10-14-...design-review.md`](reviews/archive/2026-10-14-general-ctf-agent-design-review.md) | 对权威设计 spec 的分轮评审（可能含尚未处理的意见，需要时查阅）。 |
| [`reviews/archive/2026-10-15-...implementation-review.md`](reviews/archive/2026-10-15-general-ctf-agent-system-implementation-review.md) | 对上面那份单体计划的审计。 |
