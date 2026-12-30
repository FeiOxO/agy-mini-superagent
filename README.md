# Mini Superagent · 反重力派发工作台

从主会话派出后台任务，继续自己的工作。用中文侧栏看任务进展，按任务追问或处理失败。执行端使用本机的 Antigravity CLI，沿用本机反重力账号、模型额度和权限策略。

## 开始使用

在反重力桌面端打开一个本地项目和一个新会话。从辅助面板打开 **派发工作台**，点 **＋ 派发**，填写工作目录、任务标题和要求。点 **添加并行任务** 可创建批次。前置任务选项决定执行顺序。

也可以在主会话连续发送多条 `/dispatch`。每条默认创建独立任务，主会话确认派发后即可处理下一条消息。子会话在后台并行执行，结算后回报。反重力在主会话生成回复时会暂存新消息。要在主会话忙碌时直接提交任务，点侧栏的 **＋ 派发**。

以下请求会创建一个批次。

```text
/dispatch 并行做两项只读检查。一项找 README 过时的安装说明，另一项找缺少测试的模块。
把结果交给第三项汇总，第三项要等前两项都成功后再开始。把批次号发给我。
```

点击标题可看完整简报、子会话 ID、计划、历次报告和追问入口。追问默认排到下一轮。选 **本轮纠偏** 可在子会话下一次模型调用前插入补充要求。若本轮已经结束，补充要求会在成功或正常结束后转到下一轮。工作台的 **待处理** 筛选收集失败、受阻、中断和缺少明确结论的任务。

**主会话模式** 默认为按需派发。选 **必派发** 后，插件提示当前主会话负责拆分和验收，并通过 `PreToolUse` 拦截常用的直接文件写入与编辑工具。终端和其他 MCP 工具仍由宿主管理。可固定一个工作区，或自动匹配任务标题和简报前 200 字中的工作区目录名。仅命中一个目录名时使用它，其他情况使用首个工作区。切回按需派发即可恢复直接编辑。

## 安装和校验

验证环境为 Windows、Antigravity 桌面端 2.43.1、`agy` 1.6.4、Node.js 24.22.1。需要支持 `node:sqlite` 的 Node.js 22.13 或更新版本。使用反重力自带的 `sidecar_sdk`，运行时依赖由宿主和 Node 提供。

在源码目录或解压后的插件目录执行以下 PowerShell 命令。安装器会探测可用的 Node，生成便携 ZIP，给本机副本写入运行时的绝对路径并调用反重力安装命令。

```powershell
.\install.ps1
agy plugin list --json
agy plugin validate "$env:USERPROFILE\.gemini\config\plugins\agy-mini-superagent" --strict
```

使用 `.\install.ps1 -NodePath 'D:\node\node.exe'` 指定运行时。仅打包用 `.\install.ps1 -PackOnly`。便携 ZIP 位于 `dist`，解压后可再次运行安装器。已有旧版时等任务结束，运行 `.\install.ps1 -Update`。从 0.1.0 升级时自动迁移 SQLite 账本，保留任务、报告和待投递回执。0.2.0 至 0.2.2 共用账本版本 2。

桌面端从辅助面板加载 Sidecar。工作台跟随反重力切换深浅主题，未收到宿主主题时使用系统配色。CLI 也能用派发工具。若旧会话尚未加载插件，请新建会话，检查插件列表中的 `agy-mini-superagent` 是否启用。

## 工具和行为

| 调用 | 行为 |
| --- | --- |
| `dispatch_launch` | 传 `title` 和 `brief`。返回任务 ID，子会话 ID 在 `agy` 初始化后可查。`continue_task_id` 在原任务上追加简报。 |
| `dispatch_launch_many` | 一批 1–16 项，先整批校验。`depends_on_index` 从 0 起算，引用本批前面的项。`depends_on` 可引用当前主会话的任务 ID。 |
| `dispatch_workspaces` | 查看当前会话的本地目录及派发目标。`workspace` 接受唯一目录名、根目录或其内部目录的绝对路径。`cwd` 可指定已有目录。显式的 `workspace` 优先。 |
| `dispatch_candidates` | 列出最近七天可复用的已结算会话。默认 5 项，`limit` 支持 1–10。用 `handoff_from` 及 `handoff_reason` 创建同目录后继任务。 |
| `dispatch_list` | 查询本会话的任务、名额和全局并发。`blocked_by` 列出待完成的依赖。`include_archived` 包含已归档记录。 |
| `dispatch_inspect` | 按 `task_id` 查看简报、计划、待处理追问和最近 60 条报告。 |
| `dispatch_message` | 传 `task_id`、`message` 追问或续派。`mode` 默认为 `queue`，`steer` 在当前轮的下一次 `PreInvocation` 注入。 |
| `dispatch_cancel` | 取消排队任务或终止执行中的本轮进程。可附 `reason`。已经写入的文件需另行检查。 |
| `dispatch_wait` | 传 `task_ids`。聊天中默认立即返回快照，`pending` 表示仍有在途任务。仅在当前消息明确要求同步等待时传 `wait_for_completion: true`，默认等 15 秒，`timeout_ms` 上限 60000。 |
| `dispatch_report` | 执行会话在权限允许时可提交 `progress` 和 `plan`。默认从 CLI 结构化最终回答接收结果，兼容已有会话提交的 `done`、`blocked` 或 `failed`。 |

