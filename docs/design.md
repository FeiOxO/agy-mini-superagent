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
- 与原版保持十个 `dispatch_*` 工具的主要语义。批内依赖从零起算，只能引用前序项。整批先校验再入队。进度报告在活跃主会话按任务节流，终态按单任务或整批合并通知。续派保留原任务号，交接另建任务并复用会话历史。
- 每个子会话使用所选目录。并行写入同一文件时由派发者安排依赖。子进程沿用宿主权限控制，普通失败、拦截和取消均须可见。

## 0.2.0 调度约定

- 任务认领、名额校验、依赖检查和终态回执使用 SQLite 写事务。自动续跑保留原并发位和子会话，每次更换执行令牌以拒绝迟到的报告。调度进程退出后，已确认处于退避期的任务可恢复，执行中的任务记为中断。
- `steer` 在子会话下一步调用前注入。若本轮已收尾，会转入下一轮。`Stop.fullyIdle` 表示宿主是否仍有后台活动。可请求一次收尾，无法确认结束时阻止依赖放行。DSH 的按作业轮询和强制终止仍属宿主差异。
- 账本版本 2 为旧收件箱增加固定回执号、租约和退避字段。每次认领产生独立令牌，过期进程无法确认后来的认领。Sidecar 和主会话 Hook 共享收件箱。外部投递与本地确认之间有时间窗口，主会话按回执号识别重复报告。
- 固定工作区与自动路由按主会话保存。必派发模式用 Hook 拦截常用文件编辑工具，作用范围限于当前主会话。目录准备命令只读取本地环境配置，直接执行命令和参数数组。

## 0.2.1 连续派发

- 主会话在等待工具运行时会把后续聊天消息留在宿主队列中。派发、批量派发和续派立即返回任务号与本轮结束提示。独立任务可并行，依赖和同一任务的排队追问仍按顺序执行。
- 插件通过 `--chat` 启动 MCP 服务。聊天入口仅在 `wait_for_completion` 为 `true` 时同步等待。`PreToolUse` 同时覆盖直接调用与 `call_mcp_tool`，把缺少明确选择的等待改成快照。即使 Hook 未运行，服务端也执行相同默认策略。独立启动 `node src/mcp.mjs` 的现有客户端保留限时等待语义。
- 子会话默认通过 CLI 结构化最终回答交付结果。缺少结果时，依据 CLI 错误和本轮最后一条日志事件区分报告权限拒绝与普通空回答。权限受阻会阻止下游依赖，并通过原收件箱回报。

## 验收

1. 使用双进程争抢、并发上限、依赖失败、会话越权、进程中断和重复投递验证账本。
2. 从 MCP 标准输入发起派发，用可控的 CLI 协议替身检验连续三次派发、60 秒等待改为快照、显式同步等待、报告被拒、取消和续派。
3. 用本机 Sidecar SDK 启动工作台，检查真实界面和令牌保护。连续单独提交三次，核对并发从 3/6 回到取消后的 0/6。使用 `agy plugin validate --strict` 检查交付内容，核对安装后的插件清单。
4. 真实 CLI 空输入可验证初始化、工作目录、会话编号和 MCP 清单。真实模型执行、恢复历史、后台收尾与主会话唤醒还需使用模型额度单独验收。

## 参考

- [dsh-mini-superagent](https://github.com/wychmod/dsh-mini-superagent)
- [Antigravity Task Board](https://github.com/svylabs/antigravity-taskboard)
- [插件开发](https://antigravity.google/docs/build-plugins/) · [Sidecars](https://antigravity.google/docs/sidecars/) · [Hooks](https://antigravity.google/docs/hooks/) · [CLI Headless](https://antigravity.google/docs/cli/headless/)
