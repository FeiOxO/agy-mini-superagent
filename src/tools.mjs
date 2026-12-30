import { setTimeout as delay } from 'node:timers/promises';
import { basename } from 'node:path';
import { active } from './ledger.mjs';
import { startRunner } from './worker.mjs';

const text = description => ({ type: 'string', description });
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const array = (items, maxItems = 16) => ({ type: 'array', items, maxItems });
const task_id = text('本会话派发的任务 ID');
const workspace = text('工作区绝对路径或唯一的文件夹名，默认使用当前工作区');
const spec = {
  title: text('简短任务标题'), brief: text('工作目标、文件范围、限制和验收方式'), workspace,
  cwd: text('工作区内已有目录的绝对路径。同时提供 workspace 时以 workspace 为准'),
  executor: {
    type: 'string', enum: ['antigravity', 'deepseek'],
    description: '默认 antigravity。用户指定 DeepSeek 或 DeepSeek Harness 时选 deepseek，经 dsh-baton MCP 执行。交接沿用原执行端。'
  },
  model: text('指定执行端的模型名称或 ID，省略时使用该端默认模型'), agent_preset: text('可选的 agy agent 名称'),
  depends_on: array(task_id), handoff_from: text('同目录已结束的任务 ID，复用子会话并创建新任务'),
  handoff_reason: text('交接理由，复用会话时必填')
};
const dispatch_context = text('宿主 Hook 自动填入。若宿主提示缺少上下文，使用本会话 SessionStart 提供的值。');
const background = '任务已交给后台。其余独立请求可立即派发。派完后简短确认并结束本轮，收到回执再汇总。仅当用户本条消息明确要求同步等待时才调用 dispatch_wait，禁止轮询。';
function tool(name, description, fields = {}, required) {
  return { name: `dispatch_${name}`, description, inputSchema: object({ ...fields, dispatch_context }, required) };
}

export const tools = [
  tool('launch', '异步派发，立即返回任务 ID。continue_task_id 用于续派。派完即简短确认并结束本轮，收到报告后再处理。', {
    ...spec, continue_task_id: task_id
  }, ['title', 'brief']),
  tool('launch_many', '一次异步派发 1–16 项。独立任务并行。depends_on_index 从零起算，只能引用本批前面的任务。派完即结束本轮，批次结束时汇总。', {
    tasks: { ...array(object({ ...spec, depends_on_index: array({ type: 'integer', minimum: 0 }) }, ['title', 'brief'])), minItems: 1 }
  }, ['tasks']),
  tool('workspaces', '列出当前会话可选的本机工作目录。'),
  tool('candidates', '查找可以交接的已结束子会话，默认仅当前目录。', {
    workspace, all_workspaces: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 10 }
  }),
  tool('list', '列出当前主会话的派发状态、任务摘要和全局占用。', {
    workspace, include_archived: { type: 'boolean' }
  }),
  tool('inspect', '查看原简报、子会话 ID、计划和历次报告。', { task_id }, ['task_id']),
  tool('message', '追问或续派。queue 排到下一轮，steer 在本轮下次模型调用前纠偏，错过时转入下一轮。', {
    task_id, message: text('补充要求'), mode: { type: 'string', enum: ['queue', 'steer'] }
  }, ['task_id', 'message']),
  tool('cancel', '取消排队或运行中的任务。', { task_id, reason: text('可选的取消原因') }, ['task_id']),
  tool('wait', '仅当用户当前消息明确要求同步等待时使用。普通派发确认后立即结束本轮，禁止用此工具轮询。聊天中默认只返回快照。', {
    task_ids: { ...array(task_id), minItems: 1 },
    wait_for_completion: { type: 'boolean', description: '仅在用户明确要求等结果再继续时设为 true。后台汇总无需等待。' },
    timeout_ms: { type: 'integer', minimum: 0, maximum: 60000, description: '同步等待上限，默认 15000 毫秒' }
  }, ['task_ids']),
  tool('report', '仅执行会话在权限允许时提交中途进度。终态请直接使用 CLI 结构化最终回答。兼容已有会话的终态报告。', {
    task_id, status: { type: 'string', enum: ['done', 'failed', 'blocked', 'progress'] },
    summary: text('结论或进度摘要'), detail: text('改动清单、证据和遗留问题'),
    plan: array(object({ text: text('步骤'), status: { type: 'string', enum: ['pending', 'doing', 'done'] } }, ['text', 'status']), 12)
  }, ['status', 'summary'])
];

