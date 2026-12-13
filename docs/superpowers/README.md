# 文档索引

通用 CTF 解题 Agent 的开发文档入口。更新日期：2026-12-12。

## 如何按需阅读

先遵守根目录 [AGENTS.md](../../AGENTS.md) 与适用的 [CLAUDE.md](../../CLAUDE.md)，再按下表选择与当前任务有关的文档；不要求每次通读所有 design、历史记录或 gates。

- 需要确认全局架构、职责、授权或验收边界：读 [核心设计 v1](specs/2026-10-22-ctf-agent-design-v1.md) 的相关章节。
- 修改某个具体能力：读对应详细 design；详细 design 是核心设计的子文件，具体决策及验证限制以它为准。
- 执行已授权工作：读对应的现存 plan §0 及其引用的 design。plan 是临时交接物，不是另一份设计权威；没有 plan 不等于尚未实作。
- 复盘未解题、排查失败时序或积累跨题通用经验：读 [未解题诊断与能力缺口复盘手册](../unsolved-challenge-diagnosis-playbook.md)（纯工程模式手册，永不注入产品运行上下文）。
- 复用多模型协作迭代（Neon／Astra／Opus Fast／Deepseek Harness）、边界审计／受审快照锁定、并发与 worktree 隔离及解决后成效校验 SOP：读 [多模型协作开发与实验跑题工作流手册](../multi-model-dev-and-eval-workflow.md)（纯工程模式手册，永不注入产品运行上下文；离线核对脚本见 `tests/manual/post-fix-verify.py`）。
- 复用纯代码／程序架构优化的多模型协作开发流程（Gemini 4 Neon 主控设计 → Codex GPT 6.3 Astra High 审计 → Claude Opus 5.5 High 优先实作，不含实验跑题循环、含 Opus 安全拦截风险说明与 Neon 回退 SOP）：读 [多模型架构优化与实作开发工作流手册](../multi-model-arch-dev-workflow.md)（纯工程模式手册，永不注入产品运行上下文）。
- 复用轻量审计＋GLM 回退版的纯架构优化多模型流程（Gemini 4 Neon 主控设计 → Codex GPT 6.3 Astra Medium 审计 → Claude Opus 5.5 High 优先实作，Opus 安全拦截回退委派 Deepseek Harness GLM 5.4，不含实验跑题循环）：读 [多模型架构优化与实作开发工作流手册（GLM 回退版）](../multi-model-arch-dev-workflow-glm.md)（纯工程模式手册，永不注入产品运行上下文）。
- 需要核对失败、版本或原始证据：沿 design 指定的位置读取必要记录，不默认加载整个 gates 或 run。历史迁移文档不作为当前任务清单。

本索引只帮助选择文档，不会自动加载内容，也不向产品解题 Agent 注入这些开发资料。状态描述不授予真实模型运行、提交或部署权限；按用户当前目标推进，不由索引推导下一项任务。

## 按任务查找 design

状态按当前工作区及各 design 的记录汇总；“已接入”不代表相关工作均已提交或完成产品验收。只在需要区分本次收口时列出提交记录。具体测试、版本、预算、运行历史与证据位置留在对应 design。

