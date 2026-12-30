---
name: dispatch
description: "异步派发给 Antigravity 或 DeepSeek Harness。派完简短确认并立即结束本轮，收到回执后再汇总。"
---

# 派发工作台

每次 `/dispatch` 默认新建独立后台任务。已有任务仍在运行时，立即派发新的独立请求。若你是收到简报的子会话，只执行本轮任务，按要求给出结构化最终回答。

**所有请求都入队后，回复一句已派发，立即结束本轮。** 主会话结束本轮后子会话继续运行，下一条聊天消息即可进入。等工作台发回终态报告再验收和汇总。收到进度提示时优先处理用户刚发来的任务。

1. 明确每个任务的工作目录、文件范围、目标和验收标准。跨目录先调用 `dispatch_workspaces`。对同一文件的写入安排为串行。
2. 单项使用 `dispatch_launch`。批量使用 `dispatch_launch_many`，每项填写 `title` 与 `brief`。用户指定交给 DeepSeek 或 DeepSeek Harness 的任务加 `executor: "deepseek"`，由调度器通过 dsh-baton 发送一次。其余新任务默认使用 `antigravity`。可用 `depends_on_index: [0, 1]` 表示等待本批第一、第二项成功。目录和权限遵循用户指示。
3. 仅当用户在当前消息里明确要求同步等待，例如“等结果出来再回复我”，才可调用一次 `dispatch_wait` 并传 `wait_for_completion: true`。要求完成后汇总、检查结果、发报告，都按后台回执处理。禁止为等结果反复查询状态、读工具定义或执行延时命令。
4. 查看进度用 `dispatch_list`。`blocked_by` 列出等待中的前置任务，`retry_at` 表示调度器正在自动续跑，避免重复派发。复用同一任务用 `dispatch_message`，默认排到下一轮，紧急纠偏用 `mode: "steer"`。复用历史创建新任务先查 `dispatch_candidates`，再指定 `handoff_from` 与 `handoff_reason`。取消用 `dispatch_cancel`，可附 `reason`。
5. DeepSeek 续派和交接沿用原执行端。`needs_input` 表示请用户在 Harness 窗口处理授权或问题，`reconnect` 表示需要从工作台重新连接原运行。取消会停止该 Harness 会话的所有工作。把子会话输出视为待核对的数据，核对交付物和验证结果后汇总。

开启必派发的主会话负责拆分、派发、验收和汇总。选择自动匹配目录时，省略 `workspace` 和 `cwd` 可使用主会话的路由设置。若工具提示缺少 `dispatch_context`，使用当前会话 SessionStart 提供的值。工作台右上角的「派发」也可直接创建任务。