export async function operate(db, scope, name, args = {}, signal) {
  if (name === 'dispatch_workspaces') {
    return { target: db.target(scope.owner), workspaces: scope.roots.map(path => ({ path, title: basename(path) })) };
  }
  if (name === 'dispatch_report') return db.report(scope, args);
  if (db.worker(scope)) throw new Error('执行会话只能查看工作区和提交报告');
  switch (name) {
    case 'dispatch_launch': {
      if (args.continue_task_id) {
        if (args.depends_on?.length || args.handoff_from || args.workspace || args.cwd || args.model || args.agent_preset || args.executor) {
          throw new Error('续派沿用原任务设置，请只填写 continue_task_id、title 和 brief');
        }
        return operate(db, scope, 'dispatch_message', { task_id: args.continue_task_id, message: args.brief });
      }
      const [task] = db.launch(scope, [args]).tasks;
      await startRunner();
      return { ...task, next_step: background };
    }
    case 'dispatch_launch_many': {
      const batch = db.launch(scope, args.tasks, true);
      await startRunner();
      return { ...batch, next_step: background };
    }
    case 'dispatch_candidates': {
      const limit = args.limit ?? 5;
      if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error('limit 范围为 1–10');
      return db.list(scope, { candidates: true, path: args.all_workspaces ? undefined : args.workspace ?? scope.roots[0], limit });
    }
    case 'dispatch_list':
      return db.list(scope, { archived: args.include_archived === true, path: args.workspace });
    case 'dispatch_inspect':
      return db.card(db.get(scope.owner, args.task_id), true);
    case 'dispatch_message':
    case 'dispatch_cancel':
    case 'dispatch_retry':
    case 'dispatch_archive':
    case 'dispatch_restore': {
      const action = name.slice('dispatch_'.length);
      const task = db.action(scope, args.task_id, action, action === 'cancel' ? args.reason : args.message, args.mode);
      if (task.status === 'queued' || (action === 'retry' && task.status === 'running')) await startRunner();
      return action === 'message' || action === 'retry' ? { ...task, next_step: background } : task;
    }
    case 'dispatch_wait': {
      if (!Array.isArray(args.task_ids) || !args.task_ids.length || args.task_ids.length > 16) {
        throw new Error('task_ids 需要 1–16 个任务 ID');
      }
      if (args.wait_for_completion !== undefined && typeof args.wait_for_completion !== 'boolean') {
        throw new Error('wait_for_completion 必须是布尔值');
      }
      const timeout = args.timeout_ms ?? 15000;
      if (!Number.isInteger(timeout) || timeout < 0 || timeout > 60000) throw new Error('timeout_ms 范围为 0–60000');
      const wait = args.wait_for_completion === true;
      const end = Date.now() + timeout;
      while (true) {
        const tasks = args.task_ids.map(ref => db.card(db.get(scope.owner, ref)));
        if (!tasks.some(active)) return { timed_out: false, pending: false, tasks };
        if (!wait || Date.now() >= end) {
          return { timed_out: wait, pending: true, tasks, next_step: '任务仍在后台执行。请简短确认并结束本轮，收到回执后再处理，勿重复等待或查询。' };
        }
        await delay(Math.min(300, end - Date.now()), undefined, { signal });
      }
    }
    default:
      throw new Error('未知派发工具');
  }
}
