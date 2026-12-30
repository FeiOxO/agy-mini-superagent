import { existsSync } from 'node:fs';
import { dataFile, Ledger, scopeFor } from './ledger.mjs';

function inject(message) {
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

function dispatchPatch(name, args, key) {
  const patch = { dispatch_context: key };
  // The host queues later chat messages while a tool is running. A timeout alone
  // is common in old model calls and must not turn a background dispatch into a wait.
  if (name === 'dispatch_wait' && args?.wait_for_completion !== true) {
    patch.wait_for_completion = false;
    patch.timeout_ms = 0;
  }
  return patch;
}

function contextPatch(call) {
  if (!call) return;
  const direct = /^mcp_agy[-_]mini[-_]superagent_ms_(dispatch_\w+)$/.exec(call.name);
  if (direct) return key => dispatchPatch(direct[1], call.args, key);
  if (call.name !== 'call_mcp_tool') return;
  const { ServerName, ToolName, Arguments = {} } = call.args ?? {};
  if (!/^agy[-_]mini[-_]superagent_ms$/.test(ServerName) || !/^dispatch_/.test(ToolName)) return;
  const serialized = typeof Arguments === 'string';
  const args = serialized ? JSON.parse(Arguments) : Arguments;
  return key => {
    const updated = { ...args, ...dispatchPatch(ToolName, args, key) };
    return { Arguments: serialized ? JSON.stringify(updated) : updated };
  };
}

function handle(payload) {
  const kind = payload.hookEventName;
  const patch = kind === 'PreToolUse' && contextPatch(payload.toolCall);
  const write = /^(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)$/.test(payload.toolCall?.name);
  if (kind === 'PreToolUse' && !patch && !write) return {};
  if ((kind === 'PreInvocation' || kind === 'Stop') && !existsSync(dataFile)) return {};
  if (payload.rootConversationId && payload.rootConversationId !== payload.conversationId && !patch) return {};
  const roots = payload.workspacePaths || payload.workspaceRoots || [];
  const paths = Array.isArray(roots) && roots.length ? roots : [payload.cwd];
  const scope = scopeFor(payload.conversationId, paths, process.env.AGY_MINI_RUN);
  const db = new Ledger();
  try {
    if (patch) return { overwrite: patch(db.register(scope)) };
    if (kind === 'PreToolUse') {
      if (!db.target(scope.owner) || db.worker(scope)) return {};
      return { decision: 'deny', reason: '此主会话已开启必派发，请使用 dispatch_launch 或 dispatch_launch_many 修改文件。' };
    }
    if (kind === 'SessionStart') {
      const key = db.register(scope);
      const instruction = scope.run
        ? '你是后台执行会话。请使用 CLI 的结构化最终回答交付本轮结果。'
        : '派发默认异步。用户指定用派发工作台交给 DeepSeek Harness 时，在 dispatch_launch 或 dispatch_launch_many 对应任务设置 executor="deepseek"。把独立请求都派出后，简短确认并立即结束本轮。报告回来再汇总。只有用户当前消息明确要求同步等待，才用 dispatch_wait 并传 wait_for_completion=true。勿轮询进度。';
      return inject(`Mini Superagent 已加载。${instruction}如果工具缺少上下文，传入本会话的 dispatch_context="${key}"。勿将此值放入任务简报或交给其他会话。`);
    }
    if (kind === 'Stop') return db.workerStop(scope, payload);
    if (kind !== 'PreInvocation') return {};
    if (db.worker(scope)) {
      const messages = db.takeSteers(scope);
      if (!messages.length) return {};
      return { injectSteps: messages.map(message => ({ userMessage: `[派发方纠偏] ${message}` })) };
    }
    const route = db.routeHint(scope.owner);
    const receipt = db.takeReceipt(scope.owner);
    if (!receipt) {
      const progress = db.takeProgress(scope.owner);
      if (!progress.length) return route ? inject(route) : {};
      return inject(`${route}[派发工作台] ${progress.join('，')} 仍在后台执行。请优先处理用户当前请求，结算后再查报告。`);
    }
    const statuses = JSON.parse(receipt.body).map(task => `${task.task_id} ${task.status}`).join('，');
    db.acknowledge(receipt, true);
    return inject(`${route}[派发工作台 #${receipt.request_id}] ${statuses}。相同回执号只处理一次。请用 dispatch_inspect 读取报告，再按原任务要求处理。`);
  } finally { db.close(); }
}

let result = {};
try {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  result = handle(JSON.parse(text));
} catch (error) {
  console.error(`[agy-mini-superagent] ${error.message}`);
}
process.stdout.write(JSON.stringify(result) + '\n');
