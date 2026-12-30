import { existsSync } from 'node:fs';
import { dataFile, Ledger, scopeFor } from './ledger.mjs';

function inject(message) {
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

function handle(payload) {
  const kind = payload.event || payload.hook_event_name;
  if (kind === 'PreInvocation' && (!existsSync(dataFile) || process.env.AGY_MINI_RUN)) return {};
  const roots = payload.workspacePaths || payload.workspace_paths || [];
  const paths = Array.isArray(roots) && roots.length ? roots : [payload.cwd];
  const scope = scopeFor(payload.conversationId || payload.conversation_id || payload.session_id, paths, process.env.AGY_MINI_RUN);
  const db = new Ledger();
  try {
    if (kind === 'PreToolUse') {
      const name = payload.toolName || payload.tool_name || '';
      if (!/dispatch_(launch|launch_many|workspaces|candidates|list|inspect|message|cancel|wait|report)$/.test(name)) return {};
      const raw = payload.toolArgs ?? payload.tool_input ?? {};
      const args = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return { modifiedArgs: { ...args, dispatch_context: db.register(scope) } };
    }
    if (kind === 'SessionStart') {
      const key = db.register(scope);
      return inject(`Mini Superagent 已加载。仅在需要派发时使用 dispatch_*。如果工具缺少上下文，传入本会话的 dispatch_context="${key}"。勿将此值放入任务简报或交给其他会话。`);
    }
    if (kind !== 'PreInvocation') return {};
    const receipt = db.takeReceipt(scope.owner);
    if (!receipt) return {};
    const statuses = JSON.parse(receipt.body).map(task => `${task.task_id} ${task.status}`).join('，');
    db.acknowledge(receipt, true);
    return inject(`[派发工作台] ${statuses}。请用 dispatch_inspect 读取报告，再按原任务要求处理。`);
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
