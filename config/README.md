# 当前配置与历史配置

CLI 默认使用 `release-profile.m1-opencode.example.json`，模型设置由其引用的 `opencode.m1.example.json` 提供。Provider 凭证仅通过 OpenCode 配置的环境变量引用注入。加载配置不证明余额或网络可用。

`release-profile.m1-td-bailian-20261019.json` 与 `opencode.m1-td-bailian-20261019.json` 是已完成的 b2 验收冻结配置；保留原字节，不因清理修改旧批次或恢复外部调用授权。

## 开发环境与配置使用

- 日常开发／调试采用 host-first：在隔离工作区准备 Node `>=24` 与 lockfile 依赖，CLI 默认入口通过 `tsx` 运行；OpenCode 版本按当前工作切片记录。先做产品路径迭代，不要求每次改动都构建 Docker。
- release profile 通过 `opencode.configPath` 指向 OpenCode JSON；provider key 使用 `{env:VARIABLE_NAME}` 引用，在进程启动时注入。真实题目 profile、私有 oracle 和 run 输出放在工作区外的 run-data，不提交答案、凭证或个人绝对路径。
- MFW b2 的实际 profile 与 OpenCode 配置保存在工作区外的 `run-data/m1-mfw/`。该配置记录在对应 run 证据中；它是该批次的运行配置，不是通用默认 profile。
- 产品流程在开发环境跑通后，再把实际需要的工具依赖打包进 `Dockerfile.solver` 并验证容器路径。当前 solver Docker 只有 CLI/OpenCode 启动和靶场网络冒烟证据，不能据此声称容器内整题求解已验证。

以下文件仅作历史证据，当前 loader/schema 已拒绝其直连模型格式：

- `release-profile.example.json`（旧 M0 stub 默认）
- `release-profile.m1.example.json`
- `release-profile.m1-bailian-deepseek-v4-flash.example.json`
- `release-profile.m1-t1-formal-20261019.json`（旧 b1）
- `release-profile.volcano.example.json`
- `release-profile.volcano-anthropic.json`
- `release-profile.volcano-payg.example.json`

这些文件被历史结果/冻结 manifest 引用，因此原位保留。新配置必须使用 OpenCode 格式；不要重新启用 JSON 动作协议。