例如，以下参数让第三项等待前两项。

```json
{
  "tasks": [
    { "title": "核对说明", "brief": "只读核对 README 中的安装命令。" },
    { "title": "检查测试", "brief": "只读列出测试覆盖的主要缺口。" },
    { "title": "整理建议", "brief": "按影响范围汇总两个检查结果。", "depends_on_index": [0, 1] }
  ]
}
```

## 调度与回报

- 每项任务有独立的 `agy --no-server` 进程和会话，多个任务可以共享目录。并行修改应划分文件范围，或用依赖排序。需要交互授权时可能返回受阻或失败。每轮最长 60 分钟。
- 若 `dispatch_report` 被拒且缺少最终结果，工作台将本轮标为受阻。CLI 以空成功结束且事件流缺少原因时，插件只核对该子会话日志末尾最多 4096 字节中的最后一条事件，按时间和错误类型识别本轮拒绝。账本仅记录受阻说明。
- 默认全局 6 个并发位，按登记先后认领已就绪的任务。等待依赖时释放并发位。每主会话默认 64 个名额，统计活跃任务和 24 小时内更新过的未归档结算任务。归档可释放名额。整批超限时全部拒绝。
- 仅 `done` 放行依赖。前置任务失败、受阻或取消会连带取消后续排队任务。先处理前置条件，再从侧栏重试。中断任务需要手动重试。
- CLI 报告 HTTP 408、429、5xx 或可识别的网络瞬时错误时，保留并发位，按 15、30、60 秒退避，已有子会话时原地续跑。`retry_at` 和 `retry_health` 可查预计时间、次数及最近故障。等待期间可取消。业务失败、权限阻塞和目录准备失败直接回报。自动续跑可能遇到部分已生效的操作，执行端会先核对已有成果。
- 子会话 `Stop` 提供 `fullyIdle=false` 时，插件记录后台收尾，在宿主允许时请求一次续轮。若进程退出时仍有未确认的后台活动，按 `blocked` 处理。这个机制依赖宿主的空闲信号，尚缺 DSH 的逐个后台作业巡检和超时终止接口。
- 进度报告即时入账，主会话活跃时通过 `PreInvocation` 按任务合并提醒，间隔至少 60 秒。桌面端 Sidecar 使用 Agent API 向原主会话投递终态，首批全部结算后发送一条汇总。投递失败按 2、4、8 秒退避，之后留给主会话下次运行时读取。每条回执有固定编号，认领租期为 30 秒。若宿主已接收但确认丢失，可能再次收到相同编号。
- CLI 独立使用时可用 `dispatch_wait` 和 `dispatch_inspect` 主动读取。跨桌面端与 CLI 的会话跳转取决于宿主的会话可见性，可在任务详情复制 ID 后用 `agy --conversation <ID>` 续接。
- 本地账本默认位于 `~/.agy-mini-superagent/dispatch.sqlite`，包含简报、目录、报告和会话映射。归档只改变工作台记录的可见性。启动及桌面端运行期间自动归档七天前结算的记录。可用环境变量 `AGY_MINI_HOME` 指定数据目录，`AGY_MINI_WORKERS` 设置并发上限，默认 6，可设 1–16。修改后重启反重力，使后台进程使用一致的设置。
- `AGY_MINI_MAX_TASKS` 设置会话名额，`AGY_MINI_RETRY_MS` 设置退避毫秒数，例如 `15000,30000,60000`，设 `off` 关闭自动续跑。`AGY_MINI_WORKER_AGENT` 指定默认执行代理，单项 `agent_preset` 优先。
- 本版聚焦派发、回流和工作台。原 DSH 的输入框 `@` 选择器、每日工作区、语音和完整历史分析页未移植。侧栏提供工作区选择、批次计数、成功率及耗时中位数。

## 可选的任务独立目录

设置 `AGY_MINI_TASK_ROOT` 后，每项新任务在工作区的 `<目录名>/<任务 ID>` 下执行。默认创建空目录。可用 `AGY_MINI_PREPARE` 指定准备程序及参数的 JSON 数组，参数中的 `{dir}` 会替换成目标绝对路径。准备程序在任务目录的父目录运行，需在 10 分钟内创建目标目录。续派、交接和自动续跑复用原目录。任务目录由项目维护者管理。

在 Git 项目中，可在启动反重力前设置以下环境变量，使每个任务从当前提交创建独立的 worktree。

```powershell
$env:AGY_MINI_TASK_ROOT = '.agy-tasks'
$env:AGY_MINI_PREPARE = '["git","worktree","add","--detach","{dir}","HEAD"]'
```

## 开发验证

在 Git 源码仓库运行以下命令。协议测试使用受控 CLI 替身。可选的浏览器验收需要本机反重力 SDK、Playwright 和 Chromium，可用 `PLAYWRIGHT_MODULE` 和 `CHROMIUM_BIN` 指定两者路径。

```powershell
node --test "test/*.test.mjs"
node test/sidecar-smoke.mjs
agy plugin validate . --strict
```

功能设计参考 wychmod 的 [dsh-mini-superagent](https://github.com/wychmod/dsh-mini-superagent) 0.10.4。源码仓库的 `docs/design.md` 记录了已有方案、适配依据和验收范围。
