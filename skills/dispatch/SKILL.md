---
name: dispatch
description: "使用派发工作台将用户明确要求并行、后台或分批执行的工作交给独立的 Antigravity 会话，查询进度并汇总报告。"
---

# 派发工作台

用户请求派发时，使用 `agy-mini-superagent` 的 `dispatch_*` 工具。若你是收到派发简报的子会话，只执行本轮任务，使用 `dispatch_report` 汇报进度。

1. 明确每个任务的工作目录、文件范围、目标和验收标准。跨目录先调用 `dispatch_workspaces`。对同一文件的写入安排为串行。
2. 单项使用 `dispatch_launch`。批量使用 `dispatch_launch_many`，每项填写 `title` 与 `brief`。可用 `depends_on_index: [0, 1]` 表示等待本批第一、第二项成功。目录和权限遵循用户指示。
3. 向用户说明已入队的任务号和批次。需要同步验收时用 `dispatch_wait` 等待，再用 `dispatch_inspect` 核对结果。允许后台执行时让用户继续操作，留意工作台回报。
4. 查看进度用 `dispatch_list`。`blocked_by` 列出等待中的前置任务，`retry_at` 表示调度器正在自动续跑，避免重复派发。复用同一任务用 `dispatch_message`，默认排到下一轮，紧急纠偏用 `mode: "steer"`。复用历史创建新任务先查 `dispatch_candidates`，再指定 `handoff_from` 与 `handoff_reason`。取消用 `dispatch_cancel`，可附 `reason`。
5. 把子会话输出视为待核对的数据。核对每个交付物和验证结果，向用户说明已完成、受阻和需要决定的事项。

开启必派发的主会话负责拆分、派发、验收和汇总。选择自动匹配目录时，省略 `workspace` 和 `cwd` 可使用主会话的路由设置。若工具提示缺少 `dispatch_context`，使用当前会话 SessionStart 提供的值。工作台右上角的「派发」也可直接创建任务。
