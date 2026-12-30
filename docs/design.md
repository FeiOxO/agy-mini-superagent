# 派发工作台的移植范围

## 调研基线

2026-12-30 在 Windows 上对照本机 `dsh-mini-superagent@0.10.4` 的 `README.md`、`src/tools.js` 和 `src/dispatch.js`，目标宿主为 Antigravity 桌面端 2.43.1 与 `agy` 1.6.4。参考插件由 wychmod 发布，采用 MIT 许可。本项目独立实现相应行为。

| 已有能力 | 能解决的部分 | 仍需实现 |
| --- | --- | --- |
| 内置 Swarm 与 `swarm_board` | 协作、成员在线状态、消息、提及关系、会话导航 | 以持久任务为单位的依赖队列、重试、归档和批次结算 |
| `dsh-baton` 和 `dsh-fullstack-commander` | 由反重力指挥 DeepSeek Harness | 由本机 `agy` 直接执行和续接工作 |
| `agy-fast`、`agy-powertools` | 批量工具、会话快照、分支、遥测 | 可操作的派发工作台 |
| `svylabs/antigravity-taskboard` | 工作区任务清单、步骤、时间线 | 任务执行进程、依赖调度、自动回报 |

本机内置 `swarm/sidecars/swarm_board/README.md` 明确了看板的只读数据来源。`agy plugin list` 仅覆盖用户插件，内置插件须单独核对。公开检索和本机清单只能说明此次核验的范围。

## 设计决策

- 原插件直接调用 DSH 宿主的会话与界面服务。在 Antigravity 中，MCP 负责派发接口，Sidecar SDK 提供原生侧栏和 Agent API，Hooks 提供调用所属会话，`agy` 的结构化输出提供子会话 ID、进度和最终结果。
- 多个宿主进程共享一份用户级 SQLite 账本。每次认领、派发、变更、回报入箱都在事务内完成。任务以主会话为边界，路径按当前宿主声明的工作区校验。派发后调度进程可独立运行，重启时中断任务需要显式重试。
- 与原版保持十个 `dispatch_*` 工具的主要语义。批内依赖从零起算，只能引用前序项。整批先校验再入队。进度报告仅更新看板，终态按单任务或整批合并通知。续派保留原任务号，交接另建任务并复用会话历史。
- 每个子会话使用所选目录。并行写入同一文件时由派发者安排依赖。子进程沿用宿主权限控制，普通失败、拦截和取消均须可见。

## 验收

1. 使用双进程争抢、并发上限、依赖失败、会话越权、进程中断和重复投递验证账本。
2. 从 MCP 标准输入发起派发，用可控的 CLI 协议替身检验立即返回、流式输出、取消和续派。
3. 用本机 Sidecar SDK 启动工作台，检查真实界面和令牌保护。使用 `agy plugin validate --strict` 检查交付内容，核对安装后的插件清单。

## 参考

- [dsh-mini-superagent](https://github.com/wychmod/dsh-mini-superagent)
- [Antigravity Task Board](https://github.com/svylabs/antigravity-taskboard)
- [插件开发](https://antigravity.google/docs/build-plugins/) · [Sidecars](https://antigravity.google/docs/sidecars/) · [Hooks](https://antigravity.google/docs/hooks/) · [CLI Headless](https://antigravity.google/docs/cli/headless/)