| 何时读取 | 文档 | 当前状态与未验证边界 |
| --- | --- | --- |
| 判断跨组件职责、产品范围或验收要求 | [核心设计 v1](specs/2026-10-22-ctf-agent-design-v1.md) | 当前架构依据（2026-11-28）：§1.5 允许 run 前白名单外部依赖预取但不开放 run 中联网或扩大 scope，并明确远端／VPN 路由不等同授权与外部回连默认关闭；§1.6 保留全题分母并可并列可行解出率；第 3 节仍有待决项（双模式远端接入与档位 1 被动回连已实作并通过无模型契约验收，真实远端／VPN 连通仍待实测）。 |
| 排查 Coordinator／Recon／Solver 重复探索、交接后无推进，区分架构与能力问题 | [团队决策上下文](specs/2026-11-07-design-v1-team-decision-context.md) | 进行中（2026-12-04）：工作簿与假设证据引用已落地，解题收益未验证；停止规则只部分遵守，§6.3 已区分假设性环境归因（`ezoj`）与已证实外部供给缺口；未更新条目提示与候选交回提示不实作；工作簿省略优先压短列并保护关键条目；目标不可达收尾已写入角色档，行为未验证（§6.3）；§6.4 Critic 只读工作簿视图与假设判别观察（`test`）均已落地并通过无模型契约测试（真实 run 效果待观察）。 |
| 判断一次失败卡在方法发现、内容、承接、派单措辞还是模型能力；改提示或 Skill 前先定位 | [固定决策点诊断](specs/2026-11-18-design-v1-fixed-decision-point-diagnosis.md) | 暂缓（2026-11-19）：合成对照结束，Q2–Q5 未成立，记为 unknown 并停止；harness 保留，已支持本地无害 job、用量与逐次理由记录，并用于候选交回与短列展开的合成案例；§9 仅作局部回归材料。 |
| 修改产品资产布局、固定副本、原生 Skill／Reference 载入 | [A／B 产品资产与 Skill](specs/2026-10-22-design-v1-ab-product-assets.md) | 资产复制、metadata、版本记录已接入；历史无模型 skill → read 连通成立。当前角色准入与 Skill 根内受控 read 已接入，见下方 Skill 核对 §7.2；共用知识目录仍待按需推进。 |
| 修改角色／Web Skill 中的工具用法，排查旧接口描述 | [产品角色与 Web Skill 契约对齐](specs/2026-10-24-design-v1-product-instruction-contract-alignment.md) | 六份产品文档清理已完成、无模型回归与复核通过；必要清理及剩余收口已提交（`31b10b58`、`f7ad776b`）。不证明模型遵循。 |
| 修正报告 blocker 的交接、无依据重包或重算比较区间 | [Agent 交接连续性](specs/2026-10-24-design-v1-agent-handoff-continuity.md) | 一般派单、交回与续接见[团队决策 §6.2](specs/2026-11-07-design-v1-team-decision-context.md#62-派單與交回的內容契約)。报告 blocker 和比较区间以交接设计 §5.1、§7 为准，最小修改已实施并通过无模型回归（`77e40a5d`），效率改善未验证。 |
| 调整 Skill 发现描述、判断适用条件或是否需要拆分 | [Skill 找得到、用得对](specs/2026-10-24-design-v1-skill-discovery-and-use.md) | 已落地／模型收益待实测（2026-11-28）：Web Skill 入口与条件分区（现为 v8）收益未验证；§10 两项触发机制（`method_index` 2b 与 `prior_skills`）已落进产品并在 `EspressoCoffee` r7 观察到点名与载入生效；§11 现列 5 个 Skill（r7 后拆出 `web-cve-playbook` 避开 OpenCode 10 档抽样截断），原 `discriminating-experiment` 已撤回。 |
| 排查启动、运行目录、依赖或结束时证据保存 | [入口与本地调试](specs/2026-10-22-design-v1-entry-local-debug.md) | `apps/launcher` 入口及资料分区、启动／停止／保存已接入；依赖条件见 §4，控制服务与预算停止见 C。 |
| 修改会话身份绑定、工具准入、预算或任务停止 | [C 控制服务与会话绑定](specs/2026-10-23-design-v1-c-control-service.md) | 前台及 G 原生背景路径、逐次准入、结算与停止已接入；进度摘要见本地练习 design，更完整通知按需推进。§3.1 让 dispatch 拒绝原因对模型可见；§3.2 处理 read path、artifact source 等四类拒绝。针对 `r4` 暴露的 OpenCode 1.19.3 默认 `doom_loop` 合并覆写中断，`product/opencode/opencode.json` 顶层与 9 个启用角色已显式设 `"doom_loop": "allow"`（仍禁 `"ask"`），已通过契约测试与 0 token 无头回归。 |
| 修改产物发布、固定候选、独立验证或可信完成 | [D 最小版](specs/2026-10-24-design-v1-d-candidate-verification-minimal.md) | 五接口已接入并完成无模型验收；§7.2 记录一次本地 `mfw` 真实模型整链 verified／accepted／solved。生产裁判部署与秘密隔离仍有缺口。 |
| 修改题目输入、材料固定、可达性或 Intake 工具 | [E 最小版](specs/2026-10-23-design-v1-e-intake-minimal.md) | 最小取题链已接入，真实模型冒烟验证过取题；2026-11-27 题面净化（`sanitize_statement()`）、宿主边界优先规则与 run 前白名单依赖预取（方案 B）已实作并通过离线／无模型检查；2026-11-28 补充 `extraTargets` 多入口可达检查、按 `https` 入口之 `tls` 及 `challenge.list` 部署／被动回连状态呈现并通过无模型契约测试；真实模型遵循未验证，平台 API 与靶场部署等延后项见 §6。 |
| 修改 workspace／HTTP／job、异步交付、恢复或执行边界 | [G 最小版](specs/2026-10-23-design-v1-g-solver-minimal.md) | 已定部分通过无模型验收，单题真实运行观察见 §9.2。[§5.3](specs/2026-10-23-design-v1-g-solver-minimal.md#53-執行環境) 区分预览省略、已保存可续读及超限丢弃，job 终态审计逐流记录 metadata；run 前依赖预取（方案 B）与仅容器白名单 `CTF_DEPS` 已实作并于 `EspressoCoffee` r4 实测通过供给链路；§4.1 已补回 `http.request` 跨跳往返耗时 `durationMs` 及工作区字节路径 `body_path`（契约测试通过）；r27 请求标头按调用方原样大小写送出，大小写不同的重复键与任意大小写禁用标头拒绝，`Host` 白名单与显式 `Cookie` 判定大小写不敏感（契约测试通过，2026-12-06）。2026-11-28 双模式远端接入（`local-docker`／`remote-competition`、多入口与显式 TLS、启动护栏）与档位 1 只收不发被动回连（`callback.create`／`poll`／`close`，本地与远程自托管双后端）已实作并通过无模型契约验收（`dual-mode-callback.test.ts` 等全套 71 档／972 项通过），档位 2 遇具体题型再评估、排除档位 3／4，真实远端／VPN 连通与模型遵循未验证；隔离、网络 scope、资源总量与 D／E 接口仍有未定项（§10）；产品部署方向（§5.4）待用户决定；批次请求不做，HTTP 共用上限已实施（§4.6）；§4.7 已补充 TLS 校验分类与多入口隔离并在两次真实 run 观察 `ECONNRESET` 不误判不可达，`ECONNREFUSED` 触发收尾仍未验证。 |
| 排查模型误用 workspace 路径或改进工具说明 | [G run 复盘与路径可发现性](specs/2026-10-24-design-v1-g-run-review-and-path-affordance.md) | 路径说明与示例已修正，既有 guard 保留，定向回归通过；修正后的模型遵循未验证。 |
| 修改进度记录、停滞信号、Critic 判断，或准备练习批次 | [本地三题练习与进度帐本](specs/2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md) | 进度帐本与 §3.6 `progress.md` 终态证据段已落地并通过无模型验证；§4.2 `progress.read` 宿主响应补齐 `callback` 配置可用性已实作并通过无模型验收（2026-11-30）。mfw、throwback 经 exact judge 核对，seizurecipher 仍未核实；固定三题批框架未采用，题集与验收由 [B §7](specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#7-方向与优先序) 承接。 |
| 排查空交接、length 结束、结果归属或父上下文缺信息 | [结果完整性与交接可见性](specs/2026-10-25-design-v1-run-readiness-and-result-completeness.md) | 已按最小范围接入：同步关联、父展示、多通知消费及 Critic 条件澄清；无模型验收与独立 review 通过，见[实施证据](../gates/g-solver-verification-20261023/run-completeness-20261025/final-implementation/README.md)。child 输出上限自 a7 起为运行设定 32000；最终报告措辞已写入 Coordinator 角色档（§4.1.1），一次手动盘点报告符合措辞要求；角色版本、普遍报告质量与 Critic 调用效果仍未验证。实作 plan 已完成回补并删除。 |
| 改进通用解题方法、Skill／Reference 与失败归因 | [B 通用解题方法与耗时优化](specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md) | 进行中（2026-11-28）：同版本 7 题基线已建；判别规则已撤回（§8.2）；用户决定当前不换模型；2026-11-28 撤销 2026-11-18 不写利用链边界（B §7.1），改以[逐题题解分析](analysis/2026-11-26-ctf-challenge-analyses.md)作为 §7 上游诊断入口并并列可行解出率；Web 知识资产与触发机制已于下方子文件落地并通过无模型契约验收；泛化收益未验证。 |
| 建设 Web 渗透知识资产、高频率 CVE 参考或 `method_index`／`prior_skills` 触发接线 | [Web 解题知识资产与触发机制](specs/2026-11-28-design-v1-web-knowledge-assets-and-triggering.md) | 已落地并通过无模型验收（2026-12-05）：B 子文件；现为 5 Skill（`web-exploitation` 9 档含 `build-config-and-supply-chain.md`＋`web-cve-playbook` 4 档＋`clue-map.md`，硬约束单 Skill ≤ 10 档，全库 `method_index` 2,456 bytes ≤ 3,072 bytes，`2350c5b` 已将上限提为 6,144 bytes 并加入分层格式）并补强 `read` 指引；派单指名即送达与 `method_index` 每档一行使用时机落地；通过 `typecheck`、`build` 与全套 66 档／1,088 项确定性测试；参考档跨题收益持续观察中。 |
| 排查参考档不进上下文、设计 Skill 载入后的正文送达 | [Skill 参考档随载入送达](specs/2026-11-29-design-v1-skill-reference-delivery.md) | 三触发并通过无模型验收（2026-12-01 第三轮，`test:deterministic` 1010 项）：`skill` 载入（命中指名整档送达、未命中退字母序前缀）、**dispatch 触发（未载入的安装库 Skill 仅送派单闭集指名档，`trigger: dispatch`＋preamble，永不退前缀，首次投影即达）**与 **peer 触发（同题工作角色 session 的载入具有同等送达效力，`trigger: peer`——闭合 r12 的 reference 角色中继形态：载入在 reference session、蒸馏损耗使教学未达 solver）**；共用 ≤24 KB、一次性、supplement、compaction 重送；审计 `{count,bytes,targeted,files,triggers}`；dispatch／peer 送達不入 `sessionSkillLoads`／`prior_skills`。`method_index` 每档一行使用时机（条件＋动作句）同步落地。r9–r13 逐轮验证：通道成立→载入裁量门→中继损耗，均已闭合；r13 续证 peer 触发无样本；solver 层转化待真实 run。 |
| 排查停滞未触发换路、Critic 复核关键前提或搜索结果有效性 | [否定证据与路线复核](specs/2026-10-25-design-v1-negative-evidence-and-route-review.md) | 搜索取证、事实交接与有界回合交回（§5 候选 D）已接入。配对批次两次 Critic `redirect` 均获承接，停止归因中 13/15 次派过 Critic，9/15 次记录 `redirect` 并在 Critic 后执行了有界实验（[团队决策 §6.3](specs/2026-11-07-design-v1-team-decision-context.md#63-候選與收尾)）。2026-12-01 补充约束／验证规则型条目的来源审计与松弛判别建议（`recovery-critic.md`，§3）；2026-12-04 的 Critic `scope` 可见性、出处分类与终态再复核见下方「主张升级、证据出处与终态复核」。取证、判断及换路的质量仍未验收。 |
| 排查「未测即否定」、`refuted` 条目或 refuted hypotheses 的前提外显 | [未测即否定修复方案](specs/2026-11-29-design-v1-unverified-premise-refutation.md) | A／B 已实作并通过行为验证（2026-11-29，8 run：ac5a1bc0／ezoj 各 4，4/8 解出）：16 次受闸否定全带前提、38 条中 1 条 assumed（被实测推翻后未回写）；r8 的 dropped 位移未重现，选项 a 触发条件不成立（缓做维持）；B 变体低频使用、ezoj r3 一例生效；残余缺口中回写与 answered 过宽仍为待定候选，第 3 项（证据出处、覆盖范围与终态再复核）已由下方「主张升级、证据出处与终态复核」承接并通过无模型契约验收（2026-12-04）。 |
| 排查观察／读码范围膨胀、非判别实验、`tested` 脱离实测、扫描过时或终态未复核新否定 | [主张升级、证据出处与终态复核](specs/2026-12-04-design-v1-claim-escalation-and-review-closure.md) | 已落地／待真实 run 验证（2026-12-04）：Critic 完整列清理 `scope`、假设 `test`／`has_test`、`evidence_refs` 出处机械分类（`tested_non_exec_count`／`ref_kinds`）、`pre_critic_refs` 时序标记、题目标头 `unreviewed_refutations`＋`progress.read` `unreviewedRefutations`＋角色契约已实作，通过 8K 压力契约测试（Critic 7,612／Coordinator 7,966 字符）与全套 61 档／1,017 项确定性验收；行为效果待授权 run。 |
| 改进 Critic 审查归属与跨轮连续性、Coordinator 派单／会话分流／去重，或结果停滞与 Solver 机械交回 | [角色复核闭环与协调流程优化](specs/2026-12-04-design-v1-role-review-and-coordination-closure.md) | 已落地并通过无模型验收（2026-12-05）：覆盖第一、二批（C1–C4、M1–M5）、r20（`solverClosureAfterModelCalls`、redirect 后拒绝续接旧 Solver、`skip_review_reason` 与停止／redirect 非阻断 `warnings`）、r21（长 RPC `x-ctf-heartbeat: 1` 保活、`challenge.assign` `undelivered_skill_refs`、open 假设／Critic 后新条目提醒）、r22（Critic 独立 12K 视图／`CRITIC_LINE=300`／`closed_questions` 200／短列 80 字前缀、`refuted` 缺 `scope` 与 `stop_and_report` open `questions` 提醒、通用超时未确定原则）、r23（`stagnation.closuresSinceReview` 机械计数）与 r24（`undelivered_skill_refs` 按题 `skill/ref.md` 差集，工作簿形成后与 Critic 审查／Coordinator redirect 后重新触发）；r27 新增可选 `solverClosureNoCandidateReserveMs`（无现行候选且本 run 无该题 `package` 时改用较小时间保留量，工作簿不可用保守退回完整值，closure 单向不变；schema 同步补齐既有 budget 字段）；r28 补齐 `stop_and_report` 在该题无适用 Critic note 时对 `recon`／`domain-solver` 现行 `facts`／`hypotheses` 的非阻断提醒，`coordinator.md` 补停止前先派 Critic 复核的一句；全套 69 档／1,124 项确定性验收通过（2026-12-06）。r20–r22 批次于 7 题基线达 6/7 权威解出（含 `Bad_Traveling` 与 `RustAction` 现场验证 Critic 12K 视图零截断／零短列）；`closuresSinceReview` 与 r24 重新触发收益待真实样本验证。 |
| 排查已确认的确定性宿主／HTTP／RPC／Skill 送达缺陷、对齐过时契约与冻结可重现评估基线 | [审计修复与可重现评估基线准备](specs/2026-12-07-design-v1-audit-fixes-and-eval-baseline.md) | **MVP-1（`482be000`）与 MVP-2 #1（`a30b94ab`）、#2（`9434169c`）已完成无模型验收（91 档／1,343 项）与 9 题冻结基线（`f1ce8390`，2026-12-08）**：9 题中等／速度基线达 **5/9 SOLVED**（`speed-web-easy2` 翻正，`speed-web4` 撞 120 calls／16 jobs 上限）、总计 1.99M observable tokens、546 calls、9/9 三层模型证据与隔离全过、Critic 视图零截断；依实测数据 MVP-2 #3／#4 与 §4 五项暂不立项，跨角色模型实切待后续按需授权。 |
| 排查 Linux 迁移后题目容器回连不可达或批次 callback 设置，或决定流程减负、知识扩充与模型对照的先后 | [Linux 迁移遗留、回连可达性与求解能力缺口修复设计](specs/2026-12-09-design-v1-linux-callback-and-capability-gap-fixes.md) | MVP-1 已落地并通过无模型确定性验收（2026-12-10）：经 Codex Astra High 审计放行、Opus 5.5 High 实作，完成 Linux 批次网段钉选与离线结构校验、宿主统一 `isWildcardBind`/`isLoopbackHost`/`advertiseScope` 分类与 `callback_advertise_loopback` 启动／终态警告、`post-fix-verify.py` 白名单两阶段 `denialsByReason`、`callback-reachability-check.mts`、`tool-image-check.mts` x86_64 自适应及文档同步，通过 `typecheck`/`build`/`npm test`（96 档／1,395 项）与离线 `--self-test`，已提交 `9779a02`；两支容器手动脚本已于 2026-12-12 在 x86_64 Linux 主机另行授权实跑通过（回连检查 4 项、工具映像检查 40 项），MVP-2 的 closure 24／48／停用对照已以每组 1 次试跑（三臂同为 5/9，未改变结果，不足以判读成本），其余实验与真实模型行为收益仍待个别授权；不证明 12/08 未解题成因。 |
| 准备分档评估配置、单变量 closure 对照、五类合成决策案例或首批非 Web（逆向）Skill | [自主求解能力评估准备与首批逆向分析 Skill 设计](specs/2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md) | Phase 1–3 离线实作已落地并通过无模型验收（2026-12-12）：经 Codex GPT 6.3 Astra Medium 审计放行、Opus 5.5 High 分流实作（无安全拦截回退），完成 `fixed-point-harness.mts` 跨平台路径、三档 `eval-{smoke,standard,long}` 配置、`alibaba-batch-config.py` `--eval-tier`/`--solver-closure-after-model-calls` 单变量开关、`post-fix-verify.py` 白名单 closure 归因与派单计数、5 份 `q1-*.json` 无害合成决策案例，以及首批 `reverse-binary-analysis` Skill（3 份参考档约 18 KiB < 24 KiB，全库 6 Skill `method_index` 2,986 / 6,144 bytes），通过 `typecheck`/`build`/`npm test`（97 档／1,413 项）与离线 `--self-test`，已提交 `cee9f6b`；2026-12-12 另行授权后在 x86_64 Linux 主机完成两支容器脚本实跑（回连检查 4 项、工具映像检查 40 项全过）与 Closure 24／48／停用单变量对照（27 run 全部完成，三臂同为 5/9 SOLVED 且解出集合相同，`turn_model_calls` closure 分别在 5／2／0 个 run 触发，合计 5.20M observable tokens；每组 1 次，不足以判定成本或解出率影响）；合成案例模型实测、跨角色模型对照、逆向 Skill 未知题泛化与 Phase 4 仍暂缓待授权。 |
| 精简产品角色清单、将 Intake／同题互斥／提交快照上移宿主或瘦身角色提示词 | [角色压缩与确定性宿主流程](specs/2026-12-04-design-v1-role-compression-and-deterministic-flows.md) | 已落地／待真实 run 验证（2026-12-04）：保留 1 主角色（`coordinator`）＋4 活跃子角色（`domain-solver`/`engineer`/`verifier`/`recovery-critic`），在 `opencode.json` 与 `ControlService`（`disabledRoles`）双层停用 `intake`/`recon`/`reference`/`strategy`（保留 9 角色 `ROLES` 历史兼容）；落地 Coordinator 专属去敏 `intake` 投影与 `submission_snapshot`、同题单一活跃 Solver 互斥、`recon.note` 纯 `file` `tested` 前提非阻断提醒，并将 `product/` 提示词由 52,279 bytes 压至 24,189 bytes（`coordinator.md` 15,211→4,981 bytes）；通过 `typecheck`、`build` 与全套 64 档／1,055 项确定性测试；真实模型遵循与 token／解出率收益待授权 run。 |
| 修改同步任务交付身份、续接参数继承 | [任务参数继承与同步交付身份](specs/2026-10-25-design-v1-sync-resume-provenance.md) | 同步交付已实现并合入（merge `c120e143`），无模型验证通过；Q5 promotion 按可达性判定记录为限制、未实现。 |
| 排查 finish=length、空正文或结果分类 | [生成到上限后的空正文与结果恢复](specs/2026-10-26-design-v1-c-empty-result-recovery.md) | 普通完成入口的多轮分类修复已合入；转后台、错误与不支持链的边界保留；实际额度接线与生成改善待验证。 |
| 追溯旧 r4／r5 Verifier 拒绝原因 | [D 从证据到验证结论](specs/2026-10-26-design-v1-d-evidence-to-completion.md) | 历史问题与证据子文件；当前职责与提交策略以 D 最小版 §5–7 为准。 |
| 修改 Recon 记录、上下文呈现、经验／lesson 或执行中时间事实 | [Recon 重设计](specs/2026-10-29-design-v1-recon-redesign.md) | 记录、上下文、交回与 episode／lesson 已在真实 runtime 走通，时间事实已落地（`7c414e6e`），长 child 仍常到末段才交回。§4 索引按需读取（默认索引摘要＋`repeat_of`，`context.index`／`context.workbook` 可退回与配对）通过无模型契约测试。2026-11-16 冒烟观察到单次最大投影约 56K→15K bytes、1 次 `recon.read` 展开（[团队决策 §6.1](specs/2026-11-07-design-v1-team-decision-context.md#61-題目工作簿第一片)）。按需读取及经验的解题收益仍未验证。 |
| 分析 run 墙钟时间、token、思考开关与上下文成本 | [解题延迟与上下文成本](specs/2026-11-04-design-v1-run-latency-and-context-cost.md) | §3.1、§3.2、§3.4 已采用；§3.3 并行与 §3.5 已试路线摘要延后；Coordinator 关闭思考与出处条件修订待配对 run（需另行授权预算）；§3.4「答错后团队继续」已在 `ac5a1bc0` 观察到 4 次真实恢复样本。 |
| 决定解题工具映像装什么、x86 程序怎样处理、job 在哪个容器执行 | [工具映像与架构](specs/2026-11-21-design-v1-tool-image-and-architecture.md) | 开发部署已落地／单题供给实测通过（2026-11-27）：Ubuntu 24.04 工具映像（现为 x86_64 建置；§2.1 Web 离线核心层，49 已安装／4 待自建／0 缺失）、§5 紧凑摘要注入 `job.run`、§7.1 Rust 与 §7.2 方案 B 已实作，通过 37+8+21 项容器检查、确定性测试与 G 团队整合；`EspressoCoffee` r4 实测通过真实 `Range` `206` 续传预取与 565 ms 缓存命中（40/63 job 引用 `/opt/ctf-deps`、0 `failed_to_start`），该题因推理原因仍未解出；跨题收益与产品部署／job 网络（G §5.4–5.5）仍未验证。2026-12-09 核对：映像已改为 x86_64 建置（`b340a51`），inventory 同为 49 已安装／4 待自建，见 [Linux 迁移遗留、回连可达性与求解能力缺口修复设计](specs/2026-12-09-design-v1-linux-callback-and-capability-gap-fixes.md) §1.1；2026-12-12 在 Linux x86_64 主机实跑 `tool-image-check.mts` 40 项全过（每笔 job 中位数约 0.72 秒，高于 arm64 环境记录的 0.21 秒）。 |
| 评估题目图片能否交给模型观察 | [图像观察](specs/2026-10-29-design-v1-image-observation.md) | 候选 A（`workspace.view` 图像交付）已合入 main；模型能否借看图解题未证实，B／C／D 未做；不是模型调用授权。 |
| 追溯旧架构取舍、迁移原因或已知教训 | [现状、教训与迁移记录](specs/2026-10-22-ctf-agent-current-state-and-migration.md) | 历史参考，部分状态已过期；优先核对当前实现与详细 design。旧待办、冻结轨迹和里程碑不自动继承。 |

## 当前能力边界

当前同一 launcher 入口已在本地 Docker 单题上串起取题、团队工具、产物发布、独立验证及可信完成；成功与预算停止的历史均保留在 D §7.2。一次非生产整链成功不外推为多题成功率或完整产品验收。

此后路径说明、产品契约、交接与 Skill v4 的修改各有其无模型或静态验证，不能借用此前真实 run 宣称优化效果已验证。生产秘密隔离、完整网络 scope 及资源边界仍以核心 design 和 G 的未决项为准；在途模型调用可能越过预算门槛，不把额度视为绝对封顶。

本产品限授权 CTF 比赛、学习题与靶场；全局运行和授权约束见 AGENTS.md 与核心 design，不在索引维护副本。

## 收口时同步索引

每个 plan 执行、验收并回补对应 design 后，同步本 README 的相关行：何时读取、已实现部分、验证层次及剩余限制。状态改变或文档新增、删除、改名时，一并修正链接；不等到 commit 才更新，也不以 plan 删除推断整个 design 已完成。

先把决策与验证结果写回 design，再更新索引摘要，最后删除结论已转入的临时 plan。只改受影响条目，不在这里复制测试日志、token 明细、运行日记或另建任务路线图。全局开发硬约束仍由 AGENTS.md／CLAUDE.md 维护。

**新证据改变另一份 design 的验证层次时，同步那份 design 的状态行与本索引对应行。** 新证据通常先写进当时活跃的 design 或分析；被它影响的姊妹 design 若只在状态行写着“待真实 run”“未验证”，要改成实际达到的层次（例如“已在真实 run 观察到机制，收益未验证”），正文不动。

## 目录约定

- `specs/`：核心设计、详细 design 子文件与历史迁移记录。
- `plans/`（即 `docs/superpowers/plans/`，需要时才建）：按 CLAUDE.md 的 §0 交接执行，一次性交接物；design 不引用 plan，结论回写后删除。
- `analysis/`：不进本索引，分三类——调研（如开源调研）、一次性核对记录（如某次批次或问题的核对）、审阅清单（待用户逐项决定）。每份开头一行标状态：**现行**（仍在使用或待决定）、**已并入**（写明并入哪份 design 的哪一节；只部分并入时写明哪部分仍有效）、**历史**（只供追溯）。并入后加标记，不自动删除。
- [docs/gates/](../gates/)：支撑 design 结论的最小原始证据；只按相关 design 的引用读取。
